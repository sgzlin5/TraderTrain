// 策略回测的数据与统计层（与图表内核无关，可在 selftest / 后台直接调）
//   · fetchRange：按 [start, end] 从年分片里取 bars（可聚合到 5m/15m/1h），带进度与上限
//   · analyze   ：把 PineTS 的 strategy 状态 + bars 变成逐 bar 权益、回撤、夏普、买持基准、月度盈亏
import { BarSource } from './source.js';
import { summarize } from './pineStrategy.js';
import { pfEasternTime, pfEasternTimestamp, pfTradingDay, pfTradingDayFromEastern, pfSymbolSupported } from './propFirm.js';
import { t as tr } from './i18n.js';

/** 单次回测的内存安全上限；超限的主区间在 UI 明确提示。 */
export const BT_MAX_BARS = 750_000;
/** 超过这个量提示「可能要算一会儿」 */
export const BT_SLOW_BARS = 80_000;
/** 分页取数粒度（每页 1m/聚合根的条数） */
const PAGE = 20_000;

const MIN = 60_000;
const DAY = 1440 * MIN;

function dateKey(value) { return new Date(value).toISOString().slice(0, 10); }
function weekdays(first, last) {
  while ([0, 6].includes(new Date(first).getUTCDay())) first += DAY;
  while ([0, 6].includes(new Date(last).getUTCDay())) last -= DAY;
  return { first, last };
}

/** Week/month futures candles follow the exchange trading day (Sunday
 * evening opens Monday). Boundaries are scheduled ET session times so a
 * partial week/month is never treated as a completed historical candle. */
export function futuresCalendarBounds(timestamp, timeframe) {
  const tradingDay = Date.parse(pfTradingDay(timestamp) + 'T00:00:00Z');
  const date = new Date(tradingDay);
  let first, last;
  if (timeframe === '1W') {
    first = tradingDay - ((date.getUTCDay() + 6) % 7) * DAY;
    last = first + 4 * DAY;
  } else if (timeframe === '1M') {
    first = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    last = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0);
    ({ first, last } = weekdays(first, last));
  } else throw new RangeError(tr('bt.err.unsupportedCalendar', { timeframe }));
  return { timestamp: pfEasternTimestamp(dateKey(first - DAY), 18 * 60),
    closeTime: pfEasternTimestamp(dateKey(last), 17 * 60) };
}

export function periodTimeframe(periodMin) {
  if (periodMin === 1440) return '1D';
  if (periodMin === 10080) return '1W';
  if (periodMin === 43200) return '1M';
  return String(periodMin);
}

/**
 * 取 [startTs, endTs] 区间的 bars。1m 时间戳是分钟开头，endTs 含该时间戳的整根 1m。
 * 多分钟桶只取末个 1m 时间戳 <= endTs 的完整桶；不从年块聚合缓存读取尾部半桶，
 * 因为缓存中的 high/low/close 可能包含 endTs 之后的 1m 数据。
 * @returns {{bars:Array, truncated:boolean, spanMs:number, from:number|null, to:number|null, ms:number, total:number}}
 */
export async function fetchRange(profile, { startTs, endTs, spanMs = MIN, maxBars = BT_MAX_BARS, onProgress, signal } = {}) {
  if (!profile) throw new Error(tr('bt.err.noProfile'));
  const end = endTs != null && Number.isFinite(Number(endTs)) ? Number(endTs) : (profile.live?.last || profile.last || Date.now());
  const span = Math.max(MIN, Math.round(Number(spanMs) || MIN));
  // A bucket [bucket, bucket+span) is safe only once its last 1m bar is included.
  // For 5m, end 00:02 excludes 00:00; end 00:04 includes it (both UTC).
  const safeEnd = span === MIN ? end : Math.floor((end - (span - MIN)) / span) * span;
  const src = profile.__btSource || new BarSource(profile);
  const t0 = performance.now();
  const pages = [];
  let got = 0;
  // The live source builds its aggregation from 1m bars through anchor; fetch all
  // minutes of the last safe bucket, while never allowing an incomplete next bucket.
  let anchor = span === MIN ? safeEnd : safeEnd + span - MIN;
  let truncated = false;
  let guard = 0;

  while (guard++ < 200) {
    signal?.throwIfAborted();
    if (got >= maxBars) { truncated = true; break; }
    const page = Math.min(PAGE, maxBars - got);
    let rows = [];
    try { rows = await src.frame(anchor, span, page); } catch (e) { throw new Error(tr('bt.err.fetchFailed', { error: e?.message || e })); }
    signal?.throwIfAborted();
    if (!rows || !rows.length) break;
    pages.unshift(rows);
    got += rows.length;
    const first = rows[0].timestamp;
    if (Number.isFinite(Number(startTs)) && first <= Number(startTs)) break;
    if (first <= (profile.first || 0)) break;
    anchor = first - 1;
    try { onProgress?.({ phase: 'fetch', got, from: first }); } catch {}
    if (rows.length < page) break;      // 到头了
  }

  let bars = [];
  for (const p of pages) for (const b of p) bars.push(b);
  const lo = Number(startTs);
  if (Number.isFinite(lo)) bars = bars.filter((b) => b.timestamp >= lo);
  bars = bars.filter((b) => b.timestamp <= safeEnd);
  if (bars.length > maxBars) { bars = bars.slice(bars.length - maxBars); truncated = true; }

  return {
    bars, truncated, spanMs: span,
    from: bars.length ? bars[0].timestamp : null,
    to: bars.length ? bars[bars.length - 1].timestamp : null,
    ms: Math.round(performance.now() - t0), total: bars.length
  };
}

/** Futures bars that do not divide one hour follow the evening session
 * boundary. Use smaller, already available OHLCV bars; exchange midnight
 * and weekends must not merge separate trading sessions. */
export async function fetchStrategyRange(profile, options = {}) {
  const span = options.spanMs ?? MIN;
  const hour = 60 * MIN;
  const calendar = options.timeframe === '1W' || options.timeframe === '1M';
  if (calendar) {
    if (!pfSymbolSupported(profile?.symbol)) throw new Error(tr('bt.err.calendarNeedsPf'));
    const daily = await fetchStrategyRange(profile, { ...options, timeframe: '1D', spanMs: DAY, maxBars: BT_MAX_BARS });
    const bars = [];
    for (const row of daily.bars) {
      const bounds = futuresCalendarBounds(row.timestamp, options.timeframe);
      const end = options.endTs ?? profile.live?.last ?? profile.last;
      if (bounds.timestamp < (options.startTs ?? -Infinity) || bounds.closeTime - MIN > end) continue;
      const last = bars.at(-1);
      if (last?.timestamp === bounds.timestamp) {
        last.high = Math.max(last.high, row.high); last.low = Math.min(last.low, row.low);
        last.close = row.close; last.volume += row.volume;
      } else bars.push({ ...row, ...bounds, openTime: bounds.timestamp });
    }
    const limit = options.maxBars ?? BT_MAX_BARS;
    const result = bars.slice(-limit);
    return { ...daily, bars: result, total: result.length, spanMs: span, truncated: daily.truncated || bars.length > limit,
      from: result[0]?.timestamp ?? null, to: result.at(-1)?.timestamp ?? null };
  }
  if (!pfSymbolSupported(profile?.symbol) || (span <= hour && hour % span === 0))
    return fetchRange(profile, options);
  const baseSpan = span % hour === 0 ? hour : MIN;
  const limit = options.maxBars ?? BT_MAX_BARS;
  const endTs = options.endTs ?? profile.last;
  const base = await fetchRange(profile, { ...options, spanMs: baseSpan, maxBars: BT_MAX_BARS });
  const bars = [];
  let bucket;
  const spanMinutes = span / MIN;
  let sessionDay, tradingWeekday = true;
  for (const row of base.bars) {
    const et = pfEasternTime(row.timestamp);
    const elapsed = (et.minutes + 360) % 1440;
    if (elapsed >= 1380) continue; // 17:00–18:00 ET maintenance break
    const day = pfTradingDayFromEastern(et);
    if (day !== sessionDay) {
      sessionDay = day;
      tradingWeekday = ![0, 6].includes(new Date(day + 'T00:00:00Z').getUTCDay());
    }
    if (!tradingWeekday) continue;
    const offset = Math.floor(elapsed / spanMinutes) * spanMinutes;
    const timestamp = row.timestamp - (elapsed - offset) * MIN;
    const closeTime = timestamp + Math.min(spanMinutes, 1380 - offset) * MIN;
    if (timestamp < (options.startTs ?? -Infinity) || closeTime - MIN > endTs) continue;
    if (bucket?.timestamp !== timestamp) {
      bucket = { ...row, timestamp, openTime: timestamp, closeTime };
      bars.push(bucket);
    } else {
      bucket.high = Math.max(bucket.high, row.high);
      bucket.low = Math.min(bucket.low, row.low);
      bucket.close = row.close;
      bucket.volume += row.volume;
    }
  }
  const truncated = base.truncated || bars.length > limit;
  const result = bars.slice(-limit);
  return { ...base, bars: result, truncated, spanMs: span, total: result.length,
    from: result[0]?.timestamp ?? null, to: result.at(-1)?.timestamp ?? null };
}

/** 第一个 timestamp <= ts 的下标（找不到返回 -1） */
function idxAtOrBefore(bars, ts) {
  if (!Number.isFinite(Number(ts))) return -1;
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].timestamp <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

export function barsInExecutionRange(bars, execution) {
  if (!bars || !execution || !Number.isFinite(execution.from) || !Number.isFinite(execution.to)) return bars;
  let lo = 0, hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].timestamp < execution.from) lo = mid + 1; else hi = mid;
  }
  const start = lo;
  lo = start; hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].timestamp <= execution.to) lo = mid + 1; else hi = mid;
  }
  const end = lo;
  if (start === 0 && end === bars.length) return bars;
  const length = Math.max(0, end - start);
  const indexKey = key => typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key);
  return new Proxy({ length }, {
    get(target, key) {
      if (key === 'length') return length;
      if (indexKey(key)) return bars[start + Number(key)];
      return Reflect.get(target, key);
    }
  });
}

/** 从脚本头解析 strategy(...) 的常用参数（存档/对比要显示口径） */
export function parseStrategyParams(src = '') {
  const head = String(src).match(/strategy\s*\(([\s\S]{0,600}?)\)/);
  const out = {};
  if (!head) return out;
  const body = head[1];
  const grab = (key) => {
    const m = body.match(new RegExp(`${key}\\s*=\\s*([^,\\n]+)`));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
  };
  for (const k of ['initial_capital', 'default_qty_type', 'default_qty_value', 'commission_type', 'commission_value', 'slippage', 'pyramiding', 'currency',
    'process_orders_on_close', 'calc_on_order_fills', 'close_entries_rule', 'use_bar_magnifier', 'fill_orders_on_standard_ohlc']) {
    const v = grab(k);
    if (v != null) out[k] = v;
  }
  return out;
}

/**
 * 回测口径摘要（写进面板/存档，避免几个月后分不清结论用的什么假设）。
 * 依据：2026-11 对 vendored PineTS 引擎的实测（docs/BT-TV-PARITY.md）——
 *   市价单：posc=false → 下一 bar 开盘价；posc=true → 信号 bar 收盘价
 *   出口单 stop/limit：按 bar 内 high/low 触发，fill 价 = 挂单价
 *   pyramiding=N：同向最多 N 笔（0 与缺省都是 1 笔）
 *   slippage 单位 = tick（mintick 0.01）；commission 支持 cash_per_contract / percent
 *   use_bar_magnifier：按原始 1m 序列细化成交；fill_orders_on_standard_ohlc 仍未实现
 */
export function btParity(src = '', { magnifier = false, pf = false, tick = false, fee = 0, contractSymbol } = {}) {
  const p = parseStrategyParams(src);
  const on = (v) => String(v).toLowerCase() === 'true';
  const num = (v, d) => (v == null || v === '' ? d : Number(v));
  const out = {
    fill: on(p.process_orders_on_close) ? 'close' : 'next-open',
    intrabar: true,
    calcOnFill: on(p.calc_on_order_fills),
    pyramiding: num(p.pyramiding, 1),
    slippageTicks: num(p.slippage, 0),
    commissionType: p.commission_type || 'none',
    commissionValue: num(p.commission_value, 0),
    contractSymbol,
    magnifier: magnifier || pf || on(p.use_bar_magnifier),
    tick,
    pf,
    unsupported: []
  };
  if (pf) {
    out.commissionType = 'strategy.commission.cash_per_contract';
    out.commissionValue = fee;
  }
  if (on(p.fill_orders_on_standard_ohlc)) out.unsupported.push('fill_orders_on_standard_ohlc');
  return out;
}

/** 口径 → 一行短标签（面板 meta 用） */
export function parityLabel(par = {}) {
  const bits = [];
  bits.push(par.fill === 'close' ? tr('bt.parity.fillClose') : tr('bt.parity.fillNext'));
  bits.push(par.tick ? tr('bt.parity.tick') : par.magnifier ? tr('bt.parity.magnifier') : tr('bt.parity.intrabar'));
  if (par.contractSymbol) bits.push(par.contractSymbol);
  if (par.pf) bits.push(tr('bt.parity.pf'));
  if (par.calcOnFill) bits.push(tr('bt.parity.calcOnFill'));
  if (par.pyramiding > 1) bits.push(tr('bt.parity.pyramiding', { n: par.pyramiding }));
  if (par.slippageTicks > 0) bits.push(tr('bt.parity.slippage', { n: par.slippageTicks }));
  if (par.commissionType && par.commissionType !== 'none') {
    const v = par.commissionValue;
    bits.push(par.commissionType.includes('percent') ? tr('bt.parity.commissionPercent', { v }) : tr('bt.parity.commissionPerContract', { v }));
  }
  if (par.unsupported && par.unsupported.length) bits.push(tr('bt.parity.unsupported', { list: par.unsupported.join('/') }));
  return bits.join(' · ');
}

/**
 * 逐 bar 权益 + 交易统计。
 * @param {object} o
 * @param {Array} o.bars      升序 bars（与回测同口径）
 * @param {object} o.strategy pickStrategy() 的结果
 * @param {number} o.spanMs   每根 bar 的跨度（分钟级）
 */
export function analyze({ bars = [], strategy = null, spanMs = MIN, src = '', symbol, includePerBar = true } = {}) {
  const base = summarize(strategy) || {
    trades: 0, openTrades: (strategy?.open || []).length, net: 0, grossWin: 0, grossLoss: 0, pf: 0,
    winRate: 0, expectancy: 0, avgWin: 0, avgLoss: 0, maxDD: 0, maxDDPct: 0, winStreak: 0, lossStreak: 0,
    equity: strategy?.initial_capital ?? 10000, initialCapital: strategy?.initial_capital ?? 10000,
    cagr: null, curve: [], rows: []
  };
  const cap = Number(strategy?.initial_capital) || base.initialCapital || 10000;
  const pointValue = Number(strategy?.pointValue) || 1;
  const n = bars.length;
  if (!n) {
    return { ...base, bars: 0, equityByBar: [], curve: [], monthly: [], fees: 0, sharpe: null, sortino: null, buyHold: null, buyHoldMoney: null, exposure: 0, spanDays: 0, params: src ? parseStrategyParams(src) : {}, parity: btParity(src) };
  }

  // 交易 → bar 下标区间（size 带符号，多正空负，直接乘价差）
  const tr = [];
  for (const t of [...(strategy?.closed || []), ...(strategy?.open || [])]) {
    const i0 = idxAtOrBefore(bars, t.entry_time);
    if (i0 < 0) continue;
    const closed = t.exit_time != null && Number.isFinite(Number(t.exit_time));
    const i1 = closed ? idxAtOrBefore(bars, t.exit_time) : n - 1;
    const entryCommission = t.entry_commission ?? (closed ? 0 : t.commission) ?? 0;
    tr.push({ ...t, i0, i1: Math.max(i0, i1), closed, entryCommission });
  }
  tr.sort((a, b) => a.i0 - b.i0);

  const equity = includePerBar ? new Array(n) : null;
  const curve = [], step = Math.max(1, Math.ceil(n / 1200));
  const dayEnd = new Map();
  const futures = pfSymbolSupported(symbol);
  const open = [];
  let realized = 0;
  let ptr = 0;
  let openBars = 0;
  let peak = cap, maxDD = 0, maxDDPct = 0, lastEquity = cap;
  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    while (ptr < tr.length && tr[ptr].i0 <= i) { open.push(tr[ptr]); ptr++; }
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k];
      if (p.closed && p.i1 <= i) { realized += Number(p.profit) || 0; open.splice(k, 1); }
    }
    let un = 0;
    for (const p of open) un += (bar.close - Number(p.entry_price)) * (Number(p.size) || 0) * pointValue - p.entryCommission;
    if (open.length) openBars++;
    const v = cap + realized + un;
    lastEquity = v;
    if (equity) equity[i] = v;
    if (i % step === 0) curve.push(+v.toFixed(2));
    const day = futures ? pfTradingDay(bar.timestamp) : Math.floor(bar.timestamp / DAY);
    dayEnd.set(day, v);
    if (v > peak) peak = v;
    const dd = peak - v;
    if (dd > maxDD) maxDD = dd;
    if (peak > 0) maxDDPct = Math.max(maxDDPct, dd / peak);
  }

  // 日频收益 → 夏普 / 索提诺（期货采用纽约交易日，按252日年化）
  const days = [...dayEnd.keys()].sort((a, b) => typeof a === 'number' ? a - b : a.localeCompare(b));
  const rets = [];
  for (let i = 1; i < days.length; i++) {
    const prev = dayEnd.get(days[i - 1]);
    const cur = dayEnd.get(days[i]);
    if (prev > 0) rets.push(cur / prev - 1);
  }
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const varr = rets.length > 1 ? rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1) : 0;
  const sd = Math.sqrt(varr);
  const downSide = Math.sqrt(rets.filter((r) => r < 0).reduce((a, b) => a + b * b, 0) / Math.max(1, rets.length));
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(252) : null;
  const sortino = downSide > 0 ? (mean / downSide) * Math.sqrt(252) : null;

  // 月度盈亏（按平仓时间；未平仓单独提示）
  const mon = new Map();
  for (const t of strategy?.closed || []) {
    if (t.exit_time == null) continue;
    const ts = Number(t.exit_time);
    if (!Number.isFinite(ts)) continue;
    const key = pfSymbolSupported(symbol) ? pfTradingDay(ts).slice(0, 7) : new Date(ts).toISOString().slice(0, 7);
    mon.set(key, (mon.get(key) || 0) + (Number(t.profit) || 0));
  }
  const monthly = [...mon.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([ym, pnl]) => ({ ym, pnl }));

  // 优先用内核成交费用，旧档案缺字段时按净盈亏反推已平仓费用。
  let feeSum = 0;
  for (const t of strategy?.closed || []) {
    if (Number.isFinite(t.commission)) { feeSum += t.commission; continue; }
    const prof = Number(t.profit);
    const move = (Number(t.exit_price) - Number(t.entry_price)) * (Number(t.size) || 0) * pointValue;
    if (!Number.isFinite(prof) || !Number.isFinite(move)) continue;
    const d = prof - move;
    if (Math.abs(d) > 1e-9) feeSum -= d;
  }
  for (const t of strategy?.open || []) feeSum += t.entry_commission ?? t.commission ?? 0;
  const netP = strategy?.netprofit != null && Number.isFinite(Number(strategy.netprofit)) ? Number(strategy.netprofit) : base.net;
  const fees = Math.max(0, feeSum);

  const firstClose = bars[0].close, lastClose = bars[n - 1].close;
  const spanDays = (bars[n - 1].timestamp - bars[0].timestamp) / 86400000;
  const endEq = strategy?.equity != null && Number.isFinite(Number(strategy.equity)) ? Number(strategy.equity) : lastEquity;

  // 曲线抽稀到 ~1200 点（画布 400px 级足够，存档也小）
  if (curve[curve.length - 1] !== +lastEquity.toFixed(2)) curve.push(+lastEquity.toFixed(2));

  return {
    ...base,
    initialCapital: cap,
    equity: endEq,
    net: netP,
    fees,
    bars: n,
    spanMs,
    spanDays: +spanDays.toFixed(2),
    ...(equity ? { equityByBar: equity } : {}),
    curve,
    monthly,
    maxDD,
    maxDDPct,
    sharpe,
    sortino,
    exposure: n ? openBars / n : 0,
    buyHold: firstClose > 0 ? lastClose / firstClose - 1 : null,
    buyHoldMoney: firstClose > 0 ? (lastClose / firstClose - 1) * cap : null,
    cagr: spanDays > 1 && cap > 0 && endEq > 0 ? Math.pow(endEq / cap, 365 / spanDays) - 1 : null,
    params: src ? parseStrategyParams(src) : {},
    parity: btParity(src)
  };
}
