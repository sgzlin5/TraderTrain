import { t as tr } from './i18n.js';
// IndexedDB 封装：chunks（按 年份分片存 ArrayBuffer）+ kv（清单/设置/统计）
const DB_NAME = 'trader-train';
const DB_VERSION = 3;
export const MAX_IMPORT_BYTES = 1024 * 1024 * 1024;   // 单次导入上限 1 GB

// Protect profile reads, staged writes, publication and old-chunk cleanup as
// one operation across CSV, bin and .ttdata writers (including other tabs).
let profileWriteTail = Promise.resolve();
export function withProfileWriteLock(task) {
  const run = () => {
    const locks = globalThis.navigator?.locks;
    if (locks?.request) return locks.request('TraderTrain:profile-write', { mode: 'exclusive' }, task);
    if (typeof window !== 'undefined') throw new Error(tr('db.err.locksRequired'));
    return task(); // in-memory Node test harness; browsers must coordinate tabs
  };
  const result = profileWriteTail.then(run, run);
  profileWriteTail = result.then(() => {}, () => {});
  return result;
}

let _db = null;

export function openDB() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const rq = indexedDB.open(DB_NAME, DB_VERSION);
    rq.onupgradeneeded = () => {
      const db = rq.result;
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks');
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
      if (!db.objectStoreNames.contains('live')) db.createObjectStore('live');
    };
    rq.onsuccess = () => { _db = rq.result; resolve(_db); };
    rq.onerror = () => reject(rq.error);
  });
}

function tx(db, store, mode) { return db.transaction(store, mode).objectStore(store); }
function reqp(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }

export async function kvGet(key) { const db = await openDB(); return reqp(tx(db, 'kv', 'readonly').get(key)); }
export async function kvSet(key, val) { const db = await openDB(); return reqp(tx(db, 'kv', 'readwrite').put(val, key)); }
export async function kvDel(key) { const db = await openDB(); return reqp(tx(db, 'kv', 'readwrite').delete(key)); }

export async function kvTransaction(work, { withBlobs = false } = {}) {
  const db = await openDB();
  const transaction = db.transaction(withBlobs ? ['kv', 'blobs'] : 'kv', 'readwrite');
  const kv = transaction.objectStore('kv');
  const blobs = withBlobs ? transaction.objectStore('blobs') : null;
  const committed = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error(tr('db.err.txAborted')));
  });
  try {
    const [result] = await Promise.all([work({
      get: key => reqp(kv.get(key)),
      set: (key, value) => reqp(kv.put(value, key)),
      remove: key => reqp(kv.delete(key)),
      keys: () => reqp(kv.getAllKeys()),
      blobs: blobs && {
        set: (key, value) => reqp(blobs.put(value, key)),
        remove: key => reqp(blobs.delete(key)),
        keys: () => reqp(blobs.getAllKeys())
      }
    }), committed]);
    return result;
  } catch (error) {
    try { transaction.abort(); } catch { /* already completed */ }
    await committed.catch(() => {});
    throw error;
  }
}

// 分片键：<profileId>@<importId>/<year>；importId 保证新旧导入互不覆盖，取消时能整批回滚
export const chunkKey = (profileId, year, importId) =>
  `${profileId}${importId ? '@' + importId : ''}/${year}`;

/** 某 profile 的所有分片键：严格前缀匹配（避免 id 前缀撞车，如 XAUUSD-1m vs XAUUSD-1m2） */
export async function listChunkKeys(profileId) {
  const db = await openDB();
  const all = await reqp(tx(db, 'chunks', 'readonly').getAllKeys());
  const a = profileId + '/', b = profileId + '@';
  return all.filter(k => typeof k === 'string' && (k.startsWith(a) || k.startsWith(b)));
}

/** 删除某 profile 的所有分片（含历史 importId 版本） */
export async function deleteChunkKeys(profileId) {
  const keys = await listChunkKeys(profileId);
  for (const k of keys) await delChunk(k);
  return keys.length;
}

export async function putChunk(key, buffer) { const db = await openDB(); return reqp(tx(db, 'chunks', 'readwrite').put(buffer, key)); }
export async function getChunk(key) { const db = await openDB(); return reqp(tx(db, 'chunks', 'readonly').get(key)); }
export async function delChunk(key) { const db = await openDB(); return reqp(tx(db, 'chunks', 'readwrite').delete(key)); }

/** 所有分片键：回滚时用来区分「本次新建」与「覆盖已有」 */
export async function listAllChunkKeys() {
  const db = await openDB();
  return reqp(tx(db, 'chunks', 'readonly').getAllKeys());
}

/** Reclaim pre-existing import keys only after a profile batch was published.
 * The profile read and deletes share one transaction so another publication
 * cannot interleave between the reference check and deletion.
 */
export async function reclaimUnreferencedChunks(candidates) {
  if (!candidates.length) return 0;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(['kv', 'chunks'], 'readwrite');
    const chunks = t.objectStore('chunks');
    let removed = 0;
    const rq = t.objectStore('kv').get('profiles');
    rq.onsuccess = () => {
      const profiles = rq.result || [];
      const protectedKeys = new Set();
      for (const p of profiles) for (const ch of p.chunks || []) {
        if (ch.key) protectedKeys.add(ch.key);
        else {
          // Old descriptors have no key. Retain every matching year under
          // their owner prefix rather than guessing which version is live.
          const prefix = p.id + '/', versionPrefix = p.id + '@';
          for (const key of candidates) {
            if ((key.startsWith(prefix) || key.startsWith(versionPrefix)) &&
                key.endsWith('/' + ch.year)) protectedKeys.add(key);
          }
        }
      }
      for (const key of candidates) {
        if (!protectedKeys.has(key)) { chunks.delete(key); removed++; }
      }
    };
    t.oncomplete = () => resolve(removed);
    t.onerror = () => reject(t.error || new Error(tr('db.err.chunkCleanupFailed')));
    t.onabort = () => reject(t.error || new Error(tr('db.err.chunkCleanupAborted')));
  });
}

/**
 * 原子写入一组分片 —— 导入 / 续传 / 换机迁移的唯一写入口。
 *
 * plan 每项二选一：
 *   { reuse: <chunk 描述符> }  不写，原样带进档案（续传时没被碰过的年份）
 *   { year, key, write: () => Promise<ArrayBuffer>, describe?: (buf) => {bars,first,last} }
 *
 * 语义：全部写成功后才调 commit(chunks) 切档案；commit 抛错或 signal 取消时，
 * **只删本次新建的 key** —— 覆盖了已存在的同 key 分片（重复导入同一份包）不会被误删。
 *
 * @returns {Promise<any>} commit 的返回值
 */
export async function withChunkWrite(plan, { onProgress = () => {}, signal } = {}, commit) {
  const existed = new Set(await listAllChunkKeys());
  const written = [];
  const chunks = [];
  try {
    for (let i = 0; i < plan.length; i++) {
      const it = plan[i];
      if (signal?.aborted) throw new DOMException(tr('db.err.cancelled'), 'AbortError');
      if (it.reuse) { chunks.push(it.reuse); continue; }
      const buf = await it.write();
      if (!buf) throw new Error(tr('db.err.emptyChunk', { key: it.key }));
      await putChunk(it.key, buf);
      written.push(it.key);
      chunks.push({ year: it.year, key: it.key, bytes: buf.byteLength, ...(it.describe ? it.describe(buf) : {}) });
      onProgress(i + 1, plan.length, it, buf);
    }
    return await commit(chunks);
  } catch (err) {
    for (const k of written) { if (!existed.has(k)) { try { await delChunk(k); } catch {} } }
    throw err;
  }
}

/**
 * 单档案的原子替换：切档案 + 删掉旧版本里没被沿用的分片。
 * buildProfile 收 chunks 返回值作为新档案（派生字段如 bars/bytes 在这里算）。
 */
export async function replaceProfileChunks(profileId, buildProfile, plan, { onProgress = () => {}, signal } = {}) {
  const prev = await getProfile(profileId);
  return withChunkWrite(plan, { onProgress, signal }, async (chunks) => {
    const saved = await buildProfile(chunks);
    await saveProfile(saved);
    const keep = new Set(chunks.map(c => c.key));
    for (const c of prev?.chunks || []) {
      if (c.key && !keep.has(c.key)) { try { await delChunk(c.key); } catch {} }
    }
    return saved;
  });
}

// 已存数据档案：kv 'profiles' = [{id, symbol, name, bytes, bars, first, last, chunks:[{year,bytes,bars,first,last}]}]
export async function getProfiles() { return (await kvGet('profiles')) || []; }
export async function getProfile(id) { return (await getProfiles()).find(p => p.id === id) || null; }
export async function saveProfile(p) {
  const all = await getProfiles();
  const i = all.findIndex(x => x.id === p.id);
  if (i >= 0) all[i] = p; else all.push(p);
  await kvSet('profiles', all);
}

/** Publish a transfer's staged profiles with a single KV transaction. */
export async function saveProfilesBatch(profiles) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction('kv', 'readwrite');
    const os = t.objectStore('kv');
    let all;
    const read = os.get('profiles');
    read.onsuccess = () => {
      all = read.result || [];
      for (const p of profiles) {
        const i = all.findIndex(x => x.id === p.id);
        if (i >= 0) all[i] = p; else all.push(p);
      }
      os.put(all, 'profiles');
    };
    t.oncomplete = () => resolve(all);
    t.onerror = () => reject(t.error || new Error(tr('db.err.profileCommitFailed')));
    t.onabort = () => reject(t.error || new Error(tr('db.err.profileCommitAborted')));
  });
}
/**
 * 实时摘要只在一处落库：kv `live:<id>`（写入方读它拿 days）与 profiles[].live（读路径看它）
 * 必须在**同一个事务**里更新。分两次写的话，中途失败会让两边分叉——读路径以为没有实时段，
 * 分片却还在库里（反过来也一样）。
 * days 为空表示「没有实时数据」，此时删掉 profiles[].live 而不是留一个空壳。
 * @param {string} profileId
 * @param {{days:Array, last:number|null, volumeKind?:string}} meta
 */
export async function putLiveMeta(profileId, meta) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const t = db.transaction('kv', 'readwrite');
    const kv = t.objectStore('kv');
    const rq = kv.get('profiles');
    rq.onsuccess = () => {
      const all = rq.result || [];
      const p = all.find(x => x.id === profileId);
      if (p) {
        if ((meta.days || []).length) p.live = { days: meta.days, last: meta.last, volumeKind: meta.volumeKind };
        else delete p.live;
      }
      kv.put(meta, 'live:' + profileId);
      kv.put(all, 'profiles');
    };
    t.oncomplete = () => res(meta);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('putLiveMeta aborted'));
  });
}

export async function deleteProfile(id) {
  await deleteChunkKeys(id);
  await deleteLiveKeys(id);
  const db = await openDB();
  await new Promise((res, rej) => {
    const t = db.transaction('kv', 'readwrite');
    const kv = t.objectStore('kv');
    const rq = kv.get('profiles');
    rq.onsuccess = () => {
      kv.put((rq.result || []).filter(p => p.id !== id), 'profiles');
      kv.delete('live:' + id);
    };
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error(tr('db.err.profileDeleteFailed')));
  });
}

/** 实时分片（store 'live'）的键：`<profileId>|<YYYYMMDD>`，与 chunks 的 importId 命名空间完全分开 */
export const liveKey = (profileId, yyyymmdd) => `${profileId}|${yyyymmdd}`;

export async function putLive(key, buffer) { const db = await openDB(); return reqp(tx(db, 'live', 'readwrite').put(buffer, key)); }
export async function getLive(key) { const db = await openDB(); return reqp(tx(db, 'live', 'readonly').get(key)); }
export async function delLive(key) { const db = await openDB(); return reqp(tx(db, 'live', 'readwrite').delete(key)); }
export async function listLiveKeys(profileId) {
  const db = await openDB();
  const all = await reqp(tx(db, 'live', 'readonly').getAllKeys());
  const p = profileId + '|';
  return all.filter(k => typeof k === 'string' && k.startsWith(p));
}
export async function deleteLiveKeys(profileId) {
  const keys = await listLiveKeys(profileId);
  for (const k of keys) await delLive(k);
  return keys.length;
}

/** 截图等二进制：blobs 库（key -> Blob/ArrayBuffer） */
export async function putBlob(key, blob) { const db = await openDB(); return reqp(tx(db, 'blobs', 'readwrite').put(blob, key)); }
export async function getBlob(key) { const db = await openDB(); return reqp(tx(db, 'blobs', 'readonly').get(key)); }
export async function delBlob(key) { const db = await openDB(); return reqp(tx(db, 'blobs', 'readwrite').delete(key)); }
export async function listBlobKeys(prefix = '') {
  const db = await openDB();
  const all = await reqp(tx(db, 'blobs', 'readonly').getAllKeys());
  return prefix ? all.filter(k => String(k).startsWith(prefix)) : all;
}
export async function blobBytes(prefix = '') {
  const db = await openDB();
  const keys = await listBlobKeys(prefix);
  let total = 0;
  for (const k of keys) {
    const v = await reqp(tx(db, 'blobs', 'readonly').get(k));
    total += v?.size ?? v?.byteLength ?? 0;
  }
  return total;
}

export async function storageEstimate() {
  if (!navigator.storage || !navigator.storage.estimate) return null;
  const e = await navigator.storage.estimate();
  return { quotaMB: +(e.quota / 1048576).toFixed(0), usageMB: +(e.usage / 1048576).toFixed(1) };
}

// 单次导入闸门：>1 GB 直接拒绝
export function checkImportBudget(bytes) {
  if (bytes > MAX_IMPORT_BYTES) {
    return { ok: false, maxMB: MAX_IMPORT_BYTES / 1048576, wantMB: +(bytes / 1048576).toFixed(1),
             message: tr('db.err.importTooLarge', { mb: (bytes / 1048576).toFixed(1), limit: MAX_IMPORT_BYTES / 1048576 }) };
  }
  return { ok: true };
}
