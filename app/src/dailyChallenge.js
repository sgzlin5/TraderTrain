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
  if (!globalThis.crypto?.subtle) throw new Error('当前环境不支持 SHA-256 校验');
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
  if (typeof fetchImpl !== 'function') throw new Error('当前环境无法访问认证服务器');
  let res;
  try {
    res = await fetchImpl(DAILY_QUESTION_API, { cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch {
    throw new Error('无法连接服务器获取今日题目，请检查网络后重试');
  }
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data?.ok || !data.question) {
    const err = new Error(data?.message || `获取今日题目失败（HTTP ${res.status}）`);
    err.code = data?.error;
    throw err;
  }
  return data.question;
}

export async function fetchDailyStatus({ fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境无法访问认证服务器');
  let res;
  try {
    res = await fetchImpl(DAILY_STATUS_API, { cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch {
    throw new Error('无法连接服务器查询今日挑战状态');
  }
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.message || `查询今日挑战状态失败（HTTP ${res.status}）`);
    err.code = data?.error;
    throw err;
  }
  return data;
}

export async function claimDailyAttempt({ attemptId, issueDay, questionVersion, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境无法访问认证服务器');
  let res;
  try {
    res = await fetchImpl(DAILY_START_API, { method: 'POST', cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ attemptId, issueDay, questionVersion }) });
  } catch {
    throw new Error('无法连接服务器开始今日挑战，请检查网络后重试');
  }
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.message || `开始今日挑战失败（HTTP ${res.status}）`);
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
  if (!navigator.locks?.request) throw new Error('当前浏览器不支持每日挑战所需的会话锁');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let acquired;
  const ready = new Promise(resolve => { acquired = resolve; });
  const request = navigator.locks.request(runKey(sid, issueDay), { ifAvailable: true }, async lock => {
    acquired(!!lock);
    if (lock) await held;
  });
  if (!await Promise.race([ready, request.then(() => false)])) throw new Error('每日挑战正在其他窗口进行');
  return () => { release(); return request; };
}

function assertQuestionShape(q) {
  if (!q || typeof q !== 'object') throw new Error('服务端题面格式不正确');
  if (typeof q.symbol !== 'string' || !SNAPSHOT_SYMBOLS.includes(q.symbol)) throw new Error('题面品种不在标准范围内');
  if (q.profileId !== `${q.symbol}-1m`) throw new Error('题面档案标识不正确');
  for (const k of ['startTs', 'endTs']) {
    if (!Number.isFinite(q[k])) throw new Error('题面时间范围不正确');
  }
  if (!(q.endTs > q.startTs)) throw new Error('题面时间范围不正确');
  if (!Number.isFinite(q.openMin) || !Number.isFinite(q.closeMin) || q.closeMin <= q.openMin) {
    throw new Error('题面交易时段不正确');
  }
  if (typeof q.issueDay !== 'string' || typeof q.tradeDay !== 'string') throw new Error('题面日期不正确');
  if (typeof q.year !== 'string' || !/^\d{4}$/.test(q.year)) throw new Error('题面年份不正确');
  if (typeof q.dataSha !== 'string' || !/^[0-9a-f]{64}$/i.test(q.dataSha)) throw new Error('题面数据校验和格式不正确');
  if (typeof q.snapshotId !== 'string' || !/^[0-9a-f]{64}$/i.test(q.snapshotId)) throw new Error('题面快照标识格式不正确');
}

/**
 * 校验服务端题面并匹配本地档案。
 * 校验项：快照标识 == 本地内置清单；本地档案覆盖题面区间；该年份分片 SHA-256 == dataSha。
 */
export async function validateDailyQuestion(question, {
  manifest, profiles, issueDay = null, getChunkImpl = getChunk, digestImpl,
} = {}) {
  assertQuestionShape(question);
  if (issueDay && question.issueDay !== issueDay) throw new Error('服务端题目日期与本地不一致，请检查系统时间');
  if (!manifest?.profiles?.length) throw new Error('缺少本地内置行情清单（data/manifest.json），无法校验每日题');
  const localSnapshot = await canonicalSnapshotId(manifest, { digestImpl });
  if (localSnapshot !== String(question.snapshotId).toLowerCase()) {
    throw new Error('本地内置行情快照与服务端不一致，无法参加每日挑战');
  }
  const profile = (profiles || []).find(p => p.id === question.profileId);
  if (!profile) throw new Error(`本地缺少 ${question.symbol} 标准行情，请先在数据页导入内置行情`);
  if (profile.symbol !== question.symbol) throw new Error('本地行情品种与服务端题面不一致');
  if (!(profile.first <= question.startTs) || !(profile.last >= question.endTs)) {
    throw new Error(`本地 ${question.symbol} 行情未覆盖题面时段（${question.tradeDay}）`);
  }
  const chunk = (profile.chunks || []).find(ch => String(ch.year) === String(question.year));
  if (!chunk?.key) throw new Error(`本地缺少 ${question.symbol} ${question.year} 年行情分片`);
  const buf = await getChunkImpl(chunk.key);
  if (!buf) throw new Error(`本地 ${question.symbol} ${question.year} 年行情分片未找到，请重新导入`);
  const digest = await sha256Hex(new Uint8Array(buf), digestImpl);
  if (digest !== String(question.dataSha).toLowerCase()) {
    throw new Error(`本地 ${question.symbol} ${question.year} 年行情与服务端题面不一致，无法参加每日挑战`);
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
