import { t as tr } from './i18n.js';
// 因子搜索：随机生成 / 遗传进化。纯逻辑部分不依赖 Worker，便于单测。
import { FEATURES, OPERATORS, FEATURE_TOKENS, OPERATOR_TOKENS, MAX_FORMULA_LEN, tokensToName, formatExpr, validateTokens } from './factorVocab.js';
import { executeTokens } from './factorVm.js';
import { analyzeFactor, splitStartForConfig } from './factorScore.js';
import { defaultParamsFromConfig, generateParamCombos } from './factorParams.js';

export function createRng(seed = 42) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state += 0x6D2B79F5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];

function featureNodes(features) {
  const allowed = new Set(features || FEATURE_TOKENS);
  return FEATURES.map(item => item.token).filter(token => allowed.has(token));
}

function operatorNodes(operators) {
  const allowed = new Set(operators || OPERATOR_TOKENS);
  return OPERATORS.filter(item => allowed.has(item.token));
}

function treeSize(node) {
  if (!node) return 0;
  return 1 + (node.children || []).reduce((sum, child) => sum + treeSize(child), 0);
}

function cloneTree(node) {
  return { token: node.token, children: (node.children || []).map(cloneTree) };
}

function treeTokens(node) {
  const out = [];
  const walk = current => {
    for (const child of current.children || []) walk(child);
    out.push(current.token);
  };
  walk(node);
  return out;
}

export function randomTree(rng, features = FEATURE_TOKENS, operators = OPERATOR_TOKENS, budget = MAX_FORMULA_LEN) {
  const leaves = featureNodes(features);
  if (!leaves.length) throw new Error(tr('factorSearch.err.noFeatures'));
  const ops = operatorNodes(operators);
  const make = (limit, depth = 0) => {
    const canOp = limit >= 2 && ops.length > 0;
    if (!canOp || (depth > 0 && rng() < 0.38)) return { token: pick(rng, leaves), children: [] };
    const usable = ops.filter(op => op.arity + 1 <= limit);
    if (!usable.length) return { token: pick(rng, leaves), children: [] };
    // 偏向二元算子，避免公式过度膨胀
    const weight = usable.map(op => op.arity === 2 ? 4 : (op.arity === 1 ? 2 : 1));
    const total = weight.reduce((a, b) => a + b, 0);
    let roll = rng() * total;
    let chosen = usable[usable.length - 1];
    for (let i = 0; i < usable.length; i++) {
      roll -= weight[i];
      if (roll <= 0) { chosen = usable[i]; break; }
    }
    const remaining = limit - 1 - chosen.arity;
    const budgets = Array(chosen.arity).fill(1);
    for (let i = 0; i < remaining; i++) budgets[Math.floor(rng() * chosen.arity)]++;
    return { token: chosen.token, children: budgets.map(b => make(b, depth + 1)) };
  };
  return make(Math.max(1, Math.floor(budget)));
}

function collectPaths(node, prefix = [], out = []) {
  out.push(prefix);
  (node.children || []).forEach((child, index) => collectPaths(child, prefix.concat(index), out));
  return out;
}

function nodeAt(root, path) {
  let current = root;
  for (const index of path) current = current.children[index];
  return current;
}

function replaceAt(root, path, replacement) {
  if (!path.length) return cloneTree(replacement);
  const copy = { token: root.token, children: (root.children || []).map(cloneTree) };
  let parent = copy;
  for (let i = 0; i < path.length - 1; i++) parent = parent.children[path[i]];
  parent.children[path[path.length - 1]] = cloneTree(replacement);
  return copy;
}

function mutateTree(root, rng, features, operators, maxLen) {
  for (let attempt = 0; attempt < 24; attempt++) {
    const paths = collectPaths(root);
    const path = pick(rng, paths);
    const node = nodeAt(root, path);
    const leaves = featureNodes(features);
    const ops = operatorNodes(operators);
    let replacement;
    if (!node.children?.length) {
      replacement = rng() < 0.55 ? { token: pick(rng, leaves), children: [] } : randomTree(rng, features, operators, Math.min(5, maxLen));
    } else {
      const sameArity = ops.filter(op => op.arity === node.children.length);
      if (sameArity.length && rng() < 0.6) {
        replacement = { token: pick(rng, sameArity).token, children: node.children.map(cloneTree) };
      } else {
        const sizeBefore = treeSize(node);
        const room = Math.max(1, Math.min(5, maxLen - (treeSize(root) - sizeBefore)));
        replacement = randomTree(rng, features, operators, room);
      }
    }
    const next = replaceAt(root, path, replacement);
    if (treeSize(next) <= maxLen) return next;
  }
  return cloneTree(root);
}

function crossoverTrees(a, b, rng, maxLen) {
  for (let attempt = 0; attempt < 24; attempt++) {
    const pathsA = collectPaths(a);
    const pathsB = collectPaths(b);
    const path = pick(rng, pathsA);
    const replacement = nodeAt(b, pick(rng, pathsB));
    const next = replaceAt(a, path, replacement);
    if (treeSize(next) <= maxLen) return next;
  }
  return cloneTree(a);
}

function analysisBetter(a, b) {
  if (!b) return true;
  if (!!a.passed !== !!b.passed) return !!a.passed;
  if (a.score !== b.score) return a.score > b.score;
  return (Number(a.metrics?.train?.net) || 0) > (Number(b.metrics?.train?.net) || 0);
}

function buildCandidateResult(check, analysis, params) {
  const normalizedParams = {
    lookback: Number(params.lookback),
    threshold: Number(params.threshold),
    minTrades: Number(params.minTrades),
  };
  return {
    id: `factor-${check.tokens.join('-').toLowerCase()}`,
    name: tokensToName(check.tokens),
    tokens: check.tokens,
    expr: check.expression,
    expression: check.expression,
    features: check.features,
    params: normalizedParams,
    // 搜索分数只来自训练段；验证分数仅用于搜索结束后的有限筛选。
    score: analysis.score,
    passed: analysis.passed,
    reasons: analysis.reasons,
    screenScore: analysis.validation?.score ?? analysis.score,
    validPassed: analysis.validation?.passed ?? false,
    validReasons: analysis.validation?.reasons ?? [],
    metrics: {
      full: analysis.metrics.full,
      train: analysis.metrics.train,
      valid: analysis.metrics.valid,
      test: null,
      walkForward: analysis.metrics.walkForward,
      split: analysis.metrics.split,
      splitIndex: analysis.metrics.splitIndex,
      startIndex: analysis.metrics.startIndex,
      endIndex: analysis.metrics.endIndex,
      bars: analysis.metrics.bars,
      evaluatedBars: analysis.metrics.evaluatedBars,
      fees: analysis.metrics.fees,
      contract: analysis.metrics.contract,
      params: analysis.metrics.params,
    },
  };
}

function candidateResult(tokens, featureMatrix, bars, options, paramCombos) {
  const check = validateTokens(tokens, { features: featureMatrix.names, maxLen: options.maxLen });
  if (!check.ok) return null;
  let values;
  try {
    values = executeTokens(check.tokens, featureMatrix.series, featureMatrix.length);
  } catch {
    return null;
  }
  let bestAnalysis = null;
  let bestParams = null;
  for (const params of paramCombos) {
    const analysis = analyzeFactor(bars, values, {
      ...options,
      lookback: params.lookback,
      threshold: params.threshold,
      minTrades: params.minTrades,
      warmup: check.warmup,
      includeDetails: false,
      evaluateTest: false,
    });
    if (!analysis.ok) continue;
    // 参数选择只用训练分数，验证/测试数据不得参与参数寻优。
    if (analysisBetter(analysis, bestAnalysis)) {
      bestAnalysis = analysis;
      bestParams = params;
    }
  }
  if (!bestAnalysis || !bestParams) return null;
  return buildCandidateResult(check, bestAnalysis, bestParams);
}

function better(a, b) {
  if (!b) return true;
  if (!!a.passed !== !!b.passed) return !!a.passed;
  if (a.score !== b.score) return a.score > b.score;
  const an = a.metrics?.train?.net ?? a.metrics?.full?.net ?? 0;
  const bn = b.metrics?.train?.net ?? b.metrics?.full?.net ?? 0;
  return an > bn;
}

/**
 * 运行搜索。返回候选数组；yieldControl 用于 Worker 在批次间让出事件循环以接收取消消息。
 */
export async function runFactorSearch({ featureMatrix, bars, config = {}, onProgress, isCancelled, yieldControl } = {}) {
  if (!featureMatrix?.series || !bars || !(bars.length > 0)) throw new Error(tr('factorSearch.err.noData'));
  const features = Array.isArray(config.features) && config.features.length ? config.features : FEATURE_TOKENS;
  const operators = Array.isArray(config.operators) && config.operators.length ? config.operators : OPERATOR_TOKENS;
  const maxLen = Math.max(2, Math.min(MAX_FORMULA_LEN, Math.floor(Number(config.maxLen) || MAX_FORMULA_LEN)));
  const total = Math.max(1, Math.floor(Number(config.candidates) || 300));
  const mode = config.mode === 'genetic' ? 'genetic' : 'random';
  const seed = Number.isFinite(Number(config.seed)) ? Number(config.seed) : 42;
  const rng = createRng(seed);
  const generatedCombos = generateParamCombos(config.paramSearch, seed);
  const paramCombos = generatedCombos.length ? generatedCombos : [defaultParamsFromConfig(config)];
  const options = {
    symbol: config.symbol || 'ES',
    micro: !!config.micro,
    capital: config.capital,
    periodMin: config.periodMin,
    fee: config.fee,
    slippage: config.slippage,
    minTrades: config.minTrades,
    trainRatio: config.trainRatio,
    validRatio: config.validRatio,
    lookback: config.lookback,
    threshold: config.threshold,
    maxDDPct: config.maxDDPct,
    tickSize: config.tickSize,
    pf: !!config.pf,
    maxLen,
    splitStartIndex: Number.isFinite(Number(config.splitStartIndex))
      ? Number(config.splitStartIndex)
      : splitStartForConfig({
        ...config,
        features: Array.isArray(config.features) && config.features.length ? config.features : featureMatrix.names,
      }),
    loopStart: config.loopStart,
    loopEnd: config.loopEnd,
    segments: config.segments || null,
  };
  const seen = new Set();
  const results = [];
  const yieldEvery = 12;
  let evaluated = 0;
  let lastProgress = 0;
  let best = null;

  const evaluateTree = async tree => {
    const key = treeTokens(tree).join(' ');
    if (seen.has(key)) return null;
    seen.add(key);
    const result = candidateResult(treeTokens(tree), featureMatrix, bars, options, paramCombos);
    evaluated++;
    if (result) {
      results.push(result);
      if (better(result, best)) best = result;
    }
    if (onProgress && (evaluated - lastProgress >= yieldEvery || evaluated >= total)) {
      lastProgress = evaluated;
      try { onProgress({ evaluated, total, best, candidates: results.length }); } catch {}
    }
    if (evaluated % yieldEvery === 0 && yieldControl) await yieldControl();
    return result;
  };

  const population = [];
  const populationSize = Math.min(80, Math.max(16, Math.min(total, Math.round(Math.sqrt(total) * 3))));

  if (mode === 'genetic') {
    let attempts = 0;
    while (evaluated < Math.min(total, populationSize) && attempts < total * 12) {
      attempts++;
      if (isCancelled?.()) break;
      const tree = randomTree(rng, features, operators, maxLen);
      const key = treeTokens(tree).join(' ');
      if (seen.has(key)) continue;
      const result = await evaluateTree(tree);
      if (result) population.push({ tree, result });
    }
    let geneticAttempts = 0;
    while (evaluated < total && geneticAttempts < total * 30) {
      geneticAttempts++;
      if (isCancelled?.()) break;
      // 从精英池中做二元锦标赛选择
      const parentPick = () => {
        if (!population.length) return randomTree(rng, features, operators, maxLen);
        const a = population[Math.floor(rng() * population.length)];
        const b = population[Math.floor(rng() * population.length)];
        return (better(a.result, b.result) ? a : b).tree;
      };
      let child = parentPick();
      const roll = rng();
      if (roll < 0.72 && population.length > 1) {
        child = crossoverTrees(parentPick(), parentPick(), rng, maxLen);
        if (rng() < 0.55) child = mutateTree(child, rng, features, operators, maxLen);
      } else {
        child = mutateTree(child, rng, features, operators, maxLen);
      }
      if (rng() < 0.08) child = randomTree(rng, features, operators, maxLen);
      const key = treeTokens(child).join(' ');
      if (seen.has(key)) continue;
      const result = await evaluateTree(child);
      if (result) {
        population.push({ tree: child, result });
        population.sort((a, b) => (better(a.result, b.result) ? -1 : (better(b.result, a.result) ? 1 : 0)));
        if (population.length > populationSize) population.length = populationSize;
      }
    }
  } else {
    let attempts = 0;
    while (evaluated < total && attempts < total * 40) {
      attempts++;
      if (isCancelled?.()) break;
      const tree = randomTree(rng, features, operators, maxLen);
      const key = treeTokens(tree).join(' ');
      if (seen.has(key)) continue;
      await evaluateTree(tree);
    }
  }

  const final = results
    .slice()
    .sort((a, b) => (better(a, b) ? -1 : (better(b, a) ? 1 : 0)))
    .slice(0, 160)
    .map(item => ({ ...item, expression: item.expr || formatExpr(item.tokens) }));
  if (onProgress) {
    try { onProgress({ evaluated, total, best: final[0] || null, candidates: final.length, done: true }); } catch {}
  }
  return {
    candidates: final,
    stats: {
      evaluated, total, unique: seen.size, passed: final.filter(item => item.passed).length, mode,
      paramCombos: paramCombos.length,
    },
  };
}
