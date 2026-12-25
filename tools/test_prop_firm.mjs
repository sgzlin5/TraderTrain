import test from 'node:test';
import assert from 'node:assert/strict';
import { pfTradePnl, pfClosingFloor, pfTarget, pfResult, pfTradingAllowed, pfExamResult, invalidatePfExamCache,
  pfContractFor, pfContractLabel, pfMaxQty, pfSymbolSupported, PF_TRADABLE } from '../app/src/propFirm.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const cents = n => Math.round((n + Number.EPSILON) * 100) / 100;
function referenceExamResult(exam, balance) {
  let best = 0;
  const daily = exam.daily || {};
  for (const day of Object.keys(daily)) {
    if (exam.day && day === exam.day) continue;
    const profit = daily[day];
    if (!Number.isFinite(profit)) throw new RangeError('Invalid daily profits');
    if (profit > best) best = profit;
  }
  if (exam.day) {
    const current = cents((daily[exam.day] ?? 0) + balance - (exam.dayStartBalance ?? balance));
    if (!Number.isFinite(current)) throw new RangeError('Invalid daily profits');
    best = Math.max(best, current);
  }
  return pfResult({ balance, floor: exam.floor, dailyProfits: [best] });
}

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

test('pfExamResult cache matches full ledger scans and invalidates on direct ledger changes', () => {
  const exam = { day: '2024-03-11', dayStartBalance: 52000, floor: 48000,
    daily: { '2024-03-08': 1000, '2024-03-09': 1000 } };
  for (const balance of [48000, 50000, 51300.01, 53000, 56000]) {
    assert.deepEqual(pfExamResult(exam, balance), referenceExamResult(exam, balance));
  }
  assert.equal(pfExamResult(exam, 53000).status, 'passed');
  exam.daily['2024-03-08'] = 4000;
  assert.equal(pfExamResult(exam, 53000).status, 'active');
  assert.deepEqual(pfExamResult(exam, 53000), referenceExamResult(exam, 53000));
  exam.daily['2024-03-10'] = 5000;
  assert.equal(pfExamResult(exam, 53000).status, 'active');
  assert.deepEqual(pfExamResult(exam, 53000), referenceExamResult(exam, 53000));
  exam.daily = { '2024-03-08': 1000 };
  assert.equal(pfExamResult(exam, 53000).status, 'passed');
  const copy = { ...exam };
  exam.daily['2024-03-08'] = 4000;
  assert.equal(pfExamResult(exam, 53000).status, 'active');
  assert.equal(pfExamResult(copy, 53000).status, 'active');
  const cloned = structuredClone(exam);
  cloned.daily['2024-03-08'] = 1000;
  assert.equal(pfExamResult(cloned, 53000).status, 'passed');
  assert.equal(pfExamResult(exam, 53000).status, 'active');
  invalidatePfExamCache(exam);
  assert.deepEqual(pfExamResult(exam, 53000), referenceExamResult(exam, 53000));
  assert.deepEqual(Object.keys(exam).sort(), ['daily', 'day', 'dayStartBalance', 'floor']);
  assert.deepEqual(structuredClone(exam.daily), { '2024-03-08': 4000 });
});

test('pfExamResult cached checks on a 5000-day ledger are constant time', () => {
  const daily = {};
  for (let i = 0; i < 5000; i++) daily['day-' + i] = i % 7 === 0 ? 1200 : i % 2 ? 100 : -50;
  const exam = { day: 'current', dayStartBalance: 50000, floor: 48000, daily };
  const expected = referenceExamResult(exam, 52000);
  pfExamResult(exam, 52000);
  const started = performance.now();
  let result;
  for (let i = 0; i < 10000; i++) result = pfExamResult(exam, 52000);
  const elapsed = performance.now() - started;
  assert.deepEqual(result, expected);
  assert.ok(elapsed < 1000, `cached 10,000 checks took ${elapsed.toFixed(1)} ms`);
});
