// Local historical data adapter for the optional native Vela workspace.
// Uses profile IDs as tickers so two local datasets with the same symbol stay distinct.
import { BarSource } from './source.js';

const TIMEFRAMES = Object.freeze({ '1': 60000, '1m': 60000, '5': 300000, '5m': 300000,
  '15': 900000, '15m': 900000, '30': 1800000, '30m': 1800000,
  '60': 3600000, '1h': 3600000, '240': 14400000, '4h': 14400000,
  D: 86400000, '1D': 86400000, '1d': 86400000 });
const MAX_BARS = 20000;

export class LocalVelaProvider {
  constructor(profiles, { sourceFactory = p => new BarSource(p), maxBars = MAX_BARS } = {}) {
    if (!Array.isArray(profiles)) throw new TypeError('profiles must be an array');
    if (!Number.isInteger(maxBars) || maxBars < 1 || maxBars > MAX_BARS) throw new RangeError('invalid bar limit');
    this.profiles = new Map();
    for (const p of profiles) {
      if (!p?.id || !p.symbol || !Number.isFinite(p.first) || !Number.isFinite(p.last) || p.first > p.last || this.profiles.has(p.id)) {
        throw new TypeError('invalid or duplicate profile');
      }
      this.profiles.set(p.id, p);
    }
    this.sourceFactory = sourceFactory;
    this.sources = new Map();
    this.maxBars = maxBars;
  }

  async listSymbols() {
    return [...this.profiles.values()].map(p => ({ ticker: p.id, description: `${p.symbol} · ${p.id}` }));
  }

  async getSymbolInfo(ticker) {
    const p = this.profiles.get(ticker);
    if (!p) return undefined;
    return { ticker, description: p.symbol, timezone: 'Etc/UTC', volume: !p.zeroVolume,
      timeframes: { finest: '1', default: '1', list: ['1', '5', '15', '30', '60', '240', '1D'] } };
  }

  _source(profile) {
    let source = this.sources.get(profile.id);
    if (source) this.sources.delete(profile.id);
    else source = this.sourceFactory(profile);
    this.sources.set(profile.id, source);
    while (this.sources.size > 2) this.sources.delete(this.sources.keys().next().value);
    return source;
  }

  async getBars(ticker, timeframe, range = {}) {
    const profile = this.profiles.get(ticker);
    if (!profile) throw new RangeError('unknown local profile');
    const span = TIMEFRAMES[timeframe];
    if (!span) throw new RangeError('unsupported timeframe');
    if ((range.from != null && !Number.isFinite(range.from)) || (range.to != null && !Number.isFinite(range.to)) ||
        (range.limit != null && (!Number.isInteger(range.limit) || range.limit < 1))) throw new RangeError('invalid bar range');
    const to = Math.min(range.to ?? profile.last, profile.last);
    if (to < profile.first || (range.from != null && range.from > to)) return [];
    const count = Math.min(range.limit ?? this.maxBars, this.maxBars);
    const source = this._source(profile);
    const bars = span === 60000 ? await source.frame1m(to, count) : await source.frame(to, span, count);
    return bars.filter(b => b.timestamp <= to && (range.from == null || b.timestamp >= range.from))
      .map(b => ({ time: b.timestamp, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
  }
}
