import { kvGet, kvTransaction } from './db.js';

export const BT_KV = 'bt:runs';
const DETAIL_PREFIX = 'bt:detail:';
const detailKey = id => DETAIL_PREFIX + id;
const MAX_RUNS = 30;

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
