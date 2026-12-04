// 从 data/manifest.json 导入 bin 分片到 IndexedDB
// 关键：新分片写在独立 importId 前缀下，成功后才切换档案并清理旧版本；失败/取消只回滚本次
import { checkImportBudget, chunkKey, delChunk, listChunkKeys, replaceProfileChunks, getProfile, withProfileWriteLock } from './db.js';

export const BASE = new URL('../../', import.meta.url);

export async function loadManifest() {
  const res = await fetch(new URL('data/manifest.json', BASE), { cache: 'no-store' });
  if (!res.ok) throw new Error(`manifest 读取失败: ${res.status}`);
  return res.json();
}

async function sha256(buf) {
  if (!crypto?.subtle) return null;
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 导入一个 profile：取数/校验在 plan 的 write() 里，落盘与回滚交给 db.replaceProfileChunks
 * @param {object} profile manifest.profiles[i]
 * @param {{onProgress?:Function, signal?:AbortSignal, verify?:boolean}} opt
 */
export function importProfile(profile, opt = {}) {
  return withProfileWriteLock(() => importProfileUnlocked(profile, opt));
}

async function importProfileUnlocked(profile, { onProgress = () => {}, signal, verify = true } = {}) {
  const gate = checkImportBudget(profile.bytes);
  if (!gate.ok) throw new Error(gate.message);

  const importId = Date.now().toString(36);
  const total = profile.bytes;
  let done = 0;

  const plan = profile.chunks.map((ch, i) => ({
    year: ch.year,
    key: chunkKey(profile.id, ch.year, importId),
    file: ch.file,
    describe: () => ({ bars: ch.bars, first: ch.first, last: ch.last }),
    write: async () => {
      onProgress({ phase: 'fetch', file: ch.file, fileIndex: i, fileCount: profile.chunks.length, doneBytes: done, totalBytes: total });
      const res = await fetch(new URL(`${profile.dir}/${ch.file}`, BASE));
      if (!res.ok) {
        // 404 基本都是「清单列了但 bin 没随包/没放到 data/bin」—— 别报成泛泛的下载失败
        if (res.status === 404) {
          throw new Error(`找不到 ${profile.dir}/${ch.file}（本包未内置这份行情；用「04 数据 → 在线下载」或导入 CSV）`);
        }
        throw new Error(`下载失败 ${ch.file}: ${res.status}`);
      }
      const buf = await res.arrayBuffer();

      if (buf.byteLength !== ch.bytes) throw new Error(`${ch.file} 大小不符：期望 ${ch.bytes}，实际 ${buf.byteLength}`);
      if (buf.byteLength % profile.recordBytes !== 0) throw new Error(`${ch.file} 不是 ${profile.recordBytes} 字节整数倍`);
      if (verify && ch.sha256) {
        const got = await sha256(buf);
        if (got && got !== ch.sha256) throw new Error(`${ch.file} 校验和不匹配`);
      }
      done += buf.byteLength;
      return buf;
    }
  }));

  return replaceProfileChunks(profile.id, (chunks) => ({
    ...profile,
    importedAt: new Date().toISOString(),
    importId,
    importedBytes: chunks.reduce((s, c) => s + c.bytes, 0),
    chunks
  }), plan, {
    signal,
    onProgress: (i, n, it) => onProgress({
      phase: 'write', file: it.file, fileIndex: i - 1, fileCount: n, doneBytes: done, totalBytes: total
    })
  });
}

/** 清理孤立分片（上次异常退出留下的 importId 版本） */
export function sweepOrphans(profileId) {
  return withProfileWriteLock(() => sweepOrphansUnlocked(profileId));
}

async function sweepOrphansUnlocked(profileId) {
  const p = await getProfile(profileId);
  if (!p) return 0;
  const keep = new Set((p.chunks || []).map(c => c.key));
  let removed = 0;
  for (const k of await listChunkKeys(profileId)) {
    if (!keep.has(k)) { try { await delChunk(k); removed++; } catch {} }
  }
  return removed;
}
