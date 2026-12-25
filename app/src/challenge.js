import { t as tr } from './i18n.js';
/**
 * 每日挑战（本地版，复刻 Charts Replay 的挑战规则）
 *
 * 规则：CR FLEX 50K 账户（本金 $50,000，ES/NQ/GC 合约手数，最多 4 手）；
 * 美东 09:30 开局、16:00 收盘自动平仓结算；开仓必须带止损；单笔风险不超过权益；
 * R = 净盈亏 ÷ 各笔风险之和。
 * 每日题由服务端统一下发，每天北京时间 00:00 换题。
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

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export const dayKeyNow = (ts = Date.now()) => new Date(ts + BEIJING_OFFSET_MS).toISOString().slice(0, 10);

export function dailyChallengeClock(now = Date.now()) {
  const issueDay = dayKeyNow(now);
  return { issueDay, nextResetAt: Date.parse(`${addDays(issueDay, 1)}T00:00:00+08:00`) };
}

/**
 * 出题：在档案覆盖范围内按种子挑一天（同一 day+symbol 永远同一天），
 * 落到 09:30 ET；挑不到行情就往后顺延，最多 14 天。
 */
export async function makeChallenge({ profile, source, day = dayKeyNow(), symbol = null, mode = 'daily', random = Math.random } = {}) {
  const first = Number(profile?.first), last = Number(profile?.last);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return null;
  const firstDay = pfEasternTime(first).day, lastDay = pfEasternTime(last).day;
  const span = Math.max(0, Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / 86400000));
  const rnd = mode === 'random' ? random : rngFrom(seedFrom(`${day}|${symbol || profile?.symbol || ''}|${profile?.id || ''}`));
  let cursorDay = addDays(firstDay, Math.floor(rnd() * (span + 1)));
  const openMin = parseHM(CHALLENGE_OPEN), closeMin = parseHM(CHALLENGE_CLOSE);
  for (let i = 0; i <= 14; i++) {
    const openTs = etAt(cursorDay, openMin);
    if (Number.isFinite(openTs) && openTs >= first && openTs <= last) {
      const hit = await snapForward(source, openTs);
      const et = hit && hit <= last ? pfEasternTime(hit) : null;
      if (et?.day === cursorDay && et.minutes < closeMin) {
        const closeTs = etAt(et.day, closeMin) ?? hit + 6 * 3600000;
        const afterClose = await snapForward(source, closeTs);
        if (afterClose && afterClose <= last) {
          return { day: et.day, symbol: symbol || profile?.symbol || '', startTs: hit, endTs: closeTs, openMin, closeMin };
        }
      }
    }
    cursorDay = addDays(cursorDay, 1);
  }
  return null;
}

/** Check the next undisclosed minute before advancing the chart or matching. */
export async function challengeBoundary(source, cursor, endTs, lastTs = null) {
  if (!source?.nextBars || !Number.isFinite(cursor) || !Number.isFinite(endTs)) throw new Error(tr('challenge.err.invalidReplayState'));
  if (Number.isFinite(lastTs) && lastTs < endTs && cursor >= lastTs) return true;
  const [next] = await source.nextBars(cursor, 1);
  if (!next || !Number.isFinite(next.timestamp) || next.timestamp <= cursor) throw new Error(tr('challenge.err.nextBarUnavailable'));
  return next.timestamp >= endTs;
}

/** Enforce challenge risk at every entry, at fill time, and on stop changes. */
export function challengeTradeGuard({ action, sim, side, price, qty, sl, target } = {}) {
  if (!sim) return tr('challenge.err.accountUnavailable');
  if (action === 'stop') {
    if (price == null) return tr('challenge.err.cannotRemoveStop');
    side = target?.side;
    qty = target?.qty;
    const entry = target?.entry ?? (target?.kind === 'stopLimit' ? target.limit : target?.price);
    const pv = Number(sim._pointValue?.()) || 1;
    const risk = Math.max(0, side === 'long' ? entry - price : price - entry) * qty * pv;
    if (!Number.isFinite(risk) || risk > sim.balance) return tr('challenge.err.stopRiskExceeds');
    return null;
  }
  if (action !== 'entry') return null;
  if (!['long', 'short'].includes(side) || !Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) return tr('challenge.err.invalidOrder');
  if (!Number.isFinite(sl) || sl <= 0) return tr('challenge.err.stopRequired');
  if (side === 'long' ? sl >= price : sl <= price) return tr('challenge.err.stopDirection');
  const pv = Number(sim._pointValue?.()) || 1;
  const risk = Math.abs(price - sl) * qty * pv;
  if (risk > sim.balance) return tr('challenge.err.tradeRiskExceeds', { risk: risk.toFixed(2), equity: sim.balance.toFixed(2) });
  return null;
}

/** 一局是否合规：每笔都要带止损，且风险不超过当时权益 */
export function validateChallengeTrades(trades, { initial = 50000 } = {}) {
  let equity = initial;
  const problems = [];
  for (const [i, t] of (trades || []).entries()) {
    if (!Number.isFinite(t.risk) || !(t.risk > 0)) problems.push(tr('challenge.problem.noStop', { n: i + 1 }));
    else if (t.risk > equity) problems.push(tr('challenge.problem.riskExceeds', { n: i + 1, risk: t.risk.toFixed(2), equity: equity.toFixed(2) }));
    equity += t.pnl || 0;
  }
  return { ok: problems.length === 0, problems };
}

/** 计分：R = 净盈亏 ÷ Σ风险；风险合计不足 $100 不计入排行 */
export function scoreChallenge(trades, { initial = 50000, minRisk = 100 } = {}) {
  const list = trades || [];
  const net = list.reduce((s, t) => s + (t.pnl || 0), 0);
  const riskSum = list.reduce((s, t) => s + (Number.isFinite(t.risk) ? t.risk : 0), 0);
  const valid = validateChallengeTrades(list, { initial });
  const rankable = valid.ok && riskSum >= minRisk && list.length > 0;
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
  const scoreDay = item => item.mode === 'daily' ? item.issueDay ?? item.day : item.day;
  const next = [entry, ...list.filter(x => !(x.mode === entry.mode && scoreDay(x) === scoreDay(entry)))].slice(0, 60);
  try { await kvSet(HISTORY_KEY, next); } catch {}
  return next;
}

export { HISTORY_KEY };
