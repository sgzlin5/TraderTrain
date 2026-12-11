import test from 'node:test';
import assert from 'node:assert/strict';
import { equityPoints, calendarByDay, reportSummary, reportInitialCapital } from '../app/src/report.js';

const T = (iso) => Date.parse(iso);
const trade = (over) => ({ side: 'long', qty: 1, entry: 100, exit: 101, pnl: 0, openTs: T('2026-06-01T13:30:00Z'),
  closeTs: T('2026-06-01T14:00:00Z'), why: 'TP', sl: 99, tp: 101, risk: 1, mae: -0.5, mfe: 1, maeR: -0.5, mfeR: 1,
  rMultiple: 0, ...over });

test('report starts at the simulator capital rather than a fixed default', () => {
  assert.equal(reportInitialCapital({ equity: 50000, realized: 500 }), 50000);
  assert.equal(reportSummary([trade({ pnl: 500 })], reportInitialCapital({ equity: 50000 })).finalEquity, 50500);
  assert.equal(reportInitialCapital({ equity: 25000 }), 25000);
});

test('equity curve starts at the initial capital and adds each trade', () => {
  const pts = equityPoints([trade({ pnl: 100 }), trade({ pnl: -40, closeTs: T('2026-06-01T15:00:00Z') })], 100000);
  assert.equal(pts.length, 3);
  assert.deepEqual(pts.map(p => p.equity), [100000, 100100, 100060]);
});

test('equity curve sorts by close time, not array order', () => {
  const late = trade({ pnl: -50, closeTs: T('2026-06-02T14:00:00Z') });
  const early = trade({ pnl: 200, closeTs: T('2026-06-01T14:30:00Z') });
  const pts = equityPoints([late, early], 1000);
  assert.deepEqual(pts.map(p => p.equity), [1000, 1200, 1150]);
});

test('calendar aggregates by ET day and marks wins', () => {
  const a = trade({ pnl: 120, closeTs: T('2026-06-01T18:00:00Z') });
  const b = trade({ pnl: -20, closeTs: T('2026-06-01T19:00:00Z') });
  const c = trade({ pnl: 60, closeTs: T('2026-06-02T15:00:00Z') });
  const days = calendarByDay([a, b, c]);
  assert.deepEqual(days.map(d => d.day), ['2026-06-01', '2026-06-02']);
  assert.equal(days[0].pnl, 100);
  assert.equal(days[0].count, 2);
  assert.equal(days[0].wins, 1);
  assert.equal(days[1].pnl, 60);
});

test('summary tracks drawdown, profit factor and R multiples', () => {
  const list = [
    trade({ pnl: 300, rMultiple: 3, maeR: -0.2, mfeR: 3.4 }),
    trade({ pnl: -100, rMultiple: -1, maeR: -1, mfeR: 0.4 }),
    trade({ pnl: -100, rMultiple: -1, maeR: -1.2, mfeR: 0.2 }),
    trade({ pnl: 150, rMultiple: 1.5, maeR: -0.4, mfeR: 1.9 })
  ];
  const s = reportSummary(list, 10000);
  assert.equal(s.count, 4);
  assert.equal(s.net, 250);
  assert.equal(s.finalEquity, 10250);
  assert.equal(s.winRate, 50);
  assert.equal(s.profitFactor, 2.25);
  assert.equal(s.expectancy, 62.5);
  // 峰值 10300 → 最低 10100，回撤 200
  assert.equal(s.maxDrawdown, 200);
  assert.equal(s.avgR, 0.63);          // (3-1-1+1.5)/4 = 0.625 → 0.63
  assert.equal(s.rCount, 4);
});

test('trades without a stop still count but stay out of R stats', () => {
  const s = reportSummary([trade({ pnl: 50, rMultiple: null, maeR: null, mfeR: null, risk: null })], 1000);
  assert.equal(s.count, 1);
  assert.equal(s.avgR, null);
  assert.equal(s.rCount, 0);
});

test('empty report is safe', () => {
  const s = reportSummary([], 50000);
  assert.equal(s.count, 0);
  assert.equal(s.finalEquity, 50000);
  assert.equal(s.profitFactor, 0);
  assert.deepEqual(equityPoints([], 50000).map(p => p.equity), [50000]);
});
