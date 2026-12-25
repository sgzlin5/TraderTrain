import { t as tr } from './i18n.js';
import { PF_CONTRACTS, PF_START_EQUITY, PF_TRAILING_DRAWDOWN, pfClosingFloor, pfEasternTime, pfExamResult, pfMaxQty, pfTradingAllowedFromEastern, pfTradingDayFromEastern } from './propFirm.js';
import { allocateExitOrders, pathForCandle, planPfBar } from './pfRules.js';
import { createMinuteFingerprintStream, normalizeMinuteSnapshot, pfExecutionMinuteAllowed } from './factorVersion.js';

const MIN = 60_000;
const WINDOW = 7 * 86_400_000;
const money = n => Math.round(n * 100) / 100;
const positive = n => Number.isFinite(n) && n > 0;

/** Local historical strategy broker. PF simulation shares rule calculations
 * with the manual exam but never writes to the real exam/leaderboard. */
export function createBacktestBroker({ symbol, spanMs, loadMarketData, lastClose, pf = false, magnifier = false, loadTicks = null, capital = null }) {
  const contract = PF_CONTRACTS[symbol];
  if (pf && !contract) throw new Error(tr('pineBroker.err.pfUnsupported'));
  if (loadTicks && spanMs > 60 * MIN) throw new Error(tr('pineBroker.err.tickTimeframe'));
  const exam = pf ? { status: 'active', floor: PF_START_EQUITY - PF_TRAILING_DRAWDOWN,
    day: null, dayStartBalance: PF_START_EQUITY, daily: {}, rejected: 0, reason: null,
    execution: { from: null, to: null, bars: 0, endedAt: null, endReason: null, finalPrice: null } } : null;
  let windowStart = -Infinity, windowEnd = -Infinity, minutes = [], cursor = 0;
  let lastPoint = null;
  let beforePosition = 0;
  let lastExecutionBar = null;
  let lastTickTime = null;
  let lastTargetCheck = null;
  let minuteStart = null, minuteOpen = null;
  const trackMinutes = pf && spanMs > MIN;
  const minuteStream = trackMinutes ? createMinuteFingerprintStream() : null;
  let minuteCoverageStartTs = null;
  let minuteCoverageEndTs = null;
  let lastMinuteBarStart = null;
  let lastMinuteBarEnd = null;

  const balance = context => money(context.strategy.initial_capital + context.strategy.netprofit);
  const finishExam = (status, reason, time, price) => {
    if (!exam || exam.status !== 'active') return;
    exam.status = status; exam.reason = reason; exam.finishedAt = time;
    exam.execution.endedAt = time;
    exam.execution.endReason = reason;
    exam.execution.finalPrice = price;
  };
  const evaluate = (context, price, time, api) => {
    if (!exam || exam.status !== 'active') return;
    if (money(api.equity(price)) <= exam.floor) {
      api.close(price, time, 'PF 回撤强平');
      finishExam('failed', 'drawdown', time, price);
      return;
    }
    if (context.strategy.position_size) return;
    const currentBalance = balance(context);
    if (!lastTargetCheck || lastTargetCheck.balance !== currentBalance || lastTargetCheck.day !== exam.day ||
        lastTargetCheck.floor !== exam.floor || lastTargetCheck.daily !== exam.daily) {
      lastTargetCheck = { balance: currentBalance, day: exam.day, floor: exam.floor, daily: exam.daily,
        passed: pfExamResult(exam, currentBalance).status === 'passed' };
    }
    if (lastTargetCheck.passed) {
      api.close(price, time, 'PF 达标');
      finishExam('passed', 'target', time, price);
    }
  };
  const settle = (context, price, time, api) => {
    api.close(price, time, 'PF 日终强平');
    evaluate(context, price, time, api);
    const settled = balance(context);
    exam.daily[exam.day] = money(settled - exam.dayStartBalance);
    exam.dayStartBalance = settled;
    lastTargetCheck = null;
    if (exam.status === 'active') exam.floor = pfClosingFloor(exam.floor, settled);
  };
  let settledDay = null;
  function clipToFloor(context, from, to, equity) {
    if (!exam || exam.status !== 'active') return to;
    const fromEquity = equity(from), toEquity = equity(to);
    // After a stop/limit entry, the position did not exist at the earlier
    // endpoint. A favorable segment cannot liquidate it at that old price.
    if (toEquity > exam.floor || fromEquity <= exam.floor) return to;
    const raw = from + (to - from) * (fromEquity - exam.floor) / (fromEquity - toEquity);
    const tick = context.pine.syminfo.mintick;
    const crossing = to < from ? Math.floor(raw / tick) * tick : Math.ceil(raw / tick) * tick;
    return Math.min(Math.max(crossing, Math.min(from, to)), Math.max(from, to));
  }
  function updateDay(context, point, api) {
    if (!exam || exam.status !== 'active') return false;
    const et = pfEasternTime(point.time);
    const day = pfTradingDayFromEastern(et);
    const allowed = pfTradingAllowedFromEastern(et);
    if (exam.day && settledDay !== exam.day && (!allowed || day !== exam.day) && lastPoint) {
      const cutoff = !allowed && et.minutes === 16 * 60 + 45;
      settle(context, cutoff ? point.from : lastPoint.to, cutoff ? point.time : lastPoint.time, api);
      settledDay = exam.day;
    }
    if (day !== exam.day) {
      exam.day = day;
      exam.dayStartBalance = balance(context);
    }
    return allowed;
  }

  function protectionCoverage(context, id, qty, direction, entryPrice, newEntry = false) {
    return allocateExitOrders({
      positions: [{ id, side: direction > 0 ? 'long' : 'short', qty, entryPrice }],
      orders: context.strategy.pending_orders,
      mintick: context.pine.syminfo.mintick,
      newEntry
    }).fullyCovered;
  }

  function allOpenProtected(context) {
    const positions = context.strategy.opentrades
      .filter(trade => Math.abs(trade.size) > 0)
      .map(trade => ({ id: trade.entry_id, side: trade.size > 0 ? 'long' : 'short',
        qty: Math.abs(trade.size), entryPrice: trade.entry_price }));
    if (!positions.length) return true;
    return allocateExitOrders({ positions, orders: context.strategy.pending_orders,
      mintick: context.pine.syminfo.mintick }).fullyCovered;
  }

  function segmentLiquidation(context, point, api, start = point.from) {
    if (!exam || exam.status !== 'active' || !context.strategy.position_size) return null;
    const positions = context.strategy.opentrades
      .filter(trade => Math.abs(trade.size) > 0)
      .map(trade => ({ id: trade.entry_id, side: trade.size > 0 ? 'long' : 'short',
        qty: Math.abs(trade.size), entryPrice: trade.entry_price }));
    if (!positions.length) return null;
    const open = start, close = point.to;
    const candle = { open, high: Math.max(open, close), low: Math.min(open, close), close };
    const pointValue = context.pine.syminfo.pointvalue ?? 1;
    const floating = positions.reduce((sum, position) =>
      sum + (open - position.entryPrice) * (position.side === 'long' ? 1 : -1) * position.qty * pointValue, 0);
    const baseEquity = api.equity(open) - floating;
    const result = planPfBar({
      positions, orders: context.strategy.pending_orders, candle, baseEquity, pointValue,
      feePerContract: contract?.fee ?? 0, floor: exam.floor, mintick: context.pine.syminfo.mintick
    });
    return result.events.find(event => event.reason === 'drawdown')?.price ?? null;
  }

  function liquidateIfNeeded(context, point, api, start = point.from) {
    const price = segmentLiquidation(context, point, api, start);
    if (price == null || exam.status !== 'active') return false;
    api.close(price, point.time, 'PF 回撤强平');
    finishExam('failed', 'drawdown', point.time, price);
    return true;
  }

  function verifyOHLC(bars, bar) {
    let high = -Infinity, low = Infinity;
    for (const b of bars) { high = Math.max(high, b.high); low = Math.min(low, b.low); }
    return bars.length && Math.abs(bars[0].open - bar.open) <= 1e-6 &&
      Math.abs(bars.at(-1).close - bar.close) <= 1e-6 &&
      Math.abs(high - bar.high) <= 1e-6 && Math.abs(low - bar.low) <= 1e-6;
  }

  async function preciseTicks(m1, bar) {
    if (!loadTicks) return m1;
    const ticks = await loadTicks(bar.openTime, bar.closeTime);
    const points = ticks.map(t => ({ openTime: t.timestamp, closeTime: t.timestamp,
      open: t.price, high: t.price, low: t.price, close: t.price, traderTrainTick: true }));
    let i = 0;
    for (const minute of m1) {
      const start = i;
      while (i < points.length && points[i].openTime < minute.closeTime) i++;
      const part = points.slice(start, i);
      if (part[0]?.openTime < minute.openTime || !verifyOHLC(part, minute))
        throw new Error(tr('pineBroker.err.tickMismatch', { time: new Date(minute.openTime).toISOString() }));
    }
    if (i !== points.length) throw new Error(tr('pineBroker.err.tickExtraSession'));
    if (points.length) lastTickTime = points[points.length - 1].openTime;
    return points;
  }

  function recordMinuteVerification(bar, minutes) {
    if (!minuteStream) return;
    const openTime = Number(bar.openTime ?? bar.timestamp);
    const closeTime = Number(bar.closeTime ?? (openTime + spanMs));
    if (openTime === lastMinuteBarStart && closeTime === lastMinuteBarEnd) return;
    lastMinuteBarStart = openTime;
    lastMinuteBarEnd = closeTime;
    if (Number.isFinite(openTime) && (minuteCoverageStartTs == null || openTime < minuteCoverageStartTs)) {
      minuteCoverageStartTs = openTime;
    }
    if (Number.isFinite(closeTime)) {
      const endTs = closeTime - MIN;
      if (minuteCoverageEndTs == null || endTs > minuteCoverageEndTs) minuteCoverageEndTs = endTs;
    }
    for (const minute of minutes) {
      minuteStream.push(minute.openTime ?? minute.timestamp, minute.open, minute.high, minute.low, minute.close, minute.volume);
    }
  }

  return {
    exam,
    clipToFloor,
    minuteVerification() {
      if (!minuteStream) return null;
      const summary = minuteStream.finish();
      return normalizeMinuteSnapshot({
        ...summary,
        coverageStartTs: minuteCoverageStartTs,
        coverageEndTs: minuteCoverageEndTs,
        periodMin: Math.round(spanMs / MIN),
      });
    },
    closeTime(defaultClose) { return loadTicks && lastTickTime != null ? lastTickTime : defaultClose; },
    conservative: !!exam && !loadTicks,
    deferProfit(order, price, time) {
      return exam && !loadTicks && order.type !== 'market' && time === minuteStart &&
        price !== minuteOpen ? minuteStart + MIN : null;
    },
    candlePath(context, candle) {
      if (!exam || loadTicks) return null;
      const order = context.strategy.pending_orders.find(o => o.status === 'pending' && o.category !== 'exit');
      const direction = Math.sign(context.strategy.position_size) ||
        (order?.direction === 'long' ? 1 : order?.direction === 'short' ? -1 : order?.direction);
      return pathForCandle(candle, direction === 1 ? 'long' : direction === -1 ? 'short' : null);
    },
    strategyConfig() {
      const config = {};
      if (Number.isFinite(capital) && capital > 0) config.initial_capital = capital;
      if (exam) Object.assign(config, { initial_capital: PF_START_EQUITY, currency: 'USD',
        commission_type: 'cash_per_contract', commission_value: contract.fee,
        margin_long: 0, margin_short: 0, default_qty_type: 'fixed' });
      return config;
    },
    enabled(config) { return !!(exam || magnifier || loadTicks || config?.use_bar_magnifier); },
    validatePending(context, time, price) {
      if (!exam) return;
      const s = context.strategy;
      const pending = { 1: s.position_size, '-1': -s.position_size };
      const room = pfMaxQty(symbol.startsWith('M'));
      const allowed = exam.status === 'active' && pfTradingAllowedFromEastern(pfEasternTime(time));
      for (const order of s.pending_orders) {
        if (order.status !== 'pending' || order.category === 'exit') continue;
        const dir = order.direction === 'long' ? 1 : order.direction === 'short' ? -1 : order.direction;
        const projected = pending[dir] + order.qty;
        const opening = Math.max(0, projected) - Math.max(0, pending[dir]);
        const entry = positive(order.limit) ? order.limit : positive(order.stop) ? order.stop : price;
        if (!allowed || !Number.isInteger(order.qty) || ![1, -1].includes(dir) || projected > room ||
            (opening > 0 && !protectionCoverage(context, order.id, opening, dir, entry, true))) {
          order.status = 'cancelled';
          if (exam.status === 'active') exam.rejected++;
          continue;
        }
        pending[dir] = projected;
      }
    },
    async candles(bar) {
      if (spanMs <= MIN) return preciseTicks([bar], bar);
      if (!loadMarketData) throw new Error(tr('pineBroker.err.needMinuteData'));
      if (bar.openTime < windowStart || bar.closeTime > windowEnd) {
        windowStart = bar.openTime;
        windowEnd = Math.min(lastClose, Math.max(bar.closeTime, bar.openTime + WINDOW));
        minutes = await loadMarketData({ symbol, spanMs: MIN, startTs: windowStart, endTs: windowEnd });
        minutes = minutes.map(b => ({ ...b, openTime: b.openTime ?? b.timestamp, closeTime: b.closeTime ?? b.timestamp + MIN }));
        cursor = 0;
      }
      while (cursor < minutes.length && minutes[cursor].openTime < bar.openTime) cursor++;
      let end = cursor;
      while (end < minutes.length && minutes[end].closeTime <= bar.closeTime) end++;
      const slice = minutes.slice(cursor, end);
      // A missing/mismatched set of 1m candles must never silently fall
      // back to a different order of price extremes.
      const sessionMinutes = contract && spanMs > 60 * MIN ? slice.filter(b => pfExecutionMinuteAllowed(b.openTime)) : slice;
      if (!verifyOHLC(sessionMinutes, bar))
        throw new Error(tr('pineBroker.err.minuteMismatch'));
      recordMinuteVerification(bar, sessionMinutes);
      return preciseTicks(sessionMinutes, bar);
    },
    allowEntry(context, order, price, direction, time) {
      if (!exam) return true;
      if (exam.status !== 'active') return false;
      const s = context.strategy;
      const before = s.position_size;
      const after = before + direction * order.qty;
      const opening = Math.sign(before) === direction ? order.qty : Math.max(0, order.qty - Math.abs(before));
      const et = pfEasternTime(time);
      if (!exam.day) exam.day = pfTradingDayFromEastern(et);
      const existing = s.opentrades.filter(t => t.entry_id === order.id && Math.sign(t.size) === direction)
        .reduce((sum, t) => sum + Math.abs(t.size), 0);
      if (pfTradingAllowedFromEastern(et) &&
          Number.isInteger(order.qty) && Math.abs(after) <= pfMaxQty(symbol.startsWith('M')) &&
          (opening === 0 || protectionCoverage(context, order.id, existing + opening, direction, price, true))) return true;
      exam.rejected++;
      return false;
    },
    beforePoint(context, point, api) {
      if (loadTicks) lastTickTime = point.time;
      if (!exam) return point.to;
      if (exam.status !== 'active') return point.to;
      const barKey = context.idx ?? point.time;
      if (barKey !== lastExecutionBar) {
        lastExecutionBar = barKey;
        if (exam.execution.from == null) exam.execution.from = point.time;
        exam.execution.to = point.time;
        exam.execution.bars++;
      }
      if (point.first) { minuteStart = point.time; minuteOpen = point.from; }
      const allowed = updateDay(context, point, api);
      if (!allowed || exam.status !== 'active') api.close(point.from, point.time, 'PF 休市');
      evaluate(context, point.from, point.time, api);
      if (liquidateIfNeeded(context, point, api)) return point.from;
      beforePosition = context.strategy.position_size;
      // Stop at the first available exchange tick at or beyond the floor.
      return loadTicks ? clipToFloor(context, point.from, point.to, api.equity) : point.to;
    },
    beforeSegmentExits(context, from, to, time, api) {
      if (!exam || loadTicks || !context.strategy.position_size) return;
      const changed = context.strategy.position_size !== beforePosition;
      const avg = context.strategy.position_avg_price;
      const start = changed && Number.isFinite(avg) ? avg : from;
      liquidateIfNeeded(context, { from: start, to, time }, api, start);
    },
    afterPoint(context, point, api) {
      if (exam) {
        evaluate(context, point.to, point.time, api);
        lastPoint = point;
      }
    },
    afterFill(context, price, time, api) {
      if (exam) evaluate(context, price, time, api);
    },
    afterClose(context, time, price, api, isLast) {
      if (!exam || exam.status !== 'active') return;
      if (!exam.day) exam.day = pfTradingDayFromEastern(pfEasternTime(time));
      if (!lastPoint) lastPoint = { time, to: price };
      evaluate(context, price, time, api);
      if (exam.status !== 'active') return;
      if (context.strategy.position_size && !allOpenProtected(context)) {
        // A strategy must maintain protection after entry as well.
        api.close(price, time, 'PF 止损缺失强平');
        evaluate(context, price, time, api);
        if (exam.status !== 'active') return;
      }
      if (isLast) {
        api.close(price, time, 'PF 区间结束');
        evaluate(context, price, time, api);
        if (exam.status === 'active') finishExam('failed', 'range_expired', time, price);
      }
    }
  };
}
