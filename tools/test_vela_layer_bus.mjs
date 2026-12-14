import test from 'node:test';
import assert from 'node:assert/strict';
import * as bus from '../app/src/layerBus.js';
import { ChartCompat } from '../app/src/vela-compat.js';
import { dropPine, setPine } from '../app/src/indState.js';
import { toggleBuiltin } from '../app/src/indicators.js';
import { initTradePanel, renderTradeMarks } from '../app/src/tradePanel.js';
import { initBtUi, btTogglePlot, btState } from '../app/src/btUi.js';
import { registerChartRoot, registerSmcLayers, updateSmcLayers, wireSmcLayerTriggers } from '../app/src/vela-ind.js';
import { readFileSync } from 'node:fs';

test('two renderer canvases bind to their own pre-registered roots even when mounted before charts exist', () => {
  const definitions = new Map();
  globalThis.window = { VelaSDK: { registerRendererLayer: def => definitions.set(def.id, def) } };
  registerSmcLayers();
  const rootA = {}, rootB = {};
  const appA = { container: rootA, chart: null }, appB = { container: rootB, chart: null };
  registerChartRoot(appA); registerChartRoot(appB);
  const marks = () => {
    const calls = [];
    const ctx = { setTransform() {}, clearRect() {}, fillRect(...v) { calls.push(v); },
      strokeRect() {}, setLineDash() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      measureText() { return { width: 8 }; }, fillText() {} };
    return { calls, canvas: { parentNode: null, clientWidth: 300, clientHeight: 200, width: 300, height: 200,
      getContext() { return ctx; } } };
  };
  const a = marks(), b = marks();
  a.canvas.parentNode = rootA; b.canvas.parentNode = rootB;
  const layerA = definitions.get('TT_FLOW_VP').create();
  const layerB = definitions.get('TT_FLOW_VP').create();
  layerA.mount(a.canvas); layerB.mount(b.canvas);
  appA.chart = { on() {}, indicators: () => [] };
  appB.chart = { on() {}, indicators: () => [] };
  const args = { scale: { min: 0, max: 100 }, bounds: { top: 0, height: 200 } };
  bus.setFlow('TT_FLOW_VP', { prof: { rows: [{ price: 50, time: 1 }], poc: 50, vah: 50, val: 50 }, hasVolume: false }, appA.chart);
  layerA.render(args); layerB.render(args);
  assert.ok(a.calls.length > 0);
  assert.equal(b.calls.length, 0);
  assert.equal(bus.canvasOf('TT_FLOW_VP', appA.chart), a.canvas);
  assert.equal(bus.canvasOf('TT_FLOW_VP', appB.chart), b.canvas);
  bus.setFlow('TT_FLOW_VP', { prof: { rows: [{ price: 60, time: 1 }], poc: 60, vah: 60, val: 60 }, hasVolume: false }, appB.chart);
  layerB.render(args);
  assert.ok(b.calls.length > 0);
  assert.equal(bus.flow('TT_FLOW_VP', appA.chart).prof.poc, 50);
});

test('each cell wires FLOW events and selected chart kick independently', async () => {
  const mk = () => {
    const handlers = new Map();
    let reads = 0, subscriptions = 0;
    const chart = { container: {}, on(event, fn) { subscriptions++; handlers.set(event, fn); },
      indicators: () => [{ nativeType: 'TT_FLOW_VP' }], resize() {} };
    return { chart, container: {}, bars: { allBars() { reads++; return []; } }, handlers,
      reads: () => reads, subscriptions: () => subscriptions };
  };
  const a = mk(), b = mk();
  wireSmcLayerTriggers(a); wireSmcLayerTriggers(b);
  wireSmcLayerTriggers(a);
  assert.equal(a.handlers.size, 5);
  assert.equal(b.handlers.size, 5);
  assert.equal(a.subscriptions(), 5);
  a.handlers.get('bar')();
  await new Promise(resolve => setTimeout(resolve, 230));
  assert.equal(a.reads(), 1);
  assert.equal(b.reads(), 0);
  bus.kick(b.chart);
  await new Promise(resolve => setTimeout(resolve, 230));
  assert.equal(b.reads(), 1);
});

test('workspace registers root before mount and wires each newly created cell', () => {
  const source = readFileSync(new URL('../app/src/workspace.js', import.meta.url), 'utf8');
  const createCell = source.slice(source.indexOf('async _createCell('), source.indexOf('async applyLayout('));
  assert.ok(createCell.indexOf('registerChartRoot(app)') > -1);
  assert.ok(createCell.indexOf('registerChartRoot(app)') < createCell.indexOf('await app.mount()'));
  assert.ok(createCell.indexOf('wireSmcLayerTriggers(app)') > createCell.indexOf('await app.mount()'));
  assert.match(source, /setActive\(i\)[\s\S]*?kick\(this\.active\?\.app\?\.chart\)/);
});

test('FLOW and layer payloads do not bleed across charts', () => {
  const a = {}, b = {};
  bus.setFlow('TT_FLOW_VP', { id: 'a' }, a);
  bus.setFlow('TT_FLOW_VP', { id: 'b' }, b);
  bus.setLayer('TT_FLOW_VP', { id: 'layer-a' }, a);
  assert.equal(bus.flow('TT_FLOW_VP', a).id, 'a');
  assert.equal(bus.flow('TT_FLOW_VP', b).id, 'b');
  assert.equal(bus.layer('TT_FLOW_VP', b), null);
  assert.equal(bus.hasFlow('TT_FLOW_VP', b), true);
  bus.dropLayer('TT_FLOW_VP', a);
  assert.equal(bus.hasFlow('TT_FLOW_VP', a), false);
  assert.equal(bus.flow('TT_FLOW_VP', b).id, 'b');
});
test('canvas, args, frame counts, trade and backtest marks are chart-local', () => {
  const a = {}, b = {};
  bus.setCanvas('TT_BT_TRADES', { id: 'a' }, a);
  bus.setArgs('TT_BT_TRADES', { id: 'a' }, a);
  bus.countFrame('TT_BT_TRADES', a);
  bus.setTradeMarks({ entry: 10 }, a);
  bus.setBtTrades({ trades: [1] }, a);
  assert.equal(bus.canvasOf('TT_BT_TRADES', b), null);
  assert.equal(bus.argsOf('TT_BT_TRADES', b), null);
  assert.equal(bus.frameCount('TT_BT_TRADES', b), 0);
  assert.equal(bus.tradeMarksOf(b), null);
  assert.equal(bus.btTradesOf(b), null);
  bus.setCanvas('TT_BT_TRADES', { id: 'b' }, b);
  assert.equal(bus.canvasOf('TT_BT_TRADES', a).id, 'a');
  assert.equal(bus.canvasOf('TT_BT_TRADES', b).id, 'b');
});
test('each chart kicks its own trigger only', () => {
  const a = {}, b = {};
  let na = 0, nb = 0;
  bus.setKick(() => na++, a);
  bus.setKick(() => nb++, b);
  bus.kick(a);
  assert.deepEqual([na, nb], [1, 0]);
});
test('chart compatibility reads and removes only its own FLOW payload', () => {
  const a = new ChartCompat(), b = new ChartCompat();
  function chart() {
    const handles = [{ id: 'x', nativeType: 'TT_FLOW_VP', remove() { handles.length = 0; } }];
    return { indicators: () => handles, addNativeIndicator() {} };
  }
  a.chart = chart(); b.chart = chart();
  bus.setFlow('TT_FLOW_VP', { name: 'a' }, a.chart);
  bus.setFlow('TT_FLOW_VP', { name: 'b' }, b.chart);
  assert.equal(a.indicators()[0].result.__smc.name, 'a');
  assert.equal(b.indicators()[0].result.__smc.name, 'b');
  a.removeIndicator('FLOW_VP');
  assert.equal(bus.flow('TT_FLOW_VP', a.chart), null);
  assert.equal(bus.flow('TT_FLOW_VP', b.chart).name, 'b');
});
test('hiding or removing FLOW VP clears the canvas and hidden VP skips calculation', () => {
  globalThis.window ||= {};
  const app = new ChartCompat();
  let clears = 0;
  let reads = 0;
  const handle = { id: 'vp', nativeType: 'TT_FLOW_VP', visible: true,
    setVisible(visible) { this.visible = visible; }, remove() { handles.length = 0; } };
  const handles = [handle];
  app.chart = { __ttCompat: true, isVela: true, indicators: () => handles,
    removeIndicator: query => app.removeIndicator(query) };
  app.bars = { allBars() { reads++; return []; } };
  bus.setCanvas('TT_FLOW_VP', { width: 100, height: 100,
    getContext: () => ({ clearRect() { clears++; } }) }, app.chart);
  bus.setFlow('TT_FLOW_VP', { id: 'visible' }, app.chart);

  app.overrideIndicator({ name: 'FLOW_VP', visible: false });
  updateSmcLayers(app);
  assert.equal(reads, 0);
  assert.equal(clears, 1);
  assert.equal(bus.flow('TT_FLOW_VP', app.chart), null);

  app.overrideIndicator({ name: 'FLOW_VP', visible: true });
  bus.setFlow('TT_FLOW_VP', { id: 'shown-again' }, app.chart);
  toggleBuiltin(app.chart, 'FLOW_VP', true);
  assert.equal(handles.length, 0);
  assert.equal(clears, 2);
  assert.equal(bus.flow('TT_FLOW_VP', app.chart), null);
});
test('removing a Pine snapshot does not affect the same script in another chart', () => {
  const left = new ChartCompat(), right = new ChartCompat();
  left.chart = { indicators: () => [{ id: 'ema' }] };
  right.chart = { indicators: () => [{ id: 'ema' }] };
  setPine(left.chart, 'PINE_ema', { kernelId: 'ema', data: [{ EMA: 5 }] });
  setPine(right.chart, 'PINE_ema', { kernelId: 'ema', data: [{ EMA: 8 }] });
  assert.equal(left.indicators()[0].lastValues.EMA, 5);
  dropPine(left.chart, 'PINE_ema');
  assert.equal(right.indicators()[0].lastValues.EMA, 8);
});
test('trade panel writes marks to active chart rather than legacy channel', () => {
  const chart = { isVela: true, resize() {} };
  initTradePanel({ state: { app: { chart } } });
  renderTradeMarks({ pos: { entry: 15, side: 'long', qty: 1 } });
  assert.equal(bus.tradeMarksOf(chart)?.entry, 15);
  assert.equal(bus.tradeMarksOf()?.entry, undefined);
});
test('backtest plot and repaint target current chart channel', () => {
  const a = { resize() {} }, b = { resize() {} };
  const state = { app: { chart: a } };
  initBtUi({ state, $: () => ({ classList: { toggle() {} }, setAttribute() {} }) });
  const repaint = [];
  globalThis.window = { __TT_BT_REPAINT__: chart => repaint.push(chart) };
  btState.result = { sum: { rows: [{ entryTime: 1000, entryPrice: 10, exitTime: 2000, exitPrice: 11, pnl: 1, side: '多' }] } };
  btTogglePlot(true);
  assert.deepEqual(repaint, [a]);
  assert.ok(bus.btTradesOf(a));
  assert.equal(bus.btTradesOf(b), null);
  assert.equal(bus.btTradesOf(), null);
  btTogglePlot(false);
  assert.equal(bus.btTradesOf(a), null);
});
