import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateTokens, formatExpr, tokensToName, FEATURE_TOKENS, OPERATOR_TOKENS } from '../app/src/factorVocab.js';
import { computeFeatureMatrix } from '../app/src/factorFeatures.js';
import { executeTokens } from '../app/src/factorVm.js';
import {
  buildSignals, analyzeFactor, computeSplits, roundToTick,
  experimentWarmupForConfig, splitStartForConfig,
} from '../app/src/factorScore.js';
import { runFactorSearch } from '../app/src/factorSearch.js';
import { buildPineSource, featurePineLines } from '../app/src/factorPine.js';
import { buildWalkForwardWindows, pickWalkForwardCandidate, runWalkForward } from '../app/src/factorWalkForward.js';
import {
  buildDataSnapshot, factorVersions, fingerprintBars, sameDataSnapshot, versionsCompatible,
} from '../app/src/factorVersion.js';
import { sanitizeFactorHistory } from '../app/src/factorStore.js';
import { sanitizeFactorHistory as sanitizeImportedHistory } from '../app/src/factorHistorySchema.js';
import { summarizePfExact } from '../app/src/factorPf.js';
import { restoreSelections } from '../app/src/factorRestore.js';
import { evaluateHistoryGuard } from '../app/src/factorHistoryGuard.js';
import {
  shouldUseLongRange, estimateRangeBars, compactToColumnBars, barsToCompact,
  longRangeSnapshot, compactAnalysisPayload, FACTOR_LONG_MAX_BARS,
} from '../app/src/factorLongRange.js';
import { compactMinuteBars, BT_LONG_MAX_BARS } from '../app/src/longBacktest.js';
import { BT_MAX_BARS } from '../app/src/backtest.js';
import { escapeHtml } from '../app/src/html.js';
import { runInThread, preprocessBacktestPine, toPineBars } from '../app/src/pineCore.js';
import { PineTS, Indicator } from '../app/vendor/pinets.backtest.bundle.js';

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
    features: ['RET', 'FOMO', 'DEV', 'LOG_VOL', 'ATR'], lookback: 60, threshold: 0.5,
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
    splitStartIndex: Math.max(1, fullMatrix.warmup + 60),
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
    features, mode: 'random', candidates: 18, maxLen: 4, seed: 7,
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
  assert.equal(versions.engine, 'factor-score-2');
  assert.ok(versions.lab && versions.features && versions.vocab);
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
  assert.equal(evaluateHistoryGuard({ historyRecord: record, rangeInfo: snapshot, versions }).code, 'ok');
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

test('long-range pipeline handles more than 750k 1m bars within capacity budget', () => {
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
  const matrix = computeFeatureMatrix(columns, ['RET']);
  const values = executeTokens(['RET'], matrix.series, matrix.length);
  const config = {
    features: ['RET'], lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2,
    symbol: 'ES', capital: 100000, periodMin: 1, fee: 1.75, slippage: 0, minTrades: 2,
  };
  assert.equal(shouldUseLongRange({ periodMin: 1, startTs: t0, endTs: t0 + (count - 1) * 60_000 }, null), true);
  const result = analyzeFactor(columns, values, {
    symbol: 'ES', capital: 100000, periodMin: 1, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.6, validRatio: 0.2, minTrades: 2,
    splitStartIndex: splitStartForConfig(config), evaluateTest: false, includeDetails: false,
  });
  const elapsed = performance.now() - started;
  assert.equal(result.ok, true);
  assert.equal(result.metrics.bars, count);
  assert.equal(result.metrics.evaluatedBars < count, true);
  assert.equal(result.metrics.test, null);
  assert.ok(result.metrics.split.testStart > result.metrics.split.validEnd);
  assert.ok(result.metrics.valid.finalEquity > 0);
  assert.ok(elapsed < 15_000, `long-range pipeline took ${Math.round(elapsed)} ms`);
});

test('factor lab page, routes and whitelist are wired', () => {
  const html = read('app/factor.html');
  assert.match(html, /data-setup="factor"/);
  assert.match(html, /href="factor\.css"/);
  assert.match(read('app/src/setupPage.js'), /data-setup-route="factor">因子实验室<\/a>/);
  assert.match(read('app/src/setupPage.js'), /mountFactorLab/);
  assert.match(read('app/dashboard.html'), /href="factor\.html">因子实验室<\/a>/);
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
  assert.match(read('app/src/strategySetupUi.js'), /href="factor\.html">从因子实验室生成策略<\/a>/);
  const ui = read('app/src/factorLabUi.js');
  assert.match(ui, /factorSort/);
  assert.match(ui, /factorFilter/);
  assert.match(ui, /factorCompareCard/);
  assert.match(ui, /factorSaveLib/);
  assert.match(ui, /最近 20 根信号/);
  assert.match(ui, /PF 50K 资金近似/);
  assert.match(ui, /factorRunMode/);
  assert.match(ui, /factorWfFields/);
  assert.match(ui, /factorFreeze/);
  assert.match(ui, /精确 PF 复核/);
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
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorPf.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorRestore.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorHistorySchema.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorHistoryGuard.js')));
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
