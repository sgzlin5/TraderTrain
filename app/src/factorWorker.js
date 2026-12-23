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
import { compactToColumnBars, longRangeSnapshot, compactAnalysisPayload } from './factorLongRange.js';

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
    throw new Error('长区间范围无效');
  }
  const profile = msg.profileSnapshot ||
    (Array.isArray(msg.profilesSnapshot) ? msg.profilesSnapshot.find(item => item.id === msg.profileId) : null);
  if (!profile) throw new Error('找不到长区间行情档案');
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
  if (!fetched.total || !fetched.bars?.length) throw new Error('所选长区间没有可用的 1m 数据');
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
    if (!bars.length) throw new Error('没有可用的 K 线数据');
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
    if (!analysis.ok) throw new Error(analysis.error || '长区间详情计算失败');
    const payload = compactAnalysisPayload(analysis, cache.bars, values, { tradeLimit: 200 });
    self.postMessage({ type: 'detailResult', requestId, result: payload, rangeInfo: cache.rangeInfo });
  } catch (error) {
    self.postMessage({ type: 'detailError', requestId, error: String(error?.message || error).slice(0, 500) });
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
