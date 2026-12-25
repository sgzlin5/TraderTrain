// 因子实验室：版本与数据快照。实验存档用它判断当前行情/引擎是否与保存时一致。
import { PF_CONTRACTS, pfEasternTime, pfTradingDayFromEastern } from './propFirm.js';
import { t as tr } from './i18n.js';

export const FACTOR_LAB_VERSION = '2.2.3';
export const FACTOR_ENGINE_VERSION = 'factor-score-3';
export const FACTOR_FEATURE_VERSION = 'factor-features-2';
export const FACTOR_VOCAB_VERSION = 'factor-vocab-2';
export const FACTOR_STORE_SCHEMA_VERSION = 4;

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

/** 流式行情指纹器：供紧凑分页行情顺序计算，与对象数组/列式指纹算法一致。 */
export function createFingerprintStream() {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let index = 0;
  return {
    push(timestamp, open, high, low, close, volume) {
      [h1, h2] = hashBar(h1, h2, index++, Number(timestamp), Number(open), Number(high), Number(low), Number(close), Number(volume));
    },
    get count() { return index; },
    finish() {
      const a = mix32(h1, index);
      const b = mix32(h2, index);
      return `${index.toString(36)}-${a.toString(16).padStart(8, '0')}-${b.toString(16).padStart(8, '0')}`;
    },
  };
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

/** 高周期 PF 精确复核使用底层 1m 执行行情；按时间戳无序累加也能检测任意分钟变更。 */
export function createMinuteFingerprintStream() {
  let count = 0;
  let from = null;
  let to = null;
  let sum1 = 0x811c9dc5;
  let sum2 = 0x9e3779b9;
  let xor1 = 0x85ebca6b;
  let xor2 = 0xc2b2ae35;
  const rotl = (value, bits) => ((value << bits) | (value >>> (32 - bits))) >>> 0;
  return {
    push(timestamp, open, high, low, close, volume) {
      const ts = Number(timestamp);
      const t = Number.isFinite(ts) ? Math.floor(ts) : 0;
      count++;
      if (from == null || t < from) from = t;
      if (to == null || t > to) to = t;
      let h1 = 0x811c9dc5;
      let h2 = 0x9e3779b9;
      [h1, h2] = hashBar(h1, h2, 0, t, open, high, low, close, volume);
      sum1 = (sum1 + h1) >>> 0;
      sum2 = (sum2 + rotl(h2, 7)) >>> 0;
      xor1 = (xor1 ^ rotl(h1, 13)) >>> 0;
      xor2 = (xor2 ^ rotl(h2, 19)) >>> 0;
    },
    get count() { return count; },
    get from() { return from; },
    get to() { return to; },
    finish() {
      const a = mix32(sum1, count);
      const b = mix32(sum2, count);
      const c = mix32(xor1, count);
      const d = mix32(xor2, count);
      return {
        fingerprint: `${count.toString(36)}-${a.toString(16).padStart(8, '0')}-${b.toString(16).padStart(8, '0')}-${c.toString(16).padStart(8, '0')}-${d.toString(16).padStart(8, '0')}`,
        bars: count,
        from,
        to,
      };
    },
  };
}

function finiteNumberOrNull(value) {
  return value != null && Number.isFinite(Number(value)) ? Number(value) : null;
}

/** 规范化并校验 1m 执行行情快照，供实验存档与历史导入共用。 */
export function normalizeMinuteSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fingerprint = typeof value.fingerprint === 'string'
    ? value.fingerprint.replace(/\u0000/g, '').slice(0, 160)
    : '';
  if (!fingerprint) return null;
  const barsRaw = Number(value.bars);
  if (!Number.isFinite(barsRaw) || barsRaw < 0) return null;
  const bars = Math.floor(barsRaw);
  const out = {
    fingerprint,
    bars,
    from: finiteNumberOrNull(value.from),
    to: finiteNumberOrNull(value.to),
    coverageStartTs: finiteNumberOrNull(value.coverageStartTs),
    coverageEndTs: finiteNumberOrNull(value.coverageEndTs),
  };
  const periodRaw = Number(value.periodMin);
  if (Number.isFinite(periodRaw) && periodRaw > 0) out.periodMin = Math.floor(periodRaw);
  if (typeof value.profileId === 'string' && value.profileId) out.profileId = value.profileId.slice(0, 128);
  if (typeof value.symbol === 'string' && value.symbol) out.symbol = value.symbol.slice(0, 32);
  return out;
}

export function sameMinuteSnapshot(saved, actual) {
  const a = normalizeMinuteSnapshot(saved);
  const b = normalizeMinuteSnapshot(actual);
  if (!a || !b) return false;
  if (!(a.bars > 0) || !(b.bars > 0)) return false;
  if (a.from == null || a.to == null || b.from == null || b.to == null) return false;
  if (a.coverageStartTs == null || a.coverageEndTs == null || b.coverageStartTs == null || b.coverageEndTs == null) return false;
  if (a.fingerprint !== b.fingerprint || a.bars !== b.bars || a.from !== b.from || a.to !== b.to ||
      a.coverageStartTs !== b.coverageStartTs || a.coverageEndTs !== b.coverageEndTs) return false;
  if (a.periodMin != null && b.periodMin != null && a.periodMin !== b.periodMin) return false;
  return true;
}

/** 与 PF 分钟撮合及快照采集共用的交易时段过滤（只对超过 1 小时的周期启用）。 */
export function pfExecutionMinuteAllowed(timestamp) {
  if (!Number.isFinite(Number(timestamp))) return false;
  const et = pfEasternTime(Number(timestamp));
  const day = new Date(pfTradingDayFromEastern(et) + 'T00:00:00Z').getUTCDay();
  return day !== 0 && day !== 6 && (et.minutes < 17 * 60 || et.minutes >= 18 * 60);
}

/** 采集高周期 PF 实验底层 1m 执行行情指纹与精确覆盖区间；分页倒序流式计算，不保留全部分钟副本。 */
export async function captureMinuteSnapshot({ profile = null, bars = null, config = {}, source = null, pageSize = 50_000 } = {}) {
  if (!profile || typeof profile !== 'object') throw new Error(tr('factorVersion.err.profileNotFound'));
  const periodMin = Math.max(1, Math.floor(Number(config.periodMin) || 1));
  if (periodMin <= 1) return null;
  const spanMs = periodMin * 60_000;
  const MIN = 60_000;
  const list = Array.isArray(bars) ? bars : [];
  const intervals = [];
  for (const bar of list) {
    if (!bar) continue;
    const openTime = Number(bar.openTime ?? bar.timestamp);
    const closeTime = Number(bar.closeTime ?? (openTime + spanMs));
    if (!Number.isFinite(openTime) || !Number.isFinite(closeTime) || closeTime <= openTime) continue;
    intervals.push({ open: openTime, close: closeTime });
  }
  if (!intervals.length) throw new Error(tr('factorVersion.err.noAggregatedBars'));
  const globalStart = intervals[0].open;
  const globalEnd = intervals[intervals.length - 1].close - MIN;
  if (!Number.isFinite(globalStart) || !Number.isFinite(globalEnd) || globalEnd < globalStart) {
    throw new Error(tr('factorVersion.err.invalidBounds'));
  }
  const symbol = String(config.symbol || profile.symbol || '').toUpperCase();
  const sessionFilter = !!PF_CONTRACTS[symbol] && spanMs > 60 * MIN;
  const reader = source || profile.__btSource || new (await import('./source.js')).BarSource(profile);
  const stream = createMinuteFingerprintStream();
  const PAGE = Math.max(1, Math.floor(Number(pageSize) || 50_000));
  let anchor = globalEnd;
  let barIndex = intervals.length - 1;
  let guard = 0;
  while (anchor >= globalStart) {
    if (++guard > 1_000_000) throw new Error(tr('factorVersion.err.pageLimit'));
    const rows = await reader.frame(anchor, MIN, PAGE);
    if (!rows || !rows.length) break;
    const firstTs = Number(rows[0]?.timestamp);
    const lastTs = Number(rows[rows.length - 1]?.timestamp);
    if (!Number.isFinite(firstTs) || !Number.isFinite(lastTs) || lastTs > anchor) {
      throw new Error(tr('factorVersion.err.orderInvalid'));
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const ts = Number(row?.timestamp);
      if (!Number.isFinite(ts) || ts < globalStart || ts > globalEnd) continue;
      while (barIndex >= 0 && ts < intervals[barIndex].open) barIndex--;
      if (barIndex < 0) break;
      if (ts + MIN > intervals[barIndex].close) continue;
      if (sessionFilter && !pfExecutionMinuteAllowed(ts)) continue;
      stream.push(ts, row.open, row.high, row.low, row.close, row.volume);
    }
    if (firstTs <= globalStart || firstTs <= (Number.isFinite(Number(profile.first)) ? Number(profile.first) : -Infinity) ||
        rows.length < PAGE) break;
    anchor = firstTs - 1;
  }
  const summary = stream.finish();
  if (!(summary.bars > 0)) throw new Error(tr('factorVersion.err.noMinuteData'));
  const snapshot = normalizeMinuteSnapshot({
    ...summary,
    coverageStartTs: globalStart,
    coverageEndTs: globalEnd,
    periodMin,
    profileId: profile.id ?? config.profileId ?? null,
    symbol: profile.symbol ?? config.symbol ?? null,
  });
  if (!snapshot) throw new Error(tr('factorVersion.err.snapshotFailed'));
  return snapshot;
}

/** PF 精确复核必须确认原实验档案身份未缺失、未被替换，不能依赖整档案签名或静默回退。 */
export function pfProfileIdentityError({ savedSnapshot = null, config = {}, profile = null, fullProfile = null } = {}) {
  const configId = typeof config?.profileId === 'string' ? config.profileId : '';
  const savedId = typeof savedSnapshot?.profileId === 'string' ? savedSnapshot.profileId : '';
  if (!configId) return tr('factorVersion.err.configNoProfileId');
  if (savedSnapshot && !savedId) return tr('factorVersion.err.snapshotNoProfileId');
  if (savedId && savedId !== configId) {
    return tr('factorVersion.err.profileIdMismatch', { configId, savedId });
  }
  if (!profile || profile.id !== configId) {
    return tr('factorVersion.err.profileMissing', { configId });
  }
  if (!fullProfile || fullProfile.id !== configId) {
    return tr('factorVersion.err.profileChanged', { configId });
  }
  const expectedSymbol = String(savedSnapshot?.symbol || config?.symbol || profile.symbol || fullProfile.symbol || '');
  if (!expectedSymbol) return tr('factorVersion.err.noSymbol');
  if (profile.symbol != null && String(profile.symbol) !== expectedSymbol) {
    return tr('factorVersion.err.profileSymbolMismatch', { symbol: profile.symbol, expected: expectedSymbol });
  }
  if (fullProfile.symbol != null && String(fullProfile.symbol) !== expectedSymbol) {
    return tr('factorVersion.err.localSymbolMismatch', { symbol: fullProfile.symbol, expected: expectedSymbol });
  }
  if (config?.symbol != null && String(config.symbol) && String(config.symbol) !== expectedSymbol) {
    return tr('factorVersion.err.configSymbolMismatch', { symbol: config.symbol, expected: expectedSymbol });
  }
  return null;
}

/** 高周期 PF 精确复核要求保存过权威 1m 执行行情快照，并与本次实际读取的分钟一致；1m 与长区间保持原行为。 */
export function pfMinuteVerificationError({ savedSnapshot = null, config = {}, actualMinuteSnapshot = null, longRange = false } = {}) {
  if (longRange) return null;
  const periodMin = Number(config?.periodMin) || Number(savedSnapshot?.periodMin) || 1;
  if (!(periodMin > 1)) return null;
  const savedMinute = normalizeMinuteSnapshot(savedSnapshot?.minuteSnapshot);
  if (!savedMinute || !(savedMinute.bars > 0) || savedMinute.from == null || savedMinute.to == null ||
      savedMinute.coverageStartTs == null || savedMinute.coverageEndTs == null) {
    return tr('factorVersion.err.missingMinuteSnapshot');
  }
  const actual = normalizeMinuteSnapshot(actualMinuteSnapshot);
  if (!actual || !(actual.bars > 0) || actual.from == null || actual.to == null ||
      actual.coverageStartTs == null || actual.coverageEndTs == null) {
    return tr('factorVersion.err.noVerifiableMinuteData');
  }
  if (!sameMinuteSnapshot(savedMinute, actual)) {
    return tr('factorVersion.err.minuteFingerprintMismatch', { saved: savedMinute.fingerprint, actual: actual.fingerprint });
  }
  return null;
}

export async function fetchVerifiedRecheckBars({
  profile = null, savedSnapshot = null, config = {}, source = null, maxBars = null,
} = {}) {
  if (!profile || typeof profile !== 'object') {
    throw new Error(tr('factorVersion.err.recheckProfileMissing'));
  }
  if (!savedSnapshot || typeof savedSnapshot !== 'object') {
    throw new Error(tr('factorVersion.err.recheckNoSnapshot'));
  }
  if (!savedSnapshot.fingerprint) {
    throw new Error(tr('factorVersion.err.snapshotNoFingerprint'));
  }
  const expectedBars = Number(savedSnapshot.bars);
  if (!Number.isFinite(expectedBars) || expectedBars <= 0) {
    throw new Error(tr('factorVersion.err.snapshotNoBars'));
  }
  const resolved = resolveSnapshotRange(savedSnapshot, config);
  if (!resolved) {
    throw new Error(tr('factorVersion.err.snapshotNoRange'));
  }
  const spanMs = Math.max(60_000, Number(resolved.periodMs) || 60_000);
  const periodMin = Math.max(1, Math.round(spanMs / 60_000));
  const { BT_MAX_BARS, fetchStrategyRange, periodTimeframe } = await import('./backtest.js');
  const limit = Number.isFinite(Number(maxBars)) && Number(maxBars) > 0 ? Number(maxBars) : BT_MAX_BARS;
  const reader = source || new (await import('./source.js')).BarSource(profile);
  const fetched = await fetchStrategyRange({ ...profile, __btSource: reader }, {
    startTs: resolved.startTs,
    endTs: resolved.endTs,
    spanMs,
    timeframe: periodTimeframe(periodMin),
    maxBars: limit,
  });
  const bars = Array.isArray(fetched?.bars) ? fetched.bars : [];
  if (fetched?.truncated) {
    throw new Error(tr('factorVersion.err.recheckCapacity', { limit: limit.toLocaleString() }));
  }
  if (!bars.length) {
    throw new Error(tr('factorVersion.err.recheckEmpty'));
  }
  const actualFingerprint = fingerprintBars(bars);
  if (bars.length !== expectedBars) {
    throw new Error(tr('factorVersion.err.recheckBarCountMismatch', { expected: expectedBars, actual: bars.length }));
  }
  if (!contentFingerprintMatches(savedSnapshot, actualFingerprint)) {
    throw new Error(tr('factorVersion.err.recheckContentMismatch', { saved: savedSnapshot.fingerprint, actual: actualFingerprint }));
  }
  const actualFrom = Number.isFinite(Number(fetched?.from)) ? Number(fetched.from) : Number(bars[0]?.timestamp);
  const actualTo = Number.isFinite(Number(fetched?.to)) ? Number(fetched.to) : Number(bars[bars.length - 1]?.timestamp);
  const savedFrom = Number(savedSnapshot.actualStartTs);
  const savedTo = Number(savedSnapshot.actualEndTs);
  const rangeChanged = (savedSnapshot.actualStartTs != null && Number.isFinite(savedFrom) && actualFrom !== savedFrom) ||
    (savedSnapshot.actualEndTs != null && Number.isFinite(savedTo) && actualTo !== savedTo);
  if (rangeChanged) {
    throw new Error(tr('factorVersion.err.recheckRangeMismatch', { savedStart: savedSnapshot.actualStartTs ?? '—', savedEnd: savedSnapshot.actualEndTs ?? '—', actualStart: actualFrom ?? '—', actualEnd: actualTo ?? '—' }));
  }
  return {
    bars,
    fingerprint: actualFingerprint,
    barsCount: bars.length,
    from: actualFrom,
    to: actualTo,
    range: fetched,
  };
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

/**
 * 统一解析历史快照的恢复区间。
 * 新快照使用 coverageEndTs / actualCloseTs；旧快照优先使用原始请求截止时间，
 * 再退化到按周期推算，并标记 legacy/source 供页面提示。
 */
export function resolveSnapshotRange(snapshot, config = {}) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const num = value => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);
  const periodMin = Number(snapshot.periodMin) || Number(config.periodMin) || 1;
  const periodMs = Math.max(60_000, periodMin * 60_000);
  const actualStart = num(snapshot.actualStartTs);
  const actualEnd = num(snapshot.actualEndTs);
  const requestedStart = num(snapshot.requestedStartTs) ?? num(config.startTs);
  const requestedEnd = num(snapshot.requestedEndTs) ?? num(config.endTs);
  const coverage = num(snapshot.coverageEndTs);
  const actualClose = num(snapshot.actualCloseTs);
  let endTs = null;
  let source = null;
  let legacy = false;
  if (coverage != null) {
    endTs = coverage;
    source = 'coverage';
  } else if (actualClose != null) {
    endTs = actualClose - 60_000;
    source = 'actualClose';
  } else if (requestedEnd != null && (actualEnd == null || requestedEnd >= actualEnd)) {
    endTs = requestedEnd;
    source = 'requested';
    legacy = true;
  } else if (actualEnd != null) {
    endTs = actualEnd + periodMs - 60_000;
    source = 'derived';
    legacy = true;
  }
  const startTs = actualStart ?? requestedStart;
  if (endTs == null || startTs == null) return null;
  return { startTs, endTs, periodMs, source, legacy };
}

export function buildDataSnapshot({ profile = null, config = {}, fetched = null, barCount = null, minuteSnapshot = null } = {}) {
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
  const snapshot = {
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
  const cleanMinutes = normalizeMinuteSnapshot(minuteSnapshot);
  if (cleanMinutes) snapshot.minuteSnapshot = cleanMinutes;
  return snapshot;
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

export function contentFingerprintMatches(saved, actual) {
  return !!(saved && actual && saved.fingerprint && actual === saved.fingerprint);
}

export function downsampleCurve(values, maxPoints = 160) {
  const list = Array.isArray(values) || ArrayBuffer.isView(values) ? Array.from(values) : [];
  if (list.length <= maxPoints) return list.map(Number);
  const out = [];
  const step = (list.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) out.push(Number(list[Math.round(i * step)]));
  return out;
}
