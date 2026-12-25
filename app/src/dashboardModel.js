// 控制台页的纯计算：把 IndexedDB 里的档案与挑战历史整理成卡片要显示的数字。
// 不碰 DOM，方便单测。
import { reportSummary, equityPoints } from './report.js';
import { sessionCursor, sessionProfile } from './sessionLaunch.js';
import { t as tr } from './i18n.js';

/** 2026/11/30 */
export function fmtDay(ts) {
  if (!Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** 可回放的历史行情：按品种合并同年份分片，保留每段数据的起止与根数 */
export function instrumentRows(profiles) {
  const list = (profiles || []).filter(p => p && p.symbol);
  return list
    .map(p => ({ id: p.id, symbol: p.symbol, first: p.first, last: p.last, bars: p.bars || 0 }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol) || (a.last || 0) - (b.last || 0));
}

/** 每日一题卡：今日成绩（若有）+ 累计 R / 场均 R / 战绩 */
export function dailyCard(history, todayKey) {
  const list = Array.isArray(history) ? history.filter(x => x && Number.isFinite(x.net)) : [];
  const today = list.find(x => (x.issueDay ?? x.day) === todayKey && x.mode === 'daily') || null;
  const rs = list.map(x => x.r).filter(Number.isFinite);
  const wins = list.filter(x => (x.net || 0) > 0).length;
  return {
    today,
    cumulativeR: rs.length ? +rs.reduce((s, v) => s + v, 0).toFixed(2) : 0,
    avgR: rs.length ? +(rs.reduce((s, v) => s + v, 0) / rs.length).toFixed(2) : null,
    record: { wins, total: list.length },
    played: list.length
  };
}

/** 控制台副标题：有历史会话就说清有多少天，没有就给引导语 */
export function subtitle(history) {
  const days = new Set((history || []).map(x => x?.day).filter(Boolean)).size;
  return days ? tr('dashboard.subtitle.days', { days }) : tr('dashboard.subtitle.none');
}

/** +2.00R / -0.35R */
export function fmtR(r) {
  if (!Number.isFinite(r)) return '—';
  return `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;
}

const modeName = mode => (mode === 'session' ? tr('ws.replay.mode.session') : mode === 'random' ? tr('ws.replay.mode.random') : tr('ws.replay.mode.continuous'));

export function sessionCapital(session) {
  const value = session.initialCapital ?? session.account?.equity;
  return Number.isFinite(value) && value > 0 ? value : 100000;
}

export function dashboardSession(session, profiles) {
  if (!session?.id || session.account?.exam) return null;
  const trades = (session.trades || []).filter(t => Number.isFinite(t?.pnl));
  const cursor = sessionCursor(session);
  const blankDefault = !session.name || /^(?:场次|Session) \d{2}-\d{2} \d{2}:\d{2}$/.test(session.name);
  if (!session.isolatedDrawings && !session.endedAt && !trades.length && cursor == null && blankDefault && !session.note && !session.tags?.length) return null;
  const profile = sessionProfile(session, profiles);
  const initialCapital = sessionCapital(session);
  const mode = session.replayCfg?.kind || 'continuous';
  const activityAt = session.lastReviewedAt ?? session.endedAt ?? session.createdAt;
  return { id: session.id, name: session.name || tr('nb.untitled'), symbol: session.symbol, period: session.period || '1m',
    mode, modeLabel: modeName(mode), tags: session.tags || [], cursor, activityAt,
    endedAt: session.endedAt, canResume: !!profile && session.endedAt == null &&
      (cursor == null || (cursor >= profile.first && cursor <= profile.last)), initialCapital, trades };
}

function dashboardStats(trades, initial, points) {
  const stats = reportSummary(trades, initial, points);
  let wins = 0, losses = 0, grossWin = 0, grossLoss = 0, best = null;
  for (const { pnl } of trades) {
    if (pnl > 0) { wins++; grossWin += pnl; }
    else if (pnl < 0) { losses++; grossLoss -= pnl; }
    best = best == null ? pnl : Math.max(best, pnl);
  }
  const payoffRatio = wins && losses ? (grossWin / wins) / (grossLoss / losses) : null;
  return { ...stats, wins, losses, flat: stats.count - wins - losses, payoffRatio, best };
}

export function dashboardOverview(records) {
  const rows = records.filter(Boolean).sort((a, b) => (b.activityAt ?? 0) - (a.activityAt ?? 0));
  const trades = rows.flatMap(session => session.trades);
  const sessions = rows.map(({ trades, ...session }) => {
    const points = equityPoints(trades, session.initialCapital);
    return { ...session, stats: dashboardStats(trades, session.initialCapital, points), points };
  });
  const points = equityPoints(trades, 0);
  return { sessions, recent: sessions.find(session => session.canResume) || sessions[0] || null,
    totals: { stats: dashboardStats(trades, 0, points), points } };
}
