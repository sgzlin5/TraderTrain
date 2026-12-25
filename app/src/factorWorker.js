// 因子实验室 Worker：特征计算 + 公式搜索/滚动验证 + 长区间详情。
// 协议：
//   { type:'search', id, bars, config } 或 { type:'search', id, longRange, profileId, profileSnapshot, profilesSnapshot, config }
//   { type:'detail' | 'rangeInfo', requestId, runId, longRange?, config, profileId?, profileSnapshot?, profilesSnapshot?, tokens?, options? }
//   { type:'cancel', id }
import { computeFeatureMatrix } from './factorFeatures.js';
import { runFactorSearch } from './factorSearch.js';
import { runWalkForward } from './factorWalkForward.js';
import { executeTokens } from './factorVm.js';
import { analyzeFactor } from './factorScore.js';
import { validateTokens } from './factorVocab.js';
import { fetchLongMinuteRange, BT_LONG_MAX_BARS } from './longBacktest.js';
import { t as tr } from './i18n.js';
import { compactToColumnBars, longRangeSnapshot, compactAnalysisPayload } from './factorLongRange.js';
import { computeFactorIcAsync } from './factorIc.js';
import { runCrossSymbolValidation } from './factorCrossSymbol.js';
import { runCorrelationAnalysisAsync } from './factorCorrelation.js';
import { runRobustnessAnalysisAsync } from './factorRobustness.js';
import { buildAnalysisEnvelope, normalizeAnalysisConfig } from './factorAnalysis.js';

const cancelled = new Set();
const yieldToEventLoop = () => new Promise(resolve => setTimeout(resolve, 0));
let longCache = null;

function longCacheKey(msg) {
  const range = msg.longRange || {};
  const features = Array.isArray(msg.config?.features) ? msg.config.features.join(',') : '';
  return [msg.runId ?? msg.id, msg.profileId || '', range.startTs, range.endTs, Number(msg.config?.periodMin) || 1, features].join('|');
}

async function ensureLongData(msg) {
  const key = longCacheKey(msg);
  if (longCache?.key === key) return longCache;
  const range = msg.longRange || {};
  if (!Number.isFinite(Number(range.startTs)) || !Number.isFinite(Number(range.endTs))) {
    throw new Error(tr('factorWorker.err.longRange'));
  }
  const profile = msg.profileSnapshot ||
    (Array.isArray(msg.profilesSnapshot) ? msg.profilesSnapshot.find(item => item.id === msg.profileId) : null);
  if (!profile) throw new Error(tr('factorWorker.err.profileMissing'));
  const progressId = msg.id ?? msg.runId;
  const fetched = await fetchLongMinuteRange(profile, {
    startTs: Number(range.startTs),
    endTs: Number(range.endTs),
    maxBars: BT_LONG_MAX_BARS,
    shouldCancel: () => msg.id != null && cancelled.has(msg.id),
    onProgress: progress => {
      try {
        self.postMessage({ type: 'progress', id: progressId, requestId: msg.requestId, phase: 'fetch', ...progress });
      } catch {}
    },
  });
  if (!fetched.total || !fetched.bars?.length) throw new Error(tr('factorWorker.err.noLongData'));
  try {
    self.postMessage({ type: 'progress', id: progressId, requestId: msg.requestId, phase: 'features', evaluated: 0, total: msg.config?.candidates || 0 });
  } catch {}
  const bars = compactToColumnBars(fetched.bars);
  const featureMatrix = computeFeatureMatrix(bars, msg.config?.features);
  const rangeInfo = longRangeSnapshot({ fetched, columnBars: bars, config: msg.config || {}, profile });
  longCache = { key, bars, featureMatrix, rangeInfo };
  return longCache;
}

async function runSearchMessage(msg) {
  const id = msg.id;
  const config = msg.config || {};
  let bars = Array.isArray(msg.bars) ? msg.bars : [];
  let featureMatrix;
  let rangeInfo = null;
  if (msg.longRange) {
    const cache = await ensureLongData({ ...msg, runId: id });
    bars = cache.bars;
    featureMatrix = cache.featureMatrix;
    rangeInfo = cache.rangeInfo;
  } else {
    if (!bars.length) throw new Error(tr('factorWorker.err.noBars'));
    const features = Array.isArray(config.features) && config.features.length ? config.features : undefined;
    self.postMessage({ type: 'progress', id, phase: 'features', evaluated: 0, total: config.candidates || 0 });
    featureMatrix = computeFeatureMatrix(bars, features);
  }
  if (cancelled.has(id)) {
    self.postMessage({ type: 'cancelled', id });
    return;
  }
  let result;
  if (config.runMode === 'walkforward') {
    result = await runWalkForward({
      featureMatrix,
      bars,
      config,
      isCancelled: () => cancelled.has(id),
      yieldControl: yieldToEventLoop,
      onProgress: progress => self.postMessage({ type: 'progress', id, ...progress }),
    });
  } else {
    result = await runFactorSearch({
      featureMatrix,
      bars,
      config,
      isCancelled: () => cancelled.has(id),
      yieldControl: yieldToEventLoop,
      onProgress: progress => self.postMessage({ type: 'progress', id, phase: 'search', ...progress }),
    });
  }
  if (cancelled.has(id)) {
    self.postMessage({ type: 'cancelled', id });
    return;
  }
  self.postMessage({ type: 'result', id, ...result, featureWarmup: featureMatrix.warmup, rangeInfo });
}

async function handleDetailMessage(msg) {
  const requestId = msg.requestId;
  try {
    const cache = await ensureLongData(msg);
    if (msg.type === 'rangeInfo') {
      self.postMessage({ type: 'rangeInfo', requestId, rangeInfo: cache.rangeInfo });
      return;
    }
    const check = validateTokens(msg.tokens, { features: cache.featureMatrix.names });
    if (!check.ok) throw new Error(check.error);
    const values = executeTokens(check.tokens, cache.featureMatrix.series, cache.bars.length);
    const options = {
      ...(msg.options || {}),
      warmup: check.warmup,
      includeDetails: true,
      evaluateTest: msg.options?.evaluateTest !== false && msg.options?.flat !== true,
    };
    const analysis = analyzeFactor(cache.bars, values, options);
    if (!analysis.ok) throw new Error(analysis.error || tr('factorWorker.err.detailFailed'));
    const payload = compactAnalysisPayload(analysis, cache.bars, values, { tradeLimit: 200 });
    self.postMessage({ type: 'detailResult', requestId, result: payload, rangeInfo: cache.rangeInfo });
  } catch (error) {
    self.postMessage({ type: 'detailError', requestId, error: String(error?.message || error).slice(0, 500) });
  }
}

function analysisProgress(msg, phase, extra = {}) {
  try {
    self.postMessage({ type: 'analysisProgress', id: msg.id, requestId: msg.requestId, phase, ...extra });
  } catch {}
}

function analysisSnapshot(msg, rangeInfo = null) {
  return msg.dataSnapshot || rangeInfo || msg.primarySnapshot || null;
}

function analysisEnvelopeSafe(options) {
  try {
    return buildAnalysisEnvelope(options);
  } catch (error) {
    return buildAnalysisEnvelope({
      type: options.type || 'ic',
      config: options.config || {},
      candidate: options.candidate || null,
      frozen: !!options.frozen,
      status: 'error',
      warnings: [String(error?.message || error).slice(0, 500)],
    });
  }
}

async function loadAnalysisContext(msg) {
  const config = msg.config || {};
  if (msg.longRange) {
    const cache = await ensureLongData({ ...msg, config, runId: msg.runId ?? msg.id });
    return { bars: cache.bars, featureMatrix: cache.featureMatrix, rangeInfo: cache.rangeInfo };
  }
  const bars = msg.bars;
  if (!bars || !(bars.length > 0)) throw new Error(tr('factorWorker.err.noAnalysisData'));
  const featureMatrix = computeFeatureMatrix(bars, Array.isArray(config.features) && config.features.length ? config.features : undefined);
  return { bars, featureMatrix, rangeInfo: null };
}

async function handleAnalysisMessage(msg) {
  const analysisType = msg.analysisType;
  const requestId = msg.requestId;
  const id = msg.id;
  try {
    if (!id || !cancelled.has(id)) analysisProgress(msg, 'start', { analysisType });
    if (cancelled.has(id)) {
      self.postMessage({ type: 'cancelled', id, requestId });
      return;
    }
    let result = null;
    if (analysisType === 'crossSymbol') {
      const profiles = Array.isArray(msg.profiles) ? msg.profiles : (Array.isArray(msg.profilesSnapshot) ? msg.profilesSnapshot : []);
      analysisProgress(msg, 'crossSymbol', { current: 0, total: profiles.length });
      result = await runCrossSymbolValidation({
        candidate: msg.candidate,
        config: msg.config || {},
        profiles,
        primaryProfileId: msg.profileId || null,
        primarySymbol: msg.primarySymbol || msg.config?.symbol || null,
        frozen: msg.frozen === true,
        testRange: msg.testRange || null,
        primaryBars: msg.bars || null,
        primaryOptions: msg.primaryOptions || null,
        primarySnapshot: msg.dataSnapshot || null,
        params: msg.params || msg.candidate?.params || null,
        targets: msg.targets,
        minTrades: msg.minTrades,
        minNet: msg.minNet,
        expectedBars: msg.expectedBars ?? null,
        loadBars: msg.loadBars || null,
        isCancelled: () => cancelled.has(id),
        onProgress: progress => analysisProgress(msg, 'crossSymbol', progress),
      });
      await yieldToEventLoop();
      if (cancelled.has(id)) {
        self.postMessage({ type: 'cancelled', id, requestId });
        return;
      }
      self.postMessage({ type: 'analysisResult', id, requestId, result });
      return;
    }

    const config = msg.config || {};
    let context = null;
    if (analysisType !== 'crossSymbol') {
      if (msg.longRange) {
        context = await loadAnalysisContext(msg);
      } else {
        // 普通区间也允许调用方仅传 bars；分析阶段统一在 Worker 内构建特征矩阵。
        context = await loadAnalysisContext(msg);
      }
    }
    if (cancelled.has(id)) {
      self.postMessage({ type: 'cancelled', id, requestId });
      return;
    }
    const bars = context?.bars || null;
    const featureMatrix = context?.featureMatrix || null;
    const rangeInfo = context?.rangeInfo || null;
    const snapshot = analysisSnapshot(msg, rangeInfo);
    const normalizedConfig = normalizeAnalysisConfig(config);

    if (analysisType === 'ic') {
      analysisProgress(msg, 'compute', { analysisType });
      await yieldToEventLoop();
      if (cancelled.has(id)) {
        self.postMessage({ type: 'cancelled', id, requestId });
        return;
      }
      const check = validateTokens(msg.tokens || msg.candidate?.tokens, { features: featureMatrix?.names });
      if (!check.ok) throw new Error(check.error);
      const values = executeTokens(check.tokens, featureMatrix.series, featureMatrix.length);
      const ic = await computeFactorIcAsync(values, bars, {
        ...(msg.options || {}),
        warmup: check.warmup,
        frozen: msg.frozen === true,
        evaluateTest: msg.frozen === true,
      }, {
        isCancelled: () => cancelled.has(id),
        yieldControl: yieldToEventLoop,
        onProgress: progress => analysisProgress(msg, 'compute', { analysisType, ...progress }),
      });
      if (!ic?.ok) {
        const envelope = analysisEnvelopeSafe({
          type: 'ic', config: normalizedConfig, candidate: msg.candidate,
          tokens: msg.tokens || msg.candidate?.tokens, params: msg.params || msg.candidate?.params,
          dataSnapshot: snapshot, frozen: msg.frozen === true,
          status: ic?.status === 'insufficient_data' ? 'insufficient_data' : 'error',
          warnings: [ic?.error || tr('factorWorker.err.icFailed')],
        });
        self.postMessage({ type: 'analysisResult', id, requestId, result: envelope });
        return;
      }
      result = analysisEnvelopeSafe({
        type: 'ic', config: normalizedConfig, candidate: msg.candidate,
        tokens: msg.tokens || msg.candidate?.tokens, params: msg.params || msg.candidate?.params,
        dataSnapshot: snapshot, frozen: msg.frozen === true,
        usedRanges: ic.summary?.usedRanges || [], summary: ic.summary,
        status: ic.status, warnings: ic.warnings || [],
        extra: { visibleEndIndex: ic.visibleEndIndex, horizons: ic.horizons },
      });
    } else if (analysisType === 'correlation') {
      analysisProgress(msg, 'compute', { analysisType, evaluated: 0, total: (msg.candidates || []).length });
      await yieldToEventLoop();
      if (cancelled.has(id)) {
        self.postMessage({ type: 'cancelled', id, requestId });
        return;
      }
      const visibleEndIndex = msg.visibleEndIndex ?? msg.options?.visibleEndIndex;
      result = await runCorrelationAnalysisAsync({
        candidates: msg.candidates || [],
        bars,
        featureMatrix,
        config,
        visibleEndIndex,
        options: {
          ...(msg.options || {}),
          dataSnapshot: snapshot,
          usedRanges: msg.options?.usedRanges || ['train', 'valid'],
          frozen: false,
        },
      }, {
        isCancelled: () => cancelled.has(id),
        yieldControl: yieldToEventLoop,
        onProgress: progress => analysisProgress(msg, 'compute', { analysisType, ...progress }),
      });
    } else if (analysisType === 'robustness') {
      analysisProgress(msg, 'compute', { analysisType });
      await yieldToEventLoop();
      if (cancelled.has(id)) {
        self.postMessage({ type: 'cancelled', id, requestId });
        return;
      }
      result = await runRobustnessAnalysisAsync({
        candidate: msg.candidate,
        bars,
        featureMatrix,
        config,
        frozen: msg.frozen === true,
        options: {
          ...(msg.options || {}),
          dataSnapshot: snapshot,
        },
      }, {
        isCancelled: () => cancelled.has(id),
        yieldControl: yieldToEventLoop,
        onProgress: progress => analysisProgress(msg, 'compute', { analysisType, ...progress }),
      });
    } else {
      throw new Error(tr('factorWorker.err.unknownAnalysis', { type: analysisType }));
    }
    // 同步计算期间到达的取消消息会在这次让出事件循环后被处理，结果不再回传。
    await yieldToEventLoop();
    if (cancelled.has(id)) {
      self.postMessage({ type: 'cancelled', id, requestId });
      return;
    }
    analysisProgress(msg, 'done', { analysisType });
    self.postMessage({ type: 'analysisResult', id, requestId, result });
  } catch (error) {
    if (cancelled.has(id)) self.postMessage({ type: 'cancelled', id, requestId });
    else self.postMessage({ type: 'analysisError', id, requestId, error: String(error?.message || error).slice(0, 500) });
  } finally {
    if (id != null) cancelled.delete(id);
  }
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  if (msg.type === 'cancel') {
    if (msg.id != null) cancelled.add(msg.id);
    return;
  }
  if (msg.type === 'detail' || msg.type === 'rangeInfo') {
    await handleDetailMessage(msg);
    return;
  }
  if (msg.type === 'analysis') {
    await handleAnalysisMessage(msg);
    return;
  }
  if (msg.type !== 'search') return;
  const id = msg.id;
  try {
    await runSearchMessage(msg);
  } catch (error) {
    if (cancelled.has(id)) self.postMessage({ type: 'cancelled', id });
    else self.postMessage({ type: 'error', id, error: String(error?.message || error).slice(0, 500) });
  } finally {
    cancelled.delete(id);
  }
};
