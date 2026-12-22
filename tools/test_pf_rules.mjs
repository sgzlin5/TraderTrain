import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateExitOrders, planPfBar, pathForCandle } from '../app/src/pfRules.js';

const MIN = 60_000;
const origin = Date.UTC(2020, 0, 2, 14, 30);
const candle = (minute, open, high = open, low = open, close = open) =>
  ({ timestamp: origin + minute * MIN, open, high, low, close });

test('exit reservation rejects a target that consumes all quantity before the stop', () => {
  const positions = [{ id: 'L', side: 'long', qty: 1, entryPrice: 100 }];
  const targetFirst = allocateExitOrders({
    positions, orders: [
      { id: 'TP', category: 'exit', qty: 1, limit: 200 },
      { id: 'SL', category: 'exit', qty: 1, stop: 96 }
    ]
  });
  assert.equal(targetFirst.fullyCovered, false);
  assert.equal(targetFirst.positions[0].coveredQty, 0);
  assert.equal(targetFirst.uncoveredQty, 1);
  assert.equal(targetFirst.allocations.length, 1);
  assert.equal(targetFirst.allocations[0].orderId, 'TP');

  const stopFirst = allocateExitOrders({
    positions, orders: [
      { id: 'SL', category: 'exit', qty: 1, stop: 96 },
      { id: 'TP', category: 'exit', qty: 1, limit: 200 }
    ]
  });
  assert.equal(stopFirst.fullyCovered, true);
  assert.equal(stopFirst.positions[0].coveredQty, 1);
  assert.equal(stopFirst.allocations.length, 1);
  assert.equal(stopFirst.allocations[0].orderId, 'SL');
  assert.equal(stopFirst.allocations[0].stopPrice, 96);
});

test('exit allocation handles from_entry, qty_percent and multiple batches', () => {
  const positions = [
    { id: 'L', side: 'long', qty: 2, entryPrice: 100 },
    { id: 'S', side: 'short', qty: 1, entryPrice: 110 }
  ];
  const result = allocateExitOrders({
    positions,
    orders: [
      { id: 'L1', category: 'exit', from_entry: 'L', qty_percent: 50, stop: 98 },
      { id: 'L2', category: 'exit', from_entry: 'L', qty_percent: 50, stop: 97 },
      { id: 'S1', category: 'exit', from_entry: 'S', qty: 1, stop: 112 }
    ]
  });
  assert.equal(result.fullyCovered, true);
  assert.deepEqual(result.allocations.map(item => [item.orderId, item.qty, item.stopPrice]),
    [['L1', 1, 98], ['L2', 1, 97], ['S1', 1, 112]]);
  assert.deepEqual(result.positions.map(item => [item.id, item.coveredQty, item.uncoveredQty]),
    [['L', 2, 0], ['S', 1, 0]]);
});

test('partial stops close at their own prices and keep the exam active', () => {
  const positions = [
    { id: 'L1', side: 'long', qty: 1, entryPrice: 100 },
    { id: 'L2', side: 'long', qty: 1, entryPrice: 100 }
  ];
  const orders = [
    { id: 'stop-1', category: 'exit', from_entry: 'L1', qty: 1, stop: 99 },
    { id: 'stop-2', category: 'exit', from_entry: 'L2', qty: 1, stop: 70 }
  ];
  const result = planPfBar({
    positions, orders,
    candle: candle(1, 100, 100, 70, 70),
    baseEquity: 50000 - 2 * 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000
  });
  assert.equal(result.status, 'active');
  assert.deepEqual(result.events.map(event => [event.reason, event.price, event.qty]),
    [['stop', 99, 1], ['stop', 70, 1]]);
  assert.equal(result.events.reduce((sum, event) => sum + event.pnl, 0), -1553.5);
  assert.equal(result.finalEquity, 48443);
  assert.equal(result.remainingPositions.length, 0);
});

test('minute PF path keeps stop-first priority over a same-bar target', () => {
  const result = planPfBar({
    positions: [{ id: 'L', side: 'long', qty: 1, entryPrice: 100 }],
    orders: [{ id: 'bracket', category: 'exit', qty: 1, stop: 99, limit: 102 }],
    candle: candle(1, 103, 104, 98, 100),
    baseEquity: 50000 - 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].reason, 'stop');
  assert.equal(result.events[0].price, 99);
  assert.equal(result.events[0].pnl, -51.75);
  assert.equal(result.finalEquity, 49946.5);
});

test('gap stop fills at the worse open price', () => {
  const result = planPfBar({
    positions: [{ id: 'L', side: 'long', qty: 1, entryPrice: 100 }],
    orders: [{ id: 'stop', category: 'exit', qty: 1, stop: 99 }],
    candle: candle(1, 90, 95, 80, 85),
    baseEquity: 50000 - 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000
  });
  assert.equal(result.events[0].price, 90);
  assert.equal(result.events[0].pnl, (90 - 100) * 50 - 1.75);
});

test('floor crossing on the adverse path liquidates before a lower stop', () => {
  const result = planPfBar({
    positions: [{ id: 'L', side: 'long', qty: 1, entryPrice: 100 }],
    orders: [{ id: 'stop', category: 'exit', qty: 1, stop: 50 }],
    candle: candle(1, 100, 100, 40, 40),
    baseEquity: 50000 - 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000,
    mintick: 0.25
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.failureReason, 'drawdown');
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].reason, 'drawdown');
  assert.equal(result.events[0].price, 60);
  assert.equal(result.remainingPositions.length, 0);
});

test('opening gap below the floor liquidates at the open', () => {
  const result = planPfBar({
    positions: [{ id: 'L', side: 'long', qty: 1, entryPrice: 100 }],
    orders: [{ id: 'stop', category: 'exit', qty: 1, stop: 90 }],
    candle: candle(1, 40, 45, 35, 40),
    baseEquity: 50000 - 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.events[0].price, 40);
  assert.equal(result.events[0].reason, 'drawdown');
});

test('short positions use the mirrored conservative path and target ordering', () => {
  assert.deepEqual(pathForCandle(candle(0, 100, 110, 90, 105), 'short'), [100, 110, 90, 105]);
  const stopped = planPfBar({
    positions: [{ id: 'S', side: 'short', qty: 1, entryPrice: 100 }],
    orders: [{ id: 'bracket', category: 'exit', qty: 1, stop: 102, limit: 98 }],
    candle: candle(1, 99, 103, 97, 100),
    baseEquity: 50000 - 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000
  });
  assert.equal(stopped.events[0].reason, 'stop');
  assert.equal(stopped.events[0].price, 102);
  const targeted = planPfBar({
    positions: [{ id: 'S', side: 'short', qty: 1, entryPrice: 100 }],
    orders: [{ id: 'bracket', category: 'exit', qty: 1, stop: 105, limit: 98 }],
    candle: candle(1, 99, 103, 97, 100),
    baseEquity: 50000 - 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000
  });
  assert.equal(targeted.events[0].reason, 'target');
  assert.equal(targeted.events[0].price, 98);
});

test('intrabar entry can defer the target until the next bar', () => {
  const result = planPfBar({
    positions: [{ id: 'L', side: 'long', qty: 1, entryPrice: 100 }],
    orders: [{ id: 'bracket', category: 'exit', qty: 1, stop: 95, limit: 102 }],
    candle: candle(1, 100, 104, 99, 103),
    baseEquity: 50000 - 1.75,
    pointValue: 50,
    feePerContract: 1.75,
    floor: 48000,
    deferTarget: true
  });
  assert.equal(result.events.length, 0);
  assert.equal(result.remainingPositions.length, 1);
});
