import { t as tr } from './i18n.js';
// 因子实验室参数寻优：参数范围校验、网格/随机组合生成、最大 lookback 计算。
export const PARAM_LIMITS = Object.freeze({
  lookback: Object.freeze({ min: 5, max: 500, integer: true }),
  threshold: Object.freeze({ min: 0, max: 10, integer: false }),
  minTrades: Object.freeze({ min: 1, max: 10_000, integer: true }),
});

export const PARAM_KEYS = Object.freeze(['lookback', 'threshold', 'minTrades']);

const DEFAULT_RANGES = Object.freeze({
  lookback: Object.freeze({ min: 30, max: 120, step: 30 }),
  threshold: Object.freeze({ min: 0.3, max: 1.2, step: 0.3 }),
  minTrades: Object.freeze({ min: 5, max: 15, step: 5 }),
});

function roundParam(key, value) {
  if (PARAM_LIMITS[key]?.integer) return Math.round(value);
  return Math.round((Number(value) + Number.EPSILON) * 1e6) / 1e6;
}

function normalizeSpec(key, raw) {
  const limit = PARAM_LIMITS[key];
  const fallback = DEFAULT_RANGES[key];
  if (raw == null) {
    return { min: fallback.min, max: fallback.max, step: fallback.step };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(tr('factorParams.err.invalidSpec', { key }));
  }
  if (Array.isArray(raw.values)) {
    const values = raw.values
      .map(value => Number(value))
      .filter(value => Number.isFinite(value))
      .map(value => roundParam(key, value))
      .filter(value => value >= limit.min && value <= limit.max);
    if (!values.length) throw new Error(tr('factorParams.err.noValues', { key }));
    return { values: [...new Set(values)] };
  }
  const min = Number(raw.min);
  const max = Number(raw.max);
  const step = Number(raw.step);
  if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) ||
      step <= 0 || min > max) {
    throw new Error(tr('factorParams.err.invalidRange', { key }));
  }
  if (min < limit.min || max > limit.max) {
    throw new Error(tr('factorParams.err.outOfRange', { key, min: limit.min, max: limit.max }));
  }
  return { min: roundParam(key, min), max: roundParam(key, max), step };
}

export function normalizeParamSearch(input = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const mode = input.mode === 'grid' || input.mode === 'random' ? input.mode : 'off';
  if (mode === 'off') return null;
  const maxCombosRaw = Number(input.maxCombos);
  const maxCombos = Number.isFinite(maxCombosRaw)
    ? Math.max(1, Math.min(500, Math.floor(maxCombosRaw)))
    : 12;
  return {
    mode,
    lookback: normalizeSpec('lookback', input.lookback),
    threshold: normalizeSpec('threshold', input.threshold),
    minTrades: normalizeSpec('minTrades', input.minTrades),
    maxCombos,
  };
}

function valuesForSpec(key, spec) {
  if (Array.isArray(spec.values)) return spec.values.slice();
  const out = [];
  const eps = 1e-9;
  const step = Number(spec.step);
  for (let value = Number(spec.min), guard = 0; value <= Number(spec.max) + eps && guard < 200; guard++, value += step) {
    out.push(roundParam(key, value));
  }
  if (!out.length) out.push(roundParam(key, spec.min));
  return [...new Set(out)];
}

export function paramValuesForSpec(key, spec) {
  const normalized = normalizeSpec(key, spec);
  return valuesForSpec(key, normalized);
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

function allCombos(spec) {
  const lookbacks = valuesForSpec('lookback', spec.lookback);
  const thresholds = valuesForSpec('threshold', spec.threshold);
  const minTrades = valuesForSpec('minTrades', spec.minTrades);
  const combos = [];
  for (const lookback of lookbacks) {
    for (const threshold of thresholds) {
      for (const tradeCount of minTrades) {
        combos.push({ lookback, threshold, minTrades: tradeCount });
      }
    }
  }
  return combos;
}

function selectEvenly(list, limit) {
  if (list.length <= limit) return list.slice();
  if (limit <= 1) return [list[0]];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < limit; i++) {
    const idx = Math.round(i * (list.length - 1) / (limit - 1));
    if (seen.has(idx)) continue;
    seen.add(idx);
    out.push(list[idx]);
  }
  return out;
}

export function defaultParamsFromConfig(config = {}) {
  return {
    lookback: Math.max(5, Math.min(500, Math.floor(Number(config.lookback) || 60))),
    threshold: Number.isFinite(Number(config.threshold)) ? Number(config.threshold) : 0.5,
    minTrades: Math.max(1, Math.floor(Number(config.minTrades) || 10)),
  };
}

export function generateParamCombos(input, seed = 42) {
  const spec = normalizeParamSearch(input);
  if (!spec) return [];
  const combos = allCombos(spec);
  if (spec.mode === 'grid' || combos.length <= spec.maxCombos) return selectEvenly(combos, spec.maxCombos);
  const rng = createRng(Number(seed) || 42);
  const pool = combos.slice();
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, Math.min(spec.maxCombos, pool.length));
}

/** 当前实验允许的最大 lookback（用于固定共同切分起点和窗口预热前缀）。 */
export function maxLookbackForConfig(config = {}) {
  const base = Math.max(5, Math.min(500, Math.floor(Number(config.lookback) || 60)));
  let spec = null;
  try { spec = normalizeParamSearch(config.paramSearch); } catch { spec = null; }
  if (!spec) return base;
  const values = valuesForSpec('lookback', spec.lookback);
  return Math.max(base, ...values);
}

export function paramLabel(params = {}) {
  const lookback = Number.isFinite(Number(params.lookback)) ? Number(params.lookback) : 60;
  const threshold = Number.isFinite(Number(params.threshold)) ? Number(params.threshold) : 0.5;
  const minTrades = Number.isFinite(Number(params.minTrades)) ? Number(params.minTrades) : 10;
  return `LB ${lookback} · TH ${threshold} · TR ${minTrades}`;
}
