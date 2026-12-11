// Local exam summaries use booked P&L only. Open-position price fluctuations
// are intentionally excluded because a historical snapshot may be stale.
const round = n => Math.round((n + Number.EPSILON) * 100) / 100;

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
    closedTrades: completed.reduce((n, r) => n + (r.account.trades?.length || 0), 0)
  };
}
