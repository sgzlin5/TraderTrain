import test from 'node:test';
import assert from 'node:assert/strict';
import { filterExams, summarizeExams } from '../app/src/propFirmStats.js';

const exam = (status, realized, micro, tag, trades = []) => ({ tag, account: { micro, realized, trades, exam: { status } } });
const data = [exam('passed', 3500, false, '突破', [{}, {}]), exam('failed', -2000, true, '回踩', [{}]), exam('active', 50, true, '突破')];

test('statistics include only completed exams in pass rate, booked P&L and trade count', () => {
  assert.deepEqual(summarizeExams(data), { total: 3, active: 1, passed: 1, failed: 1,
    passRate: 0.5, bookedPnl: 1500, averagePnl: 750, closedTrades: 3 });
  assert.equal(summarizeExams([data[2]]).passRate, null);
  assert.equal(summarizeExams([data[2]]).averagePnl, null);
});

test('filters compose status, contract and case-insensitive tag', () => {
  assert.deepEqual(filterExams(data, { status: 'failed', contract: 'micro', tag: '回' }), [data[1]]);
  assert.deepEqual(filterExams(data, { contract: 'standard', tag: '突破' }), [data[0]]);
  assert.deepEqual(filterExams([exam('passed', 1, false, 'ICT')], { tag: 'ict' }).length, 1);
});
