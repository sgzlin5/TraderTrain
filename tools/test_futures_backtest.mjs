import test from 'node:test';
import assert from 'node:assert/strict';
import { FuturesTrade } from '../app/src/futuresTrade.js';
import { journalReportSpec, journalReconcile } from '../app/src/report.js';

const bar = (ts, price) => ({ timestamp: ts, open: price, high: price + 1, low: price - 1, close: price, volume: 0 });

test('standard and micro backtests apply point values and both fees', () => {
  for (const [micro, point] of [[false, 50], [true, 5]]) {
    const t = new FuturesTrade({ symbol: 'ES', micro, fee: 1.75, equity: 25000 });
    t.setQty(2);
    assert.equal(t.openMarket('long', 100, bar(1, 100)).ok, true);
    assert.equal(t.realized, -3.5);
    const trade = t.closePos(102, bar(2, 102));
    assert.equal(trade.pnl, 4 * point - 7);
    assert.equal(trade.fees, 7);
    assert.equal(t.balance, 25000 + 4 * point - 7);
  }
});

test('limit entry fee and stop exit survive account restore', () => {
  const t = new FuturesTrade({ symbol: 'XAUUSD', micro: true, fee: 0.96 });
  t.placeOrder('long', 'limit', bar(1, 100), { price: 100, sl: 99 });
  t.onBar({ timestamp: 2, open: 100, high: 101, low: 99, close: 100 });
  assert.equal(t.trades.length, 1);
  assert.equal(t.trades[0].pnl, -11.92);
  assert.equal(t.realized, -11.92);
  const restored = new FuturesTrade({ symbol: 'ES', fee: 0 });
  restored.restoreAccount(t.accountSnapshot());
  assert.equal(restored.symbol, 'XAUUSD');
  assert.equal(restored.micro, true);
  assert.equal(restored.contract.pointValue, 10);
  assert.equal(restored.realized, -11.92);
  assert.equal(restored.setQty(1.5).ok, false);
});

test('journal reconciliation uses the session point value and custom fee', () => {
  const t = new FuturesTrade({ symbol: 'ES', micro: true, fee: 0.5 });
  t.setQty(2);
  t.openMarket('long', 100, bar(60000, 100));
  t.closePos(102, bar(120000, 102));
  const spec = journalReportSpec(t, { symbol: 'ES' });
  assert.equal(spec.pointValue, 5);
  assert.equal(spec.feePerSide, 0.5);
  assert.equal(journalReconcile(t.trades, spec).ok, true);
});
