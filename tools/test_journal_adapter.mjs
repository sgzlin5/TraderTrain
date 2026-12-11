import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeExecutions } from '../app/src/journalAdapter.js';

const base = { accountId: 'exam-1', instrumentId: 'GC-standard-v1', symbol: 'XAUUSD', contract: 'GC',
  assetClass: 'futures', quantity: 1, fee: 2.3, pointValue: 100, timestamp: Date.parse('2020-01-13T08:25:00Z') };
const fills = [
  { ...base, id: 'open', sequence: 1, side: 'buy', price: 1559.455 },
  { ...base, id: 'close', sequence: 2, side: 'sell', price: 1559.485, timestamp: base.timestamp + 180000 }
];

test('journal adapter reconciles a GC proxy trade and both fees', () => {
  const result = analyzeExecutions(fills, { initialBalance: 50000 });
  assert.equal(result.trades.length, 1);
  assert.ok(Math.abs(result.trades[0].netPnl - (-1.6)) < 1e-9);
  assert.ok(Math.abs(result.metrics.netPnl - (-1.6)) < 1e-9);
  assert.equal(result.metrics.closedTrades, 1);
  assert.equal(result.instruments['GC-standard-v1'].symbol, 'XAUUSD');
  assert.equal('avgRealizedR' in result.metrics, false);
});

test('same-timestamp fills are ordered by authoritative sequence', () => {
  const sameTime = fills.map(x => ({ ...x, timestamp: base.timestamp }));
  const result = analyzeExecutions(sameTime.reverse(), { initialBalance: 50000 });
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].direction, 'long');
  assert.ok(Math.abs(result.trades[0].netPnl + 1.6) < 1e-9);
});

test('missing facts, duplicate events and changing contract specs are rejected', () => {
  const opts = { initialBalance: 50000 };
  assert.throws(() => analyzeExecutions([{ ...fills[0], timestamp: null }], opts), /invalid/);
  assert.throws(() => analyzeExecutions([fills[0], fills[0]], opts), /duplicate/);
  assert.throws(() => analyzeExecutions([fills[0], { ...fills[1], pointValue: 10 }], opts), /conflicting/);
  assert.throws(() => analyzeExecutions([fills[0], { ...fills[1], accountId: 'other' }], opts), /one account/);
  assert.throws(() => analyzeExecutions([{ entry: 100, exit: 110, pnl: 1000 }], opts), /invalid/);
});
