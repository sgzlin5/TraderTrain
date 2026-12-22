import { kvGet, kvTransaction } from './db.js';

export const BT_KV = 'bt:runs';
export const BT_ARCHIVE_SCHEMA_VERSION = 2;
const DETAIL_PREFIX = 'bt:detail:';
const detailKey = id => DETAIL_PREFIX + id;
const MAX_RUNS = 30;

const isObject = value => value != null && typeof value === 'object' && !Array.isArray(value);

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
  if (!isObject(value) || typeof value.id !== 'string' || !value.id || typeof value.symbol !== 'string' ||
      !Array.isArray(value.chunks)) throw new Error('回测行情快照描述无效');
  if ((value.first != null && !Number.isFinite(value.first)) || (value.last != null && !Number.isFinite(value.last)))
    throw new Error('回测行情快照时间范围无效');
  if (value.priceScale != null && (!Number.isSafeInteger(value.priceScale) || value.priceScale <= 0))
    throw new Error('回测行情快照价格精度无效');
  if (value.zeroVolume != null && typeof value.zeroVolume !== 'boolean') throw new Error('回测行情快照成交量标记无效');
  if (value.live != null && !isObject(value.live)) throw new Error('回测行情实时段描述无效');
  for (const chunk of value.chunks) {
    if (!isObject(chunk) || (chunk.key != null && typeof chunk.key !== 'string'))
      throw new Error('回测行情分片描述无效');
  }
  return value;
}

export function validateTickDataDescriptor(value) {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id || !Array.isArray(value.pages) ||
      !Number.isFinite(value.first) || !Number.isFinite(value.last) || value.first > value.last ||
      !Number.isSafeInteger(value.count) || value.count < 0) throw new Error('回测 Tick 快照描述无效');
  for (const page of value.pages) {
    if (!isObject(page) || typeof page.key !== 'string' || !page.key ||
        !Number.isFinite(page.first) || !Number.isFinite(page.last) ||
        !Number.isSafeInteger(page.count) || page.count < 0) throw new Error('回测 Tick 分页描述无效');
  }
  return value;
}

export function validateArchiveRecord(record) {
  if (!isObject(record) || typeof record.id !== 'string' || !record.id) throw new Error('回测存档索引记录无效');
  if (record.schemaVersion != null && ![1, BT_ARCHIVE_SCHEMA_VERSION].includes(record.schemaVersion))
    throw new Error('回测存档索引版本无效');
  if (record.name != null && typeof record.name !== 'string') throw new Error('回测存档名称无效');
  if (record.symbol != null && typeof record.symbol !== 'string') throw new Error('回测存档品种无效');
  if ((record.from != null && !Number.isFinite(record.from)) || (record.to != null && !Number.isFinite(record.to)))
    throw new Error('回测存档时间范围无效');
  if (record.bars != null && (!Number.isSafeInteger(record.bars) || record.bars < 0)) throw new Error('回测存档根数无效');
  if (record.hasDetail != null && typeof record.hasDetail !== 'boolean') throw new Error('回测存档明细标记无效');
  validateExecutionRange(record.executionRange);
  return record;
}

export function validateArchiveDetail(detail) {
  if (!isObject(detail) || typeof detail.src !== 'string' || !isObject(detail.summary) ||
      (detail.summary.rows != null && !Array.isArray(detail.summary.rows))) throw new Error('回测存档明细无效');
  if (detail.schemaVersion != null && ![1, BT_ARCHIVE_SCHEMA_VERSION].includes(detail.schemaVersion))
    throw new Error('回测存档明细版本无效');
  validateExecutionRange(detail.executionRange);
  if (detail.marketData != null) {
    if (!Array.isArray(detail.marketData)) throw new Error('回测行情快照列表无效');
    for (const item of detail.marketData) validateMarketDataDescriptor(item);
  }
  if (detail.tickData != null) {
    if (!Array.isArray(detail.tickData)) throw new Error('回测 Tick 快照列表无效');
    for (const item of detail.tickData) validateTickDataDescriptor(item);
  }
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
  return list(await kvGet(BT_KV));
}

// Keep the small list separate from the potentially very large trade lists.
// Index updates and their detail records share a transaction across tabs.
export async function saveBtArchive(record, detail, transact = kvTransaction) {
  return transact(async db => {
    const current = list(await db.get(BT_KV));
    const runs = [record, ...current.filter(r => r.id !== record.id)];
    const keep = runs.slice(0, MAX_RUNS);
    await db.set(detailKey(record.id), detail);
    for (const removed of runs.slice(MAX_RUNS)) await db.remove(detailKey(removed.id));
    await db.set(BT_KV, keep);
    return keep.length;
  });
}

export async function readBtArchive(id, transact = kvTransaction) {
  return transact(async db => {
    const record = list(await db.get(BT_KV)).find(r => r.id === id);
    if (!record) return null;
    return { record, detail: await db.get(detailKey(id)) || null };
  });
}

export async function renameBtArchive(id, name, transact = kvTransaction) {
  return transact(async db => {
    const runs = list(await db.get(BT_KV));
    const record = runs.find(r => r.id === id);
    if (!record) return false;
    await db.set(BT_KV, runs.map(r => r.id === id ? { ...r, name } : r));
    return true;
  });
}

export async function deleteBtArchive(id, transact = kvTransaction) {
  return transact(async db => {
    const runs = list(await db.get(BT_KV));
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
