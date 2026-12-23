import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateTokens, formatExpr, tokensToName, FEATURE_TOKENS, OPERATOR_TOKENS } from '../app/src/factorVocab.js';
import { computeFeatureMatrix } from '../app/src/factorFeatures.js';
import { executeTokens } from '../app/src/factorVm.js';
import { buildSignals, analyzeFactor } from '../app/src/factorScore.js';
import { runFactorSearch } from '../app/src/factorSearch.js';
import { buildPineSource } from '../app/src/factorPine.js';
import { runInThread, preprocessBacktestPine, toPineBars } from '../app/src/pineCore.js';
import { PineTS, Indicator } from '../app/vendor/pinets.backtest.bundle.js';

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function makeBars(count = 260) {
  return Array.from({ length: count }, (_, i) => {
    const base = 100 + Math.sin(i / 12) * 4 + Math.sin(i / 5) * 1.5 + i * 0.02;
    return {
      timestamp: Date.UTC(2024, 0, 1) + i * 15 * 60_000,
      open: base,
      high: base + 0.8 + (i % 4) * 0.15,
      low: base - 0.8 - (i % 3) * 0.15,
      close: base + Math.sin(i / 2.5) * 0.5,
      volume: 100 + (i % 12) * 15,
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
  // GATE(cond, x, y): FOMO condition picks RET when FOMO>0, else PRESSURE
  assert.deepEqual(run(['FOMO', 'RET', 'PRESSURE', 'GATE']), [1, 1, 3, 2, 5, -1]);
  const jump = run(['RET', 'JUMP']);
  assert.equal(jump.length, length);
  assert.ok(jump.every(Number.isFinite));
  assert.throws(() => executeTokens(['RET', 'ADD'], features, length), /参数不足|需要 2 个参数/);
  assert.throws(() => executeTokens(['NOPE'], features, length), /未知|未启用/);
});

test('factor score uses next-bar open execution and computes finite metrics', () => {
  const bars = makeBars(260);
  const values = new Float64Array(bars.length);
  for (let i = 0; i < bars.length; i++) values[i] = i < 100 ? 0 : (i === 100 ? 8 : Math.cos(i / 7) * 0.5);
  const signals = buildSignals(values, { lookback: 30, threshold: 0.5 });
  const firstSignal = signals.findIndex(value => value !== 0);
  assert.ok(firstSignal >= 29);
  const result = analyzeFactor(bars, values, {
    symbol: 'ES', micro: false, capital: 100000, periodMin: 15,
    fee: 1.75, slippage: 0, lookback: 30, threshold: 0.5, minTrades: 2, trainRatio: 0.7, warmup: 0,
  });
  assert.equal(result.ok, true);
  assert.ok(result.trades.length >= 1);
  const firstTrade = result.trades[0];
  assert.equal(firstTrade.entryPrice, bars[firstTrade.entryIndex].open);
  assert.equal(firstTrade.exitPrice, bars[firstTrade.exitIndex].open);
  assert.ok(firstTrade.entryIndex >= firstSignal + 1);
  for (const section of [result.metrics.full, result.metrics.train, result.metrics.valid]) {
    for (const value of Object.values(section)) assert.ok(Number.isFinite(value));
  }
  assert.ok(result.metrics.walkForward.foldCount >= 1);
  assert.ok(result.metrics.walkForward.foldMetrics.length === result.metrics.walkForward.foldCount);
  assert.ok(result.metrics.walkForward.positiveFolds <= result.metrics.walkForward.foldCount);
  assert.equal(result.metrics.full.fees > 0, true);
  assert.ok(Number.isFinite(result.score));
  assert.ok(result.curve.length >= 2);
  const light = analyzeFactor(bars, values, {
    symbol: 'ES', micro: false, capital: 100000, periodMin: 15,
    fee: 1.75, slippage: 0, lookback: 30, threshold: 0.5, minTrades: 2, trainRatio: 0.7, warmup: 0,
    includeDetails: false,
  });
  assert.equal(light.ok, true);
  assert.equal(light.curve, undefined);
  assert.equal(light.trades, undefined);
  assert.equal(light.metrics.full.net, result.metrics.full.net);
  const tiny = analyzeFactor(bars.slice(0, 20), new Float64Array(20), {});
  assert.equal(tiny.ok, false);
});

test('formula-specific warmup keeps search metrics and detail recomputation consistent', async () => {
  const bars = makeBars(260);
  const allFeatures = ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL', 'RSI', 'ATR'];
  const fullMatrix = computeFeatureMatrix(bars, allFeatures);
  const search = await runFactorSearch({
    featureMatrix: fullMatrix, bars,
    config: {
      features: allFeatures, mode: 'random', candidates: 12, maxLen: 5, seed: 31,
      minTrades: 2, symbol: 'ES', capital: 100000, periodMin: 15, trainRatio: 0.7, fee: 1.75, slippage: 0,
    },
  });
  const candidate = search.candidates[0];
  assert.ok(candidate);
  const check = validateTokens(candidate.tokens);
  const subsetMatrix = computeFeatureMatrix(bars, candidate.features);
  const values = executeTokens(candidate.tokens, subsetMatrix.series, subsetMatrix.length);
  const detail = analyzeFactor(bars, values, {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, trainRatio: 0.7, minTrades: 2, maxDDPct: 0.5, warmup: check.warmup,
  });
  assert.equal(detail.metrics.full.trades, candidate.metrics.full.trades);
  assert.equal(detail.metrics.full.net, candidate.metrics.full.net);
  assert.equal(detail.metrics.valid.net, candidate.metrics.valid.net);
});

test('factor search is reproducible and respects deduplication', async () => {
  const bars = makeBars(260);
  const features = ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL', 'RSI', 'ATR'];
  const matrix = computeFeatureMatrix(bars, features);
  const config = {
    features, mode: 'genetic', candidates: 36, maxLen: 6, seed: 123,
    minTrades: 3, symbol: 'ES', capital: 100000, periodMin: 15, trainRatio: 0.7, fee: 1.75, slippage: 0,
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
  const random = await runFactorSearch({ featureMatrix: matrix, bars, config: { ...config, mode: 'random', candidates: 18 } });
  assert.ok(random.candidates.length >= 1);
  const cancelled = await runFactorSearch({
    featureMatrix: matrix, bars, config: { ...config, mode: 'random', candidates: 50 }, isCancelled: () => true,
  });
  assert.equal(cancelled.stats.evaluated, 0);
  assert.equal(cancelled.candidates.length, 0);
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

  // 高价 ES 合约在 100k 资金下也必须能成交（margin_long/margin_short=0）。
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

test('Pine export aligns warmup, execution bar and fees with factor score', async () => {
  const bars = makeBars(600);
  const tokens = ['FOMO', 'DEV', 'SUB'];
  const warmup = validateTokens(tokens).warmup;
  const matrix = computeFeatureMatrix(bars, ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL']);
  const values = executeTokens(tokens, matrix.series, matrix.length);
  const score = analyzeFactor(bars, values, {
    symbol: 'ES', capital: 100000, periodMin: 15, fee: 1.75, slippage: 0,
    lookback: 60, threshold: 0.5, minTrades: 2, trainRatio: 0.7, warmup,
  });
  assert.equal(score.ok, true);
  const src = buildPineSource({ tokens, name: 'Parity', expr: 'SUB(FOMO, DEV)' }, {
    capital: 100000, fee: 1.75, slippage: 0, pointValue: 50, warmup, lookback: 60, threshold: 0.5,
  });
  const out = await runInThread(PineTS, preprocessBacktestPine(src), toPineBars(bars, 15 * 60_000), null, 'ES', 15 * 60_000, { backtest: true, Indicator });
  const closed = out.strategy?.closed || [];
  const open = out.strategy?.open || [];
  assert.equal(closed.length + open.length, score.trades.length);
  assert.equal(closed[0].entry_bar, score.trades[0].entryIndex);
  assert.equal(closed[0].size > 0 ? 'long' : 'short', score.trades[0].side);
  // ES tick rounding 0.25 会造成小幅价格差，净收益应在合理误差内接近。
  assert.ok(Math.abs((out.strategy?.netprofit || 0) - score.metrics.full.net) < Math.max(250, Math.abs(score.metrics.full.net) * 0.05));
});

test('factor lab page, route and whitelist are wired', () => {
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
  assert.match(read('app/src/strategySetupUi.js'), /href="factor\.html">从因子实验室生成策略<\/a>/);
  const ui = read('app/src/factorLabUi.js');
  assert.match(ui, /factorSort/);
  assert.match(ui, /factorFilter/);
  assert.match(ui, /factorCompareCard/);
  assert.match(ui, /factorSaveLib/);
  assert.match(ui, /最近 20 根信号/);
  assert.match(ui, /PF 50K 资金近似/);
  assert.match(read('tools/serve.py'), /\["app", "factor\.html"\]/);
  assert.match(read('tools/serve.py'), /\["app", "factor\.css"\]/);
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorWorker.js')));
  assert.ok(fs.existsSync(path.join(root, 'app/src/factorStore.js')));
});
