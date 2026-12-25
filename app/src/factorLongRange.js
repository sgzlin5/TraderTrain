import { t as tr } from './i18n.js';
// 1m 长区间因子实验管线：复用 longBacktest 的分页/紧凑行情，转成列式数组供 Worker 顺序计算。
import { BT_MAX_BARS } from './backtest.js';
import { BT_LONG_MAX_BARS, compactMinuteBars, packMinutePage } from './longBacktest.js';
import { createBarAccess, createColumnBars } from './factorBars.js';
import { fingerprintColumns, profileSignature } from './factorVersion.js';

export const FACTOR_LONG_MAX_BARS = BT_LONG_MAX_BARS;
const MIN = 60_000;

export function estimateRangeBars(config = {}) {
  const periodMin = Math.max(1, Number(config.periodMin) || 1);
  const start = Number(config.startTs);
  const end = Number(config.endTs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.floor((end - start) / (periodMin * MIN)) + 1;
}

/** 仅 1m 数据复用 longBacktest 长区间管线；其他周期超过普通容量仍由页面明确提示。 */
export function shouldUseLongRange(config = {}, profile = null) {
  if (Number(config?.periodMin) !== 1) return false;
  const estimated = estimateRangeBars(config);
  if (estimated > BT_MAX_BARS) return true;
  if (profile && Number(profile.bars) > BT_MAX_BARS) {
    const start = Number(config.startTs);
    const end = Number(config.endTs);
    if (Number.isFinite(start) && Number.isFinite(end) &&
        start <= Number(profile.first) && end >= Number(profile.last)) return true;
  }
  return false;
}

function emptyColumns(length) {
  return {
    timestamp: new Float64Array(length),
    open: new Float64Array(length),
    high: new Float64Array(length),
    low: new Float64Array(length),
    close: new Float64Array(length),
    volume: new Float64Array(length),
  };
}

/** 紧凑分钟行情 / 普通 bars -> 列式 bars（供 computeFeatureMatrix 与 analyzeFactor 使用）。 */
export function compactToColumnBars(compact) {
  if (!compact) throw new Error(tr('factorLongRange.err.missingData'));
  if (!Array.isArray(compact) && compact.columns) return createColumnBars(compact.columns);
  let columns;
  if (!Array.isArray(compact) && typeof compact.exportColumns === 'function') {
    columns = compact.exportColumns();
  } else {
    const length = Math.max(0, Math.floor(Number(compact.length) || 0));
    columns = emptyColumns(length);
    for (let i = 0; i < length; i++) {
      const row = typeof compact.at === 'function' ? compact.at(i) : compact[i];
      if (!row) continue;
      columns.timestamp[i] = Number(row.timestamp ?? row.openTime ?? 0);
      columns.open[i] = Number(row.open);
      columns.high[i] = Number(row.high);
      columns.low[i] = Number(row.low);
      columns.close[i] = Number(row.close);
      columns.volume[i] = Number(row.volume ?? 0);
    }
  }
  return createColumnBars(columns);
}

/** 兼容小体量测试：把普通 bars 转紧凑分页再展开，验证与普通路径一致。 */
export function barsToCompact(bars, pageSize = 50_000) {
  const pages = [];
  for (let start = 0; start < bars.length; start += pageSize) {
    pages.push(packMinutePage(bars.slice(start, start + pageSize)));
  }
  return compactMinuteBars(pages);
}

export function longRangeSnapshot({ fetched, columnBars, config = {}, profile = null } = {}) {
  const columns = columnBars?.columns || {};
  const total = Math.max(0, Math.floor(Number(fetched?.total ?? columnBars?.length ?? 0) || 0));
  const firstTs = columns.timestamp?.[0];
  const lastTs = columns.timestamp?.[total - 1];
  const actualStartTs = Number.isFinite(Number(fetched?.from)) ? Number(fetched.from) : (Number.isFinite(Number(firstTs)) ? Number(firstTs) : null);
  const actualEndTs = Number.isFinite(Number(fetched?.to)) ? Number(fetched.to) : (Number.isFinite(Number(lastTs)) ? Number(lastTs) : null);
  return {
    profileId: profile?.id || config.profileId || null,
    symbol: profile?.symbol || config.symbol || null,
    periodMin: 1,
    requestedStartTs: Number.isFinite(Number(config.startTs)) ? Number(config.startTs) : null,
    requestedEndTs: Number.isFinite(Number(config.endTs)) ? Number(config.endTs) : null,
    actualStartTs,
    actualEndTs,
    actualCloseTs: actualEndTs != null ? actualEndTs + 60_000 : null,
    coverageEndTs: actualEndTs,
    bars: total,
    maxBars: FACTOR_LONG_MAX_BARS,
    truncated: false,
    fingerprint: fingerprintColumns(columns, total),
    profileSignature: profileSignature(profile),
    profileFirst: Number.isFinite(Number(profile?.first)) ? Number(profile.first) : null,
    profileLast: Number.isFinite(Number(profile?.last)) ? Number(profile.last) : null,
    longRange: true,
    ms: Number.isFinite(Number(fetched?.ms)) ? Number(fetched.ms) : null,
  };
}

/** 长区间详情只回传小体积摘要：指标、曲线、最近成交、最近信号预览与分段时间。 */
export function compactAnalysisPayload(analysis, bars, values = null, { tradeLimit = 200 } = {}) {
  if (!analysis?.ok) return analysis;
  const access = createBarAccess(bars);
  const tsAt = index => {
    if (index < 0 || index >= access.length) return null;
    const ts = access.timestamp(index);
    return Number.isFinite(ts) ? ts : null;
  };
  const endIndex = Number.isFinite(Number(analysis.metrics?.endIndex))
    ? Number(analysis.metrics.endIndex)
    : access.length - 1;
  const preview = [];
  if (analysis.signals && (values || analysis.values)) {
    const sourceValues = values || analysis.values;
    const start = Math.max(0, endIndex - 19);
    for (let i = start; i <= endIndex; i++) {
      preview.push({
        time: tsAt(i),
        value: Number(sourceValues?.[i]) || 0,
        signal: analysis.signals?.[i] || 0,
        pos: analysis.positions?.[i] || 0,
      });
    }
  }
  const split = analysis.metrics?.split || null;
  const splitTimes = split ? {
    trainStartTs: tsAt(split.trainStart),
    trainEndTs: tsAt(split.trainEnd),
    validStartTs: tsAt(split.validStart),
    validEndTs: tsAt(split.validEnd),
    testStartTs: tsAt(split.testStart),
    testEndTs: tsAt(split.testEnd),
  } : null;
  return {
    ok: true,
    metrics: analysis.metrics,
    curve: analysis.curve || [],
    trades: (analysis.trades || []).slice(-tradeLimit),
    openPosition: analysis.openPosition || null,
    preview,
    splitTimes,
    visibleEndIndex: analysis.visibleEndIndex ?? endIndex,
    score: analysis.score ?? 0,
    passed: analysis.passed !== false,
    reasons: analysis.reasons || [],
    validation: analysis.validation || null,
  };
}
