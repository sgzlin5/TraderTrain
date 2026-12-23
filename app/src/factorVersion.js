// 因子实验室：版本与数据快照。实验存档用它判断当前行情/引擎是否与保存时一致。
export const FACTOR_LAB_VERSION = '2.0.0';
export const FACTOR_ENGINE_VERSION = 'factor-score-2';
export const FACTOR_FEATURE_VERSION = 'factor-features-2';
export const FACTOR_VOCAB_VERSION = 'factor-vocab-1';
export const FACTOR_STORE_SCHEMA_VERSION = 2;

export function factorVersions() {
  return {
    lab: FACTOR_LAB_VERSION,
    engine: FACTOR_ENGINE_VERSION,
    features: FACTOR_FEATURE_VERSION,
    vocab: FACTOR_VOCAB_VERSION,
    storeSchema: FACTOR_STORE_SCHEMA_VERSION,
  };
}

function mix32(hash, value) {
  return Math.imul(hash ^ (value | 0), 0x01000193) >>> 0;
}

/** 轻量确定性行情指纹：覆盖时间戳、OHLC、成交量与实际根数。 */
export function fingerprintBars(bars) {
  const list = Array.isArray(bars) ? bars : [];
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < list.length; i++) {
    const bar = list[i] || {};
    const ts = Number(bar.timestamp);
    const tsLo = Number.isFinite(ts) ? Math.floor(ts) : 0;
    h1 = mix32(h1, tsLo);
    h2 = mix32(h2, Math.floor(tsLo / 0x100000000));
    for (const key of ['open', 'high', 'low', 'close']) {
      const value = Number(bar[key]);
      const q = Number.isFinite(value) ? Math.round(value * 10000) : 0;
      h1 = mix32(h1, q);
      h2 = mix32(h2, q ^ (i + key.length * 131));
    }
    const volume = Number(bar.volume);
    const qv = Number.isFinite(volume) ? Math.round(volume * 100) : 0;
    h1 = mix32(h1, qv);
    h2 = mix32(h2, qv);
  }
  h1 = mix32(h1, list.length);
  h2 = mix32(h2, list.length);
  return `${list.length.toString(36)}-${h1.toString(16).padStart(8, '0')}-${h2.toString(16).padStart(8, '0')}`;
}

export function buildDataSnapshot({ profile = null, config = {}, fetched = null, barCount = null } = {}) {
  const bars = Array.isArray(fetched?.bars) ? fetched.bars : [];
  const count = Number.isFinite(Number(barCount)) ? Number(barCount) : bars.length;
  const actualFrom = Number.isFinite(Number(fetched?.from)) ? Number(fetched.from)
    : (bars.length ? Number(bars[0]?.timestamp) : null);
  const actualTo = Number.isFinite(Number(fetched?.to)) ? Number(fetched.to)
    : (bars.length ? Number(bars[bars.length - 1]?.timestamp) : null);
  return {
    profileId: profile?.id || config.profileId || null,
    symbol: profile?.symbol || config.symbol || null,
    periodMin: Number(config.periodMin) || null,
    requestedStartTs: Number.isFinite(Number(config.startTs)) ? Number(config.startTs) : null,
    requestedEndTs: Number.isFinite(Number(config.endTs)) ? Number(config.endTs) : null,
    actualStartTs: actualFrom,
    actualEndTs: actualTo,
    bars: count,
    maxBars: Number.isFinite(Number(fetched?.maxBars)) ? Number(fetched.maxBars) : null,
    truncated: !!fetched?.truncated,
    fingerprint: bars.length ? fingerprintBars(bars) : (fetched?.fingerprint || null),
    profileFirst: Number.isFinite(Number(profile?.first)) ? Number(profile.first) : null,
    profileLast: Number.isFinite(Number(profile?.last)) ? Number(profile.last) : null,
  };
}

export function sameDataSnapshot(a, b) {
  if (!a || !b) return false;
  return a.fingerprint === b.fingerprint &&
    a.bars === b.bars &&
    a.periodMin === b.periodMin &&
    a.profileId === b.profileId;
}

export function versionsCompatible(saved, current = factorVersions()) {
  if (!saved || typeof saved !== 'object' || !current) return false;
  return ['engine', 'features', 'vocab'].every(key =>
    typeof saved[key] === 'string' && saved[key] === current[key]);
}

export function downsampleCurve(values, maxPoints = 160) {
  const list = Array.isArray(values) || ArrayBuffer.isView(values) ? Array.from(values) : [];
  if (list.length <= maxPoints) return list.map(Number);
  const out = [];
  const step = (list.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) out.push(Number(list[Math.round(i * step)]));
  return out;
}
