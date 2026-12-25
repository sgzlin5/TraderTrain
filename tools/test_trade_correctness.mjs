import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TradeSim } from '../app/src/trade.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const bar = (timestamp, open, high, low, close = open) => ({ timestamp, open, high, low, close });

test('pending limit never fills on the placement bar or any earlier bar', () => {
  const sim = new TradeSim();
  sim.placeLimit('long', 100, bar(120_000, 101, 102, 99), { sl: 95 });
  sim.onBar(bar(60_000, 101, 102, 99));
  sim.onBar(bar(120_000, 101, 102, 99));
  assert.equal(sim.pos, null);
  assert.equal(sim.orders[0].done, false);
  sim.onBar(bar(180_000, 101, 102, 99));
  assert.equal(sim.pos?.entry, 100);
});

test('long stop gaps through at open, not unreachable stop price', () => {
  const sim = new TradeSim(); sim.setQty(1);
  sim.openMarket('long', 100, bar(60_000, 100, 100, 100), { sl: 95 });
  const closed = sim.onBar(bar(120_000, 90, 92, 88));
  assert.equal(closed.exit, 90);
  assert.equal(closed.pnl, -10);
});

test('short stop gaps through at open; intrabar stop still fills at stop', () => {
  const sim = new TradeSim(); sim.setQty(1);
  sim.openMarket('short', 100, bar(60_000, 100, 100, 100), { sl: 105 });
  assert.equal(sim.onBar(bar(120_000, 110, 111, 107)).exit, 110);
  sim.openMarket('long', 100, bar(180_000, 100, 100, 100), { sl: 95 });
  assert.equal(sim.onBar(bar(240_000, 100, 102, 94)).exit, 95);
});

test('an open position can move its stop past entry toward the latest replay price', () => {
  for (const [side, direction] of [['long', 1], ['short', -1]]) {
    const sim = new TradeSim();
    sim.setQty(2);
    const market = 100 + direction * 10, stop = 100 + direction * 5;
    sim.openMarket(side, 100, bar(60_000, 100, 100, 100), { sl: 100 - direction * 5 });
    sim.onBar(bar(120_000, 100, Math.max(100, market), Math.min(100, market), market));
    assert.equal(sim.setStop(100).ok, true);
    assert.equal(sim.setStop(stop).ok, true);
    assert.equal(sim.setStop(market).ok, false);
    assert.equal(sim.setStop(market + direction).ok, false);
    assert.equal(sim.pos.sl, stop);
    const closed = sim.onBar(bar(180_000, market, Math.max(market, stop), Math.min(market, stop), stop));
    assert.equal(closed.why, 'SL');
    assert.equal(closed.pnl, 10);
    assert.equal(closed.risk, 10);
  }
});

test('an unfilled stop-limit order still checks its stop against the limit price', () => {
  const sim = new TradeSim();
  sim.markPrice(109);
  const order = sim.placeOrder('long', 'stopLimit', bar(60_000, 109, 110, 108), { price: 105, limit: 100, sl: 95 });
  assert.equal(sim.setStop(102).ok, false);
  assert.equal(order.sl, 95);
  assert.equal(sim.setStop(97).ok, true);
  assert.equal(order.sl, 97);
});

test('every new entry rejects missing stops and market entries reject wrong-side stops', () => {
  const sim = new TradeSim();
  const first = bar(60_000, 100, 101, 99);
  for (const side of ['long', 'short']) {
    assert.match(sim.openMarket(side, 100, first).reason, /必须填写止损/);
    assert.equal(sim.openMarket(side, 100, first, { sl: side === 'long' ? 101 : 99 }).ok, false);
    for (const type of ['limit', 'stop', 'stopLimit']) {
      assert.match(sim.placeOrder(side, type, first, { price: 100, limit: 100 }).reason, /必须填写止损/);
    }
  }
  assert.equal(sim.pos, null);
  assert.equal(sim.orders.length, 0);
  assert.equal(sim.placeLimit('short', 100, first, { sl: 105 }).sl, 105);
  assert.equal(sim.setStop(null).ok, false);
});

test('a restored unprotected order waits for a valid stop before it can fill', () => {
  const sim = new TradeSim();
  sim.placeLimit('long', 100, bar(60_000, 100, 101, 99), { sl: 95 });
  const old = sim.accountSnapshot();
  delete old.orders[0].sl;
  sim.restoreAccount(old);
  sim.onBar(bar(120_000, 100, 101, 99));
  assert.equal(sim.pos, null);
  assert.equal(sim.orders[0].done, false);
  assert.equal(sim.setStop(95).ok, true);
  sim.onBar(bar(180_000, 100, 101, 99));
  assert.equal(sim.pos?.entry, 100);
  assert.equal(sim.pos?.sl, 95);
});

test('account snapshot is detached and restores pending orders and position', () => {
  const sim = new TradeSim();
  sim.placeLimit('long', 95, bar(60_000, 100, 100, 100), { sl: 90 });
  sim.openMarket('long', 100, bar(60_000, 100, 100, 100), { sl: 95 });
  const saved = sim.accountSnapshot();
  sim.cancelOrders(); sim.closePos(101, bar(120_000, 101, 101, 101));
  sim.restoreAccount(saved);
  assert.equal(sim.pos.entry, 100);
  assert.equal(sim.orders[0].done, false);
  assert.equal(sim.trades.length, 0);
  sim.orders[0].price = 1;
  assert.equal(saved.orders[0].price, 95);
});


test('restored completed order history does not affect pending matching or notifications', () => {
  let notifications = 0;
  const sim = new TradeSim({ onChange: () => notifications++ });
  const first = sim.placeLimit('long', 100, bar(60_000, 101, 102, 101), { sl: 95 });
  const second = sim.placeLimit('long', 99, bar(60_000, 101, 102, 101), { sl: 94 });
  const saved = sim.accountSnapshot();
  saved.orders = [...Array.from({ length: 10000 }, (_, i) => ({ id: i + 100, done: true })), ...saved.orders];
  sim.restoreAccount(saved);
  notifications = 0;
  sim.onBar(bar(120_000, 101, 103, 101));
  assert.equal(notifications, 0);
  sim.onBar(bar(180_000, 101, 102, 98, 100));
  assert.equal(notifications, 1);
  assert.equal(sim.pos.entry, 100);
  assert.equal(sim.orders.at(-2).id, first.id);
  assert.equal(sim.orders.at(-2).done, true);
  assert.deepEqual(sim.pendingOrders().map(o => o.id), [second.id]);
  sim.cancelOrder(second.id);
  assert.equal(sim.pendingOrders().length, 0);
  assert.equal(sim.orders.length, 10001);
});
