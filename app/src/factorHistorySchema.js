// 因子实验室历史存档结构校验与净化。
// 配置导入、IndexedDB 读取共用；丢弃函数/符号/循环等非 JSON 值，限制数组/对象/字符串大小，
// 防止外部配置把异常结构或超大载荷带入页面。文本仍由页面统一 escapeHtml 渲染。
export const FACTOR_HISTORY_LIMIT = 30;
const MAX_DEPTH = 10;
const MAX_NODES = 60_000;
const MAX_STRING = 2048;
const MAX_ARRAY = 2000;
const MAX_KEYS = 300;
export const MAX_WALKFORWARD_WINDOWS = 20_000;
const MAX_WALKFORWARD_NODES = 1_500_000;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function sanitizeValue(value, state, depth = 0) {
  if (state.nodes++ > (state.maxNodes ?? MAX_NODES)) return undefined;
  if (value == null) return value;
  const type = typeof value;
  if (type === 'string') {
    const clean = value.replace(/\u0000/g, '');
    return clean.length > MAX_STRING ? clean.slice(0, MAX_STRING) : clean;
  }
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'boolean') return value;
  if (type === 'undefined') return undefined;
  if (type !== 'object') return undefined;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const out = [];
    const length = Math.min(value.length, MAX_ARRAY);
    for (let i = 0; i < length; i++) {
      const item = sanitizeValue(value[i], state, depth + 1);
      out.push(item === undefined ? null : item);
    }
    return out;
  }
  const out = {};
  let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= MAX_KEYS) break;
    if (typeof key !== 'string' || key.length > 128 || DANGEROUS_KEYS.has(key)) continue;
    const item = sanitizeValue(value[key], state, depth + 1);
    if (item === undefined) continue;
    out[key] = item;
    count++;
  }
  return out;
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function shortString(value, max = 512) {
  return typeof value === 'string' ? value.replace(/\u0000/g, '').slice(0, max) : '';
}

function sanitizeStringArray(value, maxItems = 64, maxLength = 256) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(item => typeof item === 'string')
    .slice(0, maxItems)
    .map(item => item.replace(/\u0000/g, '').slice(0, maxLength));
}

function sanitizeNumberRecord(value) {
  const src = plainObject(value);
  if (!src) return {};
  const out = {};
  let count = 0;
  for (const [key, raw] of Object.entries(src)) {
    if (count >= 500 || key.length > 64 || DANGEROUS_KEYS.has(key)) continue;
    if (typeof key !== 'string') continue;
    const number = Number(raw);
    if (Number.isFinite(number)) { out[key] = number; count++; }
  }
  return out;
}

function sanitizeConfig(value) {
  const src = plainObject(value);
  if (!src) return null;
  const out = sanitizeValue(src, { nodes: 0 }, 0);
  if (!plainObject(out)) return null;
  // 保持已知字段类型稳定，避免外部配置的类型混用破坏后续计算。
  for (const key of ['features', 'operators']) {
    if (out[key] != null) out[key] = sanitizeStringArray(out[key], 32, 32);
  }
  for (const key of ['profileId', 'symbol', 'mode', 'runMode', 'stopType']) {
    if (out[key] != null && typeof out[key] !== 'string') delete out[key];
  }
  if (typeof out.profileId === 'string') out.profileId = out.profileId.slice(0, 128);
  if (typeof out.symbol === 'string') out.symbol = out.symbol.slice(0, 32);
  for (const key of ['periodMin', 'startTs', 'endTs', 'capital', 'fee', 'slippage', 'stopValue',
    'trainRatio', 'validRatio', 'candidates', 'maxLen', 'seed', 'minTrades', 'lookback', 'threshold',
    'maxDDPct', 'wfTrainBars', 'wfTestBars', 'wfStepBars', 'wfWarmupBars']) {
    if (out[key] != null && !Number.isFinite(Number(out[key]))) delete out[key];
    else if (out[key] != null) out[key] = Number(out[key]);
  }
  for (const key of ['pf', 'micro']) if (out[key] != null) out[key] = out[key] === true;
  return out;
}

function sanitizeCandidate(value, state) {
  const src = plainObject(value);
  if (!src) return null;
  const id = shortString(src.id, 128);
  if (!id) return null;
  const tokens = sanitizeStringArray(src.tokens, 32, 64).map(token => token.toUpperCase());
  if (!tokens.length) return null;
  const expr = shortString(src.expr ?? src.expression ?? tokens.join(' '), 512);
  const out = {
    id,
    name: shortString(src.name ?? id, 128),
    tokens,
    features: sanitizeStringArray(src.features, 16, 32).map(feature => feature.toUpperCase()),
    expr,
    expression: shortString(src.expression ?? expr, 512),
    score: Number.isFinite(Number(src.score)) ? Number(src.score) : 0,
    screenScore: Number.isFinite(Number(src.screenScore)) ? Number(src.screenScore) : (Number.isFinite(Number(src.score)) ? Number(src.score) : 0),
    passed: src.passed === true,
    validPassed: src.validPassed !== false,
    reasons: sanitizeStringArray(src.reasons, 50, 500),
    validReasons: sanitizeStringArray(src.validReasons, 50, 500),
  };
  if (plainObject(src.metrics)) out.metrics = sanitizeValue(src.metrics, state, 1);
  if (plainObject(src.pfRecheck)) out.pfRecheck = sanitizePfRecheck(src.pfRecheck, state);
  return out;
}

function sanitizePfRecheck(value, state = { nodes: 0 }) {
  const src = plainObject(value);
  if (!src) return null;
  const out = sanitizeValue(src, state, 1);
  if (!plainObject(out)) return null;
  if (out.exam != null) {
    if (!plainObject(out.exam)) out.exam = null;
    else {
      const status = out.exam.status;
      if (typeof status !== 'string') out.exam.status = 'unknown';
      else if (!['passed', 'failed', 'active', 'unknown'].includes(status)) out.exam.status = 'unknown';
      if (out.exam.reason != null && typeof out.exam.reason !== 'string') out.exam.reason = null;
      if (typeof out.exam.reason === 'string') out.exam.reason = out.exam.reason.slice(0, 500);
      if (out.exam.daily != null) out.exam.daily = sanitizeNumberRecord(out.exam.daily);
    }
  }
  if (out.contractSymbol != null && typeof out.contractSymbol !== 'string') out.contractSymbol = null;
  if (typeof out.contractSymbol === 'string') out.contractSymbol = out.contractSymbol.slice(0, 32);
  return out;
}

function sanitizeFrozenSnapshot(value, state) {
  const src = plainObject(value);
  if (!src) return null;
  const out = sanitizeValue(src, state, 1);
  if (!plainObject(out)) return null;
  if (out.pfRecheck != null) out.pfRecheck = sanitizePfRecheck(out.pfRecheck, state);
  return out;
}

function sanitizeMap(value, sanitizer, state) {
  const src = plainObject(value);
  if (!src) return {};
  const out = {};
  let count = 0;
  for (const [key, raw] of Object.entries(src)) {
    if (count >= 200) break;
    if (typeof key !== 'string' || !key || key.length > 128 || DANGEROUS_KEYS.has(key)) continue;
    const item = sanitizer(raw, state);
    if (item != null) { out[key] = item; count++; }
  }
  return out;
}

function sanitizeVersions(value) {
  const src = plainObject(value);
  if (!src) return null;
  const out = {};
  for (const key of ['lab', 'engine', 'features', 'vocab', 'storeSchema']) {
    if (typeof src[key] === 'string') out[key] = src[key].slice(0, 64);
    else if (key === 'storeSchema' && Number.isFinite(Number(src[key]))) out[key] = Number(src[key]);
  }
  return out;
}

function sanitizeDataSnapshot(value, state) {
  const src = plainObject(value);
  if (!src) return null;
  const out = sanitizeValue(src, state, 1);
  return plainObject(out) ? out : null;
}

function sanitizeStats(value, state) {
  const src = plainObject(value);
  if (!src) return null;
  const out = sanitizeValue(src, state, 1);
  return plainObject(out) ? out : null;
}

function sanitizeWalkForward(value) {
  const src = plainObject(value);
  if (!src) return null;
  const wfState = { nodes: 0, maxNodes: MAX_WALKFORWARD_NODES };
  const out = {};
  if (src.summary != null) {
    const clean = sanitizeValue(src.summary, wfState, 1);
    out.summary = plainObject(clean) ? clean : null;
  }
  if (src.stats != null) {
    const clean = sanitizeValue(src.stats, wfState, 1);
    out.stats = plainObject(clean) ? clean : null;
  }
  if (Array.isArray(src.trades)) {
    const trades = [];
    const limit = Math.min(src.trades.length, 5000);
    for (let i = 0; i < limit; i++) {
      const clean = sanitizeValue(src.trades[i], wfState, 2);
      if (clean !== undefined && clean !== null) trades.push(clean);
    }
    out.trades = trades;
  }
  let requestedWindows = 0;
  let truncated = false;
  if (Array.isArray(src.windows)) {
    requestedWindows = src.windows.length;
    const windows = [];
    for (let i = 0; i < src.windows.length; i++) {
      if (windows.length >= MAX_WALKFORWARD_WINDOWS) { truncated = true; break; }
      if (wfState.nodes > wfState.maxNodes) { truncated = true; break; }
      const raw = src.windows[i];
      if (!plainObject(raw)) { truncated = true; continue; }
      const clean = sanitizeValue(raw, wfState, 1);
      if (plainObject(clean)) windows.push(clean);
      else truncated = true;
    }
    const saved = windows.length;
    if (saved !== requestedWindows) truncated = true;
    out.windows = windows;
    if (truncated) {
      out.truncated = true;
      out.requestedWindows = requestedWindows;
      out.savedWindows = saved;
      if (out.summary && plainObject(out.summary)) {
        const summary = { ...out.summary };
        const clampCount = (key) => {
          if (summary[key] != null && Number.isFinite(Number(summary[key]))) {
            summary[key] = Math.min(Number(summary[key]), saved);
          }
        };
        summary.windows = saved;
        summary.requestedWindows = requestedWindows;
        summary.savedWindows = saved;
        summary.droppedWindows = Math.max(0, requestedWindows - saved);
        summary.windowDataTruncated = true;
        for (const key of ['completedWindows', 'qualifiedWindows', 'positiveWindows', 'skippedWindows',
          'noCandidateWindows', 'errorWindows', 'emptyWindows']) clampCount(key);
        out.summary = summary;
      }
      if (out.stats && plainObject(out.stats)) {
        out.stats = { ...out.stats, windows: saved, requestedWindows, truncated: true };
      }
    }
  } else if (src.windows != null) {
    out.windows = [];
    out.truncated = true;
    out.requestedWindows = 0;
    out.savedWindows = 0;
  }
  return out;
}

export function sanitizeFactorRecord(record) {
  const src = plainObject(record);
  if (!src) return null;
  const id = shortString(src.id, 128).trim();
  if (!id || /[\u0000-\u001f]/.test(id)) return null;
  if (src.config != null && !plainObject(src.config)) return null;
  if (src.results != null && !Array.isArray(src.results)) return null;
  const state = { nodes: 0 };
  const out = { id };
  if (Number.isFinite(Number(src.schemaVersion))) out.schemaVersion = Number(src.schemaVersion);
  if (Number.isFinite(Number(src.at))) out.at = Number(src.at);
  if (src.config != null) out.config = sanitizeConfig(src.config);
  out.results = Array.isArray(src.results)
    ? src.results.slice(0, 160).map(item => sanitizeCandidate(item, state)).filter(Boolean)
    : [];
  out.frozen = sanitizeMap(src.frozen, sanitizeFrozenSnapshot, state);
  out.pfRechecks = sanitizeMap(src.pfRechecks, (value, st) => sanitizePfRecheck(value, st), state);
  const versions = sanitizeVersions(src.versions);
  if (versions) out.versions = versions;
  const snapshot = sanitizeDataSnapshot(src.dataSnapshot, state);
  if (snapshot) out.dataSnapshot = snapshot;
  const stats = sanitizeStats(src.stats, state);
  if (stats) out.stats = stats;
  const walkForward = sanitizeWalkForward(src.walkForward);
  if (walkForward) out.walkForward = walkForward;
  return out;
}

export function sanitizeFactorHistory(raw) {
  if (!Array.isArray(raw)) throw new Error('配置文件中的因子实验历史无效');
  const out = [];
  for (const item of raw) {
    if (out.length >= FACTOR_HISTORY_LIMIT) break;
    const clean = sanitizeFactorRecord(item);
    if (clean) out.push(clean);
  }
  return out;
}
