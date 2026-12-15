/**
 * 回放方式（复刻 Charts Replay 的三选一）：连续 / 固定时段 / 随机日
 *
 * 只做「时间怎么走」的纯逻辑：给定游标与配置，算出下一步该落在哪个时刻。
 * 真正推进仍由 replayV / MultiReplay 负责，调用点在 main.js 的 beforeAdvance。
 */
import { pfEasternTime } from './propFirm.js';

export const DEFAULT_SESSION = { start: '09:30', end: '16:00' };

/** 回放配置（缺省 = 连续） */
export function normalizeReplayCfg(cfg = {}) {
  const kind = ['continuous', 'session', 'random'].includes(cfg.kind) ? cfg.kind : 'continuous';
  const norm = (t, fallback) => {
    const v = typeof t === 'string' ? parseHM(t) : null;
    return v == null ? fallback : fmtHM(v);          // 统一成 HH:MM，9:5 → 09:05
  };
  const start = norm(cfg.start, DEFAULT_SESSION.start);
  const end = norm(cfg.end, DEFAULT_SESSION.end);
  return { kind, start, end };
}

export const parseHM = (text) => {
  const [h, m] = String(text || '').split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
};

export const fmtHM = (minutes) => {
  const m = Math.max(0, Math.min(1439, Math.round(minutes)));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

export function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** ET 墙上时间（day + minutes）→ UTC 毫秒；夏令时按回算偏移试 4/5 小时 */
export function etAt(day, minutes) {
  const [y, mo, d] = String(day).split('-').map(Number);
  const wall = Date.UTC(y, mo - 1, d, Math.floor(minutes / 60), minutes % 60);
  for (const off of [4, 5, -4, -5]) {           // 先试夏令时，再试冬令时
    const ts = wall + off * 3600000;
    const p = pfEasternTime(ts);
    if (p.day === day && p.minutes === minutes) return ts;
  }
  return null;
}

/** 源码里第一根 ≥ ts 的分钟线（品种/时段缺口时靠它落位） */
export async function snapForward(source, ts) {
  if (!source?.nextBars || !Number.isFinite(ts)) return null;
  const [bar] = await source.nextBars(ts - 1, 1);
  return bar?.timestamp ?? null;
}

/**
 * 固定时段：游标在窗口外就返回「下一段窗口的起点」；在窗口内返回 null。
 * 窗口内但当天已无后续（收盘）也交给这里，由 snap 落位到下一交易日。
 */
export async function sessionSkip(cursor, cfg, source, { exam = false, challenge = false } = {}) {
  // Exams and challenges own their own sequential clock and prohibit seeks.
  if (exam || challenge) return null;
  const c = normalizeReplayCfg(cfg);
  const startMin = parseHM(c.start), endMin = parseHM(c.end);
  if (startMin == null || endMin == null || startMin >= endMin) return null;
  if (!Number.isFinite(cursor)) return null;
  const p = pfEasternTime(cursor);
  if (p.minutes >= startMin && p.minutes < endMin) return null;   // 窗口内，正常推进
  const day = p.minutes < startMin ? p.day : addDays(p.day, 1);
  const ts = etAt(day, startMin);
  if (!Number.isFinite(ts)) return null;
  return snapForward(source, ts);
}

/** 下一交易日的窗口起点（「下一交易日」按钮 / 随机日之后继续） */
export async function nextDayStart(cursor, cfg, source) {
  const c = normalizeReplayCfg(cfg);
  const startMin = parseHM(c.start) ?? parseHM(DEFAULT_SESSION.start);
  const base = Number.isFinite(cursor) ? pfEasternTime(cursor) : null;
  const day = base ? addDays(base.day, 1) : null;
  if (!day) return null;
  const ts = etAt(day, startMin);
  if (!Number.isFinite(ts)) return null;
  return snapForward(source, ts);
}

export function replayDayBounds(day, cfg) {
  const { start, end } = normalizeReplayCfg(cfg);
  const openTs = etAt(day, parseHM(start)), endTs = etAt(day, parseHM(end));
  return Number.isFinite(openTs) && endTs > openTs ? { day, openTs, endTs } : null;
}

/** Sample a historical day with enough data to run the configured window. */
export async function randomReplayDay(profile, cfg, source, random = Math.random) {
  const first = profile?.first, last = profile?.last;
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return null;
  const firstDay = pfEasternTime(first).day, lastDay = pfEasternTime(last).day;
  const days = 1 + Math.round((Date.parse(lastDay) - Date.parse(firstDay)) / 86_400_000);
  const sampled = new Set();
  for (let attempt = 0; attempt < 12; attempt++) {
    let day = addDays(firstDay, Math.floor(random() * days));
    // A sample can hit a weekend or a data gap. Follow the next actual bar
    // to retry without walking each missing calendar day.
    for (let probe = 0; probe < 4 && day <= lastDay && !sampled.has(day); probe++) {
      sampled.add(day);
      const window = replayDayBounds(day, cfg);
      if (!window || window.endTs - 60_000 > last) break;
      const startTs = await snapForward(source, Math.max(first, window.openTs));
      if (startTs == null || startTs > last) break;
      if (startTs < window.endTs) {
        const lastBar = await source.prevBar(window.endTs);
        if (lastBar?.timestamp > startTs && lastBar.timestamp <= last) return { ...window, startTs, lastTs: lastBar.timestamp };
      }
      const nextDay = pfEasternTime(startTs).day;
      day = nextDay > day ? nextDay : addDays(day, 1);
    }
  }
  return null;
}

export function sessionReplayDay(session) {
  if (!session || !['session', 'random'].includes(session.replayCfg?.kind)) return null;
  if (session.replayWindow) return session.replayWindow;
  // Older sessions already have a selected position and an account at it.
  const cursor = session.cursor ?? session.startTs;
  if (!Number.isFinite(cursor)) return null;
  const bounds = replayDayBounds(pfEasternTime(cursor).day, session.replayCfg);
  return bounds && { ...bounds, startTs: cursor, openTs: Math.min(bounds.openTs, cursor),
    endTs: Math.max(bounds.endTs, cursor + 60_000) };
}

/**
 * 随机日：在 [first, last] 里挑一天，落在该日窗口起点。
 * 连续几次都落不到行情（周末/假期/数据空洞）就顺延，最多试 12 次。
 */
export async function randomDayStart(profile, cfg, source, rand = Math.random) {
  const c = normalizeReplayCfg(cfg);
  const startMin = parseHM(c.start) ?? parseHM(DEFAULT_SESSION.start);
  const first = Number(profile?.first), last = Number(profile?.last);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return null;
  const firstDay = pfEasternTime(first).day, lastDay = pfEasternTime(last).day;
  const spanDays = Math.max(1, Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / 86400000));
  for (let i = 0; i < 12; i++) {
    const day = addDays(firstDay, Math.floor(rand() * (spanDays + 1)));
    const ts = etAt(day, startMin);
    if (!Number.isFinite(ts) || ts < first || ts > last) continue;
    const hit = await snapForward(source, ts);
    if (hit && hit <= last) return hit;
  }
  return null;
}
