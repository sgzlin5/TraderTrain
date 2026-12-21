import test from 'node:test';
import assert from 'node:assert/strict';
import { registerNativeVelaIndicators, registerSmcVelaIndicators, registerSmcLayers, registerTradeMarksLayer, registerBtTradesLayer, wireSmcLayerTriggers, updateSmcLayers, repaintBtTrades } from '../app/src/vela-ind.js';
import { flow, setTradeMarks, setBtTrades, setFlow } from '../app/src/layerBus.js';
import { BarSource } from '../app/src/source.js';
import { TTFeed } from '../app/src/vela-data.js';
import { CUSTOM_INDS } from '../app/src/customIndicators.js';
import { rowAt } from '../app/src/indState.js';

const registered = new Map();
globalThis.window = { VelaSDK: { registerNativeIndicator: (definition) => registered.set(definition.type, definition) } };
registerNativeVelaIndicators();
registerSmcVelaIndicators();
const bars = [
  { time: 1000, open: 10, high: 11, low: 9, close: 10, volume: 8 },
  { time: 2000, open: 10, high: 12, low: 9, close: 9, volume: 12 },
  { time: 3000, open: 9, high: 12, low: 8, close: 11, volume: 7 },
];

test('a 1m seek reserves history across a weekend and keeps a disconnected year out of the window', async () => {
  const minute = 60_000;
  const monday = Date.parse('2024-09-23T07:00:00Z');
  const friday = Date.parse('2024-09-20T20:59:00Z');
  const nextYear = Date.parse('2025-09-23T07:00:00Z');
  const data = [friday - minute, friday, monday, monday + minute, nextYear, nextYear + minute]
    .map(timestamp => ({ timestamp, open: 10, high: 11, low: 9, close: 10, volume: 1 }));
  const source = Object.create(BarSource.prototype);
  source.frame1m = async (to, cap) => data.filter(bar => bar.timestamp <= to).slice(-cap);
  const feed = new TTFeed({ profile: { last: nextYear + minute } }, source);
  const load = to => feed.load({ timeframe: '1m', bars: 10, visibleRange: { from: to - 3 * minute, to: to + minute - 1 } });
  assert.deepEqual((await load(monday)).map(bar => bar.time), [friday - minute, friday, monday, monday + minute]);
  assert.deepEqual((await load(nextYear)).map(bar => bar.time), [nextYear, nextYear + minute]);
});

function run(type, data = bars) {
  const emitted = [];
  registered.get(type).create().start({ bars: () => data, emit: value => emitted.push(value) }, {});
  return emitted.at(-1);
}
test('native indicator instances can be stopped before a market reset', () => {
  for (const type of ['TT_SMC_MST', 'TT_EMA']) {
    const output = [];
    const instance = registered.get(type).create();
    instance.start({ bars: () => bars, emit: x => output.push(x) }, {});
    assert.equal(typeof instance.stop, 'function', `${type}: Vela must be able to stop the instance`);
    instance.stop();
    const count = output.length;
    instance.onBars();
    assert.equal(output.length, count, `${type}: stopped instance must not emit again`);
  }
});

test('native figure series retains chart time', () => {
  const s = run('TT_EMA').series[0];
  assert.deepEqual(s.points.map(p => p.time), bars.map(b => b.time));
});

test('ordinary native indicator tails match full calculations through corrections, append and seek', () => {
  const minute = 60000, start = Date.UTC(2024, 0, 1, 21, 0);
  const candle = (i, time = start + i * minute) => ({ time, open: 3000 + Math.sin(i), high: 3002 + Math.sin(i),
    low: 2998 + Math.sin(i), close: 3000 + Math.sin(i * 0.8), volume: i % 3 ? 5 + i : 0 });
  let market = Array.from({ length: 230 }, (_, i) => candle(i));
  const scope = {}, entries = [];
  for (const tpl of CUSTOM_INDS) {
    const def = registered.get('TT_' + tpl.name);
    const entry = { tpl, instance: def.create(), inputs: def.defaultInputs(), output: null };
    entry.instance.start({ data: scope, bars: () => market, emit: value => { entry.output = value; } }, entry.inputs);
    entries.push(entry);
  }
  function verify() {
    const business = market.map(({ time, ...bar }) => ({ ...bar, timestamp: time }));
    for (const { tpl, inputs, output } of entries) {
      const params = (tpl.calcParams || []).map((d, i) => inputs['p' + i] ?? d);
      const expected = tpl.calc(business, { calcParams: params });
      for (const [i, fig] of tpl.figures.entries()) {
        assert.deepEqual(output.series[i].points, expected.map((row, j) => ({
          time: market[j].time, value: row[fig.key] ?? null
        })), tpl.name + ':' + fig.key);
      }
      assert.deepEqual(rowAt(scope, tpl.name, market.at(-1).time), expected.at(-1), tpl.name);
    }
  }
  const tick = () => { for (const { instance } of entries) instance.onBars(); verify(); };
  verify();
  const oldOutput = entries[3].output;
  const oldTail = { ...oldOutput.series[0].points.at(-1) };
  market.at(-1).close += 1; market.at(-1).volume += 3;
  tick();
  assert.deepEqual(oldOutput.series[0].points.at(-1), oldTail, 'published point was mutated');
  market.push(candle(230)); tick();
  // Correct an earlier candle in place, then append a day with a market gap.
  market[10].close += 0.5; tick();
  market.push(candle(231, Date.UTC(2024, 0, 4, 0, 0))); tick();
  market.push(candle(232, Date.UTC(2024, 0, 4, 0, 1))); tick();
  // A hidden instance can miss one or more input revisions.
  market.at(-1).volume += 2;
  entries.slice(1).forEach(({ instance }) => instance.onBars());
  market.at(-1).close += 0.4;
  tick();
  // Rewind and prepend are not tail updates.
  market = market.slice(0, 50); tick();
  market = [candle(-1), ...market]; tick();
  for (const entry of entries) {
    if (entry.tpl.calcParams?.length) {
      entry.inputs = { ...entry.inputs, p0: entry.tpl.name === 'AVWAP' ? 0 : 9 };
      entry.instance.setInputs(entry.inputs);
    }
  }
  verify();
  market.push(candle(50)); tick();
  entries.forEach(({ instance }) => instance.stop());
});

test('SMC structure and higher-timeframe checkpoints match fresh indicators through replay changes', () => {
  const minute = 60000, start = Date.UTC(2024, 0, 2);
  const candle = (i, time = start + i * minute) => {
    const close = 3000 + 25 * Math.sin(i / 25) + 9 * Math.sin(i / 7) + i / 30;
    return { time, open: close - Math.sin(i), high: close + 2, low: close - 2, close, volume: i % 17 + 1 };
  };
  let market = Array.from({ length: 1200 }, (_, i) => candle(i));
  const scope = {}, entries = ['TT_SMC_MST', 'TT_SMC_HTF', 'TT_SMC_ICT', 'TT_SMC_FVG'].map(type => {
    const def = registered.get(type);
    const entry = { type, def, instance: def.create(), inputs: def.defaultInputs(), output: null, emissions: 0 };
    entry.instance.start({ data: scope, bars: () => market, emit: value => { entry.output = value; entry.emissions++; } }, entry.inputs);
    return entry;
  });
  const verify = () => {
    for (const entry of entries) {
      let reference;
      const instance = entry.def.create();
      instance.start({ bars: () => market, emit: value => { reference = value; } }, entry.inputs);
      assert.deepEqual(entry.output, reference, entry.type);
      instance.stop();
    }
  };
  const tick = () => { entries.forEach(({ instance }) => instance.onBars()); verify(); };
  verify();
  const emissions = entries[0].emissions;
  tick();
  assert.equal(entries[0].emissions, emissions, 'unchanged MST data should reuse its structure');
  const published = structuredClone(entries[0].output), oldOutput = entries[0].output;
  market.at(-1).high += 25; market.at(-1).close += 1; tick();
  assert.deepEqual(oldOutput, published, 'new checkpoint mutated previously emitted primitives');
  for (let i = 1200; i < 1220; i++) { market.push(candle(i)); tick(); }
  market[30].low -= 30; tick();
  market.push(candle(1220, Date.UTC(2024, 0, 6))); tick();
  market.at(-1).low -= 40;
  entries.slice(1).forEach(({ instance }) => instance.onBars());
  market.at(-1).high += 50; tick();
  market = market.slice(0, 450); tick();
  market = [candle(-1), ...market]; tick();
  market = []; tick();
  market = Array.from({ length: 500 }, (_, i) => candle(i)); tick();
  for (const entry of entries) {
    entry.inputs = { p0: entry.type === 'TT_SMC_HTF' ? 4 : 8 };
    entry.instance.setInputs(entry.inputs);
  }
  verify();
  market.push(candle(500)); tick();
  entries.forEach(({ instance }) => instance.stop());
});

test('coarse initial replay requests a bounded history and runway', async () => {
  const day = 86400000, anchor = Date.UTC(2007, 5, 15), source = Object.create(BarSource.prototype);
  let request;
  source.frame = async (to, span, depth, from) => { request = { to, span, depth, from }; return []; };
  const feed = new TTFeed({ profile: { last: Date.UTC(2026, 11, 1) } }, source);
  await feed.load({ timeframe: '1d', bars: 20000, visibleRange: { from: anchor - 600 * day, to: anchor } });
  assert.equal(request.depth, 1803);
  assert.ok(request.from <= anchor - 600 * day && request.to > anchor);
  assert.ok(request.to < Date.UTC(2012, 0, 1));
});
test('FLOW_VOL is histogram with chart timestamps and zero base', () => {
  const series = run('TT_FLOW_VOL').series;
  assert.equal(series.length, 2);
  for (const s of series) {
    assert.equal(s.kind, 'histogram');
    assert.equal(s.style.base, 0);
    assert.deepEqual(s.points.map(p => p.time), bars.map(b => b.time));
  }
});
test('SMC anchor and FVG primitives use actual chart timestamps', () => {
  const data = Array.from({ length: 6 }, (_, i) => ({ time: (i + 1) * 1000, open: 10 + i * 3, high: 11 + i * 3, low: 9 + i * 3, close: 10 + i * 3, volume: 1 }));
  const out = run('TT_SMC_FVG', data);
  assert.deepEqual(out.series[0].points.map(p => p.time), [data[0].time, data.at(-1).time]);
  assert.ok(out.boxes?.length, 'FVG native boxes emitted');
  assert.ok(out.boxes.every(b => data.some(c => c.time === b.left) && data.some(c => c.time === b.right)));
});
test('bullish FVG renders bull fill and border, bearish renders bear', () => {
  const up = Array.from({ length: 6 }, (_, i) => ({ time: (i + 1) * 1000, open: 10 + i * 3, high: 11 + i * 3, low: 9 + i * 3, close: 10 + i * 3, volume: 1 }));
  const down = up.map((b, i) => ({ ...b, open: 30 - i * 3, high: 31 - i * 3, low: 29 - i * 3, close: 30 - i * 3 }));
  const bull = run('TT_SMC_FVG', up).boxes;
  const bear = run('TT_SMC_FVG', down).boxes;
  assert.ok(bull.length && bear.length);
  assert.match(JSON.stringify(bull), /5fe3c0/);
  assert.doesNotMatch(JSON.stringify(bull), /ff6f85/);
  assert.match(JSON.stringify(bear), /ff6f85/);
});
test('host FLOW payload stops at replay cursor rather than future runway', () => {
  const chart = { indicators: () => [{ nativeType: 'TT_FLOW_DEPTH' }], resize() {} };
  const data = Array.from({ length: 80 }, (_, i) => ({ ...bars[0], timestamp: (i + 1) * 1000, close: i < 50 ? 10 : 10000, high: i < 50 ? 12 : 10001, low: i < 50 ? 9 : 9999 }));
  const app = { chart, periodKey: '1m', bars: { allBars: () => data }, _cursorCap: () => 50000 };
  updateSmcLayers(app);
  assert.equal(flow('TT_FLOW_DEPTH', chart)?.n, 50);
  assert.equal(flow('TT_FLOW_DEPTH', chart)?.last, 10);
  app._cursorCap = () => 0;
  updateSmcLayers(app);
  assert.equal(flow('TT_FLOW_DEPTH', chart), null);
});

test('host FLOW reuses unchanged candles but refreshes on corrections, parameters and partial bars', () => {
  let calls = 0, redraws = 0, param = 120;
  const handle = { nativeType: 'TT_FLOW_DEPTH', inputValues: () => ({ p0: param }) };
  const chart = { indicators: () => [handle], resize() { redraws++; } };
  const data = Array.from({ length: 80 }, (_, i) => ({ ...bars[0], timestamp: (i + 1) * 1000 }));
  const app = { chart, periodKey: '1m', feed: { mirrorRevision: 0 }, replayRef: {},
    bars: { allBars: () => { calls++; return data; } }, _cursorCap: () => 80000 };
  updateSmcLayers(app);
  updateSmcLayers(app);
  assert.equal(calls, 1);
  assert.equal(redraws, 1);
  app.feed.mirrorRevision++;
  updateSmcLayers(app);
  param = 60;
  updateSmcLayers(app);
  app.replayRef._rendered = { ...data.at(-1), close: 999 };
  updateSmcLayers(app);
  app.spanIsForming = () => true;
  updateSmcLayers(app);
  assert.equal(calls, 5);
  assert.equal(redraws, 5);
});
test('renderer instances paint only payload from their own chart', () => {
  const layers = new Map();
  window.VelaSDK.registerRendererLayer = def => layers.set(def.id, def);
  registerSmcLayers(); registerTradeMarksLayer(); registerBtTradesLayer();
  const chartA = { on() {} }, chartB = { on() {} };
  const rootA = {}, rootB = {};
  wireSmcLayerTriggers({ chart: chartA, container: rootA });
  wireSmcLayerTriggers({ chart: chartB, container: rootB });
  function canvas(root) {
    const calls = [];
    const ctx = new Proxy({}, { get: (_, key) => key === 'measureText' ? () => ({ width: 8 }) : key === 'getTransform' ? () => ({ a: 1 }) : (...args) => calls.push([key, ...args]), set: () => true });
    return { parentNode: root, width: 200, height: 100, clientWidth: 200, clientHeight: 100, calls, getContext: () => ctx };
  }
  const a = canvas(rootA), b = canvas(rootB);
  const args = { scale: { min: 0, max: 20 }, bounds: { top: 0, height: 100 }, coords: { timeToX: t => t / 1000 } };
  setTradeMarks({ entry: 10, side: 'long' }, chartA);
  const markA = layers.get('TT_TRADE_MARKS').create(), markB = layers.get('TT_TRADE_MARKS').create();
  markA.mount(a); markB.mount(b); markA.render(args); markB.render(args);
  assert.ok(a.calls.some(c => c[0] === 'stroke'));
  assert.ok(!b.calls.some(c => c[0] === 'stroke'));
  setFlow('TT_FLOW_VP', { prof: { rows: [{ price: 10, vol: 1 }], poc: 10, vah: 10, val: 10, max: 1 }, hasVolume: true }, chartA);
  const vpA = layers.get('TT_FLOW_VP').create(), vpB = layers.get('TT_FLOW_VP').create();
  vpA.mount(a); vpB.mount(b); a.calls.length = b.calls.length = 0; vpA.render(args); vpB.render(args);
  assert.ok(a.calls.some(c => c[0] === 'fillRect'));
  assert.ok(!b.calls.some(c => c[0] === 'fillRect'));
  setBtTrades({ trades: [{ t0: 1000, p0: 10, side: 'long', open: true }] }, chartA);
  const btA = layers.get('TT_BT_TRADES').create(), btB = layers.get('TT_BT_TRADES').create();
  btA.mount(a); btB.mount(b); a.calls.length = b.calls.length = 0; btA.render(args); btB.render(args);
  assert.ok(a.calls.some(c => c[0] === 'fill'));
  assert.ok(!b.calls.some(c => c[0] === 'fill'));
  assert.equal(repaintBtTrades(chartA), true);
  assert.equal(repaintBtTrades(chartB), true);
});
