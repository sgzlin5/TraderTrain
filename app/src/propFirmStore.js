import { t as tr } from './i18n.js';
// Each mutation updates the exam and active pointer in one IndexedDB
// transaction. Revisions reject writes from another tab with stale state.
import { openDB, kvGet, kvTransaction } from './db.js';
import { pfSymbolSupported } from './propFirm.js';
import { splitCheckpoint } from './propFirmCheckpoint.js';

const ACTIVE = 'pf:active';
const HISTORY = 'pf:history';
const keyFor = id => `pf:exam:${id}`;
const backupKeyFor = id => `pf:backup:${id}`;
const v2BackupKeyFor = id => `pf:backup-v2:${id}`;
const ledgerKeyFor = id => `pf:ledger:${id}`;
const deltaKeyFor = (id, index) => `pf:delta:${id}:${index}`;
const MAX_DELTAS = 128;
/** v3 stores the mutable exam checkpoint separately from completed history. */
export const EXAM_SCHEMA = 3;

export class ExamStoreError extends Error {
  constructor(code, message) { super(message); this.name = 'ExamStoreError'; this.code = code; }
}

function validateRecord(record) {
  const exam = record?.account?.exam;
  if (!record || typeof record.id !== 'string' || !record.id || !exam || exam.version !== 1 ||
      typeof exam.symbol !== 'string' || !exam.symbol ||
      !['active', 'passed', 'failed'].includes(exam.status) ||
      !Number.isFinite(exam.startTs) || !Number.isFinite(exam.cursor) || exam.cursor < exam.startTs ||
      !Array.isArray(record.account.trades) || !Array.isArray(record.account.orders)) {
    throw new ExamStoreError('INVALID', tr('examStore.err.invalid'));
  }
}

export function validateExamUpdate(previous, next, expectedRevision) {
  validateRecord(previous); validateRecord(next);
  if (previous.revision !== expectedRevision) throw new ExamStoreError('CONFLICT', tr('examStore.err.conflict'));
  const a = previous.account.exam, b = next.account.exam;
  if (next.id !== previous.id || a.startTs !== b.startTs || a.mode !== b.mode || a.endTs !== b.endTs || a.riskPolicy !== b.riskPolicy ||
      previous.account.micro !== next.account.micro || b.cursor < a.cursor || a.status !== 'active') {
    throw new ExamStoreError('INVALID_TRANSITION', tr('examStore.err.stateLocked'));
  }
  // 换考核品种是允许的，但必须留下切换记录：历史不可改写，且只能追加一条、
  // 从旧品种切到新品种。
  const before = Array.isArray(a.switches) ? a.switches : [];
  const after = Array.isArray(b.switches) ? b.switches : [];
  const same = after.length === before.length && before.every((x, i) =>
    after[i].ts === x.ts && after[i].from === x.from && after[i].to === x.to);
  if (b.symbol !== a.symbol) {
    const last = after[after.length - 1];
    const ok = after.length === before.length + 1 && before.every((x, i) =>
      after[i].ts === x.ts && after[i].from === x.from && after[i].to === x.to) &&
      last && last.from === a.symbol && last.to === b.symbol &&
      Number.isFinite(last.ts) && last.ts <= b.cursor;
    if (!ok) throw new ExamStoreError('INVALID_TRANSITION', tr('examStore.err.switchNeedsPoint'));
  } else if (!same) {
    throw new ExamStoreError('INVALID_TRANSITION', tr('examStore.err.switchImmutable'));
  }
}

function schemaVersion(record) {
  if (!record || typeof record !== 'object') throw new ExamStoreError('INVALID', tr('examStore.err.invalid'));
  const version = record.schema ?? 1;
  if (!Number.isInteger(version) || version < 1 || version > EXAM_SCHEMA) {
    throw new ExamStoreError('FUTURE_SCHEMA', tr('examStore.err.unknownSchema', { schema: record.schema }));
  }
  return version;
}

/** 纯函数：把旧记录升到当前 schema。不改入参；未知的未来版本直接拒绝。 */
export function migrateRecord(record) {
  const from = schemaVersion(record);
  const out = structuredClone(record);
  // v1 → v2：补齐归一字段，历史数据一律不改写内容
  if (from < 2) {
    const exam = out.account?.exam;
    if (!exam || typeof exam !== 'object') throw new ExamStoreError('INVALID', tr('examStore.err.missingExam'));
    exam.switches = Array.isArray(exam.switches) ? exam.switches : [];
    exam.riskPolicy = exam.riskPolicy || 'stop-first-v1';
    out.account.trades = Array.isArray(out.account.trades) ? out.account.trades : [];
    out.account.orders = Array.isArray(out.account.orders) ? out.account.orders : [];
  }
  out.schema = EXAM_SCHEMA;
  return out;
}

export const needsMigration = record => (record?.schema ?? 1) !== EXAM_SCHEMA;

function ledgerInfo(record) {
  const info = record?.ledger;
  if (!info || !Array.isArray(info.slots) || info.slots.length !== record.account?.orders.length ||
      !Number.isInteger(info.deltaCount) || info.deltaCount < 0 || info.deltaCount > MAX_DELTAS ||
      info.slots.some((slot, i) => !Number.isSafeInteger(slot) || slot < 0 || (i && slot <= info.slots[i - 1]))) {
    throw new ExamStoreError('INVALID', tr('examStore.err.badLedger'));
  }
  return info;
}

async function readLedger(kv, header) {
  const { deltaCount } = ledgerInfo(header);
  const entries = await Promise.all([kv.get(ledgerKeyFor(header.id)),
    ...Array.from({ length: deltaCount }, (_, i) => kv.get(deltaKeyFor(header.id, i)))]);
  const orders = [], trades = [];
  for (const entry of entries) {
    if (!Array.isArray(entry?.orders) || !Array.isArray(entry.trades)) throw new ExamStoreError('INVALID', tr('examStore.err.badLedgerHistory'));
    for (const order of entry.orders) orders.push(order);
    for (const trade of entry.trades) trades.push(trade);
  }
  return { orders, trades };
}

async function materialize(kv, header) {
  validateRecord(header);
  const { slots } = ledgerInfo(header);
  const history = await readLedger(kv, header);
  const orders = history.orders.concat(header.account.orders.map((order, i) => ({ slot: slots[i], order })));
  orders.sort((a, b) => a.slot - b.slot);
  if (orders.some((item, i) => !Number.isSafeInteger(item.slot) || item.slot < 0 || !item.order ||
      (i && item.slot === orders[i - 1].slot))) throw new ExamStoreError('INVALID', tr('examStore.err.badOrdersHistory'));
  const { ledger: _ledger, tradeCount: _tradeCount, ...record } = header;
  return { ...record, account: { ...header.account, trades: history.trades, orders: orders.map(item => item.order) } };
}

async function removeDeltas(kv, header) {
  if (!header?.ledger) return;
  const { deltaCount } = ledgerInfo(header);
  await Promise.all(Array.from({ length: deltaCount }, (_, i) => kv.remove(deltaKeyFor(header.id, i))));
}

// Full snapshots are used for creation, explicit account edits and migration.
// The immutable history is stored once here, then a replay minute only writes
// a compact header and any newly completed records.
async function writeFull(kv, record, previous = null) {
  const pending = [], slots = [], completed = [];
  record.account.orders.forEach((order, slot) => {
    if (order.done) completed.push({ slot, order });
    else { pending.push(order); slots.push(slot); }
  });
  const tradeCount = Array.isArray(record.account.trades) ? record.account.trades.length : 0;
  const header = { ...record, schema: EXAM_SCHEMA, tradeCount,
    account: { ...record.account, orders: pending, trades: [] },
    ledger: { slots, deltaCount: 0 } };
  await removeDeltas(kv, previous);
  await kv.set(ledgerKeyFor(record.id), { trades: record.account.trades, orders: completed });
  await kv.set(keyFor(record.id), header);
}

async function readOnly(work) {
  const db = await openDB();
  const store = db.transaction('kv', 'readonly').objectStore('kv');
  return work({ get: key => new Promise((resolve, reject) => {
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }) });
}

async function saveMigrationBackup(kv, raw) {
  const key = raw.schema === 2 ? v2BackupKeyFor(raw.id) : backupKeyFor(raw.id);
  if (!await kv.get(key)) await kv.set(key, raw);
}

/** 迁移和备份同一事务落盘；任何写入失败都保留原记录。 */
async function loadAndMigrate(id) {
  const loaded = await readOnly(async kv => {
    const raw = await kv.get(keyFor(id));
    if (!raw) return null;
    return needsMigration(raw) ? { raw } : { record: await materialize(kv, raw) };
  });
  if (!loaded || loaded.record) return loaded?.record ?? null;
  return kvTransaction(async kv => {
    const raw = await kv.get(keyFor(id));
    if (!raw) throw new ExamStoreError('NOT_FOUND', tr('examStore.err.notFound'));
    if (!needsMigration(raw)) return materialize(kv, raw);
    if ((raw.revision ?? 0) !== (loaded.raw.revision ?? 0)) throw new ExamStoreError('CONFLICT', tr('examStore.err.migrationConflict'));
    const next = migrateRecord(raw);
    validateRecord(next);
    next.revision = (raw.revision ?? 0) + 1;
    next.migratedFrom = raw.schema ?? 1;
    await saveMigrationBackup(kv, raw);
    await writeFull(kv, next);
    return next;
  });
}

/** 迁移回退保留旧版备份，不残留后续增量数据。 */
export async function restoreExamBackup(id) {
  return kvTransaction(async kv => {
    const backup = await kv.get(v2BackupKeyFor(id)) || await kv.get(backupKeyFor(id));
    if (!backup) throw new ExamStoreError('NOT_FOUND', tr('examStore.err.noBackup'));
    const current = await kv.get(keyFor(id));
    const record = { ...backup, revision: (current?.revision ?? 0) + 1 };
    await removeDeltas(kv, current);
    await kv.remove(ledgerKeyFor(id));
    await kv.set(keyFor(id), record);
    return record;
  });
}

export async function createExam(record) {
  const data = structuredClone(record);
  data.schema = EXAM_SCHEMA;
  validateRecord(data);
  if (data.account.exam.status !== 'active') throw new ExamStoreError('INVALID', tr('examStore.err.notActive'));
  return kvTransaction(async kv => {
    if (await kv.get(ACTIVE)) throw new ExamStoreError('ACTIVE', tr('examStore.err.alreadyActive'));
    if (await kv.get(keyFor(data.id))) throw new ExamStoreError('DUPLICATE', tr('examStore.err.duplicate'));
    const list = await kv.get(HISTORY);
    data.revision = 1;
    await writeFull(kv, data);
    await kv.set(ACTIVE, data.id);
    await kv.set(HISTORY, [...(Array.isArray(list) ? list : []), data.id]);
    return data;
  });
}

async function checkUpdate(kv, data, expectedRevision) {
  const existing = await kv.get(keyFor(data.id));
  if (!existing) throw new ExamStoreError('NOT_FOUND', tr('examStore.err.notFound'));
  schemaVersion(existing);
  validateExamUpdate(existing, data, expectedRevision);
  if (await kv.get(ACTIVE) !== data.id) throw new ExamStoreError('CONFLICT', tr('examStore.err.endedElsewhere'));
  return existing;
}

export async function saveExam(record, expectedRevision) {
  const data = structuredClone(record);
  return kvTransaction(async kv => {
    const existing = await checkUpdate(kv, data, expectedRevision);
    if (needsMigration(existing)) await saveMigrationBackup(kv, existing);
    data.schema = EXAM_SCHEMA;
    data.revision = expectedRevision + 1;
    if (data.account.exam.status === 'passed') data.completedAt = Date.now();
    await writeFull(kv, data, existing);
    if (data.account.exam.status !== 'active') await kv.remove(ACTIVE);
    return data;
  });
}

/** Save one previewed minute in an atomic transaction without reading or
 * writing the completed ledger unless it needs periodic compaction. */
export async function saveExamCheckpoint(meta, checkpoint, expectedRevision) {
  const update = structuredClone(checkpoint);
  return kvTransaction(async kv => {
    const existing = await checkUpdate(kv, { id: meta.id, account: update.account }, expectedRevision);
    if (needsMigration(existing) || update.account.exam.cursor <= existing.account.exam.cursor ||
        update.account.exam.symbol !== existing.account.exam.symbol) throw new ExamStoreError('INVALID_TRANSITION', tr('examStore.err.badCheckpoint'));
    const info = ledgerInfo(existing);
    const { pending, completed, retained } = splitCheckpoint(existing.account.orders, update);
    const events = { trades: update.account.trades, orders: completed.map(({ index, order }) => ({ slot: info.slots[index], order })) };
    let tradeCount = Number.isInteger(existing.tradeCount) && existing.tradeCount >= 0 ? existing.tradeCount : null;
    let deltaCount = info.deltaCount;
    if (events.trades.length || events.orders.length) {
      if (deltaCount >= MAX_DELTAS) {
        const history = await readLedger(kv, existing);
        if (tradeCount == null) tradeCount = history.trades.length;
        await kv.set(ledgerKeyFor(meta.id), { trades: history.trades.concat(events.trades), orders: history.orders.concat(events.orders) });
        await removeDeltas(kv, existing);
        deltaCount = 0;
      } else {
        if (tradeCount == null) tradeCount = (await readLedger(kv, existing)).trades.length;
        await kv.set(deltaKeyFor(meta.id, deltaCount), events);
        deltaCount++;
      }
    } else if (tradeCount == null) {
      tradeCount = (await readLedger(kv, existing)).trades.length;
    }
    const header = { ...existing, ...(meta.profileId != null ? { profileId: meta.profileId } : {}),
      revision: expectedRevision + 1, tradeCount: tradeCount + events.trades.length,
      account: { ...update.account, orders: pending, trades: [] },
      ledger: { slots: retained.map(index => info.slots[index]), deltaCount } };
    if (header.account.exam.status === 'passed') header.completedAt = Date.now();
    await kv.set(keyFor(meta.id), header);
    if (header.account.exam.status !== 'active') await kv.remove(ACTIVE);
    return { revision: header.revision, schema: header.schema, ...(header.completedAt ? { completedAt: header.completedAt } : {}) };
  });
}

export async function getExam(id) { return id ? loadAndMigrate(id) : null; }
export async function getActiveExam() {
  const record = await getExam(await kvGet(ACTIVE));
  if (!record || pfSymbolSupported(record.account.exam.symbol)) return record;
  return kvTransaction(async kv => {
    if (await kv.get(ACTIVE) !== record.id) return null;
    const header = await kv.get(keyFor(record.id));
    if (!header) return null;
    const retired = needsMigration(header) ? migrateRecord(header) : await materialize(kv, header);
    const exam = retired.account.exam;
    if (pfSymbolSupported(exam.symbol)) return retired;
    if (exam.status === 'active') {
      Object.assign(exam, { status: 'failed', reason: 'symbol_retired', finishedAt: exam.cursor });
      retired.revision += 1;
      await writeFull(kv, retired, header);
    }
    await kv.remove(ACTIVE);
    return null;
  });
}
export async function listExams() {
  const ids = await kvGet(HISTORY);
  if (!Array.isArray(ids)) return [];
  return (await Promise.all(ids.map(getExam))).filter(Boolean).reverse();
}

function summaryFromHeader(header) {
  const { ledger: _ledger, tradeCount, ...record } = header;
  return {
    ...record,
    account: { ...record.account, orders: [], trades: [] },
    tradeCount: Number.isInteger(tradeCount) && tradeCount >= 0 ? tradeCount : 0,
    summary: true
  };
}

function summaryFromRecord(record) {
  const { account, ...rest } = record;
  return {
    ...rest,
    account: { ...account, orders: [], trades: [] },
    tradeCount: Array.isArray(account?.trades) ? account.trades.length : 0,
    summary: true
  };
}

/** Header-only summary for lists and lightweight checks; no ledger reads. */
export async function getExamSummary(id) {
  if (!id) return null;
  const raw = await kvGet(keyFor(id));
  if (!raw) return null;
  if (!needsMigration(raw) && Number.isInteger(raw.tradeCount) && raw.tradeCount >= 0) return summaryFromHeader(raw);
  const record = await getExam(id);
  return record ? summaryFromRecord(record) : null;
}

export async function listExamSummaries() {
  const ids = await kvGet(HISTORY);
  if (!Array.isArray(ids)) return [];
  const raws = await readOnly(kv => Promise.all(ids.map(id => kv.get(keyFor(id)))));
  const summaries = await Promise.all(ids.map(async (id, i) => {
    const raw = raws[i];
    if (!raw) return null;
    if (!needsMigration(raw) && Number.isInteger(raw.tradeCount) && raw.tradeCount >= 0) return summaryFromHeader(raw);
    const record = await getExam(id);
    return record ? summaryFromRecord(record) : null;
  }));
  return summaries.filter(Boolean).reverse();
}

export async function getActiveExamSummary() {
  const id = await kvGet(ACTIVE);
  if (!id) return null;
  const summary = await getExamSummary(id);
  if (!summary) return null;
  if (pfSymbolSupported(summary.account.exam.symbol)) return summary;
  const record = await getActiveExam();
  return record ? summaryFromRecord(record) : null;
}

/** Reuse a freshly materialized active record after checking only its header. */
export async function verifyActiveExam(record) {
  if (!record?.id || !Number.isInteger(record.revision)) throw new ExamStoreError('INVALID', tr('examStore.err.invalid'));
  if (await kvGet(ACTIVE) !== record.id) throw new ExamStoreError('CONFLICT', tr('examStore.err.endedElsewhere'));
  const header = await kvGet(keyFor(record.id));
  const matches = header && !needsMigration(header) &&
    header.revision === record.revision &&
    header.profileId === record.profileId &&
    header.account?.exam?.symbol === record.account?.exam?.symbol &&
    Number.isInteger(header.tradeCount) && header.tradeCount >= 0;
  if (matches && pfSymbolSupported(record.account.exam.symbol)) return record;
  const fresh = await getActiveExam();
  if (!fresh) throw new ExamStoreError('NOT_FOUND', tr('examStore.err.noActive'));
  return fresh;
}
