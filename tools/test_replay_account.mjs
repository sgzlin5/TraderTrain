import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReplayV, setReplayAccountNavigator } from '../app/src/replayV.js';
import { TradeSim } from '../app/src/trade.js';
import { initSessionUi, branchSession, activateAccount, renderSession } from '../app/src/sessionUi.js';
import { initTradePanel, onTradeChange, renderTrade } from '../app/src/tradePanel.js';

const bar = timestamp => ({ timestamp, open: 100, high: 100, low: 100, close: 100 });
const chart = () => {
  const listeners = new Map();
  const r = { state: { active: false }, pause() {}, stop() {},
    async start() { this.state.active = true; }, setTicks() {}, stepUpdate() { return false; } };
  return { replay: r, on(event, fn) { listeners.set(event, fn); } };
};

test('rebuilding a forming candle does not execute the same minute again', async () => {
  const handlers = new Map();
  let ticks = 0, replay;
  const engine = { state: { active: false }, pause() {}, stop() { this.state.active = false; },
    async start() { this.state.active = true; }, setTicks() {},
    stepUpdate() { replay._tickMap.set(300000, [bar(360000)]); handlers.get('replay:tick')({ cursorTime: 300000, index: 0 }); return true; } };
  const app = { profile: { last: 600000 }, periodKey: '5m', chart: { replay: engine, on: (name, fn) => handlers.set(name, fn) },
    source: { prevBar: async () => bar(360000) }, seek: async () => {} };
  replay = new ReplayV(app, { onTick: () => ticks++ });
  await replay.setStart(360000, { skipAccountNavigation: true });
  assert.equal(ticks, 0);
  assert.equal(replay._rendered.close, 100);
});

test('extending a higher timeframe does not fill an order using already revealed aggregate prices', async () => {
  const first = { timestamp: 300000, open: 100, high: 110, low: 90, close: 106 };
  const current = { timestamp: 360000, open: 106, high: 107, low: 105, close: 106 };
  const next = { timestamp: 420000, open: 103, high: 104, low: 99, close: 101 };
  const sim = new TradeSim();
  const order = sim.placeLimit('long', 100, first, { sl: 85, qty: 1 });
  sim.onBar(current);
  assert.equal(order.done, false);

  const handlers = new Map();
  let tickSource;
  const engine = {
    state: { active: true, remaining: 0 },
    stop() { this.state.active = false; },
    async start() { this.state.active = true; },
    setTicks(fn) { tickSource = fn; },
    stepUpdate() {
      void tickSource({ time: first.timestamp }, { end: 600000 }).then(() => {
        handlers.get('replay:tick')({ cursorTime: first.timestamp, index: 0 });
      });
      return true;
    },
  };
  const app = {
    profile: { last: 900000 }, periodKey: '5m',
    chart: { replay: engine, on: (name, fn) => handlers.set(name, fn) },
    source: { nextBars: async () => [first, current, next], prevBar: async () => current },
    seek: async () => {},
  };
  const replay = new ReplayV(app, { onTick: tick => sim.onBar(tick) });
  replay.cursor = current.timestamp;
  replay._startTs = first.timestamp - 300000;
  assert.equal(await replay._extendIfNeeded(), true);
  assert.equal(replay._rendered.low, first.low);
  assert.equal(order.done, false, 'The aggregate low was observed before the order was placed');
  handlers.get('replay:tick')({ cursorTime: first.timestamp, index: 0 });
  assert.equal(order.done, false, 'A render-only tick must never match an order');
  handlers.get('replay:tick')({ cursorTime: first.timestamp, index: 1 });
  assert.equal(order.done, true);
  assert.equal(sim.pos.openTs, next.timestamp);
  assert.equal(sim.pos.entry, 100);
});

test('challenge completes a high timeframe bucket using each eligible minute exactly once', async () => {
  const handlers = new Map(), executed = [];
  const bars = [360000, 420000, 480000, 540000, 600000].map(bar);
  const bucket = 300000, cutoff = 600000;
  const engine = { state: { active: true, nextTime: bucket }, step() {
    handlers.get('bar')({ time: bucket, open: 100, high: 100, low: 100, close: 100 });
    handlers.get('replay:tick')({ cursorTime: bucket, index: 2 });
    handlers.get('replay:step')({ cursorTime: bucket });
    this.state.active = false;
    this.state.nextTime = null;
    handlers.get('replay:end')({ reason: 'finished' });
    return true;
  } };
  const app = { profile: { last: cutoff }, periodKey: '5m', replayEndTs: cutoff,
    source: { nextBars: async cursor => bars.filter(item => item.timestamp > cursor) },
    chart: { replay: engine, on: (event, fn) => handlers.set(event, fn) } };
  const replay = new ReplayV(app, { onTick: item => executed.push(item.timestamp), minuteCutoff: () => cutoff });
  replay.cursor = 360000;
  replay._tickMap.set(bucket, [bar(360000), bar(420000), bar(540000)]);
  assert.equal(await replay.step(1), 1);
  assert.deepEqual(executed, [420000, 480000, 540000]);
  assert.equal(replay.cursor, 540000);
});

test('rewinding with no at-time account snapshot forks an empty session before seek', async () => {
  const t = new TradeSim();
  const old = { id: 'old', symbol: 'XAUUSD', trades: [], shots: [], name: 'old' };
  let created = 0, seeks = 0;
  const state = { session: old, profile: { symbol: 'XAUUSD' }, trade: t,
    app: { periodKey: '1m' }, replay: { cursor: 180_000 } };
  const store = {
    async list() { return []; },
    async shotUrl() { return null; },
    async create({ symbol, startTs }) {
      assert.equal(symbol, 'XAUUSD'); assert.equal(startTs, 60_000);
      assert.equal(seeks, 0);
      return { id: `new${++created}`, symbol, trades: [], shots: [], name: 'fork' };
    }
  };
  initSessionUi({ state, store, $: () => ({ value: '', appendChild() {}, innerHTML: '', textContent: '' }) });
  t.placeLimit('long', 95, bar(120_000), { sl: 90 });
  const app = { profile: { last: 180_000 }, periodKey: '1m', chart: chart(),
    async seek() { seeks++; assert.equal(t.orders.length, 0); assert.equal(state.session.id, 'new1'); } };
  const replay = new ReplayV(app);
  state.replay.primary = replay;
  setReplayAccountNavigator((from, to) => branchSession(from, to));
  await replay.setStart(60_000);
  assert.equal(created, 1);
  assert.equal(seeks, 1);
  assert.equal(old.id, 'old');
  assert.equal(t.pos, null);
  setReplayAccountNavigator(null);
});

test('forward seek and exit-to-live do not fork the account', async () => {
  let calls = 0;
  setReplayAccountNavigator(() => { calls++; });
  const app = { profile: { last: 180_000 }, periodKey: '1m', chart: chart(), seek: async () => {} };
  const replay = new ReplayV(app);
  replay.cursor = 120_000;
  await replay.setStart(180_000);
  await replay.setStart(60_000, { enter: false });
  assert.equal(calls, 0);
  setReplayAccountNavigator(null);
});

test('exact account snapshot restores in place and drops all later snapshots', async () => {
  const t = new TradeSim();
  const old = { id: 'old', symbol: 'XAUUSD', trades: [], shots: [], name: 'old' };
  const state = { session: old, profile: { symbol: 'XAUUSD' }, trade: t };
  t.placeLimit('long', 95, bar(60_000), { sl: 90 });
  const atTime = t.accountSnapshot();
  old.accountTimeline = { 60_000: atTime, 120_000: { ...atTime } };
  t.cancelOrders();
  let saved = 0;
  initSessionUi({ state, store: { async save() { saved++; }, async list() { return []; } },
    $: () => ({ value: '', innerHTML: '', textContent: '', appendChild() {} }) });
  await branchSession(180_000, 60_000);
  assert.equal(state.session.id, 'old');
  assert.equal(state.trade.orders[0].price, 95);
  assert.deepEqual(Object.keys(old.accountTimeline), ['60000']);
  assert.equal(saved, 1);
});

test('rewind through quiet bars keeps the earlier position and order but drops a future order', async () => {
  const nodes = new Map();
  const el = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', textContent: '', innerHTML: '', children: [],
      appendChild(child) { this.children.push(child); }, append(...children) { this.children.push(...children); },
      querySelector() { return null; }, querySelectorAll() { return []; },
      getBoundingClientRect() { return { width: 0 }; }
    });
    return nodes.get(id);
  };
  globalThis.document = { createElement: () => ({ children: [], appendChild() {}, append() {} }) };
  globalThis.window = { devicePixelRatio: 1 };
  const t = new TradeSim();
  const ses = { id: 'old', symbol: 'XAUUSD', name: 'old', trades: [], shots: [], createdAt: 0 };
  const state = { session: ses, profile: { symbol: 'XAUUSD' }, trade: t,
    replayMode: true, replay: { cursor: 60_000 }, marks: [],
    app: { periodKey: '1m', chart: { isVela: true, resize() {} },
      source: { async prevBar(ts) { assert.equal(ts, 240_001); return { timestamp: 240_000, close: 104 }; } } } };
  const store = { async save() {}, async list() { return []; }, async shotUrl() { return null; },
    async create() { throw Error('quiet rewind must not fork empty'); } };
  initSessionUi({ state, store, $: el });
  initTradePanel({ state, store, $: el });
  t.onChange = onTradeChange;
  t.openMarket('long', 100, bar(60_000), { sl: 90 });
  t.placeLimit('long', 95, bar(60_000), { sl: 90 });
  for (const ts of [120_000, 180_000, 240_000]) {
    state.replay.cursor = ts;
    t.onBar(bar(ts));
  }
  state.replay.cursor = 300_000;
  t.placeLimit('short', 110, bar(300_000), { sl: 120 });
  await state._tradeSave;
  await branchSession(300_000, 240_000);
  assert.equal(state.session.id, 'old');
  assert.equal(t.pos?.openTs, 60_000);
  assert.deepEqual(t.orders.map(o => o.price), [95]);
  assert.equal(t.snapshot().floating, 200);
  assert.equal(ses.account.lastPrice, 104);
  assert.deepEqual(Object.keys(ses.accountTimeline), ['60000']);
});

test('archive seek skips account navigation even when rewinding', async () => {
  let calls = 0;
  setReplayAccountNavigator(() => { calls++; });
  const replay = new ReplayV({ profile: { last: 180_000 }, periodKey: '1m', chart: chart(), seek: async () => {} });
  await replay.setStart(60_000, { skipAccountNavigation: true });
  assert.equal(calls, 0);
  setReplayAccountNavigator(null);
});

test('account activation restores saved orders and session/trade HTML escapes imported text', async () => {
  const nodes = new Map();
  const el = id => {
    if (!nodes.has(id)) nodes.set(id, {
      innerHTML: '', textContent: '', children: [], value: '',
      appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); }
    });
    return nodes.get(id);
  };
  globalThis.document = { createElement: () => ({ innerHTML: '', children: [], appendChild() {}, append() {} }) };
  const trade = new TradeSim();
  trade.openMarket('long', 100, bar(60_000), { sl: 90 });
  trade.placeLimit('long', 95, bar(60_000), { sl: 90 });
  const account = trade.accountSnapshot();
  const why = '<img src=x onerror=alert(1)>';
  const rec = { side: 'long', entry: 100, exit: 101, qty: 1, pnl: 1, why, closeTs: 60_000 };
  const ses = { id: 'saved', name: '<svg onload=alert(1)>', symbol: 'XAUUSD',
    createdAt: 60_000, trades: [rec], account: { ...account, trades: [rec] }, shots: [] };
  const state = { session: ses, trade, profile: { symbol: 'XAUUSD' } };
  initSessionUi({ state, store: { async list() { return [{ ...ses, count: 1 }]; } }, $: el });
  await activateAccount(ses);
  assert.equal(trade.pos?.entry, 100);
  assert.equal(trade.orders[0].price, 95);
  await renderSession();
  assert.match(el('sessTrades').innerHTML, /&lt;img/);
  assert.doesNotMatch(el('sessTrades').innerHTML, /<img/);
  assert.match(el('sessList').children[0].innerHTML, /&lt;svg/);
  assert.doesNotMatch(el('sessList').children[0].innerHTML, /<svg/);
  state.app = { chart: { isVela: true, resize() {} } };
  initTradePanel({ state, $: el });
  renderTrade(trade.snapshot());
  assert.match(el('tradeList').innerHTML, /&lt;img/);
  assert.doesNotMatch(el('tradeList').innerHTML, /<img/);
});

test('event checkpoints have a hard storage cap and a safe rewind cutoff', async () => {
  const el = () => ({ innerHTML: '', textContent: '', className: '' });
  const trade = new TradeSim();
  const ses = { id: 'old', name: 'old', symbol: 'XAUUSD', trades: [], shots: [] };
  const state = { session: ses, trade, profile: { symbol: 'XAUUSD' },
    replayMode: true, replay: { cursor: 0 }, marks: [],
    app: { chart: { isVela: true, resize() {} }, periodKey: '1m' } };
  let forks = 0;
  const store = { async save() {}, async list() { return []; }, async create() {
    forks++; return { id: 'fork', name: 'fork', trades: [], shots: [] };
  } };
  initSessionUi({ state, store, $: el });
  initTradePanel({ state, store, $: el });
  trade.onChange = onTradeChange;
  for (let i = 0; i < 513; i++) {
    state.replay.cursor = i * 60_000;
    trade.setQty(i + 1);
  }
  await state._tradeSave;
  assert.equal(Object.keys(ses.accountTimeline).length, 512);
  assert.equal(ses.accountTimelineFloor, 0);
  await branchSession(512 * 60_000, 0);
  assert.equal(forks, 1);
  assert.equal(trade.pos, null);
});
