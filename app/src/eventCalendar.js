// 本地经济日历：读取 app/data/events.json，按回放游标所在 ET 日历日筛选今日重大数据。
// 纯函数便于单测；页面只负责把 describeEventDay 的结果渲染成回放栏倒计时。
import { pfEasternTime } from './propFirm.js';
import { t as tr } from './i18n.js';

export const SOON_WINDOW_MS = 30 * 60_000;

const pad2 = (value) => String(value).padStart(2, '0');

export function parseEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || raw.titleEn || '').trim();
  const timeUtc = String(raw.timeUtc || raw.time || '').trim();
  const ts = Date.parse(timeUtc);
  if (!title || !Number.isFinite(ts)) return null;
  return {
    id: String(raw.id || `${title}-${ts}`),
    title,
    titleEn: String(raw.titleEn || '').trim(),
    currency: String(raw.currency || 'USD').trim().toUpperCase(),
    impact: String(raw.impact || 'high').trim().toLowerCase(),
    category: String(raw.category || '').trim(),
    timeUtc,
    ts,
  };
}

export function normalizeCalendar(input) {
  const list = Array.isArray(input) ? input : input?.events;
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const event = parseEvent(raw);
    if (!event) continue;
    const key = event.id || `${event.ts}|${event.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(event);
  }
  out.sort((a, b) => a.ts - b.ts || a.title.localeCompare(b.title));
  return out;
}

/** 回放游标所在 ET 日历日内发布的事件，按时间升序。 */
export function eventsOnEasternDay(events, cursorTs) {
  if (!Array.isArray(events) || !Number.isFinite(cursorTs)) return [];
  const day = pfEasternTime(cursorTs).day;
  return events
    .filter(event => event && Number.isFinite(event.ts) && pfEasternTime(event.ts).day === day)
    .slice()
    .sort((a, b) => a.ts - b.ts);
}

/**
 * 今日事件摘要：
 * - next：下一个尚未发布的事件（倒计时目标）
 * - last：今日最后一个事件（全部已发布时展示）
 * - state：none / upcoming / soon / released
 */
export function describeEventDay(events, cursorTs) {
  const today = eventsOnEasternDay(events, cursorTs);
  if (!today.length) {
    return { day: Number.isFinite(cursorTs) ? pfEasternTime(cursorTs).day : '', today, next: null, last: null, state: 'none' };
  }
  const next = today.find(event => event.ts > cursorTs) || null;
  const past = today.filter(event => event.ts <= cursorTs);
  if (next) {
    return {
      day: pfEasternTime(cursorTs).day,
      today,
      next,
      last: past[past.length - 1] || null,
      state: next.ts - cursorTs <= SOON_WINDOW_MS ? 'soon' : 'upcoming',
    };
  }
  return {
    day: pfEasternTime(cursorTs).day,
    today,
    next: null,
    last: past[past.length - 1] || today[today.length - 1],
    state: 'released',
  };
}

export function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

export function formatEtClock(ts) {
  if (!Number.isFinite(ts)) return '';
  const parts = pfEasternTime(ts);
  return `${pad2(Math.floor(parts.minutes / 60))}:${pad2(parts.minutes % 60)}`;
}

export function formatEventLine(event, cursorTs) {
  if (!event) return '';
  const clock = formatEtClock(event.ts);
  const status = event.ts > cursorTs
    ? tr('calendar.remaining', { time: formatCountdown(event.ts - cursorTs) })
    : tr('calendar.released');
  return `${clock} ET ${event.title} · ${status}`;
}

export function formatCountdownText(info, cursorTs) {
  if (!info || info.state === 'none') return '';
  const event = info.next || info.last;
  if (!event) return '';
  const clock = formatEtClock(event.ts);
  const status = info.next ? tr('calendar.remaining', { time: formatCountdown(event.ts - cursorTs) }) : tr('calendar.released');
  const extra = info.today.length > 1 ? tr('calendar.todayCount', { n: info.today.length }) : '';
  return tr('calendar.todayLine', { title: event.title, clock, status, extra });
}

export async function loadEventCalendar(url) {
  const target = url || new URL('data/events.json', location.href);
  const response = await fetch(target, { cache: 'no-store' });
  if (!response.ok) throw new Error(tr('calendar.loadFailed', { status: response.status }));
  const data = await response.json();
  return {
    events: normalizeCalendar(data),
    meta: {
      version: Number(data?.version) || 1,
      timezone: String(data?.timezone || 'America/New_York'),
      note: String(data?.note || ''),
      sources: Array.isArray(data?.sources) ? data.sources.map(String) : [],
    },
  };
}
