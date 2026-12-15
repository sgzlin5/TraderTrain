import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TradeSim } from '../app/src/trade.js';

const bar = (timestamp, open, high, low, close = open) => ({ timestamp, open, high, low, close });

test('pending limit never fills on the placement bar or any earlier bar', () => {
  const sim = new TradeSim();
  sim.placeLimit('long', 100, bar(120_000, 101, 102, 99));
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

test('account snapshot is detached and restores pending orders and position', () => {
  const sim = new TradeSim();
  sim.placeLimit('long', 95, bar(60_000, 100, 100, 100));
  sim.openMarket('long', 100, bar(60_000, 100, 100, 100));
  const saved = sim.accountSnapshot();
  sim.cancelOrders(); sim.closePos(101, bar(120_000, 101, 101, 101));
  sim.restoreAccount(saved);
  assert.equal(sim.pos.entry, 100);
  assert.equal(sim.orders[0].done, false);
  assert.equal(sim.trades.length, 0);
  sim.orders[0].price = 1;
  assert.equal(saved.orders[0].price, 95);
});
