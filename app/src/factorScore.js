// 因子评分：把因子值转成滚动 z-score 信号，按「收盘计算 / 下一根开盘执行」做单品种回测，
// 输出训练集、验证集和全区间指标，以及综合评分。
import { pfContractFor } from './propFirm.js';

const MIN = 60_000;
const YEAR_MIN = 365 * 24 * 60;
const EPS = 1e-12;

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function contractFor(symbol, micro) {
  try {
    return pfContractFor(symbol, micro);
  } catch {
    return { pointValue: 1, fee: 0 };
  }
}

/** 因子值 -> 目标仓位（-1 / 0 / 1），用滚动 lookback 的 z-score 阈值。 */
export function buildSignals(values, { lookback = 60, threshold = 0.5 } = {}) {
  const n = values?.length || 0;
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
    if (std > EPS) {
      const z = (v - mean) / std;
      signals[i] = z > th ? 1 : (z < -th ? -1 : 0);
    }
  }
  return signals;
}

function downsample(values, maxPoints = 600) {
  if (values.length <= maxPoints) return values.slice();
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

function summarizeSlice({ equity, positions, trades, startIndex, endIndex, baseEquity, capital, periodMin }) {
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
  return {
    bars,
    trades: sliceTrades.length,
    net: +net.toFixed(2),
    netPct: +netPct.toFixed(2),
    maxDD: +maxDD.toFixed(2),
    maxDDPct: +maxDDPct.toFixed(4),
    sharpe: +sharpe.toFixed(2),
    profitFactor: +profitFactor.toFixed(2),
    winRate: sliceTrades.length ? +(wins.length / sliceTrades.length).toFixed(3) : 0,
    avgTrade: sliceTrades.length ? +(net / sliceTrades.length).toFixed(2) : 0,
    fees: +fees.toFixed(2),
    exposure: bars ? +(posBars / bars).toFixed(3) : 0,
  };
}

/**
 * 运行因子回测。
 * @param {Array} bars OHLCV bars（升序）
 * @param {Array|Float64Array} values 因子值，与 bars 等长
 * @param {object} options
 */
export function analyzeFactor(bars, values, options = {}) {
  const list = Array.isArray(bars) ? bars : [];
  const n = list.length;
  if (n < 40) return { ok: false, error: '数据太少（至少需要 40 根 K 线）' };
  if (!values || values.length !== n) return { ok: false, error: '因子值长度与 K 线不一致' };
  const capital = Number.isFinite(Number(options.capital)) && Number(options.capital) > 0 ? Number(options.capital) : 100000;
  const symbol = String(options.symbol || 'ES').toUpperCase();
  const micro = !!options.micro;
  const contract = contractFor(symbol, micro);
  const pointValue = Number.isFinite(Number(options.pointValue)) ? Number(options.pointValue) : contract.pointValue;
  const fee = Number.isFinite(Number(options.fee)) && Number(options.fee) >= 0 ? Number(options.fee) : contract.fee;
  const slippage = Number.isFinite(Number(options.slippage)) && Number(options.slippage) >= 0 ? Number(options.slippage) : 0;
  const costPerSide = fee + slippage * pointValue;
  const periodMin = Math.max(1, Number(options.periodMin) || 15);
  const ratio = Number.isFinite(Number(options.trainRatio)) ? clamp(Number(options.trainRatio), 0.5, 0.9) : 0.7;
  const lookback = Math.max(5, Number(options.lookback) || 60);
  const warmup = Math.max(0, Number(options.warmup) || 0);
  const includeDetails = options.includeDetails !== false;
  const startIndex = Math.min(n - 1, Math.max(1, warmup + lookback));
  if (n - startIndex < 30) return { ok: false, error: 'warmup 后数据太少，请缩短周期或扩大时间范围' };

  const signals = buildSignals(values, { lookback, threshold: options.threshold ?? 0.5 });
  const equity = new Float64Array(n);
  const positions = new Int8Array(n);
  const trades = [];
  let realizedNet = 0;
  let totalFees = 0;
  let pos = 0;
  let entryPrice = 0;
  let entryIndex = -1;
  let entryCost = 0;

  const closePosition = (price, index) => {
    if (!pos) return;
    const gross = (price - entryPrice) * pointValue * pos;
    const exitCost = costPerSide;
    realizedNet += gross - exitCost;
    totalFees += exitCost;
    const pnl = gross - entryCost - exitCost;
    trades.push({
      side: pos > 0 ? 'long' : 'short',
      qty: 1,
      entryIndex,
      exitIndex: index,
      entryTime: list[entryIndex]?.timestamp ?? null,
      exitTime: list[index]?.timestamp ?? null,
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

  for (let i = startIndex; i < n; i++) {
    const bar = list[i];
    const open = Number(bar?.open);
    const close = Number(bar?.close);
    if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0 || close <= 0) {
      equity[i] = i > startIndex ? equity[i - 1] : capital;
      positions[i] = pos;
      continue;
    }
    const desired = signals[i - 1] || 0;
    if (desired !== pos) {
      if (pos !== 0) closePosition(open, i);
      if (desired !== 0) {
        pos = desired;
        entryPrice = open;
        entryIndex = i;
        entryCost = costPerSide;
        realizedNet -= entryCost;
        totalFees += entryCost;
      }
    }
    positions[i] = pos;
    const unrealized = pos !== 0 ? (close - entryPrice) * pointValue * pos : 0;
    equity[i] = capital + realizedNet + unrealized;
  }
  if (pos !== 0) {
    const last = list[n - 1];
    closePosition(Number(last.close), n - 1);
    equity[n - 1] = capital + realizedNet;
  }
  // 补齐 startIndex 之前的曲线（保持与 bars 对齐）
  for (let i = 0; i < startIndex; i++) equity[i] = capital;

  const split = Math.max(startIndex + 15, Math.min(n - 15, startIndex + Math.floor((n - startIndex) * ratio)));
  const full = summarizeSlice({ equity, positions, trades, startIndex, endIndex: n - 1, baseEquity: capital, capital, periodMin });
  const train = summarizeSlice({ equity, positions, trades, startIndex, endIndex: split - 1, baseEquity: capital, capital, periodMin });
  const validBase = split > 0 ? equity[split - 1] : capital;
  const valid = summarizeSlice({ equity, positions, trades, startIndex: split, endIndex: n - 1, baseEquity: validBase, capital, periodMin });
  if (!full || !train || !valid) return { ok: false, error: '无法切分训练集/验证集' };

  // Walk-forward：把验证区间再切成 1–3 段，检查收益是否只来自单一段。
  const validLength = n - split;
  const foldCount = validLength >= 120 ? 3 : (validLength >= 40 ? 2 : 1);
  const folds = [];
  const foldSize = Math.max(1, Math.floor(validLength / foldCount));
  for (let f = 0; f < foldCount; f++) {
    const fStart = split + f * foldSize;
    const fEnd = f === foldCount - 1 ? n - 1 : Math.min(n - 1, fStart + foldSize - 1);
    if (fEnd < fStart) continue;
    const fBase = fStart > 0 ? equity[fStart - 1] : capital;
    const fm = summarizeSlice({ equity, positions, trades, startIndex: fStart, endIndex: fEnd, baseEquity: fBase, capital, periodMin });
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
    walkForward,
    splitIndex: split,
    startIndex,
    bars: n,
    fees: +totalFees.toFixed(2),
    contract: { symbol, micro, pointValue, fee, slippage, costPerSide },
    params: { capital, periodMin, lookback, threshold: options.threshold ?? 0.5, trainRatio: ratio, warmup, pf: !!options.pf, pfRules: false },
  };
  if (includeDetails) metrics.trades = trades;
  const scored = scoreMetrics(metrics, options);
  const result = {
    ok: true,
    metrics,
    score: scored.score,
    passed: scored.passed,
    reasons: scored.reasons,
  };
  if (!includeDetails) return result;
  const curve = downsample(Array.from(equity));
  return {
    ...result,
    curve,
    signals,
    positions,
    trades,
    equity,
  };
}

export function scoreMetrics(metrics, options = {}) {
  const minTrades = Math.max(1, Number(options.minTrades) || 10);
  const minValidTrades = Math.max(1, Math.floor(minTrades * 0.25));
  const maxDDPct = Number.isFinite(Number(options.maxDDPct)) ? Number(options.maxDDPct) : 0.5;
  const full = metrics?.full || {};
  const train = metrics?.train || {};
  const valid = metrics?.valid || {};
  const reasons = [];
  if ((full.trades || 0) < minTrades) reasons.push(`交易次数不足（${full.trades || 0} < ${minTrades}）`);
  if ((valid.trades || 0) < minValidTrades) reasons.push(`验证集交易不足（${valid.trades || 0} < ${minValidTrades}）`);
  if ((full.maxDDPct || 0) > maxDDPct) reasons.push(`最大回撤过大（${((full.maxDDPct || 0) * 100).toFixed(1)}%）`);
  if ((valid.net || 0) <= 0) reasons.push('验证集未盈利');
  const wf = metrics?.walkForward || {};
  if ((wf.foldCount || 0) >= 2 && wf.positiveFolds === 0) reasons.push('验证折全部未盈利');
  const pf = Number.isFinite(full.profitFactor) ? full.profitFactor : 0;
  const wfAvg = Number.isFinite(wf.avgNetPct) ? wf.avgNetPct : (valid.netPct || 0);
  const positiveRatio = wf.foldCount ? (wf.positiveFolds || 0) / wf.foldCount : 1;
  const raw = (valid.netPct || 0) * 0.45 + wfAvg * 0.25 + (train.netPct || 0) * 0.3
    - (full.maxDDPct || 0) * 100 * 0.8
    + clamp(Number(full.sharpe) || 0, -3, 5) * 0.5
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
    curve: result.curve,
  };
}
