// FL-13 IC / Rank IC：单品种时间序列上的因子预测相关性统计。
// 严格按区间切断未来收益：任一区间只使用 t+h 仍落在该区间（且不超过可见边界）的样本。
import { createBarAccess } from './factorBars.js';
import { t as tr } from './i18n.js';
import { computeSplits } from './factorScore.js';
import {
  computeAnalysisSplits, resolveVisibleRange, benjaminiHochberg, twoSidedPValue,
} from './factorAnalysis.js';

const EPS = 1e-12;
const DEFAULT_HORIZONS = [1, 3, 5, 10, 20];

function cancelledError() {
  const error = new Error(tr('factorIc.cancelled'));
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

function normalizeHorizons(horizons) {
  const source = Array.isArray(horizons) && horizons.length ? horizons : DEFAULT_HORIZONS;
  const out = [];
  for (const raw of source) {
    const h = Math.floor(Number(raw));
    if (Number.isFinite(h) && h >= 1 && h <= 10_000 && !out.includes(h)) out.push(h);
  }
  return out.length ? out : DEFAULT_HORIZONS.slice();
}

/**
 * 前向对数收益：close[t+h] / close[t]。默认截断到 visibleEndIndex，不读取边界之后的数据。
 * 返回与 K 线等长的 Float64Array，不可用位置为 NaN。
 */
export function forwardReturns(bars, horizon, { visibleEndIndex = null, startIndex = 0 } = {}) {
  const access = createBarAccess(bars);
  const n = access.length;
  const h = Math.floor(Number(horizon));
  const out = new Float64Array(n);
  out.fill(NaN);
  if (!(h >= 1) || n <= h) return out;
  const end = Math.min(n - 1, visibleEndIndex != null && Number.isFinite(Number(visibleEndIndex))
    ? Math.floor(Number(visibleEndIndex)) : n - 1);
  const start = Math.max(0, Math.floor(Number(startIndex) || 0));
  for (let t = start; t + h <= end; t++) {
    const a = access.close(t);
    const b = access.close(t + h);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) out[t] = Math.log(b / a);
  }
  return out;
}

function collectPairs(x, y, indices = null) {
  const n = Math.min(x?.length || 0, y?.length || 0);
  const xs = [];
  const ys = [];
  const source = Array.isArray(indices) ? indices : null;
  const limit = source ? source.length : n;
  for (let k = 0; k < limit; k++) {
    const i = source ? source[k] : k;
    if (!(i >= 0 && i < n)) continue;
    const a = Number(x[i]);
    const b = Number(y[i]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      xs.push(a);
      ys.push(b);
    }
  }
  return { xs, ys };
}

function pearsonFromPairs(xs, ys) {
  const n = xs.length;
  if (n < 2) return { value: null, samples: n, reason: 'too_few_samples' };
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (!(sxx > EPS) || !(syy > EPS)) {
    return { value: null, samples: n, reason: 'zero_variance' };
  }
  const r = sxy / Math.sqrt(sxx * syy);
  return { value: Math.max(-1, Math.min(1, r)), samples: n, reason: null };
}

export function pearsonCorrelation(x, y, options = {}) {
  const { xs, ys } = collectPairs(x, y, options.indices || null);
  return pearsonFromPairs(xs, ys);
}

/** 并列值取平均排名；非有限值保留为 NaN。 */
export function rankValues(values) {
  const n = values?.length || 0;
  const out = new Float64Array(n);
  out.fill(NaN);
  const pairs = [];
  for (let i = 0; i < n; i++) {
    const v = Number(values[i]);
    if (Number.isFinite(v)) pairs.push({ index: i, value: v });
  }
  pairs.sort((a, b) => a.value - b.value || a.index - b.index);
  let i = 0;
  while (i < pairs.length) {
    let j = i + 1;
    while (j < pairs.length && pairs[j].value === pairs[i].value) j++;
    const avgRank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) out[pairs[k].index] = avgRank;
    i = j;
  }
  return out;
}

export function spearmanCorrelation(x, y, options = {}) {
  const rx = rankValues(x);
  const ry = rankValues(y);
  return pearsonCorrelation(rx, ry, options);
}

/** 重叠前向收益下用 Newey-West 修正相关系数标准误，避免普通 t 统计量高估显著性。 */
export function neweyWestCorrelationStat(x, y, { indices = null, lag = 0 } = {}) {
  const { xs, ys } = collectPairs(x, y, indices);
  const n = xs.length;
  const base = pearsonFromPairs(xs, ys);
  if (base.value == null) {
    return { value: null, samples: n, standardError: null, tStat: null, pValue: null, lag: 0 };
  }
  const r = base.value;
  const meanX = xs.reduce((sum, value) => sum + value, 0) / n;
  const meanY = ys.reduce((sum, value) => sum + value, 0) / n;
  const sx = Math.sqrt(xs.reduce((sum, value) => sum + (value - meanX) ** 2, 0) / n) || 1;
  const sy = Math.sqrt(ys.reduce((sum, value) => sum + (value - meanY) ** 2, 0) / n) || 1;
  // 相关系数 r = c / sqrt(vx * vy) 的完整一阶影响函数：
  // 除分子协方差外，还包含分母两项方差估计的影响，否则会系统性低估标准误。
  const influence = new Float64Array(n);
  let meanInfluence = 0;
  for (let i = 0; i < n; i++) {
    const zx = (xs[i] - meanX) / sx;
    const zy = (ys[i] - meanY) / sy;
    influence[i] = zx * zy - r - 0.5 * r * ((zx * zx - 1) + (zy * zy - 1));
    meanInfluence += influence[i];
  }
  meanInfluence /= n;
  const maxLag = Math.min(n - 1, Math.max(0, Math.floor(Number(lag) || 0)));
  let spectrum = 0;
  for (let i = 0; i < n; i++) spectrum += (influence[i] - meanInfluence) ** 2;
  spectrum /= n;
  for (let l = 1; l <= maxLag; l++) {
    let cov = 0;
    for (let i = l; i < n; i++) cov += (influence[i] - meanInfluence) * (influence[i - l] - meanInfluence);
    cov /= n;
    spectrum += 2 * (1 - l / (maxLag + 1)) * cov;
  }
  spectrum = Math.max(0, spectrum);
  const standardError = Math.sqrt(spectrum / n);
  let tStat = null;
  if (standardError > 1e-12) tStat = r / standardError;
  else if (Math.abs(r) > 1e-12) tStat = Math.sign(r) * 99;
  else tStat = 0;
  return {
    value: r,
    samples: n,
    standardError,
    tStat,
    pValue: twoSidedPValue(tStat),
    lag: maxLag,
  };
}

function blockSlice(x, returns, indices, startIndex, endIndex) {
  const xs = [];
  const ys = [];
  for (let k = startIndex; k < endIndex; k++) {
    const i = indices[k];
    const a = Number(x[i]);
    const b = Number(returns[i]);
    if (Number.isFinite(a) && Number.isFinite(b)) { xs.push(a); ys.push(b); }
  }
  const result = pearsonFromPairs(xs, ys);
  return result.value;
}

function blockSeries(x, returns, indices, blockBars) {
  if (!indices.length) return [];
  const first = indices[0];
  const last = indices[indices.length - 1];
  const size = Math.max(5, Math.floor(Number(blockBars) || 20));
  const out = [];
  let cursor = 0;
  for (let start = first; start <= last; start += size) {
    const end = Math.min(last, start + size - 1);
    while (cursor < indices.length && indices[cursor] < start) cursor++;
    const blockStart = cursor;
    while (cursor < indices.length && indices[cursor] <= end) cursor++;
    if (cursor - blockStart < 5) continue;
    const value = blockSlice(x, returns, indices, blockStart, cursor);
    if (value != null) out.push(value);
  }
  return out;
}

async function blockSeriesAsync(x, returns, indices, blockBars, hooks = {}) {
  const { isCancelled = null, yieldControl = null } = hooks;
  if (!indices.length) return [];
  const first = indices[0];
  const last = indices[indices.length - 1];
  const size = Math.max(5, Math.floor(Number(blockBars) || 20));
  const out = [];
  let cursor = 0;
  let blocks = 0;
  for (let start = first; start <= last; start += size) {
    if ((blocks++ & 255) === 0) await cooperativeYield(yieldControl, isCancelled);
    const end = Math.min(last, start + size - 1);
    while (cursor < indices.length && indices[cursor] < start) cursor++;
    const blockStart = cursor;
    while (cursor < indices.length && indices[cursor] <= end) cursor++;
    if (cursor - blockStart < 5) continue;
    const value = blockSlice(x, returns, indices, blockStart, cursor);
    if (value != null) out.push(value);
  }
  throwIfCancelled(isCancelled);
  return out;
}

function summarizeSeries(values) {
  if (!values.length) return { mean: null, std: null, icir: null, positiveRatio: null };
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  const std = Math.sqrt(Math.max(0, variance));
  return {
    mean: +mean.toFixed(6),
    std: +std.toFixed(6),
    icir: std > EPS ? +(mean / std).toFixed(4) : null,
    positiveRatio: +(values.filter(value => value > 0).length / values.length).toFixed(4),
  };
}

function resolveIcSplits({ values, options }) {
  if (options?.splits && typeof options.splits === 'object') return options.splits;
  const derived = computeAnalysisSplits({ length: values.length, options: options || {} });
  if (derived) return derived;
  // AnalyzeFactor 使用的默认参数与 computeAnalysisSplits 不完全相同时，再按原始参数直接切分。
  const n = values.length;
  const start = Math.max(1, (Number(options?.warmup) || 0) + Math.max(5, Number(options?.lookback) || 60));
  return computeSplits({
    length: n,
    startIndex: options?.splitStartIndex != null && Number.isFinite(Number(options.splitStartIndex))
      ? Number(options.splitStartIndex) : start,
    endIndex: options?.loopEnd != null && Number.isFinite(Number(options.loopEnd)) ? Number(options.loopEnd) : n - 1,
    trainRatio: options?.trainRatio,
    validRatio: options?.validRatio,
    segments: options?.segments || null,
  });
}

function emptyHorizonEntry(horizon, range, reason) {
  return {
    horizon,
    range,
    samples: 0,
    skipped: 0,
    pearson: { value: null, tStat: null, pValue: null, qValue: null, standardError: null, lag: 0, reason },
    rankIc: { value: null, tStat: null, pValue: null, qValue: null, standardError: null, lag: 0, reason },
    meanIc: null,
    icStd: null,
    icir: null,
    positiveRatio: null,
    blockCount: 0,
    reason,
  };
}

function prepareIcComputation(values, bars, options = {}) {
  const access = createBarAccess(bars);
  const n = access.length;
  if (!values || values.length !== n) {
    return { error: { ok: false, status: 'error', error: tr('factorCorrelation.err.valueLength'), warnings: [] } };
  }
  const horizons = normalizeHorizons(options.horizons);
  const splits = resolveIcSplits({ values, options });
  const frozen = options.frozen === true || options.evaluateTest === true;
  const visible = splits ? resolveVisibleRange({
    splits, frozen, visibleEndIndex: options.visibleEndIndex, barCount: n,
  }) : null;
  if (!splits || !visible) {
    return { error: { ok: false, status: 'insufficient_data', error: tr('factorIc.err.rangeUnknown'), warnings: [tr('factorIc.warn.shortForSplit')] } };
  }
  let rangeList;
  if (options.ranges && typeof options.ranges === 'object' && !Array.isArray(options.ranges)) {
    rangeList = ['train', 'valid', 'test']
      .filter(name => options.ranges[name] != null)
      .map(name => ({ name, ...options.ranges[name] }))
      .filter(range => {
        if (range.name === 'test' && !frozen) return false;
        const end = Math.min(range.end, visible.visibleEndIndex);
        return Number.isFinite(Number(range.start)) && Number.isFinite(Number(range.end)) && end >= Number(range.start);
      })
      .map(range => ({ ...range, end: Math.min(range.end, visible.visibleEndIndex) }));
  } else {
    rangeList = [['train', visible.train], ['valid', visible.valid], ['test', visible.test]]
      .filter(([, range]) => range)
      .map(([name, range]) => ({ name, ...range }));
  }
  if (!rangeList.length) {
    return { error: { ok: false, status: 'insufficient_data', error: tr('factorIc.err.noVisibleRange'), warnings: [] } };
  }
  const blockDefault = Math.max(20, Math.max(...horizons) * 4);
  const blockBars = Math.max(5, Math.floor(Number(options.icBlockBars) || blockDefault));
  return {
    access,
    n,
    horizons,
    splits,
    frozen,
    visible,
    rangeList,
    blockBars,
    warnings: [],
    rangesOut: {},
    tests: [],
    validEntries: 0,
    totalEntries: 0,
  };
}

function icEntryFromStatistics({ horizon, range, rangeEnd, indices, skipped, blockBars, blockValues, pear, rank }) {
  const blockSummary = summarizeSeries(blockValues);
  return {
    horizon,
    range: range.name,
    start: range.start,
    end: rangeEnd,
    samples: indices.length,
    skipped,
    pearson: {
      value: pear.value == null ? null : +pear.value.toFixed(6),
      tStat: pear.tStat == null ? null : +pear.tStat.toFixed(3),
      pValue: pear.pValue == null ? null : +pear.pValue.toFixed(6),
      qValue: null,
      standardError: pear.standardError == null ? null : +pear.standardError.toFixed(6),
      lag: pear.lag,
      reason: pear.value == null ? (pear.reason || null) : null,
    },
    rankIc: {
      value: rank.value == null ? null : +rank.value.toFixed(6),
      tStat: rank.tStat == null ? null : +rank.tStat.toFixed(3),
      pValue: rank.pValue == null ? null : +rank.pValue.toFixed(6),
      qValue: null,
      standardError: rank.standardError == null ? null : +rank.standardError.toFixed(6),
      lag: rank.lag,
      reason: rank.value == null ? (rank.reason || null) : null,
    },
    meanIc: blockSummary.mean == null ? (pear.value == null ? null : +pear.value.toFixed(6)) : blockSummary.mean,
    icStd: blockSummary.std,
    icir: blockSummary.icir,
    positiveRatio: blockSummary.positiveRatio,
    blockCount: blockValues.length,
    blockBars,
    reason: null,
  };
}

function collectIcSamples({ bars, values, horizon, range, visibleEndIndex, warmup }) {
  const returns = forwardReturns(bars, horizon, { visibleEndIndex, startIndex: range.start });
  const indices = [];
  const rangeEnd = Math.min(range.end, visibleEndIndex);
  const warmupSkip = Math.max(0, Math.floor(Number(warmup) || 0));
  const firstIndex = Math.max(range.start, warmupSkip);
  for (let t = firstIndex; t <= rangeEnd; t++) {
    if (t + horizon > rangeEnd) break;
    if (Number.isFinite(Number(values[t])) && Number.isFinite(returns[t])) indices.push(t);
  }
  const skipped = Math.max(0, rangeEnd - firstIndex + 1 - indices.length);
  return { returns, indices, rangeEnd, skipped };
}

function recordIcEntry(ctx, range, horizon, entry) {
  ctx.rangesOut[range.name][String(horizon)] = entry;
  if (entry.pearson.pValue != null) {
    ctx.tests.push({ range: range.name, horizon, metric: 'pearson', pValue: entry.pearson.pValue, ref: entry.pearson });
  }
  if (entry.rankIc.pValue != null) {
    ctx.tests.push({ range: range.name, horizon, metric: 'rankIc', pValue: entry.rankIc.pValue, ref: entry.rankIc });
  }
}

function finalizeIcResult(ctx, options = {}) {
  const { horizons, blockBars, frozen, visible, rangeList, rangesOut, tests, warnings } = ctx;
  // 多重检验：同一候选所有 range × horizon × IC/RankIC 一起做 BH-FDR。
  const adjusted = benjaminiHochberg(tests.map(item => item.pValue), Number(options.fdrAlpha) || 0.05);
  for (let i = 0; i < tests.length; i++) {
    if (adjusted[i]) tests[i].ref.qValue = adjusted[i].q;
  }
  if (ctx.validEntries === 0) warnings.push(tr('factorIc.warn.noHorizons'));
  if (!frozen) warnings.push(tr('factorIc.warn.unfrozen'));
  const status = ctx.validEntries === 0 ? 'insufficient_data' : (ctx.validEntries < ctx.totalEntries ? 'partial' : 'ok');
  const summary = {
    horizons,
    blockBars,
    frozen,
    usedRanges: rangeList.map(range => range.name),
    visibleEndIndex: visible.visibleEndIndex,
    ranges: rangesOut,
    tests: tests.map(item => ({
      range: item.range, horizon: item.horizon, metric: item.metric,
      pValue: item.pValue, qValue: item.ref.qValue,
      significant: item.ref.qValue != null && item.ref.qValue <= (Number(options.fdrAlpha) || 0.05),
    })),
    multipleTesting: {
      method: 'benjamini-hochberg',
      alpha: Number(options.fdrAlpha) || 0.05,
      tests: tests.length,
      note: tr('factorIc.note'),
    },
  };
  return {
    ok: true,
    status,
    horizons,
    ranges: rangeList,
    visibleEndIndex: visible.visibleEndIndex,
    frozen,
    summary,
    warnings,
  };
}

/**
 * 计算因子值对多个 horizon 前向收益的 IC / Rank IC。
 * 返回结构：{ ok, horizons, ranges, summary: { ranges }, warnings, status }
 */
export function computeFactorIc(values, bars, options = {}) {
  const ctx = prepareIcComputation(values, bars, options);
  if (ctx.error) return ctx.error;
  const { horizons, visible, rangeList, blockBars } = ctx;
  for (const range of rangeList) {
    const rangeResult = {};
    ctx.rangesOut[range.name] = rangeResult;
    for (const horizon of horizons) {
      ctx.totalEntries++;
      const { returns, indices, rangeEnd, skipped } = collectIcSamples({
        bars, values, horizon, range, visibleEndIndex: visible.visibleEndIndex, warmup: options.warmup,
      });
      // 注意：Rank IC 的排名在下方仅对 indices 子集计算，不读取区间外排名信息。
      if (indices.length < 5) {
        const empty = emptyHorizonEntry(horizon, range.name, indices.length ? 'too_few_samples' : 'no_valid_samples');
        empty.skipped = skipped;
        rangeResult[String(horizon)] = empty;
        continue;
      }
      const subsetValues = indices.map(index => Number(values[index]));
      const subsetReturns = indices.map(index => Number(returns[index]));
      // 排名只在可见区间样本内计算，不能让区间外/测试段的排名影响本区间 Rank IC。
      const pear = neweyWestCorrelationStat(subsetValues, subsetReturns, { lag: Math.max(0, horizon - 1) });
      const rank = neweyWestCorrelationStat(rankValues(subsetValues), rankValues(subsetReturns), { lag: Math.max(0, horizon - 1) });
      if (pear.value == null && rank.value == null) {
        const empty = emptyHorizonEntry(horizon, range.name, pear.reason || rank.reason || 'zero_variance');
        empty.skipped = skipped;
        rangeResult[String(horizon)] = empty;
        continue;
      }
      ctx.validEntries++;
      const blockValues = blockSeries(values, returns, indices, blockBars);
      const entry = icEntryFromStatistics({
        horizon, range, rangeEnd, indices, skipped, blockBars, blockValues, pear, rank,
      });
      recordIcEntry(ctx, range, horizon, entry);
    }
  }
  return finalizeIcResult(ctx, options);
}

/** 可协作取消的异步版本：按区间/horizon/分块让出事件循环，结果与同步版本一致。 */
export async function computeFactorIcAsync(values, bars, options = {}, hooks = {}) {
  const { isCancelled = null, yieldControl = null, onProgress = null } = hooks;
  await cooperativeYield(yieldControl, isCancelled);
  const ctx = prepareIcComputation(values, bars, options);
  if (ctx.error) return ctx.error;
  const { horizons, visible, rangeList, blockBars } = ctx;
  const total = rangeList.length * horizons.length;
  let completed = 0;
  for (const range of rangeList) {
    const rangeResult = {};
    ctx.rangesOut[range.name] = rangeResult;
    for (const horizon of horizons) {
      await cooperativeYield(yieldControl, isCancelled);
      try { onProgress?.({ phase: 'ic', range: range.name, horizon, current: completed + 1, total }); } catch {}
      ctx.totalEntries++;
      const { returns, indices, rangeEnd, skipped } = collectIcSamples({
        bars, values, horizon, range, visibleEndIndex: visible.visibleEndIndex, warmup: options.warmup,
      });
      // 注意：Rank IC 的排名在下方仅对 indices 子集计算，不读取区间外排名信息。
      if (indices.length < 5) {
        const empty = emptyHorizonEntry(horizon, range.name, indices.length ? 'too_few_samples' : 'no_valid_samples');
        empty.skipped = skipped;
        rangeResult[String(horizon)] = empty;
        completed++;
        continue;
      }
      const subsetValues = indices.map(index => Number(values[index]));
      const subsetReturns = indices.map(index => Number(returns[index]));
      await cooperativeYield(yieldControl, isCancelled);
      // 排名只在可见区间样本内计算，不能让区间外/测试段的排名影响本区间 Rank IC。
      const pear = neweyWestCorrelationStat(subsetValues, subsetReturns, { lag: Math.max(0, horizon - 1) });
      await cooperativeYield(yieldControl, isCancelled);
      const rankValuesX = rankValues(subsetValues);
      await cooperativeYield(yieldControl, isCancelled);
      const rankValuesY = rankValues(subsetReturns);
      await cooperativeYield(yieldControl, isCancelled);
      const rank = neweyWestCorrelationStat(rankValuesX, rankValuesY, { lag: Math.max(0, horizon - 1) });
      if (pear.value == null && rank.value == null) {
        const empty = emptyHorizonEntry(horizon, range.name, pear.reason || rank.reason || 'zero_variance');
        empty.skipped = skipped;
        rangeResult[String(horizon)] = empty;
        completed++;
        continue;
      }
      ctx.validEntries++;
      await cooperativeYield(yieldControl, isCancelled);
      const blockValues = await blockSeriesAsync(values, returns, indices, blockBars, { isCancelled, yieldControl });
      const entry = icEntryFromStatistics({
        horizon, range, rangeEnd, indices, skipped, blockBars, blockValues, pear, rank,
      });
      recordIcEntry(ctx, range, horizon, entry);
      completed++;
    }
  }
  await cooperativeYield(yieldControl, isCancelled);
  return finalizeIcResult(ctx, options);
}

/** 从完整结果中提取便于 UI/历史保存的分段摘要，保持 train/valid/test 清晰分开。 */
export function summarizeIcByRange(result) {
  if (!result?.summary?.ranges) return null;
  const out = {};
  for (const [range, horizons] of Object.entries(result.summary.ranges)) {
    out[range] = Object.entries(horizons).map(([horizon, item]) => ({
      horizon: Number(horizon),
      samples: item.samples,
      ic: item.pearson?.value ?? null,
      rankIc: item.rankIc?.value ?? null,
      icir: item.icir ?? null,
      positiveRatio: item.positiveRatio ?? null,
      tStat: item.pearson?.tStat ?? null,
      qValue: item.pearson?.qValue ?? null,
      status: item.reason || (item.pearson?.value == null && item.rankIc?.value == null ? 'insufficient_data' : 'ok'),
    }));
  }
  return out;
}
