import { t as tr } from './i18n.js';
// 实时数据落库（方案 A′）
//   · 独立 objectStore 'live'：key = `<profileId>|<YYYYMMDD>`，一天一个连续 28 B/根的分片
//   · 摘要存 kv `live:<profileId>` = { days:[{date,bars,first,last,source}], last, volumeKind }
//   · 同时把摘要挂到 profiles[].live，读路径（source.js）据此并入实时段
//   · 与 Dukascopy 历史分片（chunks）完全隔离：不改 importId 命名空间，导出时再合并
import {
  openDB, getLive, delLive, listLiveKeys, liveKey,
  kvGet
} from './db.js';
import { PRICE_SCALE, encode as encodeRecords, decode as decodeRecords } from './record.js';

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');

/** UTC 日期串 YYYYMMDD */
export function dayOf(ts) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}
/** 某日 00:00 UTC 的毫秒 */
export function dayStart(dateStr) {
  const y = +dateStr.slice(0, 4), m = +dateStr.slice(4, 6), d = +dateStr.slice(6, 8);
  return Date.UTC(y, m - 1, d);
}

/** 1m bars → 28 B/根（按 ts 升序、同 ts 后者胜） */
export function encodeBars(bars, scale = PRICE_SCALE) {
  const sorted = [...bars].sort((a, b) => a.timestamp - b.timestamp);
  const uniq = [];
  for (const b of sorted) {
    if (uniq.length && uniq[uniq.length - 1].timestamp === b.timestamp) uniq[uniq.length - 1] = b;
    else uniq.push(b);
  }
  return encodeRecords(uniq, scale);
}

/** 28 B/根 → bars[] */
export function decodeBars(buf, scale = PRICE_SCALE) {
  return decodeRecords(buf, scale);
}

/* ------------------------------------------------ 摘要 */

const metaKey = (profileId) => `live:${profileId}`;

export async function getLiveMeta(profileId) {
  try { return (await kvGet(metaKey(profileId))) || { days: [], last: null, volumeKind: 'tickCount' }; }
  catch { return { days: [], last: null, volumeKind: 'tickCount' }; }
}

/** 天摘要：last 由 days 推出来，免得每个调用点各算一遍 */
function summarize(days) {
  const sorted = days.slice().sort((a, b) => a.date.localeCompare(b.date));
  return { days: sorted, last: sorted.length ? Math.max(...sorted.map(d => d.last)) : null };
}

/** 空摘要：与「从未有过实时数据」同形 */
const EMPTY_META = () => ({ days: [], last: null, volumeKind: 'tickCount' });

/**
 * 写入方只看 kv `live:<id>`，读路径只看 profiles[].live —— 两处由 db.putLiveMeta 在一次事务里写完，
 * 不会再出现「分片写了、摘要只写了一半」的分叉。
 */
async function setLiveMeta(profileId, meta) {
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
      kv.put(meta, metaKey(profileId));
      kv.put(all, 'profiles');
    };
    t.oncomplete = () => res(meta);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error(tr('liveStore.err.summarySaveFailed')));
  });
}

let liveWriteTail = Promise.resolve();
/** Serialize all live mutations in this tab so read-modify-write cannot lose bars. */
function withLiveWrite(task) {
  const run = () => task();
  const result = liveWriteTail.then(run, run);
  liveWriteTail = result.then(() => {}, () => {});
  return result;
}

function reqp(req) {
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

/* ------------------------------------------------ 写入 */

/**
 * 追加已收盘的 1m bars（按 UTC 日分组，读-改-写当天分片）
 * @returns {{ days:number, bars:number, last:number|null }}
 */
export function appendLiveBars(profileId, bars, opts = {}) {
  if (!bars?.length) return Promise.resolve({ days: 0, bars: 0, last: null });
  return withLiveWrite(async () => {
    const scale = opts.scale || PRICE_SCALE;
    const source = opts.source || 'biquote';
    const byDay = new Map();
    for (const b of bars) {
      if (b?.timestamp == null) continue;
      const d = dayOf(b.timestamp);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(b);
    }
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['live', 'kv'], 'readwrite');
      const live = tx.objectStore('live');
      const kv = tx.objectStore('kv');
      let result = null;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error(tr('liveStore.err.saveFailed')));
      tx.onabort = () => reject(tx.error || new Error(tr('liveStore.err.saveAborted')));
      (async () => {
        const meta = (await reqp(kv.get(metaKey(profileId)))) || EMPTY_META();
        const dayMap = new Map((meta.days || []).map(d => [d.date, d]));
        let written = 0;
        for (const [date, list] of byDay) {
          const key = liveKey(profileId, date);
          const old = decodeBars(await reqp(live.get(key)), scale);
          const merged = new Map(old.map(b => [b.timestamp, b]));
          for (const b of list) merged.set(b.timestamp, b);       // 实时重写：新值胜
          const arr = [...merged.values()].sort((a, b) => a.timestamp - b.timestamp);
          if (!arr.length) continue;
          await reqp(live.put(encodeBars(arr, scale), key));
          dayMap.set(date, {
            date, bars: arr.length, source,
            first: arr[0].timestamp, last: arr[arr.length - 1].timestamp
          });
          written += list.length;
        }
        const sum = summarize([...dayMap.values()]);
        const nextMeta = { ...sum, volumeKind: opts.volumeKind || meta.volumeKind || 'tickCount' };
        await reqp(kv.put(nextMeta, metaKey(profileId)));
        const profiles = (await reqp(kv.get('profiles'))) || [];
        const p = profiles.find(x => x.id === profileId);
        if (p) {
          if ((nextMeta.days || []).length) p.live = { days: nextMeta.days, last: nextMeta.last, volumeKind: nextMeta.volumeKind };
          else delete p.live;
          await reqp(kv.put(profiles, 'profiles'));
        }
        result = { days: byDay.size, bars: written, last: sum.last };
      })().catch(error => {
        try { tx.abort(); } catch { reject(error); }
      });
    });
  });
}

/* ------------------------------------------------ 读取 */

/** profile 的实时天摘要（升序） */
export async function liveDays(profileId) {
  const meta = await getLiveMeta(profileId);
  return meta.days || [];
}

/** 取 [from, to]（含端点）内的实时 1m bars，升序 */
export async function readLiveRange(profileId, from, to, scale = PRICE_SCALE) {
  if (from == null || to == null || to < from) return [];
  const days = await liveDays(profileId);
  const hit = days.filter(d => d.last >= from && d.first <= to);
  if (!hit.length) return [];
  const out = [];
  for (const d of hit) {
    const bars = decodeBars(await getLive(liveKey(profileId, d.date)), scale);
    for (const b of bars) if (b.timestamp >= from && b.timestamp <= to) out.push(b);
  }
  out.sort((a, b) => a.timestamp - b.timestamp);
  return out;
}

/** 尾部 N 根实时 bars（升序），用于启动回补/连续性判断 */
export async function readLiveTail(profileId, count = 200, scale = PRICE_SCALE) {
  const days = (await liveDays(profileId)).slice().reverse();
  const out = [];
  for (const d of days) {
    const bars = decodeBars(await getLive(liveKey(profileId, d.date)), scale);
    out.unshift(...bars);
    if (out.length >= count) break;
  }
  out.sort((a, b) => a.timestamp - b.timestamp);
  return out.slice(-count);
}

/** 最近一根实时 bar 的时间戳（没有就 null） */
export async function liveLastTs(profileId) {
  const meta = await getLiveMeta(profileId);
  return meta.last ?? null;
}

/* ------------------------------------------------ 清理 */

export function dropLiveDay(profileId, date) {
  return withLiveWrite(async () => {
    await delLive(liveKey(profileId, date));
    const meta = await getLiveMeta(profileId);
    const sum = summarize((meta.days || []).filter(d => d.date !== date));
    return setLiveMeta(profileId, { ...sum, volumeKind: meta.volumeKind });
  });
}

/** 删掉 fromTs 之前（含）的实时天（Dukascopy 补过之后调用） */
export function dropLiveBefore(profileId, ts) {
  return withLiveWrite(async () => {
    const meta = await getLiveMeta(profileId);
    const drop = (meta.days || []).filter(d => d.last <= ts).map(d => d.date);
    for (const date of drop) await delLive(liveKey(profileId, date));
    if (!drop.length) return 0;
    const sum = summarize((meta.days || []).filter(d => !drop.includes(d.date)));
    await setLiveMeta(profileId, { ...sum, volumeKind: meta.volumeKind });
    return drop.length;
  });
}

export function clearLive(profileId) {
  return withLiveWrite(async () => {
    const keys = await listLiveKeys(profileId);
    for (const k of keys) await delLive(k);
    await setLiveMeta(profileId, EMPTY_META());
    return keys.length;
  });
}

/** 一致性自检用：某 profile 的实时分片总根数 */
export async function liveBarCount(profileId) {
  const days = await liveDays(profileId);
  return days.reduce((s, d) => s + (d.bars || 0), 0);
}
