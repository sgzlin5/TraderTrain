import test from 'node:test';
import assert from 'node:assert/strict';
import { filterExams, pfCertificate, summarizeExams } from '../app/src/propFirmStats.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const exam = (status, realized, micro, tag, trades = []) => ({ tag, account: { micro, realized, trades, exam: { status } } });
const data = [exam('passed', 3500, false, '突破', [{}, {}]), exam('failed', -2000, true, '回踩', [{}]), exam('active', 50, true, '突破')];

test('statistics include only completed exams in pass rate, booked P&L and trade count', () => {
  assert.deepEqual(summarizeExams(data), { total: 3, active: 1, passed: 1, failed: 1,
    passRate: 0.5, bookedPnl: 1500, averagePnl: 750, closedTrades: 3 });
  assert.equal(summarizeExams([data[2]]).passRate, null);
  assert.equal(summarizeExams([data[2]]).averagePnl, null);
  assert.equal(summarizeExams([{ account: { exam: { status: 'passed' }, realized: 10 }, tradeCount: 7 }]).closedTrades, 7);
});

test('filters compose status, contract and case-insensitive tag', () => {
  assert.deepEqual(filterExams(data, { status: 'failed', contract: 'micro', tag: '回' }), [data[1]]);
  assert.deepEqual(filterExams(data, { contract: 'standard', tag: '突破' }), [data[0]]);
  assert.deepEqual(filterExams([exam('passed', 1, false, 'ICT')], { tag: 'ict' }).length, 1);
});

test('an older pass uses its recorded replay date and includes the final unsettled day', () => {
  const finishedAt = Date.parse('2020-06-02T20:00Z');
  const record = {
    id: 'pf-example-1234',
    account: {
      equity: 50000, realized: 3000,
      trades: [{ openTs: Date.parse('2020-06-01T19:00Z'), closeTs: finishedAt }],
      exam: { status: 'passed', finishedAt, day: '2020-06-02', dayStartBalance: 51800,
        daily: { '2020-05-29': 900, '2020-06-01': 900 } }
    }
  };
  const certificate = pfCertificate(record);
  assert.equal(certificate.date, '2020-06-02');
  assert.equal(certificate.dateLabel, '回放通过日期（ET）');
  assert.equal(certificate.balance, 53000);
  assert.equal(certificate.tradingDays, 2);
  assert.equal(certificate.bestDayShare, 0.4);
  record.account.exam.status = 'active';
  assert.equal(pfCertificate(record), null);
});
