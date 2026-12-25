// Local exam summaries use booked P&L only. Open-position price fluctuations
// are intentionally excluded because a historical snapshot may be stale.
import { pfDailyProfits, pfEasternTime, pfTradingDay } from './propFirm.js';
import { t as tr } from './i18n.js';

const round = n => Math.round((n + Number.EPSILON) * 100) / 100;
const localDate = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });

export const pfAccountCode = id => `PF-${id.replace(/^PF-/i, '').slice(0, 8).toUpperCase()}`;

export function pfPassDate(record) {
  if (Number.isFinite(record.completedAt)) return { date: localDate.format(record.completedAt), dateLabel: tr('pfStats.passDateLabel') };
  const { finishedAt, cursor } = record.account.exam;
  return { date: pfEasternTime(finishedAt ?? cursor).day, dateLabel: tr('pfStats.passDateFallbackLabel') };
}

export function pfTradeDays(trades, pos) {
  const timestamps = trades.flatMap(trade => [trade.openTs, trade.closeTs]);
  if (pos) timestamps.push(pos.openTs);
  return new Set([...new Set(timestamps.filter(Number.isFinite))].map(pfTradingDay)).size;
}

export function pfCertificate(record) {
  const { exam, equity, realized, trades } = record.account;
  if (exam.status !== 'passed') return null;
  const balance = round(equity + realized);
  const bestDay = Math.max(0, ...Object.values(pfDailyProfits(exam, balance)));
  return {
    id: record.id, accountCode: pfAccountCode(record.id), serial: `TT-${record.id.toUpperCase()}`,
    ...pfPassDate(record), realized, balance, tradingDays: pfTradeDays(trades),
    bestDayShare: realized > 0 && bestDay > 0 ? bestDay / realized : null
  };
}

export function filterExams(records, { status = 'all', contract = 'all', tag = '' } = {}) {
  const query = String(tag).trim().toLocaleLowerCase();
  return records.filter(record => {
    const account = record?.account;
    if (!account?.exam) return false;
    if (status !== 'all' && account.exam.status !== status) return false;
    if (contract === 'micro' && !account.micro) return false;
    if (contract === 'standard' && account.micro) return false;
    return !query || String(record.tag || '').toLocaleLowerCase().includes(query);
  });
}

export function summarizeExams(records) {
  const completed = records.filter(r => ['passed', 'failed'].includes(r.account.exam.status));
  const passed = completed.filter(r => r.account.exam.status === 'passed').length;
  const failed = completed.length - passed;
  const bookedPnl = round(completed.reduce((n, r) => n + Number(r.account.realized || 0), 0));
  return {
    total: records.length, active: records.length - completed.length, passed, failed,
    passRate: completed.length ? passed / completed.length : null,
    bookedPnl, averagePnl: completed.length ? round(bookedPnl / completed.length) : null,
    closedTrades: completed.reduce((n, r) => n + (Number.isInteger(r.tradeCount) ? r.tradeCount : r.account.trades?.length || 0), 0)
  };
}
