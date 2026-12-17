import test from 'node:test';
import assert from 'node:assert/strict';
import { pfTradePnl, pfClosingFloor, pfTarget, pfResult, pfTradingAllowed,
  pfContractFor, pfContractLabel, pfMaxQty, pfSymbolSupported, PF_TRADABLE } from '../app/src/propFirm.js';

test('futures P&L includes both sides of commissions', () => {
  assert.equal(pfTradePnl({ symbol: 'ES', side: 'long', qty: 2, entry: 5000, exit: 5010 }), 993);
  assert.equal(pfTradePnl({ symbol: 'MGC', side: 'short', qty: 1, entry: 2000, exit: 1990 }), 98.08);
  assert.throws(() => pfTradePnl({ symbol: 'ES', side: 'long', qty: 0.5, entry: 1, exit: 2 }));
});
test('daily closing floor only rises and is capped', () => {
  assert.equal(pfClosingFloor(48000, 51000), 49000);
  assert.equal(pfClosingFloor(49000, 50000), 49000);
  assert.equal(pfClosingFloor(49000, 54000), 50100);
});
test('consistency raises target; floor touch fails', () => {
  assert.equal(pfTarget([2000, 500]), 5000);
  assert.equal(pfResult({ balance: 53000, floor: 48000, dailyProfits: [2000, 1000] }).status, 'active');
  assert.equal(pfResult({ balance: 53000, floor: 48000, dailyProfits: [1200, 1000, 800] }).status, 'passed');
  assert.equal(pfResult({ balance: 48000, floor: 48000, dailyProfits: [] }).status, 'failed');
});
test('ET trading cutoff follows daylight saving time', () => {
  for (const [before, cutoff, reopen] of [
    ['2026-01-05T21:44:00Z', '2026-01-05T21:45:00Z', '2026-01-05T23:00:00Z'],
    ['2026-07-06T20:44:00Z', '2026-07-06T20:45:00Z', '2026-07-06T22:00:00Z']
  ]) {
    assert.equal(pfTradingAllowed(Date.parse(before)), true);
    assert.equal(pfTradingAllowed(Date.parse(cutoff)), false);
    assert.equal(pfTradingAllowed(Date.parse(reopen)), true);
  }
});

test('exam symbols map to contracts, lot caps and labels', () => {
  assert.deepEqual([...PF_TRADABLE], ['ES', 'NQ', 'GC']);
  assert.equal(pfContractFor('ES').pointValue, 50);
  assert.equal(pfContractFor('es').fee, 1.75);
  assert.equal(pfContractFor('ES', true).pointValue, 5);
  assert.equal(pfContractFor('NQ').pointValue, 20);
  assert.equal(pfContractFor('NQ', true).pointValue, 2);
  assert.equal(pfContractFor('GC').pointValue, 100);
  assert.equal(pfContractFor('GC', true).pointValue, 10);
  // XAUUSD 现货只能套 GC/MGC 规格
  assert.equal(pfContractFor('XAUUSD').pointValue, 100);
  assert.equal(pfContractFor('XAUUSD', true).pointValue, 10);
  assert.equal(pfContractLabel('XAUUSD', true), 'MGC');
  assert.equal(pfMaxQty(false), 4);
  assert.equal(pfMaxQty(true), 40);
  assert.ok(pfSymbolSupported('GC') && !pfSymbolSupported('xauusd'));
  assert.equal(pfSymbolSupported('BTCUSDT'), false);
  assert.throws(() => pfContractFor('BTCUSDT'), RangeError);
});
