import { pfEasternTime } from './propFirm.js';
import { scanPfCoverage } from './propFirmCoverage.js';
import { t as tr } from './i18n.js';

const DAY = 86400000;

function dateNumber(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new RangeError(tr('pfDates.err.invalidDate'));
  const n = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(n) || new Date(n).toISOString().slice(0, 10) !== day) throw new RangeError(tr('pfDates.err.invalidDate'));
  return n;
}

// Midnight in New York is either UTC+4 or UTC+5 for the historical range
// used by the app. Verify the result rather than assuming a fixed offset.
export function pfMidnight(day) {
  const utc = dateNumber(day);
  for (const offset of [4, 5]) {
    const ts = utc + offset * 3600000;
    const et = pfEasternTime(ts);
    if (et.day === day && et.minutes === 0) return ts;
  }
  throw new RangeError(tr('pfDates.err.nyTime'));
}

export function pfRange(startDay, endDay) {
  const start = dateNumber(startDay), end = dateNumber(endDay);
  const minimum = new Date(start);
  minimum.setUTCFullYear(minimum.getUTCFullYear() + 1);
  if (end < minimum.getTime()) throw new RangeError(tr('pfDates.err.minRange'));
  return { startTs: pfMidnight(startDay), endTs: pfMidnight(endDay) };
}

export async function pfChooseRandomStart(source, first, last, random = Math.random) {
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) throw new RangeError(tr('pfDates.err.rangeShort'));
  const firstDate = dateNumber(pfEasternTime(first).day);
  const lastDate = dateNumber(pfEasternTime(last).day);
  const count = Math.floor((lastDate - firstDate) / DAY) + 1;
  const tried = new Set();
  for (let i = 0; i < Math.min(count * 2, 100); i++) {
    const index = Math.min(count - 1, Math.floor(random() * count));
    if (tried.has(index)) continue;
    tried.add(index);
    const day = new Date(firstDate + index * DAY).toISOString().slice(0, 10);
    const midnight = pfMidnight(day);
    const [bar] = await source.nextBars(midnight - 1, 1);
    if (!bar || bar.timestamp < first || bar.timestamp >= last || pfEasternTime(bar.timestamp).day !== day) continue;
    const [next] = await source.nextBars(bar.timestamp, 1);
    if (next && next.timestamp <= last) return bar;
  }
  throw new RangeError(tr('pfDates.err.noRandomDay'));
}

export async function preparePfStart(source, profile, { mode, startDay, endDay, cursor, onScan } = {}) {
  if (mode === 'random') {
    const bar = await pfChooseRandomStart(source, profile.first, profile.last);
    return { bar, endTs: null, coverage: null };
  }
  if (mode === 'range') {
    const { startTs, endTs } = pfRange(startDay, endDay);
    if (startTs < pfMidnight(pfEasternTime(profile.first).day) || endTs > profile.last) {
      throw new Error(tr('pfDates.err.outOfRange'));
    }
    const [bar] = await source.nextBars(startTs - 1, 1);
    const [endBar] = await source.nextBars(endTs - 1, 1);
    if (!bar || bar.timestamp >= endTs || !endBar || endBar.timestamp > profile.last) {
      throw new Error(tr('pfDates.err.missingBars'));
    }
    onScan?.();
    const coverage = await scanPfCoverage(source, startTs, endTs);
    return { bar, endTs, coverage };
  }
  const bar = await source.prevBar(cursor + 1);
  if (!bar || bar.timestamp !== cursor) throw new Error(tr('pfDates.err.noExactBar'));
  return { bar, endTs: null, coverage: null };
}
