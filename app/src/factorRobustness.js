// FL-14 蒙特卡洛与稳健性测试：交易序列重采样、成本网格、冻结参数扰动。
// 所有随机过程固定种子可复现；默认只输出紧凑摘要，不保存巨大原始分布数组。
import { analyzeFactor, splitStartForConfig, experimentWarmupForConfig } from './factorScore.js';
import { PARAM_LIMITS, defaultParamsFromConfig } from './factorParams.js';
import { computeFeatureMatrix } from './factorFeatures.js';
import { executeTokens } from './factorVm.js';
import { validateTokens } from './factorVocab.js';
import { buildAnalysisEnvelope } from './factorAnalysis.js';
import { t as tr } from './i18n.js';

const EPS = 1e-12;

function finite(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, digits = 4) {
  const n = finite(value);
  if (n == null) return null;
  const factor = 10 ** digits;
  return Math.round((n + Number.EPSILON) * factor) / factor;
}

function createRng(seed = 42) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state += 0x6D2B79F5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeDistribution(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    mean: round(mean, 2),
    median: round(quantile(sorted, 0.5), 2),
    p05: round(quantile(sorted, 0.05), 2),
    p95: round(quantile(sorted, 0.95), 2),
    min: round(sorted[0], 2),
    max: round(sorted[sorted.length - 1], 2),
  };
}

function extractPnls(tradesOrPnls) {
  const list = Array.isArray(tradesOrPnls) ? tradesOrPnls : [];
  const out = [];
  for (const item of list) {
    const value = typeof item === 'number' ? item : Number(item?.pnl);
    if (Number.isFinite(value)) out.push(value);
  }
  return out;
}

function cancelledError() {
  const error = new Error(tr('factorRobustness.cancelled'));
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

function prepareBootstrap(tradesOrPnls, options = {}) {
  const pnls = extractPnls(tradesOrPnls);
  const minTrades = Math.max(1, Math.floor(finite(options.minTrades) ?? 10));
  const iterations = Math.max(1, Math.min(5000, Math.floor(finite(options.iterations) ?? 1000)));
  const seed = Math.floor(finite(options.seed) ?? 42);
  const mode = ['iid', 'block', 'stationary'].includes(options.mode) ? options.mode : 'stationary';
  const defaultBlock = Math.max(1, Math.min(20, Math.round(Math.sqrt(Math.max(1, pnls.length)))));
  const blockSize = Math.max(1, Math.min(pnls.length || 1, Math.floor(finite(options.blockSize) ?? defaultBlock)));
  if (pnls.length < minTrades) {
    return {
      insufficient: {
        ok: false,
        status: 'insufficient_data',
        inputTrades: pnls.length,
        minTrades,
        iterations: 0,
        completed: 0,
        seed,
        mode,
        blockSize,
        summary: null,
        warnings: [tr('factorRobustness.warn.minTrades', { actual: pnls.length, min: minTrades })],
      },
    };
  }
  return { pnls, minTrades, iterations, seed, mode, blockSize, rng: createRng(seed) };
}

function bootstrapSample(pnls, n, mode, blockSize, rng) {
  const sample = new Float64Array(n);
  if (mode === 'iid') {
    for (let i = 0; i < n; i++) sample[i] = pnls[Math.floor(rng() * n)];
  } else if (mode === 'block') {
    let cursor = 0;
    while (cursor < n) {
      const start = Math.floor(rng() * n);
      for (let k = 0; k < blockSize && cursor < n; k++, cursor++) {
        sample[cursor] = pnls[(start + k) % n];
      }
    }
  } else {
    const p = 1 / blockSize;
    let index = Math.floor(rng() * n);
    for (let i = 0; i < n; i++) {
      if (i > 0 && rng() < p) index = Math.floor(rng() * n);
      sample[i] = pnls[index];
      index = (index + 1) % n;
    }
  }
  let cumulative = 0;
  let peak = 0;
  let maxDD = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  let streak = 0;
  let maxStreak = 0;
  for (let i = 0; i < n; i++) {
    const pnl = sample[i];
    if (!Number.isFinite(pnl)) return null;
    cumulative += pnl;
    if (cumulative > peak) peak = cumulative;
    const dd = peak - cumulative;
    if (dd > maxDD) maxDD = dd;
    if (pnl > 0) { grossProfit += pnl; wins++; streak = 0; }
    else if (pnl < 0) { grossLoss += -pnl; streak++; if (streak > maxStreak) maxStreak = streak; }
    else streak = 0;
  }
  return {
    net: cumulative,
    maxDD,
    profitFactor: grossLoss > EPS ? grossProfit / grossLoss : (grossProfit > 0 ? 99 : 0),
    maxStreak,
    winRate: wins / n,
  };
}

function finalizeBootstrap({
  pnls, minTrades, iterations, seed, mode, blockSize,
  netValues, ddValues, pfValues, lossStreakValues, winRateValues, failed,
}) {
  const n = pnls.length;
  if (!netValues.length) {
    return {
      ok: false,
      status: 'error',
      inputTrades: n,
      minTrades,
      iterations,
      completed: 0,
      failed,
      seed,
      mode,
      blockSize,
      summary: null,
      warnings: [tr('factorRobustness.warn.zeroIterations')],
    };
  }
  const netSummary = summarizeDistribution(netValues);
  const nonPositive = netValues.filter(value => value <= 0).length;
  return {
    ok: true,
    status: failed > 0 ? 'partial' : 'ok',
    inputTrades: n,
    minTrades,
    iterations,
    completed: netValues.length,
    failed,
    seed,
    mode,
    blockSize,
    summary: {
      net: netSummary,
      probabilityNetNonPositive: round(nonPositive / netValues.length, 4),
      probabilityNetPositive: round(1 - nonPositive / netValues.length, 4),
      meanTradePnl: round(netSummary.mean / n, 4),
      maxDrawdown: summarizeDistribution(ddValues),
      profitFactor: summarizeDistribution(pfValues),
      maxConsecutiveLosses: summarizeDistribution(lossStreakValues),
      winRate: summarizeDistribution(winRateValues.map(value => value * 100)),
    },
    warnings: failed > 0 ? [tr('factorRobustness.warn.failedIterations', { n: failed })] : [],
  };
}

/**
 * 对已平仓净 PnL 序列做 bootstrap。默认 stationary bootstrap 以保留连续亏损/波动聚集，
 * 同时支持固定 block 与 iid；交易数不足时明确返回 insufficient_data。
 */
export function bootstrapTradePnl(tradesOrPnls = [], options = {}) {
  const plan = prepareBootstrap(tradesOrPnls, options);
  if (plan.insufficient) return plan.insufficient;
  const { pnls, minTrades, iterations, seed, mode, blockSize, rng } = plan;
  const n = pnls.length;
  const netValues = [];
  const ddValues = [];
  const pfValues = [];
  const lossStreakValues = [];
  const winRateValues = [];
  let failed = 0;
  for (let iter = 0; iter < iterations; iter++) {
    const sample = bootstrapSample(pnls, n, mode, blockSize, rng);
    if (!sample) { failed++; continue; }
    netValues.push(sample.net);
    ddValues.push(sample.maxDD);
    pfValues.push(sample.profitFactor);
    lossStreakValues.push(sample.maxStreak);
    winRateValues.push(sample.winRate);
  }
  return finalizeBootstrap({
    pnls, minTrades, iterations, seed, mode, blockSize,
    netValues, ddValues, pfValues, lossStreakValues, winRateValues, failed,
  });
}

export async function bootstrapTradePnlAsync(tradesOrPnls = [], options = {}, hooks = {}) {
  const { isCancelled = null, yieldControl = null, onProgress = null } = hooks;
  const plan = prepareBootstrap(tradesOrPnls, options);
  if (plan.insufficient) return plan.insufficient;
  const { pnls, minTrades, iterations, seed, mode, blockSize, rng } = plan;
  const n = pnls.length;
  const netValues = [];
  const ddValues = [];
  const pfValues = [];
  const lossStreakValues = [];
  const winRateValues = [];
  let failed = 0;
  for (let iter = 0; iter < iterations; iter++) {
    if (iter % 25 === 0) {
      await cooperativeYield(yieldControl, isCancelled);
      try { onProgress?.({ phase: 'bootstrap', current: iter, total: iterations }); } catch {}
    }
    const sample = bootstrapSample(pnls, n, mode, blockSize, rng);
    if (!sample) { failed++; continue; }
    netValues.push(sample.net);
    ddValues.push(sample.maxDD);
    pfValues.push(sample.profitFactor);
    lossStreakValues.push(sample.maxStreak);
    winRateValues.push(sample.winRate);
  }
  throwIfCancelled(isCancelled);
  return finalizeBootstrap({
    pnls, minTrades, iterations, seed, mode, blockSize,
    netValues, ddValues, pfValues, lossStreakValues, winRateValues, failed,
  });
}

function normalizeMultipliers(values, fallback) {
  const source = Array.isArray(values) && values.length ? values : fallback;
  const out = [];
  for (const raw of source) {
    const value = finite(raw);
    if (value != null && value >= 0 && !out.includes(value)) out.push(value);
  }
  return out.length ? out : fallback.slice();
}

function metricsFromRow(analysis) {
  const full = analysis?.metrics?.full || {};
  return {
    trades: Number(full.trades) || 0,
    net: finite(full.net),
    netPct: finite(full.netPct),
    avgTrade: finite(full.avgTrade),
    maxDD: finite(full.maxDD),
    maxDDPct: finite(full.maxDDPct),
    sharpe: finite(full.sharpe),
    profitFactor: finite(full.profitFactor),
    winRate: finite(full.winRate),
    fees: finite(full.fees),
  };
}

function buildCostPlan({ config = {}, baseOptions = {}, frozen = false, grid = {}, params = null } = {}) {
  const baseFee = finite(baseOptions.fee ?? config.fee) ?? 0;
  const baseSlippage = finite(baseOptions.slippage ?? config.slippage) ?? 0;
  const feeMultipliers = normalizeMultipliers(grid.feeMultipliers, [0.5, 1, 1.5, 2]);
  const slippageMultipliers = normalizeMultipliers(grid.slippageMultipliers, [0.5, 1, 1.5, 2]);
  if (feeMultipliers.length * slippageMultipliers.length > 25) {
    return {
      errorResult: {
        ok: false, status: 'error', rows: [],
        warnings: [tr('factorRobustness.warn.costGridTooLarge', { n: feeMultipliers.length * slippageMultipliers.length })],
      },
    };
  }
  const combos = [];
  const comboByKey = new Map();
  for (const feeMult of feeMultipliers) {
    for (const slipMult of slippageMultipliers) {
      const fee = round(baseFee * feeMult, 6);
      const slippage = round(baseSlippage * slipMult, 6);
      const key = `${fee}|${slippage}`;
      const existing = comboByKey.get(key);
      if (existing) {
        // 滑点/手续费为 0 时多个倍数会映射到同一成本；必须保留 1×/1× 基准行。
        if (Math.abs(feeMult - 1) < 1e-9 && Math.abs(slipMult - 1) < 1e-9) {
          existing.feeMultiplier = 1;
          existing.slippageMultiplier = 1;
        }
        continue;
      }
      const combo = { feeMultiplier: feeMult, slippageMultiplier: slipMult, fee, slippage };
      comboByKey.set(key, combo);
      combos.push(combo);
    }
  }
  const frozenParams = params || {};
  const common = {
    ...baseOptions,
    ...((frozenParams && typeof frozenParams === 'object') ? {
      ...(finite(frozenParams.lookback) != null ? { lookback: Number(frozenParams.lookback) } : {}),
      ...(finite(frozenParams.threshold) != null ? { threshold: Number(frozenParams.threshold) } : {}),
      ...(finite(frozenParams.minTrades) != null ? { minTrades: Number(frozenParams.minTrades) } : {}),
    } : {}),
    evaluateTest: !!frozen,
    includeDetails: false,
  };
  return { feeMultipliers, slippageMultipliers, combos, common };
}

function evaluateCostCombo({ bars, values, common, combo }) {
  const analysis = analyzeFactor(bars, values, { ...common, fee: combo.fee, slippage: combo.slippage });
  if (!analysis?.ok) {
    return { ...combo, status: 'error', error: analysis?.error || tr('factorRobustness.failed'), metrics: null };
  }
  const metrics = metricsFromRow(analysis);
  return {
    ...combo,
    status: 'ok',
    metrics,
    net: round(metrics.net, 2),
    netPct: round(metrics.netPct, 2),
    avgTrade: round(metrics.avgTrade, 2),
    profitFactor: round(metrics.profitFactor, 2),
    maxDDPct: round(metrics.maxDDPct, 4),
    trades: metrics.trades,
  };
}

function finalizeCostSensitivity({ rows, baseRow, feeMultipliers, slippageMultipliers }) {
  const okRows = rows.filter(row => row.status === 'ok');
  const warnings = [];
  if (!okRows.length) warnings.push(tr('factorRobustness.warn.noCostRows'));
  if (baseRow) {
    const higher = okRows.filter(row => row.feeMultiplier >= 1 && row.slippageMultiplier >= 1 &&
      (row.feeMultiplier > 1 || row.slippageMultiplier > 1));
    const allNotHigher = higher.every(row => Number(row.net) <= Number(baseRow.net) + 1e-9);
    if (higher.length && !allNotHigher) warnings.push(tr('factorRobustness.warn.nonMonotonicCost'));
  }
  return {
    ok: okRows.length > 0,
    status: okRows.length === rows.length ? 'ok' : (okRows.length ? 'partial' : 'error'),
    base: baseRow ? { feeMultiplier: 1, slippageMultiplier: 1, fee: baseRow.fee, slippage: baseRow.slippage, net: baseRow.net, netPct: baseRow.netPct, trades: baseRow.trades } : null,
    grid: { feeMultipliers, slippageMultipliers },
    rows,
    costModel: {
      fee: 'per-side fee × multiplier',
      slippage: 'points × pointValue × multiplier',
      tickRounding: 'contract tickSize',
      note: tr('factorRobustness.note.cost'),
    },
    warnings,
  };
}

/**
 * 手续费/滑点网格敏感度。每组都重新执行冻结公式/参数和同一套成本引擎，不改变原始基准。
 */
export function costSensitivity({
  bars, values, config = {}, baseOptions = {}, frozen = false, grid = {}, params = null,
} = {}) {
  if (!bars || !values) {
    return { ok: false, status: 'error', rows: [], warnings: [tr('factorRobustness.warn.missingInputs')] };
  }
  const plan = buildCostPlan({ config, baseOptions, frozen, grid, params });
  if (plan.errorResult) return plan.errorResult;
  const rows = [];
  let baseRow = null;
  for (const combo of plan.combos) {
    const row = evaluateCostCombo({ bars, values, common: plan.common, combo });
    rows.push(row);
    if (row.status === 'ok' && Math.abs(combo.feeMultiplier - 1) < 1e-9 && Math.abs(combo.slippageMultiplier - 1) < 1e-9) baseRow = row;
  }
  return finalizeCostSensitivity({
    rows, baseRow, feeMultipliers: plan.feeMultipliers, slippageMultipliers: plan.slippageMultipliers,
  });
}

export async function costSensitivityAsync({
  bars, values, config = {}, baseOptions = {}, frozen = false, grid = {}, params = null,
} = {}, hooks = {}) {
  const { isCancelled = null, yieldControl = null, onProgress = null } = hooks;
  if (!bars || !values) {
    return { ok: false, status: 'error', rows: [], warnings: [tr('factorRobustness.warn.missingInputs')] };
  }
  const plan = buildCostPlan({ config, baseOptions, frozen, grid, params });
  if (plan.errorResult) return plan.errorResult;
  const rows = [];
  let baseRow = null;
  for (let index = 0; index < plan.combos.length; index++) {
    await cooperativeYield(yieldControl, isCancelled);
    try { onProgress?.({ phase: 'cost', current: index + 1, total: plan.combos.length }); } catch {}
    const combo = plan.combos[index];
    const row = evaluateCostCombo({ bars, values, common: plan.common, combo });
    rows.push(row);
    if (row.status === 'ok' && Math.abs(combo.feeMultiplier - 1) < 1e-9 && Math.abs(combo.slippageMultiplier - 1) < 1e-9) baseRow = row;
  }
  throwIfCancelled(isCancelled);
  return finalizeCostSensitivity({
    rows, baseRow, feeMultipliers: plan.feeMultipliers, slippageMultipliers: plan.slippageMultipliers,
  });
}

function experimentBounds(config, options) {
  const spec = options?.paramSearch || config?.paramSearch || null;
  const bounds = {};
  for (const key of ['lookback', 'threshold', 'minTrades']) {
    const limits = PARAM_LIMITS[key];
    const rule = spec && typeof spec === 'object' ? spec[key] : null;
    if (Array.isArray(rule?.values) && rule.values.length) {
      const nums = rule.values.map(Number).filter(Number.isFinite);
      bounds[key] = { min: Math.min(...nums), max: Math.max(...nums) };
    } else if (rule && typeof rule === 'object' && finite(rule.min) != null && finite(rule.max) != null) {
      bounds[key] = { min: Math.max(limits.min, finite(rule.min)), max: Math.min(limits.max, finite(rule.max)) };
    } else {
      bounds[key] = { min: limits.min, max: limits.max };
    }
  }
  return bounds;
}

function clampParam(key, value, bounds) {
  const limits = PARAM_LIMITS[key];
  const lo = Math.max(limits.min, bounds?.[key]?.min ?? limits.min);
  const hi = Math.min(limits.max, bounds?.[key]?.max ?? limits.max);
  let out = Math.min(hi, Math.max(lo, value));
  if (limits.integer) out = Math.round(out);
  else out = Math.round((out + Number.EPSILON) * 1e6) / 1e6;
  return out;
}

function perturbValues(key, base, bounds, percentages) {
  const limits = PARAM_LIMITS[key];
  const values = [base];
  if (key === 'minTrades') {
    for (const delta of [-2, -1, 1, 2]) values.push(clampParam(key, base + delta, bounds));
  }
  for (const p of percentages) {
    const raw = key === 'lookback' ? base + base * p : base * (1 + p);
    values.push(clampParam(key, raw, bounds));
  }
  const unique = [];
  for (const value of values) {
    if (Number.isFinite(value) && value >= limits.min && value <= limits.max && !unique.includes(value)) unique.push(value);
  }
  return unique;
}

function buildPerturbationPlan({ config = {}, params = null, baseOptions = {}, frozen = false, options = {} } = {}) {
  const baseParams = {
    lookback: Math.max(5, Math.floor(finite(params?.lookback) ?? finite(config.lookback) ?? 60)),
    threshold: finite(params?.threshold) ?? finite(config.threshold) ?? 0.5,
    minTrades: Math.max(1, Math.floor(finite(params?.minTrades) ?? finite(config.minTrades) ?? 10)),
  };
  const bounds = experimentBounds(config, options);
  const percentages = Array.isArray(options.percentages) && options.percentages.length
    ? options.percentages.map(Number).filter(Number.isFinite)
    : [-0.2, -0.1, 0.1, 0.2];
  const maxCombos = Math.max(1, Math.min(50, Math.floor(finite(options.maxCombos) ?? 30)));
  const points = [{ ...baseParams, changed: [] }];
  for (const key of ['lookback', 'threshold', 'minTrades']) {
    for (const value of perturbValues(key, baseParams[key], bounds, percentages)) {
      if (Math.abs(value - baseParams[key]) < 1e-12) continue;
      points.push({ ...baseParams, [key]: value, changed: [key] });
    }
  }
  const capped = points.slice(0, maxCombos);
  const warnings = [];
  if (points.length > capped.length) warnings.push(tr('factorRobustness.warn.perturbationLimited', { capped: capped.length, total: points.length }));
  const baseCommon = {
    ...baseOptions,
    evaluateTest: !!frozen,
    includeDetails: false,
  };
  return { baseParams, bounds, percentages, capped, warnings, baseCommon };
}

function evaluatePerturbationPoint({ bars, values, baseCommon, point }) {
  const analysis = analyzeFactor(bars, values, {
    ...baseCommon,
    lookback: point.lookback,
    threshold: point.threshold,
    minTrades: point.minTrades,
  });
  if (!analysis?.ok) {
    return { ...point, status: 'error', error: analysis?.error || tr('factorRobustness.failed'), metrics: null };
  }
  const metrics = metricsFromRow(analysis);
  return {
    ...point,
    status: 'ok',
    metrics,
    net: round(metrics.net, 2),
    netPct: round(metrics.netPct, 2),
    avgTrade: round(metrics.avgTrade, 2),
    maxDDPct: round(metrics.maxDDPct, 4),
    trades: metrics.trades,
    passed: analysis.passed === true && analysis.validation?.passed !== false,
  };
}

function finalizeParameterPerturbation({ rows, baseRow, baseParams, bounds, percentages, warnings }) {
  if (!baseRow && rows.length) baseRow = rows[0];
  const okRows = rows.filter(row => row.status === 'ok');
  const positive = okRows.filter(row => (Number(row.net) || 0) > 0);
  const nets = okRows.map(row => Number(row.net) || 0);
  const worstNet = nets.length ? Math.min(...nets) : null;
  const bestNet = nets.length ? Math.max(...nets) : null;
  const positiveRatio = okRows.length ? positive.length / okRows.length : null;
  const perturbedOk = okRows.filter(row => row.changed.length > 0);
  const perturbedPositiveRatio = perturbedOk.length ? perturbedOk.filter(row => (Number(row.net) || 0) > 0).length / perturbedOk.length : null;
  const plateau = okRows.length > 0 && positiveRatio != null && positiveRatio >= 0.6 && worstNet != null && worstNet >= 0;
  const allWarnings = warnings.slice();
  if (!okRows.length) allWarnings.push(tr('factorRobustness.warn.noPerturbRows'));
  return {
    ok: okRows.length > 0,
    status: okRows.length === rows.length ? 'ok' : (okRows.length ? 'partial' : 'error'),
    baseParams,
    bounds,
    percentages,
    baseNet: baseRow ? baseRow.net : null,
    rows,
    summary: {
      evaluated: okRows.length,
      positive: positive.length,
      positiveRatio: positiveRatio == null ? null : round(positiveRatio, 4),
      perturbedPositiveRatio: perturbedPositiveRatio == null ? null : round(perturbedPositiveRatio, 4),
      worstNet: round(worstNet, 2),
      bestNet: round(bestNet, 2),
      baseNet: baseRow ? round(baseRow.net, 2) : null,
      plateau,
      note: tr('factorRobustness.note.perturbation'),
    },
    warnings: allWarnings,
  };
}

/**
 * 参数扰动：一次只扰动一个冻结参数（OAT），保留同一数据/切分/运行模式，不反向修改冻结参数。
 */
export function parameterPerturbation({
  bars, values, config = {}, params = null, baseOptions = {}, frozen = false, options = {},
} = {}) {
  if (!bars || !values) {
    return { ok: false, status: 'error', rows: [], warnings: [tr('factorRobustness.warn.missingInputs')] };
  }
  const plan = buildPerturbationPlan({ config, params, baseOptions, frozen, options });
  const rows = [];
  let baseRow = null;
  for (const point of plan.capped) {
    const row = evaluatePerturbationPoint({ bars, values, baseCommon: plan.baseCommon, point });
    rows.push(row);
    if (row.status === 'ok' && !point.changed.length) baseRow = row;
  }
  return finalizeParameterPerturbation({
    rows, baseRow, baseParams: plan.baseParams, bounds: plan.bounds,
    percentages: plan.percentages, warnings: plan.warnings,
  });
}

export async function parameterPerturbationAsync({
  bars, values, config = {}, params = null, baseOptions = {}, frozen = false, options = {},
} = {}, hooks = {}) {
  const { isCancelled = null, yieldControl = null, onProgress = null } = hooks;
  if (!bars || !values) {
    return { ok: false, status: 'error', rows: [], warnings: [tr('factorRobustness.warn.missingInputs')] };
  }
  const plan = buildPerturbationPlan({ config, params, baseOptions, frozen, options });
  const rows = [];
  let baseRow = null;
  for (let index = 0; index < plan.capped.length; index++) {
    await cooperativeYield(yieldControl, isCancelled);
    try { onProgress?.({ phase: 'perturbation', current: index + 1, total: plan.capped.length }); } catch {}
    const point = plan.capped[index];
    const row = evaluatePerturbationPoint({ bars, values, baseCommon: plan.baseCommon, point });
    rows.push(row);
    if (row.status === 'ok' && !point.changed.length) baseRow = row;
  }
  throwIfCancelled(isCancelled);
  return finalizeParameterPerturbation({
    rows, baseRow, baseParams: plan.baseParams, bounds: plan.bounds,
    percentages: plan.percentages, warnings: plan.warnings,
  });
}

/** 汇总稳健性各组件，统一给出样本不足/网格失败等风险提示。 */
export function summarizeRobustness({ base = null, bootstrap = null, cost = null, perturbation = null } = {}) {
  const warnings = [];
  if (bootstrap?.warnings?.length) warnings.push(...bootstrap.warnings);
  if (cost?.warnings?.length) warnings.push(...cost.warnings);
  if (perturbation?.warnings?.length) warnings.push(...perturbation.warnings);
  const components = {
    bootstrap: bootstrap?.status || 'missing',
    costSensitivity: cost?.status || 'missing',
    parameterPerturbation: perturbation?.status || 'missing',
  };
  const failed = Object.values(components).filter(status => ['error', 'insufficient_data'].includes(status)).length;
  return {
    base,
    bootstrap,
    costSensitivity: cost,
    parameterPerturbation: perturbation,
    components: {
      ...components,
      warning: tr('factorRobustness.warning.general'),
    },
    status: failed === 0 ? 'ok' : (base ? 'partial' : 'error'),
    warnings: [...new Set(warnings)],
  };
}

function prepareRobustnessContext({
  candidate, bars = null, featureMatrix = null, config = {}, frozen = false, options = {},
} = {}) {
  if (!candidate?.tokens?.length || !bars) {
    return {
      errorEnvelope: buildAnalysisEnvelope({
        type: 'robustness', config, candidate, frozen: !!frozen, status: 'error',
        warnings: [tr('factorRobustness.warn.missingCandidate')], seed: options.seed ?? 42,
      }),
    };
  }
  let matrix = featureMatrix;
  try {
    if (!matrix) matrix = computeFeatureMatrix(bars, config.features?.length ? config.features : candidate.features);
  } catch (error) {
    return {
      errorEnvelope: buildAnalysisEnvelope({
        type: 'robustness', config, candidate, frozen: !!frozen, status: 'error',
        warnings: [tr('factorRobustness.warn.matrixFailed', { error: String(error?.message || error).slice(0, 300) })],
      }),
    };
  }
  const check = validateTokens(candidate.tokens, { features: matrix.names, maxLen: config.maxLen });
  if (!check.ok) {
    return {
      errorEnvelope: buildAnalysisEnvelope({
        type: 'robustness', config, candidate, frozen: !!frozen, status: 'error',
        warnings: [check.error],
      }),
    };
  }
  let values;
  try {
    values = executeTokens(check.tokens, matrix.series, matrix.length);
  } catch (error) {
    return {
      errorEnvelope: buildAnalysisEnvelope({
        type: 'robustness', config, candidate, frozen: !!frozen, status: 'error',
        warnings: [tr('factorRobustness.warn.executeFailed', { error: String(error?.message || error).slice(0, 300) })],
      }),
    };
  }
  const frozenParams = candidate.params || defaultParamsFromConfig(config);
  const lookback = Math.max(5, Number(frozenParams.lookback) || Number(config.lookback) || 60);
  const threshold = finite(frozenParams.threshold) ?? finite(config.threshold) ?? 0.5;
  const minTrades = Math.max(1, Math.floor(finite(frozenParams.minTrades) ?? finite(config.minTrades) ?? 10));
  const warmup = finite(options.warmup) ?? check.warmup;
  const splitStartIndex = finite(options.splitStartIndex) ?? splitStartForConfig(config);
  const baseOptions = {
    symbol: config.symbol || 'ES',
    micro: !!config.micro,
    capital: finite(config.capital) ?? 100000,
    periodMin: finite(config.periodMin) ?? 15,
    fee: finite(config.fee) ?? undefined,
    slippage: finite(config.slippage) ?? 0,
    trainRatio: finite(config.trainRatio) ?? 0.6,
    validRatio: finite(config.validRatio) ?? 0.2,
    maxDDPct: finite(config.maxDDPct) ?? 0.5,
    pf: !!config.pf,
    lookback,
    threshold,
    minTrades,
    splitStartIndex,
    warmup,
    evaluateTest: !!frozen,
    includeDetails: true,
    ...(options.baseOptions || {}),
  };
  // 冻结状态必须由外层控制，避免误把 baseOptions 里的 evaluateTest 泄漏。
  baseOptions.evaluateTest = !!frozen;
  const baseAnalysis = analyzeFactor(bars, values, baseOptions);
  if (!baseAnalysis?.ok) {
    return {
      errorEnvelope: buildAnalysisEnvelope({
        type: 'robustness', config, candidate, frozen: !!frozen,
        usedRanges: frozen ? ['train', 'valid', 'test'] : ['train', 'valid'],
        dataSnapshot: options.dataSnapshot || null,
        status: 'error', warnings: [baseAnalysis?.error || tr('factorRobustness.warn.baseFailed')],
        seed: options.seed ?? 0,
      }),
    };
  }
  return {
    bars, values, config, frozen, options, frozenParams, lookback, threshold, minTrades,
    baseOptions, baseAnalysis,
    trades: Array.isArray(baseAnalysis.trades) ? baseAnalysis.trades : [],
  };
}

function finalizeRobustnessEnvelope({ candidate, config, frozen, options, context, bootstrap, cost, perturbation }) {
  const { baseAnalysis, trades, frozenParams, lookback, threshold, minTrades } = context;
  const baseMetrics = metricsFromRow(baseAnalysis);
  const usedRanges = frozen ? ['train', 'valid', 'test'] : ['train', 'valid'];
  const summary = summarizeRobustness({
    base: {
      metrics: baseMetrics,
      trades: trades.length,
      openPosition: baseAnalysis.openPosition || null,
      params: { lookback, threshold, minTrades },
      warmup: experimentWarmupForConfig(config),
      testIncluded: !!frozen,
    },
    bootstrap,
    cost,
    perturbation,
  });
  summary.multipleTesting = {
    method: 'descriptive-robustness',
    note: tr('factorRobustness.note.summary'),
  };
  if (config.pf) {
    summary.warnings.push(tr('factorRobustness.warn.pfApprox'));
  }
  return buildAnalysisEnvelope({
    type: 'robustness',
    config,
    candidate,
    params: frozenParams,
    frozen: !!frozen,
    usedRanges,
    dataSnapshot: options.dataSnapshot || null,
    seed: bootstrap.seed ?? options.seed ?? 42,
    status: summary.status,
    warnings: summary.warnings,
    summary,
    extra: { components: summary.components },
  });
}

/**
 * Worker/UI 共用稳健性分析入口：统一提取冻结公式/参数，生成 bootstrap、成本网格和参数扰动报告。
 */
export function runRobustnessAnalysis({
  candidate,
  bars = null,
  featureMatrix = null,
  config = {},
  frozen = false,
  options = {},
} = {}) {
  const context = prepareRobustnessContext({ candidate, bars, featureMatrix, config, frozen, options });
  if (context.errorEnvelope) return context.errorEnvelope;
  const { values, frozenParams, baseOptions, trades } = context;
  const bootstrapOptions = options.bootstrap || {};
  const bootstrap = bootstrapTradePnl(trades, {
    iterations: bootstrapOptions.iterations,
    seed: bootstrapOptions.seed ?? options.seed ?? 42,
    mode: bootstrapOptions.mode,
    blockSize: bootstrapOptions.blockSize,
    minTrades: bootstrapOptions.minTrades,
  });
  const cost = costSensitivity({
    bars, values, config, baseOptions: { ...baseOptions, includeDetails: false },
    frozen, grid: options.costGrid || {}, params: frozenParams,
  });
  const perturbation = parameterPerturbation({
    bars, values, config, params: frozenParams, baseOptions: { ...baseOptions, includeDetails: false },
    frozen, options: options.perturbation || {},
  });
  return finalizeRobustnessEnvelope({ candidate, config, frozen, options, context, bootstrap, cost, perturbation });
}

/**
 * 可协作取消的异步版本：每个成本/扰动配置与 bootstrap 批次之间让出事件循环并检查取消，
 * 供 Worker 在计算过程中及时响应取消，结果与同步版本保持一致。
 */
export async function runRobustnessAnalysisAsync({
  candidate,
  bars = null,
  featureMatrix = null,
  config = {},
  frozen = false,
  options = {},
} = {}, hooks = {}) {
  const { isCancelled = null, yieldControl = null, onProgress = null } = hooks;
  await cooperativeYield(yieldControl, isCancelled);
  const context = prepareRobustnessContext({ candidate, bars, featureMatrix, config, frozen, options });
  if (context.errorEnvelope) return context.errorEnvelope;
  const { values, frozenParams, baseOptions, trades } = context;
  const bootstrapOptions = options.bootstrap || {};
  try { onProgress?.({ phase: 'base', current: 1, total: 1 }); } catch {}
  await cooperativeYield(yieldControl, isCancelled);
  const bootstrap = await bootstrapTradePnlAsync(trades, {
    iterations: bootstrapOptions.iterations,
    seed: bootstrapOptions.seed ?? options.seed ?? 42,
    mode: bootstrapOptions.mode,
    blockSize: bootstrapOptions.blockSize,
    minTrades: bootstrapOptions.minTrades,
  }, { isCancelled, yieldControl, onProgress });
  const cost = await costSensitivityAsync({
    bars, values, config, baseOptions: { ...baseOptions, includeDetails: false },
    frozen, grid: options.costGrid || {}, params: frozenParams,
  }, { isCancelled, yieldControl, onProgress });
  const perturbation = await parameterPerturbationAsync({
    bars, values, config, params: frozenParams, baseOptions: { ...baseOptions, includeDetails: false },
    frozen, options: options.perturbation || {},
  }, { isCancelled, yieldControl, onProgress });
  throwIfCancelled(isCancelled);
  return finalizeRobustnessEnvelope({ candidate, config, frozen, options, context, bootstrap, cost, perturbation });
}
