import { t as tr } from './i18n.js';
export const STRATEGY_LAUNCH_KEY = 'tt:strategy-launch';
export const STRATEGY_LAUNCH_ERROR = 'tt:strategy-launch-error';

export const SAMPLE_STRATEGY = `//@version=6
strategy("SMA Cross", overlay=true, initial_capital=100000, default_qty_type=strategy.fixed, default_qty_value=1, commission_type=strategy.commission.percent, commission_value=0.01)
fast = ta.sma(close, 20)
slow = ta.sma(close, 50)
if ta.crossover(fast, slow)
    strategy.entry("L", strategy.long)
if ta.crossunder(fast, slow)
    strategy.close("L")
`;

const DAY = 86_400_000;

export const hasStrategyDeclaration = src => /\bstrategy\s*\(/.test(String(src || ''));

/** Parse a datetime-local value as UTC, matching the backtest panel. */
export function parseUtcLocal(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s = '0'] = match;
  const parts = [y, mo, d, h, mi, s].map(Number);
  const ts = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
  const date = new Date(ts);
  if (date.getUTCFullYear() !== parts[0] || date.getUTCMonth() !== parts[1] - 1 ||
      date.getUTCDate() !== parts[2] || date.getUTCHours() !== parts[3] ||
      date.getUTCMinutes() !== parts[4] || date.getUTCSeconds() !== parts[5]) return null;
  return ts;
}

/** Resolve the setup page range selection against the selected profile. */
export function strategyRangeFor(profile, preset, from, to) {
  if (!profile || !Number.isFinite(profile.first) || !Number.isFinite(profile.last) || profile.last <= profile.first) {
    throw new Error(tr('strategyLaunch.err.noData'));
  }
  if (preset === 'custom') {
    const startTs = parseUtcLocal(from);
    const endTs = parseUtcLocal(to);
    if (!Number.isFinite(startTs) || !Number.isFinite(endTs)) throw new Error(tr('strategyLaunch.err.invalidTime'));
    if (startTs >= endTs) throw new Error(tr('strategyLaunch.err.endAfterStart'));
    if (endTs <= profile.first || startTs >= profile.last) throw new Error(tr('strategyLaunch.err.noOverlap'));
    return { startTs, endTs };
  }
  if (preset === 'all') return { startTs: profile.first, endTs: profile.last };
  const days = Number(preset);
  if (!Number.isFinite(days) || days <= 0) throw new Error(tr('strategyLaunch.err.invalidRange'));
  return { startTs: Math.max(profile.first, profile.last - days * DAY), endTs: profile.last };
}
