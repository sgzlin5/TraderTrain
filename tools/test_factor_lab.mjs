import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateTokens, formatExpr, tokensToName, FEATURE_TOKENS, OPERATOR_TOKENS } from '../app/src/factorVocab.js';
import { computeFeatureMatrix } from '../app/src/factorFeatures.js';
import { executeTokens } from '../app/src/factorVm.js';
import { buildSignals, analyzeFactor, computeSplits, roundToTick } from '../app/src/factorScore.js';
import { runFactorSearch } from '../app/src/factorSearch.js';
import { buildPineSource, featurePineLines } from '../app/src/factorPine.js';
import { buildWalkForwardWindows, pickWalkForwardCandidate, runWalkForward } from '../app/src/factorWalkForward.js';
import { buildDataSnapshot, factorVersions, fingerprintBars, sameDataSnapshot } from '../app/src/factorVersion.js';
import { sanitizeFactorHistory } from '../app/src/factorStore.js';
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
  assert.match(read('app/src/factorStore.js'), /kvTransaction/);
  assert.match(read('app/src/factorVersion.js'), /fingerprintBars/);
  assert.match(read('app/src/factorWorker.js'), /runWalkForward/);
  assert.match(read('app/src/transfer.js'), /factor:history/);
  assert.match(read('tools/serve.py'), /\["app", "factor\.html"\]/);
  assert.match(read('tools/serve.py'), /\["app", "factor\.css"\]/);
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorWorker.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorStore.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorWalkForward.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorVersion.js')));
});
