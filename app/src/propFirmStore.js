// Each mutation updates the exam and active pointer in one IndexedDB
// transaction. Revisions reject writes from another tab with stale state.
import { openDB, kvGet } from './db.js';

const ACTIVE = 'pf:active';
const HISTORY = 'pf:history';
const keyFor = id => `pf:exam:${id}`;

export class ExamStoreError extends Error {
  constructor(code, message) { super(message); this.name = 'ExamStoreError'; this.code = code; }
}

function validateRecord(record) {
  const exam = record?.account?.exam;
  if (!record || typeof record.id !== 'string' || !record.id || !exam || exam.version !== 1 ||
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
  if (next.id !== previous.id || a.startTs !== b.startTs || a.mode !== b.mode || a.endTs !== b.endTs || previous.account.micro !== next.account.micro ||
      b.cursor < a.cursor || a.status !== 'active') {
    throw new ExamStoreError('INVALID_TRANSITION', '考试状态不能回退或修改');
  }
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
        store.put(data, keyFor(data.id));
        if (data.account.exam.status !== 'active') store.delete(ACTIVE);
        done(data);
      };
    };
  });
}

export async function getExam(id) { return id ? (await kvGet(keyFor(id))) || null : null; }
export async function getActiveExam() { return getExam(await kvGet(ACTIVE)); }
export async function listExams() {
  const ids = await kvGet(HISTORY);
  if (!Array.isArray(ids)) return [];
  return (await Promise.all(ids.map(getExam))).filter(Boolean).reverse();
}
