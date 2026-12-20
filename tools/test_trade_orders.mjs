import test from 'node:test';
import assert from 'node:assert/strict';
import { TradeSim } from '../app/src/trade.js';

const bar = (t, o, h, l, c) => ({ timestamp: Date.parse(t), open: o, high: h, low: l, close: c, volume: 1 });

test('stop order triggers on a break and fills at the trigger price', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  const o = sim.placeOrder('long', 'stop', t0, { price: 102, sl: 97, qty: 1 });
  assert.equal(o.kind, 'stop');
  sim.onBar(bar('2026-06-01T15:01:00Z', 100.5, 101.5, 100, 101));   // 未触发
  assert.equal(sim.orders[0].done, false);
  sim.onBar(bar('2026-06-01T15:02:00Z', 101, 102.5, 100.8, 102.2));  // 触发
  assert.equal(sim.orders[0].done, true);
  assert.equal(sim.pos.entry, 102);
});

test('stop order with a gap fills at the worse open, not the trigger', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  sim.placeOrder('short', 'stop', t0, { price: 98, sl: 102, qty: 1 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 95, 96, 94, 95));            // 开盘已跳空到 95
  assert.equal(sim.pos.entry, 95);
});

test('stop-limit triggers first, then only fills when price comes back', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  sim.placeOrder('long', 'stopLimit', t0, { price: 102, limit: 101.5, sl: 99, qty: 1 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 101, 102.4, 100.9, 102.2));  // 触发
  assert.equal(sim.orders[0].triggered, true);
  assert.equal(sim.orders[0].done, false, '触发当根不能成交');
  assert.equal(sim.pos, null);
  sim.onBar(bar('2026-06-01T15:02:00Z', 102, 102.1, 101.6, 101.8));  // 回踩到 101.6 ≤ 101.5? 否
  assert.equal(sim.orders[0].done, false);
  sim.onBar(bar('2026-06-01T15:03:00Z', 101.8, 101.9, 101.2, 101.4)); // 回踩成交
  assert.equal(sim.orders[0].done, true);
  assert.equal(sim.pos.entry, 101.5);
});

test('bracket order carries SL and TP onto the position', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  sim.placeBracket('long', 'limit', t0, { price: 99.5, sl: 98, tp: 102, qty: 1 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 100, 100.2, 99.2, 99.6));
  assert.equal(sim.pos.entry, 99.5);
  assert.equal(sim.pos.sl, 98);
  assert.equal(sim.pos.tp, 102);
  sim.onBar(bar('2026-06-01T15:02:00Z', 99.6, 102.5, 99.4, 102.2));   // 先到 TP
  assert.equal(sim.pos, null);
  assert.equal(sim.trades.at(-1).why, 'TP');
});

test('bad bracket geometry is rejected', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  assert.equal(sim.placeOrder('long', 'limit', t0, { price: 100, sl: 101 }).ok, false);   // SL 在入场之上
  assert.equal(sim.placeOrder('long', 'limit', t0, { price: 100, sl: 95, tp: 99 }).ok, false);    // TP 在入场之下
  assert.equal(sim.placeOrder('short', 'limit', t0, { price: 100, sl: 99 }).ok, false);
  assert.equal(sim.placeOrder('long', 'stopLimit', t0, { price: 102 }).ok, false);        // 缺限价
  assert.equal(sim.placeOrder('long', 'limit', t0, { price: 0 }).ok, false);
  assert.equal(sim.orders.length, 0);
});

test('limit orders keep the old behaviour (fill at the better of price and open)', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  sim.placeLimit('long', 99, t0, { sl: 95, qty: 1 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 98, 98.5, 97.5, 98));         // 跳空低开 → 按 98 成交
  assert.equal(sim.pos.entry, 98);
});

test('same bar hits both SL and TP → SL wins (documented conservative rule)', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 100.5, 99.5, 100);
  sim.openMarket('long', 100, t0, { sl: 98, tp: 104 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 100, 105, 97, 103));   // high 触及 104、low 触及 98
  assert.equal(sim.pos, null);
  assert.equal(sim.trades.at(-1).why, 'SL');
  assert.equal(sim.trades.at(-1).exit, 98);
});

test('same bar rule also applies to shorts', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 100.5, 99.5, 100);
  sim.openMarket('short', 100, t0, { sl: 102, tp: 96 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 100, 103, 95, 97));
  assert.equal(sim.trades.at(-1).why, 'SL');
  assert.equal(sim.trades.at(-1).exit, 102);
});

test('gap fills that invert SL/TP geometry cancel the bracket instead of opening', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  sim.placeLimit('long', 100, t0, { sl: 99, qty: 1 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 98, 98.5, 97.5, 98));
  assert.equal(sim.pos, null);
  assert.equal(sim.trades.length, 0);
  assert.equal(sim.orders[0].cancelled, true);
});

test('closed trades record their entry order and stop changes for server verification', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  sim.openMarket('long', 100, t0, { sl: 95, qty: 1 });
  assert.equal(sim.setStop(97).ok, true);
  const closed = sim.closePos(102, bar('2026-06-01T15:01:00Z', 100, 103, 99, 102));
  assert.deepEqual(closed.entryOrder, { kind: 'market' });
  assert.deepEqual(closed.stopHistory, [{ ts: t0.timestamp, price: 97 }]);
  assert.equal(closed.sl, 97);
});

test('intrabar fills do not use pre-entry extremes to trigger TP/SL', () => {
  const sim = new TradeSim({});
  const t0 = bar('2026-06-01T15:00:00Z', 100, 101, 99, 100);
  sim.placeLimit('long', 99, t0, { sl: 90, tp: 101, qty: 1 });
  sim.onBar(bar('2026-06-01T15:01:00Z', 100, 102, 98, 100));
  assert.equal(sim.pos?.entry, 99);
  assert.equal(sim.pos !== null, true);
  assert.equal(sim.trades.length, 0, 'pre-entry high must not trigger same-bar TP');
  const short = new TradeSim({});
  short.placeOrder('short', 'stop', t0, { price: 110, sl: 111, qty: 1 });
  short.onBar(bar('2026-06-01T15:01:00Z', 120, 125, 100, 101));
  assert.equal(short.pos?.entry, 110);
  assert.equal(short.trades.length, 0, 'pre-entry high must not trigger same-bar SL');
});
