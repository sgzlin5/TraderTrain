// FL-12 因子相关性分析与有效去重：值/排名/信号/收益代理多维度相关性 + complete-link 聚类。
// 默认只使用训练+验证可见区间，不按测试成绩选候选池；冗余只标记 duplicateOf，不删除原始候选或改分。
import { createBarAccess } from './factorBars.js';
import { buildSignals } from './factorScore.js';
import { computeFeatureMatrix } from './factorFeatures.js';
import { executeTokens } from './factorVm.js';
import { validateTokens } from './factorVocab.js';
import { pearsonCorrelation, spearmanCorrelation, rankValues } from './factorIc.js';
import { buildAnalysisEnvelope, normalizeAnalysisParams } from './factorAnalysis.js';
import { t as tr } from './i18n.js';

const EPS = 1e-12;
export const DEFAULT_CORRELATION_THRESHOLDS = Object.freeze({ factor: 0.9, signal: 0.85, returns: 0.9 });
export const DEFAULT_MAX_CORRELATION_CANDIDATES = 30;
export const DEFAULT_MAX_SAMPLES = 20_000;

function cancelledError() {
  const error = new Error(tr('factorCorrelation.cancelled'));
  error.name = 'Cancelled';
  return error;
}

function throwIfCancelled(isCancelled) {
  if (typeof isCancelled === 'function' && isCancelled()) throw cancelledError();
}

async function cooperativeYield(yieldControl, isCancelled) {
  throwIfCancelled(isCancelled);
  if (typeof yieldControl === 'function') await yieldControl();
  else await Promise.resolve();
  throwIfCancelled(isCancelled);
}

function finite(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round6(value) {
  const n = finite(value);
  return n == null ? null : +n.toFixed(6);
}

function buildSampleIndices(visibleEndIndex, maxSamples) {
  const end = Math.max(0, Math.floor(Number(visibleEndIndex)));
  const limit = Math.max(100, Math.floor(Number(maxSamples) || DEFAULT_MAX_SAMPLES));
  const total = end + 1;
  if (total <= limit) {
    return { indices: Array.from({ length: total }, (_, i) => i), step: 1, sampled: false };
  }
  const step = Math.ceil(total / limit);
  const indices = [];
  for (let i = 0; i <= end; i += step) indices.push(i);
  return { indices, step, sampled: true };
}

export function factorValueCorrelation(a, b, options = {}) {
  const indices = Array.isArray(options.indices) ? options.indices : null;
  if (indices) {
    const xs = [];
    const ys = [];
    for (const index of indices) {
      const x = Number(a?.[index]);
      const y = Number(b?.[index]);
      if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); }
    }
    const pearson = pearsonCorrelation(xs, ys);
    const spearman = spearmanCorrelation(xs, ys);
    return {
      pearson: pearson.value == null ? null : round6(pearson.value),
      spearman: spearman.value == null ? null : round6(spearman.value),
      samples: Math.min(pearson.samples, spearman.samples),
      reason: pearson.reason || spearman.reason || null,
    };
  }
  const pearson = pearsonCorrelation(a, b, options);
  const spearman = spearmanCorrelation(a, b, options);
  return {
    pearson: pearson.value == null ? null : round6(pearson.value),
    spearman: spearman.value == null ? null : round6(spearman.value),
    samples: Math.min(pearson.samples, spearman.samples),
    reason: pearson.reason || spearman.reason || null,
  };
}

function agreementFromSeries(sa, sb, indices = null) {
  const n = Math.min(sa?.length || 0, sb?.length || 0);
  const idx = Array.isArray(indices) ? indices : null;
  let compared = 0;
  let same = 0;
  let bothNonzero = 0;
  let bothSame = 0;
  let opposite = 0;
  const limit = idx ? idx.length : n;
  for (let k = 0; k < limit; k++) {
    const i = idx ? idx[k] : k;
    if (i < 0 || i >= n) continue;
    const x = sa[i] || 0;
    const y = sb[i] || 0;
    compared++;
    if ((x > 0 && y > 0) || (x < 0 && y < 0) || (x === 0 && y === 0)) same++;
    if (x !== 0 && y !== 0) {
      bothNonzero++;
      if ((x > 0 && y > 0) || (x < 0 && y < 0)) bothSame++;
      else opposite++;
    }
  }
  return {
    sameDirectionRatio: compared ? +(same / compared).toFixed(6) : null,
    nonzeroAgreement: bothNonzero ? +(bothSame / bothNonzero).toFixed(6) : null,
    oppositeRatio: bothNonzero ? +(opposite / bothNonzero).toFixed(6) : null,
    bothNonzero,
    samples: compared,
  };
}

/** 同方向比例与非零信号一致率；每个候选必须使用自己的参数生成信号。 */
export function signalAgreement(a, b, {
  visibleEndIndex = null, lookback = 60, threshold = 0.5, indices = null,
  lookbackA = null, thresholdA = null, lookbackB = null, thresholdB = null,
  signalsA = null, signalsB = null,
} = {}) {
  const aList = a || [];
  const bList = b || [];
  const n = Math.min(aList.length, bList.length);
  const end = Math.min(n - 1, visibleEndIndex != null && Number.isFinite(Number(visibleEndIndex))
    ? Math.floor(Number(visibleEndIndex)) : n - 1);
  if (end < 0) return { sameDirectionRatio: null, nonzeroAgreement: null, samples: 0, bothNonzero: 0 };
  const sa = signalsA || buildSignals(aList, {
    lookback: lookbackA ?? lookback, threshold: thresholdA ?? threshold, length: end + 1,
  });
  const sb = signalsB || buildSignals(bList, {
    lookback: lookbackB ?? lookback, threshold: thresholdB ?? threshold, length: end + 1,
  });
  return agreementFromSeries(sa, sb, indices);
}

/** 由信号加权 close-to-close 收益作为横截面无关的逐 bar 收益代理，记录方法供审计。 */
export function strategySignalReturns(bars, values, {
  visibleEndIndex = null, lookback = 60, threshold = 0.5, signals = null,
} = {}) {
  const access = createBarAccess(bars);
  const n = access.length;
  if (!values || values.length !== n) return new Float64Array(0);
  const end = Math.min(n - 1, visibleEndIndex != null && Number.isFinite(Number(visibleEndIndex))
    ? Math.floor(Number(visibleEndIndex)) : n - 1);
  const sig = signals || buildSignals(values, { lookback, threshold, length: end + 1 });
  const out = new Float64Array(end + 1);
  out.fill(NaN);
  for (let i = 1; i <= end; i++) {
    const prev = access.close(i - 1);
    const cur = access.close(i);
    if (Number.isFinite(prev) && Number.isFinite(cur) && prev > 0) {
      out[i] = (sig[i - 1] || 0) * ((cur - prev) / prev);
    }
  }
  return out;
}

export function equityReturnCorrelation(a, b, {
  returns = false, visibleEndIndex = null, indices = null,
} = {}) {
  const len = Math.min(a?.length || 0, b?.length || 0);
  const end = Math.min(len - 1, visibleEndIndex != null && Number.isFinite(Number(visibleEndIndex))
    ? Math.floor(Number(visibleEndIndex)) : len - 1);
  if (end < 0) return { pearson: null, spearman: null, samples: 0, method: returns ? 'returns' : 'equity_returns' };
  const ra = new Float64Array(end + 1);
  const rb = new Float64Array(end + 1);
  ra.fill(NaN); rb.fill(NaN);
  if (returns) {
    for (let i = 0; i <= end; i++) {
      const x = Number(a[i]);
      const y = Number(b[i]);
      if (Number.isFinite(x) && Number.isFinite(y)) { ra[i] = x; rb[i] = y; }
    }
  } else {
    for (let i = 1; i <= end; i++) {
      const pa = Number(a[i - 1]);
      const pb = Number(b[i - 1]);
      const ca = Number(a[i]);
      const cb = Number(b[i]);
      if (Number.isFinite(pa) && Number.isFinite(pb) && Number.isFinite(ca) && Number.isFinite(cb) && Math.abs(pa) > EPS && Math.abs(pb) > EPS) {
        ra[i] = (ca - pa) / Math.abs(pa);
        rb[i] = (cb - pb) / Math.abs(pb);
      }
    }
  }
  const useIndices = Array.isArray(indices) ? indices : Array.from({ length: end + 1 }, (_, i) => i);
  const p = pearsonCorrelation(ra, rb, { indices: useIndices });
  const s = spearmanCorrelation(ra, rb, { indices: useIndices });
  return {
    pearson: p.value == null ? null : round6(p.value),
    spearman: s.value == null ? null : round6(s.value),
    samples: p.samples,
    method: returns ? 'returns' : (a === b ? 'same_series' : 'equity_returns'),
  };
}

function fastPearson(a, b) {
  const n = Math.min(a?.length || 0, b?.length || 0);
  let count = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    count++;
    sx += x;
    sy += y;
  }
  if (count < 2) return { value: null, samples: count, reason: 'too_few_samples' };
  const mx = sx / count;
  const my = sy / count;
  let vx = 0;
  let vy = 0;
  let cov = 0;
  for (let i = 0; i < n; i++) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const dx = x - mx;
    const dy = y - my;
    vx += dx * dx;
    vy += dy * dy;
    cov += dx * dy;
  }
  if (!(vx > EPS) || !(vy > EPS)) return { value: null, samples: count, reason: 'zero_variance' };
  const r = cov / Math.sqrt(vx * vy);
  return { value: Math.max(-1, Math.min(1, r)), samples: count, reason: null };
}

function pairKey(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function isDuplicatePair(pair, threshold) {
  if (!pair) return false;
  const factor = finite(pair.valueCorrelation);
  const signal = finite(pair.nonzeroAgreement);
  const returns = finite(pair.returnCorrelation);
  return (factor != null && factor >= threshold.factor) ||
    (signal != null && signal >= threshold.signal) ||
    (returns != null && returns >= threshold.returns);
}

/** 计算前端候选池的多维相关性矩阵。visibleEndIndex 为必填因果边界。 */
export function correlationMatrix(candidates = [], valuesById = {}, options = {}) {
  const visibleEndIndex = finite(options.visibleEndIndex);
  if (visibleEndIndex == null) throw new Error(tr('factorCorrelation.err.missingVisibleEnd'));
  const threshold = {
    factor: finite(options.thresholds?.factor) ?? DEFAULT_CORRELATION_THRESHOLDS.factor,
    signal: finite(options.thresholds?.signal) ?? DEFAULT_CORRELATION_THRESHOLDS.signal,
    returns: finite(options.thresholds?.returns) ?? DEFAULT_CORRELATION_THRESHOLDS.returns,
  };
  const maxSamples = Math.max(100, Math.floor(finite(options.maxSamples) ?? DEFAULT_MAX_SAMPLES));
  const { indices, step, sampled } = buildSampleIndices(visibleEndIndex, maxSamples);
  const rows = Array.isArray(candidates) ? candidates : [];
  const ids = [];
  const seen = new Set();
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row?.id;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    const valueKey = valuesById instanceof Map ? id : null;
    const values = valueKey ? valuesById.get(id) : valuesById?.[id];
    if (!values || !(values.length > visibleEndIndex)) continue;
    seen.add(id);
    ids.push({ id, row, values });
  }
  const warnings = [];
  if (sampled) warnings.push(tr('factorCorrelation.warn.sampled', { step, samples: indices.length, max: maxSamples }));
  const visibleLength = Math.floor(visibleEndIndex) + 1;
  const sampleCount = indices.length;
  const prepared = ids.map(item => {
    const params = normalizeAnalysisParams(item.row?.params) || {};
    const lookback = Math.max(5, finite(params.lookback) ?? finite(options.lookback) ?? 60);
    const thresholdValue = finite(params.threshold) ?? finite(options.threshold) ?? 0.5;
    // 每个候选只按自己的冻结参数生成一次信号，后续两两比较直接复用，避免重复计算和参数串用。
    const signals = buildSignals(item.values, { lookback, threshold: thresholdValue, length: visibleLength });
    const returns = strategySignalReturns(options.bars || [], item.values, {
      visibleEndIndex, lookback, threshold: thresholdValue, signals,
    });
    const valueSample = new Float64Array(sampleCount);
    const signalSample = new Int8Array(sampleCount);
    const returnSample = new Float64Array(sampleCount);
    for (let k = 0; k < sampleCount; k++) {
      const index = indices[k];
      valueSample[k] = Number(item.values[index]);
      signalSample[k] = signals[index] || 0;
      returnSample[k] = returns.length > index ? Number(returns[index]) : NaN;
    }
    const rankSample = rankValues(valueSample);
    const returnRankSample = rankValues(returnSample);
    return { id: item.id, row: item.row, valueSample, rankSample, signalSample, returnSample, returnRankSample };
  });
  ids.length = 0;
  const pairs = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const a = prepared[i];
      const b = prepared[j];
      const value = fastPearson(a.valueSample, b.valueSample);
      const rank = fastPearson(a.rankSample, b.rankSample);
      const signal = agreementFromSeries(a.signalSample, b.signalSample);
      const returns = fastPearson(a.returnSample, b.returnSample);
      const returnRank = fastPearson(a.returnRankSample, b.returnRankSample);
      const pair = {
        a: a.id,
        b: b.id,
        valueCorrelation: value.value == null ? null : round6(value.value),
        rankCorrelation: rank.value == null ? null : round6(rank.value),
        sameDirectionRatio: signal.sameDirectionRatio,
        nonzeroAgreement: signal.nonzeroAgreement,
        returnCorrelation: returns.value == null ? null : round6(returns.value),
        returnRankCorrelation: returnRank.value == null ? null : round6(returnRank.value),
        returnMethod: 'signal-weighted close-to-close returns proxy',
        samples: Math.min(value.samples, signal.samples || value.samples),
        returnSamples: returns.samples,
        duplicate: false,
      };
      pair.duplicate = isDuplicatePair(pair, threshold);
      pairs.push(pair);
    }
  }
  return {
    candidateIds: prepared.map(item => item.id),
    pairs,
    samples: indices.length,
    sampled,
    sampleStep: step,
    visibleEndIndex: Math.floor(visibleEndIndex),
    thresholds: threshold,
    method: {
      factor: 'pearson + spearman(rank)',
      signal: 'rolling z-score threshold signals',
      returns: 'signal-weighted close-to-close returns proxy',
    },
    warnings,
  };
}

/** 可协作取消的异步相关性矩阵：按候选准备与成对比较分块让出事件循环，结果与同步版本一致。 */
export async function correlationMatrixAsync(candidates = [], valuesById = {}, options = {}, hooks = {}) {
  const { isCancelled = null, yieldControl = null, onProgress = null } = hooks;
  await cooperativeYield(yieldControl, isCancelled);
  const visibleEndIndex = finite(options.visibleEndIndex);
  if (visibleEndIndex == null) throw new Error(tr('factorCorrelation.err.missingVisibleEnd'));
  const threshold = {
    factor: finite(options.thresholds?.factor) ?? DEFAULT_CORRELATION_THRESHOLDS.factor,
    signal: finite(options.thresholds?.signal) ?? DEFAULT_CORRELATION_THRESHOLDS.signal,
    returns: finite(options.thresholds?.returns) ?? DEFAULT_CORRELATION_THRESHOLDS.returns,
  };
  const maxSamples = Math.max(100, Math.floor(finite(options.maxSamples) ?? DEFAULT_MAX_SAMPLES));
  const { indices, step, sampled } = buildSampleIndices(visibleEndIndex, maxSamples);
  const rows = Array.isArray(candidates) ? candidates : [];
  const ids = [];
  const seen = new Set();
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row?.id;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    const valueKey = valuesById instanceof Map ? id : null;
    const values = valueKey ? valuesById.get(id) : valuesById?.[id];
    if (!values || !(values.length > visibleEndIndex)) continue;
    seen.add(id);
    ids.push({ id, row, values });
  }
  const warnings = [];
  if (sampled) warnings.push(tr('factorCorrelation.warn.sampled', { step, samples: indices.length, max: maxSamples }));
  const visibleLength = Math.floor(visibleEndIndex) + 1;
  const sampleCount = indices.length;
  const prepared = [];
  for (let index = 0; index < ids.length; index++) {
    await cooperativeYield(yieldControl, isCancelled);
    try { onProgress?.({ phase: 'correlation-prepare', current: index + 1, total: ids.length }); } catch {}
    const item = ids[index];
    const params = normalizeAnalysisParams(item.row?.params) || {};
    const lookback = Math.max(5, finite(params.lookback) ?? finite(options.lookback) ?? 60);
    const thresholdValue = finite(params.threshold) ?? finite(options.threshold) ?? 0.5;
    // 每个候选只按自己的冻结参数生成一次信号，后续两两比较直接复用，避免重复计算和参数串用。
    const signals = buildSignals(item.values, { lookback, threshold: thresholdValue, length: visibleLength });
    const returns = strategySignalReturns(options.bars || [], item.values, {
      visibleEndIndex, lookback, threshold: thresholdValue, signals,
    });
    const valueSample = new Float64Array(sampleCount);
    const signalSample = new Int8Array(sampleCount);
    const returnSample = new Float64Array(sampleCount);
    for (let k = 0; k < sampleCount; k++) {
      const sampleIndex = indices[k];
      valueSample[k] = Number(item.values[sampleIndex]);
      signalSample[k] = signals[sampleIndex] || 0;
      returnSample[k] = returns.length > sampleIndex ? Number(returns[sampleIndex]) : NaN;
    }
    const rankSample = rankValues(valueSample);
    const returnRankSample = rankValues(returnSample);
    prepared.push({ id: item.id, row: item.row, valueSample, rankSample, signalSample, returnSample, returnRankSample });
  }
  ids.length = 0;
  const pairs = [];
  const totalPairs = (prepared.length * (prepared.length - 1)) / 2;
  let donePairs = 0;
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      if ((donePairs & 7) === 0) await cooperativeYield(yieldControl, isCancelled);
      try { onProgress?.({ phase: 'correlation-pairs', current: donePairs + 1, total: totalPairs }); } catch {}
      const a = prepared[i];
      const b = prepared[j];
      const value = fastPearson(a.valueSample, b.valueSample);
      const rank = fastPearson(a.rankSample, b.rankSample);
      const signal = agreementFromSeries(a.signalSample, b.signalSample);
      const returns = fastPearson(a.returnSample, b.returnSample);
      const returnRank = fastPearson(a.returnRankSample, b.returnRankSample);
      const pair = {
        a: a.id,
        b: b.id,
        valueCorrelation: value.value == null ? null : round6(value.value),
        rankCorrelation: rank.value == null ? null : round6(rank.value),
        sameDirectionRatio: signal.sameDirectionRatio,
        nonzeroAgreement: signal.nonzeroAgreement,
        returnCorrelation: returns.value == null ? null : round6(returns.value),
        returnRankCorrelation: returnRank.value == null ? null : round6(returnRank.value),
        returnMethod: 'signal-weighted close-to-close returns proxy',
        samples: Math.min(value.samples, signal.samples || value.samples),
        returnSamples: returns.samples,
        duplicate: false,
      };
      pair.duplicate = isDuplicatePair(pair, threshold);
      pairs.push(pair);
      donePairs++;
    }
  }
  await cooperativeYield(yieldControl, isCancelled);
  return {
    candidateIds: prepared.map(item => item.id),
    pairs,
    samples: indices.length,
    sampled,
    sampleStep: step,
    visibleEndIndex: Math.floor(visibleEndIndex),
    thresholds: threshold,
    method: {
      factor: 'pearson + spearman(rank)',
      signal: 'rolling z-score threshold signals',
      returns: 'signal-weighted close-to-close returns proxy',
    },
    warnings,
  };
}

function rowFromMap(rowsById, id) {
  if (!rowsById) return null;
  if (rowsById instanceof Map) return rowsById.get(id) || null;
  return rowsById[id] || null;
}

function candidateRankScore(row) {
  if (!row) return -Infinity;
  const passed = row.passed === true ? 1 : 0;
  const validPassed = row.validPassed !== false ? 1 : 0;
  const screen = finite(row.screenScore) ?? finite(row.score) ?? 0;
  const valid = row.metrics?.valid || {};
  const train = row.metrics?.train || {};
  const dd = finite(valid.maxDDPct) ?? 1;
  const exprLength = String(row.expr ?? row.expression ?? '').length;
  const validNet = finite(valid.netPct) ?? 0;
  const trades = finite(train.trades) ?? 0;
  return (passed + validPassed) * 1_000_000 + screen * 100 + validNet - dd * 1000 -
    exprLength * 0.01 + Math.min(trades, 1000) * 0.0001;
}

/** 代表候选只看训练/验证可解释指标，绝不使用测试段成绩。 */
export function pickRepresentative(ids, rowsById = {}) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
  if (!list.length) return null;
  const score = id => candidateRankScore(rowFromMap(rowsById, id));
  return list.slice().sort((a, b) => score(b) - score(a) || String(a).localeCompare(String(b)))[0];
}

/**
 * complete-link 阈值聚类：候选只有在与组内所有成员都直接重复时才并入，
 * 避免 A-B、B-C 高相关但 A-C 低相关导致链式整组误合并。
 */
export function groupRedundantCandidates(rows = [], correlationOrThreshold = {}, maybeThreshold = null) {
  let correlation = null;
  let threshold = { ...DEFAULT_CORRELATION_THRESHOLDS };
  if (correlationOrThreshold && Array.isArray(correlationOrThreshold.pairs)) {
    correlation = correlationOrThreshold;
    threshold = { ...threshold, ...(maybeThreshold || correlation.thresholds || {}) };
  } else {
    threshold = { ...threshold, ...(correlationOrThreshold || {}) };
    if (maybeThreshold && Array.isArray(maybeThreshold.pairs)) correlation = maybeThreshold;
  }
  const rowList = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row.id === 'string');
  const rowsById = {};
  for (const row of rowList) rowsById[row.id] = row;
  const pairMap = new Map();
  for (const pair of correlation?.pairs || []) {
    if (!pair || !pair.a || !pair.b) continue;
    const normalized = { ...pair, duplicate: isDuplicatePair(pair, threshold) };
    pairMap.set(pairKey(pair.a, pair.b), normalized);
  }
  const linked = (a, b) => {
    const pair = pairMap.get(pairKey(a, b));
    return !!pair && pair.duplicate;
  };
  const similarity = (a, b) => {
    const pair = pairMap.get(pairKey(a, b));
    if (!pair) return -1;
    return Math.max(
      finite(pair.valueCorrelation) ?? -1,
      finite(pair.nonzeroAgreement) ?? -1,
      finite(pair.returnCorrelation) ?? -1,
    );
  };
  // 代表候选优先排序，使聚类与输出顺序确定且不依赖测试段。
  const ordered = rowList.slice().sort((a, b) =>
    candidateRankScore(b) - candidateRankScore(a) || String(a.id).localeCompare(String(b.id)));
  const groups = [];
  for (const row of ordered) {
    let bestGroup = null;
    let bestSimilarity = -Infinity;
    for (const group of groups) {
      if (!group.members.every(member => linked(row.id, member))) continue;
      const avg = group.members.reduce((sum, member) => sum + similarity(row.id, member), 0) / group.members.length;
      if (avg > bestSimilarity || (avg === bestSimilarity && group.id < bestGroup?.id)) {
        bestSimilarity = avg;
        bestGroup = group;
      }
    }
    if (bestGroup) bestGroup.members.push(row.id);
    else groups.push({ id: `group-${groups.length + 1}`, members: [row.id] });
  }
  const groupsOut = groups.map(group => {
    const representativeId = pickRepresentative(group.members, rowsById);
    return {
      id: group.id,
      representativeId,
      members: group.members.slice(),
      size: group.members.length,
    };
  });
  const duplicateOf = {};
  const redundancyGroup = {};
  for (const group of groupsOut) {
    for (const member of group.members) {
      redundancyGroup[member] = group.id;
      if (member !== group.representativeId) duplicateOf[member] = group.representativeId;
    }
  }
  const representatives = groupsOut.map(group => group.representativeId);
  return {
    algorithm: 'complete-link-threshold',
    thresholds: threshold,
    groups: groupsOut,
    duplicateOf,
    redundancyGroup,
    representatives,
    totalCandidates: rowList.length,
    uniqueCandidates: representatives.length,
    redundantCandidates: Object.keys(duplicateOf).length,
  };
}

/**
 * Worker/UI 共用相关性分析入口：计算候选值后跑多维矩阵与聚类，返回统一分析信封。
 * 默认只分析训练/验证可见段（usedRanges 默认 train+valid），不读取测试段。
 */
export function runCorrelationAnalysis({
  candidates = [],
  bars = null,
  featureMatrix = null,
  config = {},
  visibleEndIndex = null,
  options = {},
} = {}) {
  const end = finite(visibleEndIndex);
  if (end == null) {
    return buildAnalysisEnvelope({
      type: 'correlation', config, status: 'error',
      warnings: [tr('factorCorrelation.err.missingVisibleEnd')],
      summary: groupRedundantCandidates([], {}, DEFAULT_CORRELATION_THRESHOLDS),
    });
  }
  const maxCandidates = Math.max(2, Math.min(50, Math.floor(finite(options.maxCandidates) ?? DEFAULT_MAX_CORRELATION_CANDIDATES)));
  const rows = Array.isArray(candidates) ? candidates.filter(row => row && row.id && Array.isArray(row.tokens)) : [];
  if (!rows.length) {
    return buildAnalysisEnvelope({
      type: 'correlation', config, status: 'insufficient_data', frozen: false,
      usedRanges: options.usedRanges || ['train', 'valid'], dataSnapshot: options.dataSnapshot || null,
      warnings: [tr('factorCorrelation.warn.emptyPool')],
      summary: { ...groupRedundantCandidates([], {}, options.thresholds), candidateIds: [] },
    });
  }
  const ordered = rows.slice().sort((a, b) => {
    const bothA = (a.passed === true && a.validPassed !== false) ? 1 : 0;
    const bothB = (b.passed === true && b.validPassed !== false) ? 1 : 0;
    if (bothA !== bothB) return bothB - bothA;
    const sa = Number(a.screenScore ?? a.score) || 0;
    const sb = Number(b.screenScore ?? b.score) || 0;
    if (sb !== sa) return sb - sa;
    return String(a.id).localeCompare(String(b.id));
  });
  const pool = ordered.slice(0, maxCandidates);
  let matrix = featureMatrix;
  let warnings = [];
  if (!matrix) {
    try {
      matrix = computeFeatureMatrix(bars, config.features?.length ? config.features : undefined);
    } catch (error) {
      return buildAnalysisEnvelope({
        type: 'correlation', config, frozen: false,
        usedRanges: options.usedRanges || ['train', 'valid'], dataSnapshot: options.dataSnapshot || null,
        status: 'error', warnings: [tr('factorCorrelation.warn.matrixFailed', { error: String(error?.message || error).slice(0, 300) })],
      });
    }
  }
  const valuesById = {};
  const validRows = [];
  for (const candidate of pool) {
    try {
      const check = validateTokens(candidate.tokens, { features: matrix.names, maxLen: config.maxLen });
      if (!check.ok) continue;
      const values = executeTokens(check.tokens, matrix.series, matrix.length);
      if (!values || values.length <= end) continue;
      valuesById[candidate.id] = values;
      validRows.push(candidate);
    } catch {
      // 单个候选计算失败不阻塞整个候选池相关性分析。
    }
  }
  if (validRows.length < 2) {
    return buildAnalysisEnvelope({
      type: 'correlation', config, frozen: false,
      usedRanges: options.usedRanges || ['train', 'valid'], dataSnapshot: options.dataSnapshot || null,
      status: 'insufficient_data', warnings: [tr('factorCorrelation.warn.tooFewCandidates')],
      summary: { candidates: validRows.map(row => row.id), pairs: [], groups: [] },
    });
  }
  const correlation = correlationMatrix(validRows, valuesById, {
    visibleEndIndex: end,
    thresholds: options.thresholds,
    maxSamples: options.maxSamples,
    bars,
    lookback: options.lookback,
    threshold: options.threshold,
  });
  const grouping = groupRedundantCandidates(validRows, correlation, options.thresholds);
  warnings = [...correlation.warnings];
  if (rows.length > maxCandidates) warnings.push(tr('factorCorrelation.warn.poolLimited', { max: maxCandidates, total: rows.length }));
  if (validRows.length < pool.length) warnings.push(tr('factorCorrelation.warn.unusedCandidates', { n: pool.length - validRows.length }));
  const summary = {
    ...grouping,
    candidateIds: correlation.candidateIds,
    candidates: validRows.map(row => ({ id: row.id, expr: row.expr || row.expression || '', tokens: row.tokens, params: row.params || null })),
    pairs: correlation.pairs.map(pair => ({
      a: pair.a, b: pair.b,
      valueCorrelation: pair.valueCorrelation,
      rankCorrelation: pair.rankCorrelation,
      sameDirectionRatio: pair.sameDirectionRatio,
      nonzeroAgreement: pair.nonzeroAgreement,
      returnCorrelation: pair.returnCorrelation,
      samples: pair.samples,
      duplicate: pair.duplicate,
    })),
    samples: correlation.samples,
    sampled: correlation.sampled,
    sampleStep: correlation.sampleStep,
    visibleEndIndex: correlation.visibleEndIndex,
    method: correlation.method,
    candidatePoolLimit: maxCandidates,
    candidatePoolRequested: rows.length,
    testNotUsedForPool: true,
  };
  const status = validRows.length >= 2 ? 'ok' : 'insufficient_data';
  return buildAnalysisEnvelope({
    type: 'correlation',
    config,
    frozen: options.frozen === true,
    usedRanges: options.usedRanges || ['train', 'valid'],
    dataSnapshot: options.dataSnapshot || null,
    status,
    warnings,
    summary,
  });
}

/** 可协作取消的异步相关性入口：按候选计算与成对比较让出事件循环，结果与同步版本一致。 */
export async function runCorrelationAnalysisAsync({
  candidates = [],
  bars = null,
  featureMatrix = null,
  config = {},
  visibleEndIndex = null,
  options = {},
} = {}, hooks = {}) {
  const { isCancelled = null, yieldControl = null, onProgress = null } = hooks;
  await cooperativeYield(yieldControl, isCancelled);
  const end = finite(visibleEndIndex);
  if (end == null) {
    return buildAnalysisEnvelope({
      type: 'correlation', config, status: 'error',
      warnings: [tr('factorCorrelation.err.missingVisibleEnd')],
      summary: groupRedundantCandidates([], {}, DEFAULT_CORRELATION_THRESHOLDS),
    });
  }
  const maxCandidates = Math.max(2, Math.min(50, Math.floor(finite(options.maxCandidates) ?? DEFAULT_MAX_CORRELATION_CANDIDATES)));
  const rows = Array.isArray(candidates) ? candidates.filter(row => row && row.id && Array.isArray(row.tokens)) : [];
  if (!rows.length) {
    return buildAnalysisEnvelope({
      type: 'correlation', config, status: 'insufficient_data', frozen: false,
      usedRanges: options.usedRanges || ['train', 'valid'], dataSnapshot: options.dataSnapshot || null,
      warnings: [tr('factorCorrelation.warn.emptyPool')],
      summary: { ...groupRedundantCandidates([], {}, options.thresholds), candidateIds: [] },
    });
  }
  const ordered = rows.slice().sort((a, b) => {
    const bothA = (a.passed === true && a.validPassed !== false) ? 1 : 0;
    const bothB = (b.passed === true && b.validPassed !== false) ? 1 : 0;
    if (bothA !== bothB) return bothB - bothA;
    const sa = Number(a.screenScore ?? a.score) || 0;
    const sb = Number(b.screenScore ?? b.score) || 0;
    if (sb !== sa) return sb - sa;
    return String(a.id).localeCompare(String(b.id));
  });
  const pool = ordered.slice(0, maxCandidates);
  let matrix = featureMatrix;
  let warnings = [];
  if (!matrix) {
    try {
      matrix = computeFeatureMatrix(bars, config.features?.length ? config.features : undefined);
    } catch (error) {
      return buildAnalysisEnvelope({
        type: 'correlation', config, frozen: false,
        usedRanges: options.usedRanges || ['train', 'valid'], dataSnapshot: options.dataSnapshot || null,
        status: 'error', warnings: [tr('factorCorrelation.warn.matrixFailed', { error: String(error?.message || error).slice(0, 300) })],
      });
    }
  }
  const valuesById = {};
  const validRows = [];
  for (let index = 0; index < pool.length; index++) {
    await cooperativeYield(yieldControl, isCancelled);
    try { onProgress?.({ phase: 'correlation-values', current: index + 1, total: pool.length }); } catch {}
    const candidate = pool[index];
    try {
      const check = validateTokens(candidate.tokens, { features: matrix.names, maxLen: config.maxLen });
      if (!check.ok) continue;
      const values = executeTokens(check.tokens, matrix.series, matrix.length);
      if (!values || values.length <= end) continue;
      valuesById[candidate.id] = values;
      validRows.push(candidate);
    } catch {
      // 单个候选计算失败不阻塞整个候选池相关性分析。
    }
  }
  if (validRows.length < 2) {
    return buildAnalysisEnvelope({
      type: 'correlation', config, frozen: false,
      usedRanges: options.usedRanges || ['train', 'valid'], dataSnapshot: options.dataSnapshot || null,
      status: 'insufficient_data', warnings: [tr('factorCorrelation.warn.tooFewCandidates')],
      summary: { candidates: validRows.map(row => row.id), pairs: [], groups: [] },
    });
  }
  const correlation = await correlationMatrixAsync(validRows, valuesById, {
    visibleEndIndex: end,
    thresholds: options.thresholds,
    maxSamples: options.maxSamples,
    bars,
    lookback: options.lookback,
    threshold: options.threshold,
  }, { isCancelled, yieldControl, onProgress });
  await cooperativeYield(yieldControl, isCancelled);
  const grouping = groupRedundantCandidates(validRows, correlation, options.thresholds);
  warnings = [...correlation.warnings];
  if (rows.length > maxCandidates) warnings.push(tr('factorCorrelation.warn.poolLimited', { max: maxCandidates, total: rows.length }));
  if (validRows.length < pool.length) warnings.push(tr('factorCorrelation.warn.unusedCandidates', { n: pool.length - validRows.length }));
  const summary = {
    ...grouping,
    candidateIds: correlation.candidateIds,
    candidates: validRows.map(row => ({ id: row.id, expr: row.expr || row.expression || '', tokens: row.tokens, params: row.params || null })),
    pairs: correlation.pairs.map(pair => ({
      a: pair.a, b: pair.b,
      valueCorrelation: pair.valueCorrelation,
      rankCorrelation: pair.rankCorrelation,
      sameDirectionRatio: pair.sameDirectionRatio,
      nonzeroAgreement: pair.nonzeroAgreement,
      returnCorrelation: pair.returnCorrelation,
      samples: pair.samples,
      duplicate: pair.duplicate,
    })),
    samples: correlation.samples,
    sampled: correlation.sampled,
    sampleStep: correlation.sampleStep,
    visibleEndIndex: correlation.visibleEndIndex,
    method: correlation.method,
    candidatePoolLimit: maxCandidates,
    candidatePoolRequested: rows.length,
    testNotUsedForPool: true,
  };
  const status = validRows.length >= 2 ? 'ok' : 'insufficient_data';
  return buildAnalysisEnvelope({
    type: 'correlation',
    config,
    frozen: options.frozen === true,
    usedRanges: options.usedRanges || ['train', 'valid'],
    dataSnapshot: options.dataSnapshot || null,
    status,
    warnings,
    summary,
  });
}
