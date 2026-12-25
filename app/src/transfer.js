// 换机迁移：配置（kv）与行情（chunks）的导出 / 导入
//   · 配置包：JSON，含除 'profiles' 外的全部 kv（主题/版面/TAB/指标偏好/收藏/组合/绘图/场次/档案索引…）
//   · 行情包：.ttdata = 8B 魔数 + uint32 头长度 + JSON 头 + 各分片原始字节（28 B/根，不压缩）
// 说明：配置里**不含行情清单**（'profiles'），避免导入配置把目标机的行情索引清空；
//       行情清单随行情包一起走。
import {
  openDB, kvGet, kvSet, kvDel, getProfiles, saveProfilesBatch, chunkKey, kvTransaction,
  listChunkKeys, listAllChunkKeys, getChunk, withChunkWrite, reclaimUnreferencedChunks, withProfileWriteLock
} from './db.js';
import { decodeBars, encodeBars, liveDays, readLiveRange } from './liveStore.js';
import { normalizeTemplateStore } from './drawStyles.js';
import { BT_DETAIL_PREFIX, validateArchiveDetail, validateArchiveIndex } from './btArchive.js';
import { sanitizeFactorHistory } from './factorHistorySchema.js';
import { t as tr } from './i18n.js';

const MAGIC = 'TTDATA1\n';
const CFG_APP = 'TraderTrain';
const GC_PENDING_KEY = 'transfer:gc-pending';
const CONFIG_BACKUP_KEY = 'transfer:config-backup';
const SKIP_KV = new Set(['profiles', GC_PENDING_KEY, CONFIG_BACKUP_KEY]); // internal states must not travel in config
const MAX_PACK = 1.4 * 1024 * 1024 * 1024;      // 单个包上限（Blob/内存都要兜住）
const CONFIG_EXACT_KEYS = new Set(['sessions', 'session:active', 'challenge:history', 'bt:runs', 'cfg:workspace', 'factor:history']);
const CONFIG_PREFIXES = ['session:', 'draw:', 'draw-session:', 'ui:', 'ind:', 'pine:', 'vela:', 'live:', BT_DETAIL_PREFIX];
const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SYMBOL_RE = /^[A-Za-z0-9._-]{0,32}$/;

function configKeyAllowed(key) {
  return typeof key === 'string' && (CONFIG_EXACT_KEYS.has(key) ||
    CONFIG_PREFIXES.some(prefix => key.startsWith(prefix) && key.length > prefix.length));
}

function validateConfigValue(key, value) {
  if (key === 'ui:drawTemplates') return normalizeTemplateStore(value);
  if (key === 'sessions') {
    if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || typeof row.id !== 'string')) {
      throw new Error(tr('transfer.err.configSessions'));
    }
    return value;
  }
  if (key.startsWith('session:')) {
    if (key === 'session:active') {
      if (value !== null && typeof value !== 'string') throw new Error(tr('transfer.err.configSessionActive'));
      return value;
    }
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (value.trades != null && !Array.isArray(value.trades)) ||
        (value.shots != null && !Array.isArray(value.shots))) {
      throw new Error(tr('transfer.err.configKeyStructure', { key }));
    }
    return value;
  }
  if (key === 'challenge:history') {
    if (!Array.isArray(value) || value.some(x => !x || typeof x !== 'object')) throw new Error(tr('transfer.err.configChallengeHistory'));
    return value;
  }
  if (key === 'factor:history') {
    if (!Array.isArray(value)) throw new Error(tr('transfer.err.configFactorHistory'));
    return sanitizeFactorHistory(value);
  }
  if (key === 'bt:runs') {
    validateArchiveIndex(value);
    return value;
  }
  if (key.startsWith(BT_DETAIL_PREFIX)) {
    validateArchiveDetail(value);
    return value;
  }
  if (key === 'pine:lib' || key === 'pine:applied') {
    if (!Array.isArray(value) || value.some(x => !x || typeof x !== 'object')) throw new Error(tr('transfer.err.configKeyStructure', { key }));
    return value;
  }
  if (key === 'ui:tabs') {
    if (!Array.isArray(value)) throw new Error(tr('transfer.err.configTabs'));
    return value;
  }
  if (key === 'pine:map' || key === 'ui:split' || key === 'ui:tools' || key === 'ui:legend' || key === 'ind:prefs' ||
      key === 'cfg:workspace') {
    if (value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new Error(tr('transfer.err.configKeyStructure', { key }));
    return value;
  }
  if (key === 'ui:profile' || key === 'ui:theme') {
    if (value !== null && typeof value !== 'string') throw new Error(tr('transfer.err.configKeyInvalid', { key }));
    return value;
  }
  if (key === 'ui:language') {
    if (value !== null && value !== 'zh-CN' && value !== 'en-US') throw new Error(tr('transfer.err.configLanguage'));
    return value;
  }
  return value;
}

function validateProfileDescriptor(p) {
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !PROFILE_ID_RE.test(p.id) || !Array.isArray(p.chunks)) {
    throw new Error(tr('transfer.err.dataHeaderProfile'));
  }
  if (p.symbol != null && (typeof p.symbol !== 'string' || !SYMBOL_RE.test(p.symbol))) {
    throw new Error(tr('transfer.err.dataHeaderSymbol'));
  }
  for (const field of ['bars', 'bytes', 'importedBytes']) {
    if (p[field] != null && (!Number.isSafeInteger(p[field]) || p[field] < 0)) {
      throw new Error(tr('transfer.err.dataHeaderProfileField', { id: p.id, field }));
    }
  }
  for (const field of ['first', 'last']) {
    if (p[field] != null && !Number.isFinite(p[field])) throw new Error(tr('transfer.err.dataHeaderProfileField', { id: p.id, field }));
  }
  if (p.priceScale != null && (!Number.isSafeInteger(p.priceScale) || p.priceScale <= 0)) throw new Error(tr('transfer.err.dataHeaderPriceScale'));
  if (p.recordBytes != null && p.recordBytes !== 28) throw new Error(tr('transfer.err.dataHeaderRecordBytes'));
}

const pad = (n) => String(n).padStart(2, '0');
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function txAll(store, mode) {
  return openDB().then(db => db.transaction(store, mode).objectStore(store));
}
const reqp = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

/* ------------------------------------------------ 配置 */

export async function exportConfig() {
  const os = await txAll('kv', 'readonly');
  const keys = (await reqp(os.getAllKeys())).filter(k => !SKIP_KV.has(k) && !String(k).startsWith('ticks:'));
  const out = {};
  for (const k of keys) out[k] = await reqp(os.get(k));
  const payload = {
    app: CFG_APP, type: 'config', version: 1,
    exportedAt: new Date().toISOString(),
    appVersion: (document.querySelector('meta[name="app-version"]')?.content || ''),
    keys: keys.length,
    kv: out
  };
  const text = JSON.stringify(payload);
  return {
    blob: new Blob([text], { type: 'application/json' }),
    name: `trader-train-config-${stamp()}.json`,
    keys: keys.length,
    bytes: new Blob([text]).size
  };
}

export async function importConfig(file) {
  const text = await file.text();
  let obj = null;
  try { obj = JSON.parse(text); } catch { throw new Error(tr('transfer.err.invalidJson')); }
  if (obj?.app !== CFG_APP || obj?.type !== 'config' || !obj.kv ||
      typeof obj.kv !== 'object' || Array.isArray(obj.kv)) {
    throw new Error(tr('transfer.err.notConfig'));
  }
  const entries = [];
  const skipped = [];
  let bytes = 0;
  for (const [k, raw] of Object.entries(obj.kv)) {
    if (SKIP_KV.has(k) || !configKeyAllowed(k)) { skipped.push(k); continue; }
    const v = validateConfigValue(k, raw);
    entries.push([k, v]);
    bytes += JSON.stringify(v ?? null).length;
  }
  const archives = entries.find(([key]) => key === 'bt:runs')?.[1];
  const detailEntries = entries.filter(([key]) => key.startsWith(BT_DETAIL_PREFIX));
  if (detailEntries.length && !archives) throw new Error(tr('transfer.err.detailsWithoutIndex'));
  if (archives) {
    const records = validateArchiveIndex(archives);
    const detailIds = new Set(detailEntries.map(([key]) => key.slice(BT_DETAIL_PREFIX.length)));
    const byId = new Map(records.map(record => [record.id, record]));
    for (const id of detailIds) {
      if (!byId.has(id)) throw new Error(tr('transfer.err.detailMissingIndex', { id }));
      if (byId.get(id).hasDetail === false) throw new Error(tr('transfer.err.configIndexDetailMismatch'));
    }
    for (const record of records) {
      if (record.hasDetail === true && !detailIds.has(record.id))
        throw new Error(tr('transfer.err.configMissingDetails'));
    }
  }
  let backedUpAt = null;
  await kvTransaction(async kv => {
    const previous = {};
    const created = [];
    for (const [k] of entries) {
      const old = await kv.get(k);
      if (old === undefined) created.push(k);
      else previous[k] = old;
    }
    const staleDetails = archives ? (await kv.keys()).filter(k => typeof k === 'string' &&
      k.startsWith(BT_DETAIL_PREFIX) && !entries.some(([key]) => key === k)) : [];
    for (const key of staleDetails) {
      const old = await kv.get(key);
      if (old !== undefined) previous[key] = old;
    }
    backedUpAt = new Date().toISOString();
    await kv.set(CONFIG_BACKUP_KEY, {
      app: CFG_APP, type: 'config-backup', version: 1, at: backedUpAt, kv: previous, created
    });
    for (const [k, v] of entries) await kv.set(k, v);
    for (const key of staleDetails) await kv.remove(key);
  });
  return { keys: entries.length, bytes, exportedAt: obj.exportedAt || null, skipped, backupKey: CONFIG_BACKUP_KEY, backedUpAt };

}

/** 最近一次配置导入前的旧配置快照（无则 null）。 */
export async function loadConfigBackup() {
  try { return (await kvGet(CONFIG_BACKUP_KEY)) || null; } catch { return null; }
}

/** 按最近一次配置导入的备份事务性恢复旧配置（含被清理的旧回测明细）。 */
export async function restoreConfigBackup() {
  const backup = await kvGet(CONFIG_BACKUP_KEY);
  if (!backup || backup.app !== CFG_APP || backup.type !== 'config-backup' ||
      !backup.kv || typeof backup.kv !== 'object' || Array.isArray(backup.kv)) {
    throw new Error(tr('transfer.err.noConfigBackup'));
  }
  const created = Array.isArray(backup.created)
    ? backup.created.filter(key => typeof key === 'string' && configKeyAllowed(key)) : [];
  await kvTransaction(async kv => {
    for (const key of created) await kv.remove(key);
    for (const [key, value] of Object.entries(backup.kv)) {
      if (!configKeyAllowed(key)) continue;
      await kv.set(key, value);
    }
  });
  return { keys: Object.keys(backup.kv).length, removed: created.length, at: backup.at || null };
}

/* ------------------------------------------------ 行情 */

export async function exportData(onProgress = () => {}, opts = {}) {
  const all = await getProfiles();
  const only = Array.isArray(opts.only) && opts.only.length ? new Set(opts.only) : null;
  const profiles = only ? all.filter(p => only.has(p.id)) : all;
  await new Promise(r => setTimeout(r, 0));   // 让刚写入的分片事务先提交（冷启动会漏读）

  const items = [];                            // { key, buf }
  const outProfiles = [];
  let total = 0;
  const progress = (pct, chunk, chunks) => onProgress({ done: total * pct / 100, total, pct, chunk, chunks });

  for (const p of profiles) {
    const prof = JSON.parse(JSON.stringify(p));          // 包头里的清单会被改写（并入实时段）
    const byYear = new Map();
    const storedKeys = await listChunkKeys(p.id);
    // Only published descriptors belong in a package; abandoned staging/older
    // versions may still exist under the same profile prefix.
    const selected = new Set();
    for (const ch of prof.chunks || []) {
      if (ch.key) { selected.add(ch.key); continue; }
      const legacy = chunkKey(p.id, ch.year);
      const candidates = storedKeys.filter(k => k.endsWith('/' + ch.year));
      const key = storedKeys.includes(legacy) ? legacy : candidates.length === 1 ? candidates[0] : null;
      if (key) { ch.key = key; selected.add(key); }
      else throw new Error(tr('transfer.err.yearChunkMissing', { id: p.id, year: ch.year }));
    }
    for (const key of selected) {
      if (!storedKeys.includes(key)) throw new Error(tr('transfer.err.chunkMissing', { id: p.id, key }));
    }
    for (const key of storedKeys) {
      if (!selected.has(key)) continue;
      const buf = await getChunk(key);
      if (!buf || !buf.byteLength) throw new Error(tr('transfer.err.chunkMissing', { id: p.id, key }));
      const m = String(key).match(/(\d{4})$/);
      const year = m ? m[1] : String(key);
      byYear.set(year, { key, buf });
      items.push({ key, buf });
      total += buf.byteLength;
    }

    // 实时分片（store 'live'）并进对应年份分片：同 ts 以历史为准
    const days = await liveDays(p.id);
    if (days.length) {
      const liveByYear = new Map();
      for (const d of days) {
        const y = d.date.slice(0, 4);
        const bars = await readLiveRange(p.id, d.first, d.last);
        if (!bars.length) continue;
        if (!liveByYear.has(y)) liveByYear.set(y, []);
        liveByYear.get(y).push(...bars);
      }
      for (const [y, liveBars] of liveByYear) {
        const cur = byYear.get(y);
        const histBars = cur ? decodeBars(cur.buf) : [];
        const seen = new Set(histBars.map(b => b.timestamp));
        const extra = liveBars.filter(b => !seen.has(b.timestamp));
        if (!extra.length) continue;
        const merged = histBars.concat(extra).sort((a, b) => a.timestamp - b.timestamp);
        const nb = encodeBars(merged);
        if (cur) {
          const idx = items.findIndex(i => i.key === cur.key);
          if (idx >= 0) { total += nb.byteLength - items[idx].buf.byteLength; items[idx].buf = nb; }
          cur.buf = nb;
        } else {
          const key = chunkKey(p.id, Number(y));
          items.push({ key, buf: nb });
          total += nb.byteLength;
        }
        const ch = {
          year: Number(y), key: cur ? cur.key : chunkKey(p.id, Number(y)),   // 读路径靠 key 取分片
          bytes: nb.byteLength, bars: merged.length,
          first: merged[0].timestamp, last: merged[merged.length - 1].timestamp
        };
        prof.chunks = (prof.chunks || []).filter(c => String(c.year) !== y)
          .concat([ch]).sort((a, b) => a.year - b.year);
      }
      prof.liveMerged = days.length;
    }

    if (prof.chunks && prof.chunks.length) {                // 重算汇总，避免“数据截至”停在旧值
      prof.bytes = prof.chunks.reduce((s2, c) => s2 + (c.bytes || 0), 0);
      prof.bars = prof.chunks.reduce((s2, c) => s2 + (c.bars || 0), 0);
      const firsts = prof.chunks.map(c => c.first).filter(v => v != null);
      const lasts = prof.chunks.map(c => c.last).filter(v => v != null);
      if (firsts.length) prof.first = Math.min(...firsts);
      if (lasts.length) prof.last = Math.max(...lasts);
    }
    delete prof.live;                                       // 已并入，清单里不再保留实时摘要
    outProfiles.push(prof);
  }

  if (total > MAX_PACK) {
    throw new Error(tr('transfer.err.packageTooLarge', { mb: (total / 1048576).toFixed(0), max: Math.round(MAX_PACK / 1048576) }));
  }

  const header = {
    app: CFG_APP, type: 'data', version: 2,               // v2：实时段已并入年份分片
    exportedAt: new Date().toISOString(),
    profiles: outProfiles,
    chunks: items.map(i => ({ key: i.key, bytes: i.buf.byteLength }))
  };
  const hbytes = new TextEncoder().encode(JSON.stringify(header));
  const parts = [MAGIC, new Uint8Array(new Uint32Array([hbytes.length]).buffer), hbytes];

  let done = 0, i = 0;
  for (const it of items) {
    const bytes = it.buf.byteLength;
    parts.push(it.buf instanceof ArrayBuffer ? it.buf : new Uint8Array(it.buf.buffer, it.buf.byteOffset, it.buf.byteLength));
    done += bytes; i++;
    progress(total ? Math.round(done / total * 100) : 100, i, items.length);
    if (i % 8 === 0) await new Promise(r => setTimeout(r, 0));
  }
  const blob = new Blob(parts, { type: 'application/octet-stream' });
  return {
    blob, name: `trader-train-data-${stamp()}.ttdata`,
    profiles: outProfiles.length, chunks: items.length, bytes: blob.size,
    chunkKeys: items.map(x => x.key),
    profileIds: outProfiles.map(x => x.id),
    mergedLiveDays: outProfiles.reduce((s2, x) => s2 + (x.liveMerged || 0), 0)
  };
}

/** 只读文件头（用于导入前显示“这个包里有什么”） */
export async function peekData(file) {
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const magic = new TextDecoder().decode(head);
  if (magic !== MAGIC) throw new Error(tr('transfer.err.notDataPackage'));
  const lenBuf = await file.slice(8, 12).arrayBuffer();
  const hlen = new DataView(lenBuf).getUint32(0, true);
  const hbuf = await file.slice(12, 12 + hlen).arrayBuffer();
  const header = JSON.parse(new TextDecoder().decode(hbuf));
  if (header?.type !== 'data') throw new Error(tr('transfer.err.dataHeaderType'));
  return { header, headerBytes: hlen, payloadOffset: 12 + hlen };
}

export function importData(file, onProgress = () => {}) {
  return withProfileWriteLock(() => importDataUnlocked(file, onProgress));
}

async function importDataUnlocked(file, onProgress) {
  const { header, payloadOffset } = await peekData(file);
  const chunks = header.chunks || [];
  const profiles = header.profiles || [];
  if (!Array.isArray(chunks) || !Array.isArray(profiles) ||
      profiles.some(p => !p || !Array.isArray(p.chunks)) ||
      new Set(profiles.map(p => p.id)).size !== profiles.length ||
      chunks.some(c => !c || typeof c.key !== 'string' || !c.key || !Number.isSafeInteger(c.bytes) || c.bytes <= 0) ||
      new Set(chunks.map(c => c.key)).size !== chunks.length) {
    throw new Error(tr('transfer.err.dataHeaderManifest'));
  }
  for (const p of profiles) validateProfileDescriptor(p);
  for (const ch of profiles.flatMap(p => p.chunks)) {
    if (!ch || typeof ch !== 'object' || Array.isArray(ch)) throw new Error(tr('transfer.err.chunkDesc'));
    if (ch.key != null && (typeof ch.key !== 'string' || !ch.key || ch.key.length > 256)) {
      throw new Error(tr('transfer.err.chunkKey'));
    }
    if (ch.bars != null && (!Number.isSafeInteger(ch.bars) || ch.bars < 0)) throw new Error(tr('transfer.err.chunkBars'));
    if (ch.bytes != null && (!Number.isSafeInteger(ch.bytes) || ch.bytes < 0)) throw new Error(tr('transfer.err.chunkBytes'));
    if (ch.first != null && !Number.isFinite(ch.first)) throw new Error(tr('transfer.err.chunkFirst'));
    if (ch.last != null && !Number.isFinite(ch.last)) throw new Error(tr('transfer.err.chunkLast'));
  }
  const total = chunks.reduce((s, c) => s + c.bytes, 0);
  if (total > MAX_PACK) throw new Error(tr('transfer.err.packageLimit'));

  // Older packages omit descriptor.key. In that case resolve the year under the
  // owning profile's legacy prefix; do not assume every package chunk is live.
  const refs = new Map();
  const stagedProfiles = profiles.map(p => ({ ...p, chunks: p.chunks.map(ch => {
    const candidate = ch.key || chunkKey(p.id, ch.year);
    let source = chunks.find(c => c.key === candidate);
    if (!source && !ch.key) {
      const matches = chunks.filter(c => (c.key.startsWith(p.id + '/') || c.key.startsWith(p.id + '@'))
        && c.key.endsWith('/' + ch.year));
      if (matches.length === 1) source = matches[0];
    }
    if (!source || refs.has(source.key) || !Number.isInteger(Number(ch.year))) throw new Error(tr('transfer.err.chunkRef'));
    refs.set(source.key, { id: p.id, year: ch.year });
    return { ...ch, key: source.key };
  }) }));
  if (refs.size !== chunks.length) throw new Error(tr('transfer.err.orphanChunks'));

  // Never write the package's original keys: they may already contain live data.
  // A private namespace is published only after all payloads have landed.
  const stagedNames = chunks.map(c => `${refs.get(c.key).id}/${refs.get(c.key).year}`);
  if (new Set(stagedNames).size !== chunks.length) throw new Error(tr('transfer.err.duplicateYearChunks'));
  const ids = stagedProfiles.map(p => p.id);
  // A CSV/append writer can have an unpublished staged key under the same ID.
  // Only keys in the previously published profile, plus our own transfer
  // namespace (serialized by Web Locks), may be collected after publication.
  const before = await getProfiles();
  const publishedOldKeys = new Set(before.filter(p => ids.includes(p.id))
    .flatMap(p => (p.chunks || []).map(ch => ch.key).filter(Boolean)));
  const existing = new Set(await listAllChunkKeys());
  let stagedKeys;
  do {
    const token = `transfer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    stagedKeys = chunks.map(c => chunkKey(refs.get(c.key).id, refs.get(c.key).year, token));
  } while (new Set(stagedKeys).size !== chunks.length || stagedKeys.some(k => existing.has(k)));
  const mapped = new Map(chunks.map((c, i) => [c.key, stagedKeys[i]]));
  for (const p of stagedProfiles) for (const ch of p.chunks) ch.key = mapped.get(ch.key);

  // 先把每段的偏移算好：write() 是惰性的，偏移不能依赖循环的瞬时状态
  const offsets = [];
  let off = payloadOffset;
  for (const c of chunks) {
    const end = off + (c.bytes || 0);
    if (end > file.size) throw new Error(tr('transfer.err.truncated', { bytes: end - file.size }));
    offsets.push([off, end]);
    off = end;
  }

  let done = 0;
  const plan = chunks.map((c, i) => ({
    year: refs.get(c.key).year,
    key: stagedKeys[i],
    describe: () => ({ bars: c.bars, first: c.first, last: c.last }),
    write: async () => {
      const buf = await file.slice(offsets[i][0], offsets[i][1]).arrayBuffer();
      done += c.bytes || 0;
      if ((i + 1) % 8 === 0) await new Promise(r => setTimeout(r, 0));   // 每 8 段让出一次主线程
      return buf;
    }
  }));

  // Publish all profiles together only after every staged chunk has landed.
  await withChunkWrite(plan, {
    onProgress: (i, n) => onProgress({ done, total, pct: total ? Math.round(done / total * 100) : 100, chunk: i, chunks: n })
  }, async () => {
    await saveProfilesBatch(stagedProfiles);
    return true;
  });

  // Cleanup only superseded published keys and abandoned .ttdata stages. A
  // concurrent CSV/append writer's unpublished key is never a GC candidate.
  // The final reference check still protects any keys now used by a profile.
  const obsolete = [...existing].filter(k => typeof k === 'string' &&
    ids.some(id => k.startsWith(id + '/') || k.startsWith(id + '@')) &&
    (publishedOldKeys.has(k) || ids.some(id => k.startsWith(id + '@transfer-'))));
  try {
    // Pending keys were previously published or created by a completed
    // .ttdata import, never by a CSV writer still staging its next profile.
    const pending = await kvGet(GC_PENDING_KEY);
    const candidates = [...new Set([...(Array.isArray(pending) ? pending : []), ...obsolete])]
      .filter(k => typeof k === 'string' && existing.has(k));
    if (candidates.length) {
      await kvSet(GC_PENDING_KEY, candidates);
      await reclaimUnreferencedChunks(candidates);
    }
    if (candidates.length || (Array.isArray(pending) && pending.length)) await kvDel(GC_PENDING_KEY);
  } catch (err) {
    console.warn(tr('transfer.warn.gcRetry'), err);
  }

  return {
    chunks: chunks.length, profiles: profiles.length, bytes: done,
    symbols: profiles.map(p => p.symbol).filter(Boolean)
  };
}

/* ------------------------------------------------ 下载 / 选择文件 小工具 */

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
}

export const fmtBytes = (n) => (n >= 1048576
  ? `${(n / 1048576).toFixed(1)} MB`
  : n >= 1024 ? `${(n / 1024).toFixed(0)} KB` : `${n} B`);
