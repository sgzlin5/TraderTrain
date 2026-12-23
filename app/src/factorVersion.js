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

function hashBar(h1, h2, index, ts, open, high, low, close, volume) {
  const tsLo = Number.isFinite(ts) ? Math.floor(ts) : 0;
  h1 = mix32(h1, tsLo);
  h2 = mix32(h2, Math.floor(tsLo / 0x100000000));
  const values = [open, high, low, close];
  const keys = ['open', 'high', 'low', 'close'];
  for (let k = 0; k < 4; k++) {
    const value = Number(values[k]);
    const q = Number.isFinite(value) ? Math.round(value * 10000) : 0;
    h1 = mix32(h1, q);
    h2 = mix32(h2, q ^ (index + keys[k].length * 131));
  }
  const qv = Number.isFinite(volume) ? Math.round(volume * 100) : 0;
  h1 = mix32(h1, qv);
  h2 = mix32(h2, qv);
  return [h1, h2];
}

/** 列式行情指纹；与普通对象数组指纹使用同一混合函数。 */
export function fingerprintColumns(columns = {}, length = null) {
  const n = Math.max(0, Math.floor(Number(length ?? columns?.timestamp?.length ?? columns?.close?.length ?? 0) || 0));
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < n; i++) {
    [h1, h2] = hashBar(
      h1, h2, i,
      Number(columns.timestamp?.[i]), Number(columns.open?.[i]), Number(columns.high?.[i]),
      Number(columns.low?.[i]), Number(columns.close?.[i]), Number(columns.volume?.[i]),
    );
  }
  h1 = mix32(h1, n);
  h2 = mix32(h2, n);
  return `${n.toString(36)}-${h1.toString(16).padStart(8, '0')}-${h2.toString(16).padStart(8, '0')}`;
}

/** 轻量确定性行情指纹：覆盖时间戳、OHLC、成交量与实际根数。 */
export function fingerprintBars(bars) {
  if (bars && !Array.isArray(bars) && bars.columns) return fingerprintColumns(bars.columns, bars.length);
  const list = Array.isArray(bars) ? bars : [];
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < list.length; i++) {
    const bar = list[i] || {};
    [h1, h2] = hashBar(
      h1, h2, i,
      Number(bar.timestamp), Number(bar.open), Number(bar.high),
      Number(bar.low), Number(bar.close), Number(bar.volume),
    );
  }
  h1 = mix32(h1, list.length);
  h2 = mix32(h2, list.length);
  return `${list.length.toString(36)}-${h1.toString(16).padStart(8, '0')}-${h2.toString(16).padStart(8, '0')}`;
}

/** 档案描述符签名：用于检测另一标签页重新导入/覆盖同 ID 行情。 */
export function profileSignature(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const chunks = Array.isArray(profile.chunks)
    ? profile.chunks.map(chunk => [
      String(chunk?.key ?? chunk?.year ?? ''),
      Number.isFinite(Number(chunk?.bars)) ? Number(chunk.bars) : null,
      Number.isFinite(Number(chunk?.bytes)) ? Number(chunk.bytes) : null,
    ]).sort((a, b) => a[0].localeCompare(b[0]))
    : [];
  const live = profile.live ? {
    last: Number.isFinite(Number(profile.live.last)) ? Number(profile.live.last) : null,
    days: Array.isArray(profile.live.days) ? profile.live.days.length : null,
  } : null;
  const text = JSON.stringify({
    id: profile.id ?? null, symbol: profile.symbol ?? null,
    first: Number.isFinite(Number(profile.first)) ? Number(profile.first) : null,
    last: Number.isFinite(Number(profile.last)) ? Number(profile.last) : null,
    chunks, live,
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    h1 = mix32(h1, text.charCodeAt(i));
    h2 = mix32(h2, text.charCodeAt(i) + i);
  }
  return `${text.length.toString(36)}-${h1.toString(16).padStart(8, '0')}-${h2.toString(16).padStart(8, '0')}`;
}

export function buildDataSnapshot({ profile = null, config = {}, fetched = null, barCount = null } = {}) {
  const sourceBars = fetched?.bars;
  const bars = Array.isArray(sourceBars) || (sourceBars && typeof sourceBars.length === 'number') ? sourceBars : [];
  const count = Number.isFinite(Number(barCount)) ? Number(barCount) : (bars.length || 0);
  const firstTs = Array.isArray(bars) ? bars[0]?.timestamp : bars?.columns?.timestamp?.[0];
  const lastBar = Array.isArray(bars) ? bars[bars.length - 1] : null;
  const lastTs = Array.isArray(bars) ? bars[bars.length - 1]?.timestamp : bars?.columns?.timestamp?.[(bars.length || 0) - 1];
  const actualFrom = Number.isFinite(Number(fetched?.from)) ? Number(fetched.from)
    : (Number.isFinite(Number(firstTs)) ? Number(firstTs) : null);
  const actualTo = Number.isFinite(Number(fetched?.to)) ? Number(fetched.to)
    : (Number.isFinite(Number(lastTs)) ? Number(lastTs) : null);
  const periodMs = Math.max(60_000, (Number(config.periodMin) || 1) * 60_000);
  const lastCloseTs = lastBar && Number.isFinite(Number(lastBar.closeTime))
    ? Number(lastBar.closeTime)
    : (Number.isFinite(Number(lastTs)) ? Number(lastTs) + periodMs : null);
  const coverageEndTs = lastCloseTs != null ? lastCloseTs - 60_000 : actualTo;
  return {
    profileId: profile?.id || config.profileId || null,
    symbol: profile?.symbol || config.symbol || null,
    periodMin: Number(config.periodMin) || null,
    requestedStartTs: Number.isFinite(Number(config.startTs)) ? Number(config.startTs) : null,
    requestedEndTs: Number.isFinite(Number(config.endTs)) ? Number(config.endTs) : null,
    actualStartTs: actualFrom,
    actualEndTs: actualTo,
    actualCloseTs: lastCloseTs,
    coverageEndTs,
    bars: count,
    maxBars: Number.isFinite(Number(fetched?.maxBars)) ? Number(fetched.maxBars) : null,
    truncated: !!fetched?.truncated,
    fingerprint: bars.length ? fingerprintBars(bars) : (fetched?.fingerprint || null),
    profileSignature: profileSignature(profile),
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
