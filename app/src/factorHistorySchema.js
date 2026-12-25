import { t as tr } from './i18n.js';
// 因子实验室历史存档结构校验与净化。
// 配置导入、IndexedDB 读取共用；丢弃函数/符号/循环等非 JSON 值，限制数组/对象/字符串大小，
// 防止外部配置把异常结构或超大载荷带入页面。文本仍由页面统一 escapeHtml 渲染。
import { normalizeMinuteSnapshot } from './factorVersion.js';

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
  if (plainObject(src.params)) {
    const params = {};
    for (const key of ['lookback', 'threshold', 'minTrades']) {
      if (src.params[key] != null && Number.isFinite(Number(src.params[key]))) params[key] = Number(src.params[key]);
    }
    if (Object.keys(params).length) out.params = params;
  }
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
  if (!plainObject(out)) return null;
  if (out.minuteSnapshot != null) {
    const clean = normalizeMinuteSnapshot(out.minuteSnapshot);
    if (clean) out.minuteSnapshot = clean;
    else delete out.minuteSnapshot;
  }
  return out;
}

function sanitizeStats(value, state) {
  const src = plainObject(value);
  if (!src) return null;
  const out = sanitizeValue(src, state, 1);
  return plainObject(out) ? out : null;
}

function computeRetainedSummary(windows) {
  const tested = windows.filter(item => (item.status === 'tested' || !item.status) && plainObject(item.metrics));
  const noCandidateWindows = windows.filter(item => item.status === 'no_candidate').length;
  const errorWindows = windows.filter(item => item.status === 'error').length;
  const skippedWindows = windows.length - tested.length;
  const emptyWindows = tested.filter(item => (Number(item.metrics.trades) || 0) === 0).length;
  const positiveWindows = tested.filter(item => (Number(item.metrics.net) || 0) > 0).length;
  const trades = tested.reduce((sum, item) => sum + (Number(item.metrics.trades) || 0), 0);
  const net = +tested.reduce((sum, item) => sum + (Number(item.metrics.net) || 0), 0).toFixed(2);
  const fees = +windows.reduce((sum, item) => sum + (Number(item.metrics?.fees) || 0), 0).toFixed(2);
  const netPcts = tested.map(item => Number(item.metrics.netPct)).filter(Number.isFinite);
  return {
    windows: windows.length,
    completedWindows: tested.length,
    qualifiedWindows: tested.length,
    skippedWindows,
    noCandidateWindows,
    errorWindows,
    emptyWindows,
    positiveWindows,
    trades,
    net,
    fees,
    avgWindowNetPct: netPcts.length ? +(netPcts.reduce((a, b) => a + b, 0) / netPcts.length).toFixed(2) : 0,
    minWindowNetPct: netPcts.length ? +Math.min(...netPcts).toFixed(2) : 0,
  };
}

const ANALYSIS_STATUSES = new Set(['ok', 'partial', 'insufficient_data', 'blocked', 'error']);
const ANALYSIS_TYPES = new Set(['ic', 'crossSymbol', 'correlation', 'robustness']);

function sanitizeAnalysisEnvelope(value, expectedType = null, nodeBudget = 20_000) {
  const src = plainObject(value);
  if (!src) return null;
  const clean = sanitizeValue(src, { nodes: 0, maxNodes: nodeBudget }, 0);
  if (!plainObject(clean)) return null;
  const type = typeof clean.type === 'string' && ANALYSIS_TYPES.has(clean.type) ? clean.type : expectedType;
  if (!type || (expectedType && type !== expectedType)) return null;
  clean.type = type;
  clean.version = shortString(clean.version, 64);
  if (!clean.version) return null;
  clean.status = ANALYSIS_STATUSES.has(clean.status) ? clean.status : 'ok';
  clean.createdAt = Number.isFinite(Number(clean.createdAt)) ? Number(clean.createdAt) : null;
  if (clean.candidateId != null) clean.candidateId = shortString(clean.candidateId, 128) || null;
  if (clean.candidateExpr != null) clean.candidateExpr = shortString(clean.candidateExpr, 512) || null;
  clean.tokens = sanitizeStringArray(clean.tokens, 64, 64).map(token => token.toUpperCase());
  clean.warnings = sanitizeStringArray(clean.warnings, 50, 500);
  clean.usedRanges = sanitizeStringArray(clean.usedRanges, 8, 32)
    .filter(item => ['train', 'valid', 'test'].includes(item));
  if (plainObject(clean.params)) {
    const params = {};
    for (const key of ['lookback', 'threshold', 'minTrades']) {
      if (clean.params[key] != null && Number.isFinite(Number(clean.params[key]))) params[key] = Number(clean.params[key]);
    }
    clean.params = Object.keys(params).length ? params : null;
  } else clean.params = null;
  if (clean.summary != null && !plainObject(clean.summary)) clean.summary = null;
  if (clean.dataSnapshot != null && !plainObject(clean.dataSnapshot)) clean.dataSnapshot = null;
  if (clean.config != null && !plainObject(clean.config)) clean.config = {};
  if (clean.versions != null && !plainObject(clean.versions)) clean.versions = null;
  if (clean.seed != null && !Number.isFinite(Number(clean.seed))) clean.seed = null;
  return clean;
}

function sanitizeAnalysisMap(value, type) {
  const src = plainObject(value);
  if (!src) return {};
  const out = {};
  let count = 0;
  for (const [key, raw] of Object.entries(src)) {
    if (count >= 50) break;
    if (typeof key !== 'string' || !key || key.length > 128 || DANGEROUS_KEYS.has(key)) continue;
    const item = sanitizeAnalysisEnvelope(raw, type);
    if (item) { out[key] = item; count++; }
  }
  return out;
}

function sanitizeAnalyses(value) {
  const src = plainObject(value);
  if (!src) return null;
  const out = {};
  for (const type of ['ic', 'crossSymbol', 'robustness']) {
    if (src[type] != null) out[type] = sanitizeAnalysisMap(src[type], type);
  }
  if (src.correlation != null) {
    const direct = plainObject(src.correlation) && src.correlation.type === 'correlation'
      ? sanitizeAnalysisEnvelope(src.correlation, 'correlation')
      : null;
    if (direct) out.correlation = direct;
    else {
      const map = sanitizeAnalysisMap(src.correlation, 'correlation');
      if (Object.keys(map).length) out.correlation = map;
    }
  }
  if (!Object.keys(out).length) return null;
  // 防止异常嵌套把整份历史撑爆：分析对象共享总节点预算。
  const size = JSON.stringify(out).length;
  if (size > 1_500_000) return null;
  return out;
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
    if (limit < src.trades.length) {
      out.tradesTruncated = true;
      out.requestedTrades = src.trades.length;
      out.savedTrades = trades.length;
    }
  }
  const sourceWindows = Array.isArray(src.windows) ? src.windows : null;
  const previousTruncated = src.truncated === true || src.windowDataTruncated === true ||
    src.summary?.windowDataTruncated === true || src.retainedSummary != null;
  let requestedWindows = Number.isFinite(Number(src.requestedWindows))
    ? Math.max(Number(src.requestedWindows), sourceWindows?.length || 0)
    : (Number.isFinite(Number(out.summary?.requestedWindows))
      ? Math.max(Number(out.summary.requestedWindows), sourceWindows?.length || 0)
      : (sourceWindows?.length || 0));
  if (Number.isFinite(Number(out.summary?.windows))) {
    requestedWindows = Math.max(requestedWindows, Number(out.summary.windows));
  }
  const windows = [];
  let droppedInvalid = false;
  if (sourceWindows) {
    for (let i = 0; i < sourceWindows.length; i++) {
      if (windows.length >= MAX_WALKFORWARD_WINDOWS) { droppedInvalid = true; break; }
      if (wfState.nodes > wfState.maxNodes) { droppedInvalid = true; break; }
      const raw = sourceWindows[i];
      if (!plainObject(raw)) { droppedInvalid = true; continue; }
      const clean = sanitizeValue(raw, wfState, 1);
      if (plainObject(clean)) windows.push(clean);
      else droppedInvalid = true;
    }
  }
  const saved = windows.length;
  const truncated = previousTruncated || droppedInvalid || requestedWindows > saved || (src.windows != null && !sourceWindows);
  if (sourceWindows || src.windows != null) out.windows = windows;
  if (truncated) {
    requestedWindows = Math.max(requestedWindows, saved);
    out.truncated = true;
    out.requestedWindows = requestedWindows;
    out.savedWindows = saved;
    out.retainedSummary = computeRetainedSummary(windows);
    if (out.summary && plainObject(out.summary)) {
      const summary = { ...out.summary };
      const summaryWindows = Number.isFinite(Number(summary.windows)) ? Number(summary.windows) : requestedWindows;
      summary.windows = Math.max(summaryWindows, requestedWindows);
      summary.requestedWindows = requestedWindows;
      summary.savedWindows = saved;
      summary.droppedWindows = Math.max(0, requestedWindows - saved);
      summary.windowDataTruncated = true;
      out.summary = summary;
    }
    if (out.stats && plainObject(out.stats)) {
      out.stats = { ...out.stats, requestedWindows, savedWindows: saved, windowDataTruncated: true };
    }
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
  for (const key of ['execution', 'boundaries', 'rechecks']) {
    if (src[key] != null) {
      const clean = sanitizeValue(src[key], state, 1);
      if (plainObject(clean)) out[key] = clean;
    }
  }
  const snapshot = sanitizeDataSnapshot(src.dataSnapshot, state);
  if (snapshot) out.dataSnapshot = snapshot;
  const analyses = sanitizeAnalyses(src.analyses);
  if (analyses) out.analyses = analyses;
  const stats = sanitizeStats(src.stats, state);
  if (stats) out.stats = stats;
  const walkForward = sanitizeWalkForward(src.walkForward);
  if (walkForward) out.walkForward = walkForward;
  return out;
}

export function sanitizeFactorHistory(raw) {
  if (!Array.isArray(raw)) throw new Error(tr('factorHistorySchema.err.invalidHistory'));
  const out = [];
  for (const item of raw) {
    if (out.length >= FACTOR_HISTORY_LIMIT) break;
    const clean = sanitizeFactorRecord(item);
    if (clean) out.push(clean);
  }
  return out;
}
