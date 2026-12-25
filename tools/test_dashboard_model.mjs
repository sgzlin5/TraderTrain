// 控制台纯计算：行情列表、每日一题卡、副标题、R 格式。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtDay, instrumentRows, dailyCard, subtitle, fmtR, dashboardOverview, dashboardSession } from '../app/src/dashboardModel.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

test('instrument rows keep every local dataset and sort by symbol', () => {
  const rows = instrumentRows([
    { id: 'GC-1m', symbol: 'GC', first: 1, last: 2, bars: 10 },
    { id: 'ES-1m', symbol: 'ES', first: 3, last: 4, bars: 20 },
    { garbage: true }
  ]);
  assert.deepEqual(rows.map(r => r.symbol), ['ES', 'GC']);
  assert.equal(rows[0].bars, 20);
});

test('daily card picks today only for the daily mode', () => {
  const history = [
    { day: '2026-12-12', mode: 'random', net: 50, r: 1 },
    { day: '2026-12-12', mode: 'daily', net: 200, r: 2, symbol: 'ES', count: 1 },
    { day: '2026-12-11', mode: 'daily', net: -100, r: -0.5 }
  ];
  const card = dailyCard(history, '2026-12-12');
  assert.equal(card.today.r, 2);
  assert.equal(card.cumulativeR, 2.5);
  assert.equal(card.avgR, 0.83);
  assert.deepEqual(card.record, { wins: 2, total: 3 });
});

test('daily card without history stays empty and does not invent numbers', () => {
  const card = dailyCard(undefined, '2026-12-12');
  assert.equal(card.today, null);
  assert.equal(card.avgR, null);
  assert.equal(card.played, 0);
});

test('subtitle counts distinct days', () => {
  assert.equal(subtitle([]), '还没有回测会话');
  assert.equal(subtitle([{ day: 'a' }, { day: 'a' }, { day: 'b' }]), '2 天有回测记录');
});

test('labels format dates and R values', () => {
  assert.equal(fmtDay(Date.UTC(2026, 10, 30, 12)), '2026/11/30');
  assert.equal(fmtDay(undefined), '—');
  assert.equal(fmtR(2), '+2.00R');
  assert.equal(fmtR(-0.355), '-0.35R');
  assert.equal(fmtR(null), '—');
});

test('cross-session equity orders closed trades by time without summing deposits', () => {
  const profiles = [{ id: 'ES-1m', symbol: 'ES', first: 1, last: 200 }];
  const base = { symbol: 'ES', profileId: profiles[0].id, isolatedDrawings: true };
  const active = dashboardSession({ ...base, id: 'active', lastReviewedAt: 30, initialCapital: 50000,
    trades: [{ closeTs: 5, pnl: 120 }, { closeTs: 12, pnl: 0 }] }, profiles);
  const archived = dashboardSession({ ...base, id: 'archived', endedAt: 40, initialCapital: 25000,
    trades: [{ closeTs: 9, pnl: -40 }] }, profiles);
  const exam = dashboardSession({ ...base, id: 'exam', account: { exam: {} } }, profiles);
  const { recent, sessions, totals } = dashboardOverview([active, archived, exam]);

  assert.equal(recent.id, 'active');
  assert.equal(sessions[0].canResume, false);
  assert.deepEqual(sessions.map(row => row.points[0].equity), [25000, 50000]);
  assert.deepEqual(totals.points.map(point => point.equity), [0, 120, 80, 80]);
  assert.deepEqual([totals.stats.wins, totals.stats.losses, totals.stats.flat], [1, 1, 1]);
  assert.equal(totals.stats.maxDrawdown, 40);
  assert.equal(totals.stats.payoffRatio, 3);
});
