// 报告 ↔ Journal Core 三向对账中的"第二方复算"：本地平仓记录 → 成交事实 → 回合 → netPnl。
import test from 'node:test';
import assert from 'node:assert/strict';
import { journalReconcile, journalReportSpec } from '../app/src/report.js';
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

test('an incomplete trade prevents a misleading successful reconciliation', () => {
  const valid = trade({ pnl: 3 });
  const rec = journalReconcile([valid, trade({ pnl: 999, openTs: null })]);
  assert.equal(rec.ok, null);
  assert.equal(rec.reason, 'incomplete trades');
  assert.equal(rec.incomplete, 1);
});

test('report uses the exam contract for XAUUSD proxy and micro accounts, and spot units for ordinary accounts', () => {
  assert.deepEqual(journalReportSpec({ exam: { symbol: 'XAUUSD' }, micro: false }, {}), { symbol: 'XAUUSD', pointValue: 100, feePerSide: 2.30 });
  assert.deepEqual(journalReportSpec({ exam: { symbol: 'GC' }, micro: true }, {}), { symbol: 'GC', pointValue: 10, feePerSide: 0.96 });
  assert.deepEqual(journalReportSpec(null, { symbol: 'NQ' }), { symbol: 'NQ', pointValue: 1, feePerSide: 0 });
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

test('batch golden sample: 120 randomized fills across every contract reconcile', () => {
  let seed = 20261212;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const combos = [['ES', false], ['NQ', false], ['GC', false], ['ES', true], ['NQ', true], ['GC', true]];
  const trades = [];
  for (let i = 0; i < 120; i++) {
    const [symbol, micro] = combos[i % combos.length];
    const c = pfContractFor(symbol, micro);
    const side = rnd() < 0.5 ? 'long' : 'short';
    const qty = 1 + Math.floor(rnd() * 3);
    const entry = 1000 + Math.round(rnd() * 500);
    const exit = entry + (side === 'long' ? 1 : -1) * (Math.round(rnd() * 8) - 2);
    const pnl = +(((side === 'long' ? exit - entry : entry - exit) * c.pointValue * qty) - c.fee * qty * 2).toFixed(2);
    trades.push({ side, qty, entry, exit, pnl, openTs: T0 + i * 60000, closeTs: T0 + i * 60000 + 60e3, contract: `${symbol}${micro ? 'M' : ''}`, pointValue: c.pointValue, fee: c.fee });
  }
  // 按合约分组对账：同一账户内资产规格必须一致
  for (const [symbol, micro] of combos) {
    const group = trades.filter(t => t.contract === `${symbol}${micro ? 'M' : ''}`);
    const c = pfContractFor(symbol, micro);
    const rec = journalReconcile(group, { symbol, pointValue: c.pointValue, feePerSide: c.fee, initialBalance: 50000 });
    assert.equal(rec.ok, true, `${symbol}${micro ? '-micro' : ''} batch delta ${rec.delta}`);
    assert.equal(rec.closedTrades, group.length);
  }
});
