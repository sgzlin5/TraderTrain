// 因子公式 StackVM：按后缀 token 序列执行，返回与 bars 等长的因子值数组。
// 所有算子对 warmup / 除零 / 非有限值都返回 0，避免 NaN/Inf 污染评分。
import { FEATURE_MAP, OPERATOR_MAP, validateTokens } from './factorVocab.js';
import { t as tr } from './i18n.js';

const EPS = 1e-12;

function finiteOrZero(value) {
  return Number.isFinite(value) ? value : 0;
}

function unary(a, fn) {
  const n = a.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = finiteOrZero(fn(a[i], i));
  return out;
}

function binary(a, b, fn) {
  const n = a.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = finiteOrZero(fn(a[i], b[i], i));
  return out;
}

function ternary(cond, x, y) {
  const n = cond.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = finiteOrZero(cond[i] > 0 ? x[i] : y[i]);
  return out;
}

function jumpZ(x, period = 20) {
  const n = x.length;
  const out = new Float64Array(n);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = x[i];
    sum += v;
    sumSq += v * v;
    if (i >= period) {
      const old = x[i - period];
      sum -= old;
      sumSq -= old * old;
    }
    if (i >= period - 1) {
      const mean = sum / period;
      const std = Math.sqrt(Math.max(0, sumSq / period - mean * mean));
      out[i] = std > EPS ? finiteOrZero((v - mean) / std) : 0;
    }
  }
  return out;
}

export function executeTokens(tokens, features, length = null) {
  const series = features && typeof features === 'object' ? features : {};
  const check = validateTokens(tokens, { features: Object.keys(series) });
  if (!check.ok) throw new Error(check.error);
  const n = Number.isFinite(length) ? length : (series[check.features[0]]?.length || 0);
  if (!n) throw new Error(tr('factorVm.err.noData'));
  const stack = [];
  for (const token of check.tokens) {
    if (FEATURE_MAP.has(token)) {
      const source = series[token];
      if (!source || source.length !== n) throw new Error(tr('factorVm.err.featureLength', { token }));
      stack.push(source);
      continue;
    }
    const op = OPERATOR_MAP.get(token);
    if (!op) throw new Error(tr('factorVm.err.unknownToken', { token }));
    if (stack.length < op.arity) throw new Error(tr('factorVm.err.arity', { token }));
    if (op.token === 'GATE') {
      const y = stack.pop();
      const x = stack.pop();
      const cond = stack.pop();
      stack.push(ternary(cond, x, y));
    } else if (op.arity === 1) {
      const a = stack.pop();
      if (op.token === 'NEG') stack.push(unary(a, value => -value));
      else if (op.token === 'ABS') stack.push(unary(a, value => Math.abs(value)));
      else if (op.token === 'SIGN') stack.push(unary(a, value => Math.sign(value)));
      else if (op.token === 'JUMP') stack.push(jumpZ(a, 20));
      else if (op.token === 'DELAY1') stack.push(unary(a, (value, i) => (i > 0 ? a[i - 1] : 0)));
      else if (op.token === 'DECAY') {
        stack.push(unary(a, (value, i) => value + 0.8 * (i > 0 ? a[i - 1] : 0) + 0.6 * (i > 1 ? a[i - 2] : 0)));
      } else if (op.token === 'MAX3') {
        stack.push(unary(a, (value, i) => Math.max(value, i > 0 ? a[i - 1] : 0, i > 1 ? a[i - 2] : 0)));
      } else {
        throw new Error(tr('factorVm.err.unimplementedOp', { token: op.token }));
      }
    } else {
      const b = stack.pop();
      const a = stack.pop();
      if (op.token === 'ADD') stack.push(binary(a, b, (x, y) => x + y));
      else if (op.token === 'SUB') stack.push(binary(a, b, (x, y) => x - y));
      else if (op.token === 'MUL') stack.push(binary(a, b, (x, y) => x * y));
      else if (op.token === 'DIV') stack.push(binary(a, b, (x, y) => (y !== 0 ? x / y : 0)));
      else throw new Error(tr('factorVm.err.unimplementedOp', { token: op.token }));
    }
  }
  if (stack.length !== 1) throw new Error(tr('factorVm.err.unbalanced'));
  const result = stack[0];
  if (result.length !== n) throw new Error(tr('factorVm.err.resultLength'));
  return result;
}

export function evaluateFormula(tokens, featureMatrix, options = {}) {
  const series = featureMatrix?.series || featureMatrix || {};
  return executeTokens(tokens, series, options.length ?? featureMatrix?.length ?? null);
}
