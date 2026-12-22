import { PF_CONTRACTS, PF_START_EQUITY, PF_TRAILING_DRAWDOWN, pfClosingFloor, pfRiskMark, pfConservativePath,
  pfEasternTime, pfExamResult, pfMaxQty, pfTradingAllowedFromEastern, pfTradingDayFromEastern } from './propFirm.js';

const MIN = 60_000;
const WINDOW = 7 * 86_400_000;
const money = n => Math.round(n * 100) / 100;
const positive = n => Number.isFinite(n) && n > 0;

/** Local historical strategy broker. PF simulation shares rule calculations
 * with the manual exam but never writes to the real exam/leaderboard. */
export function createBacktestBroker({ symbol, spanMs, loadMarketData, lastClose, pf = false, magnifier = false, loadTicks = null }) {
  const contract = PF_CONTRACTS[symbol];
  if (pf && !contract) throw new Error('PF 模拟仅支持 ES、NQ、GC 及微型合约');
  if (loadTicks && spanMs > 60 * MIN) throw new Error('Tick 撮合目前支持 1h 及以下主周期');
  const exam = pf ? { status: 'active', floor: PF_START_EQUITY - PF_TRAILING_DRAWDOWN,
    day: null, dayStartBalance: PF_START_EQUITY, daily: {}, rejected: 0, reason: null } : null;
  let windowStart = -Infinity, windowEnd = -Infinity, minutes = [], cursor = 0;
  let lastPoint = null;
  let beforePosition = 0;
  let minuteStart = null, minuteOpen = null;

  const balance = context => money(context.strategy.initial_capital + context.strategy.netprofit);
  const evaluate = (context, price, time, api) => {
    if (!exam || exam.status !== 'active') return;
    if (money(api.equity(price)) <= exam.floor) {
      api.close(price, time, 'PF 回撤强平');
      exam.status = 'failed'; exam.reason = 'drawdown'; exam.finishedAt = time;
    } else if (!context.strategy.position_size && pfExamResult(exam, balance(context)).status === 'passed') {
      api.close(price, time, 'PF 达标');
      exam.status = 'passed'; exam.reason = 'target'; exam.finishedAt = time;
    }
  };
  const settle = (context, price, time, api) => {
    api.close(price, time, 'PF 日终强平');
    evaluate(context, price, time, api);
    const settled = balance(context);
    exam.daily[exam.day] = money(settled - exam.dayStartBalance);
    exam.dayStartBalance = settled;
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

  function hasStop(strategy, id, qty, direction, entryPrice, newEntry = false) {
    let covered = 0;
    for (const order of strategy.pending_orders) {
      if (order.status !== 'pending' || order.category !== 'exit' ||
          (order.from_entry && order.from_entry !== id)) continue;
      if (!(positive(order.loss) || positive(order.stop) && (!newEntry ||
          (direction > 0 ? order.stop < entryPrice : order.stop > entryPrice)))) continue;
      covered += positive(order.qty) ? order.qty : positive(order.qty_percent) ? qty * order.qty_percent / 100 : qty;
    }
    return covered + 1e-9 >= qty;
  }

  function protectiveStop(context) {
    const s = context.strategy, dir = Math.sign(s.position_size);
    const stops = [];
    for (const trade of s.opentrades) {
      const prices = s.pending_orders.filter(o => o.status === 'pending' && o.category === 'exit' &&
          (!o.from_entry || o.from_entry === trade.entry_id))
        .map(o => positive(o.stop) ? o.stop : positive(o.loss) ? trade.entry_price - dir * o.loss * context.pine.syminfo.mintick : null)
        .filter(positive);
      if (!prices.length) return null;
      stops.push(dir > 0 ? Math.min(...prices) : Math.max(...prices));
    }
    return stops.length ? (dir > 0 ? Math.min(...stops) : Math.max(...stops)) : null;
  }

  function conservativeRisk(context, opening, adverse, time, api) {
    if (!exam || exam.status !== 'active' || !context.strategy.position_size) return;
    const side = context.strategy.position_size > 0 ? 'long' : 'short';
    const mark = pfRiskMark({ opening, adverse, stop: protectiveStop(context), side,
      floor: exam.floor, equityAt: api.equity });
    if (mark != null) evaluate(context, mark, time, api);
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
        throw new Error(`Tick 行情缺失或与 1m OHLC 不一致：${new Date(minute.openTime).toISOString()}`);
    }
    if (i !== points.length) throw new Error('Tick 行情包含 1m 档案中不存在的交易时段');
    return points;
  }

  return {
    exam,
    clipToFloor,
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
      return pfConservativePath(candle, direction === 1 ? 'long' : direction === -1 ? 'short' : null);
    },
    strategyConfig() {
      return exam ? { initial_capital: PF_START_EQUITY, currency: 'USD',
        commission_type: 'cash_per_contract', commission_value: contract.fee,
        margin_long: 0, margin_short: 0, default_qty_type: 'fixed' } : {};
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
            (opening > 0 && !hasStop(s, order.id, opening, dir, entry, true))) {
          order.status = 'cancelled';
          if (exam.status === 'active') exam.rejected++;
          continue;
        }
        pending[dir] = projected;
      }
    },
    async candles(bar) {
      if (spanMs <= MIN) return preciseTicks([bar], bar);
      if (!loadMarketData) throw new Error('分钟级撮合需要已导入的 1m 原始行情');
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
      const sessionMinutes = contract && spanMs > 60 * MIN ? slice.filter(b => {
        const et = pfEasternTime(b.openTime);
        const day = new Date(pfTradingDayFromEastern(et) + 'T00:00:00Z').getUTCDay();
        return day !== 0 && day !== 6 && (et.minutes < 17 * 60 || et.minutes >= 18 * 60);
      }) : slice;
      if (!verifyOHLC(sessionMinutes, bar))
        throw new Error('分钟级撮合的原始行情与主周期 OHLC 不一致，请检查行情范围');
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
          (opening === 0 || hasStop(s, order.id, existing + opening, direction, price, true))) return true;
      exam.rejected++;
      return false;
    },
    beforePoint(context, point, api) {
      if (!exam) return point.to;
      if (point.first) { minuteStart = point.time; minuteOpen = point.from; }
      const allowed = updateDay(context, point, api);
      if (!allowed || exam.status !== 'active') api.close(point.from, point.time, 'PF 休市');
      evaluate(context, point.from, point.time, api);
      if (!loadTicks && point.first && context.strategy.position_size) {
        const adverse = context.strategy.position_size > 0 ? point.low : point.high;
        conservativeRisk(context, point.from, adverse, point.time, api);
      }
      beforePosition = context.strategy.position_size;
      // Stop at the first available exchange tick at or beyond the floor.
      return loadTicks ? clipToFloor(context, point.from, point.to, api.equity) : point.to;
    },
    beforeSegmentExits(context, from, to, time, api) {
      if (!exam || loadTicks || !context.strategy.position_size) return;
      const changed = context.strategy.position_size !== beforePosition;
      const opening = changed ? context.strategy.position_avg_price : from;
      const adverse = context.strategy.position_size > 0 ? Math.min(opening, to) : Math.max(opening, to);
      conservativeRisk(context, opening, adverse, time, api);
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
      if (!exam) return;
      if (!exam.day) exam.day = pfTradingDayFromEastern(pfEasternTime(time));
      if (!lastPoint) lastPoint = { time, to: price };
      evaluate(context, price, time, api);
      if (context.strategy.position_size && !context.strategy.opentrades.every(t =>
        hasStop(context.strategy, t.entry_id, Math.abs(t.size), Math.sign(t.size), t.entry_price))) {
        // A strategy must maintain protection after entry as well.
        api.close(price, time, 'PF 止损缺失强平');
        evaluate(context, price, time, api);
      }
      if (isLast && exam.status === 'active') {
        api.close(price, time, 'PF 区间结束');
        evaluate(context, price, time, api);
        if (exam.status === 'active') {
          exam.status = 'failed'; exam.reason = 'range_expired'; exam.finishedAt = time;
        }
      }
      if (exam.status !== 'active') api.close(price, time, 'PF 考试结束');
    }
  };
}
