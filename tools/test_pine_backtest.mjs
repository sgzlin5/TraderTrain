import test from 'node:test';
import assert from 'node:assert/strict';
import { PineTS, Indicator } from '../app/vendor/pinets.backtest.bundle.js';
import { runInThread, toPineBars, preprocessBacktestPine, packPineBars, unpackPineBars, parseInputs } from '../app/src/pineCore.js';
import { fetchStrategyRange, futuresCalendarBounds, analyze, btParity, barsInExecutionRange } from '../app/src/backtest.js';
import { journalReconcileStrategy } from '../app/src/report.js';
import { PropFirmTrade } from '../app/src/propFirmTrade.js';
import { pfEasternTimestamp } from '../app/src/propFirm.js';
import { compactMinuteBars, packMinutePage, fetchLongMinuteRange } from '../app/src/longBacktest.js';
import { parseTickFile } from '../app/src/tickStore.js';
import { captureHistory } from '../app/src/pineHistoryBuffer.js';
import { saveBtArchive, readBtArchive, renameBtArchive, deleteBtArchive, clearBtArchives, BT_KV,
  BT_ARCHIVE_SCHEMA_VERSION, validateArchiveRecord, validateArchiveDetail, archiveExecutionRange } from '../app/src/btArchive.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const MIN = 60_000;
const origin = Date.UTC(2020, 0, 2, 14, 30);
const bar = (minute, open, high = open, low = open, close = open) =>
  ({ timestamp: origin + minute * MIN, open, high, low, close, volume: 1 });
const run = (src, bars, options = {}) => runInThread(PineTS, preprocessBacktestPine(src),
  toPineBars(bars, options.spanMs || MIN), options.inputs || null, options.symbol || 'ES',
  options.spanMs || MIN, { backtest: true, Indicator, ...options });

test('secondary market data uses the requested symbol, timeframe and confirmed close', async () => {
  const primary = Array.from({ length: 10 }, (_, i) => bar(i, 100 + i));
  const nq = primary.map(b => ({ ...b, close: b.close + 500 }));
  const higher = [bar(0, 100, 104, 100, 104), bar(5, 105, 109, 105, 109)];
  const requested = [];
  const src = `//@version=5
indicator("Requests")
plot(request.security("CME_MINI:NQ1!", "1", close), "Other")
plot(request.security(syminfo.tickerid, "5", close), "Higher")
plot(request.security(syminfo.tickerid, "5", close[1], lookahead=barmerge.lookahead_on), "Previous")`;
  const out = await run(src, primary, { loadMarketData: async req => {
    requested.push(req);
    return req.symbol === 'NQ' ? nq : higher;
  } });
  assert.deepEqual(out.series.Other, nq.map(b => b.close));
  assert.deepEqual(out.series.Higher, [null, null, null, null, 104, 104, 104, 104, 104, 109]);
  assert.deepEqual(out.series.Previous, [null, null, null, null, null, 104, 104, 104, 104, 104]);
  assert.ok(requested.every(r => r.endTs === origin + 10 * MIN));
});

test('secondary security tail and gaps_off carry the last confirmed higher-timeframe value', async () => {
  const primary = Array.from({ length: 4 }, (_, i) => bar(i, 100 + i));
  const nq = [{ ...bar(0, 500), timestamp: origin - 5 * MIN, openTime: origin - 5 * MIN,
    closeTime: origin, open: 500, high: 500, low: 500, close: 500, volume: 1 }];
  const src = `//@version=5
indicator("Security tail")
plot(request.security("NQ", "5", close), "Other")`;
  const out = await run(src, primary, { loadMarketData: async () => nq });
  assert.deepEqual(out.series.Other, [500, 500, 500, 500]);

  const same = [bar(0, 500), bar(2, 502), bar(3, 503)];
  const gapSrc = `//@version=5
indicator("Gaps")
plot(request.security("NQ", "1", close), "Off")
plot(request.security("NQ", "1", close, gaps=barmerge.gaps_on), "On")`;
  const gapped = await run(gapSrc, primary, { loadMarketData: async () => same });
  assert.deepEqual(gapped.series.Off, [500, 500, 502, 503]);
  assert.deepEqual(gapped.series.On, [500, null, 502, 503]);
});

test('missing and unsupported secondary data never substitute chart candles', async () => {
  const src = '//@version=5\nindicator("Missing")\nplot(request.security("UNKNOWN", "1", close))';
  await assert.rejects(run(src, [bar(0, 100), bar(1, 101)]), /没有行情/);
  const nq = '//@version=5\nindicator("Empty")\nplot(request.security("NQ", "5", close))';
  const primary = Array.from({ length: 4 }, (_, i) => bar(i, 100));
  await assert.rejects(run(nq, primary, { loadMarketData: async () => [] }), /没有完整行情/);
  const late = [{ ...bar(0, 500), timestamp: origin + 10 * MIN, openTime: origin + 10 * MIN,
    closeTime: origin + 15 * MIN }];
  await assert.rejects(run(nq, primary, { loadMarketData: async () => late }), /没有完整行情/);
  const badTf = '//@version=5\nindicator("Bad TF")\nplot(request.security("NQ", "2D", close))';
  await assert.rejects(run(badTf, primary, { loadMarketData: async () => [] }), /行情不支持周期/);
});

test('nested security evaluates inner requests against their own symbol/timeframe', async () => {
  const primary = Array.from({ length: 10 }, (_, i) => bar(i, 100 + i));
  const gc = primary.map((b, i) => ({ ...b, open: 300 + i, high: 300 + i, low: 300 + i, close: 300 + i }));
  const nq = [bar(0, 500), bar(5, 501)];
  const src = `//@version=6
indicator("Nested")
inner=request.security("GC","1",close)
plot(request.security("NQ","5",inner),"Dependent")
plot(request.security("NQ","5",request.security("GC","1",close)),"Direct")`;
  const out = await run(src, primary, { loadMarketData: async r => r.symbol === 'GC' ? gc : nq });
  const expected = [null, null, null, null, 304, 304, 304, 304, 304, 309];
  assert.deepEqual(out.series.Dependent, expected);
  assert.deepEqual(out.series.Direct, expected);
});

test('custom functions keep nested security call sites independent', async () => {
  const primary = Array.from({ length: 20 }, (_, i) => bar(i, 100));
  const gc = primary.map((b, i) => ({ ...b, open: 300 + i, high: 300 + i, low: 300 + i, close: 300 + i }));
  const nq = [bar(0, 500), bar(5, 501), bar(10, 502), bar(15, 503)];
  const loadMarketData = async r => r.symbol === 'GC' ? gc : nq;
  const wrapper = `//@version=6
indicator("Nested wrapper")
f(s, tf, x) => request.security(s, tf, x)
plot(f("NQ", "5", f("GC", "1", close)), "Nested")`;
  const direct = `//@version=6
indicator("Nested direct")
plot(request.security("NQ","5",request.security("GC","1",close)),"Nested")`;
  const wrapped = await run(wrapper, primary, { loadMarketData });
  const plain = await run(direct, primary, { loadMarketData });
  assert.deepEqual(wrapped.series.Nested, plain.series.Nested);
  assert.equal(wrapped.series.Nested[4], 304);
  const reuse = `//@version=6
indicator("Reuse wrapper")
f(s, tf, x) => request.security(s, tf, x)
plot(f("NQ", "5", close), "NQ")
plot(f("GC", "1", close), "GC")`;
  const reused = await run(reuse, primary, { loadMarketData });
  assert.equal(reused.series.NQ[4], 500);
  assert.equal(reused.series.GC[4], 304);
  const deep = `//@version=6
indicator("Deep wrapper")
g(s, tf, x) => request.security(s, tf, x)
h(s, tf, x) => g(s, tf, x * 2)
plot(h("NQ", "5", g("GC", "1", close)), "Deep")`;
  const nested = await run(deep, primary, { loadMarketData });
  assert.deepEqual(nested.series.Deep, plain.series.Nested.map(v => v == null ? null : v * 2));
  const computed = `//@version=6
indicator("Computed wrapper")
f(s, tf, x) =>
    y = x + 1
    z = request.security(s, tf, y)
    z * 2
plot(f("NQ", "5", f("GC", "1", close)), "Computed")`;
  const calc = await run(computed, primary, { loadMarketData });
  assert.equal(calc.series.Computed[4], 1222);
  assert.equal(calc.series.Computed[19], 1282);
  const conditional = `//@version=6
indicator("Conditional wrapper")
f(s, tf, x, c) =>
    z = c ? request.security(s, tf, x) : 0
    z
plot(f("NQ", "5", close, bar_index % 2 == 0), "Cond")`;
  const cond = await run(conditional, primary, { loadMarketData });
  assert.deepEqual(cond.series.Cond, [null, 0, null, 0, 500, 0, 500, 0, 500, 0, 501, 0, 501, 0, 502, 0, 502, 0, 502, 0]);
  const tuple = `//@version=6
indicator("Tuple wrapper")
f(s, tf) =>
    [a, b] = request.security(s, tf, [close, close + 1])
    b - a
plot(f("NQ", "5"), "Tuple")`;
  const tup = await run(tuple, primary, { loadMarketData });
  assert.deepEqual(tup.series.Tuple, [null, null, null, null, ...Array(16).fill(1)]);
});

test('compact minute history keeps one continuous strategy state across pages and bounds retained lookbacks', async () => {
  const prices = Array.from({ length: 1800 }, (_, i) => bar(i, 100 + Math.round(Math.sin(i * .2) * 20) / 4));
  const src = `//@version=5
strategy("EMA",initial_capital=50000)
a=ta.ema(close,5)
b=ta.ema(close,20)
plot(a)
if ta.crossover(a,b)
    strategy.entry("L",strategy.long,qty=1)
if ta.crossunder(a,b)
    strategy.close("L")`;
  const normal = await run(src, prices);
  const compact = compactMinuteBars([packMinutePage(prices.slice(0, 900)), packMinutePage(prices.slice(900))], 128);
  const result = await runInThread(PineTS, preprocessBacktestPine(src), compact, null, 'ES', MIN,
    { backtest: true, Indicator, strategyOnly: true });
  assert.deepEqual(result.strategy, normal.strategy);
  const baseline = analyze({ bars: prices, strategy: normal.strategy, symbol: 'ES' });
  const summary = analyze({ bars: compact, strategy: result.strategy, symbol: 'ES', includePerBar: false });
  assert.deepEqual(summary.curve, baseline.curve);
  assert.equal(summary.equity, baseline.equity);
  assert.equal('equityByBar' in summary, false);
  const source = { async frame(anchor, span, count) { return prices.filter(b => b.timestamp <= anchor).slice(-count); } };
  const full = await fetchLongMinuteRange({ first: prices[0].timestamp, __btSource: source },
    { startTs: prices[0].timestamp, endTs: prices.at(-1).timestamp });
  assert.equal(full.total, prices.length);
  assert.equal(full.bars.at(-1).close, prices.at(-1).close);
  await assert.rejects(runInThread(PineTS, '//@version=5\nindicator("History")\nplot(close[150])',
    compact, null, 'ES', MIN, { backtest: true, Indicator, strategyOnly: true }), /超过 128 根/);
});

test('long cross-symbol requests preserve numeric alignment after secondary history is released', async () => {
  const primary = Array.from({ length: 1200 }, (_, i) => bar(i, 100));
  const other = primary.map((b, i) => ({ ...b, open: 500 + i % 20, high: 500 + i % 20,
    low: 500 + i % 20, close: 500 + i % 20 }));
  const src = `//@version=5
strategy("Cross",initial_capital=50000,process_orders_on_close=true)
v=request.security("NQ","1",ta.ema(close,5))
if ta.crossover(v,510)
    strategy.entry("L",strategy.long,qty=1)
if ta.crossunder(v,510)
    strategy.close("L")`;
  const ordinary = await run(src, primary, { loadMarketData: async () => other });
  const compact = compactMinuteBars([packMinutePage(primary)], 64);
  const secondary = compactMinuteBars([packMinutePage(other)], 64);
  const r = await runInThread(PineTS, src, compact, null, 'ES', MIN,
    { backtest: true, Indicator, strategyOnly: true, loadMarketData: async () => secondary });
  assert.deepEqual(r.strategy.closed, ordinary.strategy.closed);
  assert.equal(r.strategy.equity, ordinary.strategy.equity);
});

test('week/month candles use New York session boundaries, DST and completed periods only', async () => {
  const dates = [];
  for (let day = 1; day <= 31; day++) {
    const date = new Date(Date.UTC(2020, 2, day));
    if (date.getUTCDay() > 0 && date.getUTCDay() < 6) dates.push(date);
  }
  const hours = dates.flatMap((date, i) => {
    const previous = new Date(date.getTime() - 1440 * MIN).toISOString().slice(0, 10);
    const start = pfEasternTimestamp(previous, 18 * 60);
    return Array.from({ length: 23 }, (_, h) => ({ ...bar(0, 100 + i), timestamp: start + h * 60 * MIN }));
  });
  const source = { async frame(anchor, span, count) { return hours.filter(b => b.timestamp <= anchor).slice(-count); } };
  const profile = { symbol: 'ES', first: hours[0].timestamp, last: hours.at(-1).timestamp, __btSource: source };
  const endTs = pfEasternTimestamp('2020-03-31', 17 * 60) - MIN;
  const weeks = await fetchStrategyRange(profile, { startTs: profile.first, endTs, spanMs: 7 * 1440 * MIN, timeframe: '1W' });
  assert.equal(weeks.total, 4);
  assert.equal(weeks.bars[0].timestamp, Date.UTC(2020, 2, 1, 23));
  assert.equal(weeks.bars[1].timestamp, Date.UTC(2020, 2, 8, 22));
  assert.equal(futuresCalendarBounds(weeks.bars[1].timestamp, '1W').closeTime, Date.UTC(2020, 2, 13, 21));
  const month = await fetchStrategyRange(profile, { startTs: profile.first, endTs, spanMs: 30 * 1440 * MIN, timeframe: '1M' });
  assert.equal(month.total, 1);
  assert.equal(month.bars[0].closeTime, endTs + MIN);
  const incomplete = await fetchStrategyRange(profile, { startTs: profile.first, endTs: endTs - MIN, spanMs: 30 * 1440 * MIN, timeframe: '1M' });
  assert.equal(incomplete.total, 0);
});

test('capture history stores numeric tuples compactly across page boundaries', () => {
  const capture = captureHistory();
  capture.push(1);
  capture.push(false);
  capture.push(true);
  capture.push(undefined);
  capture.push(null);
  capture.push([1, NaN, false, null]);
  capture.push('text');
  capture.push({ a: 1 });
  assert.equal(capture.values.length, 8);
  assert.equal(capture.values[0], 1);
  assert.equal(capture.values[1], false);
  assert.equal(capture.values[2], true);
  assert.equal(capture.values[3], undefined);
  assert.equal(capture.values[4], null);
  assert.deepEqual(capture.values[5], [1, NaN, false, null]);
  assert.equal(capture.values[6], 'text');
  assert.deepEqual(capture.values[7], { a: 1 });
  for (let i = 8; i < 70_000; i++) capture.push([i, i + 1, i + 2, i + 3]);
  assert.equal(capture.values.length, 70_000);
  assert.deepEqual(capture.values[65_535], [65_535, 65_536, 65_537, 65_538]);
  assert.deepEqual(capture.values[65_536], [65_536, 65_537, 65_538, 65_539]);
  assert.deepEqual(capture.values[69_999], [69_999, 70_000, 70_001, 70_002]);
  assert.equal(capture.values[-1], undefined);
  assert.equal(capture.values[70_000], undefined);
});

test('compact minute history keeps tuple security requests aligned', async () => {
  const primary = Array.from({ length: 300 }, (_, i) => bar(i, 100));
  const other = primary.map((b, i) => ({ ...b, open: 500, high: 500, low: 500, close: 500 + (i % 2) }));
  const src = `//@version=6
strategy("Tuple",process_orders_on_close=true,initial_capital=50000)
[a,b] = request.security("NQ","1",[close, close + 1])
if bar_index == 5
    strategy.entry("L",strategy.long,qty=1)
if a == 500
    strategy.close("L")`;
  const ordinary = await run(src, primary, { loadMarketData: async () => other });
  const compact = compactMinuteBars([packMinutePage(primary)], 64);
  const secondary = compactMinuteBars([packMinutePage(other)], 64);
  const result = await runInThread(PineTS, src, compact, null, 'ES', MIN,
    { backtest: true, Indicator, strategyOnly: true, loadMarketData: async () => secondary });
  assert.deepEqual(result.strategy.closed, ordinary.strategy.closed);
  assert.equal(result.strategy.equity, ordinary.strategy.equity);
});

test('Tick parser preserves same-timestamp sequence and rejects OHLC or unordered input', async () => {
  const file = text => new File([text], 'ticks.csv');
  const parsed = await parseTickFile(file('timestamp,price\n2020-01-02T14:30:00.001Z,100\n2020-01-02T14:30:00.001Z,101\n'));
  assert.deepEqual([...parsed.pages[0].data], [origin + 1, 100, origin + 1, 101]);
  await assert.rejects(parseTickFile(file('time,open,high,low,close\n2020-01-02T14:30:00Z,1,2,1,2')), /不接受 K 线/);
  await assert.rejects(parseTickFile(file('timestamp,price\n2020-01-02T14:30:01Z,100\n2020-01-02T14:30:00Z,101')), /升序/);
});

test('true tick sequence controls execution and incomplete tick data is rejected', async () => {
  const primary = [bar(0, 100), bar(1, 100, 106, 95, 100), bar(2, 100)];
  const ticks = [{ timestamp: origin, price: 100 },
    ...[100, 104, 106, 95, 100].map((price, i) => ({ timestamp: origin + MIN + i * 1000, price })),
    { timestamp: origin + 2 * MIN, price: 100 }];
  const src = `//@version=5
strategy("Tick",process_orders_on_close=true,initial_capital=50000)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
    strategy.exit("X","L",stop=96,limit=104)`;
  const r = await run(src, primary, { loadTicks: async (from, to) => ticks.filter(t => t.timestamp >= from && t.timestamp < to) });
  assert.equal(r.strategy.closed[0].exit_price, 104);
  assert.equal(r.strategy.closed[0].exit_time, origin + MIN + 1000);
  await assert.rejects(run(src, primary, { loadTicks: async (from, to) =>
    ticks.filter(t => t.timestamp >= from && t.timestamp < to && t.price !== 106) }), /Tick 行情缺失/);
});

test('tick process_orders_on_close records the final tick time', async () => {
  const primary = [
    { ...bar(0, 100, 102, 100, 102), openTime: origin, closeTime: origin + MIN },
    { ...bar(1, 102, 105, 102, 105), openTime: origin + MIN, closeTime: origin + 2 * MIN }
  ];
  const ticks = [
    { timestamp: origin, price: 100 },
    { timestamp: origin + 30_000, price: 102 },
    { timestamp: origin + 59_000, price: 102 },
    { timestamp: origin + MIN, price: 102 },
    { timestamp: origin + MIN + 59_500, price: 105 }
  ];
  const src = `//@version=5
strategy("Tick close",process_orders_on_close=true,initial_capital=50000)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
if bar_index==1
    strategy.close("L")`;
  const r = await run(src, primary, { loadTicks: async (from, to) =>
    ticks.filter(t => t.timestamp >= from && t.timestamp < to) });
  assert.equal(r.strategy.closed[0].entry_price, 102);
  assert.equal(r.strategy.closed[0].exit_price, 105);
  assert.equal(r.strategy.closed[0].entry_time, origin + 59_000);
  assert.equal(r.strategy.closed[0].exit_time, origin + MIN + 59_500);
});

test('archive detail, rename, deletion, retention and failed transactions preserve records', async () => {
  let data = new Map();
  const transact = async work => {
    const next = new Map(structuredClone([...data]));
    const result = await work({ get: async k => next.get(k), set: async (k, v) => next.set(k, v),
      remove: async k => next.delete(k), keys: async () => [...next.keys()] });
    data = next; return result;
  };
  const detailFor = i => ({ src: 'strategy("a")', summary: { rows: [{ i: 1, side: '多', qty: 1,
    entryTime: origin, entryPrice: 100, exitTime: origin + MIN, exitPrice: 101, pnl: 1,
    commission: 0, entryCommission: 0, bars: 1, id: `t${i}`, exitId: 'X' }] } });
  for (let i = 0; i < 32; i++) await saveBtArchive({ id: String(i), name: 'old' }, detailFor(i), transact);
  assert.equal(data.get(BT_KV).length, 30);
  assert.equal(await readBtArchive('0', transact), null);
  assert.equal(data.has('bt:detail:0'), false);
  await renameBtArchive('31', 'renamed', transact);
  const loaded = await readBtArchive('31', transact);
  assert.equal(loaded.record.name, 'renamed');
  assert.equal(loaded.detail.summary.rows[0].id, 't31');
  await assert.rejects(saveBtArchive({ id: 'failed' }, detailFor('failed'), async () => { throw new Error('quota'); }), /quota/);
  assert.equal(await readBtArchive('failed', transact), null);
  assert.equal(await deleteBtArchive('31', transact), 29);
  assert.equal(data.has('bt:detail:31'), false);
  await clearBtArchives(transact);
  assert.deepEqual(data.get(BT_KV), []);
  assert.equal(data.size, 1);
});

test('archive schema v2 carries executionRange and validates legacy records', () => {
  assert.equal(BT_ARCHIVE_SCHEMA_VERSION, 2);
  const range = { from: origin, to: origin + 10 * MIN, bars: 11, endedAt: origin + 6 * MIN,
    endReason: 'drawdown', finalPrice: 97.5 };
  const record = { id: 'bt-schema', schemaVersion: 2, name: '策略', symbol: 'ES',
    from: origin, to: origin + 10 * MIN, bars: 11, hasDetail: true, executionRange: range };
  const detail = { schemaVersion: 2, src: 'strategy("s")', summary: { rows: [] },
    request: { startTs: origin, endTs: origin + 10 * MIN }, range: { from: origin, to: origin + 10 * MIN },
    executionRange: range,
    marketData: [{ id: 'ES-1m', symbol: 'ES', first: origin, last: origin + 10 * MIN,
      priceScale: 1000, zeroVolume: false, chunks: [{ key: 'ES/2020' }], live: null }],
    tickData: [{ id: 'tick-1', first: origin, last: origin + MIN, count: 2,
      pages: [{ key: 'ticks:ES:tick-1:0', first: origin, last: origin + MIN, count: 2 }] }] };
  assert.equal(validateArchiveRecord(record), record);
  assert.equal(validateArchiveDetail(detail), detail);
  assert.deepEqual(archiveExecutionRange(record, detail), range);
  assert.equal(archiveExecutionRange({ id: 'old' }, null), null);
  validateArchiveRecord({ id: 'legacy', name: 'old' });
  validateArchiveDetail({ src: 'x', summary: {} });
  assert.throws(() => validateArchiveRecord({ id: 'bad', executionRange: { from: 2, to: 1, bars: 1 } }), /区间/);
  assert.throws(() => validateArchiveDetail({ src: 'x', summary: {}, tickData: [{ id: 't', pages: [{ key: 1 }] }] }), /Tick/);
});

test('PF protection rejects a target that consumes the stop quantity', async () => {
  const prices = [bar(0, 100), bar(1, 100, 100, 90, 90)];
  const blocked = `//@version=5
strategy("PF protection", process_orders_on_close=true)
if bar_index == 0
    strategy.entry("L", strategy.long, qty=1)
    strategy.exit("TP", "L", limit=200, qty=1)
    strategy.exit("SL", "L", stop=96, qty=1)`;
  const rejected = await run(blocked, prices, { pf: true });
  assert.equal(rejected.exam.rejected, 1);
  assert.equal(rejected.strategy.closed.length, 0);
  const allowed = `//@version=5
strategy("PF protection", process_orders_on_close=true)
if bar_index == 0
    strategy.entry("L", strategy.long, qty=1)
    strategy.exit("SL", "L", stop=96, qty=1)
    strategy.exit("TP", "L", limit=200, qty=1)`;
  const accepted = await run(allowed, prices, { pf: true });
  assert.equal(accepted.strategy.closed[0].exit_price, 96);
  assert.equal(accepted.strategy.closed[0].profit, -203.5);
});

test('PF partial stops fill at their own levels instead of liquidating the whole position', async () => {
  const src = `//@version=5
strategy("PF partial", process_orders_on_close=true, pyramiding=2)
if bar_index == 0
    strategy.entry("A", strategy.long, qty=1)
    strategy.entry("B", strategy.long, qty=1)
    strategy.exit("XA", "A", stop=99)
    strategy.exit("XB", "B", stop=70)`;
  const r = await run(src, [bar(0, 100), bar(1, 100, 100, 70, 70), bar(2, 70)], { pf: true });
  assert.equal(r.strategy.closed.length, 2);
  assert.deepEqual(r.strategy.closed.map(t => t.exit_price), [99, 70]);
  assert.equal(r.strategy.closed.reduce((sum, t) => sum + t.profit, 0), -1557);
  assert.equal(r.exam.status, 'failed');
  assert.equal(r.exam.reason, 'range_expired');
});

test('PF passes only after multi-day profits and stops its execution range at the target bar', async () => {
  const prices = [];
  for (let day = 0; day < 4; day++) {
    const t = Date.UTC(2020, 0, 6 + day, 14, 30);
    prices.push({ ...bar(0, 100), timestamp: t }, { ...bar(1, 106), timestamp: t + MIN },
      { ...bar(2, 106), timestamp: t + 435 * MIN });
  }
  prices.push({ ...bar(0, 106), timestamp: Date.UTC(2020, 11, 31, 14, 30) });
  const src = `//@version=5
strategy("PF",pyramiding=1,process_orders_on_close=true)
if bar_index % 3 == 0
    strategy.entry("L",strategy.long,qty=4)
    strategy.exit("X","L",stop=90)
if bar_index % 3 == 1
    strategy.close("L")`;
  const r = await run(src, prices, { pf: true });
  assert.equal(r.exam.status, 'passed');
  assert.equal(r.exam.execution.endReason, 'target');
  assert.equal(r.exam.execution.bars, 7);
  assert.equal(r.exam.day, '2020-01-08');
  const bars = barsInExecutionRange(prices, r.exam.execution);
  const report = analyze({ bars, strategy: r.strategy, symbol: 'ES' });
  assert.equal(report.bars, 7);
  assert.equal(report.spanDays, 2);
});

test('input parser keeps literal generic defaults and skips expression-only defaults', () => {
  const src = `//@version=5
strategy("inputs")
txt='1.0'
a=input(10,"A")
b=input(false,"B")
c=input(close,"C")
d=input.int(14,"D")
e=input.string(txt,"E")
f=input.time(timestamp("Feb 01 2021 23:59:59"),"F")`;
  const parsed = Object.fromEntries(parseInputs(src).map(item => [item.name, item]));
  assert.equal(parsed.a.def, 10);
  assert.equal(parsed.a.literal, true);
  assert.equal(parsed.b.def, false);
  assert.equal(parsed.b.literal, true);
  assert.equal(parsed.c.def, 'close');
  assert.equal(parsed.c.literal, true);
  assert.equal(parsed.d.def, 14);
  assert.equal(parsed.e.def, '1.0');
  assert.equal(parsed.e.literal, true);
  assert.equal(parsed.f.literal, false);
});

test('historical barstate is confirmed even on the last bar and uses New York time', async () => {
  const src = `//@version=5
indicator("State")
plot(barstate.islastconfirmedhistory ? 1 : 0, "Last")
plot(barstate.isconfirmed ? 1 : 0, "Confirmed")
plot(barstate.isrealtime ? 1 : 0, "Live")
plot(hour, "Hour")`;
  const out = await run(src, [bar(0, 100), bar(1, 101), bar(2, 102)]);
  assert.deepEqual(out.series.Last, [0, 0, 1]);
  assert.deepEqual(out.series.Confirmed, [1, 1, 1]);
  assert.deepEqual(out.series.Live, [0, 0, 0]);
  assert.deepEqual(out.series.Hour, [9, 9, 9]);
  assert.match(preprocessBacktestPine('plot(close, "barstate.isconfirmed")'), /"barstate.isconfirmed"/);
});

test('backtest transfers preserve OHLCV and shortened session close times', () => {
  const bars = [{ ...bar(0, 100, 103, 99, 101), openTime: origin, closeTime: origin + 10 * MIN }];
  assert.deepEqual(unpackPineBars(packPineBars(bars, 15 * MIN)), bars);
});

test('input overrides apply before the first strategy evaluation', async () => {
  const src = `//@version=5
strategy("Input",process_orders_on_close=true)
qty=input.int(1,"Lots")
if bar_index==0
    strategy.entry("L",strategy.long,qty=qty)`;
  const r = await run(src, [bar(0, 100), bar(1, 101)], { inputs: { Lots: 3 } });
  assert.equal(r.strategy.open[0].size, 3);
});

test('lower timeframe fills follow the actual minute sequence instead of primary bar extremes', async () => {
  const primary = [bar(0, 100), bar(5, 100, 106, 95, 100), bar(10, 100)];
  const minutes = [bar(5, 100, 106, 100, 105), bar(6, 105, 105, 99, 99),
    bar(7, 99, 99, 95, 95), bar(8, 95, 98, 95, 98), bar(9, 98, 100, 98, 100),
    ...Array.from({ length: 5 }, (_, i) => bar(10 + i, 100))];
  const script = extra => `//@version=5
strategy("Bracket", initial_capital=50000, process_orders_on_close=true${extra})
if bar_index == 0
    strategy.entry("L", strategy.long, qty=1)
    strategy.exit("X", "L", stop=96, limit=104)`;
  const ordinary = await run(script(''), primary, { spanMs: 5 * MIN });
  const precise = await run(script(', use_bar_magnifier=true'), primary, { spanMs: 5 * MIN,
    loadMarketData: async ({ startTs, endTs }) => minutes.filter(b => b.timestamp >= startTs && b.timestamp < endTs) });
  assert.equal(ordinary.strategy.closed[0].exit_price, 96);
  assert.equal(precise.strategy.closed[0].exit_price, 104);
  assert.equal(btParity(script(', use_bar_magnifier=true')).magnifier, true);
  await assert.rejects(run(script(', use_bar_magnifier=true'), primary, { spanMs: 5 * MIN }), /需要已导入/);
});

test('PF higher-timeframe runs expose actual minute verification and 1m runs keep it disabled', async () => {
  const minutes = Array.from({ length: 30 }, (_, i) => {
    const open = 100 + Math.sin(i / 5);
    const close = 100 + Math.sin((i + 1) / 5);
    return bar(i, open, Math.max(open, close) + 1, Math.min(open, close) - 1, close);
  });
  const span = 5 * MIN;
  const primary = [];
  for (const minute of minutes) {
    const bucket = Math.floor(minute.timestamp / span) * span;
    let cur = primary.at(-1);
    if (!cur || cur.timestamp !== bucket) {
      cur = {
        timestamp: bucket, openTime: bucket, closeTime: bucket + span,
        open: minute.open, high: minute.high, low: minute.low, close: minute.close, volume: minute.volume,
      };
      primary.push(cur);
    } else {
      cur.high = Math.max(cur.high, minute.high);
      cur.low = Math.min(cur.low, minute.low);
      cur.close = minute.close;
      cur.volume += minute.volume;
    }
  }
  const src = '//@version=5\nstrategy("PF minutes", process_orders_on_close=true)';
  const loadMarketData = async ({ startTs, endTs }) =>
    minutes.filter(minute => minute.timestamp >= startTs && minute.timestamp < endTs);
  const out = await run(src, primary, { spanMs: span, pf: true, loadMarketData });
  assert.ok(out.minuteVerification, 'higher-timeframe PF run must report minute verification');
  assert.equal(out.minuteVerification.bars, minutes.length);
  assert.equal(out.minuteVerification.periodMin, 5);
  assert.equal(out.minuteVerification.from, minutes[0].timestamp);
  assert.equal(out.minuteVerification.to, minutes.at(-1).timestamp);
  assert.equal(out.minuteVerification.coverageStartTs, primary[0].openTime);
  assert.equal(out.minuteVerification.coverageEndTs, primary.at(-1).closeTime - MIN);
  const single = await run(src, minutes, { spanMs: MIN, pf: true });
  assert.equal(single.minuteVerification, null);
});

test('PF mode enforces protection, contract limits, fixed fees and range expiry', async () => {
  const src = (qty, stop) => `//@version=5
strategy("PF", initial_capital=100000, commission_value=0, process_orders_on_close=true)
if bar_index == 0
    strategy.entry("L",strategy.long,qty=${qty})
${stop ? '    strategy.exit("X","L",stop=90)' : ''}`;
  const prices = [bar(0, 100), bar(1, 101), bar(2, 102)];
  for (const [qty, stop] of [[1, false], [5, true]]) {
    const r = await run(src(qty, stop), prices, { pf: true });
    assert.equal(r.exam.rejected, 1);
    assert.equal(r.strategy.closed.length, 0);
  }
  const r = await run(src(5, true), prices, { pf: true, symbol: 'MES' });
  assert.equal(r.strategy.initial_capital, 50000);
  assert.equal(r.strategy.pointValue, 5);
  assert.equal(r.strategy.closed.length, 1);
  assert.equal(r.strategy.closed[0].commission, 6.1);
  assert.equal(r.strategy.open.length, 0);
  assert.equal(r.exam.reason, 'range_expired');
  const report = analyze({ bars: prices, strategy: r.strategy, symbol: 'ES' });
  assert.equal(report.equity, r.strategy.equity);
  assert.equal(journalReconcileStrategy(r.strategy, 'MES').ok, true);
});

test('normal strategy backtest honors the configured account capital', async () => {
  const src = `//@version=5
strategy("Capital", initial_capital=100000, commission_value=0, process_orders_on_close=true)
if bar_index == 0
    strategy.entry("L", strategy.long, qty=1)`;
  const prices = [bar(0, 100), bar(1, 101), bar(2, 102)];
  const normal = await run(src, prices);
  assert.equal(normal.strategy.initial_capital, 100000);
  const custom = await run(src, prices, { capital: 25000 });
  assert.equal(custom.strategy.initial_capital, 25000);
  assert.equal(custom.strategy.equity, 25100);
});

test('PF liquidation matches manual assessment for both protective stops and adverse drawdown', async () => {
  const prices = [bar(0, 100), bar(1, 100, 101, 40, 50), bar(2, 50)];
  const src = stop => `//@version=5
strategy("PF", process_orders_on_close=true)
if bar_index == 0
    strategy.entry("L", strategy.long, qty=1)
    strategy.exit("X", "L", stop=${stop})`;
  const protective = await run(src(90), prices, { pf: true });
  assert.equal(protective.strategy.closed[0].exit_price, 90);
  assert.equal(protective.exam.reason, 'range_expired');
  const floor = await run(src(50), prices, { pf: true });
  assert.equal(floor.exam.reason, 'drawdown');
  const manual = new PropFirmTrade({ symbol: 'ES', startTs: prices[0].timestamp, startPrice: 100 });
  assert.equal(manual.openMarket('long', 100, prices[0], { sl: 50 }).ok, true);
  manual.onBar(prices[1]);
  assert.equal(floor.strategy.closed[0].exit_price, manual.trades[0].exit);
  assert.equal(floor.strategy.closed[0].profit, manual.trades[0].pnl);
  assert.equal(floor.strategy.open.length, 0);
});

test('PF minute-bar strategy and manual exam use the same conservative stop/target order', async () => {
  const prices = [bar(0, 100), bar(1, 100, 108, 94, 100), bar(2, 100)];
  const src = `//@version=5
strategy("PF",process_orders_on_close=true)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
    strategy.exit("X","L",stop=95,limit=106)`;
  const r = await run(src, prices, { pf: true });
  const manual = new PropFirmTrade({ symbol: 'ES', startTs: prices[0].timestamp, startPrice: 100 });
  manual.openMarket('long', 100, prices[0], { sl: 95, tp: 106 });
  manual.onBar(prices[1]);
  assert.equal(r.strategy.closed[0].exit_price, manual.trades[0].exit);
  assert.equal(r.strategy.closed[0].profit, manual.trades[0].pnl);
});

test('PF intrabar limit entry defers take-profit until the following minute, as in manual replay', async () => {
  const prices = [bar(0, 100), bar(1, 100, 107, 98, 104), bar(2, 104, 106, 103, 105)];
  const src = `//@version=5
strategy("PF")
if bar_index==0
    strategy.entry("L",strategy.long,qty=1,limit=99)
    strategy.exit("X","L",stop=95,limit=105)`;
  const r = await run(src, prices, { pf: true });
  const manual = new PropFirmTrade({ symbol: 'ES', startTs: prices[0].timestamp, startPrice: 100 });
  manual.placeOrder('long', 'limit', prices[0], { price: 99, sl: 95, tp: 105 });
  manual.onBar(prices[1]);
  assert.equal(manual.trades.length, 0);
  manual.onBar(prices[2]);
  assert.equal(r.strategy.closed[0].exit_time, manual.trades[0].closeTs);
  assert.equal(r.strategy.closed[0].profit, manual.trades[0].pnl);
});

test('PF rejects pending orders that exceed the combined position limit', async () => {
  const src = `//@version=5
strategy("PF",pyramiding=10)
if bar_index==0
    strategy.entry("A",strategy.long,qty=3,limit=99)
    strategy.exit("A-close","A",stop=90)
    strategy.entry("B",strategy.long,qty=3,limit=99)
    strategy.exit("B-close","B",stop=90)`;
  const r = await run(src, [bar(0, 100), bar(1, 100, 101, 98, 100), bar(2, 100)], { pf: true });
  assert.equal(r.exam.rejected, 1);
  assert.equal(r.strategy.closed.length, 1);
  assert.equal(r.strategy.closed[0].size, 3);
});

test('a favorable segment before a stop entry cannot trigger a retroactive PF liquidation', async () => {
  const src = `//@version=5
strategy("PF")
if bar_index==0
    strategy.entry("L",strategy.long,qty=1,stop=150)
    strategy.exit("X","L",stop=140)`;
  const r = await run(src, [bar(0, 100), bar(1, 100, 160, 100, 160), bar(2, 160)], { pf: true });
  assert.equal(r.strategy.closed[0].entry_price, 150);
  assert.equal(r.strategy.closed[0].exit_price, 160);
  assert.equal(r.exam.reason, 'range_expired');
});

test('PF forces daily settlement at 16:45 New York time and blocks new entries', async () => {
  const start = Date.UTC(2020, 0, 2, 21, 43);
  const prices = [100, 101, 102, 103].map((p, i) => ({ ...bar(i, p), timestamp: start + i * MIN }));
  const src = `//@version=5
strategy("PF",process_orders_on_close=true)
if bar_index == 0 or bar_index == 2
    strategy.entry("L",strategy.long,qty=1)
    strategy.exit("X","L",stop=80)`;
  const out = await run(src, prices, { pf: true });
  assert.equal(out.strategy.closed[0].exit_price, 102);
  assert.equal(out.strategy.closed[0].exit_time, start + 2 * MIN);
  assert.equal(out.strategy.open.length, 0);
  assert.equal(out.exam.rejected, 1);
});

test('PF passes only after multi-day profits meet the consistency requirement', async () => {
  const prices = [];
  for (let day = 0; day < 4; day++) {
    const t = Date.UTC(2020, 0, 6 + day, 14, 30);
    prices.push({ ...bar(0, 100), timestamp: t }, { ...bar(1, 106), timestamp: t + MIN },
      { ...bar(2, 106), timestamp: t + 435 * MIN });
  }
  const src = `//@version=5
strategy("PF",pyramiding=1,process_orders_on_close=true)
if bar_index % 3 == 0
    strategy.entry("L",strategy.long,qty=4)
    strategy.exit("X","L",stop=90)
if bar_index % 3 == 1
    strategy.close("L")`;
  const r = await run(src, prices, { pf: true });
  assert.equal(r.exam.status, 'passed');
  assert.equal(r.strategy.closed.length, 3);
  assert.ok(r.strategy.equity > 53000);
});

test('futures daily candles align with evening session and exclude an incomplete trading day', async () => {
  const start = Date.UTC(2020, 0, 2, 23);
  const hours = Array.from({ length: 25 }, (_, i) => ({ ...bar(i, 100 + i), timestamp: start + i * 60 * MIN }));
  const source = { async frame(anchor) { return hours.filter(b => b.timestamp <= anchor); } };
  const profile = { symbol: 'ES', first: start, last: hours.at(-1).timestamp, __btSource: source };
  const opts = { startTs: start, spanMs: 1440 * MIN, endTs: start + 22 * 60 * MIN + 59 * MIN };
  const result = await fetchStrategyRange(profile, opts);
  assert.equal(result.bars.length, 1);
  assert.equal(result.bars[0].timestamp, start);
  assert.equal(result.bars[0].closeTime, start + 23 * 60 * MIN);
  assert.equal(result.bars[0].close, 122);
  const partial = await fetchStrategyRange(profile, { ...opts, endTs: opts.endTs - MIN });
  assert.equal(partial.bars.length, 0);
});
