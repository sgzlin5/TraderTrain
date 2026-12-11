/**
 * 每日挑战（本地版，复刻 Charts Replay 的挑战规则）
 *
 * 规则：美东 09:30 开局、16:00 收盘自动平仓结算；开仓必须带止损；
 * 单笔风险不超过当前权益；R = 净盈亏 ÷ 各笔风险之和。
 * 没有后端，题目按「ET 日期」种子生成，同一天打开就是同一题（可复现）。
 */
import { pfEasternTime } from './propFirm.js';
import { addDays, etAt, snapForward, parseHM } from './replayModes.js';

export const CHALLENGE_OPEN = '09:30';
export const CHALLENGE_CLOSE = '16:00';
const HISTORY_KEY = 'challenge:history';

/** 字符串 → 32 位种子（FNV-1a，稳定跨会话） */
export function seedFrom(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 确定性伪随机（mulberry32） */
export function rngFrom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const dayKeyNow = (ts = Date.now()) => pfEasternTime(ts).day;

/**
 * 出题：在档案覆盖范围内按种子挑一天（同一 day+symbol 永远同一天），
 * 落到 09:30 ET；挑不到行情就往后顺延，最多 14 天。
 */
export async function makeChallenge({ profile, source, day = dayKeyNow(), symbol = null } = {}) {
  const first = Number(profile?.first), last = Number(profile?.last);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return null;
  const firstDay = pfEasternTime(first).day, lastDay = pfEasternTime(last).day;
  const span = Math.max(0, Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / 86400000));
  const rnd = rngFrom(seedFrom(`${day}|${symbol || profile?.symbol || ''}|${profile?.id || ''}`));
  let cursorDay = addDays(firstDay, Math.floor(rnd() * (span + 1)));
  const openMin = parseHM(CHALLENGE_OPEN), closeMin = parseHM(CHALLENGE_CLOSE);
  for (let i = 0; i <= 14; i++) {
    const openTs = etAt(cursorDay, openMin);
    if (Number.isFinite(openTs) && openTs >= first && openTs <= last) {
      const hit = await snapForward(source, openTs);
      if (hit && hit <= last) {
        const closeTs = etAt(pfEasternTime(hit).day, closeMin) ?? hit + 6 * 3600000;
        return { day: pfEasternTime(hit).day, symbol: symbol || profile?.symbol || '', startTs: hit, endTs: closeTs, openMin, closeMin };
      }
    }
    cursorDay = addDays(cursorDay, 1);
  }
  return null;
}

/** 一局是否合规：每笔都要带止损，且风险不超过当时权益 */
export function validateChallengeTrades(trades, { initial = 100000 } = {}) {
  let equity = initial;
  const problems = [];
  for (const [i, t] of (trades || []).entries()) {
    if (!Number.isFinite(t.risk) || !(t.risk > 0)) problems.push(`第 ${i + 1} 笔没有止损`);
    else if (t.risk > equity) problems.push(`第 ${i + 1} 笔风险 ${t.risk.toFixed(2)} 超过权益 ${equity.toFixed(2)}`);
    equity += t.pnl || 0;
  }
  return { ok: problems.length === 0, problems };
}

/** 计分：R = 净盈亏 ÷ Σ风险；风险合计不足 $100 不计入排行 */
export function scoreChallenge(trades, { initial = 100000, minRisk = 100 } = {}) {
  const list = trades || [];
  const net = list.reduce((s, t) => s + (t.pnl || 0), 0);
  const riskSum = list.reduce((s, t) => s + (Number.isFinite(t.risk) ? t.risk : 0), 0);
  const valid = validateChallengeTrades(list, { initial });
  const rankable = riskSum >= minRisk && list.length > 0;
  return {
    count: list.length,
    net: +net.toFixed(2),
    riskSum: +riskSum.toFixed(2),
    r: riskSum > 0 ? +(net / riskSum).toFixed(2) : null,
    rankable,
    valid: valid.ok,
    problems: valid.problems,
    best: list.reduce((m, t) => Math.max(m, t.pnl || 0), -Infinity) === -Infinity ? null : +Math.max(...list.map(t => t.pnl || 0)).toFixed(2)
  };
}

/* ---------------- 成绩历史（kv） ---------------- */

export async function loadChallengeHistory(kvGet) {
  try { const v = await kvGet(HISTORY_KEY); return Array.isArray(v) ? v : []; } catch { return []; }
}

export async function saveChallengeResult(kvGet, kvSet, entry) {
  const list = await loadChallengeHistory(kvGet);
  const next = [entry, ...list.filter(x => !(x.day === entry.day && x.mode === entry.mode))].slice(0, 60);
  try { await kvSet(HISTORY_KEY, next); } catch {}
  return next;
}

export { HISTORY_KEY };
