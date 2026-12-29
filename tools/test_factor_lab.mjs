import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  validateTokens, formatExpr, tokensToName, featureWarmup, maxExpressionWarmup,
  FEATURE_TOKENS, OPERATOR_TOKENS,
} from '../app/src/factorVocab.js';
import { computeFeatureMatrix } from '../app/src/factorFeatures.js';
import { executeTokens } from '../app/src/factorVm.js';
import {
  buildSignals, analyzeFactor, computeSplits, roundToTick,
  experimentExecutionMeta, experimentWarmupForConfig, splitStartForConfig,
} from '../app/src/factorScore.js';
import { runFactorSearch } from '../app/src/factorSearch.js';
import { buildPineSource, featurePineLines } from '../app/src/factorPine.js';
import { buildWalkForwardWindows, pickWalkForwardCandidate, runWalkForward } from '../app/src/factorWalkForward.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();
import {
  buildDataSnapshot, factorVersions, fingerprintBars, profileSignature, sameDataSnapshot, versionsCompatible,
  resolveSnapshotRange, contentFingerprintMatches, captureMinuteSnapshot, sameMinuteSnapshot,
  normalizeMinuteSnapshot, pfProfileIdentityError, pfMinuteVerificationError, fetchVerifiedRecheckBars,
} from '../app/src/factorVersion.js';
import { sanitizeFactorHistory } from '../app/src/factorStore.js';
import { sanitizeFactorHistory as sanitizeImportedHistory } from '../app/src/factorHistorySchema.js';
import { summarizePfExact } from '../app/src/factorPf.js';
import {
  normalizeParamSearch, generateParamCombos, maxLookbackForConfig, paramLabel, defaultParamsFromConfig,
} from '../app/src/factorParams.js';
import { summarizeStrategyRecheck, diffRecheckSummary } from '../app/src/factorRecheck.js';
import { restoreSelections, resolveRestoreProfile, restoredConfigMatches } from '../app/src/factorRestore.js';
import { createBacktestBroker } from '../app/src/pineBacktestBroker.js';
import { evaluateHistoryGuard } from '../app/src/factorHistoryGuard.js';
import {
  shouldUseLongRange, estimateRangeBars, compactToColumnBars, barsToCompact,
  longRangeSnapshot, compactAnalysisPayload, FACTOR_LONG_MAX_BARS,
} from '../app/src/factorLongRange.js';
import { compactMinuteBars, fetchLongMinuteRange, BT_LONG_MAX_BARS } from '../app/src/longBacktest.js';
import { BT_MAX_BARS, fetchStrategyRange } from '../app/src/backtest.js';
import { sliceBars, sliceFeatureMatrix } from '../app/src/factorBars.js';
import { escapeHtml } from '../app/src/html.js';
import { runInThread, preprocessBacktestPine, toPineBars } from '../app/src/pineCore.js';
import { PineTS, Indicator } from '../app/vendor/pinets.backtest.bundle.js';
import {
  resolveVisibleRange, computeAnalysisSplits, evaluateAnalysisFreshness, benjaminiHochberg,
  buildAnalysisEnvelope, twoSidedPValue, describeAnalysisFreshness, mergeAnalysisEntry,
  validCorrelationDuplicateMap,
} from '../app/src/factorAnalysis.js';
import {
  forwardReturns, pearsonCorrelation, spearmanCorrelation, rankValues, neweyWestCorrelationStat,
  computeFactorIc, computeFactorIcAsync, summarizeIcByRange,
} from '../app/src/factorIc.js';
import {
  canonicalSymbol, resolveCrossSymbols, alignCrossSymbolRange, runCrossSymbolValidation,
  summarizeCrossSymbolStability,
} from '../app/src/factorCrossSymbol.js';
import {
  factorValueCorrelation, signalAgreement, equityReturnCorrelation, correlationMatrix,
  pickRepresentative, groupRedundantCandidates, runCorrelationAnalysis, runCorrelationAnalysisAsync,
} from '../app/src/factorCorrelation.js';
import {
  bootstrapTradePnl, costSensitivity, parameterPerturbation, summarizeRobustness, runRobustnessAnalysis,
  runRobustnessAnalysisAsync,
} from '../app/src/factorRobustness.js';

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const r2 = value => Math.round(value / 0.25) * 0.25;

function makeBars(count = 260, stepMs = 15 * 60_000) {
  return Array.from({ length: count }, (_, i) => {
    const base = 100 + Math.sin(i / 12) * 4 + Math.sin(i / 5) * 1.5 + i * 0.02;
    const open = r2(base);
    const close = r2(base + Math.sin(i / 2.5) * 0.5);
    const high = Math.max(open, close, r2(base + 0.8 + (i % 4) * 0.15));
    const low = Math.min(open, close, r2(base - 0.8 - (i % 3) * 0.15));
    return {
      timestamp: Date.UTC(2024, 0, 1) + i * stepMs,
      open, high, low, close, volume: 100 + (i % 12) * 15,
    };
  });
}

function bumpBars(bars, from, to, scale = 1.5) {
  return bars.map((bar, i) => {
    if (i < from || i > to) return bar;
    const bump = value => r2((value - 100) * scale + 100 + Math.sin(i / 3) * 2);
    const open = bump(bar.open);
    const close = bump(bar.close);
    return {
      ...bar, open, close,
      high: Math.max(open, close, bump(bar.high)),
      low: Math.min(open, close, bump(bar.low)),
    };
  });
}

function makeMinuteBars(count = 240, start = Date.UTC(2024, 0, 1, 14, 30)) {
  return Array.from({ length: count }, (_, i) => {
    const base = 100 + Math.sin(i / 7) * 2;
    const open = r2(base);
    const close = r2(base + Math.sin(i / 3) * 0.5);
    return {
      timestamp: start + i * 60_000,
      open, high: Math.max(open, close, r2(base + 0.75)),
      low: Math.min(open, close, r2(base - 0.75)), close, volume: 10 + (i % 7),
    };
  });
}

function aggregateMinutes(minutes, spanMs) {
  const out = [];
  let cur = null;
  for (const bar of minutes) {
    const bucket = Math.floor(bar.timestamp / spanMs) * spanMs;
    if (!cur || cur.timestamp !== bucket) {
      cur = {
        timestamp: bucket, openTime: bucket, closeTime: bucket + spanMs,
        open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
      };
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, bar.high);
      cur.low = Math.min(cur.low, bar.low);
      cur.close = bar.close;
      cur.volume += bar.volume;
    }
  }
  return out;
}

function makeMinuteProfile(id, symbol, minutes) {
  const sorted = minutes.slice().sort((a, b) => a.timestamp - b.timestamp);
  return {
    id, symbol, first: sorted[0]?.timestamp ?? null, last: sorted.at(-1)?.timestamp ?? null,
    bars: sorted.length, chunks: [],
    __btSource: {
      frame: async (anchor, spanMs, page) => sorted.filter(bar => bar.timestamp <= anchor).slice(-page),
    },
  };
}

test('factor vocab validates postfix tokens and formats expressions', () => {
  assert.equal(FEATURE_TOKENS.length, 12);
  assert.equal(OPERATOR_TOKENS.length, 12);
  const ok = validateTokens(['FOMO', 'DEV', 'SUB']);
  assert.equal(ok.ok, true);
  assert.equal(ok.expression, 'SUB(FOMO, DEV)');
  assert.deepEqual(ok.features, ['FOMO', 'DEV']);
  assert.equal(formatExpr(['FOMO', 'DEV', 'SUB']), 'SUB(FOMO, DEV)');
  assert.equal(tokensToName(['FOMO', 'DEV', 'SUB']), 'FOMO_DEV_SUB');
  assert.notEqual(tokensToName(['FOMO', 'DEV', 'SUB']), tokensToName(['DEV', 'FOMO', 'SUB']));
  assert.equal(validateTokens([]).ok, false);
  assert.equal(validateTokens(['FOMO', 'SUB']).ok, false);
  assert.equal(validateTokens(['NOPE']).ok, false);
  assert.equal(validateTokens(['FOMO', 'DEV'], { features: ['FOMO'] }).ok, false);
  assert.equal(validateTokens(['FOMO', 'DEV', 'SUB', 'ABS', 'NEG', 'NEG', 'NEG'], { maxLen: 6 }).ok, false);
});

test('factor features are finite, aligned and warmup-safe', () => {
  const bars = makeBars(160);
  const matrix = computeFeatureMatrix(bars, FEATURE_TOKENS);
  assert.equal(matrix.length, bars.length);
  assert.equal(matrix.names.length, FEATURE_TOKENS.length);
  for (const name of FEATURE_TOKENS) {
    const series = matrix.series[name];
    assert.equal(series.length, bars.length);
    assert.ok([...series].every(Number.isFinite), `${name} has non-finite value`);
  }
  assert.equal(matrix.series.FOMO[0], 0);
  assert.equal(matrix.series.RSI[0], 0);
  assert.equal(matrix.series.ATR[0], 0);
  assert.ok(matrix.warmup >= 20);
  assert.equal(roundToTick(101.13, 0.25), 101.25);
});

test('all factor features match Pine feature definitions bar by bar', async () => {
  const bars = makeBars(120);
  const matrix = computeFeatureMatrix(bars, FEATURE_TOKENS);
  const plotNames = {
    RET: 'f_ret', PRESSURE: 'f_pressure', FOMO: 'f_fomo', DEV: 'f_dev', LOG_VOL: 'f_log_vol',
    VOL_CLUSTER: 'f_vol_cluster', MOMENTUM_REV: 'f_momentum_rev', RSI: 'f_rsi',
    HL_RANGE: 'f_hl_range', CLOSE_POS: 'f_close_pos', VOL_TREND: 'f_vol_trend', ATR: 'f_atr',
  };
  const src = `//@version=6\nindicator("features")\n${featurePineLines().join('\n')}\n` +
    FEATURE_TOKENS.map(name => `plot(${plotNames[name]}, "${name}", display=display.none)`).join('\n');
  const out = await runInThread(PineTS, src, toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { Indicator });
  for (const name of FEATURE_TOKENS) {
    const pine = out.series?.[name] || [];
    const js = matrix.series[name];
    let maxDiff = 0;
    for (let i = 25; i < bars.length; i++) {
      const p = pine[i] == null ? 0 : Number(pine[i]);
      maxDiff = Math.max(maxDiff, Math.abs(p - js[i]));
    }
    assert.ok(maxDiff < 1e-5, `${name} differs from Pine by ${maxDiff}`);
  }
});

test('stack VM executes all operators safely and rejects invalid formulas', () => {
  const length = 6;
  const features = {
    RET: Float64Array.from([1, 2, 3, 4, 5, 6]),
    PRESSURE: Float64Array.from([0, 1, 0, 2, 0, -1]),
    FOMO: Float64Array.from([1, -1, 1, 0, 1, 0]),
  };
  const run = tokens => [...executeTokens(tokens, features, length)];
  assert.deepEqual(run(['RET', 'PRESSURE', 'ADD']), [1, 3, 3, 6, 5, 5]);
  assert.deepEqual(run(['RET', 'PRESSURE', 'SUB']), [1, 1, 3, 2, 5, 7]);
  assert.deepEqual(run(['RET', 'PRESSURE', 'MUL']), [0, 2, 0, 8, 0, -6]);
  assert.deepEqual(run(['RET', 'PRESSURE', 'DIV']), [0, 2, 0, 2, 0, -6]);
  assert.deepEqual(run(['RET', 'NEG']), [-1, -2, -3, -4, -5, -6]);
  assert.deepEqual(run(['FOMO', 'ABS']), [1, 1, 1, 0, 1, 0]);
  assert.deepEqual(run(['PRESSURE', 'SIGN']), [0, 1, 0, 1, 0, -1]);
  assert.deepEqual(run(['RET', 'DELAY1']), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(run(['RET', 'MAX3']), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(run(['RET', 'DECAY']).map(v => +v.toFixed(6)), [1, 2.8, 5.2, 7.6, 10, 12.4]);
  assert.deepEqual(run(['FOMO', 'RET', 'PRESSURE', 'GATE']), [1, 1, 3, 2, 5, -1]);
  const jump = run(['RET', 'JUMP']);
  assert.equal(jump.length, length);
  assert.ok(jump.every(Number.isFinite));
  assert.throws(() => executeTokens(['RET', 'ADD'], features, length), /参数不足|需要 2 个参数/);
  assert.throws(() => executeTokens(['NOPE'], features, length), /未知|未启用/);
});

test('factor score uses next-bar open, tick rounding, three-way split and explicit end position', () => {
  const bars = makeBars(260);
  const values = new Float64Array(bars.length);
  for (let i = 0; i < bars.length; i++) values[i] = i < 100 ? 0 : (i === 100 ? 8 : Math.cos(i / 7) * 0.5);
  const signals = buildSignals(values, { lookback: 30, threshold: 0.5 });
  const firstSignal = signals.findIndex(value => value !== 0);
  assert.ok(firstSignal >= 29);
  const result = analyzeFactor(bars, values, {
    symbol: 'ES', micro: false, capital: 100000, periodMin: 15,
    fee: 1.75, slippage: 0, lookback: 30, threshold: 0.5, minTrades: 2, trainRatio: 0.6, validRatio: 0.2, warmup: 0,
  });
  assert.equal(result.ok, true);
  assert.ok(result.trades.length >= 1);
  const firstTrade = result.trades[0];
  assert.equal(firstTrade.entryPrice, bars[firstTrade.entryIndex].open);
  assert.equal(firstTrade.exitPrice, bars[firstTrade.exitIndex].open);
  assert.ok(firstTrade.entryIndex >= firstSignal + 1);
  assert.ok(result.metrics.split.trainEnd < result.metrics.split.validStart);
  assert.ok(result.metrics.split.validEnd < result.metrics.split.testStart);
  assert.ok(result.metrics.test, 'default evaluation includes independent test segment');
  assert.equal(result.metrics.full.netRealized + result.metrics.full.netUnrealized, result.metrics.full.net);
  for (const section of [result.metrics.full, result.metrics.train, result.metrics.valid, result.metrics.test]) {
    for (const [key, value] of Object.entries(section)) {
      if (typeof value === 'number') assert.ok(Number.isFinite(value), `${key} is not finite`);
    }
  }
  assert.ok(result.metrics.walkForward.foldCount >= 1);
  assert.ok(result.metrics.walkForward.foldMetrics.length === result.metrics.walkForward.foldCount);
  assert.ok(result.metrics.walkForward.positiveFolds <= result.metrics.walkForward.foldCount);
  assert.equal(result.metrics.full.fees > 0, true);
  assert.ok(Number.isFinite(result.score));
  assert.ok(result.curve.length >= 2);
  // 有未平仓时不强制平仓，交易列表只统计已平仓，期末单列未平仓。
  const openBars = bars.slice(0, 140);
  const openValues = new Float64Array(140).fill(0);
  openValues[100] = 9;
  const openResult = analyzeFactor(openBars, openValues, {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slipage: 0, slippage: 0,
    lookback: 20, threshold: 0.5, minTrades: 1, trainRatio: 0.6, validRatio: 0.2,
  });
  if (openResult.openPosition) {
    assert.ok(openResult.trades.every(trade => trade.exitIndex < 139));
    assert.ok(Number.isFinite(openResult.openPosition.unrealized));
  }
  const light = analyzeFactor(bars, values, {
    symbol: 'ES', micro: false, capital: 100000, periodMin: 15,
    fee: 1.75, slippage: 0, lookback: 30, threshold: 0.5, minTrades: 2, trainRatio: 0.6, validRatio: 0.2, warmup: 0,
    includeDetails: false,
  });
  assert.equal(light.ok, true);
  assert.equal(light.curve, undefined);
  assert.equal(light.trades, undefined);
  assert.equal(light.metrics.full.net, result.metrics.full.net);
  const tiny = analyzeFactor(bars.slice(0, 20), new Float64Array(20), {});
  assert.equal(tiny.ok, false);
  const splits = computeSplits({ length: 1000, startIndex: 100, trainRatio: 0.6, validRatio: 0.2 });
  assert.equal(splits.trainStart, 100);
  assert.ok(splits.trainEnd < splits.validStart && splits.validEnd < splits.testStart);
});

test('unfrozen analysis never exposes test-segment signals, equity or curve tail', () => {
  const bars = makeBars(600);
  const config = {
    features: ['RET', 'FOMO', 'DEV', 'LOG_VOL', 'ATR'], lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2,
  };
  const matrix = computeFeatureMatrix(bars, config.features);
  const values = executeTokens(['RET'], matrix.series, matrix.length);
  const options = {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2, minTrades: 2,
    splitStartIndex: splitStartForConfig(config), evaluateTest: false, includeDetails: true,
  };
  const result = analyzeFactor(bars, values, options);
  assert.equal(result.ok, true);
  const split = result.metrics.split;
  assert.equal(result.metrics.test, null);
  assert.equal(result.metrics.endIndex, split.validEnd);
  assert.equal(result.signals.length, split.validEnd + 1);
  assert.equal(result.equity.length, split.validEnd + 1);
  assert.equal(result.positions.length, split.validEnd + 1);
  assert.equal(result.visibleEndIndex, split.validEnd);
  assert.ok(Math.abs(result.curve.at(-1) - result.metrics.valid.finalEquity) < 0.01);
  assert.ok(result.signals.length <= split.testStart);
  // 改变测试段数据不影响冻结前的可见信号、权益和曲线。
  const changedBars = bumpBars(bars, split.testStart, bars.length - 1);
  const changedMatrix = computeFeatureMatrix(changedBars, config.features);
  const changedValues = executeTokens(['RET'], changedMatrix.series, changedMatrix.length);
  const changed = analyzeFactor(changedBars, changedValues, options);
  assert.deepEqual([...changed.signals], [...result.signals]);
  assert.deepEqual([...changed.equity], [...result.equity]);
  assert.deepEqual(changed.curve, result.curve);
  assert.equal(changed.metrics.valid.finalEquity, result.metrics.valid.finalEquity);
  // 冻结后才计算完整测试段。
  const frozen = analyzeFactor(bars, values, { ...options, evaluateTest: true });
  assert.equal(frozen.signals.length, bars.length);
  assert.ok(frozen.metrics.test);
  assert.equal(frozen.metrics.valid.finalEquity, result.metrics.valid.finalEquity);
});

test('Pine export uses experiment-wide warmup and matches quick-score trades', async () => {
  const bars = makeBars(600);
  const config = {
    features: ['RET', 'FOMO', 'DEV', 'LOG_VOL', 'ATR'], operators: ['SUB', 'ADD', 'MUL'],
    lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2, symbol: 'ES', capital: 100000, periodMin: 15,
    fee: 1.75, slippage: 0, minTrades: 2,
  };
  const matrix = computeFeatureMatrix(bars, config.features);
  const tokens = ['RET'];
  const check = validateTokens(tokens, { features: config.features });
  const values = executeTokens(tokens, matrix.series, matrix.length);
  const score = analyzeFactor(bars, values, {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2, minTrades: 2,
    splitStartIndex: splitStartForConfig(config), includeDetails: true,
  });
  assert.equal(score.ok, true);
  const experimentWarmup = experimentWarmupForConfig(config);
  assert.equal(experimentWarmup, 21);
  assert.equal(splitStartForConfig(config), 81);
  const src = buildPineSource({ tokens, expr: check.expression, name: 'ExperimentWarmup' }, {
    capital: 100000, fee: 1.75, slippage: 0, pointValue: 50,
    warmup: experimentWarmup, lookback: 60, threshold: 0.5,
  });
  assert.match(src, /longCond = bar_index >= 80/);
  const out = await runInThread(PineTS, preprocessBacktestPine(src), toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
  const closed = out.strategy?.closed || [];
  assert.ok(closed.length > 0);
  assert.equal(closed.length, score.trades.length);
  assert.equal(closed[0].entry_bar, score.trades[0].entryIndex);
  assert.equal(score.trades[0].entryIndex, 81);
  for (let i = 0; i < closed.length; i++) {
    assert.equal(closed[i].entry_bar, score.trades[i].entryIndex);
    assert.equal(closed[i].exit_bar, score.trades[i].exitIndex);
    assert.equal(closed[i].size > 0 ? 'long' : 'short', score.trades[i].side);
  }
  assert.ok(Math.abs((out.strategy?.netprofit || 0) - score.metrics.full.netRealized) < 20);
});

test('formula-specific warmup keeps search metrics and detail recomputation consistent', async () => {
  const bars = makeBars(320);
  const allFeatures = ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL', 'RSI', 'ATR'];
  const fullMatrix = computeFeatureMatrix(bars, allFeatures);
  const config = {
    features: allFeatures, mode: 'random', candidates: 12, maxLen: 5, seed: 31,
    minTrades: 2, symbol: 'ES', capital: 100000, periodMin: 15, trainRatio: 0.6, validRatio: 0.2,
    fee: 1.75, slippage: 0,
  };
  const search = await runFactorSearch({ featureMatrix: fullMatrix, bars, config });
  const candidate = search.candidates[0];
  assert.ok(candidate);
  const check = validateTokens(candidate.tokens);
  const subsetMatrix = computeFeatureMatrix(bars, candidate.features);
  const values = executeTokens(candidate.tokens, subsetMatrix.series, subsetMatrix.length);
  const baseOptions = {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2, minTrades: 2, maxDDPct: 0.5, warmup: check.warmup,
    splitStartIndex: splitStartForConfig(config),
  };
  const detail = analyzeFactor(bars, values, { ...baseOptions, evaluateTest: false });
  assert.equal(detail.metrics.full.trades, candidate.metrics.full.trades);
  assert.equal(detail.metrics.full.net, candidate.metrics.full.net);
  assert.equal(detail.metrics.train.net, candidate.metrics.train.net);
  assert.equal(detail.metrics.valid.net, candidate.metrics.valid.net);
  const frozen = analyzeFactor(bars, values, { ...baseOptions, evaluateTest: true });
  assert.equal(frozen.metrics.train.net, detail.metrics.train.net);
  assert.equal(frozen.metrics.valid.net, detail.metrics.valid.net);
  assert.ok(frozen.metrics.test);
});

test('factor search is reproducible, train-only and independent from validation/test changes', async () => {
  const bars = makeBars(600);
  const features = ['RET', 'FOMO', 'DEV', 'RSI', 'ATR'];
  const matrix = computeFeatureMatrix(bars, features);
  const config = {
    features, mode: 'genetic', candidates: 48, maxLen: 6, seed: 123,
    minTrades: 3, symbol: 'ES', capital: 100000, periodMin: 15, trainRatio: 0.6, validRatio: 0.2,
    fee: 1.75, slippage: 0,
  };
  const first = await runFactorSearch({ featureMatrix: matrix, bars, config });
  const second = await runFactorSearch({ featureMatrix: matrix, bars, config });
  assert.ok(first.candidates.length >= 1);
  assert.ok(first.stats.evaluated <= config.candidates);
  assert.deepEqual(first.candidates.map(c => c.tokens), second.candidates.map(c => c.tokens));
  assert.equal(new Set(first.candidates.map(c => c.tokens.join(' '))).size, first.candidates.length);
  for (const item of first.candidates) {
    assert.equal(validateTokens(item.tokens, { features }).ok, true);
    assert.equal(item.expr, formatExpr(item.tokens));
    assert.ok(Number.isFinite(item.score));
  }

  // 训练窗口起点约在下标 81 之后：训练 81..390, 验证 391..494, 测试 495..599（按实际 warmup 计算）。
  const split = first.candidates[0].metrics.split;
  const tailBars = bumpBars(bars, split.testStart, bars.length - 1);
  const tailMatrix = computeFeatureMatrix(tailBars, features);
  const tailSearch = await runFactorSearch({ featureMatrix: tailMatrix, bars: tailBars, config });
  assert.deepEqual(tailSearch.candidates.map(c => c.tokens), first.candidates.map(c => c.tokens));
  assert.deepEqual(tailSearch.candidates.map(c => c.score), first.candidates.map(c => c.score));
  for (let i = 0; i < first.candidates.length; i++) {
    assert.equal(tailSearch.candidates[i].metrics.train.net, first.candidates[i].metrics.train.net);
    assert.equal(tailSearch.candidates[i].metrics.valid.net, first.candidates[i].metrics.valid.net);
  }

  const validBars = bumpBars(bars, split.validStart, split.validEnd);
  const validMatrix = computeFeatureMatrix(validBars, features);
  const validSearch = await runFactorSearch({ featureMatrix: validMatrix, bars: validBars, config });
  assert.deepEqual(validSearch.candidates.map(c => c.tokens), first.candidates.map(c => c.tokens));
  assert.deepEqual(validSearch.candidates.map(c => c.score), first.candidates.map(c => c.score));
  for (let i = 0; i < first.candidates.length; i++) {
    assert.equal(validSearch.candidates[i].metrics.train.net, first.candidates[i].metrics.train.net);
  }

  const random = await runFactorSearch({ featureMatrix: matrix, bars, config: { ...config, mode: 'random', candidates: 18 } });
  assert.ok(random.candidates.length >= 1);
  const cancelled = await runFactorSearch({
    featureMatrix: matrix, bars, config: { ...config, mode: 'random', candidates: 50 }, isCancelled: () => true,
  });
  assert.equal(cancelled.stats.evaluated, 0);
  assert.equal(cancelled.candidates.length, 0);
});

test('walk-forward windows are non-overlapping, deterministic and freeze before test', async () => {
  const windows = buildWalkForwardWindows({ length: 1000, warmupStart: 100, trainBars: 300, testBars: 100, stepBars: 100 });
  assert.ok(windows.length >= 2);
  for (let i = 1; i < windows.length; i++) assert.ok(windows[i].testStart > windows[i - 1].testEnd);
  assert.throws(() => buildWalkForwardWindows({ length: 1000, warmupStart: 100, trainBars: 300, testBars: 100, stepBars: 50 }), /步长/);
  const pick = pickWalkForwardCandidate([
    { id: 'a', passed: true, validPassed: false, score: 10, screenScore: 9 },
    { id: 'b', passed: true, validPassed: true, score: 5, screenScore: 8 },
    { id: 'c', passed: true, validPassed: true, score: 4, screenScore: 12 },
  ]);
  assert.equal(pick.id, 'c');
  assert.equal(pickWalkForwardCandidate([
    { id: 'a', passed: true, validPassed: false, score: 10, screenScore: 9 },
    { id: 'b', passed: false, validPassed: true, score: 5, screenScore: 8 },
  ]), null, 'strict walk-forward must not freeze failing candidates');
  assert.equal(pickWalkForwardCandidate([
    { id: 'a', passed: true, validPassed: false, score: 10, screenScore: 9 },
  ], { strict: false })?.id, 'a');

  const bars = makeBars(600);
  const features = ['FOMO', 'DEV'];
  const matrix = computeFeatureMatrix(bars, features);
  const config = {
    features, operators: ['SUB', 'ADD'], mode: 'random', candidates: 18, maxLen: 4, seed: 7,
    minTrades: 1, symbol: 'ES', capital: 100000, periodMin: 15, trainRatio: 0.6, validRatio: 0.2,
    fee: 1.75, slippage: 0, runMode: 'walkforward',
    wfWarmupBars: 100, wfTrainBars: 180, wfTestBars: 60, wfStepBars: 60,
  };
  const first = await runWalkForward({ featureMatrix: matrix, bars, config });
  const second = await runWalkForward({ featureMatrix: matrix, bars, config });
  assert.equal(first.walkForward.windows.length, 5);
  assert.equal(first.walkForward.summary.windows, 5);
  assert.ok(first.walkForward.summary.completedWindows >= 1);
  assert.ok(first.walkForward.summary.curve.length >= 2);
  assert.ok(first.walkForward.trades.every(trade => trade.window >= 1));
  assert.deepEqual(
    first.walkForward.windows.map(item => item.frozen?.tokens || null),
    second.walkForward.windows.map(item => item.frozen?.tokens || null),
  );
  assert.deepEqual(
    first.walkForward.windows.map(item => item.metrics?.net ?? null),
    second.walkForward.windows.map(item => item.metrics?.net ?? null),
  );
  // 修改最后一个测试窗口行情：所有窗口的训练搜索/冻结公式不变，仅最后测试结果可变。
  const last = first.walkForward.windows[first.walkForward.windows.length - 1];
  const changedBars = bumpBars(bars, last.testStart, last.testEnd);
  const changedMatrix = computeFeatureMatrix(changedBars, features);
  const changed = await runWalkForward({ featureMatrix: changedMatrix, bars: changedBars, config });
  assert.deepEqual(
    changed.walkForward.windows.map(item => item.frozen?.tokens || null),
    first.walkForward.windows.map(item => item.frozen?.tokens || null),
  );
  for (let i = 0; i < first.walkForward.windows.length - 1; i++) {
    assert.equal(changed.walkForward.windows[i].metrics?.net, first.walkForward.windows[i].metrics?.net);
  }
  assert.notEqual(changed.walkForward.windows.at(-1).metrics?.net, last.metrics?.net);

  const noCandidateConfig = { ...config, candidates: 4, maxLen: 3, minTrades: 9999 };
  const noCandidate = await runWalkForward({ featureMatrix: matrix, bars, config: noCandidateConfig });
  assert.equal(noCandidate.walkForward.summary.windows, 5);
  assert.equal(noCandidate.walkForward.summary.completedWindows, 0);
  assert.equal(noCandidate.walkForward.summary.skippedWindows, 5);
  assert.equal(noCandidate.walkForward.summary.noCandidateWindows, 5);
  assert.equal(noCandidate.walkForward.summary.trades, 0);
  assert.ok(noCandidate.walkForward.windows.every(item => item.status === 'no_candidate' && item.frozen === null));
});

test('factor Pine export contains strategy() and compiles in the backtest engine', async () => {
  const bars = makeBars(160);
  const features = ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL', 'RSI', 'ATR'];
  const matrix = computeFeatureMatrix(bars, features);
  const search = await runFactorSearch({
    featureMatrix: matrix, bars,
    config: { features, mode: 'random', candidates: 8, maxLen: 5, seed: 7, minTrades: 1, symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0 },
  });
  const candidate = search.candidates[0] || { tokens: ['RET', 'ABS'], name: 'RET_ABS', expr: 'ABS(RET)' };
  const src = buildPineSource(candidate, { name: candidate.name, capital: 100000, fee: 1.75, slippage: 0, lookback: 40, threshold: 0.5 });
  assert.match(src, /\/\/@version=6/);
  assert.match(src, /strategy\("Factor Lab:/);
  assert.match(src, /strategy\.entry\("L"/);
  assert.match(src, /strategy\.entry\("S"/);
  assert.match(src, /ta\.sma\(signal, 40\)/);
  const out = await runInThread(PineTS, preprocessBacktestPine(src), toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
  assert.ok(out.strategy, 'generated Pine should produce strategy result');
  assert.ok(Array.isArray(out.strategy.closed));

  const highBars = bars.map(bar => ({
    ...bar,
    open: bar.open + 4400, high: bar.high + 4400, low: bar.low + 4400, close: bar.close + 4400,
  }));
  const highSrc = buildPineSource({ tokens: ['FOMO', 'DEV', 'SUB'], name: 'HighPrice', expr: 'SUB(FOMO, DEV)' }, {
    name: 'HighPrice', capital: 100000, fee: 1.75, slippage: 0, pointValue: 50, warmup: 20, lookback: 60, threshold: 0.5,
  });
  assert.match(highSrc, /margin_long=0, margin_short=0/);
  const highOut = await runInThread(PineTS, preprocessBacktestPine(highSrc), toPineBars(highBars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
  assert.ok((highOut.strategy?.closed?.length || 0) + (highOut.strategy?.open?.length || 0) > 0, 'high-price ES strategy must open trades');
});

test('Pine export aligns ATR and SUB(FOMO, DEV) trade events with factor score', async () => {
  const bars = makeBars(600);
  const features = ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL', 'RSI', 'ATR'];
  const matrix = computeFeatureMatrix(bars, features);
  for (const tokens of [['ATR'], ['FOMO', 'DEV', 'SUB']]) {
    const check = validateTokens(tokens, { features });
    const values = executeTokens(tokens, matrix.series, matrix.length);
    const score = analyzeFactor(bars, values, {
      symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
      lookback: 60, threshold: 0.5, minTrades: 2, trainRatio: 0.6, validRatio: 0.2, warmup: check.warmup,
    });
    assert.equal(score.ok, true);
    const src = buildPineSource({ tokens, name: 'Parity', expr: check.expression }, {
      capital: 100000, fee: 1.75, slippage: 0, pointValue: 50, warmup: check.warmup, lookback: 60, threshold: 0.5,
    });
    const out = await runInThread(PineTS, preprocessBacktestPine(src), toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
    const closed = out.strategy?.closed || [];
    const open = out.strategy?.open || [];
    assert.equal(closed.length, score.trades.length, `${tokens.join(' ')} closed trade count`);
    assert.equal(open.length, score.openPosition ? 1 : 0, `${tokens.join(' ')} end open position`);
    for (let i = 0; i < Math.min(closed.length, score.trades.length); i++) {
      const trade = score.trades[i];
      const pine = closed[i];
      assert.equal(pine.entry_bar, trade.entryIndex, `${tokens.join(' ')} trade ${i} entry bar`);
      assert.equal(pine.exit_bar, trade.exitIndex, `${tokens.join(' ')} trade ${i} exit bar`);
      assert.equal(pine.size > 0 ? 'long' : 'short', trade.side, `${tokens.join(' ')} trade ${i} side`);
      assert.ok(Math.abs(Number(pine.entry_price) - trade.entryPrice) < 1e-6);
      assert.ok(Math.abs(Number(pine.exit_price) - trade.exitPrice) < 1e-6);
    }
    assert.ok(Math.abs((out.strategy?.netprofit || 0) - score.metrics.full.netRealized) < 20);
  }
});

test('PF exact check rejects no-stop strategies and accepts ATR stop templates', async () => {
  const bars = makeBars(300, 60_000);
  const tokens = ['FOMO', 'DEV', 'SUB'];
  const noStop = buildPineSource({ tokens, name: 'PFNoStop', expr: 'SUB(FOMO, DEV)' }, {
    capital: 50000, fee: 1.75, slippage: 0, pointValue: 50, warmup: 20, lookback: 30, threshold: 0.5,
    stopType: 'none',
  });
  const rejected = await runInThread(PineTS, preprocessBacktestPine(noStop), toPineBars(bars, 60_000), null, 'ES', 60_000, { backtest: true, Indicator, pf: true, capital: 50000 });
  assert.equal(rejected.strategy?.closed?.length || 0, 0);
  assert.equal(rejected.strategy?.open?.length || 0, 0);
  assert.ok((rejected.exam?.rejected || 0) > 0, 'PF must reject entries without a protective stop');
  const withStop = buildPineSource({ tokens, name: 'PFStop', expr: 'SUB(FOMO, DEV)' }, {
    capital: 50000, fee: 1.75, slippage: 0, pointValue: 50, warmup: 20, lookback: 30, threshold: 0.5,
    stopType: 'atr', stopValue: 2,
  });
  assert.match(withStop, /strategy\.exit\("XL"/);
  const accepted = await runInThread(PineTS, preprocessBacktestPine(withStop), toPineBars(bars, 60_000), null, 'ES', 60_000, { backtest: true, Indicator, pf: true, capital: 50000 });
  assert.ok(((accepted.strategy?.closed?.length || 0) + (accepted.strategy?.open?.length || 0)) > 0, 'ATR stop strategy should open under PF rules');
  assert.equal(accepted.exam?.rejected || 0, 0);
  assert.ok(['passed', 'failed', 'active'].includes(accepted.exam?.status), 'PF result must report exam status');
  const summary = summarizePfExact({
    bars, strategy: accepted.strategy, exam: accepted.exam, src: withStop,
    symbol: 'ES', contractSymbol: 'ES', spanMs: 60_000,
  });
  assert.ok(summary.sum, 'exact PF summary must include analyze() stats');
  assert.equal(summary.sum.trades, (accepted.strategy?.closed?.length || 0) + (accepted.strategy?.open?.length || 0));
  assert.ok(Number.isFinite(summary.exam.profit));
  assert.ok(summary.exam.target >= 3000);
  assert.ok(Number.isFinite(summary.exam.floor));
  assert.ok(summary.exam.tradingDays >= 1);
  assert.ok(Number.isFinite(summary.exam.execution?.from));
  assert.ok(Number.isFinite(summary.exam.execution?.to));
  assert.equal(summary.range.total, summary.exam.execution.bars);
  assert.equal(summary.range.dataBars, bars.length);
  assert.equal(summary.range.truncated, false);
  assert.equal(summary.exam.status, accepted.exam.status);
  assert.ok(summary.trades > 0);
  assert.ok(summary.closed > 0 || summary.open > 0);
});

test('experiment snapshots fingerprint data and history sanitization is strict', () => {
  const versions = factorVersions();
  assert.equal(versions.engine, 'factor-score-3');
  assert.equal(versions.vocab, 'factor-vocab-2');
  assert.equal(versions.storeSchema, 4);
  assert.ok(versions.lab && versions.features);
  const bars = makeBars(120);
  const fp1 = fingerprintBars(bars);
  const fp2 = fingerprintBars(bars.map(bar => ({ ...bar })));
  assert.equal(fp1, fp2);
  const changed = bumpBars(bars, 100, 110);
  assert.notEqual(fingerprintBars(changed), fp1);
  const profile = { id: 'es-15m', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp };
  const config = { profileId: 'es-15m', symbol: 'ES', periodMin: 15, startTs: bars[0].timestamp, endTs: bars.at(-1).timestamp };
  const fetched = { bars, from: bars[0].timestamp, to: bars.at(-1).timestamp, truncated: false, maxBars: 750000 };
  const snapshot = buildDataSnapshot({ profile, config, fetched, barCount: bars.length });
  assert.equal(snapshot.bars, bars.length);
  assert.equal(snapshot.fingerprint, fp1);
  assert.equal(snapshot.truncated, false);
  assert.equal(sameDataSnapshot(snapshot, { ...snapshot }), true);
  assert.equal(sameDataSnapshot(snapshot, { ...snapshot, fingerprint: 'other' }), false);
  const truncated = buildDataSnapshot({ profile, config, fetched: { ...fetched, truncated: true }, barCount: bars.length });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.maxBars, 750000);
  const raw = Array.from({ length: 35 }, (_, i) => ({ id: `exp-${i}`, config: {}, results: [] }));
  const clean = sanitizeFactorHistory([...raw, null, { id: '' }, { id: 'bad', config: [] }]);
  assert.equal(clean.length, 30);
  assert.equal(clean[0].id, 'exp-0');
  assert.equal(versionsCompatible(versions), true);
  assert.equal(versionsCompatible({ ...versions, engine: 'old-engine' }), false);
  assert.equal(versionsCompatible(null), false);
  const record = { dataSnapshot: snapshot, versions };
  assert.equal(evaluateHistoryGuard({}).ok, true);
  assert.equal(evaluateHistoryGuard({
    dataMismatch: { saved: snapshot, current: { ...snapshot, fingerprint: 'changed' } },
  }).code, 'data');
  assert.equal(evaluateHistoryGuard({
    versionMismatch: { saved: versions, current: { ...versions, engine: 'old' } },
  }).code, 'version');
  assert.equal(evaluateHistoryGuard({ historyRecord: record, rangeInfo: snapshot, versions }).code, 'ok');
  const oldVersions = { ...versions, engine: 'factor-score-2', vocab: 'factor-vocab-1' };
  assert.equal(evaluateHistoryGuard({
    historyRecord: { ...record, versions: oldVersions },
    rangeInfo: snapshot, versions: oldVersions,
  }, versions).code, 'version', 'guard must compare saved versions with actual current versions');
  assert.equal(evaluateHistoryGuard({ historyRecord: { ...record, dataSnapshot: null }, versions }).code, 'legacy');
  assert.equal(evaluateHistoryGuard({
    historyRecord: record, rangeInfo: snapshot, versions,
    versionMismatch: { saved: { ...versions, engine: 'old' }, current: versions },
  }).code, 'version');
  assert.equal(evaluateHistoryGuard({
    historyRecord: record, rangeInfo: snapshot, versions,
    dataMismatch: { saved: snapshot, current: { ...snapshot, fingerprint: 'changed' } },
  }).code, 'data');
});

test('factor history sanitizer removes unsafe nested structures and UI escapes dynamic text', () => {
  const maliciousReason = '<img src=x onerror=alert(1)>';
  const good = {
    id: 'exp-good',
    schemaVersion: 2,
    at: Date.now(),
    config: { profileId: 'es-1', symbol: 'ES', periodMin: 15, features: ['FOMO'], operators: ['ADD'], fee: 1.75 },
    results: [{
      id: 'factor-ret', name: '中文公式', tokens: ['RET'], expr: 'RET', features: ['RET'],
      params: { lookback: 30, threshold: 0.8, minTrades: 5 },
      score: 1.2, screenScore: 1.1, passed: true, validPassed: true,
      metrics: { full: { net: 1 }, test: null },
    }],
    pfRechecks: {
      'factor-ret': {
        exam: { status: 'failed', reason: maliciousReason, profit: 0, target: 3000, floor: 48000, rejected: 2 },
        sum: { net: 1, maxDD: 2 },
      },
    },
    frozen: {},
    versions: factorVersions(),
    execution: { engine: 'factor-score-3', warmup: 21, splitStartIndex: 81, lookback: 60, maxLen: 8 },
    boundaries: { trainStart: 81, trainEnd: 310, validStart: 311, validEnd: 420, testStart: 421, testEnd: 520 },
    rechecks: {
      'factor-ret': {
        '1m': { status: 'matched', mode: '1m', quick: { net: 1, trades: 1 }, exact: { net: 1, trades: 1 }, diff: { net: 0, trades: 0 } },
      },
    },
    dataSnapshot: { fingerprint: 'abc', bars: 10 },
    stats: { evaluated: 5 },
  };
  const badConfig = { id: 'exp-bad', config: [] };
  const cyclic = { id: 'exp-cycle', config: { profileId: 'es-2', symbol: 'ES', periodMin: 15 } };
  cyclic.self = cyclic;
  const weird = {
    id: 'exp-weird',
    config: { features: 'not-array', periodMin: '15', pf: 'yes', unknown: () => {} },
    results: [
      { id: 'bad-empty', tokens: [], expr: '<script>alert(1)</script>' },
      { id: 'ok', tokens: ['RET'], name: '安全公式', metrics: { fn: () => {}, ok: 1 } },
    ],
    pfRechecks: {
      x: { exam: { status: '<script>', reason: 42, daily: { '2024-01-01': 'evil', '2024-01-02': 10 } } },
    },
  };
  const clean = sanitizeImportedHistory([good, badConfig, cyclic, weird, null, { id: '' }]);
  assert.equal(clean.length, 3);
  const keptGood = clean.find(item => item.id === 'exp-good');
  assert.ok(keptGood);
  assert.equal(keptGood.results[0].name, '中文公式');
  assert.equal(keptGood.versions.engine, 'factor-score-3');
  assert.equal(keptGood.execution.warmup, 21);
  assert.equal(keptGood.execution.splitStartIndex, 81);
  assert.equal(keptGood.boundaries.testStart, 421);
  assert.equal(keptGood.results[0].params.lookback, 30);
  assert.equal(keptGood.results[0].params.threshold, 0.8);
  assert.equal(keptGood.rechecks['factor-ret']['1m'].status, 'matched');
  assert.equal(keptGood.pfRechecks['factor-ret'].exam.reason, maliciousReason);
  assert.ok(!escapeHtml(keptGood.pfRechecks['factor-ret'].exam.reason).includes('<img'));
  const keptWeird = clean.find(item => item.id === 'exp-weird');
  assert.deepEqual(keptWeird.config.features, []);
  assert.equal(keptWeird.config.periodMin, 15);
  assert.equal(keptWeird.config.pf, false);
  assert.equal(keptWeird.results.length, 1);
  assert.equal(keptWeird.results[0].id, 'ok');
  assert.equal(keptWeird.results[0].metrics.ok, 1);
  assert.equal(keptWeird.results[0].metrics.fn, undefined);
  assert.equal(keptWeird.pfRechecks.x.exam.status, 'unknown');
  assert.equal(keptWeird.pfRechecks.x.exam.reason, null);
  assert.deepEqual(keptWeird.pfRechecks.x.exam.daily, { '2024-01-02': 10 });
  assert.throws(() => sanitizeImportedHistory('not-array'), /无效/);
});

test('restore selections explicitly restore account, contract and stop template', () => {
  const pf = restoreSelections({
    pf: true, micro: true, capital: 50000, fee: 2.3, slippage: 0.25,
    stopType: 'points', stopValue: 4, periodMin: 5, trainRatio: 0.7, validRatio: 0.15,
    runMode: 'walkforward', wfTrainBars: 300, wfTestBars: 50, wfStepBars: 75, wfWarmupBars: 10,
  });
  assert.equal(pf.account, 'pf');
  assert.equal(pf.contract, 'micro');
  assert.equal(pf.stopType, 'points');
  assert.equal(pf.stopValue, 4);
  assert.equal(pf.runMode, 'walkforward');
  assert.equal(pf.wfStepBars, 75);
  assert.equal(pf.fee, 2.3);
  const normal = restoreSelections({ pf: false, micro: false, fee: 1.75, stopType: 'none', stopValue: 2 });
  assert.equal(normal.account, 'normal');
  assert.equal(normal.contract, 'standard');
  assert.equal(normal.stopType, 'none');
  const legacy = restoreSelections({});
  assert.equal(legacy.account, 'normal');
  assert.equal(legacy.contract, 'standard');
  assert.equal(legacy.stopType, 'none');
});

test('long-range compact bars match object arrays and reuse compact minute pipeline', () => {
  assert.equal(FACTOR_LONG_MAX_BARS, BT_LONG_MAX_BARS);
  assert.equal(shouldUseLongRange({ periodMin: 1, startTs: 0, endTs: BT_MAX_BARS * 60_000 }, null), true);
  assert.equal(shouldUseLongRange({ periodMin: 5, startTs: 0, endTs: BT_MAX_BARS * 5 * 60_000 }, null), false);
  assert.equal(estimateRangeBars({ periodMin: 1, startTs: 0, endTs: 600_000 }), 11);

  const bars = makeBars(320, 60_000);
  const compact = barsToCompact(bars, 100);
  assert.equal(compact.length, bars.length);
  const columns = compactToColumnBars(compact);
  assert.equal(columns.length, bars.length);
  const features = ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL', 'RSI', 'ATR'];
  const matrixBars = computeFeatureMatrix(bars, features);
  const matrixColumns = computeFeatureMatrix(columns, features);
  for (const name of features) {
    assert.equal(matrixColumns.series[name].length, matrixBars.series[name].length);
    for (let i = 0; i < bars.length; i++) {
      assert.ok(Math.abs(matrixColumns.series[name][i] - matrixBars.series[name][i]) < 1e-12, `${name}[${i}] differs`);
    }
  }
  assert.equal(fingerprintBars(columns), fingerprintBars(bars));
  const tokens = ['FOMO', 'DEV', 'SUB'];
  const valuesBars = executeTokens(tokens, matrixBars.series, matrixBars.length);
  const valuesColumns = executeTokens(tokens, matrixColumns.series, matrixColumns.length);
  const options = {
    symbol: 'ES', capital: 100000, periodMin: 1, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2, minTrades: 2,
    splitStartIndex: splitStartForConfig({ features, lookback: 60 }),
    evaluateTest: false, includeDetails: true,
  };
  const resultBars = analyzeFactor(bars, valuesBars, options);
  const resultColumns = analyzeFactor(columns, valuesColumns, options);
  assert.equal(resultColumns.ok, true);
  assert.deepEqual([...resultColumns.signals], [...resultBars.signals]);
  assert.deepEqual([...resultColumns.equity], [...resultBars.equity]);
  assert.equal(resultColumns.metrics.train.net, resultBars.metrics.train.net);
  assert.equal(resultColumns.metrics.valid.net, resultBars.metrics.valid.net);
  assert.equal(resultColumns.metrics.full.trades, resultBars.metrics.full.trades);
  const snapshot = longRangeSnapshot({
    fetched: { from: bars[0].timestamp, to: bars.at(-1).timestamp, total: bars.length, ms: 12 },
    columnBars: columns,
    config: { startTs: bars[0].timestamp, endTs: bars.at(-1).timestamp, periodMin: 1 },
    profile: { id: 'es-long', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp },
  });
  assert.equal(snapshot.longRange, true);
  assert.equal(snapshot.bars, bars.length);
  assert.equal(snapshot.maxBars, BT_LONG_MAX_BARS);
  assert.equal(snapshot.truncated, false);
  assert.equal(snapshot.fingerprint, fingerprintBars(bars));
  const payload = compactAnalysisPayload(resultColumns, columns, valuesColumns);
  assert.equal(payload.ok, true);
  assert.equal(payload.preview.length, 20);
  assert.ok(payload.preview.at(-1).time <= bars[resultColumns.metrics.endIndex].timestamp);
  assert.equal(payload.curve.at(-1), resultColumns.metrics.valid.finalEquity);
  assert.ok(Math.abs(payload.curve.at(-1) - resultColumns.metrics.valid.finalEquity) < 0.01);
  assert.ok(payload.splitTimes && Number.isFinite(payload.splitTimes.trainStartTs));
  assert.equal(payload.values, undefined);
  assert.equal(payload.signals, undefined);
  assert.ok(payload.trades.length <= 200);
});

test('long-range pipeline handles more than 750k 1m bars within capacity budget', async () => {
  const count = BT_MAX_BARS + 10_000;
  const page = new Float64Array(count * 6);
  const t0 = Date.UTC(2024, 0, 1);
  for (let i = 0; i < count; i++) {
    const j = i * 6;
    const base = 100 + Math.sin(i / 5000) * 4 + (i % 1000) * 0.0001;
    const open = Math.round(base / 0.25) * 0.25;
    const close = Math.round((base + Math.sin(i / 100) * 0.5) / 0.25) * 0.25;
    page[j] = t0 + i * 60_000;
    page[j + 1] = open;
    page[j + 2] = Math.max(open, close) + 0.5;
    page[j + 3] = Math.min(open, close) - 0.5;
    page[j + 4] = close;
    page[j + 5] = 100 + (i % 60);
  }
  const started = performance.now();
  const compact = compactMinuteBars([page]);
  assert.equal(compact.length, count);
  const columns = compactToColumnBars(compact);
  const matrix = computeFeatureMatrix(columns, ['RET', 'PRESSURE']);
  const values = executeTokens(['RET'], matrix.series, matrix.length);
  const config = {
    features: ['RET', 'PRESSURE'], operators: ['SUB'], lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2,
    symbol: 'ES', capital: 100000, periodMin: 1, fee: 1.75, slippage: 0, minTrades: 2,
  };
  assert.equal(shouldUseLongRange({ periodMin: 1, startTs: t0, endTs: t0 + (count - 1) * 60_000 }, null), true);
  const result = analyzeFactor(columns, values, {
    symbol: 'ES', capital: 100000, periodMin: 1, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2, minTrades: 2,
    splitStartIndex: splitStartForConfig(config), evaluateTest: false, includeDetails: false,
  });
  assert.equal(result.ok, true);
  assert.equal(result.metrics.bars, count);
  assert.equal(result.metrics.evaluatedBars < count, true);
  assert.equal(result.metrics.test, null);
  assert.ok(result.metrics.split.testStart > result.metrics.split.validEnd);
  assert.ok(result.metrics.valid.finalEquity > 0);
  // 真实搜索入口：列式行情直接进入 runFactorSearch（随机搜索至少一组候选）。
  const search = await runFactorSearch({
    featureMatrix: matrix,
    bars: columns,
    config: {
      ...config, mode: 'random', candidates: 2, maxLen: 2, seed: 11, minTrades: 2,
    },
  });
  const elapsed = performance.now() - started;
  assert.ok(search.candidates.length >= 1 || search.stats.evaluated >= 1, 'long-range search entry must run candidates');
  assert.ok(search.stats.evaluated >= 1);
  assert.ok(elapsed < 20_000, `long-range search pipeline took ${Math.round(elapsed)} ms`);
});

test('long-range fetch cancellation and capacity errors are explicit', async () => {
  const profile = { id: 'cancel-test', symbol: 'ES', chunks: [], __btSource: { frame: async () => [] } };
  await assert.rejects(
    fetchLongMinuteRange(profile, { startTs: 0, endTs: 10 * 60_000, shouldCancel: () => true }),
    error => error?.name === 'AbortError' || /取消/.test(String(error?.message || error)),
  );
  const dataProfile = {
    ...profile,
    __btSource: {
      frame: async anchor => [{ timestamp: anchor, open: 1, high: 1, low: 1, close: 1, volume: 1 }],
    },
  };
  await assert.rejects(
    fetchLongMinuteRange(dataProfile, { startTs: 0, endTs: 10 * 60_000, maxBars: 0 }),
    /长区间回测最多/,
  );
});

test('search and walk-forward accept columnar bars and match object arrays', async () => {
  const bars = makeBars(600);
  const columns = compactToColumnBars(barsToCompact(bars, 150));
  const features = ['RET', 'DEV'];
  const matrixBars = computeFeatureMatrix(bars, features);
  const matrixColumns = computeFeatureMatrix(columns, features);
  const baseConfig = {
    features, operators: ['SUB', 'ADD', 'JUMP'], lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2, minTrades: 2, symbol: 'ES', capital: 100000,
    periodMin: 15, fee: 1.75, slippage: 0,
  };
  for (const mode of ['random', 'genetic']) {
    const config = { ...baseConfig, mode, candidates: 18, maxLen: 4, seed: 123 };
    const objectSearch = await runFactorSearch({ featureMatrix: matrixBars, bars, config });
    const columnSearch = await runFactorSearch({ featureMatrix: matrixColumns, bars: columns, config });
    assert.ok(objectSearch.candidates.length >= 1);
    assert.deepEqual(columnSearch.candidates.map(item => item.tokens), objectSearch.candidates.map(item => item.tokens));
    assert.deepEqual(columnSearch.candidates.map(item => item.score), objectSearch.candidates.map(item => item.score));
    assert.deepEqual(columnSearch.candidates.map(item => item.screenScore), objectSearch.candidates.map(item => item.screenScore));
    for (let i = 0; i < objectSearch.candidates.length; i++) {
      const a = objectSearch.candidates[i];
      const b = columnSearch.candidates[i];
      assert.equal(b.metrics.train.net, a.metrics.train.net);
      assert.equal(b.metrics.train.trades, a.metrics.train.trades);
      assert.equal(b.metrics.valid.net, a.metrics.valid.net);
      assert.equal(b.metrics.valid.trades, a.metrics.valid.trades);
      assert.equal(b.validPassed, a.validPassed);
    }
  }
  const wfConfig = {
    features: ['FOMO', 'DEV'], operators: ['SUB', 'ADD'], mode: 'random', candidates: 10,
    maxLen: 4, seed: 7, minTrades: 1, symbol: 'ES', capital: 100000, periodMin: 15,
    trainRatio: 0.6, validRatio: 0.2, fee: 1.75, slippage: 0, runMode: 'walkforward',
    wfWarmupBars: 100, wfTrainBars: 180, wfTestBars: 60, wfStepBars: 60,
  };
  const wfMatrixBars = computeFeatureMatrix(bars, wfConfig.features);
  const wfMatrixColumns = computeFeatureMatrix(columns, wfConfig.features);
  const wfBars = await runWalkForward({ featureMatrix: wfMatrixBars, bars, config: wfConfig });
  const wfColumns = await runWalkForward({ featureMatrix: wfMatrixColumns, bars: columns, config: wfConfig });
  assert.equal(wfColumns.walkForward.windows.length, wfBars.walkForward.windows.length);
  assert.ok(wfBars.walkForward.windows.length >= 1);
  assert.deepEqual(
    wfColumns.walkForward.windows.map(item => item.frozen?.tokens || null),
    wfBars.walkForward.windows.map(item => item.frozen?.tokens || null),
  );
  assert.deepEqual(
    wfColumns.walkForward.windows.map(item => item.metrics?.net ?? null),
    wfBars.walkForward.windows.map(item => item.metrics?.net ?? null),
  );
  assert.equal(wfColumns.walkForward.summary.netPct, wfBars.walkForward.summary.netPct);
  assert.equal(wfColumns.walkForward.summary.trades, wfBars.walkForward.summary.trades);
});

test('snapshot coverage end restores the last completed bar for higher timeframes', async () => {
  const bars = makeBars(120, 15 * 60_000);
  const first = bars[0].timestamp;
  const last = bars.at(-1).timestamp;
  const span = 15 * 60_000;
  const frame = async (anchor, spanMs, page) => bars.filter(bar => bar.timestamp <= anchor).slice(-page);
  const profile = {
    id: 'es-15m-restore', symbol: 'ES', first, last, bars: bars.length, chunks: [],
    __btSource: { frame },
  };
  const fetched = await fetchStrategyRange(profile, {
    startTs: first, endTs: last + span - 60_000, spanMs: span, timeframe: '15', maxBars: BT_MAX_BARS,
  });
  assert.equal(fetched.bars.length, 120);
  assert.equal(fetched.bars.at(-1).timestamp, last);
  const config = { profileId: profile.id, symbol: 'ES', periodMin: 15, startTs: first, endTs: last + span - 60_000 };
  const snapshot = buildDataSnapshot({ profile, config, fetched, barCount: fetched.bars.length });
  assert.equal(snapshot.actualEndTs, last);
  assert.equal(snapshot.actualCloseTs, last + span);
  assert.equal(snapshot.coverageEndTs, last + span - 60_000);
  const restored = await fetchStrategyRange(profile, {
    startTs: snapshot.actualStartTs, endTs: snapshot.coverageEndTs, spanMs: span, timeframe: '15', maxBars: BT_MAX_BARS,
  });
  assert.equal(restored.bars.length, 120);
  assert.deepEqual(restored.bars.map(bar => bar.timestamp), bars.map(bar => bar.timestamp));
  assert.equal(fingerprintBars(restored.bars), fingerprintBars(bars));
  // 请求落在未完成高周期内部时仍排除该 K 线。
  const partial = await fetchStrategyRange(profile, {
    startTs: first, endTs: last + 5 * 60_000, spanMs: span, timeframe: '15', maxBars: BT_MAX_BARS,
  });
  assert.equal(partial.bars.length, 119);
  // 缩短交易日时使用实际 closeTime。
  const shortened = fetched.bars.map((bar, index) => (
    index === fetched.bars.length - 1 ? { ...bar, closeTime: last + 9 * 60_000 } : bar
  ));
  const shortenedSnap = buildDataSnapshot({ profile, config, fetched: { ...fetched, bars: shortened }, barCount: 120 });
  assert.equal(shortenedSnap.coverageEndTs, last + 8 * 60_000);
  assert.equal(resolveSnapshotRange(shortenedSnap, config).source, 'coverage');
  assert.equal(resolveSnapshotRange({ ...shortenedSnap, coverageEndTs: null }, config).source, 'actualClose');
  // 旧版快照没有 actualCloseTs / coverageEndTs / profileSignature，使用原始请求截止时间恢复。
  const oldSnapshot = { ...snapshot };
  delete oldSnapshot.actualCloseTs;
  delete oldSnapshot.coverageEndTs;
  delete oldSnapshot.profileSignature;
  const oldResolved = resolveSnapshotRange(oldSnapshot, config);
  assert.equal(oldResolved.source, 'requested');
  assert.equal(oldResolved.legacy, true);
  assert.equal(oldResolved.endTs, snapshot.requestedEndTs);
  const oldRestored = await fetchStrategyRange(profile, {
    startTs: oldResolved.startTs, endTs: oldResolved.endTs, spanMs: span, timeframe: '15', maxBars: BT_MAX_BARS,
  });
  assert.equal(oldRestored.bars.length, 120);
  assert.equal(fingerprintBars(oldRestored.bars), fingerprintBars(bars));
  const noRequested = { ...oldSnapshot };
  delete noRequested.requestedStartTs;
  delete noRequested.requestedEndTs;
  const derived = resolveSnapshotRange(noRequested, { periodMin: 15 });
  assert.equal(derived.source, 'derived');
  assert.equal(derived.endTs, last + span - 60_000);
  for (const periodMin of [1, 5, 15, 30, 60, 240, 1440]) {
    const periodMs = periodMin * 60_000;
    const base = 1_700_000_000_000;
    const snap = {
      periodMin, actualStartTs: base, actualEndTs: base + periodMs,
      requestedStartTs: base, requestedEndTs: base + periodMs * 2 - 60_000,
      coverageEndTs: base + periodMs * 2 - 60_000,
    };
    assert.equal(resolveSnapshotRange(snap, { periodMin }).endTs, snap.coverageEndTs);
  }
  const sig = profileSignature(profile);
  assert.equal(profileSignature({ ...profile }), sig);
  assert.notEqual(profileSignature({ ...profile, chunks: [{ key: 'es/2024', bars: 120, bytes: 100 }] }), sig);
});

test('compact content fingerprint detects same-timestamp bar changes despite identical profile signature', () => {
  const bars = makeBars(120, 60_000);
  const originalFp = fingerprintBars(bars);
  const compactFp = barsToCompact(bars, 50).fingerprint();
  assert.equal(compactFp, originalFp);
  const changed = bars.map((bar, index) => (index === 60
    ? { ...bar, high: bar.high + 0.5, close: bar.close + 0.25, volume: bar.volume + 10 }
    : bar));
  const changedFp = barsToCompact(changed, 50).fingerprint();
  assert.notEqual(changedFp, originalFp);
  assert.equal(changed[60].timestamp, bars[60].timestamp);
  assert.equal(changed.length, bars.length);
  const profile = {
    id: 'es-live-content', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp,
    chunks: [{ key: 'es-live-content/2024', year: 2024, bars: 120, bytes: 3360 }],
    live: { last: bars.at(-1).timestamp, days: [{ date: '2024-01-01', first: bars[0].timestamp, last: bars.at(-1).timestamp }] },
  };
  const sig = profileSignature(profile);
  assert.equal(profileSignature({ ...profile }), sig);
  const saved = { fingerprint: originalFp, bars: bars.length };
  assert.equal(contentFingerprintMatches(saved, compactFp), true);
  assert.equal(contentFingerprintMatches(saved, changedFp), false);
});

test('higher-timeframe PF minute snapshots detect minute changes, ignore outside updates and roundtrip', async () => {
  const minutes = makeMinuteBars(240);
  const span = 15 * 60_000;
  const bars = aggregateMinutes(minutes, span);
  const profile = makeMinuteProfile('es-minute-fixture', 'ES', minutes);
  const config = {
    profileId: profile.id, symbol: 'ES', periodMin: 15, pf: true,
    startTs: bars[0].timestamp, endTs: bars.at(-1).timestamp,
  };
  const snapshot = await captureMinuteSnapshot({ profile, bars, config });
  assert.equal(snapshot.bars, minutes.length);
  assert.equal(snapshot.from, minutes[0].timestamp);
  assert.equal(snapshot.to, minutes.at(-1).timestamp);
  assert.equal(snapshot.coverageStartTs, bars[0].openTime);
  assert.equal(snapshot.coverageEndTs, bars.at(-1).closeTime - 60_000);
  assert.equal(snapshot.periodMin, 15);
  assert.equal(snapshot.profileId, profile.id);
  assert.equal(snapshot.symbol, 'ES');

  const changedMinutes = minutes.map((bar, index) => {
    if (index !== 3) return bar;
    const close = Number((bar.low + (bar.high - bar.low) * 0.25).toFixed(4));
    return { ...bar, close: close === bar.close ? Number((bar.low + (bar.high - bar.low) * 0.5).toFixed(4)) : close };
  });
  const changedBars = aggregateMinutes(changedMinutes, span);
  assert.equal(fingerprintBars(changedBars), fingerprintBars(bars), 'test mutation must preserve aggregate OHLCV');
  const changedProfile = makeMinuteProfile(profile.id, 'ES', changedMinutes);
  const changedSnapshot = await captureMinuteSnapshot({ profile: changedProfile, bars: changedBars, config });
  assert.notEqual(changedSnapshot.fingerprint, snapshot.fingerprint);
  assert.equal(sameMinuteSnapshot(snapshot, changedSnapshot), false);

  const first = minutes[0];
  const last = minutes.at(-1);
  const outsideMinutes = [
    { ...first, timestamp: first.timestamp - 60_000, open: 999, high: 1000, low: 998, close: 999.5 },
    ...minutes,
    { ...last, timestamp: last.timestamp + 60_000, open: 888, high: 889, low: 887, close: 888.5 },
  ];
  const outsideProfile = makeMinuteProfile(profile.id, 'ES', outsideMinutes);
  const outsideSnapshot = await captureMinuteSnapshot({ profile: outsideProfile, bars, config });
  assert.equal(sameMinuteSnapshot(snapshot, outsideSnapshot), true);

  const edgeMutation = minutes.map((bar, index) => (index === minutes.length - 1 ? { ...bar, volume: bar.volume + 50 } : bar));
  const edgeSnapshot = await captureMinuteSnapshot({
    profile: makeMinuteProfile(profile.id, 'ES', edgeMutation), bars, config,
  });
  assert.equal(sameMinuteSnapshot(snapshot, edgeSnapshot), false);

  const dataSnapshot = buildDataSnapshot({
    profile, config, fetched: { bars, from: bars[0].timestamp, to: bars.at(-1).timestamp, truncated: false, maxBars: 750000 },
    barCount: bars.length, minuteSnapshot: snapshot,
  });
  assert.deepEqual(dataSnapshot.minuteSnapshot, snapshot);
  const record = { id: 'exp-minute-roundtrip', config, versions: factorVersions(), results: [], dataSnapshot };
  const clean = sanitizeImportedHistory([JSON.parse(JSON.stringify(record))]);
  assert.deepEqual(clean[0].dataSnapshot.minuteSnapshot, snapshot);
  assert.deepEqual(normalizeMinuteSnapshot(clean[0].dataSnapshot.minuteSnapshot), snapshot);
  const invalid = sanitizeImportedHistory([{
    id: 'exp-minute-invalid', config, results: [],
    dataSnapshot: { ...dataSnapshot, minuteSnapshot: { fingerprint: '', bars: 10 } },
  }]);
  assert.equal(invalid[0].dataSnapshot.minuteSnapshot, undefined);
});

test('PF broker records actual higher-timeframe minute data and matches saved snapshot', async () => {
  const minutes = makeMinuteBars(180, Date.UTC(2024, 0, 1, 14, 30));
  const span = 15 * 60_000;
  const bars = aggregateMinutes(minutes, span);
  const profile = makeMinuteProfile('es-broker-minutes', 'ES', minutes);
  const config = { profileId: profile.id, symbol: 'ES', periodMin: 15, pf: true };
  const saved = await captureMinuteSnapshot({ profile, bars, config });
  const makeBroker = list => createBacktestBroker({
    symbol: 'ES', spanMs: span, lastClose: bars.at(-1).closeTime, pf: true,
    loadMarketData: async ({ startTs, endTs }) => list.filter(bar => bar.timestamp >= startTs && bar.timestamp < endTs),
  });
  const broker = makeBroker(minutes);
  for (const bar of bars) await broker.candles(bar);
  const actual = broker.minuteVerification();
  assert.equal(sameMinuteSnapshot(saved, actual), true);
  assert.equal(actual.bars, minutes.length);
  assert.equal(actual.coverageStartTs, saved.coverageStartTs);
  assert.equal(actual.coverageEndTs, saved.coverageEndTs);

  const changedMinutes = minutes.map((bar, index) => {
    if (index !== 3) return bar;
    const close = Number((bar.low + (bar.high - bar.low) * 0.25).toFixed(4));
    return { ...bar, close: close === bar.close ? Number((bar.low + (bar.high - bar.low) * 0.5).toFixed(4)) : close };
  });
  const changedBars = aggregateMinutes(changedMinutes, span);
  assert.equal(fingerprintBars(changedBars), fingerprintBars(bars));
  const changedBroker = makeBroker(changedMinutes);
  for (const bar of changedBars) await changedBroker.candles(bar);
  assert.equal(sameMinuteSnapshot(saved, changedBroker.minuteVerification()), false);

  const oneMinuteBroker = createBacktestBroker({ symbol: 'ES', spanMs: 60_000, pf: true });
  assert.equal(oneMinuteBroker.minuteVerification(), null);
});

test('PF recheck identity and minute verification keep profile signatures diagnostic only', async () => {
  const minute = {
    fingerprint: '120-abcdef01-abcdef02-abcdef03-abcdef04', bars: 120,
    from: Date.UTC(2024, 0, 1, 0, 0), to: Date.UTC(2024, 0, 1, 1, 59),
    coverageStartTs: Date.UTC(2024, 0, 1, 0, 0), coverageEndTs: Date.UTC(2024, 0, 1, 1, 59),
    periodMin: 15, profileId: 'es-1', symbol: 'ES',
  };
  const savedSnapshot = {
    profileId: 'es-1', symbol: 'ES', periodMin: 15, fingerprint: 'agg-same',
    profileSignature: 'old-signature', minuteSnapshot: minute,
  };
  const config = { profileId: 'es-1', symbol: 'ES', periodMin: 15, pf: true };
  const profile = { id: 'es-1', symbol: 'ES', first: 0, last: 1, chunks: [] };
  const fullProfile = { ...profile, chunks: [{ key: 'es/2024-new', bars: 1, bytes: 10 }] };
  assert.notEqual(profileSignature(fullProfile), savedSnapshot.profileSignature);
  assert.equal(pfProfileIdentityError({ savedSnapshot, config, profile, fullProfile }), null);
  assert.match(pfProfileIdentityError({ savedSnapshot, config: { ...config, profileId: '' }, profile, fullProfile }), /缺少行情档案标识/);
  assert.match(pfProfileIdentityError({ savedSnapshot: { ...savedSnapshot, profileId: 'other' }, config, profile, fullProfile }), /快照|不一致/);
  assert.match(pfProfileIdentityError({ savedSnapshot, config: { ...config, profileId: 'missing' }, profile: null, fullProfile: null }), /找不到|缺失|不一致/);
  assert.match(pfProfileIdentityError({ savedSnapshot, config, profile, fullProfile: null }), /缺失|标识/);
  assert.match(pfProfileIdentityError({
    savedSnapshot: { ...savedSnapshot, symbol: 'NQ' }, config: { ...config, symbol: 'NQ' },
    profile, fullProfile,
  }), /品种/);
  assert.match(pfProfileIdentityError({
    savedSnapshot, config: { ...config, symbol: 'NQ' }, profile, fullProfile,
  }), /品种/);

  assert.equal(pfMinuteVerificationError({ savedSnapshot, config, actualMinuteSnapshot: minute }), null);
  assert.match(pfMinuteVerificationError({
    savedSnapshot, config, actualMinuteSnapshot: { ...minute, fingerprint: minute.fingerprint + '-changed' },
  }), /不一致/);
  assert.match(pfMinuteVerificationError({
    savedSnapshot: { ...savedSnapshot, minuteSnapshot: null }, config, actualMinuteSnapshot: minute,
  }), /缺少完整|重新运行新实验/);
  assert.match(pfMinuteVerificationError({ savedSnapshot, config, actualMinuteSnapshot: null }), /未返回可验证/);
  assert.equal(pfMinuteVerificationError({
    savedSnapshot: { ...savedSnapshot, periodMin: 1, minuteSnapshot: null },
    config: { ...config, periodMin: 1 }, actualMinuteSnapshot: null,
  }), null);
  assert.equal(pfMinuteVerificationError({
    savedSnapshot: { ...savedSnapshot, longRange: true, minuteSnapshot: null },
    config: { ...config, periodMin: 1 }, actualMinuteSnapshot: null, longRange: true,
  }), null);
});

test('historical rerun requires the original profile, matching symbol and exact time boundaries', () => {
  const profile = { id: 'es-1', symbol: 'ES', first: Date.UTC(2024, 0, 1), last: Date.UTC(2024, 2, 1) };
  const config = {
    profileId: 'es-1', symbol: 'ES', periodMin: 15,
    startTs: Date.UTC(2024, 0, 2), endTs: Date.UTC(2024, 0, 10),
  };
  const profiles = [profile];
  const ok = resolveRestoreProfile(config, profiles);
  assert.equal(ok.ok, true);
  assert.equal(ok.profile.id, 'es-1');
  assert.equal(profiles.length, 1);
  assert.match(resolveRestoreProfile({ ...config, profileId: '' }, profiles).error, /缺少行情档案标识/);
  assert.match(resolveRestoreProfile({ ...config, profileId: 'gone' }, profiles).error, /找不到/);
  assert.match(resolveRestoreProfile(config, [{ ...profile, id: 'es-2' }]).error, /找不到/);
  assert.match(resolveRestoreProfile(config, [{ ...profile, symbol: 'NQ' }]).error, /品种/);
  assert.match(resolveRestoreProfile({ ...config, symbol: '' }, profiles).error, /品种/);
  assert.match(resolveRestoreProfile({ ...config, periodMin: null }, profiles).error, /周期/);
  assert.match(resolveRestoreProfile({ ...config, startTs: config.endTs, endTs: config.startTs }, profiles).error, /时间边界/);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-1', symbol: 'ES', periodMin: 15, startTs: config.startTs, endTs: config.endTs,
  }), true);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-2', symbol: 'ES', periodMin: 15, startTs: config.startTs, endTs: config.endTs,
  }), false);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-1', symbol: 'ES', periodMin: 5, startTs: config.startTs, endTs: config.endTs,
  }), false);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-1', symbol: 'ES', periodMin: 15, startTs: config.startTs, endTs: config.endTs + 60_000,
  }), false);
});

test('rechecks verify fresh covered bytes instead of stale cached bars and allow outside-range updates', async () => {
  const bars = makeBars(90, 60_000);
  const profile = {
    id: 'es-live-1m', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp,
    chunks: [{ key: 'es-live-1m/2024', year: 2024, bars: bars.length, bytes: 1024 }],
  };
  const config = {
    profileId: profile.id, symbol: 'ES', periodMin: 1,
    startTs: bars[0].timestamp, endTs: bars.at(-1).timestamp,
  };
  const saved = buildDataSnapshot({
    profile, config,
    fetched: { bars, from: bars[0].timestamp, to: bars.at(-1).timestamp, truncated: false, maxBars: BT_MAX_BARS },
    barCount: bars.length,
  });
  const sourceFor = list => ({
    frame: async (anchor, spanMs, page) => list.filter(bar => bar.timestamp <= anchor).slice(-page),
  });
  const verified = await fetchVerifiedRecheckBars({ profile, savedSnapshot: saved, config, source: sourceFor(bars) });
  assert.equal(verified.fingerprint, saved.fingerprint);
  assert.equal(verified.barsCount, bars.length);
  assert.equal(verified.from, saved.actualStartTs);
  assert.equal(verified.to, saved.actualEndTs);

  const changed = bars.map((bar, index) => (index === 30
    ? { ...bar, close: bar.close + 0.25, high: Math.max(bar.high, bar.close + 0.25) }
    : bar));
  assert.equal(contentFingerprintMatches(saved, fingerprintBars(bars)), true);
  assert.notEqual(fingerprintBars(changed), saved.fingerprint);
  await assert.rejects(
    fetchVerifiedRecheckBars({ profile, savedSnapshot: saved, config, source: sourceFor(changed) }),
    /内容与实验快照不一致/,
  );

  const shorter = bars.slice(1);
  await assert.rejects(
    fetchVerifiedRecheckBars({ profile, savedSnapshot: saved, config, source: sourceFor(shorter) }),
    /根数与实验快照不一致/,
  );
  await assert.rejects(
    fetchVerifiedRecheckBars({ profile, savedSnapshot: { ...saved, actualEndTs: saved.actualEndTs + 60_000 }, config, source: sourceFor(bars) }),
    /范围与实验快照不一致/,
  );

  const before = { ...bars[0], timestamp: bars[0].timestamp - 60_000, open: 50, high: 51, low: 49, close: 50.5, volume: 1 };
  const after = { ...bars.at(-1), timestamp: bars.at(-1).timestamp + 60_000, open: 60, high: 61, low: 59, close: 60.5, volume: 2 };
  const extended = [before, ...bars, after];
  const metadataChanged = {
    ...profile, first: before.timestamp, last: after.timestamp,
    chunks: [...profile.chunks, { key: 'es-live-1m/2025', year: 2025, bars: 1, bytes: 8 }],
  };
  assert.notEqual(profileSignature(metadataChanged), saved.profileSignature);
  const outsideOk = await fetchVerifiedRecheckBars({
    profile: metadataChanged, savedSnapshot: saved, config, source: sourceFor(extended),
  });
  assert.equal(outsideOk.fingerprint, saved.fingerprint);
  assert.equal(outsideOk.barsCount, bars.length);

  const oldSnapshot = { ...saved };
  delete oldSnapshot.coverageEndTs;
  delete oldSnapshot.actualCloseTs;
  delete oldSnapshot.profileSignature;
  const oldOk = await fetchVerifiedRecheckBars({ profile, savedSnapshot: oldSnapshot, config, source: sourceFor(bars) });
  assert.equal(oldOk.fingerprint, saved.fingerprint);
  await assert.rejects(
    fetchVerifiedRecheckBars({ profile, savedSnapshot: { ...saved, fingerprint: '' }, config, source: sourceFor(bars) }),
    /缺少内容指纹|无法验证/,
  );
  await assert.rejects(
    fetchVerifiedRecheckBars({ profile, savedSnapshot: null, config, source: sourceFor(bars) }),
    /缺少行情快照|无法验证/,
  );
});

test('deleted or replaced persisted profiles cannot be restored from stale UI list', () => {
  const profile = { id: 'es-1', symbol: 'ES', first: Date.UTC(2024, 0, 1), last: Date.UTC(2024, 2, 1) };
  const config = {
    profileId: 'es-1', symbol: 'ES', periodMin: 15,
    startTs: Date.UTC(2024, 0, 2), endTs: Date.UTC(2024, 0, 10),
  };
  const staleProfiles = [profile];
  assert.equal(resolveRestoreProfile(config, staleProfiles).ok, true);
  assert.match(resolveRestoreProfile(config, []).error, /找不到/);
  assert.match(resolveRestoreProfile(config, [{ ...profile, id: 'es-2' }]).error, /找不到/);
  assert.match(resolveRestoreProfile(config, [{ ...profile, symbol: 'NQ' }]).error, /品种/);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-1', symbol: 'ES', periodMin: 15, startTs: config.startTs, endTs: config.endTs,
  }), true);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-1', symbol: 'ES', periodMin: 5, startTs: config.startTs, endTs: config.endTs,
  }), false);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-1', symbol: 'ES', periodMin: 15, startTs: config.startTs + 60_000, endTs: config.endTs,
  }), false);
  assert.equal(restoredConfigMatches(config, {
    profileId: 'es-1', symbol: 'ES', periodMin: 15, startTs: config.startTs, endTs: config.endTs + 60_000,
  }), false);
});

test('PF and ordinary recheck UI paths use fresh verified data and persisted profile checks', () => {
  const ui = read('app/src/factorLabUi.js');
  const pfStart = ui.indexOf('async function exactPfRecheck');
  const exStart = ui.indexOf('async function exactRecheck');
  const exEnd = ui.indexOf('async function selectCandidate', exStart);
  const pfBody = ui.slice(pfStart, exStart);
  const exBody = ui.slice(exStart, exEnd);
  for (const body of [pfBody, exBody]) {
    assert.ok(body.length > 0);
    assert.match(body, /await getProfiles\(\)/);
    assert.match(body, /pfProfileIdentityError/);
    assert.match(body, /fetchVerifiedRecheckBars/);
    assert.match(body, /state\.run === run/);
    assert.ok(!/ensureRunBars\(/.test(body));
  }
  assert.match(pfBody, /pfMinuteVerificationError/);
  assert.match(pfBody, /longRange: !!run\.longRange/);
  assert.match(exBody, /tickSnapshot/);
  assert.match(exBody, /magnifier/);
  assert.ok(!/currentProfileSignature !== savedSnapshot\.profileSignature/.test(exBody));

  const rerunStart = ui.indexOf("querySelector('[data-history-rerun]')");
  const deleteStart = ui.indexOf("querySelector('[data-history-delete]')", rerunStart);
  const rerunBody = ui.slice(rerunStart, deleteStart);
  assert.match(rerunBody, /await getProfiles\(\)/);
  assert.match(rerunBody, /resolveRestoreProfile\(record\.config, persistedProfiles\)/);
  assert.match(rerunBody, /profiles: persistedProfiles/);
  assert.match(rerunBody, /restoredConfigMatches/);
  assert.match(rerunBody, /parseUtcLocal\(\$\('factorFrom'\)\.value\) !== Number\(record\.config\.startTs\)/);
  assert.match(rerunBody, /parseUtcLocal\(\$\('factorTo'\)\.value\) !== Number\(record\.config\.endTs\)/);

  const startStart = ui.indexOf('async function startSearch');
  const profilesStart = ui.indexOf('async function loadProfiles', startStart);
  const startBody = ui.slice(startStart, profilesStart);
  assert.match(startBody, /await getProfiles\(\)/);
  assert.match(startBody, /persistedProfile/);
  assert.match(startBody, /String\(persistedProfile\.symbol/);
  assert.match(startBody, /fetchBarsFor\(config, \{/);
});

test('operator history warmup is cumulative and shared by scoring and Pine', async () => {
  assert.equal(featureWarmup(['RET']), 0);
  assert.equal(featureWarmup(['RET', 'JUMP']), 20);
  assert.equal(featureWarmup(['RET', 'JUMP', 'JUMP']), 40);
  assert.equal(featureWarmup(['RET', 'DELAY1', 'JUMP']), 21);
  assert.equal(featureWarmup(['RET', 'DECAY', 'MAX3']), 4);
  assert.equal(maxExpressionWarmup({ features: ['RET'], operators: ['JUMP'], maxLen: 2 }), 20);
  assert.equal(maxExpressionWarmup({ features: ['RET'], operators: ['JUMP'], maxLen: 3 }), 40);
  assert.equal(maxExpressionWarmup({ features: ['RET'], operators: ['DELAY1', 'DECAY'], maxLen: 4 }), 6);
  const config = {
    features: ['RET'], operators: ['JUMP'], maxLen: 2, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2, symbol: 'ES', capital: 100000, periodMin: 15,
    fee: 1.75, slippage: 0, minTrades: 2,
  };
  assert.equal(experimentWarmupForConfig(config), 20);
  assert.equal(splitStartForConfig(config), 80);
  const meta = experimentExecutionMeta(config);
  assert.equal(meta.engine, 'factor-score-3');
  assert.equal(meta.warmup, 20);
  assert.equal(meta.splitStartIndex, 80);
  assert.equal(meta.lookback, 60);
  assert.deepEqual(meta.features, ['RET']);
  assert.deepEqual(meta.operators, ['JUMP']);
  assert.equal(meta.maxLen, 2);
  const bars = makeBars(600);
  const matrix = computeFeatureMatrix(bars, ['RET']);
  const retValues = executeTokens(['RET'], matrix.series, matrix.length);
  const jumpTokens = ['RET', 'JUMP'];
  const check = validateTokens(jumpTokens, { features: ['RET'], maxLen: 2 });
  assert.equal(check.warmup, 20);
  const jumpValues = executeTokens(jumpTokens, matrix.series, matrix.length);
  const options = {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2, minTrades: 2,
    splitStartIndex: splitStartForConfig(config), includeDetails: true, evaluateTest: false,
  };
  const retResult = analyzeFactor(bars, retValues, { ...options, warmup: 0 });
  const jumpResult = analyzeFactor(bars, jumpValues, { ...options, warmup: check.warmup });
  assert.equal(retResult.ok, true);
  assert.equal(jumpResult.ok, true);
  assert.deepEqual(retResult.metrics.split, jumpResult.metrics.split);
  assert.equal(retResult.metrics.split.startIndex, 80);
  assert.equal(retResult.metrics.split.trainEnd, jumpResult.metrics.split.trainEnd);
  assert.equal(retResult.metrics.split.validEnd, jumpResult.metrics.split.validEnd);
  const src = buildPineSource({ tokens: jumpTokens, expr: check.expression, name: 'JumpParity' }, {
    capital: 100000, fee: 1.75, slippage: 0, pointValue: 50,
    warmup: experimentWarmupForConfig(config), lookback: 60, threshold: 0.5,
  });
  assert.match(src, /longCond = bar_index >= 79/);
  const fullJump = analyzeFactor(bars, jumpValues, { ...options, evaluateTest: true });
  const out = await runInThread(PineTS, preprocessBacktestPine(src), toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
  const closed = out.strategy?.closed || [];
  assert.ok(closed.length > 0);
  assert.equal(closed.length, fullJump.trades.length);
  for (let i = 0; i < closed.length; i++) {
    assert.equal(closed[i].entry_bar, fullJump.trades[i].entryIndex);
    assert.equal(closed[i].exit_bar, fullJump.trades[i].exitIndex);
    assert.equal(closed[i].size > 0 ? 'long' : 'short', fullJump.trades[i].side);
  }
  assert.ok(Math.abs((out.strategy?.netprofit || 0) - fullJump.metrics.full.netRealized) < 20);
});

test('large walk-forward archives preserve thousands of windows without null corruption', () => {
  const windows = Array.from({ length: 3000 }, (_, i) => ({
    index: i + 1, status: 'tested',
    trainStart: i, trainEnd: i + 10, testStart: i + 11, testEnd: i + 20,
    trainFromTs: i * 60_000, trainToTs: (i + 10) * 60_000,
    testFromTs: (i + 11) * 60_000, testToTs: (i + 20) * 60_000,
    frozen: { id: `f${i}`, expr: 'RET', tokens: ['RET'] },
    metrics: { net: i % 5, netPct: (i % 5) / 100, maxDDPct: 0.01, trades: 2 },
  }));
  const record = {
    id: 'exp-wf-large', schemaVersion: 2, at: Date.now(),
    config: { profileId: 'es', symbol: 'ES', periodMin: 15 },
    results: [],
    walkForward: {
      summary: { windows: 3000, completedWindows: 3000, qualifiedWindows: 3000, trades: 6000, netPct: 1.2, curve: [1, 2] },
      stats: { mode: 'walkforward', windows: 3000, evaluated: 123 },
      trades: [],
      windows,
    },
  };
  const clean = sanitizeImportedHistory([record]);
  assert.equal(clean.length, 1);
  const wf = clean[0].walkForward;
  assert.equal(wf.windows.length, 3000);
  assert.ok(wf.windows.every(item => item && typeof item === 'object' && !Array.isArray(item)));
  assert.equal(wf.summary.windows, 3000);
  assert.equal(wf.summary.completedWindows, 3000);
  assert.equal(wf.stats.windows, 3000);
  assert.equal(wf.truncated, undefined);

  const bad = {
    ...record,
    id: 'exp-wf-bad',
    walkForward: {
      summary: { windows: 3, completedWindows: 3, qualifiedWindows: 3 },
      stats: { windows: 3 },
      windows: [null, { index: 1, metrics: { net: 1 } }, 'bad'],
    },
  };
  const cleanedBad = sanitizeImportedHistory([bad])[0].walkForward;
  assert.equal(cleanedBad.windows.length, 1);
  assert.ok(cleanedBad.windows.every(item => item && typeof item === 'object'));
  assert.equal(cleanedBad.truncated, true);
  assert.equal(cleanedBad.requestedWindows, 3);
  assert.equal(cleanedBad.savedWindows, 1);
  assert.equal(cleanedBad.summary.windows, 3);
  assert.equal(cleanedBad.summary.completedWindows, 3);
  assert.equal(cleanedBad.summary.savedWindows, 1);
  assert.equal(cleanedBad.summary.windowDataTruncated, true);
  assert.equal(cleanedBad.retainedSummary.windows, 1);
  assert.equal(cleanedBad.retainedSummary.completedWindows, 1);
  assert.equal(cleanedBad.stats.windows, 3);
  assert.equal(cleanedBad.stats.savedWindows, 1);

  // 20,001 个窗口：唯一盈利窗口被截断时，完整汇总与保留明细必须分开，重复净化不丢元数据。
  const many = Array.from({ length: 20_000 }, (_, i) => ({
    index: i + 1, status: 'no_candidate', frozen: null, metrics: null,
  }));
  many.push({
    index: 20_001, status: 'tested', frozen: { expr: 'RET', tokens: ['RET'] },
    metrics: { net: 100, netPct: 0.1, trades: 10, maxDDPct: 0.01, fees: 5 },
  });
  const truncatedInput = {
    ...record,
    id: 'exp-wf-truncated',
    walkForward: {
      summary: {
        windows: 20_001, completedWindows: 1, qualifiedWindows: 1, skippedWindows: 20_000,
        noCandidateWindows: 20_000, errorWindows: 0, emptyWindows: 0, positiveWindows: 1,
        trades: 10, net: 100, netPct: 0.1, fees: 5, curve: [100000, 100100],
      },
      stats: { mode: 'walkforward', windows: 20_001, evaluated: 99 },
      trades: [],
      windows: many,
    },
  };
  const first = sanitizeImportedHistory([truncatedInput])[0].walkForward;
  assert.equal(first.windows.length, 20_000);
  assert.ok(first.windows.every(item => item && typeof item === 'object'));
  assert.equal(first.truncated, true);
  assert.equal(first.requestedWindows, 20_001);
  assert.equal(first.savedWindows, 20_000);
  assert.equal(first.summary.windows, 20_001);
  assert.equal(first.summary.completedWindows, 1);
  assert.equal(first.summary.noCandidateWindows, 20_000);
  assert.equal(first.summary.net, 100);
  assert.equal(first.summary.windowDataTruncated, true);
  assert.equal(first.retainedSummary.windows, 20_000);
  assert.equal(first.retainedSummary.completedWindows, 0);
  assert.equal(first.retainedSummary.skippedWindows, 20_000);
  assert.equal(first.retainedSummary.noCandidateWindows, 20_000);
  assert.equal(first.retainedSummary.net, 0);
  assert.equal(first.retainedSummary.trades, 0);
  const firstRecord = sanitizeImportedHistory([truncatedInput])[0];
  const second = sanitizeImportedHistory([firstRecord])[0].walkForward;
  assert.equal(second.windows.length, 20_000);
  assert.equal(second.truncated, true);
  assert.equal(second.requestedWindows, 20_001);
  assert.equal(second.savedWindows, 20_000);
  assert.equal(second.summary.windows, 20_001);
  assert.equal(second.summary.completedWindows, 1);
  assert.equal(second.summary.windowDataTruncated, true);
  assert.equal(second.retainedSummary.windows, 20_000);
  assert.equal(second.retainedSummary.completedWindows, 0);
  assert.equal(second.retainedSummary.net, 0);
});

test('walk-forward uses window-local slices with identical full-history results', async () => {
  const bars = makeBars(600);
  const features = ['FOMO', 'DEV'];
  const matrix = computeFeatureMatrix(bars, features);
  const config = {
    features, operators: ['SUB', 'ADD'], mode: 'random', candidates: 12, maxLen: 4, seed: 7,
    minTrades: 1, symbol: 'ES', capital: 100000, periodMin: 15, trainRatio: 0.6, validRatio: 0.2,
    fee: 1.75, slippage: 0, runMode: 'walkforward',
    wfWarmupBars: 100, wfTrainBars: 180, wfTestBars: 60, wfStepBars: 60,
  };
  const result = await runWalkForward({ featureMatrix: matrix, bars, config });
  const tested = result.walkForward.windows.filter(item => item.status === 'tested');
  assert.ok(tested.length >= 1);
  assert.ok(result.walkForward.windows.every(item => Number.isFinite(item.elapsedMs)));
  assert.ok(result.walkForward.summary.elapsedMs >= 0);
  assert.equal(result.walkForward.stats.slicedWindows, true);
  for (const win of tested) {
    assert.ok(win.searchSliceBars < bars.length);
    assert.ok(win.testSliceBars < bars.length);
    const check = validateTokens(win.frozen.tokens, { features, maxLen: config.maxLen });
    assert.equal(check.ok, true);
    const values = executeTokens(win.frozen.tokens, matrix.series, matrix.length);
    const full = analyzeFactor(bars, values, {
      symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
      lookback: 60, threshold: 0.5, warmup: check.warmup, includeDetails: true,
      flat: true, loopStart: win.testStart, loopEnd: win.testEnd, closeAtEnd: true,
    });
    assert.equal(full.ok, true);
    assert.equal(win.metrics.net, full.metrics.full.net);
    assert.equal(win.metrics.trades, full.metrics.full.trades);
    assert.equal(win.metrics.maxDDPct, full.metrics.full.maxDDPct);
    const slicedTrades = result.walkForward.trades
      .filter(trade => trade.window === win.index)
      .map(trade => ({ entryIndex: trade.entryIndex, exitIndex: trade.exitIndex, side: trade.side, pnl: trade.pnl }));
    const fullTrades = full.trades.map(trade => ({
      entryIndex: trade.entryIndex, exitIndex: trade.exitIndex, side: trade.side, pnl: trade.pnl,
    }));
    assert.deepEqual(slicedTrades, fullTrades);
  }
  // 同一窗口、同一种子下，切窗口搜索与完整历史搜索的候选和评分一致。
  const win = result.walkForward.windows[0];
  const lookback = 60;
  const prefix = experimentWarmupForConfig(config) + lookback;
  const sliceStart = Math.max(0, win.trainStart - prefix);
  const windowBars = sliceBars(bars, sliceStart, win.trainEnd + 1);
  const windowMatrix = sliceFeatureMatrix(matrix, sliceStart, win.trainEnd + 1);
  const fullSegments = {
    trainStart: win.trainStart, trainEnd: win.validStart - 1,
    validStart: win.validStart, validEnd: win.validEnd,
    testStart: win.testStart, testEnd: win.testEnd,
  };
  const sliceSegments = {
    trainStart: win.trainStart - sliceStart, trainEnd: win.validStart - 1 - sliceStart,
    validStart: win.validStart - sliceStart, validEnd: win.validEnd - sliceStart,
    testStart: win.testStart - sliceStart, testEnd: win.testEnd - sliceStart,
  };
  const fullSearch = await runFactorSearch({
    featureMatrix: matrix, bars,
    config: { ...config, loopStart: win.trainStart, loopEnd: win.trainEnd, segments: fullSegments },
  });
  const sliceSearch = await runFactorSearch({
    featureMatrix: windowMatrix, bars: windowBars,
    config: {
      ...config, loopStart: win.trainStart - sliceStart, loopEnd: win.trainEnd - sliceStart,
      splitStartIndex: win.trainStart - sliceStart, segments: sliceSegments,
    },
  });
  assert.deepEqual(sliceSearch.candidates.map(item => item.tokens), fullSearch.candidates.map(item => item.tokens));
  assert.deepEqual(sliceSearch.candidates.map(item => item.score), fullSearch.candidates.map(item => item.score));
  for (let i = 0; i < fullSearch.candidates.length; i++) {
    assert.equal(sliceSearch.candidates[i].metrics.train.net, fullSearch.candidates[i].metrics.train.net);
    assert.equal(sliceSearch.candidates[i].metrics.train.trades, fullSearch.candidates[i].metrics.train.trades);
    assert.equal(sliceSearch.candidates[i].metrics.valid.net, fullSearch.candidates[i].metrics.valid.net);
    assert.equal(sliceSearch.candidates[i].metrics.valid.trades, fullSearch.candidates[i].metrics.valid.trades);
  }
});

test('parameter optimization selects train-best params with fixed splits and reproducibility', async () => {
  const bars = makeBars(600);
  const features = ['FOMO', 'DEV'];
  const matrix = computeFeatureMatrix(bars, features);
  const paramSearch = normalizeParamSearch({
    mode: 'grid', maxCombos: 4,
    lookback: { min: 30, max: 60, step: 30 },
    threshold: { min: 0.3, max: 0.8, step: 0.5 },
    minTrades: { min: 1, max: 1, step: 1 },
  });
  assert.equal(paramSearch.lookback.min, 30);
  assert.equal(generateParamCombos(paramSearch, 42).length, 4);
  assert.deepEqual(generateParamCombos(paramSearch, 42), generateParamCombos(paramSearch, 42));
  assert.equal(maxLookbackForConfig({ lookback: 60, paramSearch }), 60);
  assert.equal(maxLookbackForConfig({
    lookback: 60,
    paramSearch: { mode: 'grid', lookback: { min: 30, max: 120, step: 30 } },
  }), 120);
  assert.throws(() => normalizeParamSearch({
    mode: 'grid', lookback: { min: 100, max: 50, step: 10 },
  }), /范围无效/);
  assert.equal(paramLabel({ lookback: 30, threshold: 0.3, minTrades: 1 }), 'LB 30 · TH 0.3 · TR 1');
  assert.deepEqual(defaultParamsFromConfig({ lookback: 45, threshold: 0.7, minTrades: 4 }), {
    lookback: 45, threshold: 0.7, minTrades: 4,
  });

  const config = {
    features, operators: ['SUB', 'ADD'], lookback: 60, threshold: 0.5, minTrades: 1,
    trainRatio: 0.6, validRatio: 0.2, symbol: 'ES', capital: 100000, periodMin: 15,
    fee: 1.75, slippage: 0, candidates: 12, maxLen: 4, seed: 7, mode: 'random',
    paramSearch,
  };
  const first = await runFactorSearch({ featureMatrix: matrix, bars, config });
  const second = await runFactorSearch({ featureMatrix: matrix, bars, config });
  assert.ok(first.candidates.length >= 1);
  assert.deepEqual(
    first.candidates.map(item => ({ tokens: item.tokens, params: item.params, score: item.score })),
    second.candidates.map(item => ({ tokens: item.tokens, params: item.params, score: item.score })),
  );
  const splitKey = item => JSON.stringify(item.metrics.split);
  for (const candidate of first.candidates) {
    assert.ok([30, 60].includes(candidate.params.lookback));
    assert.ok([0.3, 0.8].includes(candidate.params.threshold));
    assert.equal(candidate.params.minTrades, 1);
    assert.equal(splitKey(candidate), splitKey(first.candidates[0]));
    const check = validateTokens(candidate.tokens, { features, maxLen: config.maxLen });
    assert.equal(check.ok, true);
    const values = executeTokens(candidate.tokens, matrix.series, matrix.length);
    const detail = analyzeFactor(bars, values, {
      symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
      lookback: candidate.params.lookback, threshold: candidate.params.threshold,
      minTrades: candidate.params.minTrades, trainRatio: 0.6, validRatio: 0.2,
      splitStartIndex: splitStartForConfig(config), warmup: check.warmup,
      evaluateTest: false, includeDetails: false,
    });
    assert.equal(detail.ok, true);
    assert.equal(detail.score, candidate.score);
    assert.equal(detail.metrics.train.net, candidate.metrics.train.net);
    assert.equal(detail.metrics.valid.net, candidate.metrics.valid.net);
  }
  // 选中参数必须是训练分数最优的参数组合。
  const top = first.candidates[0];
  const checkTop = validateTokens(top.tokens, { features, maxLen: config.maxLen });
  const topValues = executeTokens(top.tokens, matrix.series, matrix.length);
  const combos = generateParamCombos(config.paramSearch, config.seed);
  let best = null;
  for (const params of combos) {
    const analysis = analyzeFactor(bars, topValues, {
      symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
      lookback: params.lookback, threshold: params.threshold, minTrades: params.minTrades,
      trainRatio: 0.6, validRatio: 0.2, splitStartIndex: splitStartForConfig(config),
      warmup: checkTop.warmup, evaluateTest: false, includeDetails: false,
    });
    if (!analysis.ok) continue;
    if (!best || (!!analysis.passed !== !!best.analysis.passed ? !!analysis.passed : analysis.score > best.analysis.score)) {
      best = { params, analysis };
    }
  }
  assert.equal(top.params.lookback, best.params.lookback);
  assert.equal(top.params.threshold, best.params.threshold);
  assert.equal(top.score, best.analysis.score);
  // 修改独立测试段不影响公式、参数或训练分数。
  const changed = bumpBars(bars, top.metrics.split.testStart, bars.length - 1);
  const changedSearch = await runFactorSearch({
    featureMatrix: computeFeatureMatrix(changed, features), bars: changed, config,
  });
  assert.deepEqual(changedSearch.candidates.map(item => item.tokens), first.candidates.map(item => item.tokens));
  assert.deepEqual(changedSearch.candidates.map(item => item.params), first.candidates.map(item => item.params));
  assert.deepEqual(changedSearch.candidates.map(item => item.score), first.candidates.map(item => item.score));
  // 带参数优化起点的 Pine 导出与完整快速评分一致。
  const quick = analyzeFactor(bars, topValues, {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: top.params.lookback, threshold: top.params.threshold, minTrades: top.params.minTrades,
    trainRatio: 0.6, validRatio: 0.2, splitStartIndex: splitStartForConfig(config),
    warmup: checkTop.warmup, evaluateTest: true, includeDetails: true,
  });
  const src = buildPineSource(top, {
    capital: 100000, fee: 1.75, slippage: 0, pointValue: 50,
    warmup: experimentWarmupForConfig(config), lookback: top.params.lookback,
    threshold: top.params.threshold, startBar: splitStartForConfig(config) - 1,
  });
  const out = await runInThread(PineTS, preprocessBacktestPine(src), toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
  const closed = out.strategy?.closed || [];
  assert.equal(closed.length, quick.trades.length);
  if (closed.length) assert.equal(closed[0].entry_bar, quick.trades[0].entryIndex);

  const wfConfig = {
    ...config,
    mode: 'random', candidates: 8, maxLen: 4, seed: 17, minTrades: 1,
    runMode: 'walkforward', wfWarmupBars: 100, wfTrainBars: 180, wfTestBars: 60, wfStepBars: 60,
  };
  const wf = await runWalkForward({ featureMatrix: matrix, bars, config: wfConfig });
  const testedWindows = wf.walkForward.windows.filter(item => item.status === 'tested');
  assert.ok(testedWindows.length >= 1);
  for (const win of testedWindows) {
    assert.ok(win.frozen?.params && Number.isFinite(win.frozen.params.lookback));
    assert.ok(Number.isFinite(win.metrics.net));
  }
});

test('ordinary candidate 1m/Tick recheck summary and diff are explicit', async () => {
  const bars = makeBars(320);
  const matrix = computeFeatureMatrix(bars, ['RET']);
  const tokens = ['RET'];
  const check = validateTokens(tokens, { features: ['RET'] });
  const values = executeTokens(tokens, matrix.series, matrix.length);
  const quick = analyzeFactor(bars, values, {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, minTrades: 2, trainRatio: 0.6, validRatio: 0.2,
    splitStartIndex: splitStartForConfig({ features: ['RET'], operators: ['SUB', 'ADD'], lookback: 60 }),
    warmup: check.warmup, evaluateTest: true, includeDetails: true,
  });
  const src = buildPineSource({ tokens, expr: 'RET', name: 'Recheck' }, {
    capital: 100000, fee: 1.75, slippage: 0, pointValue: 50, warmup: 20, lookback: 60, threshold: 0.5,
  });
  const out = await runInThread(PineTS, preprocessBacktestPine(src), toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
  const summary = summarizeStrategyRecheck({
    mode: '1m', bars, strategy: out.strategy, src, symbol: 'ES', contractSymbol: 'ES', spanMs: 15 * 60_000,
  });
  assert.ok(summary.sum);
  assert.equal(summary.dataFingerprint, fingerprintBars(bars));
  assert.equal(summary.range.total, bars.length);
  assert.equal(summary.closed, out.strategy.closed.length);
  assert.equal(summary.versions.engine, 'factor-score-3');
  const diff = diffRecheckSummary({
    net: quick.metrics.full.netRealized,
    trades: quick.trades.length,
    open: quick.openPosition ? 1 : 0,
    maxDD: quick.metrics.full.maxDD,
  }, summary);
  assert.ok(['matched', 'different'].includes(diff.status));
  assert.ok(Number.isFinite(diff.diff.net));
  assert.equal(diff.exact.net, summary.sum.net);
  assert.equal(diff.quick.trades, quick.trades.length);
  const identical = diffRecheckSummary(
    { net: 100, trades: 5, open: 0 },
    { sum: { net: 100, trades: 5 }, closed: 5, open: 0 },
  );
  assert.equal(identical.status, 'matched');
  assert.equal(identical.diff.net, 0);
  assert.equal(identical.diff.trades, 0);
  const different = diffRecheckSummary(
    { net: 100, trades: 5, open: 0 },
    { sum: { net: 95, trades: 6 }, closed: 6, open: 0 },
  );
  assert.equal(different.status, 'different');
  assert.equal(different.diff.trades, 1);
});

test('shared analysis framework enforces causal bounds, freshness and FDR', () => {
  const splits = computeSplits({ length: 300, startIndex: 30, trainRatio: 0.6, validRatio: 0.2 });
  const unfrozen = resolveVisibleRange({ splits, frozen: false, visibleEndIndex: 299, barCount: 300 });
  assert.equal(unfrozen.visibleEndIndex, splits.validEnd);
  assert.equal(unfrozen.test, null);
  assert.ok(unfrozen.valid && unfrozen.valid.end === splits.validEnd);
  const frozen = resolveVisibleRange({ splits, frozen: true, visibleEndIndex: 299, barCount: 300 });
  assert.equal(frozen.visibleEndIndex, 299);
  assert.equal(frozen.test.start, splits.testStart);
  assert.equal(frozen.test.end, splits.testEnd);

  const derived = computeAnalysisSplits({
    length: 300,
    options: { splitStartIndex: 30, warmup: 0, lookback: 30, trainRatio: 0.6, validRatio: 0.2 },
  });
  assert.equal(derived.trainStart, splits.trainStart);
  assert.equal(derived.validEnd, splits.validEnd);
  assert.equal(derived.testStart, splits.testStart);

  const bh = benjaminiHochberg([0.01, 0.04, 0.2]);
  assert.deepEqual(bh.map(item => item.q), [0.03, 0.06, 0.2]);
  assert.equal(bh[0].reject, true);
  assert.equal(bh[2].reject, false);
  assert.ok(twoSidedPValue(1.96) < 0.06 && Math.abs(twoSidedPValue(0) - 1) < 1e-4);

  const snapshot = { profileId: 'p', symbol: 'ES', periodMin: 15, bars: 300, fingerprint: 'abc' };
  const envelope = buildAnalysisEnvelope({
    type: 'ic', candidate: { id: 'c1', expr: 'RET', tokens: ['RET'], params: { lookback: 30, threshold: 0.5 } },
    dataSnapshot: snapshot, usedRanges: ['train', 'valid'], summary: { ok: true }, frozen: false,
  });
  assert.equal(envelope.type, 'ic');
  assert.equal(envelope.version, 'factor-ic-2');
  assert.equal(envelope.tokens[0], 'RET');
  const fresh = evaluateAnalysisFreshness(envelope, {
    tokens: ['RET'], params: { lookback: 30, threshold: 0.5 }, dataSnapshot: snapshot, frozen: false,
  });
  assert.equal(fresh.fresh, true);
  assert.ok(evaluateAnalysisFreshness(envelope, {
    tokens: ['RET'], params: { lookback: 30, threshold: 0.6 }, dataSnapshot: snapshot, frozen: false,
  }).reasons.includes('params'));
  assert.ok(evaluateAnalysisFreshness(envelope, {
    tokens: ['RET'], params: { lookback: 30, threshold: 0.5 }, dataSnapshot: { ...snapshot, fingerprint: 'def' }, frozen: false,
  }).stale);
  assert.ok(evaluateAnalysisFreshness(envelope, { frozen: true }).reasons.includes('scope_expanded_after_freeze'));
  const oldVersion = { ...envelope, version: 'factor-ic-0' };
  assert.ok(evaluateAnalysisFreshness(oldVersion, { dataSnapshot: snapshot }).reasons.includes('analysis_version'));
  assert.match(describeAnalysisFreshness(evaluateAnalysisFreshness(oldVersion, { dataSnapshot: snapshot })), /版本/);
  const config = { symbol: 'ES', periodMin: 15, fee: 1.75, features: ['RET'], operators: ['SUB', 'ADD'], micro: false, pf: false };
  const configured = buildAnalysisEnvelope({
    type: 'ic', config, candidate: { id: 'c1', expr: 'RET', tokens: ['RET'], params: { lookback: 30, threshold: 0.5 } },
    dataSnapshot: snapshot,
  });
  assert.equal(evaluateAnalysisFreshness(configured, { config, dataSnapshot: snapshot }).fresh, true);
  assert.ok(evaluateAnalysisFreshness(configured, { config: { ...config, fee: 2.5 }, dataSnapshot: snapshot }).reasons.includes('config'));
});

test('IC / Rank IC computes predictive stats with causal test isolation and overlap correction', () => {
  const bars = makeBars(360);
  const n = bars.length;
  const ret = new Float64Array(n);
  for (let i = 0; i < n - 1; i++) ret[i] = Math.log(bars[i + 1].close / bars[i].close);
  const splits = computeSplits({ length: n, startIndex: 30, trainRatio: 0.6, validRatio: 0.2 });

  const forward = forwardReturns(bars, 5, { visibleEndIndex: 120 });
  assert.ok(Number.isFinite(forward[0]));
  assert.ok(Number.isFinite(forward[115]));
  assert.ok(Number.isNaN(forward[116]));
  assert.ok(Number.isNaN(forward[120]));

  const fixed = [1, 2, 2, 3];
  assert.deepEqual(Array.from(rankValues(fixed)), [1, 2.5, 2.5, 4]);
  const pear = pearsonCorrelation([1, 2, 3], [2, 4, 6]);
  assert.ok(Math.abs(pear.value - 1) < 1e-12);
  assert.equal(pear.samples, 3);
  const neg = pearsonCorrelation([1, 2, 3], [6, 4, 2]);
  assert.ok(Math.abs(neg.value + 1) < 1e-12);
  assert.equal(spearmanCorrelation([1, 2, 3], [6, 4, 2]).value, -1);

  const ic = computeFactorIc(ret, bars, { splits, frozen: false, horizons: [1, 3], icBlockBars: 20 });
  assert.equal(ic.ok, true);
  assert.equal(ic.status, 'ok');
  assert.ok(Math.abs(ic.summary.ranges.train['1'].pearson.value - 1) < 1e-5);
  assert.ok(Math.abs(ic.summary.ranges.valid['1'].pearson.value - 1) < 1e-5);
  assert.equal(ic.summary.ranges.test, undefined);
  assert.ok(ic.summary.ranges.valid['1'].samples > 0);
  assert.ok(ic.summary.ranges.valid['1'].pearson.qValue != null);
  assert.ok(ic.summary.multipleTesting.tests >= 4);
  assert.equal(ic.summary.ranges.train['1'].pearson.value, 1);
  assert.ok(ic.summary.ranges.train['1'].rankIc.value > 0.95);
  assert.ok(summarizeIcByRange(ic).train.length === 2);

  const negIc = computeFactorIc(Float64Array.from(ret, value => -value), bars, {
    splits, frozen: false, horizons: [1],
  });
  assert.ok(Math.abs(negIc.summary.ranges.train['1'].pearson.value + 1) < 1e-5);

  // 零方差、超长 horizon 不崩溃。
  const zero = computeFactorIc(new Float64Array(n), bars, { splits, frozen: false, horizons: [1] });
  assert.equal(zero.status, 'insufficient_data');
  assert.equal(zero.summary.ranges.train['1'].pearson.value, null);
  const tooLong = computeFactorIc(ret, bars, { splits, frozen: false, horizons: [1000] });
  assert.equal(tooLong.status, 'insufficient_data');
  assert.equal(tooLong.summary.ranges.train['1000'].samples, 0);

  // 修改测试段行情/测试段因子值，不改变未冻结 IC 的训练/验证结果。
  const changedBars = bumpBars(bars, splits.testStart, n - 1);
  const changedValues = Float64Array.from(ret, (value, i) => (i >= splits.testStart ? value * 10 + i : value));
  const changedUnfrozen = computeFactorIc(changedValues, changedBars, {
    splits, frozen: false, horizons: [1, 3], icBlockBars: 20,
  });
  assert.deepEqual(changedUnfrozen.summary.ranges.train, ic.summary.ranges.train);
  assert.deepEqual(changedUnfrozen.summary.ranges.valid, ic.summary.ranges.valid);
  const frozenIc = computeFactorIc(ret, bars, { splits, frozen: true, horizons: [1] });
  assert.ok(frozenIc.summary.ranges.test);
  assert.equal(frozenIc.summary.usedRanges.includes('test'), true);
  assert.ok(frozenIc.warnings.length === 0);
  const nw = neweyWestCorrelationStat([1, 2, 3, 4, 5], [2, 3, 4, 5, 6], { lag: 2 });
  assert.ok(Number.isFinite(nw.tStat) && Number.isFinite(nw.pValue));
});

test('FL-10 cross-symbol validates ES/NQ/GC with UTC alignment, own contracts and no unfrozen reads', async () => {
  assert.equal(canonicalSymbol('XAUUSD'), 'GC');
  assert.equal(canonicalSymbol('MES'), 'ES');
  assert.equal(canonicalSymbol('NQ'), 'NQ');
  const bars = makeBars(420, 15 * 60_000);
  const splits = computeSplits({ length: bars.length, startIndex: 60, trainRatio: 0.6, validRatio: 0.2 });
  const testRange = {
    startTs: bars[splits.testStart].timestamp,
    endTs: bars[splits.testEnd].timestamp,
  };
  const scaleBars = (factor) => bars.map(bar => ({
    ...bar, open: bar.open * factor, high: bar.high * factor, low: bar.low * factor, close: bar.close * factor,
  }));
  const barsMap = { 'p-es': bars, 'p-nq': scaleBars(20), 'p-gc': scaleBars(40) };
  const profiles = [
    { id: 'p-es', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-nq', symbol: 'NQ', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-gc', symbol: 'XAUUSD', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
  ];
  const candidate = {
    id: 'c-cross', expr: 'RET', tokens: ['RET'], name: 'RET',
    params: { lookback: 30, threshold: 0.2, minTrades: 1 },
    metrics: { train: { trades: 50 }, valid: { trades: 10 } },
  };
  const config = {
    features: ['RET'], operators: ['SUB', 'ADD'], symbol: 'ES', periodMin: 15, capital: 100000,
    fee: 1.75, slippage: 0, minTrades: 1, maxLen: 4, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2,
  };
  let loaded = 0;
  const loadBars = async ({ profile }) => {
    loaded++;
    const raw = barsMap[profile.id].map(bar => ({ ...bar }));
    return { bars: raw, truncated: false };
  };
  const blocked = await runCrossSymbolValidation({
    candidate, config, profiles, primaryProfileId: 'p-es', primarySymbol: 'ES',
    frozen: false, testRange, loadBars,
  });
  assert.equal(blocked.type, 'crossSymbol');
  assert.equal(blocked.status, 'blocked');
  assert.equal(loaded, 0);
  assert.equal(blocked.summary.symbols.length, 0);

  const result = await runCrossSymbolValidation({
    candidate, config, profiles, primaryProfileId: 'p-es', primarySymbol: 'ES',
    frozen: true, testRange, loadBars,
  });
  assert.equal(result.type, 'crossSymbol');
  assert.ok(['ok', 'partial'].includes(result.status));
  assert.equal(result.usedRanges.includes('test'), true);
  assert.equal(result.summary.symbols.length, 3);
  assert.equal(loaded, 3);
  assert.deepEqual(result.summary.symbols.map(item => item.symbol), ['ES', 'NQ', 'GC']);
  assert.equal(result.summary.symbols[0].contract.fee, 1.75);
  assert.equal(result.summary.symbols[2].contract.fee, 2.3);
  assert.equal(result.summary.symbols[0].contract.pointValue, 50);
  assert.equal(result.summary.symbols[1].contract.pointValue, 20);
  assert.equal(result.summary.symbols[2].contract.pointValue, 100);
  for (const item of result.summary.symbols) {
    assert.equal(item.status, 'ok');
    assert.ok(Number.isFinite(item.metrics.netPct));
    assert.ok(item.dataSnapshot.fingerprint);
    assert.equal(item.alignmentInfo.requestedStartTs, testRange.startTs);
    assert.equal(item.alignmentInfo.requestedEndTs, testRange.endTs);
    assert.ok(item.actualRange.startTs >= testRange.startTs && item.actualRange.endTs <= testRange.endTs);
  }
  assert.ok(Number.isFinite(result.summary.stability.stabilityScore));

  // 缺少品种时 partial 并说明原因。
  const partial = await runCrossSymbolValidation({
    candidate, config, profiles: profiles.slice(0, 2), primaryProfileId: 'p-es', primarySymbol: 'ES',
    frozen: true, testRange, loadBars,
  });
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.summary.missing, ['GC']);
  assert.ok(partial.warnings.some(text => /GC/.test(text)));

  // 对齐只取请求区间内，不把之后的数据算作测试。
  const aligned = alignCrossSymbolRange({
    bars: bars.slice(splits.testStart - 10, splits.testEnd + 30), testStartTs: testRange.startTs,
    testEndTs: testRange.endTs, requiredWarmupBars: 5, periodMin: 15,
  });
  assert.equal(aligned.ok, true);
  assert.equal(aligned.testStartIndex, 10);
  assert.equal(aligned.actualEndTs, testRange.endTs);
  assert.equal(aligned.enoughWarmup, true);
  const resolved = resolveCrossSymbols(profiles, 'ES', { primaryProfileId: 'p-es' });
  assert.deepEqual(resolved.missing, []);
  assert.equal(resolved.symbols.find(item => item.symbol === 'GC').profile.id, 'p-gc');
  const stability = summarizeCrossSymbolStability(result.summary.symbols);
  assert.equal(stability.evaluated, 3);
});

test('FL-12 correlation and complete-link dedup avoid chaining and never use test to pick pool', () => {
  const bars = makeBars(360);
  const matrix = computeFeatureMatrix(bars, ['RET', 'FOMO', 'DEV']);
  const ret = matrix.series.RET;
  const rows = ['c1', 'c2', 'c3', 'c4'].map((id, index) => ({
    id, expr: index === 1 ? 'RET RET MUL' : (index === 2 ? 'DEV' : (index === 3 ? 'RET NEG' : 'RET')),
    tokens: ['RET'], params: { lookback: 30, threshold: 0.5 },
    passed: true, validPassed: true,
    screenScore: index === 0 ? 20 : 10,
    metrics: {
      train: { trades: 20, netPct: 5 }, valid: { trades: 6, netPct: 2, maxDDPct: index === 0 ? 0.05 : 0.2 },
      test: { netPct: index === 0 ? -50 : 99 },
    },
  }));
  const valuesMap = {
    c1: ret,
    c2: Float64Array.from(ret, value => value * 13 - 4),
    c3: matrix.series.DEV,
    c4: Float64Array.from(ret, value => -value),
  };
  const direct = factorValueCorrelation(ret, valuesMap.c2);
  assert.ok(Math.abs(direct.pearson - 1) < 1e-6);
  assert.ok(Math.abs(direct.spearman - 1) < 1e-6);
  const constant = factorValueCorrelation(new Float64Array(bars.length), ret);
  assert.equal(constant.pearson, null);
  assert.equal(constant.reason, 'zero_variance');
  const agreement = signalAgreement(ret, valuesMap.c2, { visibleEndIndex: bars.length - 1, lookback: 30, threshold: 0.5 });
  assert.ok(agreement.nonzeroAgreement > 0.95);
  const returnsCorr = equityReturnCorrelation([100, 101, 103, 102], [100, 101.5, 104, 103], {});
  assert.ok(returnsCorr.pearson > 0.9);

  const corr = correlationMatrix(rows, valuesMap, {
    visibleEndIndex: bars.length - 1,
    bars,
    thresholds: { factor: 0.95, signal: 0.85, returns: 0.9 },
  });
  assert.equal(corr.pairs.length, 6);
  const c12 = corr.pairs.find(pair => (pair.a === 'c1' && pair.b === 'c2') || (pair.a === 'c2' && pair.b === 'c1'));
  assert.equal(c12.duplicate, true);
  assert.ok(c12.valueCorrelation > 0.999);
  const c14 = corr.pairs.find(pair => (pair.a === 'c1' && pair.b === 'c4') || (pair.a === 'c4' && pair.b === 'c1'));
  assert.ok(c14.valueCorrelation < -0.999);
  assert.equal(c14.duplicate, false);

  const grouping = groupRedundantCandidates(rows, corr, { factor: 0.95, signal: 0.85, returns: 0.9 });
  assert.equal(grouping.algorithm, 'complete-link-threshold');
  assert.equal(grouping.duplicateOf.c2, 'c1');
  assert.equal(grouping.groups.find(group => group.members.includes('c1')).representativeId, 'c1');
  // 代表候选选择只看训练/验证：c1 的测试段极差，仍因验证筛选分/回撤更优成为代表。
  assert.equal(pickRepresentative(['c1', 'c2'], Object.fromEntries(rows.map(row => [row.id, row]))), 'c1');

  // 链式 A-B、B-C 高相关但 A-C 低相关：complete-link 不合并为同一组。
  const chainRows = ['A', 'B', 'C'].map(id => ({
    id, expr: id, tokens: ['RET'], passed: true, validPassed: true, screenScore: 1,
    metrics: { train: { trades: 10 }, valid: { trades: 3, maxDDPct: 0.1 } },
  }));
  const chainCorrelation = {
    thresholds: { factor: 0.9, signal: 0.85, returns: 0.9 },
    pairs: [
      { a: 'A', b: 'B', valueCorrelation: 0.96, nonzeroAgreement: 0.2, returnCorrelation: 0.1 },
      { a: 'B', b: 'C', valueCorrelation: 0.95, nonzeroAgreement: 0.2, returnCorrelation: 0.1 },
      { a: 'A', b: 'C', valueCorrelation: 0.1, nonzeroAgreement: 0.2, returnCorrelation: 0.1 },
    ],
  };
  const chainGroups = groupRedundantCandidates(chainRows, chainCorrelation, { factor: 0.9, signal: 0.85, returns: 0.9 });
  assert.equal(chainGroups.groups.length, 2);
  assert.equal(chainGroups.redundantCandidates, 1);
  assert.ok(!Object.keys(chainGroups.duplicateOf).includes('C'));

  const candidateList = [
    { id: 'a', expr: 'RET', tokens: ['RET'], params: { lookback: 30, threshold: 0.5 }, passed: true, validPassed: true, screenScore: 10, metrics: { valid: { trades: 5, maxDDPct: 0.1 } } },
    { id: 'b', expr: 'FOMO', tokens: ['FOMO'], params: { lookback: 30, threshold: 0.5 }, passed: true, validPassed: true, screenScore: 8, metrics: { valid: { trades: 4, maxDDPct: 0.2 } } },
  ];
  const run = runCorrelationAnalysis({
    candidates: candidateList, bars, config: { features: ['RET', 'FOMO'], maxLen: 4 },
    visibleEndIndex: 200, options: { maxCandidates: 10, usedRanges: ['train', 'valid'] },
  });
  assert.equal(run.type, 'correlation');
  assert.equal(run.version, 'factor-correlation-2');
  assert.equal(run.status, 'ok');
  assert.deepEqual(run.usedRanges, ['train', 'valid']);
  assert.equal(run.summary.testNotUsedForPool, true);
  assert.equal(run.summary.candidateIds.length, 2);
  assert.equal(candidateList[0].id, 'a');
  assert.equal(Array.isArray(run.summary.pairs), true);
  // 修改可见边界之后的行情不改变分析结果（未冻结训练/验证隔离）。
  const changedBars = bumpBars(bars, 201, bars.length - 1);
  const runChanged = runCorrelationAnalysis({
    candidates: candidateList, bars: changedBars, config: { features: ['RET', 'FOMO'], maxLen: 4 },
    visibleEndIndex: 200, options: { maxCandidates: 10, usedRanges: ['train', 'valid'] },
  });
  assert.deepEqual(runChanged.summary.pairs, run.summary.pairs);
  assert.deepEqual(runChanged.summary.groups, run.summary.groups);
});

test('FL-14 robustness bootstrap, cost grid and parameter perturbation are deterministic and bounded', async () => {
  const pnls = [12, -4, 8, -6, 15, -2, 5, -8, 9, -3, 7, -5, 11, -1, 6, -7, 10, -4, 13, -2];
  const a = bootstrapTradePnl(pnls, { iterations: 200, seed: 7, mode: 'stationary', blockSize: 4 });
  const b = bootstrapTradePnl(pnls, { iterations: 200, seed: 7, mode: 'stationary', blockSize: 4 });
  assert.equal(a.ok, true);
  assert.deepEqual(a.summary, b.summary);
  assert.equal(a.completed, 200);
  assert.ok(a.summary.probabilityNetNonPositive >= 0 && a.summary.probabilityNetNonPositive <= 1);
  assert.ok(a.summary.maxDrawdown.p95 >= a.summary.maxDrawdown.p05);
  const block = bootstrapTradePnl(pnls, { iterations: 50, seed: 7, mode: 'block', blockSize: 3 });
  assert.equal(block.ok, true);
  const iid = bootstrapTradePnl(pnls, { iterations: 50, seed: 7, mode: 'iid' });
  assert.equal(iid.ok, true);
  const insufficient = bootstrapTradePnl([10, -5, 3], { minTrades: 10 });
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.status, 'insufficient_data');
  assert.match(insufficient.warnings[0], /少于最小样本|不足/);

  const bars = makeBars(360);
  const matrix = computeFeatureMatrix(bars, ['RET']);
  const values = matrix.series.RET;
  const config = {
    features: ['RET'], operators: ['SUB', 'ADD'], symbol: 'ES', periodMin: 15, capital: 100000,
    fee: 1.75, slippage: 0.2, minTrades: 1, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2, maxLen: 4, seed: 11,
  };
  const candidate = {
    id: 'c-rob', expr: 'RET', tokens: ['RET'], name: 'RET',
    params: { lookback: 30, threshold: 0.2, minTrades: 1 },
  };
  const baseOptions = {
    symbol: 'ES', micro: false, capital: 100000, periodMin: 15, fee: 1.75, slippage: 0.2,
    trainRatio: 0.6, validRatio: 0.2, lookback: 30, threshold: 0.2, minTrades: 1,
    splitStartIndex: 30, warmup: 0,
  };
  const cost = costSensitivity({
    bars, values, config, baseOptions, frozen: true,
    grid: { feeMultipliers: [1, 1.5, 2], slippageMultipliers: [1] },
    params: candidate.params,
  });
  assert.equal(cost.ok, true);
  assert.equal(cost.rows.length, 3);
  assert.equal(cost.status, 'ok');
  assert.ok(cost.rows[2].net <= cost.rows[1].net + 1e-9);
  assert.ok(cost.rows[1].net <= cost.rows[0].net + 1e-9);
  assert.equal(cost.rows[1].trades, cost.rows[0].trades);

  const frozenParams = { lookback: 30, threshold: 0.2, minTrades: 2 };
  const before = JSON.stringify(frozenParams);
  const pert = parameterPerturbation({
    bars, values, config, params: frozenParams, baseOptions, frozen: true,
    options: { percentages: [-0.2, -0.1, 0.1, 0.2], paramSearch: { lookback: { min: 20, max: 40 } } },
  });
  assert.equal(pert.ok, true);
  assert.equal(JSON.stringify(frozenParams), before);
  assert.ok(pert.rows.some(row => row.changed[0] === 'lookback' && row.lookback === 24));
  assert.ok(pert.rows.some(row => row.changed[0] === 'lookback' && row.lookback === 36));
  assert.ok(pert.rows.some(row => row.changed[0] === 'threshold'));
  assert.ok(pert.rows.every(row => row.lookback >= 20 && row.lookback <= 40));
  assert.ok(pert.summary.positiveRatio != null);

  const run1 = runRobustnessAnalysis({
    candidate, bars, config, frozen: false,
    options: {
      baseOptions, warmup: 0, splitStartIndex: 30, seed: 11,
      bootstrap: { iterations: 100, seed: 11, mode: 'stationary' },
      costGrid: { feeMultipliers: [1, 1.5], slippageMultipliers: [1] },
      perturbation: { percentages: [-0.1, 0.1] },
    },
  });
  const run2 = runRobustnessAnalysis({
    candidate, bars, config, frozen: false,
    options: {
      baseOptions, warmup: 0, splitStartIndex: 30, seed: 11,
      bootstrap: { iterations: 100, seed: 11, mode: 'stationary' },
      costGrid: { feeMultipliers: [1, 1.5], slippageMultipliers: [1] },
      perturbation: { percentages: [-0.1, 0.1] },
    },
  });
  assert.equal(run1.type, 'robustness');
  assert.equal(run1.version, 'factor-robustness-2');
  assert.equal(run1.status, 'ok');
  assert.deepEqual(run1.usedRanges, ['train', 'valid']);
  assert.deepEqual(run1.summary, run2.summary);
  assert.equal(run1.summary.bootstrap.seed, 11);
  assert.ok(run1.summary.costSensitivity.rows.length >= 1);
  assert.ok(run1.summary.parameterPerturbation.rows.length >= 1);
  assert.equal(run1.summary.base.testIncluded, false);
  assert.equal(run1.summary.components.warning.includes('研究稳健性报告'), true);

  const split = computeSplits({ length: bars.length, startIndex: 30, trainRatio: 0.6, validRatio: 0.2 });
  const changedBars = bumpBars(bars, split.testStart, bars.length - 1);
  const runChanged = runRobustnessAnalysis({
    candidate, bars: changedBars, config, frozen: false,
    options: {
      baseOptions, warmup: 0, splitStartIndex: 30, seed: 11,
      bootstrap: { iterations: 100, seed: 11, mode: 'stationary' },
      costGrid: { feeMultipliers: [1, 1.5], slippageMultipliers: [1] },
      perturbation: { percentages: [-0.1, 0.1] },
    },
  });
  assert.deepEqual(runChanged.summary, run1.summary);
  const runFrozen = runRobustnessAnalysis({
    candidate, bars, config, frozen: true,
    options: {
      baseOptions, warmup: 0, splitStartIndex: 30, seed: 11,
      bootstrap: { iterations: 100, seed: 11, mode: 'stationary' },
      costGrid: { feeMultipliers: [1, 1.5], slippageMultipliers: [1] },
      perturbation: { percentages: [-0.1, 0.1] },
    },
  });
  assert.deepEqual(runFrozen.usedRanges, ['train', 'valid', 'test']);
  assert.equal(runFrozen.summary.base.testIncluded, true);
  const summarized = summarizeRobustness({ base: { trades: 20 }, bootstrap: insufficient });
  assert.equal(summarized.status, 'partial');
});

test('analysis results are sanitized in history and wired into factor lab UI', () => {
  const envelope = buildAnalysisEnvelope({
    type: 'ic',
    candidate: { id: 'c1', expr: 'RET', tokens: ['RET'], params: { lookback: 30, threshold: 0.5 } },
    dataSnapshot: { profileId: 'p', symbol: 'ES', periodMin: 15, bars: 300, fingerprint: 'fp' },
    usedRanges: ['train', 'valid'],
    summary: { ranges: { train: { 1: { pearson: { value: 0.1 } } } }, extra: '<script>alert(1)</script>' },
    warnings: ['safe'],
    frozen: false,
  });
  const record = {
    id: 'exp-analysis', at: Date.now(), config: { symbol: 'ES', periodMin: 15 }, results: [],
    versions: factorVersions(), dataSnapshot: { profileId: 'p', symbol: 'ES', periodMin: 15, bars: 300, fingerprint: 'fp' },
    analyses: {
      ic: { c1: envelope },
      correlation: { ...envelope, type: 'correlation', version: 'factor-correlation-2' },
      robustness: { c1: { ...envelope, type: 'robustness', version: 'factor-robustness-2' } },
      crossSymbol: { c1: { ...envelope, type: 'crossSymbol', version: 'factor-cross-symbol-4' } },
    },
  };
  const sanitized = sanitizeImportedHistory([record]);
  assert.equal(sanitized.length, 1);
  assert.equal(sanitized[0].analyses.ic.c1.type, 'ic');
  assert.equal(sanitized[0].analyses.crossSymbol.c1.type, 'crossSymbol');
  assert.equal(sanitized[0].analyses.correlation.type, 'correlation');
  assert.equal(sanitized[0].analyses.robustness.c1.version, 'factor-robustness-2');
  const stale = evaluateAnalysisFreshness(sanitized[0].analyses.ic.c1, {
    tokens: ['RET'], params: { lookback: 30, threshold: 0.5 }, dataSnapshot: record.dataSnapshot, frozen: false,
  });
  assert.equal(stale.fresh, true);

  const ui = read('app/src/factorLabUi.js');
  for (const marker of [
    'factorIcBtn', 'factorCrossBtn', 'factorCorrelationBtn', 'factorRobustnessBtn',
    'factorAnalysisCancel', 'runAnalysis', 'requestAnalysisWorker', 'factorFilter',
    'factor.results.filter.unique', 'duplicateMap', 'evaluateAnalysisFreshness', 'describeAnalysisFreshness',
    'ensureFactorTickAvailability', 'applyFactorTickButtonState', 'factorRecheckTick',
  ]) assert.ok(ui.includes(marker), `UI missing ${marker}`);
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorAnalysis.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorIc.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorCrossSymbol.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorCorrelation.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorRobustness.js')));
  const worker = read('app/src/factorWorker.js');
  for (const marker of ['handleAnalysisMessage', 'computeFactorIc', 'runCrossSymbolValidation', 'runCorrelationAnalysis', 'runRobustnessAnalysis', 'analysisProgress']) {
    assert.ok(worker.includes(marker), `worker missing ${marker}`);
  }
  assert.match(read('app/src/factorVersion.js'), /FACTOR_LAB_VERSION = '2\.2\.3'/);
  assert.match(read('app/src/factorHistorySchema.js'), /sanitizeAnalyses/);
});

test('FL-10 regression: close-boundary fetch, partial coverage and frozen minTrades', async () => {
  const stepMs = 5 * 60_000;
  const bars = makeBars(220, stepMs);
  const testStartIndex = 120;
  const testEndIndex = 190;
  const testRange = {
    startTs: bars[testStartIndex].timestamp,
    endTs: bars[testEndIndex].timestamp,
  };
  // NQ 在测试区间内部缺失 19 根 5m K 线（95 分钟）。
  const nqBars = bars.filter((_, index) => !(index >= 140 && index < 159));
  const profiles = [
    { id: 'p-es', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-nq', symbol: 'NQ', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-gc', symbol: 'GC', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
  ];
  const requestedEnds = [];
  const loadBars = async ({ profile, requestedEndTs }) => {
    requestedEnds.push(requestedEndTs);
    const source = profile.id === 'p-nq' ? nqBars : bars;
    // 模拟 fetchStrategyRange 的 5m 安全收盘边界：endTs 必须覆盖最后一根 K 线收盘。
    const safeEnd = Math.floor((requestedEndTs - (stepMs - 60_000)) / stepMs) * stepMs;
    return { bars: source.filter(bar => bar.timestamp <= safeEnd), truncated: false };
  };
  const candidate = {
    id: 'c-cross-reg', expr: 'RET', tokens: ['RET'], name: 'RET',
    params: { lookback: 20, threshold: 0, minTrades: 3 },
  };
  const config = {
    features: ['RET'], operators: ['SUB', 'ADD'], symbol: 'ES', periodMin: 5, capital: 100000,
    fee: 1.75, slippage: 0, minTrades: 20, maxLen: 4, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2,
  };
  const result = await runCrossSymbolValidation({
    candidate, config, profiles, primaryProfileId: 'p-es', primarySymbol: 'ES',
    frozen: true, testRange, loadBars, expectedBars: 71,
  });
  assert.ok(requestedEnds.length === 3);
  for (const endTs of requestedEnds) {
    assert.equal(endTs, testRange.endTs + stepMs - 60_000);
  }
  const es = result.summary.symbols.find(item => item.symbol === 'ES');
  const nq = result.summary.symbols.find(item => item.symbol === 'NQ');
  const gc = result.summary.symbols.find(item => item.symbol === 'GC');
  assert.equal(es.status, 'ok');
  assert.equal(es.actualRange.bars, 71);
  assert.equal(es.coverage.expectedBars, 71);
  assert.equal(es.coverage.missingBars, 0);
  assert.equal(es.coverage.complete, true);
  assert.equal(gc.status, 'ok');
  assert.equal(gc.actualRange.bars, 71);
  assert.equal(nq.status, 'partial');
  assert.equal(nq.actualRange.bars, 52);
  assert.equal(nq.coverage.expectedBars, 71);
  assert.equal(nq.coverage.actualBars, 52);
  assert.equal(nq.coverage.missingBars, 19);
  assert.equal(nq.coverage.internalGapBars, 19);
  assert.equal(nq.coverage.complete, false);
  assert.equal(nq.passed, false);
  assert.match(nq.reason, /覆盖不完整/);
  assert.equal(result.status, 'partial');
  assert.equal(result.summary.stability.evaluated, 2);
  assert.equal(result.summary.stability.partialSymbols, 1);
  // 候选冻结参数 minTrades=3 优先于实验默认 minTrades=20。
  assert.equal(result.summary.minTrades, 3);
  assert.ok(!/最小 20/.test(es.reason || ''));
});

test('FL-12 regression: each candidate signal uses its own frozen parameters', () => {
  const bars = makeBars(300);
  const n = bars.length;
  const a = Float64Array.from({ length: n }, (_, i) => Math.sin(i / 5) + 0.4 * Math.sin(i / 11));
  const b = Float64Array.from({ length: n }, (_, i) => Math.sin(i / 5) + 0.4 * Math.sin(i / 11) + 0.35 * Math.sin(i / 2.7));
  const rows = [
    { id: 'A', expr: 'A', tokens: ['RET'], params: { lookback: 30, threshold: 0.2 }, passed: true, validPassed: true, screenScore: 10, metrics: { valid: { trades: 5, maxDDPct: 0.1 } } },
    { id: 'B', expr: 'B', tokens: ['RET'], params: { lookback: 30, threshold: 10 }, passed: true, validPassed: true, screenScore: 9, metrics: { valid: { trades: 5, maxDDPct: 0.1 } } },
  ];
  const sameParams = signalAgreement(a, b, { visibleEndIndex: n - 1, lookback: 30, threshold: 0.2 });
  assert.ok(sameParams.nonzeroAgreement > 0.85);
  const ownParams = signalAgreement(a, b, {
    visibleEndIndex: n - 1, lookbackA: 30, thresholdA: 0.2, lookbackB: 30, thresholdB: 10,
  });
  assert.equal(ownParams.nonzeroAgreement, null);
  const corr = correlationMatrix(rows, { A: a, B: b }, {
    visibleEndIndex: n - 1, bars,
    thresholds: { factor: 0.999, signal: 0.85, returns: 0.999 },
  });
  const pair = corr.pairs[0];
  assert.equal(pair.nonzeroAgreement, null);
  assert.equal(pair.duplicate, false);
  assert.ok(pair.valueCorrelation < 0.999);
});

test('FL-13 regression: Newey-West uses full correlation influence including variance denominators', () => {
  const x = Array.from({ length: 48 }, (_, i) => Math.sin(i / 4) + 0.2 * Math.cos(i / 9));
  const y = Array.from({ length: 48 }, (_, i) => 0.45 * x[i] + Math.cos(i / 6) * 0.7 + (i % 5) * 0.03);
  const stat = neweyWestCorrelationStat(x, y, { lag: 2 });
  const n = x.length;
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  const sx = Math.sqrt(x.reduce((s, v) => s + (v - mx) ** 2, 0) / n);
  const sy = Math.sqrt(y.reduce((s, v) => s + (v - my) ** 2, 0) / n);
  const r = x.reduce((s, v, i) => s + ((v - mx) / sx) * ((y[i] - my) / sy), 0) / n;
  const influence = x.map((v, i) => {
    const zx = (v - mx) / sx;
    const zy = (y[i] - my) / sy;
    return zx * zy - r - 0.5 * r * ((zx * zx - 1) + (zy * zy - 1));
  });
  const meanInf = influence.reduce((s, v) => s + v, 0) / n;
  let spectrum = influence.reduce((s, v) => s + (v - meanInf) ** 2, 0) / n;
  for (let l = 1; l <= 2; l++) {
    let cov = 0;
    for (let i = l; i < n; i++) cov += (influence[i] - meanInf) * (influence[i - l] - meanInf);
    cov /= n;
    spectrum += 2 * (1 - l / 3) * cov;
  }
  const expectedSe = Math.sqrt(Math.max(0, spectrum) / n);
  assert.ok(Math.abs(stat.value - r) < 1e-12);
  assert.ok(Math.abs(stat.standardError - expectedSe) < 1e-10);
  assert.ok(Math.abs(stat.tStat - r / expectedSe) < 1e-8);
  assert.ok(Math.abs(stat.pValue - twoSidedPValue(stat.tStat)) < 1e-12);
  // 旧实现只对标准化乘积估计方差，标准误明显不同。
  const oldU = x.map((v, i) => ((v - mx) / sx) * ((y[i] - my) / sy));
  const oldMean = oldU.reduce((s, v) => s + v, 0) / n;
  let oldSpectrum = oldU.reduce((s, v) => s + (v - oldMean) ** 2, 0) / n;
  for (let l = 1; l <= 2; l++) {
    let cov = 0;
    for (let i = l; i < n; i++) cov += (oldU[i] - oldMean) * (oldU[i - l] - oldMean);
    cov /= n;
    oldSpectrum += 2 * (1 - l / 3) * cov;
  }
  const oldSe = Math.max(0, 1 - r * r) * Math.sqrt(Math.max(0, oldSpectrum) / n);
  assert.ok(Math.abs(stat.standardError - oldSe) > 1e-5);
});

test('P1 regression: analysis persistence merges only current type/candidate in transaction', () => {
  const existing = {
    ic: { c1: { type: 'ic', version: 'factor-ic-2' } },
    robustness: { c1: { type: 'robustness', version: 'factor-robustness-2' } },
  };
  const merged = mergeAnalysisEntry(existing, {
    type: 'ic', candidateId: 'c2', result: { type: 'ic', version: 'factor-ic-2', candidateId: 'c2' },
  });
  assert.deepEqual(Object.keys(merged.ic).sort(), ['c1', 'c2']);
  assert.equal(merged.robustness.c1.version, 'factor-robustness-2');
  assert.deepEqual(Object.keys(existing.ic), ['c1']);
  const withRobust = mergeAnalysisEntry(merged, {
    type: 'robustness', candidateId: 'c2', result: { type: 'robustness', version: 'factor-robustness-2' },
  });
  assert.equal(withRobust.ic.c1.version, 'factor-ic-2');
  assert.equal(withRobust.robustness.c1.version, 'factor-robustness-2');
  assert.equal(withRobust.robustness.c2.version, 'factor-robustness-2');
  const withCorr = mergeAnalysisEntry(withRobust, {
    type: 'correlation', result: { type: 'correlation', version: 'factor-correlation-2' },
  });
  assert.equal(withCorr.correlation.type, 'correlation');
  assert.equal(withCorr.ic.c2.candidateId, 'c2');
  const ui = read('app/src/factorLabUi.js');
  assert.match(ui, /mergeAnalysisEntry\(old\.analyses, mergeSpec\)/);
});

test('P2 regression: avgTrade excludes open unrealized PnL and zero-slippage grid keeps base row', () => {
  const bars = makeBars(220);
  const n = bars.length;
  const values = new Float64Array(n);
  for (let i = 0; i < n; i++) values[i] = Math.sin(i / 3);
  for (let i = n - 15; i < n; i++) values[i] = 10 + i;
  const options = {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 20, threshold: 0.2, minTrades: 1, trainRatio: 0.6, validRatio: 0.2,
    splitStartIndex: 30, warmup: 0, evaluateTest: true, includeDetails: true,
  };
  const analysis = analyzeFactor(bars, values, options);
  assert.equal(analysis.ok, true);
  assert.ok(analysis.openPosition);
  assert.ok(analysis.metrics.full.netUnrealized !== 0);
  assert.equal(analysis.metrics.full.avgTrade, +(analysis.metrics.full.netRealized / analysis.metrics.full.trades).toFixed(2));
  assert.notEqual(analysis.metrics.full.avgTrade, +(analysis.metrics.full.net / analysis.metrics.full.trades).toFixed(2));

  const cost = costSensitivity({
    bars, values,
    config: { features: ['RET'], symbol: 'ES', periodMin: 15, fee: 1.75, slippage: 0, minTrades: 1 },
    baseOptions: { ...options, includeDetails: false },
    frozen: true,
    grid: { feeMultipliers: [0.5, 1, 1.5, 2], slippageMultipliers: [0.5, 1, 1.5, 2] },
    params: { lookback: 20, threshold: 0.2, minTrades: 1 },
  });
  assert.equal(cost.ok, true);
  assert.ok(cost.base);
  assert.equal(cost.base.feeMultiplier, 1);
  assert.equal(cost.base.slippageMultiplier, 1);
  assert.equal(cost.rows.length, 4);
  assert.ok(cost.rows.some(row => row.feeMultiplier === 1 && row.slippageMultiplier === 1));
  assert.equal(cost.base.fee, 1.75);
  assert.equal(cost.base.slippage, 0);
});

test('P2 regression: correlation sampling bounds pair work and worker yields for cancellation', () => {
  const n = 100_000;
  const columns = {
    timestamp: new Float64Array(n), open: new Float64Array(n), high: new Float64Array(n),
    low: new Float64Array(n), close: new Float64Array(n), volume: new Float64Array(n),
  };
  for (let i = 0; i < n; i++) {
    const base = 100 + Math.sin(i / 50);
    columns.timestamp[i] = Date.UTC(2024, 0, 1) + i * 60_000;
    columns.open[i] = base;
    columns.high[i] = base + 1;
    columns.low[i] = base - 1;
    columns.close[i] = base + Math.sin(i / 7) * 0.2;
    columns.volume[i] = 100;
  }
  const bars = { length: n, columns };
  const rows = Array.from({ length: 30 }, (_, k) => ({
    id: `p${k}`, expr: 'RET', tokens: ['RET'], params: { lookback: 30 + k, threshold: 0.2 + k * 0.01 },
    passed: true, validPassed: true, screenScore: 30 - k, metrics: { valid: { trades: 10, maxDDPct: 0.1 } },
  }));
  const values = {};
  for (let k = 0; k < 30; k++) {
    const arr = new Float64Array(n);
    for (let i = 0; i < n; i++) arr[i] = Math.sin(i / (5 + k * 0.1)) + 0.2 * Math.sin(i / (11 + k));
    values[`p${k}`] = arr;
  }
  const started = performance.now();
  const corr = correlationMatrix(rows, values, { visibleEndIndex: n - 1, bars, maxSamples: 20_000 });
  const elapsed = performance.now() - started;
  assert.equal(corr.pairs.length, 435);
  assert.equal(corr.samples, 20_000);
  assert.equal(corr.sampled, true);
  assert.ok(elapsed < 5000, `correlation took ${Math.round(elapsed)}ms`);
  const worker = read('app/src/factorWorker.js');
  assert.match(worker, /await yieldToEventLoop\(\);\s*if \(cancelled\.has\(id\)\)/);
  assert.match(worker, /同步计算期间到达的取消消息/);
});

test('P1 regression: old analysis versions are stale and cannot hide candidates', () => {
  const snapshot = { profileId: 'p', symbol: 'ES', periodMin: 15, bars: 300, fingerprint: 'fp' };
  const config = { symbol: 'ES', periodMin: 15, features: ['RET'], operators: ['SUB', 'ADD'] };
  const oldCorrelation = {
    ...buildAnalysisEnvelope({
      type: 'correlation', config, dataSnapshot: snapshot,
      summary: { duplicateOf: { c2: 'c1' } },
    }),
    version: 'factor-correlation-1',
  };
  assert.equal(evaluateAnalysisFreshness(oldCorrelation, { dataSnapshot: snapshot, config }).fresh, false);
  assert.deepEqual(validCorrelationDuplicateMap({ correlation: oldCorrelation }, { dataSnapshot: snapshot, config }), {});
  const currentCorrelation = buildAnalysisEnvelope({
    type: 'correlation', config, dataSnapshot: snapshot,
    summary: { duplicateOf: { c2: 'c1' } },
  });
  assert.equal(currentCorrelation.version, 'factor-correlation-2');
  assert.deepEqual(validCorrelationDuplicateMap({ correlation: currentCorrelation }, { dataSnapshot: snapshot, config }), { c2: 'c1' });
  const oldIc = { ...buildAnalysisEnvelope({ type: 'ic', config, dataSnapshot: snapshot }), version: 'factor-ic-1' };
  assert.ok(evaluateAnalysisFreshness(oldIc, { dataSnapshot: snapshot, config }).reasons.includes('analysis_version'));
  const ui = read('app/src/factorLabUi.js');
  assert.match(ui, /validCorrelationDuplicateMap\(run\?\.analyses/);
});

test('P1 regression: warmup gap before test start is not counted as test coverage gap', () => {
  const stepMs = 5 * 60_000;
  const bars = makeBars(40, stepMs);
  const testStartIndex = 20;
  const testEndIndex = 26;
  // 测试开始前缺 3 根预热 K 线，但测试区间 7 根完整。
  const subset = bars.filter((_, index) => !(index >= 17 && index < 20));
  const aligned = alignCrossSymbolRange({
    bars: subset,
    testStartTs: bars[testStartIndex].timestamp,
    testEndTs: bars[testEndIndex].timestamp,
    requiredWarmupBars: 10,
    periodMin: 5,
    expectedBars: 7,
  });
  assert.equal(aligned.ok, true);
  assert.equal(aligned.enoughWarmup, true);
  assert.equal(aligned.prefixBars, 17);
  assert.equal(aligned.coverage.actualBars, 7);
  assert.equal(aligned.coverage.expectedBars, 7);
  assert.equal(aligned.coverage.missingBars, 0);
  assert.equal(aligned.coverage.missingHeadBars, 0);
  assert.equal(aligned.coverage.internalGapBars, 0);
  assert.equal(aligned.coverage.complete, true);
});

test('P2 regression: warmup fetch expands across market closure to collect required bars', async () => {
  const stepMs = 5 * 60_000;
  const mkBar = (timestamp, index) => {
    const base = 100 + Math.sin(index / 5);
    const open = base;
    const close = base + Math.sin(index / 2) * 0.3;
    return {
      timestamp, open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5,
      close, volume: 100,
    };
  };
  const testStartTs = Date.UTC(2024, 0, 8, 0, 0); // Monday 00:00 UTC
  const testBars = Array.from({ length: 7 }, (_, i) => mkBar(testStartTs + i * stepMs, 300 + i));
  const fridayEnd = Date.UTC(2024, 0, 5, 21, 0);
  const warmupBars = Array.from({ length: 265 }, (_, i) => mkBar(fridayEnd - (264 - i) * stepMs, i));
  const allBars = [...warmupBars, ...testBars];
  const profile = {
    id: 'p-es', symbol: 'ES', first: allBars[0].timestamp, last: allBars.at(-1).timestamp, chunks: [],
  };
  let calls = 0;
  const loadBars = async ({ requestedStartTs, requestedEndTs }) => {
    calls++;
    return {
      bars: allBars.filter(bar => bar.timestamp >= requestedStartTs && bar.timestamp <= requestedEndTs),
      truncated: false,
    };
  };
  const candidate = {
    id: 'c-warmup', expr: 'RET', tokens: ['RET'], name: 'RET',
    params: { lookback: 10, threshold: 0, minTrades: 1 },
  };
  const config = {
    features: ['RET'], operators: ['SUB', 'ADD'], symbol: 'ES', periodMin: 5, capital: 100000,
    fee: 1.75, slippage: 0, minTrades: 1, maxLen: 4, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2,
  };
  const result = await runCrossSymbolValidation({
    candidate, config, profiles: [profile], primaryProfileId: 'p-es', primarySymbol: 'ES',
    frozen: true,
    testRange: { startTs: testStartTs, endTs: testBars.at(-1).timestamp },
    expectedBars: 7,
    loadBars,
  });
  assert.ok(calls >= 2);
  const target = result.summary.symbols[0];
  assert.equal(target.status, 'ok');
  assert.equal(target.alignmentInfo.enoughWarmup, true);
  assert.ok(target.alignmentInfo.prefixBars >= 10);
  assert.equal(target.coverage.complete, true);
  assert.equal(target.actualRange.bars, 7);
});

test('P2 regression: async robustness yields and cancels during computation', async () => {
  const bars = makeBars(360);
  const matrix = computeFeatureMatrix(bars, ['RET']);
  const candidate = {
    id: 'c-async', expr: 'RET', tokens: ['RET'], name: 'RET',
    params: { lookback: 30, threshold: 0.2, minTrades: 1 },
  };
  const config = {
    features: ['RET'], operators: ['SUB', 'ADD'], symbol: 'ES', periodMin: 15, capital: 100000,
    fee: 1.75, slippage: 0.2, minTrades: 1, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2, maxLen: 4, seed: 11,
  };
  const options = {
    baseOptions: {
      symbol: 'ES', micro: false, capital: 100000, periodMin: 15, fee: 1.75, slippage: 0.2,
      trainRatio: 0.6, validRatio: 0.2, lookback: 30, threshold: 0.2, minTrades: 1,
      splitStartIndex: 30, warmup: 0,
    },
    warmup: 0, splitStartIndex: 30, seed: 11,
    bootstrap: { iterations: 20, seed: 11, mode: 'stationary' },
    costGrid: { feeMultipliers: [1, 1.5], slippageMultipliers: [1] },
    perturbation: { percentages: [-0.1, 0.1] },
  };
  const sync = runRobustnessAnalysis({ candidate, bars, featureMatrix: matrix, config, frozen: false, options });
  const asyncResult = await runRobustnessAnalysisAsync({ candidate, bars, featureMatrix: matrix, config, frozen: false, options });
  assert.deepEqual(asyncResult.summary, sync.summary);
  let cancelled = false;
  let yields = 0;
  await assert.rejects(
    () => runRobustnessAnalysisAsync({ candidate, bars, featureMatrix: matrix, config, frozen: false, options: {
      ...options, bootstrap: { iterations: 1, seed: 11, mode: 'stationary' },
    } }, {
      isCancelled: () => cancelled,
      yieldControl: async () => { yields++; if (yields >= 4) cancelled = true; },
    }),
    error => error?.name === 'Cancelled',
  );
  assert.ok(yields >= 4);
  const worker = read('app/src/factorWorker.js');
  assert.match(worker, /runRobustnessAnalysisAsync/);
  assert.match(worker, /yieldControl: yieldToEventLoop/);
});

test('P2 regression: cross-symbol validation chooses profile covering test range', async () => {
  const stepMs = 5 * 60_000;
  const bars = makeBars(220, stepMs);
  const testStartIndex = 120;
  const testEndIndex = 190;
  const testRange = {
    startTs: bars[testStartIndex].timestamp,
    endTs: bars[testEndIndex].timestamp,
  };
  const futureStart = bars.at(-1).timestamp + 365 * 24 * 60 * 60_000;
  const profiles = [
    { id: 'p-es', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-nq-cover', symbol: 'NQ', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-nq-late', symbol: 'NQ', first: futureStart, last: futureStart + 180 * 24 * 60 * 60_000, chunks: [] },
    { id: 'p-gc', symbol: 'GC', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
  ];
  const resolved = resolveCrossSymbols(profiles, 'ES', { primaryProfileId: 'p-es', testRange });
  assert.equal(resolved.symbols.find(item => item.symbol === 'NQ').profile.id, 'p-nq-cover');
  const loaded = [];
  const loadBars = async ({ profile, requestedStartTs, requestedEndTs }) => {
    loaded.push(profile.id);
    return {
      bars: bars.filter(bar => bar.timestamp >= requestedStartTs && bar.timestamp <= requestedEndTs),
      truncated: false,
    };
  };
  const candidate = {
    id: 'c-profile', expr: 'RET', tokens: ['RET'], name: 'RET',
    params: { lookback: 20, threshold: 0, minTrades: 1 },
  };
  const config = {
    features: ['RET'], operators: ['SUB', 'ADD'], symbol: 'ES', periodMin: 5, capital: 100000,
    fee: 1.75, slippage: 0, minTrades: 1, maxLen: 4, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2,
  };
  const result = await runCrossSymbolValidation({
    candidate, config, profiles, primaryProfileId: 'p-es', primarySymbol: 'ES',
    frozen: true, testRange, loadBars, expectedBars: 71,
  });
  const nq = result.summary.symbols.find(item => item.symbol === 'NQ');
  assert.equal(nq.profileId, 'p-nq-cover');
  assert.equal(nq.status, 'ok');
  assert.equal(result.status, 'ok');
  assert.ok(!loaded.includes('p-nq-late'));
});

test('P2 regression: async IC and correlation yield and cancel during computation', async () => {
  const bars = makeBars(240);
  const matrix = computeFeatureMatrix(bars, ['RET', 'FOMO', 'DEV']);
  const values = matrix.series.RET;
  const icOptions = { frozen: false, horizons: [1, 3, 5], icBlockBars: 20 };
  const icSync = computeFactorIc(values, bars, icOptions);
  const icAsync = await computeFactorIcAsync(values, bars, icOptions);
  assert.deepEqual(icAsync, icSync);
  let icCancelled = false;
  let icYields = 0;
  await assert.rejects(
    () => computeFactorIcAsync(values, bars, icOptions, {
      isCancelled: () => icCancelled,
      yieldControl: async () => { icYields++; if (icYields >= 3) icCancelled = true; },
    }),
    error => error?.name === 'Cancelled',
  );
  assert.ok(icYields >= 3);

  const candidates = ['a', 'b', 'c'].map((id, index) => ({
    id, expr: 'RET', tokens: ['RET'], params: { lookback: 20 + index * 5, threshold: 0.2 },
    passed: true, validPassed: true, screenScore: 10 - index,
    metrics: { valid: { trades: 5, maxDDPct: 0.1 } },
  }));
  const correlationOptions = {
    candidates, bars,
    config: { features: ['RET', 'FOMO', 'DEV'], maxLen: 4 },
    visibleEndIndex: 200,
    options: { maxCandidates: 10, usedRanges: ['train', 'valid'] },
  };
  const corrSync = runCorrelationAnalysis(correlationOptions);
  const corrAsync = await runCorrelationAnalysisAsync(correlationOptions);
  assert.equal(corrAsync.version, corrSync.version);
  assert.equal(corrAsync.status, corrSync.status);
  assert.deepEqual(corrAsync.summary, corrSync.summary);
  let corrCancelled = false;
  let corrYields = 0;
  await assert.rejects(
    () => runCorrelationAnalysisAsync(correlationOptions, {
      isCancelled: () => corrCancelled,
      yieldControl: async () => { corrYields++; if (corrYields >= 8) corrCancelled = true; },
    }),
    error => error?.name === 'Cancelled',
  );
  assert.ok(corrYields >= 8);

  const worker = read('app/src/factorWorker.js');
  assert.match(worker, /computeFactorIcAsync\(/);
  assert.match(worker, /runCorrelationAnalysisAsync\(/);
  assert.match(worker, /isCancelled: \(\) => cancelled\.has\(id\)/);
  assert.equal(buildAnalysisEnvelope({ type: 'crossSymbol', config: {} }).version, 'factor-cross-symbol-4');
});

test('P2 regression: cross-symbol falls back when preferred profile has internal gaps', async () => {
  const stepMs = 5 * 60_000;
  const bars = makeBars(220, stepMs);
  const testStartIndex = 120;
  const testEndIndex = 190;
  const testRange = {
    startTs: bars[testStartIndex].timestamp,
    endTs: bars[testEndIndex].timestamp,
  };
  // 新档案起止也覆盖测试区间，但测试段内部缺失 19 根；旧档案完整。
  const gappedNqBars = bars.filter((_, index) => !(index >= 140 && index < 159));
  const profiles = [
    { id: 'p-es', symbol: 'ES', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-nq-old', symbol: 'NQ', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
    { id: 'p-nq-new', symbol: 'NQ', first: bars[0].timestamp, last: bars.at(-1).timestamp + 60_000, chunks: [] },
    { id: 'p-gc', symbol: 'GC', first: bars[0].timestamp, last: bars.at(-1).timestamp, chunks: [] },
  ];
  const resolved = resolveCrossSymbols(profiles, 'ES', { primaryProfileId: 'p-es', testRange });
  const nqResolved = resolved.symbols.find(item => item.symbol === 'NQ');
  assert.equal(nqResolved.profile.id, 'p-nq-new');
  assert.deepEqual(nqResolved.profiles.map(item => item.id), ['p-nq-new', 'p-nq-old']);
  const loaded = [];
  const loadBars = async ({ profile, requestedStartTs, requestedEndTs }) => {
    loaded.push(profile.id);
    const source = profile.id === 'p-nq-new' ? gappedNqBars : bars;
    return {
      bars: source.filter(bar => bar.timestamp >= requestedStartTs && bar.timestamp <= requestedEndTs),
      truncated: false,
    };
  };
  const candidate = {
    id: 'c-fallback', expr: 'RET', tokens: ['RET'], name: 'RET',
    params: { lookback: 20, threshold: 0, minTrades: 1 },
  };
  const config = {
    features: ['RET'], operators: ['SUB', 'ADD'], symbol: 'ES', periodMin: 5, capital: 100000,
    fee: 1.75, slippage: 0, minTrades: 1, maxLen: 4, lookback: 60, threshold: 0.5,
    trainRatio: 0.6, validRatio: 0.2,
  };
  const result = await runCrossSymbolValidation({
    candidate, config, profiles, primaryProfileId: 'p-es', primarySymbol: 'ES',
    frozen: true, testRange, loadBars, expectedBars: 71,
  });
  const nq = result.summary.symbols.find(item => item.symbol === 'NQ');
  assert.equal(nq.profileId, 'p-nq-old');
  assert.equal(nq.status, 'ok');
  assert.equal(nq.coverage.complete, true);
  assert.equal(nq.coverage.actualBars, 71);
  assert.equal(nq.fallbackFromProfileId, 'p-nq-new');
  assert.deepEqual(nq.attemptedProfiles.map(item => [item.profileId, item.status]), [
    ['p-nq-new', 'partial'],
    ['p-nq-old', 'ok'],
  ]);
  assert.ok(nq.warnings.some(text => /回退/.test(text)));
  assert.ok(loaded.includes('p-nq-new'));
  assert.ok(loaded.includes('p-nq-old'));
  assert.equal(result.status, 'ok');
  const targetMeta = result.targetsMeta.find(item => item.symbol === 'NQ');
  assert.equal(targetMeta.profileId, 'p-nq-old');
  assert.equal(targetMeta.requestedProfileId, 'p-nq-new');
});

test('factor lab page, routes and whitelist are wired', () => {
  const html = read('app/factor.html');
  assert.match(html, /data-setup="factor"/);
  assert.match(html, /href="factor\.css"/);
  assert.match(read('app/src/appHeader.js'), /key:\s*'factor',\s*href:\s*'factor\.html'/);
  assert.match(read('app/src/setupPage.js'), /mountFactorLab/);
  assert.match(read('app/dashboard.html'), /href="factor\.html"[^>]*>因子实验室<\/a>/);
  const dashboardHtml = read('app/dashboard.html');
  assert.match(dashboardHtml, /id="dbFactorGuide"/);
  assert.match(dashboardHtml, /因子实验室使用指南/);
  assert.match(dashboardHtml, /最多显示排名前 160 个候选/);
  assert.match(dashboardHtml, /PF 50K 资金近似/);
  assert.match(dashboardHtml, /独立测试集需要冻结后再评估/);
  assert.match(dashboardHtml, /真实滚动验证/);
  assert.match(dashboardHtml, /精确 PF 复核/);
  assert.match(dashboardHtml, /行情快照指纹/);
  assert.match(dashboardHtml, /无合格候选的窗口记为跳过/);
  assert.match(dashboardHtml, /旧实验不能继续冻结或精确复核/);
  assert.match(dashboardHtml, /1m 区间超过 75 万根时会自动走 Worker 长区间管线/);
  assert.match(dashboardHtml, /共同预热期会同时考虑启用特征、允许算子、最大公式长度和参数最大 lookback/);
  assert.match(dashboardHtml, /末根已验证 K 线的完成边界/);
  assert.match(dashboardHtml, /完整回测汇总与已保留窗口明细统计/);
  assert.match(dashboardHtml, /实际读取行情的内容指纹/);
  assert.match(dashboardHtml, /重跑新实验/);
  assert.match(read('app/src/strategySetupUi.js'), /href="factor\.html"[^>]*>\$\{t\('strategy\.fromFactor'\)\}/);
  const ui = read('app/src/factorLabUi.js');
  assert.match(ui, /factorSort/);
  assert.match(ui, /factorFilter/);
  assert.match(ui, /factorCompareCard/);
  assert.match(ui, /factorSaveLib/);
  assert.match(ui, /factor\.detail\.recentSignals/);
  assert.match(ui, /factor\.settings\.account\.pf/);
  assert.match(ui, /factorRunMode/);
  assert.match(ui, /factorWfFields/);
  assert.match(ui, /factorFreeze/);
  assert.match(ui, /factor\.action\.pfRecheck/);
  assert.match(ui, /updateFactorExperiment/);
  assert.match(ui, /dataSnapshot/);
  assert.match(ui, /fetched\.truncated/);
  assert.match(ui, /compileBacktest/);
  assert.match(ui, /pf: true/);
  assert.match(ui, /escapeHtml\(String\(value/);
  assert.match(ui, /experimentWarmupForConfig\(config\)/);
  assert.match(ui, /summarizePfExact/);
  assert.match(ui, /assertExperimentVersionReady/);
  assert.match(ui, /restoreSelections/);
  assert.match(read('app/src/factorStore.js'), /kvTransaction/);
  assert.match(read('app/src/factorStore.js'), /factorHistorySchema/);
  assert.match(read('app/src/transfer.js'), /sanitizeFactorHistory/);
  assert.match(read('app/src/factorVersion.js'), /fingerprintBars/);
  assert.match(read('app/src/factorVersion.js'), /versionsCompatible/);
  assert.match(read('app/src/factorWalkForward.js'), /status: 'no_candidate'/);
  assert.match(read('app/src/factorWalkForward.js'), /sliceBars/);
  assert.match(read('app/src/factorWalkForward.js'), /elapsedMs/);
  assert.match(read('app/src/factorLabUi.js'), /coverageEndTs/);
  assert.match(read('app/src/factorLabUi.js'), /profileSignature/);
  assert.match(read('app/src/factorHistorySchema.js'), /MAX_WALKFORWARD_WINDOWS/);
  assert.match(read('app/src/factorHistorySchema.js'), /windowDataTruncated/);
  assert.match(read('app/src/factorLabUi.js'), /windowDataTruncated/);
  assert.match(read('app/src/factorVocab.js'), /maxExpressionWarmup/);
  assert.match(read('app/src/longBacktest.js'), /shouldCancel/);
  assert.match(read('app/src/longBacktest.js'), /function fingerprint/);
  assert.match(read('app/src/pineWorker.js'), /dataFingerprint/);
  assert.match(read('app/src/pineWorker.js'), /minuteVerification/);
  assert.match(read('app/src/pine.js'), /minuteVerification/);
  assert.match(read('app/src/pineBacktestBroker.js'), /minuteVerification/);
  assert.match(read('app/src/factorLabUi.js'), /captureMinuteSnapshot/);
  assert.match(read('app/src/factorLabUi.js'), /pfMinuteVerificationError/);
  assert.match(read('app/src/factorLabUi.js'), /pfProfileIdentityError/);
  assert.match(read('app/src/factorLabUi.js'), /resolveRestoreProfile/);
  assert.match(read('app/src/factorLabUi.js'), /restoredConfigMatches/);
  assert.match(read('app/src/factorLabUi.js'), /if \(!restored\?\.ok\) return;/);
  assert.match(read('app/src/factorLabUi.js'), /profileSignatureChanged/);
  assert.match(read('app/src/factorHistorySchema.js'), /normalizeMinuteSnapshot/);
  assert.match(read('app/src/factorLabUi.js'), /experimentExecutionMeta\(state\.run\.config\)/);
  assert.match(read('app/src/factorLabUi.js'), /data-history-rerun/);
  assert.match(read('app/src/factorLabUi.js'), /resolveSnapshotRange/);
  assert.match(read('app/src/factorLabUi.js'), /contentFingerprintMatches/);
  assert.match(read('app/src/factorLabUi.js'), /dataFingerprint/);
  assert.match(read('app/src/factorLabUi.js'), /retainedSummary/);
  assert.match(read('app/src/factorLabUi.js'), /factorParamMode/);
  assert.match(read('app/src/factorLabUi.js'), /factorParamFields/);
  assert.match(read('app/src/factorLabUi.js'), /factorRecheck1m/);
  assert.match(read('app/src/factorLabUi.js'), /factorRecheckTick/);
  assert.match(read('app/src/factorLabUi.js'), /tickSnapshot/);
  assert.match(read('app/src/factorLabUi.js'), /magnifier/);
  assert.match(read('app/src/factorHistorySchema.js'), /rechecks/);
  assert.match(read('app/src/factorHistorySchema.js'), /params/);
  assert.match(read('app/src/factorPine.js'), /config\.startBar/);
  assert.match(read('app/src/factorWalkForward.js'), /frozenParams/);
  assert.match(read('app/src/factorHistoryGuard.js'), /versionsCompatible\(record\.versions, currentVersions\)/);
  const searchSrc = read('app/src/factorSearch.js');
  assert.ok(!/Array\.isArray\(bars\)/.test(searchSrc));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorPf.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorRestore.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorHistorySchema.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorHistoryGuard.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorParams.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorRecheck.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorLongRange.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorBars.js')));
  assert.match(read('app/src/factorLabUi.js'), /evaluateHistoryGuard/);
  assert.match(read('app/src/factorLabUi.js'), /shouldUseLongRange/);
  assert.match(read('app/src/factorLabUi.js'), /requestLongWorker/);
  assert.match(read('app/src/factorLabUi.js'), /ensureLongRangeReady/);
  assert.match(read('app/src/factorWorker.js'), /fetchLongMinuteRange/);
  assert.match(read('app/src/factorWorker.js'), /compactToColumnBars/);
  assert.match(read('app/src/factorWorker.js'), /type === 'detail'/);
  assert.match(read('app/src/longBacktest.js'), /exportColumns/);
  assert.match(read('app/src/factorScore.js'), /createBarAccess/);
  assert.match(read('app/src/factorFeatures.js'), /createBarAccess/);
  assert.match(read('app/src/factorWorker.js'), /runWalkForward/);
  assert.match(read('app/src/transfer.js'), /factor:history/);
  assert.match(read('tools/serve.py'), /\["app", "factor\.html"\]/);
  assert.match(read('tools/serve.py'), /\["app", "factor\.css"\]/);
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorWorker.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorStore.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorWalkForward.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorVersion.js')));
});
