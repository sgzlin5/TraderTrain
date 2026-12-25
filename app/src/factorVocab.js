// 因子实验室：公式词表与 token 校验（后缀表达式 / StackVM 语义）。
// 特征 token 或算子 token 组成后缀序列，例如 ["FOMO", "DEV", "SUB"] = SUB(FOMO, DEV)。

import { t as tr } from './i18n.js';

const feature = (token, group) => ({
  token, group,
  get name() { return tr(`factorVocab.feature.${token}.name`); },
  get desc() { return tr(`factorVocab.feature.${token}.desc`); },
});
const operator = (token, arity, group) => ({
  token, arity, group,
  get name() { return tr(`factorVocab.operator.${token}.name`); },
  get desc() { return tr(`factorVocab.operator.${token}.desc`); },
});

export const FEATURES = [
  feature('RET', 'base'), feature('PRESSURE', 'base'), feature('FOMO', 'base'),
  feature('DEV', 'base'), feature('LOG_VOL', 'base'), feature('VOL_CLUSTER', 'advanced'),
  feature('MOMENTUM_REV', 'advanced'), feature('RSI', 'advanced'), feature('HL_RANGE', 'advanced'),
  feature('CLOSE_POS', 'advanced'), feature('VOL_TREND', 'advanced'), feature('ATR', 'advanced'),
];

export const OPERATORS = [
  operator('ADD', 2, 'math'), operator('SUB', 2, 'math'), operator('MUL', 2, 'math'),
  operator('DIV', 2, 'math'), operator('NEG', 1, 'math'), operator('ABS', 1, 'math'),
  operator('SIGN', 1, 'math'), operator('GATE', 3, 'logic'), operator('JUMP', 1, 'time'),
  operator('DECAY', 1, 'time'), operator('DELAY1', 1, 'time'), operator('MAX3', 1, 'time'),
];

export const FEATURE_MAP = new Map(FEATURES.map(item => [item.token, item]));
export const OPERATOR_MAP = new Map(OPERATORS.map(item => [item.token, item]));
export const FEATURE_TOKENS = FEATURES.map(item => item.token);
export const OPERATOR_TOKENS = OPERATORS.map(item => item.token);
export const DEFAULT_FEATURES = ['RET', 'PRESSURE', 'FOMO', 'DEV', 'LOG_VOL'];

export const MAX_FORMULA_LEN = 12;

// 特征自身的历史预热需求（根）。
export const FEATURE_WARMUP = Object.freeze({
  FOMO: 20, DEV: 20, VOL_CLUSTER: 20, VOL_TREND: 20, LOG_VOL: 21,
  RSI: 14, ATR: 14, MOMENTUM_REV: 5,
});

// 算子需要额外向前回溯的历史根数；按表达式树路径累计。
export const OPERATOR_HISTORY_WARMUP = Object.freeze({
  JUMP: 20, DECAY: 2, DELAY1: 1, MAX3: 2,
});

/** 按后缀表达式树计算累计历史需求；对独立特征列表返回最大特征预热。 */
export function featureWarmup(tokens) {
  const stack = [];
  for (const raw of tokens || []) {
    const token = String(raw || '').toUpperCase();
    if (FEATURE_MAP.has(token)) {
      stack.push(FEATURE_WARMUP[token] || 0);
      continue;
    }
    const op = OPERATOR_MAP.get(token);
    if (!op) continue;
    if (op.arity === 1) {
      if (!stack.length) continue;
      const child = stack.pop();
      stack.push(child + (OPERATOR_HISTORY_WARMUP[token] || 0));
    } else {
      if (stack.length < op.arity) continue;
      const args = stack.splice(stack.length - op.arity, op.arity);
      stack.push(Math.max(...args));
    }
  }
  return stack.length ? (stack.length === 1 ? stack[0] : Math.max(...stack)) : 0;
}

/**
 * 实验级共同预热：在启用特征、允许算子与最大长度约束下，任意合法表达式的最大累计历史需求。
 * 用动态规划按 token 预算求最长历史路径；足够覆盖所有候选公式，保证切分边界一致。
 */
export function maxExpressionWarmup({ features = null, operators = null, maxLen = MAX_FORMULA_LEN } = {}) {
  const allowedFeatures = (Array.isArray(features) && features.length ? features : FEATURE_TOKENS)
    .map(token => String(token || '').toUpperCase())
    .filter(token => FEATURE_MAP.has(token));
  let maxFeature = 0;
  for (const token of allowedFeatures) maxFeature = Math.max(maxFeature, FEATURE_WARMUP[token] || 0);
  const allowedOps = (Array.isArray(operators) && operators.length ? operators : OPERATOR_TOKENS)
    .map(token => OPERATOR_MAP.get(String(token || '').toUpperCase()))
    .filter(Boolean);
  const length = Math.max(1, Math.min(MAX_FORMULA_LEN, Math.floor(Number(maxLen) || MAX_FORMULA_LEN)));
  const dp = new Array(length + 1).fill(maxFeature);
  for (let l = 2; l <= length; l++) {
    let best = dp[l - 1];
    for (const op of allowedOps) {
      if (op.arity > l - 1) continue;
      const childBudget = l - op.arity;
      if (childBudget < 1) continue;
      const result = op.arity === 1
        ? dp[childBudget] + (OPERATOR_HISTORY_WARMUP[op.token] || 0)
        : dp[childBudget];
      if (result > best) best = result;
    }
    dp[l] = best;
  }
  return dp[length];
}

export function formatExpr(tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  const stack = [];
  for (const raw of list) {
    const token = String(raw || '').toUpperCase();
    if (FEATURE_MAP.has(token)) {
      stack.push(token);
      continue;
    }
    const op = OPERATOR_MAP.get(token);
    if (!op) {
      stack.push(token);
      continue;
    }
    if (stack.length < op.arity) return list.join(' ');
    const args = stack.splice(stack.length - op.arity, op.arity);
    stack.push(`${op.token}(${args.join(', ')})`);
  }
  return stack.length === 1 ? stack[0] : list.join(' ');
}

export function tokensToName(tokens) {
  const list = (tokens || []).map(token => String(token || '').trim().toUpperCase()).filter(Boolean);
  const raw = list.join('_');
  if (!raw) return 'FACTOR';
  if (raw.length <= 48) return raw;
  let hash = 5381;
  for (let i = 0; i < raw.length; i++) hash = ((hash * 33) ^ raw.charCodeAt(i)) >>> 0;
  return `${raw.slice(0, 40)}_${hash.toString(36).slice(0, 6)}`;
}

export function validateTokens(input, { features = FEATURE_TOKENS, maxLen = MAX_FORMULA_LEN } = {}) {
  if (!Array.isArray(input) || !input.length) return { ok: false, error: tr('factorVocab.error.empty') };
  const tokens = input.map(value => String(value || '').trim().toUpperCase()).filter(Boolean);
  if (!tokens.length) return { ok: false, error: tr('factorVocab.error.empty') };
  if (tokens.length > maxLen) return { ok: false, error: tr('factorVocab.error.tooLong', { max: maxLen }) };
  const allowedFeatures = features instanceof Set ? features : new Set(features || FEATURE_TOKENS);
  const usedFeatures = [];
  const stack = [];
  for (const token of tokens) {
    if (FEATURE_MAP.has(token)) {
      if (!allowedFeatures.has(token)) return { ok: false, error: tr('factorVocab.error.featureDisabled', { token }) };
      stack.push(token);
      if (!usedFeatures.includes(token)) usedFeatures.push(token);
      continue;
    }
    const op = OPERATOR_MAP.get(token);
    if (!op) return { ok: false, error: tr('factorVocab.error.unknownToken', { token }) };
    if (stack.length < op.arity) return { ok: false, error: tr('factorVocab.error.arity', { token, arity: op.arity }) };
    stack.length -= op.arity;
    stack.push(token);
    if (stack.length > 32) return { ok: false, error: tr('factorVocab.error.stackDeep') };
  }
  if (stack.length !== 1) return { ok: false, error: tr('factorVocab.error.unbalanced') };
  return {
    ok: true,
    tokens,
    expression: formatExpr(tokens),
    features: usedFeatures,
    warmup: featureWarmup(tokens),
  };
}
