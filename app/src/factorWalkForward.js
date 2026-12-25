import { t as tr } from './i18n.js';
// 真实 Walk-forward：每个滚动窗口重新搜索、在窗口内验证筛选、冻结公式，再在后续独立测试窗评估。
// 输出拼接后的样本外权益与交易；窗口边界默认按最后一根收盘平仓，避免跨窗口持仓归属不清。
import { runFactorSearch } from './factorSearch.js';
import { executeTokens } from './factorVm.js';
import { analyzeFactor, experimentWarmupForConfig } from './factorScore.js';
import { maxLookbackForConfig } from './factorParams.js';
import { validateTokens } from './factorVocab.js';
import { downsampleCurve } from './factorVersion.js';
import { createBarAccess, sliceBars, sliceFeatureMatrix } from './factorBars.js';

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function maxDrawdown(equity) {
  let peak = equity[0] ?? 0;
  let maxDD = 0;
  let maxDDPct = 0;
  for (let i = 0; i < equity.length; i++) {
    const v = equity[i];
    if (v > peak) peak = v;
    const dd = peak - v;
    if (dd > maxDD) maxDD = dd;
    if (peak > 0) maxDDPct = Math.max(maxDDPct, dd / peak);
  }
  return { maxDD, maxDDPct };
}

export function buildWalkForwardWindows({ length, warmupStart, trainBars, testBars, stepBars }) {
  const windows = [];
  const train = Math.max(20, Math.floor(Number(trainBars) || 300));
  const test = Math.max(5, Math.floor(Number(testBars) || 100));
  const step = Math.max(1, Math.floor(Number(stepBars) || test));
  if (step < test) throw new Error(tr('factorWF.err.stepTooSmall'));
  const first = Math.max(1, Math.floor(Number(warmupStart) || 1));
  for (let start = first; ; start += step) {
    const trainEnd = start + train - 1;
    const testStart = trainEnd + 1;
    const testEnd = testStart + test - 1;
    if (testEnd >= length) break;
    windows.push({ trainStart: start, trainEnd, testStart, testEnd });
  }
  return windows;
}

export function pickWalkForwardCandidate(candidates = [], { strict = true } = {}) {
  if (!candidates.length) return null;
  const both = candidates.filter(item => item.passed && item.validPassed);
  let pool = both;
  if (!strict && !pool.length) {
    const trainPassed = candidates.filter(item => item.passed);
    pool = trainPassed.length ? trainPassed : candidates;
  }
  if (!pool.length) return null;
  return pool.slice().sort((a, b) => {
    const diff = (Number(b.screenScore) || 0) - (Number(a.screenScore) || 0);
    if (diff) return diff;
    const s = (Number(b.score) || 0) - (Number(a.score) || 0);
    if (s) return s;
    return (Number(b.metrics?.train?.net) || 0) - (Number(a.metrics?.train?.net) || 0);
  })[0];
}

export async function runWalkForward({
  featureMatrix, bars, config = {}, onProgress, isCancelled, yieldControl,
} = {}) {
  if (!featureMatrix?.series || !bars || !(bars.length > 0)) throw new Error(tr('factorWF.err.noData'));
  const barAccess = createBarAccess(bars);
  const timeAt = index => {
    const ts = barAccess.timestamp(index);
    return Number.isFinite(ts) ? ts : null;
  };
  const n = barAccess.length;
  const lookback = Math.max(5, Number(config.lookback) || 60);
  const maxLookback = maxLookbackForConfig(config);
  const experimentWarmup = Math.max(experimentWarmupForConfig(config), Number(featureMatrix.warmup) || 0);
  const minWarmup = Math.max(1, experimentWarmup + maxLookback + 1);
  const warmupStart = Math.max(minWarmup, Number(config.wfWarmupBars) || minWarmup);
  const trainBars = Math.max(20, Math.floor(Number(config.wfTrainBars) || 300));
  const testBars = Math.max(5, Math.floor(Number(config.wfTestBars) || 100));
  const stepBars = Math.max(1, Math.floor(Number(config.wfStepBars) || testBars));
  const testRatio = clamp(Number.isFinite(Number(config.validRatio)) ? Number(config.validRatio) : 0.2, 0.05, 0.45);
  const trainRatio = clamp(Number.isFinite(Number(config.trainRatio)) ? Number(config.trainRatio) : 0.6, 0.35, 0.9);
  const slicePrefix = experimentWarmup + maxLookback;
  const runStarted = performance.now();
  const windows = buildWalkForwardWindows({ length: n, warmupStart, trainBars, testBars, stepBars });
  if (!windows.length) {
    const need = warmupStart + trainBars + testBars;
    throw new Error(tr('factorWF.err.tooShort', { need, n }));
  }

  const totalPerWindow = Math.max(1, Math.floor(Number(config.candidates) || 300));
  const capital = Number.isFinite(Number(config.capital)) && Number(config.capital) > 0 ? Number(config.capital) : 100000;
  const internalValid = clamp(testRatio / Math.max(0.01, trainRatio + testRatio), 0.1, 0.4);
  const results = [];
  const allTrades = [];
  const stitchedEquity = [capital];
  let cumulativeBase = capital;
  let totalEvaluated = 0;
  let cancelled = false;

  for (let wi = 0; wi < windows.length; wi++) {
    if (isCancelled?.()) { cancelled = true; break; }
    const windowStarted = performance.now();
    const win = windows[wi];
    const trainLen = Math.max(1, Math.min(trainBars - 1, Math.floor(trainBars * (1 - internalValid))));
    const validStart = win.trainStart + trainLen;
    const validEnd = win.trainEnd;
    // 只截取当前训练窗口及必要的 lookback + 算子历史前缀，避免每个候选重复扫描完整历史。
    const searchSliceStart = Math.max(0, win.trainStart - slicePrefix);
    const searchShift = searchSliceStart;
    const windowBars = sliceBars(bars, searchSliceStart, win.trainEnd + 1);
    const windowMatrix = sliceFeatureMatrix(featureMatrix, searchSliceStart, win.trainEnd + 1);
    const segments = {
      trainStart: win.trainStart - searchShift,
      trainEnd: validStart - 1 - searchShift,
      validStart: validStart - searchShift,
      validEnd: validEnd - searchShift,
      testStart: win.testStart - searchShift,
      testEnd: win.testEnd - searchShift,
    };
    onProgress?.({
      phase: 'walkforward', window: wi + 1, windowCount: windows.length,
      evaluated: totalEvaluated, total: totalPerWindow * windows.length,
      stage: 'search',
    });
    const search = await runFactorSearch({
      featureMatrix: windowMatrix,
      bars: windowBars,
      config: {
        ...config,
        loopStart: win.trainStart - searchShift,
        loopEnd: win.trainEnd - searchShift,
        splitStartIndex: win.trainStart - searchShift,
        segments,
      },
      isCancelled,
      yieldControl,
      onProgress: progress => {
        onProgress?.({
          phase: 'walkforward', window: wi + 1, windowCount: windows.length,
          evaluated: totalEvaluated + (progress.evaluated || 0),
          total: totalPerWindow * windows.length,
          stage: 'search',
          best: progress.best,
        });
      },
    });
    totalEvaluated += search.stats?.evaluated || 0;
    if (isCancelled?.()) { cancelled = true; break; }
    const frozen = pickWalkForwardCandidate(search.candidates);
    if (!frozen) {
      results.push({
        index: wi + 1, trainStart: win.trainStart, trainEnd: win.trainEnd,
        validStart, validEnd, testStart: win.testStart, testEnd: win.testEnd,
        searchSliceStart, searchSliceBars: windowBars.length,
        frozen: null, metrics: null,
        status: 'no_candidate',
        error: tr('factorWF.noCandidate'),
        elapsedMs: Math.round(performance.now() - windowStarted),
      });
      continue;
    }
    const check = validateTokens(frozen.tokens, { features: featureMatrix.names, maxLen: config.maxLen });
    if (!check.ok) throw new Error(tr('factorWF.err.invalidFrozen', { window: wi + 1, error: check.error }));
    const testSliceStart = Math.max(0, win.testStart - slicePrefix);
    const testShift = testSliceStart;
    const testBars = sliceBars(bars, testSliceStart, win.testEnd + 1);
    const testMatrix = sliceFeatureMatrix(featureMatrix, testSliceStart, win.testEnd + 1);
    const values = executeTokens(check.tokens, testMatrix.series, testMatrix.length);
    const frozenParams = frozen.params || {};
    const testLookback = Math.max(5, Number(frozenParams.lookback) || lookback);
    const testThreshold = Number.isFinite(Number(frozenParams.threshold))
      ? Number(frozenParams.threshold) : (config.threshold ?? 0.5);
    const testMinTrades = Number.isFinite(Number(frozenParams.minTrades))
      ? Number(frozenParams.minTrades) : config.minTrades;
    const testResult = analyzeFactor(testBars, values, {
      symbol: config.symbol, micro: !!config.micro, capital, periodMin: config.periodMin,
      fee: config.fee, slippage: config.slippage, minTrades: testMinTrades,
      trainRatio, validRatio: testRatio, lookback: testLookback, threshold: testThreshold,
      maxDDPct: config.maxDDPct, tickSize: config.tickSize, pf: !!config.pf,
      warmup: check.warmup, includeDetails: true, flat: true,
      loopStart: win.testStart - testShift, loopEnd: win.testEnd - testShift, closeAtEnd: true,
    });
    if (!testResult?.ok) {
      results.push({
        index: wi + 1, trainStart: win.trainStart, trainEnd: win.trainEnd,
        validStart, validEnd, testStart: win.testStart, testEnd: win.testEnd,
        searchSliceStart, searchSliceBars: windowBars.length,
        testSliceStart, testSliceBars: testBars.length,
        frozen: {
          id: frozen.id, name: frozen.name, expr: frozen.expr, tokens: frozen.tokens,
          params: frozen.params || null,
          score: frozen.score, screenScore: frozen.screenScore, passed: frozen.passed,
          validPassed: frozen.validPassed,
        },
        metrics: null,
        status: 'error',
        error: testResult?.error || tr('factorWF.err.testFailed'),
        elapsedMs: Math.round(performance.now() - windowStarted),
      });
      continue;
    }
    const relStart = win.testStart - testShift;
    const relEnd = win.testEnd - testShift;
    for (let i = relStart; i <= relEnd; i++) {
      stitchedEquity.push(cumulativeBase + (testResult.equity[i] - capital));
    }
    cumulativeBase = stitchedEquity[stitchedEquity.length - 1];
    const trades = (testResult.trades || []).map(trade => ({
      ...trade,
      entryIndex: trade.entryIndex + testShift,
      exitIndex: trade.exitIndex + testShift,
      window: wi + 1,
    }));
    allTrades.push(...trades);
    testResult.metrics.bars = n;
    testResult.metrics.startIndex = win.testStart;
    testResult.metrics.endIndex = win.testEnd;
    results.push({
      index: wi + 1,
      trainStart: win.trainStart,
      trainEnd: win.trainEnd,
      validStart,
      validEnd,
      testStart: win.testStart,
      testEnd: win.testEnd,
      trainFromTs: timeAt(win.trainStart),
      trainToTs: timeAt(win.trainEnd),
      testFromTs: timeAt(win.testStart),
      testToTs: timeAt(win.testEnd),
      searchSliceStart, searchSliceBars: windowBars.length,
      testSliceStart, testSliceBars: testBars.length,
      frozen: {
        id: frozen.id, name: frozen.name, expr: frozen.expr, tokens: frozen.tokens,
        features: frozen.features, params: frozen.params || null,
        score: frozen.score, screenScore: frozen.screenScore,
        passed: frozen.passed, validPassed: frozen.validPassed,
        validReasons: frozen.validReasons,
      },
      metrics: testResult.metrics.full,
      status: 'tested',
      elapsedMs: Math.round(performance.now() - windowStarted),
    });
    onProgress?.({
      phase: 'walkforward', window: wi + 1, windowCount: windows.length,
      evaluated: totalEvaluated, total: totalPerWindow * windows.length,
      stage: 'tested', best: { score: frozen.score, screenScore: frozen.screenScore, expr: frozen.expr },
    });
  }

  const windowsWithMetrics = results.filter(item => item.status === 'tested' && item.metrics);
  const noCandidateWindows = results.filter(item => item.status === 'no_candidate').length;
  const errorWindows = results.filter(item => item.status === 'error').length;
  const skippedWindows = results.length - windowsWithMetrics.length;
  const emptyWindows = windowsWithMetrics.filter(item => (Number(item.metrics.trades) || 0) === 0).length;
  const net = +windowsWithMetrics.reduce((sum, item) => sum + (Number(item.metrics.net) || 0), 0).toFixed(2);
  const wins = allTrades.filter(trade => trade.pnl > 0);
  const losses = allTrades.filter(trade => trade.pnl < 0);
  const grossProfit = wins.reduce((sum, trade) => sum + trade.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 99 : 0);
  const dd = maxDrawdown(stitchedEquity);
  const summary = {
    windows: windows.length,
    totalBars: n,
    elapsedMs: Math.round(performance.now() - runStarted),
    completedWindows: windowsWithMetrics.length,
    qualifiedWindows: windowsWithMetrics.length,
    skippedWindows,
    noCandidateWindows,
    errorWindows,
    emptyWindows,
    positiveWindows: windowsWithMetrics.filter(item => (item.metrics.net || 0) > 0).length,
    trades: allTrades.length,
    net,
    netPct: capital > 0 ? +((net / capital) * 100).toFixed(2) : 0,
    finalEquity: +(capital + net).toFixed(2),
    maxDD: +dd.maxDD.toFixed(2),
    maxDDPct: +dd.maxDDPct.toFixed(4),
    profitFactor: +profitFactor.toFixed(2),
    winRate: allTrades.length ? +(wins.length / allTrades.length).toFixed(3) : 0,
    fees: +allTrades.reduce((sum, trade) => sum + (Number(trade.fees) || 0), 0).toFixed(2),
    avgWindowNetPct: windowsWithMetrics.length
      ? +(windowsWithMetrics.reduce((sum, item) => sum + (Number(item.metrics.netPct) || 0), 0) / windowsWithMetrics.length).toFixed(2)
      : 0,
    minWindowNetPct: windowsWithMetrics.length
      ? +Math.min(...windowsWithMetrics.map(item => Number(item.metrics.netPct) || 0)).toFixed(2)
      : 0,
    rangeStartTs: windowsWithMetrics.length ? timeAt(windowsWithMetrics[0].testStart) : null,
    rangeEndTs: windowsWithMetrics.length ? timeAt(windowsWithMetrics[windowsWithMetrics.length - 1].testEnd) : null,
    curve: downsampleCurve(stitchedEquity, 240),
  };
  return {
    walkForward: {
      windows: results,
      summary,
      trades: allTrades,
      stats: {
        mode: 'walkforward',
        windows: windows.length,
        candidatesPerWindow: totalPerWindow,
        evaluated: totalEvaluated,
        cancelled,
        slicedWindows: true,
        config: {
          warmupStart, trainBars, testBars, stepBars,
          trainRatio, validRatio: testRatio,
          internalValid,
        },
      },
    },
    stats: {
      mode: 'walkforward',
      windows: windows.length,
      evaluated: totalEvaluated,
      candidates: windowsWithMetrics.length,
    },
  };
}
