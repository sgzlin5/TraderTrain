import { kvGet, kvTransaction } from './db.js';

export const BT_KV = 'bt:runs';
export const BT_DETAIL_PREFIX = 'bt:detail:';
export const BT_ARCHIVE_SCHEMA_VERSION = 2;
const DETAIL_PREFIX = BT_DETAIL_PREFIX;
const detailKey = id => DETAIL_PREFIX + id;
const MAX_RUNS = 30;
const MAX_TEXT = 512;
const MAX_SCRIPT = 2 * 1024 * 1024;

const isObject = value => value != null && typeof value === 'object' && !Array.isArray(value);
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const isText = (value, max = MAX_TEXT) => typeof value === 'string' && value.length <= max;
const isOptionalText = (value, max = MAX_TEXT) => value == null || isText(value, max);
const isNonNegativeSafeInteger = value => Number.isSafeInteger(value) && value >= 0;
const isOptionalNumber = value => value == null || isFiniteNumber(value);

function validatePrimitiveMap(value, label) {
  if (!isObject(value)) throw new Error(`${label}无效`);
  for (const [key, item] of Object.entries(value)) {
    if (key.length > 128) throw new Error(`${label}无效`);
    if (item == null || typeof item === 'string' || typeof item === 'boolean') {
      if (typeof item === 'string' && item.length > 4096) throw new Error(`${label}无效`);
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new Error(`${label}无效`);
    } else {
      throw new Error(`${label}无效`);
    }
  }
  return value;
}

export function validateExecutionRange(value) {
  if (value == null) return null;
  if (!isObject(value)) throw new Error('回测实际执行区间格式无效');
  if (!Number.isFinite(value.from) || !Number.isFinite(value.to) || value.from > value.to ||
      !Number.isSafeInteger(value.bars) || value.bars < 0) throw new Error('回测实际执行区间范围无效');
  if (value.endedAt != null && !Number.isFinite(value.endedAt)) throw new Error('回测实际结束时间无效');
  if (value.finalPrice != null && (!Number.isFinite(value.finalPrice) || value.finalPrice <= 0)) throw new Error('回测最终价格无效');
  if (value.endReason != null && (typeof value.endReason !== 'string' || value.endReason.length > 64))
    throw new Error('回测结束原因无效');
  return value;
}

export function validateMarketDataDescriptor(value) {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id || value.id.length > 128 ||
      typeof value.symbol !== 'string' || !value.symbol || value.symbol.length > 64 ||
      !Array.isArray(value.chunks)) throw new Error('回测行情快照描述无效');
  if ((value.first != null && !Number.isFinite(value.first)) || (value.last != null && !Number.isFinite(value.last)))
    throw new Error('回测行情快照时间范围无效');
  if (value.priceScale != null && (!Number.isSafeInteger(value.priceScale) || value.priceScale <= 0))
    throw new Error('回测行情快照价格精度无效');
  if (value.zeroVolume != null && typeof value.zeroVolume !== 'boolean') throw new Error('回测行情快照成交量标记无效');
  if (value.live != null && !isObject(value.live)) throw new Error('回测行情实时段描述无效');
  for (const chunk of value.chunks) {
    if (!isObject(chunk) || (chunk.key != null && (typeof chunk.key !== 'string' || !chunk.key || chunk.key.length > 256)))
      throw new Error('回测行情分片描述无效');
    if (chunk.year != null && !isNonNegativeSafeInteger(chunk.year) &&
        !(typeof chunk.year === 'string' && /^(?:0|[1-9]\d*)$/.test(chunk.year) && Number.isSafeInteger(Number(chunk.year))))
      throw new Error('回测行情分片年份无效');
    if (chunk.bars != null && !isNonNegativeSafeInteger(chunk.bars)) throw new Error('回测行情分片根数无效');
    if (chunk.bytes != null && !isNonNegativeSafeInteger(chunk.bytes)) throw new Error('回测行情分片字节数无效');
    if ((chunk.first != null && !Number.isFinite(chunk.first)) || (chunk.last != null && !Number.isFinite(chunk.last)))
      throw new Error('回测行情分片时间范围无效');
  }
  return value;
}

export function validateTickDataDescriptor(value) {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id || value.id.length > 128 ||
      !isOptionalText(value.name) || !Array.isArray(value.pages) ||
      !Number.isFinite(value.first) || !Number.isFinite(value.last) || value.first > value.last ||
      !Number.isSafeInteger(value.count) || value.count < 0) throw new Error('回测 Tick 快照描述无效');
  for (const page of value.pages) {
    if (!isObject(page) || typeof page.key !== 'string' || !page.key || page.key.length > 256 ||
        !Number.isFinite(page.first) || !Number.isFinite(page.last) || page.first > page.last ||
        !Number.isSafeInteger(page.count) || page.count < 0) throw new Error('回测 Tick 分页描述无效');
  }
  return value;
}

export function marketDataSnapshot(profile) {
  if (!isObject(profile)) throw new Error('回测行情快照描述无效');
  const snapshot = {
    id: profile.id,
    symbol: profile.symbol,
    first: profile.first ?? null,
    last: profile.last ?? null,
    priceScale: profile.priceScale ?? null,
    zeroVolume: profile.zeroVolume ?? null,
    chunks: (profile.chunks || []).map(chunk => {
      const item = {};
      if (chunk.year != null) {
        const year = Number(chunk.year);
        item.year = Number.isSafeInteger(year) && year >= 0 ? year : chunk.year;
      }
      if (chunk.key != null) item.key = chunk.key;
      for (const key of ['bars', 'bytes', 'first', 'last']) {
        if (chunk[key] != null) item[key] = chunk[key];
      }
      return item;
    }),
    live: profile.live ? JSON.parse(JSON.stringify(profile.live)) : null
  };
  return validateMarketDataDescriptor(snapshot);
}

export function tickDataSnapshot(archives) {
  if (!Array.isArray(archives)) throw new Error('回测 Tick 快照列表无效');
  const snapshot = archives.map(record => ({
    id: record?.id, name: record?.name ?? '', first: record?.first, last: record?.last, count: record?.count,
    pages: Array.isArray(record?.pages) ? record.pages.map(page => ({
      key: page?.key, first: page?.first, last: page?.last, count: page?.count
    })) : []
  }));
  for (const item of snapshot) validateTickDataDescriptor(item);
  return snapshot;
}

function validateMetrics(metrics) {
  if (!isObject(metrics)) throw new Error('回测存档统计指标无效');
  for (const key of ['trades', 'bars', 'periodMin']) {
    if (metrics[key] != null && !isNonNegativeSafeInteger(metrics[key])) throw new Error('回测存档统计指标无效');
  }
  for (const key of ['net', 'winRate', 'pf', 'maxDDpct', 'sharpe', 'buyHold', 'fees', 'expectancy', 'computeMs']) {
    if (!isOptionalNumber(metrics[key])) throw new Error('回测存档统计指标无效');
  }
  return metrics;
}

function validateCurve(curve) {
  if (!Array.isArray(curve) || curve.some(value => !isFiniteNumber(value))) throw new Error('回测存档权益曲线无效');
  return curve;
}

function validateTradeRow(row, { open = false } = {}) {
  if (!isObject(row)) throw new Error('回测成交明细记录无效');
  if (!isNonNegativeSafeInteger(row.i) && !(open && row.i == null)) throw new Error('回测成交明细序号无效');
  if (row.side !== '多' && row.side !== '空') throw new Error('回测成交明细方向无效');
  if (open) {
    if (!isFiniteNumber(row.entryTime) || !isFiniteNumber(row.entryPrice)) throw new Error('回测持仓明细字段无效');
    if (!isOptionalNumber(row.pnl)) throw new Error('回测持仓明细盈亏无效');
    return row;
  }
  if (!isFiniteNumber(row.qty) || row.qty < 0 || !isFiniteNumber(row.entryTime) || !isFiniteNumber(row.exitTime) ||
      !isFiniteNumber(row.entryPrice) || !isFiniteNumber(row.exitPrice) || !isFiniteNumber(row.pnl))
    throw new Error('回测成交明细字段无效');
  if (!isOptionalNumber(row.commission) || (row.commission != null && row.commission < 0)) throw new Error('回测成交明细手续费无效');
  if (!isOptionalNumber(row.entryCommission) || (row.entryCommission != null && row.entryCommission < 0))
    throw new Error('回测成交明细开仓手续费无效');
  if (row.bars != null && !isNonNegativeSafeInteger(row.bars)) throw new Error('回测成交明细持仓根数无效');
  if (!isOptionalText(row.id) || !isOptionalText(row.exitId)) throw new Error('回测成交明细订单 ID 无效');
  return row;
}

function validateSummary(summary) {
  if (!isObject(summary)) throw new Error('回测存档明细无效');
  if (summary.rows != null) {
    if (!Array.isArray(summary.rows)) throw new Error('回测存档成交明细无效');
    for (const row of summary.rows) validateTradeRow(row);
  }
  if (summary.monthly != null) {
    if (!Array.isArray(summary.monthly)) throw new Error('回测存档月度统计无效');
    for (const item of summary.monthly) {
      if (!isObject(item) || !isText(item.ym, 32) || !isFiniteNumber(item.pnl)) throw new Error('回测存档月度统计无效');
    }
  }
  if (summary.curve != null) validateCurve(summary.curve);
  for (const key of ['trades', 'openTrades', 'winStreak', 'lossStreak']) {
    if (!isOptionalNumber(summary[key])) throw new Error('回测存档统计结果无效');
  }
  for (const key of ['net', 'grossWin', 'grossLoss', 'pf', 'winRate', 'expectancy', 'avgWin', 'avgLoss',
    'maxDD', 'maxDDPct', 'equity', 'initialCapital', 'cagr', 'sharpe', 'buyHold', 'exposure', 'fees', 'bars', 'spanMs', 'spanDays']) {
    if (!isOptionalNumber(summary[key])) throw new Error('回测存档统计结果无效');
  }
  return summary;
}

function validateRequest(request) {
  if (!isObject(request)) throw new Error('回测存档请求配置无效');
  if (!isOptionalText(request.profileId, 128)) throw new Error('回测存档请求配置无效');
  for (const key of ['micro', 'pf', 'magnifier', 'tick']) {
    if (request[key] != null && typeof request[key] !== 'boolean') throw new Error('回测存档请求配置无效');
  }
  for (const key of ['startTs', 'endTs']) {
    if (request[key] != null && !isFiniteNumber(request[key])) throw new Error('回测存档请求配置无效');
  }
  if (request.periodMin != null && (!Number.isSafeInteger(request.periodMin) || request.periodMin <= 0))
    throw new Error('回测存档请求配置无效');
  return request;
}

function validateRange(range) {
  if (!isObject(range)) throw new Error('回测存档区间信息无效');
  if ((range.from != null && !isFiniteNumber(range.from)) || (range.to != null && !isFiniteNumber(range.to)))
    throw new Error('回测存档区间信息无效');
  if (range.bars != null && !isNonNegativeSafeInteger(range.bars)) throw new Error('回测存档区间信息无效');
  if (range.spanMs != null && (!isFiniteNumber(range.spanMs) || range.spanMs <= 0)) throw new Error('回测存档区间信息无效');
  if (range.periodMin != null && (!Number.isSafeInteger(range.periodMin) || range.periodMin <= 0))
    throw new Error('回测存档区间信息无效');
  for (const key of ['truncated', 'longRange']) {
    if (range[key] != null && typeof range[key] !== 'boolean') throw new Error('回测存档区间信息无效');
  }
  for (const key of ['fetchMs', 'computeMs', 'totalMs']) {
    if (!isOptionalNumber(range[key])) throw new Error('回测存档区间信息无效');
  }
  return range;
}

export function validateArchiveRecord(record) {
  if (!isObject(record) || typeof record.id !== 'string' || !record.id || record.id.length > 200)
    throw new Error('回测存档索引记录无效');
  if (record.schemaVersion != null && ![1, BT_ARCHIVE_SCHEMA_VERSION].includes(record.schemaVersion))
    throw new Error('回测存档索引版本无效');
  if (!isOptionalText(record.name) || !isOptionalText(record.symbol, 64) || !isOptionalText(record.contractSymbol, 64))
    throw new Error('回测存档索引字段无效');
  if ((record.from != null && !Number.isFinite(record.from)) || (record.to != null && !Number.isFinite(record.to)))
    throw new Error('回测存档时间范围无效');
  if (record.bars != null && (!Number.isSafeInteger(record.bars) || record.bars < 0)) throw new Error('回测存档根数无效');
  if (record.hasDetail != null && typeof record.hasDetail !== 'boolean') throw new Error('回测存档明细标记无效');
  if (record.periodMin != null && (!Number.isSafeInteger(record.periodMin) || record.periodMin <= 0))
    throw new Error('回测存档周期无效');
  if (record.at != null && !isFiniteNumber(record.at)) throw new Error('回测存档时间无效');
  if (record.initialCapital != null && !isFiniteNumber(record.initialCapital)) throw new Error('回测存档本金无效');
  for (const key of ['truncated', 'repaint']) {
    if (record[key] != null && typeof record[key] !== 'boolean') throw new Error('回测存档标记无效');
  }
  if (record.params != null) validatePrimitiveMap(record.params, '回测存档参数');
  if (record.inputs != null) validatePrimitiveMap(record.inputs, '回测存档输入参数');
  if (record.parity != null && !isObject(record.parity)) throw new Error('回测存档口径无效');
  if (record.exam != null && !isObject(record.exam)) throw new Error('回测存档 PF 结果无效');
  if (record.journal != null && !isObject(record.journal)) throw new Error('回测存档对账结果无效');
  if (record.metrics != null) validateMetrics(record.metrics);
  if (record.curve != null) validateCurve(record.curve);
  validateExecutionRange(record.executionRange);
  return record;
}

export function validateArchiveIndex(value) {
  if (!Array.isArray(value)) throw new Error('回测存档索引损坏');
  const seen = new Set();
  for (const record of value) {
    validateArchiveRecord(record);
    if (seen.has(record.id)) throw new Error('回测存档索引包含重复 ID');
    seen.add(record.id);
  }
  return value;
}

export function validateArchiveDetail(detail) {
  if (!isObject(detail) || typeof detail.src !== 'string' || detail.src.length > MAX_SCRIPT ||
      !isObject(detail.summary)) throw new Error('回测存档明细无效');
  validateSummary(detail.summary);
  if (detail.schemaVersion != null && ![1, BT_ARCHIVE_SCHEMA_VERSION].includes(detail.schemaVersion))
    throw new Error('回测存档明细版本无效');
  if (!isOptionalText(detail.engineRevision, 128)) throw new Error('回测存档版本信息无效');
  if (detail.pineVersion != null && !(typeof detail.pineVersion === 'string' && detail.pineVersion.length <= 64) &&
      !isFiniteNumber(detail.pineVersion)) throw new Error('回测存档版本信息无效');
  validateExecutionRange(detail.executionRange);
  if (detail.request != null) validateRequest(detail.request);
  if (detail.range != null) validateRange(detail.range);
  if (detail.openRows != null) {
    if (!Array.isArray(detail.openRows)) throw new Error('回测存档持仓明细无效');
    for (const row of detail.openRows) validateTradeRow(row, { open: true });
  }
  if (detail.marketData != null) {
    if (!Array.isArray(detail.marketData)) throw new Error('回测行情快照列表无效');
    for (const item of detail.marketData) validateMarketDataDescriptor(item);
  }
  if (detail.tickData != null) {
    if (!Array.isArray(detail.tickData)) throw new Error('回测 Tick 快照列表无效');
    for (const item of detail.tickData) validateTickDataDescriptor(item);
  }
  if (detail.strategy != null && !isObject(detail.strategy)) throw new Error('回测存档策略结果无效');
  return detail;
}

export function archiveExecutionRange(record, detail = null) {
  return detail?.executionRange ?? record?.executionRange ?? null;
}

function list(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('回测存档索引损坏');
  return value;
}

export async function readBtArchives() {
  return validateArchiveIndex(list(await kvGet(BT_KV)));
}

// Keep the small list separate from the potentially very large trade lists.
// Index updates and their detail records share a transaction across tabs.
export async function saveBtArchive(record, detail, transact = kvTransaction) {
  validateArchiveRecord(record);
  validateArchiveDetail(detail);
  if (record.hasDetail === false) throw new Error('回测存档索引与明细不一致');
  const entry = record.hasDetail === true ? record : { ...record, hasDetail: true };
  return transact(async db => {
    const current = validateArchiveIndex(list(await db.get(BT_KV)));
    const runs = [entry, ...current.filter(r => r.id !== entry.id)];
    const keep = runs.slice(0, MAX_RUNS);
    await db.set(detailKey(entry.id), detail);
    for (const removed of runs.slice(MAX_RUNS)) await db.remove(detailKey(removed.id));
    await db.set(BT_KV, keep);
    return keep.length;
  });
}

export async function readBtArchive(id, transact = kvTransaction) {
  return transact(async db => {
    const runs = validateArchiveIndex(list(await db.get(BT_KV)));
    const record = runs.find(r => r.id === id);
    if (!record) return null;
    const detail = await db.get(detailKey(id)) || null;
    if (detail != null) {
      validateArchiveDetail(detail);
      if (record.hasDetail === false) throw new Error('回测存档索引与明细不一致');
    }
    return { record, detail };
  });
}

export async function renameBtArchive(id, name, transact = kvTransaction) {
  if (!isText(name) || !name.trim()) throw new Error('回测存档名称无效');
  return transact(async db => {
    const runs = validateArchiveIndex(list(await db.get(BT_KV)));
    const record = runs.find(r => r.id === id);
    if (!record) return false;
    await db.set(BT_KV, runs.map(r => r.id === id ? { ...r, name } : r));
    return true;
  });
}

export async function deleteBtArchive(id, transact = kvTransaction) {
  return transact(async db => {
    const runs = validateArchiveIndex(list(await db.get(BT_KV)));
    if (!runs.some(r => r.id === id)) return null;
    const next = runs.filter(r => r.id !== id);
    await db.remove(detailKey(id));
    await db.set(BT_KV, next);
    return next.length;
  });
}

export async function clearBtArchives(transact = kvTransaction) {
  return transact(async db => {
    for (const key of await db.keys()) {
      if (typeof key === 'string' && key.startsWith(DETAIL_PREFIX)) await db.remove(key);
    }
    await db.set(BT_KV, []);
  });
}
