// 因子特征计算：输入 OHLCV bars，输出与 bars 等长的特征矩阵。
// warmup 期统一填 0（不是 NaN/Inf）；调用方按 warmup 跳过最开始若干根。
import { FEATURE_TOKENS, DEFAULT_FEATURES, featureWarmup } from './factorVocab.js';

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

function rsiSeries(close, period = 14) {
  const n = close.length;
  const out = new Float64Array(n);
  let avgGain = 0;
  let avgLoss = 0;
  let seeded = false;
  for (let i = 1; i < n; i++) {
    const diff = close[i] - close[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (i < period) {
      avgGain += gain;
      avgLoss += loss;
      if (i === period - 1) {
        avgGain /= period;
        avgLoss /= period;
        seeded = true;
      }
      continue;
    }
    if (!seeded) {
      avgGain = gain;
      avgLoss = loss;
      seeded = true;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    const rs = avgLoss > EPS ? avgGain / avgLoss : (avgGain > 0 ? 1e9 : 0);
    const rsi = 100 - 100 / (1 + rs);
    out[i] = (rsi - 50) / 50;
  }
  return out;
}

function atrSeries(bars, period = 14) {
  const n = bars.length;
  const out = new Float64Array(n);
  let atr = 0;
  let seeded = false;
  for (let i = 1; i < n; i++) {
    const high = bars[i].high;
    const low = bars[i].low;
    const prevClose = bars[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    if (i < period) {
      atr += tr;
      if (i === period - 1) {
        atr /= period;
        seeded = true;
        out[i] = atr / Math.max(Math.abs(bars[i].close), EPS);
      }
      continue;
    }
    if (!seeded) {
      atr = tr;
      seeded = true;
    } else {
      atr = (atr * (period - 1) + tr) / period;
    }
    out[i] = atr / Math.max(Math.abs(bars[i].close), EPS);
  }
  return out;
}

export function computeFeatureMatrix(bars, requested = DEFAULT_FEATURES) {
  const list = Array.isArray(bars) ? bars : [];
  const n = list.length;
  const wanted = new Set((Array.isArray(requested) && requested.length ? requested : DEFAULT_FEATURES)
    .map(token => String(token || '').toUpperCase())
    .filter(token => FEATURE_TOKENS.includes(token)));
  if (!wanted.size) throw new Error('至少需要一个可用特征');

  const close = new Float64Array(n);
  const volume = new Float64Array(n);
  const returns = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const bar = list[i] || {};
    close[i] = safeFinite(Number(bar.close));
    volume[i] = Math.max(0, safeFinite(Number(bar.volume)));
    if (i > 0) {
      const prev = close[i - 1];
      returns[i] = prev > EPS ? Math.log(Math.max(close[i], EPS) / prev) : 0;
    }
  }

  const sma5 = rollingMean(close, 5);
  const sma20 = rollingMean(close, 20);
  const std20 = rollingStd(close, 20);
  const volAvg5 = rollingMean(volume, 5);
  const volAvg20 = rollingMean(volume, 20);
  const retStd20 = rollingStd(returns, 20);

  const series = {};
  const allNeedDaily = false;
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
      const bar = list[i] || {};
      const high = safeFinite(Number(bar.high));
      const low = safeFinite(Number(bar.low));
      const open = safeFinite(Number(bar.open));
      const c = close[i];
      const span = high - low;
      if (pressure) pressure[i] = span > EPS ? safeFinite((c - open) / span) : 0;
      if (range) range[i] = safeFinite(span / Math.max(Math.abs(c), EPS));
      if (closePos) closePos[i] = span > EPS ? safeFinite((c - low) / span) : 0.5;
    }
    if (pressure) series.PRESSURE = pressure;
    if (range) series.HL_RANGE = range;
    if (closePos) series.CLOSE_POS = closePos;
  }
  if (need('FOMO') || need('DEV')) {
    const fomo = need('FOMO') ? new Float64Array(n) : null;
    const dev = need('DEV') ? new Float64Array(n) : null;
    for (let i = 20; i < n; i++) {
      const base = sma20[i];
      if (fomo) {
        const volBase = volAvg20[i] > EPS ? volAvg20[i] : 1;
        fomo[i] = base > EPS ? safeFinite((close[i] / base - 1) * (volume[i] / volBase)) : 0;
      }
      if (dev) dev[i] = safeFinite((close[i] - base) / (std20[i] + EPS));
    }
    if (fomo) series.FOMO = fomo;
    if (dev) series.DEV = dev;
  }
  if (need('LOG_VOL')) {
    const out = new Float64Array(n);
    for (let i = 20; i < n; i++) out[i] = safeFinite(Math.log(Math.max(retStd20[i], 0) + EPS));
    series.LOG_VOL = out;
  }
  if (need('VOL_CLUSTER')) {
    const out = new Float64Array(n);
    for (let i = 20; i < n; i++) {
      const base = volAvg20[i] > EPS ? volAvg20[i] : 0;
      out[i] = base ? safeFinite(volume[i] / base - 1) : 0;
    }
    series.VOL_CLUSTER = out;
  }
  if (need('VOL_TREND')) {
    const out = new Float64Array(n);
    for (let i = 20; i < n; i++) {
      const base = volAvg20[i] > EPS ? volAvg20[i] : 0;
      out[i] = base ? safeFinite((volAvg5[i] || 0) / base - 1) : 0;
    }
    series.VOL_TREND = out;
  }
  if (need('MOMENTUM_REV')) {
    const out = new Float64Array(n);
    for (let i = 5; i < n; i++) {
      const base = sma5[i];
      out[i] = base > EPS ? safeFinite(-(close[i] / base - 1)) : 0;
    }
    series.MOMENTUM_REV = out;
  }
  if (need('RSI')) series.RSI = rsiSeries(close, 14);
  if (need('ATR')) series.ATR = atrSeries(list, 14);

  const names = Object.keys(series);
  const warmup = Math.max(0, ...names.map(token => featureWarmup([token])));
  return { names, series, length: n, warmup, allNeedDaily };
}

export function ensureFeatureMatrix(bars, requested) {
  return computeFeatureMatrix(bars, requested);
}
