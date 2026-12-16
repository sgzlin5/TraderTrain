import test from 'node:test';
import assert from 'node:assert/strict';
import { initArchiveUi, openArchive } from '../app/src/archiveUi.js';
import { initSessionUi } from '../app/src/sessionUi.js';
import { TradeSim } from '../app/src/trade.js';

const bar = timestamp => ({ timestamp, open: 100, high: 100, low: 100, close: 100 });

test('opening an archive restores its position and pending orders, not only closed trades', async () => {
  const trade = new TradeSim();
  trade.openMarket('long', 100, bar(60_000), { sl: 90 });
  trade.placeLimit('short', 110, bar(60_000), { sl: 120 });
  const account = trade.accountSnapshot();
  trade.resetAccount();
  const archived = { id: 'archive', name: 'archive', note: '', symbol: 'XAUUSD', period: '1m',
    trades: [], shots: [], account };
  const state = { profile: { symbol: 'XAUUSD' }, app: { periodKey: '1m' }, trade,
    session: { id: 'other', trades: [] }, _tradeSeen: 0 };
  const els = new Map();
  const $ = id => { if (!els.has(id)) els.set(id, { value: '', hidden: false, classList: { remove() {} } }); return els.get(id); };
  initSessionUi({ state, $ });
  initArchiveUi({ state, $, store: { get: async () => archived, setActive: async () => {} },
    renderSession: async () => {}, renderTrade: () => {} });
  assert.equal(await openArchive({ id: 'archive' }), true);
  assert.equal(state.session.id, 'archive');
  assert.equal(trade.pos?.side, 'long');
  assert.equal(trade.orders.length, 1);
  assert.equal(trade.orders[0].price, 110);
  assert.equal(archived.trades.length, 0);
});
