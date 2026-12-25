// 每日挑战 R 排行榜：提交当日成绩（结算在线才算上榜）+ 读取榜单。
import { t as tr } from './i18n.js';
export const SCORE_API = '/api/scores';
export const LEADERBOARD_API = '/api/leaderboard';

async function parseResponse(res, fallback) {
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.message || tr('leaderboard.err.http', { fallback, status: res.status }));
    err.code = data?.error;
    throw err;
  }
  return data;
}

export async function submitDailyScore(entry, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error(tr('leaderboard.err.noFetch'));
  let res;
  try {
    res = await fetchImpl(SCORE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        issueDay: entry.issueDay,
        questionVersion: entry.questionVersion ?? 1,
        attemptId: entry.attemptId,
        symbol: entry.symbol,
        tradeDay: entry.tradeDay ?? entry.day,
        trades: entry.trades?.map(({ side, entry, exit, qty, initialStop, openTs, closeTs, why, sl, tp, entryOrder, stopHistory }) => ({
          side, entry, exit, qty, initialStop, openTs, closeTs, why, sl, tp,
          entryOrder: entryOrder || null,
          stopHistory: Array.isArray(stopHistory) ? stopHistory.map(e => ({ ts: e.ts, price: e.price })) : []
        })),
      }),
    });
  } catch {
    throw new Error(tr('leaderboard.err.submitOffline'));
  }
  return parseResponse(res, tr('leaderboard.err.submitFailed'));
}

export async function fetchLeaderboard(scope = 'day', day = null, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error(tr('leaderboard.err.noFetch'));
  const qs = new URLSearchParams({ scope });
  if (day) qs.set('day', day);
  let res;
  try {
    res = await fetchImpl(`${LEADERBOARD_API}?${qs}`, { cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch {
    throw new Error(tr('leaderboard.err.fetchOffline'));
  }
  return parseResponse(res, tr('leaderboard.err.fetchFailed'));
}
