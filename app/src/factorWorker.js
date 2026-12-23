// 因子实验室 Worker：特征计算 + 公式搜索/滚动验证 + 评分。
// 主线程发送 { type:'search', id, bars, config }；可发送 { type:'cancel', id } 取消。
import { computeFeatureMatrix } from './factorFeatures.js';
import { runFactorSearch } from './factorSearch.js';
import { runWalkForward } from './factorWalkForward.js';

const cancelled = new Set();

const yieldToEventLoop = () => new Promise(resolve => setTimeout(resolve, 0));

self.onmessage = async (event) => {
  const msg = event.data || {};
  if (msg.type === 'cancel') {
    if (msg.id != null) cancelled.add(msg.id);
    return;
  }
  if (msg.type !== 'search') return;
  const id = msg.id;
  const config = msg.config || {};
  const bars = Array.isArray(msg.bars) ? msg.bars : [];
  try {
    if (!bars.length) throw new Error('没有可用的 K 线数据');
    const features = Array.isArray(config.features) && config.features.length ? config.features : undefined;
    self.postMessage({ type: 'progress', id, phase: 'features', evaluated: 0, total: config.candidates || 0 });
    const featureMatrix = computeFeatureMatrix(bars, features);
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
    self.postMessage({ type: 'result', id, ...result, featureWarmup: featureMatrix.warmup });
  } catch (error) {
    self.postMessage({ type: 'error', id, error: String(error?.message || error).slice(0, 500) });
  } finally {
    cancelled.delete(id);
  }
};
