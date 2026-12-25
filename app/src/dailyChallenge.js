import { t as tr } from './i18n.js';
// 每日挑战题面：服务端下发 + 本地校验（内置标准快照 / 分片 sha256 / 覆盖区间）。
// 不缓存、不回退：连不上服务端或校验失败时每日挑战不可用。
import { getChunk, kvGet, kvTransaction } from './db.js';

export const DAILY_QUESTION_API = '/api/cloud/daily-question';
export const DAILY_STATUS_API = '/api/cloud/daily-status';
export const DAILY_START_API = '/api/cloud/daily-start';
export const SNAPSHOT_SYMBOLS = ['ES', 'NQ', 'GC'];

function toHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (const b of arr) out += b.toString(16).padStart(2, '0');
  return out;
}

async function defaultDigest(data) {
  if (!globalThis.crypto?.subtle) throw new Error(tr('daily.err.noSubtle'));
  const input = data instanceof ArrayBuffer ? data : new Uint8Array(data).buffer;
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', input));
}

async function sha256Hex(data, digestImpl = defaultDigest) {
  const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
  return toHex(await digestImpl(bytes));
}

/** 与服务端 build_daily_calendar.py 相同的快照标识算法。 */
export async function canonicalSnapshotId(manifest, { digestImpl } = {}) {
  const profiles = new Map((manifest?.profiles || []).map(p => [p.id, p]));
  const lines = [];
  for (const symbol of SNAPSHOT_SYMBOLS) {
    const p = profiles.get(`${symbol}-1m`);
    if (!p) continue;
    const chunks = [...(p.chunks || [])].sort((a, b) => Number(a.year) - Number(b.year));
    for (const ch of chunks) lines.push(`${symbol}:${ch.year}:${ch.sha256}`);
  }
  return sha256Hex(lines.join('\n'), digestImpl);
}

export async function fetchDailyQuestion({ fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error(tr('daily.err.noFetch'));
  let res;
  try {
    res = await fetchImpl(DAILY_QUESTION_API, { cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch {
    throw new Error(tr('daily.err.questionOffline'));
  }
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data?.ok || !data.question) {
    const err = new Error(data?.message || tr('daily.err.questionHttp', { status: res.status }));
    err.code = data?.error;
    throw err;
  }
  return data.question;
}

export async function fetchDailyStatus({ fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error(tr('daily.err.noFetch'));
  let res;
  try {
    res = await fetchImpl(DAILY_STATUS_API, { cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch {
    throw new Error(tr('daily.err.statusOffline'));
  }
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.message || tr('daily.err.statusHttp', { status: res.status }));
    err.code = data?.error;
    throw err;
  }
  return data;
}

export async function claimDailyAttempt({ attemptId, issueDay, questionVersion, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error(tr('daily.err.noFetch'));
  let res;
  try {
    res = await fetchImpl(DAILY_START_API, { method: 'POST', cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ attemptId, issueDay, questionVersion }) });
  } catch {
    throw new Error(tr('daily.err.startOffline'));
  }
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.message || tr('daily.err.startHttp', { status: res.status }));
    err.code = data?.error;
    throw err;
  }
  return data;
}

const runKey = (sid, issueDay) => `challenge:daily:${sid}:${issueDay}`;

export function getDailyRun(sid, issueDay) {
  return sid ? kvGet(runKey(sid, issueDay)) : Promise.resolve(null);
}

export function prepareDailyRun(sid, challenge) {
  const key = runKey(sid, challenge.issueDay);
  return kvTransaction(async tx => {
    const existing = await tx.get(key);
    if (existing?.questionVersion === challenge.questionVersion) return existing;
    const run = { attemptId: crypto.randomUUID(), issueDay: challenge.issueDay, questionVersion: challenge.questionVersion,
      cursor: challenge.startTs, account: null };
    await tx.set(key, run);
    return run;
  });
}

export function saveDailyRun(sid, run) {
  return kvTransaction(tx => tx.set(runKey(sid, run.issueDay), run));
}

export async function acquireDailyRun(sid, issueDay) {
  if (!navigator.locks?.request) throw new Error(tr('daily.err.noLocks'));
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let acquired;
  const ready = new Promise(resolve => { acquired = resolve; });
  const request = navigator.locks.request(runKey(sid, issueDay), { ifAvailable: true }, async lock => {
    acquired(!!lock);
    if (lock) await held;
  });
  if (!await Promise.race([ready, request.then(() => false)])) throw new Error(tr('daily.err.otherWindow'));
  return () => { release(); return request; };
}

function assertQuestionShape(q) {
  if (!q || typeof q !== 'object') throw new Error(tr('daily.err.badShape'));
  if (typeof q.symbol !== 'string' || !SNAPSHOT_SYMBOLS.includes(q.symbol)) throw new Error(tr('daily.err.badSymbol'));
  if (q.profileId !== `${q.symbol}-1m`) throw new Error(tr('daily.err.badProfileId'));
  for (const k of ['startTs', 'endTs']) {
    if (!Number.isFinite(q[k])) throw new Error(tr('daily.err.badRange'));
  }
  if (!(q.endTs > q.startTs)) throw new Error(tr('daily.err.badRange'));
  if (!Number.isFinite(q.openMin) || !Number.isFinite(q.closeMin) || q.closeMin <= q.openMin) {
    throw new Error(tr('daily.err.badSession'));
  }
  if (typeof q.issueDay !== 'string' || typeof q.tradeDay !== 'string') throw new Error(tr('daily.err.badDate'));
  if (typeof q.year !== 'string' || !/^\d{4}$/.test(q.year)) throw new Error(tr('daily.err.badYear'));
  if (typeof q.dataSha !== 'string' || !/^[0-9a-f]{64}$/i.test(q.dataSha)) throw new Error(tr('daily.err.badDataSha'));
  if (typeof q.snapshotId !== 'string' || !/^[0-9a-f]{64}$/i.test(q.snapshotId)) throw new Error(tr('daily.err.badSnapshot'));
}

/**
 * 校验服务端题面并匹配本地档案。
 * 校验项：快照标识 == 本地内置清单；本地档案覆盖题面区间；该年份分片 SHA-256 == dataSha。
 */
export async function validateDailyQuestion(question, {
  manifest, profiles, issueDay = null, getChunkImpl = getChunk, digestImpl,
} = {}) {
  assertQuestionShape(question);
  if (issueDay && question.issueDay !== issueDay) throw new Error(tr('daily.err.dateMismatch'));
  if (!manifest?.profiles?.length) throw new Error(tr('daily.err.missingManifest'));
  const localSnapshot = await canonicalSnapshotId(manifest, { digestImpl });
  if (localSnapshot !== String(question.snapshotId).toLowerCase()) {
    throw new Error(tr('daily.err.snapshotMismatch'));
  }
  const profile = (profiles || []).find(p => p.id === question.profileId);
  if (!profile) throw new Error(tr('daily.err.missingSymbol', { symbol: question.symbol }));
  if (profile.symbol !== question.symbol) throw new Error(tr('daily.err.symbolMismatch'));
  if (!(profile.first <= question.startTs) || !(profile.last >= question.endTs)) {
    throw new Error(tr('daily.err.rangeMissing', { symbol: question.symbol, day: question.tradeDay }));
  }
  const chunk = (profile.chunks || []).find(ch => String(ch.year) === String(question.year));
  if (!chunk?.key) throw new Error(tr('daily.err.missingChunk', { symbol: question.symbol, year: question.year }));
  const buf = await getChunkImpl(chunk.key);
  if (!buf) throw new Error(tr('daily.err.chunkNotFound', { symbol: question.symbol, year: question.year }));
  const digest = await sha256Hex(new Uint8Array(buf), digestImpl);
  if (digest !== String(question.dataSha).toLowerCase()) {
    throw new Error(tr('daily.err.dataMismatch', { symbol: question.symbol, year: question.year }));
  }
  const challenge = {
    day: question.tradeDay,
    symbol: question.symbol,
    startTs: question.startTs,
    endTs: question.endTs,
    openMin: question.openMin,
    closeMin: question.closeMin,
    issueDay: question.issueDay,
    questionVersion: question.questionVersion,
    year: question.year,
    dataSha: question.dataSha,
    snapshotId: question.snapshotId,
  };
  return { profile, challenge, question };
}

/** 一步完成：实时拉取题面 + 本地校验。 */
export async function prepareDailyChallenge(opts = {}) {
  const question = await fetchDailyQuestion(opts);
  return validateDailyQuestion(question, opts);
}
