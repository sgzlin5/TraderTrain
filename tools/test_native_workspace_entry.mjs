// Browser-only harness: bundled by tools/vela-workspace-entry.mjs and executed inside the
// isolated native workspace page. Under `node --test tools/test_*.mjs` it has no DOM and must
// not fail the suite — it neither imports node:test nor asserts anything in node.
if (typeof window === 'undefined') process.exit(0);

// Bundled only by the isolated native workspace browser test.
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { registerNativeIndicator } from '@luxalgo/vela/plugin';
import { LocalVelaProvider } from '../app/src/localVelaProvider.js';
import { encode, createDecoder } from '../app/src/record.js';
import { putChunk, saveProfile } from '../app/src/db.js';
import { analyzeExecutions } from '../app/src/journalAdapter.js';
import { aggregate } from '../app/src/aggregate.js';

const assert = (ok, message) => { if (!ok) throw new Error(message); };

async function run() {
  window.__nativeStage = 'fixture';
  const start = Date.parse('2026-01-05T15:00:00Z');
  const bars = Array.from({ length: 1200 }, (_, i) => ({ timestamp: start + i * 60000,
    open: 2000 + i / 100, high: 2001 + i / 100, low: 1999 + i / 100, close: 2000 + i / 100, volume: i }));
  const data = encode(bars);
  const chunk = { year: 2026, key: 'native-workspace-fixture', bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
  await putChunk(chunk.key, data);
  const profile = { id: 'test-xau', symbol: 'XAUUSD', priceScale: 1000, first: chunk.first, last: chunk.last, chunks: [chunk] };
  const provider = new LocalVelaProvider([profile], { maxBars: 1000 });
  const calls = [];
  window.__nativeCalls = calls;
  const getBars = provider.getBars.bind(provider);
  provider.getBars = async (...args) => { calls.push(args); return getBars(...args); };
  window.__nativeStage = 'workspace';
  const ws = new VelaWorkspace('#chart', { layout: false, symbol: 'test-xau', timeframe: '1',
    providers: { local: () => provider }, bars: 1000, live: false, persist: false, theme: 'dark' });
  window.__nativeWs = ws;
  window.__nativeStage = 'chart-ready';
  await ws.chart.ready();
  window.__nativeStage = 'replay-start';
  const cursor = bars[500].timestamp;
  await ws.replay.start({ from: cursor });
  window.__nativeStage = 'step';
  assert(ws.replay.state.cursorTime === cursor, `wrong cursor: ${ws.replay.state.cursorTime}`);
  const seen = [];
  ws.chart.on('bar', payload => { const b = payload?.bar || payload; if (b?.time != null) seen.push(b); });
  for (let i = 1; i <= 3; i++) {
    assert(ws.replay.step(), `step ${i} failed`);
    assert(ws.replay.state.cursorTime === bars[500 + i].timestamp, `step ${i} cursor differs`);
  }
  assert(seen.length === 3, `expected 3 events, received ${seen.length}`);
  for (let i = 0; i < 3; i++) {
    const actual = seen[i], expected = bars[501 + i];
    for (const field of ['open', 'high', 'low', 'close', 'volume']) assert(actual[field] === expected[field], `${field} differs on ${i}`);
  }
  assert(calls.length > 0 && calls.every(c => (c[2]?.limit ?? 1000) <= 10000), 'provider requests unavailable or unbounded');
  ws.destroy();
  return { bars: bars.length, calls: calls.length, cursor, last: seen.at(-1).time, revealed: seen.length };
}

async function runReal() {
  const result = [];
  for (const [symbol, year] of [['XAUUSD', 2020], ['ES', 2007]]) {
    window.__nativeStage = `loading-${symbol}`;
    const response = await fetch(`/data/bin/${symbol}-1m/${symbol}-1m-${year}.bin`);
    assert(response.ok, `missing local ${symbol} data: ${response.status}`);
    const decoder = createDecoder(await response.arrayBuffer());
    const bars = decoder.slice(10000, 1200);
    assert(bars.length === 1200, `not enough ${symbol} data`);
    const chunk = { year, key: `native-real-${symbol}`, bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
    await putChunk(chunk.key, encode(bars));
    const profile = { id: `real-${symbol}`, symbol, priceScale: 1000, first: chunk.first, last: chunk.last, chunks: [chunk] };
    const provider = new LocalVelaProvider([profile], { maxBars: 1000 });
    const calls = []; const getBars = provider.getBars.bind(provider);
    provider.getBars = async (...args) => { calls.push(args); return getBars(...args); };
    window.__nativeCalls = calls;
    const host = document.createElement('div'); host.style.cssText = 'width:100%;height:100%';
    document.getElementById('chart').replaceChildren(host);
    const ws = new VelaWorkspace(host, { layout: false, symbol: profile.id, timeframe: '1',
      providers: { local: () => provider }, bars: 1000, live: false, persist: false, theme: 'dark' });
    window.__nativeStage = `ready-${symbol}`;
    await ws.chart.ready();
    const cursor = bars[500].timestamp;
    window.__nativeStage = `replay-${symbol}`;
    await ws.replay.start({ from: cursor });
    assert(ws.replay.state.cursorTime === cursor, `${symbol} start cursor differs`);
    const seen = [];
    ws.chart.on('bar', payload => { const b = payload?.bar || payload; if (b?.time != null) seen.push(b); });
    const STEPS = 120;
    for (let i = 1; i <= STEPS; i++) {
      assert(ws.replay.step(), `${symbol} step ${i} failed`);
      assert(ws.replay.state.cursorTime === bars[500 + i].timestamp, `${symbol} cursor differs at step ${i}`);
    }
    assert(seen.length === STEPS, `${symbol} event count differs: ${seen.length}`);
    for (let i = 0; i < STEPS; i++) {
      const got = seen[i], want = bars[501 + i];
      assert(got.time === want.timestamp, `${symbol} time differs at ${i}`);
      for (const field of ['open', 'high', 'low', 'close', 'volume']) {
        assert(got[field] === want[field], `${symbol} ${field} differs at step ${i}`);
      }
    }
    // 契约：provider 收到的 timeframe / to / limit 必须是宿主传下来的原始参数
    const lastCall = calls.at(-1);
    assert(lastCall && (lastCall[1] === '1' || lastCall[1] === '1m'), `${symbol} provider timeframe differs: ${lastCall?.[1]}`);
    const range = lastCall[2] || {};
    assert(Number.isFinite(range.to) || Number.isInteger(range.limit),
      `${symbol} provider range invalid: ${JSON.stringify(range)}`);

    // 高周期对照：原生 workspace 的 5 分钟切片必须与本地 aggregate() 逐根一致
    const five = await provider.getBars(profile.id, '5', { to: cursor, limit: 400 });
    const expected5 = aggregate(bars.filter(b => b.timestamp <= cursor), 300000);
    const tail = five.slice(-20), tailWant = expected5.slice(-20);
    assert(tail.length === 20 && tailWant.length === 20, `${symbol} 5m slice short: ${tail.length}/${tailWant.length}`);
    for (let i = 0; i < 20; i++) {
      const got = tail[i], want = tailWant[i];
      assert(got.time === want.timestamp, `${symbol} 5m time differs at ${i}`);
      for (const field of ['open', 'high', 'low', 'close', 'volume']) {
        assert(got[field] === want[field], `${symbol} 5m ${field} differs at ${i}`);
      }
    }
    result.push({ symbol, year, sourceBars: decoder.total, calls: calls.length, revealed: seen.length, five: tail.length });
    ws.destroy();
  }
  return result;
}

async function runLookahead() {
  const start = Date.parse('2026-01-05T15:00:00Z');
  const observations = [];
  let current = null;
  registerNativeIndicator({
    type: 'tt-lookahead-probe', title: 'Lookahead probe', paneHint: 'price', overlay: true,
    inputsSchema: () => [], defaultInputs: () => ({}),
    create: () => {
      let ctx;
      const capture = () => {
        if (!ctx || ctx.live) return;
        const bars = ctx.bars();
        observations.push({ label: current, count: bars.length, last: bars.at(-1)?.time,
          close: bars.at(-1)?.close, total: bars.reduce((sum, b) => sum + b.close, 0) });
        ctx.emit({ series: [] });
      };
      return { start(c) { ctx = c; capture(); }, onBars: capture, onViewport() {}, setInputs() {}, suspend() {}, resume: capture, stop() {} };
    }
  });
  for (const [label, offset] of [['a', 0], ['b', 100]]) {
    current = label;
    const bars = Array.from({ length: 900 }, (_, i) => {
      const p = 1000 + i / 100 + (i > 500 ? offset : 0);
      return { timestamp: start + i * 60000, open: p, high: p + 1, low: p - 1, close: p, volume: 0 };
    });
    const chunk = { year: 2026, key: `lookahead-${label}`, bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
    await putChunk(chunk.key, encode(bars));
    const profile = { id: `lookahead-${label}`, symbol: 'XAUUSD', priceScale: 1000, first: chunk.first, last: chunk.last, chunks: [chunk] };
    const provider = new LocalVelaProvider([profile]);
    const host = document.createElement('div'); host.style.cssText = 'width:100%;height:100%';
    document.getElementById('chart').replaceChildren(host);
    const ws = new VelaWorkspace(host, { layout: false, symbol: profile.id, timeframe: '1',
      providers: { local: () => provider }, bars: 900, live: false, persist: false, theme: 'dark' });
    window.__nativeStage = `lookahead-ready-${label}`;
    await ws.chart.ready();
    await ws.replay.start({ from: bars[500].timestamp });
    ws.chart.addNativeIndicator('tt-lookahead-probe');
    for (let i = 0; i < 100 && !observations.some(o => o.label === label); i++) await new Promise(r => setTimeout(r, 20));
    const currentObs = observations.filter(o => o.label === label).at(-1);
    assert(currentObs, `indicator did not start: ${label}`);
    assert(currentObs.last === bars[500].timestamp, `indicator saw future bars: ${label}`);
    ws.destroy();
  }
  const a = observations.find(o => o.label === 'a'), b = observations.find(o => o.label === 'b');
  assert(a.count === b.count && a.close === b.close && a.total === b.total, 'indicator output depends on undisclosed future');
  return { count: a.count, cursor: a.last, close: a.close, equalPrefix: true };
}

async function setupUi() {
  const start = Date.parse('2026-01-05T15:00:00Z');
  const bars = Array.from({ length: 1200 }, (_, i) => ({ timestamp: start + i * 60000,
    open: 2000 + i / 100, high: 2001 + i / 100, low: 1999 + i / 100, close: 2000 + i / 100, volume: 0 }));
  const data = encode(bars);
  const chunk = { year: 2026, key: 'native-ui-fixture', bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
  await putChunk(chunk.key, data);
  await saveProfile({ id: 'XAUUSD-native-test', symbol: 'XAUUSD', period: { span: 1, type: 'minute' },
    recordBytes: 28, priceScale: 1000, zeroVolume: true, bars: bars.length, bytes: data.byteLength,
    first: chunk.first, last: chunk.last, chunks: [chunk] });
  location.href = '/app/native-workspace.html';
  return { navigating: true };
}

async function runJournal() {
  const base = { accountId: 'browser-exam', instrumentId: 'GC-v1', symbol: 'XAUUSD', contract: 'GC',
    assetClass: 'futures', quantity: 1, fee: 2.3, pointValue: 100, timestamp: Date.parse('2020-01-13T08:25:00Z') };
  const fills = [
    { ...base, id: 'open', sequence: 1, side: 'buy', price: 1559.455 },
    { ...base, id: 'close', sequence: 2, side: 'sell', price: 1559.485, timestamp: base.timestamp + 180000 }
  ];
  const result = analyzeExecutions(fills, { initialBalance: 50000 });
  assert(result.metrics.closedTrades === 1, 'journal did not close the trade');
  assert(Math.abs(result.metrics.netPnl + 1.6) < 1e-9, 'journal net P&L differs');
  assert(!('avgRealizedR' in result.metrics), 'unverified futures R was exposed');
  return { trades: result.metrics.closedTrades, net: result.metrics.netPnl, initialBalance: 50000 };
}

window.__nativeWorkspaceTest = { status: 'running' };
(location.search.includes('ui') ? setupUi() : location.search.includes('lookahead') ? runLookahead() : location.search.includes('journal') ? runJournal() : location.search.includes('real') ? runReal() : run())
  .then(result => { window.__nativeWorkspaceTest = { status: 'pass', result }; })
  .catch(error => { window.__nativeWorkspaceTest = { status: 'error', error: error.stack || String(error) }; });
