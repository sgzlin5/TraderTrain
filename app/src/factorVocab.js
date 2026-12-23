// 因子实验室：公式词表与 token 校验（后缀表达式 / StackVM 语义）。
// 特征 token 或算子 token 组成后缀序列，例如 ["FOMO", "DEV", "SUB"] = SUB(FOMO, DEV)。

export const FEATURES = [
  { token: 'RET', group: 'base', name: '收益率', desc: '对数收益率 log(close / close[1])' },
  { token: 'PRESSURE', group: 'base', name: '买压', desc: '(close - open) / (high - low)，衡量 K 线实体方向压力' },
  { token: 'FOMO', group: 'base', name: 'FOMO', desc: '(close / SMA20 - 1) * (volume / AVG_VOL20)，放量追涨强度' },
  { token: 'DEV', group: 'base', name: '偏离', desc: '(close - SMA20) / STD20，价格相对均值的标准差偏离' },
  { token: 'LOG_VOL', group: 'base', name: '对数波动率', desc: 'log(20 根收益率标准差 + 1e-9)' },
  { token: 'VOL_CLUSTER', group: 'advanced', name: '成交量簇', desc: 'volume / AVG_VOL20 - 1' },
  { token: 'MOMENTUM_REV', group: 'advanced', name: '动量反转', desc: '-(close / SMA5 - 1)，短期均值回归' },
  { token: 'RSI', group: 'advanced', name: 'RSI(14)', desc: '(RSI14 - 50) / 50，缩放到 -1..1' },
  { token: 'HL_RANGE', group: 'advanced', name: '高低振幅', desc: '(high - low) / close' },
  { token: 'CLOSE_POS', group: 'advanced', name: '收盘位置', desc: '(close - low) / (high - low)，0..1' },
  { token: 'VOL_TREND', group: 'advanced', name: '量能趋势', desc: 'AVG_VOL5 / AVG_VOL20 - 1' },
  { token: 'ATR', group: 'advanced', name: 'ATR(14)', desc: 'ATR14 / close，归一化真实波幅' },
];

export const OPERATORS = [
  { token: 'ADD', arity: 2, group: 'math', name: '加', desc: 'ADD(a, b) = a + b' },
  { token: 'SUB', arity: 2, group: 'math', name: '减', desc: 'SUB(a, b) = a - b' },
  { token: 'MUL', arity: 2, group: 'math', name: '乘', desc: 'MUL(a, b) = a * b' },
  { token: 'DIV', arity: 2, group: 'math', name: '除', desc: 'DIV(a, b) = a / b（除零返回 0）' },
  { token: 'NEG', arity: 1, group: 'math', name: '取反', desc: 'NEG(x) = -x' },
  { token: 'ABS', arity: 1, group: 'math', name: '绝对值', desc: 'ABS(x) = |x|' },
  { token: 'SIGN', arity: 1, group: 'math', name: '符号', desc: 'SIGN(x) = -1 / 0 / 1' },
  { token: 'GATE', arity: 3, group: 'logic', name: '门控', desc: 'GATE(cond, x, y) = cond > 0 ? x : y' },
  { token: 'JUMP', arity: 1, group: 'time', name: '跳跃 z-score', desc: 'JUMP(x) = (x - mean(x,20)) / std(x,20)' },
  { token: 'DECAY', arity: 1, group: 'time', name: '衰减', desc: 'DECAY(x) = x + 0.8*x[1] + 0.6*x[2]' },
  { token: 'DELAY1', arity: 1, group: 'time', name: '延迟 1 根', desc: 'DELAY1(x) = x[1]' },
  { token: 'MAX3', arity: 1, group: 'time', name: '近 3 根最大', desc: 'MAX3(x) = max(x, x[1], x[2])' },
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
  if (!Array.isArray(input) || !input.length) return { ok: false, error: '公式为空' };
  const tokens = input.map(value => String(value || '').trim().toUpperCase()).filter(Boolean);
  if (!tokens.length) return { ok: false, error: '公式为空' };
  if (tokens.length > maxLen) return { ok: false, error: `公式超过最大长度 ${maxLen}` };
  const allowedFeatures = features instanceof Set ? features : new Set(features || FEATURE_TOKENS);
  const usedFeatures = [];
  const stack = [];
  for (const token of tokens) {
    if (FEATURE_MAP.has(token)) {
      if (!allowedFeatures.has(token)) return { ok: false, error: `特征 ${token} 未启用` };
      stack.push(token);
      if (!usedFeatures.includes(token)) usedFeatures.push(token);
      continue;
    }
    const op = OPERATOR_MAP.get(token);
    if (!op) return { ok: false, error: `未知 token：${token}` };
    if (stack.length < op.arity) return { ok: false, error: `${token} 需要 ${op.arity} 个参数` };
    stack.length -= op.arity;
    stack.push(token);
    if (stack.length > 32) return { ok: false, error: '公式栈过深' };
  }
  if (stack.length !== 1) return { ok: false, error: '公式栈不平衡（最终必须只剩 1 个结果）' };
  return {
    ok: true,
    tokens,
    expression: formatExpr(tokens),
    features: usedFeatures,
    warmup: featureWarmup(tokens),
  };
}
