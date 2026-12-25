// 因子评分：把因子值转成滚动 z-score 信号，按「收盘计算 / 下一根开盘执行」做单品种回测。
// 语义约定（与 factorPine.js 对齐）：
//   · 成交价按合约 tickSize 取整；
//   · 训练 / 验证 / 独立测试三段切分；
//   · 搜索评分只看训练段，独立测试段只在冻结后评估；
//   · 期末不强制平仓，分别输出已实现、浮动与最终权益。
import { pfContractFor } from './propFirm.js';
import { FACTOR_ENGINE_VERSION } from './factorVersion.js';
import { MAX_FORMULA_LEN, maxExpressionWarmup } from './factorVocab.js';
import { normalizeParamSearch, maxLookbackForConfig } from './factorParams.js';
import { createBarAccess } from './factorBars.js';
import { t as tr } from './i18n.js';

const EPS = 1e-12;
const SIGMA_EPS = 1e-9;

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function contractFor(symbol, micro) {
  try {
    return pfContractFor(symbol, micro);
  } catch {
    return { pointValue: 1, fee: 0, tickSize: 0 };
  }
}

/** 实验级共同预热期：由启用特征、允许算子和最大公式长度共同决定，所有候选与 Pine 导出共用。 */
export function experimentWarmupForConfig(config = {}) {
  return maxExpressionWarmup({
    features: config.features,
    operators: config.operators,
    maxLen: config.maxLen,
  });
}

/** 实验级固定切分起点：由启用特征/算子/最大长度以及参数寻优中的最大 lookback 决定。 */
export function splitStartForConfig(config = {}) {
  return Math.max(1, experimentWarmupForConfig(config) + maxLookbackForConfig(config));
}

/** 新版本实验持久化的公式执行配置与有效起点，用于历史复现和版本审计。 */
export function experimentExecutionMeta(config = {}) {
  const lookback = maxLookbackForConfig(config);
  const threshold = Number.isFinite(Number(config.threshold)) ? Number(config.threshold) : 0.5;
  const trainRatio = Number.isFinite(Number(config.trainRatio)) ? Number(config.trainRatio) : 0.6;
  const validRatio = Number.isFinite(Number(config.validRatio)) ? Number(config.validRatio) : 0.2;
  const maxLen = Math.max(2, Math.min(MAX_FORMULA_LEN, Math.floor(Number(config.maxLen) || MAX_FORMULA_LEN)));
  let paramSearch = null;
  try { paramSearch = normalizeParamSearch(config.paramSearch); } catch { paramSearch = null; }
  return {
    engine: FACTOR_ENGINE_VERSION,
    warmup: experimentWarmupForConfig(config),
    splitStartIndex: splitStartForConfig(config),
    lookback,
    threshold,
    trainRatio,
    validRatio,
    maxLen,
    features: Array.isArray(config.features) ? config.features.slice() : [],
    operators: Array.isArray(config.operators) ? config.operators.slice() : [],
    paramSearch,
    runMode: config.runMode === 'walkforward' ? 'walkforward' : 'single',
  };
}

export function roundToTick(value, tickSize) {
  const price = Number(value);
  const tick = Number(tickSize);
  if (!Number.isFinite(price) || !(tick > 0)) return price;
  return Number((Math.round(price / tick) * tick).toFixed(10));
}

/** 因子值 -> 目标仓位（-1 / 0 / 1），用滚动 lookback 的 z-score 阈值。 */
export function buildSignals(values, { lookback = 60, threshold = 0.5, length = null } = {}) {
  const total = values?.length || 0;
  const limit = length != null && Number.isFinite(Number(length))
    ? Math.max(0, Math.min(total, Math.floor(Number(length))))
    : total;
  const n = limit;
  const signals = new Int8Array(n);
  if (!n) return signals;
  const period = Math.max(5, Math.floor(Number(lookback) || 60));
  const th = Math.max(0, Number(threshold) || 0);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = Number.isFinite(values[i]) ? values[i] : 0;
    sum += v;
    sumSq += v * v;
    if (i >= period) {
      const old = Number.isFinite(values[i - period]) ? values[i - period] : 0;
      sum -= old;
      sumSq -= old * old;
    }
    if (i < period - 1) continue;
    const mean = sum / period;
    const std = Math.sqrt(Math.max(0, sumSq / period - mean * mean));
    if (std > SIGMA_EPS) {
      const z = (v - mean) / std;
      signals[i] = z > th ? 1 : (z < -th ? -1 : 0);
    }
  }
  return signals;
}

function downsample(values, maxPoints = 600) {
  if (values.length <= maxPoints) return Array.from(values);
  const out = [];
  const step = (values.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) out.push(values[Math.round(i * step)]);
  return out;
}

function maxDrawdown(equity, from, to, base) {
  let peak = base;
  let maxDD = 0;
  let maxDDPct = 0;
  for (let i = from; i <= to; i++) {
    const v = equity[i];
    if (v > peak) peak = v;
    const dd = peak - v;
    if (dd > maxDD) maxDD = dd;
    if (peak > 0) maxDDPct = Math.max(maxDDPct, dd / peak);
  }
  return { maxDD, maxDDPct };
}

function summarizeSlice({ equity, positions, trades, startIndex, endIndex, baseEquity, capital, periodMin, openAtEnd = null }) {
  if (!(endIndex >= startIndex)) return null;
  const net = equity[endIndex] - baseEquity;
  const netPct = baseEquity > 0 ? (net / baseEquity) * 100 : 0;
  const { maxDD, maxDDPct } = maxDrawdown(equity, startIndex, endIndex, Math.max(baseEquity, equity[startIndex] ?? baseEquity));
  const sliceTrades = trades.filter(t => t.exitIndex >= startIndex && t.exitIndex <= endIndex);
  const wins = sliceTrades.filter(t => t.pnl > 0);
  const losses = sliceTrades.filter(t => t.pnl < 0);
  const grossProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 99 : 0);
  const fees = sliceTrades.reduce((sum, t) => sum + (t.fees || 0), 0);
  const netRealized = sliceTrades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0);
  let posBars = 0;
  let bars = 0;
  for (let i = startIndex; i <= endIndex; i++) {
    bars++;
    if (positions[i] !== 0) posBars++;
  }
  const rets = [];
  for (let i = startIndex; i <= endIndex; i++) {
    const prev = i > 0 ? equity[i - 1] : baseEquity;
    if (prev > EPS) rets.push((equity[i] - prev) / prev);
  }
  const meanRet = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const varRet = rets.length ? rets.reduce((a, r) => a + (r - meanRet) * (r - meanRet), 0) / rets.length : 0;
  const stdRet = Math.sqrt(Math.max(0, varRet));
  const ann = Math.sqrt(252 * (1440 / Math.max(1, periodMin)));
  const sharpe = stdRet > EPS ? (meanRet / stdRet) * ann : 0;
  const openPositionAtEnd = positions[endIndex] !== 0 && openAtEnd ? openAtEnd : null;
  return {
    bars,
    trades: sliceTrades.length,
    net: +net.toFixed(2),
    netPct: +netPct.toFixed(2),
    netRealized: +netRealized.toFixed(2),
    netUnrealized: +(net - netRealized).toFixed(2),
    finalEquity: +Number(equity[endIndex]).toFixed(2),
    maxDD: +maxDD.toFixed(2),
    maxDDPct: +maxDDPct.toFixed(4),
    sharpe: +sharpe.toFixed(2),
    profitFactor: +profitFactor.toFixed(2),
    winRate: sliceTrades.length ? +(wins.length / sliceTrades.length).toFixed(3) : 0,
    // 均笔盈亏只基于已平仓交易的已实现净 PnL，不混入期末未平仓浮盈亏。
    avgTrade: sliceTrades.length ? +(netRealized / sliceTrades.length).toFixed(2) : 0,
    fees: +fees.toFixed(2),
    exposure: bars ? +(posBars / bars).toFixed(3) : 0,
    openPositionAtEnd,
  };
}

/** 计算训练 / 验证 / 独立测试三段边界（闭区间下标）。 */
export function computeSplits({ length, startIndex, endIndex = null, trainRatio, validRatio, segments = null }) {
  const start = Math.max(1, Math.floor(Number(startIndex) || 1));
  const end = Math.min(length - 1, endIndex != null && Number.isFinite(Number(endIndex)) ? Math.floor(Number(endIndex)) : length - 1);
  if (!(end >= start)) return null;
  if (segments && typeof segments === 'object') {
    const pick = (value, fallback) => (Number.isFinite(Number(value)) ? Math.floor(Number(value)) : fallback);
    const trainStart = Math.max(start, pick(segments.trainStart, start));
    const trainEnd = Math.min(end, pick(segments.trainEnd, Math.floor((start + end) / 2)));
    if (trainEnd < trainStart) return null;
    const validStart = Math.max(trainEnd + 1, pick(segments.validStart, trainEnd + 1));
    const validEndRaw = Number.isFinite(Number(segments.validEnd)) ? Math.floor(Number(segments.validEnd)) : validStart - 1;
    const validEnd = Math.min(end, Math.max(trainEnd, validEndRaw));
    const validStartFinal = validEnd >= validStart ? validStart : validEnd + 1;
    const testStart = Math.max(trainEnd + 1, Number.isFinite(Number(segments.testStart)) ? Math.floor(Number(segments.testStart)) : validEnd + 1);
    const testEndRaw = Number.isFinite(Number(segments.testEnd)) ? Math.floor(Number(segments.testEnd)) : end;
    const testEnd = Math.min(end, Math.max(testStart - 1, testEndRaw));
    return {
      startIndex: start,
      endIndex: end,
      trainStart,
      trainEnd,
      validStart: validStartFinal,
      validEnd: validEnd >= validStartFinal ? validEnd : validStartFinal - 1,
      testStart,
      testEnd,
      usableBars: end - start + 1,
    };
  }
  const usable = end - start + 1;
  let tr = clamp(Number.isFinite(Number(trainRatio)) ? Number(trainRatio) : 0.6, 0.35, 0.9);
  let vr = clamp(Number.isFinite(Number(validRatio)) ? Number(validRatio) : 0.2, 0.02, 0.45);
  if (tr + vr > 0.96) vr = Math.max(0.02, 0.96 - tr);
  let trainLen = Math.floor(usable * tr);
  let validLen = Math.floor(usable * vr);
  trainLen = Math.max(1, Math.min(usable - 2, trainLen));
  validLen = Math.max(1, Math.min(usable - trainLen - 1, validLen));
  if (usable >= 3 && trainLen + validLen >= usable) validLen = Math.max(1, usable - trainLen - 1);
  return {
    startIndex: start,
    endIndex: end,
    trainStart: start,
    trainEnd: start + trainLen - 1,
    validStart: start + trainLen,
    validEnd: start + trainLen + validLen - 1,
    testStart: start + trainLen + validLen,
    testEnd: end,
    usableBars: usable,
  };
}

/**
 * 运行因子回测。
 * @param {Array} bars OHLCV bars（升序）
 * @param {Array|Float64Array} values 因子值，与 bars 等长
 * @param {object} options
 */
export function analyzeFactor(bars, values, options = {}) {
  const access = createBarAccess(bars);
  const n = access.length;
  const timeAt = index => {
    const ts = access.timestamp(index);
    return Number.isFinite(ts) ? ts : null;
  };
  if (n < 40) return { ok: false, error: tr('factorScore.err.tooFewBars') };
  if (!values || values.length !== n) return { ok: false, error: tr('factorScore.err.valueLength') };
  const capital = Number.isFinite(Number(options.capital)) && Number(options.capital) > 0 ? Number(options.capital) : 100000;
  const symbol = String(options.symbol || 'ES').toUpperCase();
  const micro = !!options.micro;
  const contract = contractFor(symbol, micro);
  const pointValue = Number.isFinite(Number(options.pointValue)) ? Number(options.pointValue) : contract.pointValue;
  const fee = Number.isFinite(Number(options.fee)) && Number(options.fee) >= 0 ? Number(options.fee) : contract.fee;
  const slippage = Number.isFinite(Number(options.slippage)) && Number(options.slippage) >= 0 ? Number(options.slippage) : 0;
  const tickSize = Number.isFinite(Number(options.tickSize)) && Number(options.tickSize) >= 0
    ? Number(options.tickSize) : Number(contract.tickSize) || 0;
  const costPerSide = fee + slippage * pointValue;
  const periodMin = Math.max(1, Number(options.periodMin) || 15);
  const ratio = clamp(Number.isFinite(Number(options.trainRatio)) ? Number(options.trainRatio) : 0.6, 0.35, 0.9);
  const validRatio = Number.isFinite(Number(options.validRatio)) ? Number(options.validRatio) : 0.2;
  const lookback = Math.max(5, Number(options.lookback) || 60);
  const warmup = Math.max(0, Number(options.warmup) || 0);
  const includeDetails = options.includeDetails !== false;
  const includeTest = options.evaluateTest !== false && options.flat !== true;
  const startIndex = Math.max(1, warmup + lookback);
  const splitStart = options.splitStartIndex != null && Number.isFinite(Number(options.splitStartIndex))
    ? Math.max(1, Math.floor(Number(options.splitStartIndex)))
    : startIndex;
  const loopEnd = Math.min(n - 1, Number.isFinite(Number(options.loopEnd)) ? Math.max(0, Math.floor(Number(options.loopEnd))) : n - 1);
  let loopStart = Math.max(startIndex, Number.isFinite(Number(options.loopStart)) ? Math.max(0, Math.floor(Number(options.loopStart))) : splitStart);
  if (loopStart > loopEnd) return { ok: false, error: tr('factorScore.err.tooFewAfterWarmup') };
  const flat = options.flat === true;

  const splits = flat ? null : computeSplits({
    length: n,
    startIndex: options.segments ? loopStart : splitStart,
    endIndex: loopEnd,
    trainRatio: ratio,
    validRatio,
    segments: options.segments || null,
  });
  if (!flat && !splits) return { ok: false, error: tr('factorScore.err.splitFailed') };
  const processEnd = flat ? loopEnd : (includeTest ? loopEnd : Math.min(loopEnd, splits.validEnd));
  if (processEnd < loopStart) return { ok: false, error: tr('factorScore.err.trainRangeShort') };

  // 未冻结（evaluateTest:false）时，可见信号/持仓/权益严格截止到 processEnd，
  // 不读取也不返回测试段数据；冻结后才扩展到完整评估区间。
  const visibleLength = processEnd + 1;
  const signals = buildSignals(values, { lookback, threshold: options.threshold ?? 0.5, length: visibleLength });
  const equity = new Float64Array(visibleLength);
  equity.fill(capital);
  const positions = new Int8Array(visibleLength);
  const trades = [];
  let realizedClosed = 0;
  let totalFees = 0;
  let pos = 0;
  let entryPrice = 0;
  let entryIndex = -1;
  let entryCost = 0;
  let openPosition = null;

  const closePosition = (price, index) => {
    if (!pos) return;
    const gross = (price - entryPrice) * pointValue * pos;
    const exitCost = costPerSide;
    realizedClosed += gross - entryCost - exitCost;
    totalFees += exitCost;
    const pnl = gross - entryCost - exitCost;
    trades.push({
      side: pos > 0 ? 'long' : 'short',
      qty: 1,
      entryIndex,
      exitIndex: index,
      entryTime: timeAt(entryIndex),
      exitTime: timeAt(index),
      entryPrice,
      exitPrice: price,
      pnl: +pnl.toFixed(2),
      fees: +(entryCost + exitCost).toFixed(2),
    });
    pos = 0;
    entryPrice = 0;
    entryIndex = -1;
    entryCost = 0;
  };

  for (let i = loopStart; i <= processEnd; i++) {
    const rawOpen = access.open(i);
    const rawClose = access.close(i);
    if (!Number.isFinite(rawOpen) || !Number.isFinite(rawClose) || rawOpen <= 0 || rawClose <= 0) {
      equity[i] = i > loopStart ? equity[i - 1] : capital;
      positions[i] = pos;
      continue;
    }
    const open = roundToTick(rawOpen, tickSize);
    const close = rawClose;
    const desired = signals[i - 1] || 0;
    if (desired !== pos) {
      if (pos !== 0) closePosition(open, i);
      if (desired !== 0) {
        pos = desired;
        entryPrice = open;
        entryIndex = i;
        entryCost = costPerSide;
        totalFees += entryCost;
      }
    }
    positions[i] = pos;
    const unrealized = pos !== 0 ? (close - entryPrice) * pointValue * pos - entryCost : 0;
    equity[i] = capital + realizedClosed + unrealized;
  }

  if (pos !== 0) {
    const lastClose = access.close(processEnd);
    if (options.closeAtEnd === true && Number.isFinite(lastClose) && lastClose > 0) {
      // 显式窗口/期末平仓选项：按最后一根收盘平仓，用于滚动验证的窗口边界。
      closePosition(roundToTick(lastClose, tickSize), processEnd);
      equity[processEnd] = capital + realizedClosed;
    } else {
      openPosition = {
        side: pos > 0 ? 'long' : 'short',
        qty: 1,
        entryIndex,
        entryTime: timeAt(entryIndex),
        entryPrice,
        markPrice: Number.isFinite(lastClose) ? lastClose : entryPrice,
        entryCost: +entryCost.toFixed(2),
        unrealized: +((Number.isFinite(lastClose) ? (lastClose - entryPrice) * pointValue * pos : 0) - entryCost).toFixed(2),
      };
    }
  }

  const summarize = (startIdx, endIdx, baseEquity, openAtEnd) => summarizeSlice({
    equity, positions, trades, startIndex: startIdx, endIndex: endIdx, baseEquity, capital, periodMin,
    openAtEnd: endIdx === processEnd ? openAtEnd : null,
  });

  const full = summarize(loopStart, processEnd, capital, openPosition);
  if (!full) return { ok: false, error: tr('factorScore.err.statsFailed') };

  if (flat) {
    const metrics = {
      full,
      split: null,
      startIndex: loopStart,
      endIndex: processEnd,
      bars: n,
      evaluatedBars: processEnd - loopStart + 1,
      fees: +totalFees.toFixed(2),
      contract: { symbol, micro, pointValue, fee, slippage, tickSize, costPerSide },
      params: {
        capital, periodMin, lookback, threshold: options.threshold ?? 0.5, trainRatio: ratio,
        validRatio, warmup, pf: !!options.pf, pfRules: false, engine: FACTOR_ENGINE_VERSION,
      },
    };
    const result = { ok: true, metrics, score: 0, passed: true, reasons: [] };
    if (includeDetails) {
      return {
        ...result,
        curve: downsample(equity),
        signals, positions, trades, equity,
        openPosition,
        visibleEndIndex: processEnd,
      };
    }
    return result;
  }

  const train = summarize(splits.trainStart, splits.trainEnd, capital, null);
  const validBase = splits.validStart > 0 ? equity[splits.validStart - 1] : capital;
  const valid = splits.validEnd >= splits.validStart
    ? summarize(splits.validStart, splits.validEnd, validBase, null) : null;
  const test = includeTest && splits.testStart <= processEnd
    ? summarize(splits.testStart, Math.min(processEnd, splits.testEnd), splits.testStart > 0 ? equity[splits.testStart - 1] : capital, openPosition)
    : null;
  if (!train || !valid) return { ok: false, error: tr('factorScore.err.splitFailed') };

  // 验证区间分段统计仅用于展示稳定性，不参与搜索适应度。
  const validLength = splits.validEnd - splits.validStart + 1;
  const foldCount = validLength >= 120 ? 3 : (validLength >= 40 ? 2 : 1);
  const folds = [];
  const foldSize = Math.max(1, Math.floor(validLength / foldCount));
  for (let f = 0; f < foldCount; f++) {
    const fStart = splits.validStart + f * foldSize;
    const fEnd = f === foldCount - 1 ? splits.validEnd : Math.min(splits.validEnd, fStart + foldSize - 1);
    if (fEnd < fStart) continue;
    const fBase = fStart > 0 ? equity[fStart - 1] : capital;
    const fm = summarize(fStart, fEnd, fBase, null);
    if (fm) folds.push(fm);
  }
  const foldNets = folds.map(fold => fold.netPct);
  const walkForward = {
    foldCount: folds.length,
    positiveFolds: folds.filter(fold => fold.netPct > 0).length,
    avgNetPct: folds.length ? +(foldNets.reduce((sum, value) => sum + value, 0) / folds.length).toFixed(2) : 0,
    minNetPct: folds.length ? +Math.min(...foldNets).toFixed(2) : 0,
    foldMetrics: folds.map(fold => ({ netPct: fold.netPct, maxDDPct: fold.maxDDPct, trades: fold.trades })),
  };

  const metrics = {
    full,
    train,
    valid,
    test,
    walkForward,
    split: { ...splits },
    splitIndex: splits.validStart,
    startIndex: loopStart,
    endIndex: processEnd,
    bars: n,
    evaluatedBars: processEnd - loopStart + 1,
    fees: +totalFees.toFixed(2),
    contract: { symbol, micro, pointValue, fee, slippage, tickSize, costPerSide },
    params: {
      capital, periodMin, lookback, threshold: options.threshold ?? 0.5, trainRatio: ratio,
      validRatio, warmup, pf: !!options.pf, pfRules: false, engine: FACTOR_ENGINE_VERSION,
    },
  };
  const scored = scoreMetrics(metrics, options);
  const validation = scoreValidationMetrics(metrics, options);
  const result = {
    ok: true,
    metrics,
    score: scored.score,
    passed: scored.passed,
    reasons: scored.reasons,
    validation,
  };
  if (includeDetails) {
    const curve = downsample(equity);
    return {
      ...result,
      curve,
      signals,
      positions,
      trades,
      equity,
      openPosition,
      visibleEndIndex: processEnd,
    };
  }
  return result;
}

/** 搜索适应度：只使用训练段，验证/测试数据不得影响公式生成。 */
export function scoreMetrics(metrics, options = {}) {
  const minTrades = Math.max(1, Number(options.minTrades) || 10);
  const maxDDPct = Number.isFinite(Number(options.maxDDPct)) ? Number(options.maxDDPct) : 0.5;
  const train = metrics?.train || {};
  const reasons = [];
  if ((train.trades || 0) < minTrades) reasons.push(tr('factorScore.reason.trainTrades', { actual: train.trades || 0, min: minTrades }));
  if ((train.maxDDPct || 0) > maxDDPct) reasons.push(tr('factorScore.reason.trainDrawdown', { pct: ((train.maxDDPct || 0) * 100).toFixed(1) }));
  if ((train.net || 0) <= 0) reasons.push(tr('factorScore.reason.trainUnprofitable'));
  const pf = Number.isFinite(train.profitFactor) ? train.profitFactor : 0;
  const raw = (train.netPct || 0) * 0.55
    - (train.maxDDPct || 0) * 100 * 0.8
    + clamp(Number(train.sharpe) || 0, -3, 5) * 0.5
    + clamp(Math.log(Math.max(0.01, pf)), -2, 3) * 1.0;
  const passed = reasons.length === 0;
  const score = passed ? raw : raw - 100;
  return { score: +score.toFixed(2), passed, reasons };
}

/** 验证段有限次数筛选分数：只用于搜索结束后的候选筛选，不反馈给遗传迭代。 */
export function scoreValidationMetrics(metrics, options = {}) {
  const minTrades = Math.max(1, Number(options.minTrades) || 10);
  const minValidTrades = Math.max(1, Math.floor(minTrades * 0.25));
  const maxDDPct = Number.isFinite(Number(options.maxDDPct)) ? Number(options.maxDDPct) : 0.5;
  const valid = metrics?.valid || {};
  const reasons = [];
  if ((valid.trades || 0) < minValidTrades) reasons.push(tr('factorScore.reason.validTrades', { actual: valid.trades || 0, min: minValidTrades }));
  if ((valid.maxDDPct || 0) > maxDDPct) reasons.push(tr('factorScore.reason.validDrawdown', { pct: ((valid.maxDDPct || 0) * 100).toFixed(1) }));
  if ((valid.net || 0) <= 0) reasons.push(tr('factorScore.reason.validUnprofitable'));
  const pf = Number.isFinite(valid.profitFactor) ? valid.profitFactor : 0;
  const wf = metrics?.walkForward || {};
  const positiveRatio = wf.foldCount ? (wf.positiveFolds || 0) / wf.foldCount : 1;
  const raw = (valid.netPct || 0) * 0.45 + (metrics?.train?.netPct || 0) * 0.15
    - (valid.maxDDPct || 0) * 100 * 0.8
    + clamp(Number(valid.sharpe) || 0, -3, 5) * 0.5
    + clamp(Math.log(Math.max(0.01, pf)), -2, 3) * 1.0
    - (1 - positiveRatio) * 3;
  const passed = reasons.length === 0;
  const score = passed ? raw : raw - 100;
  return { score: +score.toFixed(2), passed, reasons };
}

export function scoreFactor(bars, values, options = {}) {
  const result = analyzeFactor(bars, values, options);
  if (!result.ok) return result;
  return {
    ok: true,
    score: result.score,
    passed: result.passed,
    reasons: result.reasons,
    metrics: result.metrics,
    validation: result.validation,
    curve: result.curve,
  };
}
