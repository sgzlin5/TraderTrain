// Real-data browser workload, run with test_prop_firm_store_browser.py --performance.
import { countOf, firstTs, lastTs } from '../app/src/record.js';
import { putChunk, saveProfile, kvSet } from '../app/src/db.js';

const anchor = Date.parse('2007-06-15T14:00:00Z');
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const round = n => Math.round(n * 100) / 100;

export async function setup() {
  const chunks = [];
  let bytes = 0;
  for (const year of [2007, 2008, 2009]) {
    const response = await fetch(`/data/bin/ES-1m/ES-1m-${year}.bin`);
    if (!response.ok) throw new Error(`Missing ES history for ${year}`);
    const buffer = await response.arrayBuffer();
    const key = `ES-1m@performance/${year}`;
    await putChunk(key, buffer);
    chunks.push({ year, key, first: firstTs(buffer), last: lastTs(buffer), bars: countOf(buffer) });
    bytes += buffer.byteLength;
  }
  await saveProfile({ id: 'ES-1m', symbol: 'ES', period: { span: 1, type: 'minute' },
    recordBytes: 28, priceScale: 1000, zeroVolume: false, bytes, chunks,
    first: chunks[0].first, last: chunks.at(-1).last, bars: chunks.reduce((n, c) => n + c.bars, 0) });
  await kvSet('ui:live', false);
  await kvSet('ui:replay', true);
  await kvSet('ui:autogap', false);
}

async function viewportProbe(chart, bars) {
  const original = chart.getVisibleRange();
  const right = bars.at(-1).timestamp;
  const base = bars[Math.max(0, bars.length - 500)].timestamp;
  const span = Math.min(right - base, 300 * 60000);
  const deltas = [];
  let changedRanges = 0;
  let latestRange = original;
  let previous = await frame();
  for (let i = 0; i < 72; i++) {
    const offset = Math.round(Math.sin(i / 8) * 35 + 50) * 60000;
    const width = span * (0.8 + 0.2 * Math.cos(i / 9));
    chart.setVisibleRange({ from: right - offset - width, to: right - offset });
    const next = await frame();
    deltas.push(next - previous);
    previous = next;
    const visible = chart.getVisibleRange();
    if (visible && (visible.from !== latestRange?.from || visible.to !== latestRange?.to)) changedRanges++;
    latestRange = visible;
  }
  if (original) chart.setVisibleRange(original);
  if (!changedRanges) throw new Error('Viewport did not move');
  const seconds = deltas.reduce((sum, n) => sum + n, 0) / 1000;
  return { frames: deltas.length, changedRanges, fps: round(deltas.length / seconds),
    p50Ms: round(percentile(deltas, 0.5)), p95Ms: round(percentile(deltas, 0.95)),
    maxMs: round(Math.max(...deltas)), over50Ms: deltas.filter(n => n > 50).length };
}

export async function run() {
  const state = window.__APP__;
  const longTasks = [];
  const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(e => e.duration)));
  observer.observe({ type: 'longtask' });
  try {
    const t0 = performance.now();
    await state.replay.setStart(anchor, { enter: true });
    const seekMs = round(performance.now() - t0);
    const app = state.app, chart = app.chart;
    const bars = app.bars.allBars();
    if (bars.length < 500 || bars.at(-1).timestamp > state.replay.cursor) throw new Error('Invalid early replay window');
    const heap = () => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
    globalThis.gc?.();
    const initialHeapMB = heap();
    const baseline = await viewportProbe(chart, bars);
    const indicators = ['SMC_MST', 'SMC_ICT', 'SMC_FVG', 'SMC_HTF', 'FLOW_VP', 'FLOW_WALL', 'FLOW_DEPTH'];
    for (const name of indicators) {
      if (!app.createIndicator({ name })) throw new Error(`Could not add ${name}`);
    }
    const pine = state.workspace.active.pine;
    const result = await pine.apply({ id: 'perf-ema', name: 'Performance EMA', overlay: true,
      src: '//@version=5\nindicator("Performance EMA", overlay=true)\nplot(ta.ema(close, 20))' });
    if (!result.ok) throw new Error(result.error);
    await new Promise(resolve => setTimeout(resolve, 250));
    const withIndicators = await viewportProbe(chart, bars);
    const switchMs = {};
    for (const key of ['5m', '15m', '1h', '1d', '1m']) {
      const start = performance.now();
      await document.querySelector(`#periods button[data-key="${key}"]`).onclick();
      if (state.app.periodKey !== key) throw new Error(`Could not switch to ${key}`);
      switchMs[key] = round(performance.now() - start);
    }
    const advanceStart = performance.now();
    for (let i = 0; i < 12; i++) {
      if (await state.replay.step(1) !== 1) throw new Error('Replay stalled');
    }
    const advance12Ms = round(performance.now() - advanceStart);
    const after = state.app.bars.allBars();
    if (after.at(-1).timestamp > state.replay.cursor) throw new Error('Future candle visible after timeframe switching');
    await pine.remove('perf-ema');
    for (const name of indicators) app.removeIndicator({ name });
    await new Promise(resolve => setTimeout(resolve, 300));
    globalThis.gc?.();
    const finalHeapMB = heap();
    const repeatedHeapMB = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const key of ['5m', '15m', '1m']) {
        await document.querySelector(`#periods button[data-key="${key}"]`).onclick();
        if (state.app.periodKey !== key) throw new Error(`Could not restore ${key}`);
      }
      await new Promise(resolve => setTimeout(resolve, 300));
      globalThis.gc?.();
      repeatedHeapMB.push(heap());
    }
    return { seekMs, bars: bars.length, baseline, withIndicators, switchMs, advance12Ms,
      mirrorBars: app.feed.mirror.length, cachedYears: app.source.bufCache.size,
      initialHeapMB, finalHeapMB, repeatedHeapMB, longTasks: longTasks.length,
      maxLongTaskMs: round(Math.max(0, ...longTasks)) };
  } finally {
    observer.disconnect();
  }
}

// CDP sends real mouse and wheel input to the chart while the browser samples
// its animation-frame cadence. This complements the deterministic range probe.
export function preparePointerProbe() {
  const app = window.__APP__.app;
  const rect = app.container.getBoundingClientRect();
  const samples = [];
  const probe = { chart: app.chart, start: app.chart.getVisibleRange(), samples, active: true };
  let previous;
  const tick = time => {
    if (!probe.active) return;
    if (previous != null) samples.push(time - previous);
    previous = time;
    requestAnimationFrame(tick);
  };
  window.__ttPerformancePointer = probe;
  requestAnimationFrame(tick);
  return { x: Math.round(rect.left + rect.width * 0.50), y: Math.round(rect.top + rect.height * 0.35) };
}

export function finishPointerProbe() {
  const probe = window.__ttPerformancePointer;
  probe.active = false;
  delete window.__ttPerformancePointer;
  const end = probe.chart.getVisibleRange();
  const deltas = probe.samples;
  if (!deltas.length || !end || !probe.start) throw new Error('Pointer probe did not sample the chart');
  const changedRange = end.from !== probe.start.from || end.to !== probe.start.to;
  if (!changedRange) throw new Error('Mouse and wheel input did not move the chart');
  const seconds = deltas.reduce((n, ms) => n + ms, 0) / 1000;
  return { changedRange,
    frames: deltas.length, fps: round(deltas.length / seconds),
    p95Ms: round(percentile(deltas, 0.95)), maxMs: round(Math.max(...deltas)) };
}
