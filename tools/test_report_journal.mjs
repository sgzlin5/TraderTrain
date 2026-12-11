// 报告 ↔ Journal Core 三向对账中的"第二方复算"：本地平仓记录 → 成交事实 → 回合 → netPnl。
import test from 'node:test';
import assert from 'node:assert/strict';
import { journalReconcile } from '../app/src/report.js';
import { pfTradePnl, pfContractFor } from '../app/src/propFirm.js';

const T0 = Date.parse('2026-01-05T15:00:00Z');
const trade = (opts) => ({ side: 'long', qty: 1, entry: 100, exit: 103, openTs: T0, closeTs: T0 + 3600e3, ...opts });

test('futures fills reconcile with pfTradePnl when fees match', () => {
  const c = pfContractFor('GC');                      // 100/点，单边 2.30
  const pnl = pfTradePnl({ symbol: 'GC', side: 'long', qty: 1, entry: 3650, exit: 3653 });
  const t = trade({ entry: 3650, exit: 3653, pnl });
  const rec = journalReconcile([t], { symbol: 'GC', pointValue: c.pointValue, feePerSide: c.fee, initialBalance: 50000 });
  assert.equal(rec.closedTrades, 1);
  assert.equal(rec.localNet, pnl);
  assert.ok(Math.abs(rec.journalNet - pnl) < 0.01, `journal ${rec.journalNet} vs ledger ${pnl}`);
  assert.equal(rec.ok, true);
  assert.equal(rec.delta, 0);
});

test('fee mismatch surfaces as a delta instead of passing silently', () => {
  const pnl = pfTradePnl({ symbol: 'GC', side: 'long', qty: 1, entry: 3650, exit: 3653 });
  const rec = journalReconcile([trade({ entry: 3650, exit: 3653, pnl })],
    { symbol: 'GC', pointValue: 100, feePerSide: 0, initialBalance: 50000 });
  assert.equal(rec.ok, false);
  assert.equal(rec.delta, 4.6, '漏掉双边手续费应体现为 +4.60 差额');
});

test('short trades pair as sell-then-buy and keep the local sign', () => {
  const pnl = pfTradePnl({ symbol: 'ES', side: 'short', qty: 2, entry: 4800, exit: 4796 });
  const rec = journalReconcile([trade({ side: 'short', qty: 2, entry: 4800, exit: 4796, pnl })],
    { symbol: 'ES', pointValue: 50, feePerSide: 1.75, initialBalance: 50000 });
  assert.equal(rec.ok, true, `delta ${rec.delta}`);
  assert.ok(Math.abs(rec.journalNet - pnl) < 0.01);
});

test('empty ledger reports null verdict rather than a false pass', () => {
  const rec = journalReconcile([], { initialBalance: 50000 });
  assert.equal(rec.ok, null);
  assert.equal(rec.closedTrades, 0);
  assert.equal(rec.reason, 'no trades');
});

test('every exam contract reconciles: NQ / ES-micro / GC-micro and multi-lot', () => {
  for (const [symbol, qty, entry, exit, micro] of [['NQ', 1, 16500, 16504, false], ['ES', 3, 4800, 4797, true], ['GC', 2, 3650, 3655, true]]) {
    const c = pfContractFor(symbol, micro);
    const pnl = +(((exit - entry) * c.pointValue * qty) - c.fee * qty * 2).toFixed(2);
    const rec = journalReconcile([trade({ side: 'long', qty, entry, exit, pnl })],
      { symbol, pointValue: c.pointValue, feePerSide: c.fee, initialBalance: 50000 });
    assert.equal(rec.ok, true, `${symbol} delta ${rec.delta}`);
    assert.ok(Math.abs(rec.journalNet - pnl) < 0.01, `${symbol} journal ${rec.journalNet} vs ${pnl}`);
  }
});
