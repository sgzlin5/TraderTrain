import { t as tr } from './i18n.js';
// 因子特征计算：输入 OHLCV bars，输出与 bars 等长的特征矩阵。
// warmup 期统一填 0（不是 NaN/Inf）；调用方按 warmup 跳过最开始若干根。
// 这里的公式与 factorPine.js 中的 Pine 定义逐项对齐；修改任一侧都必须同步测试。
import { FEATURE_TOKENS, DEFAULT_FEATURES, featureWarmup } from './factorVocab.js';
import { createBarAccess } from './factorBars.js';

const EPS = 1e-9;

function safeFinite(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function rollingMean(values, period) {
  const n = values.length;
  const out = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function rollingStd(values, period) {
  const n = values.length;
  const out = new Float64Array(n);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    sum += v;
    sumSq += v * v;
    if (i >= period) {
      const old = values[i - period];
      sum -= old;
      sumSq -= old * old;
    }
    if (i >= period - 1) {
      const mean = sum / period;
      out[i] = Math.sqrt(Math.max(0, sumSq / period - mean * mean));
    }
  }
  return out;
}

// 与 Pine ta.rsi(close, 14) 对齐：14 个涨跌幅播种，首值出现在下标 period。
function rsiSeries(close, period = 14) {
  const n = close.length;
  const out = new Float64Array(n);
  if (n <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = close[i] - close[i - 1];
    if (diff > 0) avgGain += diff;
    else if (diff < 0) avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  const write = (i) => {
    const rs = avgLoss > 0 ? avgGain / avgLoss : (avgGain > 0 ? 1e9 : 0);
    const rsi = 100 - 100 / (1 + rs);
    out[i] = (rsi - 50) / 50;
  };
  write(period);
  for (let i = period + 1; i < n; i++) {
    const diff = close[i] - close[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    write(i);
  }
  return out;
}

// 与 Pine ta.atr(14) 对齐：第 0 根 TR=high-low，14 根播种，首值出现在下标 period-1。
function atrSeries(access, period = 14) {
  const n = access.length;
  const out = new Float64Array(n);
  if (n < period) return out;
  const trueRange = (i) => {
    const high = safeFinite(access.high(i));
    const low = safeFinite(access.low(i));
    if (i === 0) return high - low;
    const prevClose = safeFinite(access.close(i - 1));
    return Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  };
  let atr = 0;
  for (let i = 0; i < period; i++) atr += trueRange(i);
  atr /= period;
  out[period - 1] = atr / Math.max(Math.abs(safeFinite(access.close(period - 1))), EPS);
  for (let i = period; i < n; i++) {
    atr = (atr * (period - 1) + trueRange(i)) / period;
    out[i] = atr / Math.max(Math.abs(safeFinite(access.close(i))), EPS);
  }
  return out;
}

export function computeFeatureMatrix(bars, requested = DEFAULT_FEATURES) {
  const access = createBarAccess(bars);
  const n = access.length;
  const wanted = new Set((Array.isArray(requested) && requested.length ? requested : DEFAULT_FEATURES)
    .map(token => String(token || '').toUpperCase())
    .filter(token => FEATURE_TOKENS.includes(token)));
  if (!wanted.size) throw new Error(tr('factorFeatures.err.noFeatures'));

  const close = access.columnar && access.columns.close instanceof Float64Array
    ? access.columns.close
    : new Float64Array(n);
  const volume = new Float64Array(n);
  const returns = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!(access.columnar && close === access.columns.close)) close[i] = safeFinite(access.close(i));
    volume[i] = Math.max(0, safeFinite(access.volume(i)));
    if (i > 0) {
      const prev = close[i - 1];
      returns[i] = prev > 0 ? Math.log(close[i] / prev) : 0;
    }
  }

  const sma5 = rollingMean(close, 5);
  const sma20 = rollingMean(close, 20);
  const std20 = rollingStd(close, 20);
  const volAvg5 = rollingMean(volume, 5);
  const volAvg20 = rollingMean(volume, 20);
  const retStd20 = rollingStd(returns, 20);

  const series = {};
  const need = token => wanted.has(token);
  if (need('RET')) {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = safeFinite(returns[i]);
    series.RET = out;
  }
  if (need('PRESSURE') || need('HL_RANGE') || need('CLOSE_POS')) {
    const pressure = need('PRESSURE') ? new Float64Array(n) : null;
    const range = need('HL_RANGE') ? new Float64Array(n) : null;
    const closePos = need('CLOSE_POS') ? new Float64Array(n) : null;
    for (let i = 0; i < n; i++) {
      const high = safeFinite(access.high(i));
      const low = safeFinite(access.low(i));
      const open = safeFinite(access.open(i));
      const c = close[i];
      const span = high - low;
      if (pressure) pressure[i] = safeFinite(span > 0 ? (c - open) / span : 0);
      if (range) range[i] = safeFinite(span / Math.max(c, EPS));
      if (closePos) closePos[i] = safeFinite(span > 0 ? (c - low) / span : 0.5);
    }
    if (pressure) series.PRESSURE = pressure;
    if (range) series.HL_RANGE = range;
    if (closePos) series.CLOSE_POS = closePos;
  }
  if (need('FOMO') || need('DEV')) {
    const fomo = need('FOMO') ? new Float64Array(n) : null;
    const dev = need('DEV') ? new Float64Array(n) : null;
    for (let i = 19; i < n; i++) {
      const base = sma20[i];
      if (fomo) fomo[i] = safeFinite((close[i] / Math.max(base, EPS) - 1) * (volume[i] / Math.max(volAvg20[i], EPS)));
      if (dev) dev[i] = safeFinite((close[i] - base) / (std20[i] + EPS));
    }
    if (fomo) series.FOMO = fomo;
    if (dev) series.DEV = dev;
  }
  if (need('LOG_VOL')) {
    const out = new Float64Array(n);
    for (let i = 19; i < n; i++) out[i] = safeFinite(Math.log(Math.max(retStd20[i], 0) + EPS));
    series.LOG_VOL = out;
  }
  if (need('VOL_CLUSTER')) {
    const out = new Float64Array(n);
    for (let i = 19; i < n; i++) out[i] = safeFinite(volume[i] / Math.max(volAvg20[i], EPS) - 1);
    series.VOL_CLUSTER = out;
  }
  if (need('VOL_TREND')) {
    const out = new Float64Array(n);
    for (let i = 19; i < n; i++) out[i] = safeFinite(volAvg5[i] / Math.max(volAvg20[i], EPS) - 1);
    series.VOL_TREND = out;
  }
  if (need('MOMENTUM_REV')) {
    const out = new Float64Array(n);
    for (let i = 4; i < n; i++) out[i] = safeFinite(-(close[i] / Math.max(sma5[i], EPS) - 1));
    series.MOMENTUM_REV = out;
  }
  if (need('RSI')) series.RSI = rsiSeries(close, 14);
  if (need('ATR')) series.ATR = atrSeries(access, 14);

  const names = Object.keys(series);
  const warmup = Math.max(0, ...names.map(token => featureWarmup([token])));
  return { names, series, length: n, warmup };
}
