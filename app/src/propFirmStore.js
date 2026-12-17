// Each mutation updates the exam and active pointer in one IndexedDB
// transaction. Revisions reject writes from another tab with stale state.
import { openDB, kvGet } from './db.js';
import { pfSymbolSupported } from './propFirm.js';

const ACTIVE = 'pf:active';
const HISTORY = 'pf:history';
const keyFor = id => `pf:exam:${id}`;
const backupKeyFor = id => `pf:backup:${id}`;
/** 记录结构版本。1 = 首版（无 schema 字段），2 = 显式 schema + exam.switches/riskPolicy 归一。 */
export const EXAM_SCHEMA = 2;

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
    throw new ExamStoreError('INVALID', '考试记录无效');
  }
}

export function validateExamUpdate(previous, next, expectedRevision) {
  validateRecord(previous); validateRecord(next);
  if (previous.revision !== expectedRevision) throw new ExamStoreError('CONFLICT', '考试已在其他窗口更新，请重新加载');
  const a = previous.account.exam, b = next.account.exam;
  if (next.id !== previous.id || a.startTs !== b.startTs || a.mode !== b.mode || a.endTs !== b.endTs || a.riskPolicy !== b.riskPolicy ||
      previous.account.micro !== next.account.micro || b.cursor < a.cursor || a.status !== 'active') {
    throw new ExamStoreError('INVALID_TRANSITION', '考试状态不能回退或修改');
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
    if (!ok) throw new ExamStoreError('INVALID_TRANSITION', '换品种必须记录切换点');
  } else if (!same) {
    throw new ExamStoreError('INVALID_TRANSITION', '换品种记录不能改写');
  }
}

/** 纯函数：把旧记录升到当前 schema。不改入参；未知的未来版本直接拒绝（宁可不读也不改）。 */
export function migrateRecord(record) {
  if (!record || typeof record !== 'object') throw new ExamStoreError('INVALID', '考试记录无效');
  const from = record.schema ?? 1;
  if (!Number.isInteger(from) || from < 1 || from > EXAM_SCHEMA) {
    throw new ExamStoreError('FUTURE_SCHEMA', `不认识的考试记录版本：${record.schema}`);
  }
  if (from === EXAM_SCHEMA) return structuredClone(record);
  const out = structuredClone(record);
  // v1 → v2：补齐归一字段，历史数据一律不改写内容
  if (from < 2) {
    const exam = out.account?.exam;
    if (!exam || typeof exam !== 'object') throw new ExamStoreError('INVALID', '考试记录缺少 exam');
    exam.switches = Array.isArray(exam.switches) ? exam.switches : [];
    exam.riskPolicy = exam.riskPolicy || 'stop-first-v1';
    out.account.trades = Array.isArray(out.account.trades) ? out.account.trades : [];
    out.account.orders = Array.isArray(out.account.orders) ? out.account.orders : [];
    out.schema = 2;
  }
  return out;
}

export const needsMigration = record => (record?.schema ?? 1) !== EXAM_SCHEMA;

/** 读记录并在需要时迁移：先写备份，再在同一个事务里替换；迁移失败原记录原样保留。 */
async function loadAndMigrate(id) {
  const raw = await kvGet(keyFor(id));
  if (!raw) return null;
  if (!needsMigration(raw)) return raw;
  const next = migrateRecord(raw);
  validateRecord(next);
  const db = await openDB();
  return atomic(db, (store, done, fail) => {
    const cur = store.get(keyFor(id));
    cur.onsuccess = () => {
      try {
        if (!cur.result) throw new ExamStoreError('NOT_FOUND', '考试记录不存在');
        if ((cur.result.revision ?? 0) !== (raw.revision ?? 0)) {
          throw new ExamStoreError('CONFLICT', '考试在迁移期间被其他窗口更新，请重新加载');
        }
        next.revision = (raw.revision ?? 0) + 1;
        next.migratedFrom = raw.schema ?? 1;
        store.put(raw, backupKeyFor(id));       // 备份必须在同一事务里落盘
        store.put(next, keyFor(id));
      } catch (error) { fail(error); return; }
      done(next);
    };
  });
}

/** 迁移出问题时回退到备份（备份保留，不会被覆盖）。 */
export async function restoreExamBackup(id) {
  const backup = await kvGet(backupKeyFor(id));
  if (!backup) throw new ExamStoreError('NOT_FOUND', '没有可回退的备份');
  const db = await openDB();
  return atomic(db, (store, done, fail) => {
    const cur = store.get(keyFor(id));
    cur.onsuccess = () => {
      const record = structuredClone(backup);
      record.revision = (cur.result?.revision ?? 0) + 1;
      store.put(record, keyFor(id));
      done(record);
    };
  });
}

function atomic(db, perform) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    const store = tx.objectStore('kv');
    let result, cause;
    const fail = error => { cause = error; try { tx.abort(); } catch { reject(error); } };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(cause || tx.error || new Error('考试保存失败'));
    tx.onerror = () => { /* onabort carries the transaction error */ };
    try { perform(store, value => { result = value; }, fail); } catch (error) { fail(error); }
  });
}

export async function createExam(record) {
  const data = structuredClone(record);
  data.schema = EXAM_SCHEMA;
  validateRecord(data);
  if (data.account.exam.status !== 'active') throw new ExamStoreError('INVALID', '新考试必须处于进行中');
  const db = await openDB();
  return atomic(db, (store, done, fail) => {
    const active = store.get(ACTIVE);
    active.onsuccess = () => {
      if (active.result) return fail(new ExamStoreError('ACTIVE', '已有进行中的考试'));
      const existing = store.get(keyFor(data.id));
      existing.onsuccess = () => {
        if (existing.result) return fail(new ExamStoreError('DUPLICATE', '考试编号已存在'));
        const list = store.get(HISTORY);
        list.onsuccess = () => {
          const ids = Array.isArray(list.result) ? list.result : [];
          data.revision = 1;
          store.put(data, keyFor(data.id));
          store.put(data.id, ACTIVE);
          store.put([...ids, data.id], HISTORY);
          done(data);
        };
      };
    };
  });
}

export async function saveExam(record, expectedRevision) {
  const data = structuredClone(record);
  const db = await openDB();
  return atomic(db, (store, done, fail) => {
    const existing = store.get(keyFor(data.id));
    existing.onsuccess = () => {
      try {
        if (!existing.result) throw new ExamStoreError('NOT_FOUND', '考试记录不存在');
        validateExamUpdate(existing.result, data, expectedRevision);
      } catch (error) { fail(error); return; }
      const active = store.get(ACTIVE);
      active.onsuccess = () => {
        if (active.result !== data.id) return fail(new ExamStoreError('CONFLICT', '当前考试已被其他窗口结束'));
        data.revision = expectedRevision + 1;
        if (data.account.exam.status === 'passed') data.completedAt = Date.now();
        store.put(data, keyFor(data.id));
        if (data.account.exam.status !== 'active') store.delete(ACTIVE);
        done(data);
      };
    };
  });
}

export async function getExam(id) { return id ? loadAndMigrate(id) : null; }
export async function getActiveExam() {
  const record = await getExam(await kvGet(ACTIVE));
  if (!record || pfSymbolSupported(record.account.exam.symbol)) return record;
  const db = await openDB();
  return atomic(db, (store, done) => {
    const active = store.get(ACTIVE);
    active.onsuccess = () => {
      if (active.result !== record.id) return done(null);
      const current = store.get(keyFor(record.id));
      current.onsuccess = () => {
        const retired = current.result, exam = retired?.account?.exam;
        if (!exam || pfSymbolSupported(exam.symbol)) return done(retired ?? null);
        if (exam.status === 'active') {
          Object.assign(exam, { status: 'failed', reason: 'symbol_retired', finishedAt: exam.cursor });
          retired.revision += 1;
          store.put(retired, keyFor(retired.id));
        }
        store.delete(ACTIVE);
        done(null);
      };
    };
  });
}
export async function listExams() {
  const ids = await kvGet(HISTORY);
  if (!Array.isArray(ids)) return [];
  return (await Promise.all(ids.map(getExam))).filter(Boolean).reverse();
}
