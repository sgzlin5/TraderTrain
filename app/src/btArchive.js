import { kvGet, kvTransaction } from './db.js';
import { t as tr } from './i18n.js';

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
  const invalid = () => new Error(tr('bt.archive.err.invalidField', { label }));
  if (!isObject(value)) throw invalid();
  for (const [key, item] of Object.entries(value)) {
    if (key.length > 128) throw invalid();
    if (item == null || typeof item === 'string' || typeof item === 'boolean') {
      if (typeof item === 'string' && item.length > 4096) throw invalid();
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw invalid();
    } else {
      throw invalid();
    }
  }
  return value;
}

export function validateExecutionRange(value) {
  if (value == null) return null;
  if (!isObject(value)) throw new Error(tr('bt.archive.err.executionFormat'));
  if (!Number.isFinite(value.from) || !Number.isFinite(value.to) || value.from > value.to ||
      !Number.isSafeInteger(value.bars) || value.bars < 0) throw new Error(tr('bt.archive.err.executionRange'));
  if (value.endedAt != null && !Number.isFinite(value.endedAt)) throw new Error(tr('bt.archive.err.executionEndedAt'));
  if (value.finalPrice != null && (!Number.isFinite(value.finalPrice) || value.finalPrice <= 0)) throw new Error(tr('bt.archive.err.finalPrice'));
  if (value.endReason != null && (typeof value.endReason !== 'string' || value.endReason.length > 64))
    throw new Error(tr('bt.archive.err.endReason'));
  return value;
}

export function validateMarketDataDescriptor(value) {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id || value.id.length > 128 ||
      typeof value.symbol !== 'string' || !value.symbol || value.symbol.length > 64 ||
      !Array.isArray(value.chunks)) throw new Error(tr('bt.archive.err.marketSnapshotDesc'));
  if ((value.first != null && !Number.isFinite(value.first)) || (value.last != null && !Number.isFinite(value.last)))
    throw new Error(tr('bt.archive.err.marketTimeRange'));
  if (value.priceScale != null && (!Number.isSafeInteger(value.priceScale) || value.priceScale <= 0))
    throw new Error(tr('bt.archive.err.marketPriceScale'));
  if (value.zeroVolume != null && typeof value.zeroVolume !== 'boolean') throw new Error(tr('bt.archive.err.marketZeroVolume'));
  if (value.live != null && !isObject(value.live)) throw new Error(tr('bt.archive.err.marketLive'));
  for (const chunk of value.chunks) {
    if (!isObject(chunk) || (chunk.key != null && (typeof chunk.key !== 'string' || !chunk.key || chunk.key.length > 256)))
      throw new Error(tr('bt.archive.err.chunkDesc'));
    if (chunk.year != null && !isNonNegativeSafeInteger(chunk.year) &&
        !(typeof chunk.year === 'string' && /^(?:0|[1-9]\d*)$/.test(chunk.year) && Number.isSafeInteger(Number(chunk.year))))
      throw new Error(tr('bt.archive.err.chunkYear'));
    if (chunk.bars != null && !isNonNegativeSafeInteger(chunk.bars)) throw new Error(tr('bt.archive.err.chunkBars'));
    if (chunk.bytes != null && !isNonNegativeSafeInteger(chunk.bytes)) throw new Error(tr('bt.archive.err.chunkBytes'));
    if ((chunk.first != null && !Number.isFinite(chunk.first)) || (chunk.last != null && !Number.isFinite(chunk.last)))
      throw new Error(tr('bt.archive.err.chunkTimeRange'));
  }
  return value;
}

export function validateTickDataDescriptor(value) {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id || value.id.length > 128 ||
      !isOptionalText(value.name) || !Array.isArray(value.pages) ||
      !Number.isFinite(value.first) || !Number.isFinite(value.last) || value.first > value.last ||
      !Number.isSafeInteger(value.count) || value.count < 0) throw new Error(tr('bt.archive.err.tickSnapshotDesc'));
  for (const page of value.pages) {
    if (!isObject(page) || typeof page.key !== 'string' || !page.key || page.key.length > 256 ||
        !Number.isFinite(page.first) || !Number.isFinite(page.last) || page.first > page.last ||
        !Number.isSafeInteger(page.count) || page.count < 0) throw new Error(tr('bt.archive.err.tickPageDesc'));
  }
  return value;
}

export function marketDataSnapshot(profile) {
  if (!isObject(profile)) throw new Error(tr('bt.archive.err.marketSnapshotDesc'));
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
  if (!Array.isArray(archives)) throw new Error(tr('bt.archive.err.tickSnapshotList'));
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
  if (!isObject(metrics)) throw new Error(tr('bt.archive.err.metrics'));
  for (const key of ['trades', 'bars', 'periodMin']) {
    if (metrics[key] != null && !isNonNegativeSafeInteger(metrics[key])) throw new Error(tr('bt.archive.err.metrics'));
  }
  for (const key of ['net', 'winRate', 'pf', 'maxDDpct', 'sharpe', 'buyHold', 'fees', 'expectancy', 'computeMs']) {
    if (!isOptionalNumber(metrics[key])) throw new Error(tr('bt.archive.err.metrics'));
  }
  return metrics;
}

function validateCurve(curve) {
  if (!Array.isArray(curve) || curve.some(value => !isFiniteNumber(value))) throw new Error(tr('bt.archive.err.curve'));
  return curve;
}

function validateTradeRow(row, { open = false } = {}) {
  if (!isObject(row)) throw new Error(tr('bt.archive.err.tradeRecord'));
  if (!isNonNegativeSafeInteger(row.i) && !(open && row.i == null)) throw new Error(tr('bt.archive.err.tradeIndex'));
  if (row.side !== '多' && row.side !== '空') throw new Error(tr('bt.archive.err.tradeSide'));
  if (open) {
    if (!isFiniteNumber(row.entryTime) || !isFiniteNumber(row.entryPrice)) throw new Error(tr('bt.archive.err.openFields'));
    if (!isOptionalNumber(row.pnl)) throw new Error(tr('bt.archive.err.openPnl'));
    return row;
  }
  if (!isFiniteNumber(row.qty) || row.qty < 0 || !isFiniteNumber(row.entryTime) || !isFiniteNumber(row.exitTime) ||
      !isFiniteNumber(row.entryPrice) || !isFiniteNumber(row.exitPrice) || !isFiniteNumber(row.pnl))
    throw new Error(tr('bt.archive.err.tradeFields'));
  if (!isOptionalNumber(row.commission) || (row.commission != null && row.commission < 0)) throw new Error(tr('bt.archive.err.commission'));
  if (!isOptionalNumber(row.entryCommission) || (row.entryCommission != null && row.entryCommission < 0))
    throw new Error(tr('bt.archive.err.entryCommission'));
  if (row.bars != null && !isNonNegativeSafeInteger(row.bars)) throw new Error(tr('bt.archive.err.tradeBars'));
  if (!isOptionalText(row.id) || !isOptionalText(row.exitId)) throw new Error(tr('bt.archive.err.orderId'));
  return row;
}

function validateSummary(summary) {
  if (!isObject(summary)) throw new Error(tr('bt.archive.err.detail'));
  if (summary.rows != null) {
    if (!Array.isArray(summary.rows)) throw new Error(tr('bt.archive.err.summaryRows'));
    for (const row of summary.rows) validateTradeRow(row);
  }
  if (summary.monthly != null) {
    if (!Array.isArray(summary.monthly)) throw new Error(tr('bt.archive.err.summaryMonthly'));
    for (const item of summary.monthly) {
      if (!isObject(item) || !isText(item.ym, 32) || !isFiniteNumber(item.pnl)) throw new Error(tr('bt.archive.err.summaryMonthly'));
    }
  }
  if (summary.curve != null) validateCurve(summary.curve);
  for (const key of ['trades', 'openTrades', 'winStreak', 'lossStreak']) {
    if (!isOptionalNumber(summary[key])) throw new Error(tr('bt.archive.err.summaryResult'));
  }
  for (const key of ['net', 'grossWin', 'grossLoss', 'pf', 'winRate', 'expectancy', 'avgWin', 'avgLoss',
    'maxDD', 'maxDDPct', 'equity', 'initialCapital', 'cagr', 'sharpe', 'buyHold', 'exposure', 'fees', 'bars', 'spanMs', 'spanDays']) {
    if (!isOptionalNumber(summary[key])) throw new Error(tr('bt.archive.err.summaryResult'));
  }
  return summary;
}

function validateRequest(request) {
  if (!isObject(request)) throw new Error(tr('bt.archive.err.request'));
  if (!isOptionalText(request.profileId, 128)) throw new Error(tr('bt.archive.err.request'));
  for (const key of ['micro', 'pf', 'magnifier', 'tick']) {
    if (request[key] != null && typeof request[key] !== 'boolean') throw new Error(tr('bt.archive.err.request'));
  }
  for (const key of ['startTs', 'endTs']) {
    if (request[key] != null && !isFiniteNumber(request[key])) throw new Error(tr('bt.archive.err.request'));
  }
  if (request.periodMin != null && (!Number.isSafeInteger(request.periodMin) || request.periodMin <= 0))
    throw new Error(tr('bt.archive.err.request'));
  return request;
}

function validateRange(range) {
  if (!isObject(range)) throw new Error(tr('bt.archive.err.range'));
  if ((range.from != null && !isFiniteNumber(range.from)) || (range.to != null && !isFiniteNumber(range.to)))
    throw new Error(tr('bt.archive.err.range'));
  if (range.bars != null && !isNonNegativeSafeInteger(range.bars)) throw new Error(tr('bt.archive.err.range'));
  if (range.spanMs != null && (!isFiniteNumber(range.spanMs) || range.spanMs <= 0)) throw new Error(tr('bt.archive.err.range'));
  if (range.periodMin != null && (!Number.isSafeInteger(range.periodMin) || range.periodMin <= 0))
    throw new Error(tr('bt.archive.err.range'));
  for (const key of ['truncated', 'longRange']) {
    if (range[key] != null && typeof range[key] !== 'boolean') throw new Error(tr('bt.archive.err.range'));
  }
  for (const key of ['fetchMs', 'computeMs', 'totalMs']) {
    if (!isOptionalNumber(range[key])) throw new Error(tr('bt.archive.err.range'));
  }
  return range;
}

export function validateArchiveRecord(record) {
  if (!isObject(record) || typeof record.id !== 'string' || !record.id || record.id.length > 200)
    throw new Error(tr('bt.archive.err.indexRecord'));
  if (record.schemaVersion != null && ![1, BT_ARCHIVE_SCHEMA_VERSION].includes(record.schemaVersion))
    throw new Error(tr('bt.archive.err.indexVersion'));
  if (!isOptionalText(record.name) || !isOptionalText(record.symbol, 64) || !isOptionalText(record.contractSymbol, 64))
    throw new Error(tr('bt.archive.err.indexFields'));
  if ((record.from != null && !Number.isFinite(record.from)) || (record.to != null && !Number.isFinite(record.to)))
    throw new Error(tr('bt.archive.err.indexTimeRange'));
  if (record.bars != null && (!Number.isSafeInteger(record.bars) || record.bars < 0)) throw new Error(tr('bt.archive.err.indexBars'));
  if (record.hasDetail != null && typeof record.hasDetail !== 'boolean') throw new Error(tr('bt.archive.err.indexDetailFlag'));
  if (record.periodMin != null && (!Number.isSafeInteger(record.periodMin) || record.periodMin <= 0))
    throw new Error(tr('bt.archive.err.indexPeriod'));
  if (record.at != null && !isFiniteNumber(record.at)) throw new Error(tr('bt.archive.err.indexAt'));
  if (record.initialCapital != null && !isFiniteNumber(record.initialCapital)) throw new Error(tr('bt.archive.err.indexCapital'));
  for (const key of ['truncated', 'repaint']) {
    if (record[key] != null && typeof record[key] !== 'boolean') throw new Error(tr('bt.archive.err.indexFlags'));
  }
  if (record.params != null) validatePrimitiveMap(record.params, tr('bt.archive.field.params'));
  if (record.inputs != null) validatePrimitiveMap(record.inputs, tr('bt.archive.field.inputs'));
  if (record.parity != null && !isObject(record.parity)) throw new Error(tr('bt.archive.err.indexParity'));
  if (record.exam != null && !isObject(record.exam)) throw new Error(tr('bt.archive.err.indexPf'));
  if (record.journal != null && !isObject(record.journal)) throw new Error(tr('bt.archive.err.indexJournal'));
  if (record.metrics != null) validateMetrics(record.metrics);
  if (record.curve != null) validateCurve(record.curve);
  validateExecutionRange(record.executionRange);
  return record;
}

export function validateArchiveIndex(value) {
  if (!Array.isArray(value)) throw new Error(tr('bt.archive.err.indexCorrupt'));
  const seen = new Set();
  for (const record of value) {
    validateArchiveRecord(record);
    if (seen.has(record.id)) throw new Error(tr('bt.archive.err.indexDuplicateId'));
    seen.add(record.id);
  }
  return value;
}

export function validateArchiveDetail(detail) {
  if (!isObject(detail) || typeof detail.src !== 'string' || detail.src.length > MAX_SCRIPT ||
      !isObject(detail.summary)) throw new Error(tr('bt.archive.err.detail'));
  validateSummary(detail.summary);
  if (detail.schemaVersion != null && ![1, BT_ARCHIVE_SCHEMA_VERSION].includes(detail.schemaVersion))
    throw new Error(tr('bt.archive.err.detailVersion'));
  if (!isOptionalText(detail.engineRevision, 128)) throw new Error(tr('bt.archive.err.versionInfo'));
  if (detail.pineVersion != null && !(typeof detail.pineVersion === 'string' && detail.pineVersion.length <= 64) &&
      !isFiniteNumber(detail.pineVersion)) throw new Error(tr('bt.archive.err.versionInfo'));
  validateExecutionRange(detail.executionRange);
  if (detail.request != null) validateRequest(detail.request);
  if (detail.range != null) validateRange(detail.range);
  if (detail.openRows != null) {
    if (!Array.isArray(detail.openRows)) throw new Error(tr('bt.archive.err.openRows'));
    for (const row of detail.openRows) validateTradeRow(row, { open: true });
  }
  if (detail.marketData != null) {
    if (!Array.isArray(detail.marketData)) throw new Error(tr('bt.archive.err.marketSnapshotList'));
    for (const item of detail.marketData) validateMarketDataDescriptor(item);
  }
  if (detail.tickData != null) {
    if (!Array.isArray(detail.tickData)) throw new Error(tr('bt.archive.err.tickSnapshotList'));
    for (const item of detail.tickData) validateTickDataDescriptor(item);
  }
  if (detail.strategy != null && !isObject(detail.strategy)) throw new Error(tr('bt.archive.err.strategyResult'));
  return detail;
}

export function archiveExecutionRange(record, detail = null) {
  return detail?.executionRange ?? record?.executionRange ?? null;
}

function list(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(tr('bt.archive.err.indexCorrupt'));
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
  if (record.hasDetail === false) throw new Error(tr('bt.archive.err.indexDetailMismatch'));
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
      if (record.hasDetail === false) throw new Error(tr('bt.archive.err.indexDetailMismatch'));
    }
    return { record, detail };
  });
}

export async function renameBtArchive(id, name, transact = kvTransaction) {
  if (!isText(name) || !name.trim()) throw new Error(tr('bt.archive.err.name'));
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
