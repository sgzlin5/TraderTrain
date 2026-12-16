import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TradeSim } from '../app/src/trade.js';
import { initSessionUi, wireSession, renderSessionList } from '../app/src/sessionUi.js';
import { initTradePanel, onTradeChange } from '../app/src/tradePanel.js';

const elements = new Map();
const el = id => {
  if (!elements.has(id)) elements.set(id, {
    value: '', innerHTML: '', textContent: '', children: [],
    getBoundingClientRect() { return { width: 0 }; }, querySelectorAll() { return []; },
    appendChild(x) { this.children.push(x); }, append(...xs) { this.children.push(...xs); },
    classList: { toggle() {}, add() {}, remove() {} }, querySelector() { return null; }
  });
  return elements.get(id);
};
globalThis.document = { createElement: () => ({ appendChild(x) { this.children.push(x); }, append(...xs) { this.children.push(...xs); }, children: [], classList: { toggle() {} } }) };
globalThis.window = { devicePixelRatio: 1 };
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const makeStore = () => {
  const records = new Map(); let active = null; let seq = 0;
  return {
    records,
    async activeId() { return active; }, async setActive(id) { active = id; },
    async get(id) { return structuredClone(records.get(id)); },
    async list() { return [...records.values()].map(s => ({ ...s, count: s.trades.length })); },
    async create({ symbol, name, startTs }) {
      const s = { id: `S${++seq}`, symbol, name: name || `Session ${seq}`, startTs,
        createdAt: Date.now(), trades: [], shots: [], note: '' };
      records.set(s.id, structuredClone(s)); active = s.id; return s;
    },
    async save(s) { records.set(s.id, structuredClone(s)); active = s.id; },
    async shotUrl() { return null; }, async remove(id) { records.delete(id); },
    async end(s) { s.endedAt = Date.now(); await this.save(s); }
  };
};
const setup = async () => {
  elements.clear();
  const state = { profile: { symbol: 'XAUUSD' }, trade: new TradeSim(),
    app: { periodKey: '1m', chart: { isVela: true, resize() {} } }, replay: { cursor: 120_000 }, marks: [] };
  const store = makeStore();
  const first = await store.create({ symbol: 'XAUUSD', name: 'first' });
  state.session = first;
  initSessionUi({ state, store, $: el });
  initTradePanel({ state, store, $: el });
  wireSession();
  return { state, store, first };
};

test('switching sessions restores account orders, position, trades and realized; new session is empty', async () => {
  const { state, store, first } = await setup();
  state.trade.placeLimit('long', 95, { timestamp: 60_000 }, { sl: 90 });
  state.trade.openMarket('long', 100, { timestamp: 60_000 }, { sl: 90 });
  first.account = state.trade.accountSnapshot();
  await store.save(first);
  const second = await store.create({ symbol: 'XAUUSD', name: 'second' });
  state.session = second;
  el('sessNew').onclick(); await flush();
  assert.equal(state.trade.pos, null);
  assert.equal(state.trade.orders.length, 0);
  await renderSessionList();
  const row = el('sessList').children.find(row => row.innerHTML?.includes('first'));
  await row.children[0].children[0].onclick();
  assert.equal(state.session.id, first.id);
  assert.equal(state.trade.pos.entry, 100);
  assert.equal(state.trade.orders[0].price, 95);
});

test('trade change never copies historical trades from a different session', async () => {
  const { state, store, first } = await setup();
  state.trade.onChange = onTradeChange;
  const old = { side: 'long', entry: 100, exit: 101, qty: 1, pnl: 1, openTs: 10, closeTs: 20, why: 'manual' };
  state.trade.trades = [old];
  onTradeChange(state.trade.snapshot());
  await flush();
  const other = await store.create({ symbol: 'XAUUSD', name: 'other' });
  state.session = other;
  const fresh = { ...old, closeTs: 40, pnl: 2 };
  state.trade.trades.push(fresh);
  onTradeChange(state.trade.snapshot());
  await flush();
  assert.deepEqual(state.session.trades, [fresh]);
  assert.deepEqual(first.trades, [old]);
});

test('account changes persist an exact replay-time snapshot for a reversible seek', async () => {
  const { state, first } = await setup();
  state.trade.onChange = onTradeChange;
  state.replayMode = true;
  state.trade.placeLimit('long', 95, { timestamp: 120_000 }, { sl: 90 });
  await state._tradeSave;
  assert.equal(first.accountTimeline[120_000].orders[0].price, 95);
  state.trade.orders[0].price = 50;
  assert.equal(first.accountTimeline[120_000].orders[0].price, 95);
});

test('delayed trade screenshot cannot capture the chart after session switch', async () => {
  const { state, store } = await setup();
  let reads = 0;
  el('chart').getBoundingClientRect = () => { reads++; return { width: 0 }; };
  state.trade.onChange = onTradeChange;
  state.trade.openMarket('long', 100, { timestamp: 60_000 }, { sl: 90 });
  await state._tradeSave;
  const second = await store.create({ symbol: 'XAUUSD', name: 'second' });
  state.session = second;
  await new Promise(resolve => setTimeout(resolve, 240));
  assert.equal(reads, 0);
});
