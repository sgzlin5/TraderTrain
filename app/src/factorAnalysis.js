// 因子研究分析公共框架：统一结果契约、因果可见边界、版本/过期判断与多重检验工具。
// 所有分析（IC / 跨品种 / 相关性 / 稳健性）只报告研究结果，不改变搜索适应度或冻结成绩。
import { factorVersions, sameDataSnapshot } from './factorVersion.js';
import { t as tr } from './i18n.js';

export const ANALYSIS_TYPES = Object.freeze(['ic', 'crossSymbol', 'correlation', 'robustness']);
export const ANALYSIS_STATUSES = Object.freeze(['ok', 'partial', 'insufficient_data', 'blocked', 'error']);
export const ANALYSIS_VERSIONS = Object.freeze({
  ic: 'factor-ic-2',
  crossSymbol: 'factor-cross-symbol-4',
  correlation: 'factor-correlation-2',
  robustness: 'factor-robustness-2',
});

export const ANALYSIS_DEFINITIONS = Object.freeze({
  pnl: 'closed-trade net realized PnL after entry+exit fees and slippage',
  openPosition: 'marked separately; never counted as a closed trade or bootstrap input',
  avgTrade: 'closed net realized PnL divided by closed trade count (for factor metrics: full processed slice net / trades)',
  costs: 'per-side fee plus slippage points * pointValue; prices rounded to contract tickSize',
  forwardReturn: 'log(close[t+h] / close[t]) using only t+h inside the same visible range',
});

function finite(value, fallback = null) {
  if (value == null || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeSegment(range, maxIndex) {
  if (!range || typeof range !== 'object') return null;
  let start = finite(range.start);
  let end = finite(range.end);
  if (start == null || end == null) return null;
  start = Math.max(0, Math.floor(start));
  end = Math.min(maxIndex, Math.floor(end));
  if (end < start) return null;
  return { start, end, bars: end - start + 1 };
}

/**
 * 根据 analyzeFactor 的切分结果计算分析允许使用的可见范围。
 * 未冻结时 test 始终为 null，并且 visibleEndIndex 被强制夹在验证段结束处，
 * 防止任何分析通过传入更长的 visibleEndIndex 读取测试段。
 */
export function resolveVisibleRange({ splits = null, frozen = false, visibleEndIndex = null, barCount = null } = {}) {
  if (!splits || typeof splits !== 'object') return null;
  const count = finite(barCount);
  const last = count != null
    ? Math.max(0, Math.floor(count) - 1)
    : Math.max(0, Math.floor(finite(splits.endIndex, finite(splits.testEnd, 0))));
  const maxIndex = Math.max(0, last);
  const train = normalizeSegment({ start: splits.trainStart, end: splits.trainEnd }, maxIndex);
  const valid = normalizeSegment({ start: splits.validStart, end: splits.validEnd }, maxIndex);
  const trainEnd = train?.end ?? finite(splits.trainEnd, maxIndex);
  const validEnd = valid?.end ?? finite(splits.validEnd, trainEnd);
  const requestedEnd = finite(visibleEndIndex, maxIndex);
  let cut = frozen ? Math.max(trainEnd, Math.min(maxIndex, requestedEnd)) : Math.min(validEnd, Math.max(trainEnd, requestedEnd));
  if (!frozen) cut = Math.min(validEnd, Math.max(trainEnd, cut));
  const testLevel = frozen
    ? normalizeSegment({ start: splits.testStart, end: Math.min(finite(splits.testEnd, maxIndex), cut) }, maxIndex)
    : null;
  return {
    frozen: !!frozen,
    visibleEndIndex: cut,
    train,
    valid,
    test: testLevel && testLevel.start <= cut ? testLevel : null,
  };
}

/** 基于 analyzeFactor 兼容参数估算切分，用于未运行完整回测的分析入口。 */
export function computeAnalysisSplits({ length, options = {} } = {}) {
  const n = Math.max(0, Math.floor(finite(length, 0)));
  if (n < 2) return null;
  const warmup = Math.max(0, finite(options.warmup, 0));
  const lookback = Math.max(5, finite(options.lookback, 60));
  const start = Math.max(1, warmup + lookback);
  const splitStart = finite(options.splitStartIndex, start);
  const loopStart = Math.max(start, finite(options.loopStart, splitStart));
  const loopEnd = Math.min(n - 1, finite(options.loopEnd, n - 1));
  if (loopEnd <= loopStart) return null;
  const ratio = Math.min(0.9, Math.max(0.35, finite(options.trainRatio, 0.6)));
  let validRatio = finite(options.validRatio, 0.2);
  if (ratio + validRatio > 0.96) validRatio = Math.max(0.02, 0.96 - ratio);
  // 与 analyzeFactor/computeSplits 保持一致：普通路径按 splitStartIndex，显式 segments 按 loopStart。
  const splitBase = options.segments ? loopStart : splitStart;
  const splitUsable = loopEnd - splitBase + 1;
  let splitTrain = Math.max(1, Math.min(splitUsable - 2, Math.floor(splitUsable * ratio)));
  let splitValid = Math.max(1, Math.min(splitUsable - splitTrain - 1, Math.floor(splitUsable * validRatio)));
  if (splitUsable >= 3 && splitTrain + splitValid >= splitUsable) {
    splitValid = Math.max(1, splitUsable - splitTrain - 1);
  }
  return {
    startIndex: splitBase,
    endIndex: loopEnd,
    trainStart: splitBase,
    trainEnd: splitBase + splitTrain - 1,
    validStart: splitBase + splitTrain,
    validEnd: splitBase + splitTrain + splitValid - 1,
    testStart: splitBase + splitTrain + splitValid,
    testEnd: loopEnd,
    usableBars: splitUsable,
    loopStart,
    loopEnd,
  };
}

export function normalizeAnalysisConfig(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  const out = {};
  for (const key of ['symbol', 'periodMin', 'startTs', 'endTs', 'fee', 'slippage', 'capital', 'micro', 'pf',
    'trainRatio', 'validRatio', 'lookback', 'threshold', 'minTrades', 'profileId']) {
    if (config[key] != null && ['string', 'number', 'boolean'].includes(typeof config[key])) out[key] = config[key];
  }
  if (Array.isArray(config.features)) out.features = config.features.filter(item => typeof item === 'string').slice(0, 32);
  if (Array.isArray(config.operators)) out.operators = config.operators.filter(item => typeof item === 'string').slice(0, 32);
  return out;
}

export function normalizeAnalysisParams(params = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const out = {};
  for (const key of ['lookback', 'threshold', 'minTrades']) {
    const number = finite(params[key]);
    if (number != null) out[key] = number;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 创建统一分析结果信封。summary 只应放紧凑摘要与有界曲线，不允许毫秒/百万级原始数组。
 */
export function buildAnalysisEnvelope({
  type,
  version = null,
  config = {},
  seed = null,
  candidate = null,
  tokens = null,
  params = null,
  dataSnapshot = null,
  usedRanges = [],
  summary = null,
  status = 'ok',
  warnings = [],
  createdAt = Date.now(),
  frozen = false,
  extra = {},
} = {}) {
  if (!ANALYSIS_TYPES.includes(type)) throw new Error(tr('factorAnalysis.error.unknownType', { type }));
  const normalizedTokens = (Array.isArray(tokens) ? tokens : (candidate?.tokens || []))
    .map(token => String(token || '').toUpperCase()).filter(Boolean);
  const normalizedParams = normalizeAnalysisParams(params || candidate?.params);
  const ranges = [...new Set((Array.isArray(usedRanges) ? usedRanges : [])
    .filter(item => ['train', 'valid', 'test'].includes(item)))];
  const normalizedStatus = ANALYSIS_STATUSES.includes(status) ? status : 'ok';
  const cleanWarnings = (Array.isArray(warnings) ? warnings : [warnings])
    .filter(item => item != null)
    .map(item => String(item).slice(0, 500))
    .slice(0, 50);
  return {
    type,
    version: version || ANALYSIS_VERSIONS[type],
    config: normalizeAnalysisConfig(config),
    seed: finite(seed),
    candidateId: typeof candidate?.id === 'string' ? candidate.id.slice(0, 128) : null,
    candidateExpr: typeof (candidate?.expr ?? candidate?.expression) === 'string'
      ? String(candidate.expr ?? candidate.expression).slice(0, 512) : null,
    tokens: normalizedTokens,
    params: normalizedParams,
    frozen: !!frozen,
    usedRanges: ranges,
    dataSnapshot: dataSnapshot && typeof dataSnapshot === 'object' ? dataSnapshot : null,
    versions: factorVersions(),
    summary: summary && typeof summary === 'object' ? summary : null,
    status: normalizedStatus,
    warnings: cleanWarnings,
    createdAt: finite(createdAt, Date.now()),
    definitions: ANALYSIS_DEFINITIONS,
    ...extra,
  };
}

function compareTokens(a, b) {
  const left = (Array.isArray(a) ? a : []).map(token => String(token || '').toUpperCase());
  const right = (Array.isArray(b) ? b : []).map(token => String(token || '').toUpperCase());
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

function sameAnalysisConfig(saved, current) {
  if (!saved || !current || typeof saved !== 'object' || typeof current !== 'object') return false;
  const keys = ['profileId', 'symbol', 'periodMin', 'startTs', 'endTs', 'fee', 'slippage', 'capital',
    'trainRatio', 'validRatio', 'lookback', 'threshold', 'minTrades'];
  for (const key of keys) {
    const a = saved[key];
    const b = current[key];
    if (a == null && b == null) continue;
    if (typeof a === 'number' || typeof b === 'number') {
      const na = finite(a);
      const nb = finite(b);
      if (na == null || nb == null || Math.abs(na - nb) > 1e-9) return false;
    } else if (String(a) !== String(b)) return false;
  }
  for (const key of ['micro', 'pf']) {
    if (!!saved[key] !== !!current[key]) return false;
  }
  for (const key of ['features', 'operators']) {
    if (Array.isArray(saved[key]) || Array.isArray(current[key])) {
      const left = Array.isArray(saved[key]) ? saved[key].slice().sort() : [];
      const right = Array.isArray(current[key]) ? current[key].slice().sort() : [];
      if (left.length !== right.length || left.some((item, index) => String(item) !== String(right[index]))) return false;
    }
  }
  return true;
}

function compareParams(a, b) {
  const left = normalizeAnalysisParams(a);
  const right = normalizeAnalysisParams(b);
  if (!left && !right) return true;
  if (!left || !right) return false;
  return ['lookback', 'threshold', 'minTrades'].every(key => {
    if (left[key] == null && right[key] == null) return true;
    return finite(left[key]) != null && finite(right[key]) != null &&
      Math.abs(Number(left[key]) - Number(right[key])) < 1e-9;
  });
}

/**
 * 判断历史分析结果在当前候选/数据/版本下是否可复用。
 * 版本、数据指纹、令牌或冻结参数变化都会标记过期；新冻结候选的未冻结旧分析也会提示过期。
 */
/**
 * 事务内合并单条分析结果：只更新本次分析类型和候选对应条目，
 * 保留其他标签页/其他候选已保存的分析，避免整份 analyses 覆盖。
 */
export function mergeAnalysisEntry(existing, { type, candidateId = null, result } = {}) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const next = { ...base };
  if (type === 'correlation') {
    next.correlation = result;
    return next;
  }
  if (!['ic', 'crossSymbol', 'robustness'].includes(type)) {
    throw new Error(tr('factorAnalysis.error.unknownType', { type }));
  }
  if (typeof candidateId !== 'string' || !candidateId) {
    throw new Error(tr('factorAnalysis.error.missingCandidateId'));
  }
  const current = base[type] && typeof base[type] === 'object' && !Array.isArray(base[type]) && !base[type].type
    ? base[type] : {};
  next[type] = { ...current, [candidateId]: result };
  return next;
}

export function evaluateAnalysisFreshness(analysis, context = {}) {
  if (!analysis || typeof analysis !== 'object') {
    return { fresh: false, stale: true, reasons: ['missing'] };
  }
  const type = analysis.type;
  const reasons = [];
  const expectedVersion = ANALYSIS_VERSIONS[type] || null;
  if (!expectedVersion || analysis.version !== expectedVersion) reasons.push('analysis_version');
  const current = factorVersions();
  const savedVersions = analysis.versions || {};
  for (const key of ['lab', 'engine', 'features', 'vocab']) {
    if (savedVersions[key] && savedVersions[key] !== current[key]) reasons.push(`${key}_version`);
  }
  if (context.tokens && !compareTokens(context.tokens, analysis.tokens)) reasons.push('tokens');
  if (context.params && !compareParams(context.params, analysis.params)) reasons.push('params');
  if (context.config && analysis.config && !sameAnalysisConfig(analysis.config, context.config)) reasons.push('config');
  if (context.dataSnapshot && analysis.dataSnapshot && !sameDataSnapshot(context.dataSnapshot, analysis.dataSnapshot)) {
    reasons.push('data_snapshot');
  }
  if (context.dataSnapshot && !analysis.dataSnapshot) reasons.push('data_snapshot_missing');
  if (context.frozen === true && analysis.frozen !== true) reasons.push('scope_expanded_after_freeze');
  if (context.frozen === false && analysis.frozen === true) reasons.push('scope_contains_test');
  const unique = [...new Set(reasons)];
  return { fresh: unique.length === 0, stale: unique.length > 0, reasons: unique };
}

/** 只返回当前版本/数据/配置下仍有效的相关性冗余映射；旧版或过期结果不得隐藏候选。 */
export function validCorrelationDuplicateMap(analyses, context = {}) {
  const correlation = analyses?.correlation;
  if (!correlation || typeof correlation !== 'object' || correlation.type !== 'correlation') return {};
  const freshness = evaluateAnalysisFreshness(correlation, context);
  if (!freshness.fresh) return {};
  const map = correlation.summary?.duplicateOf;
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

/** 规则化分析过期展示：隐藏内部原因代码，保留可行动中文提示。 */
export function describeAnalysisFreshness(result) {
  if (!result || result.fresh) return '';
  const reasons = result.reasons || [];
  if (reasons.includes('missing')) return tr('factorAnalysis.fresh.missing');
  if (reasons.includes('analysis_version') || reasons.some(item => item.endsWith('_version'))) return tr('factorAnalysis.fresh.version');
  if (reasons.includes('data_snapshot') || reasons.includes('data_snapshot_missing')) return tr('factorAnalysis.fresh.snapshot');
  if (reasons.includes('tokens') || reasons.includes('params') || reasons.includes('config')) return tr('factorAnalysis.fresh.config');
  if (reasons.includes('scope_expanded_after_freeze')) return tr('factorAnalysis.fresh.scopeExpanded');
  if (reasons.includes('scope_contains_test')) return tr('factorAnalysis.fresh.containsTest');
  return tr('factorAnalysis.fresh.stale');
}

/** Benjamini-Hochberg FDR 校正；输入非有限值会被忽略并保持对齐。 */
export function benjaminiHochberg(pValues = [], alpha = 0.05) {
  const list = Array.isArray(pValues) ? pValues : [];
  const indexed = [];
  for (let i = 0; i < list.length; i++) {
    const p = finite(list[i]);
    if (p != null && p >= 0 && p <= 1) indexed.push({ index: i, p });
  }
  indexed.sort((a, b) => a.p - b.p || a.index - b.index);
  const m = indexed.length;
  const out = new Array(list.length).fill(null);
  let running = 1;
  for (let i = m - 1; i >= 0; i--) {
    const item = indexed[i];
    const raw = (item.p * m) / (i + 1);
    running = Math.min(running, raw);
    out[item.index] = {
      p: item.p,
      q: +Math.min(1, Math.max(0, running)).toFixed(6),
      reject: running <= alpha,
    };
  }
  return out;
}

function erfcApprox(x) {
  // Abramowitz & Stegun 7.1.26，足够用于研究提示而非精确统计软件。
  const z = Math.abs(Number(x));
  const t = 1 / (1 + 0.3275911 * z);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return poly * Math.exp(-z * z);
}

/** 双侧正态近似 p 值，用于 IC / 相关性研究提示。 */
export function twoSidedPValue(statistic) {
  const value = finite(statistic);
  if (value == null) return null;
  const p = erfcApprox(Math.abs(value) / Math.SQRT2);
  return Math.max(0, Math.min(1, p));
}
