// 因子实验历史：存 IndexedDB kv（键 factor:history），最多保留 30 条。
// 所有读改写都在同一个 IndexedDB 事务里完成，避免多标签页并发保存/删除互相覆盖。
import { kvGet, kvTransaction } from './db.js';
import { FACTOR_STORE_SCHEMA_VERSION } from './factorVersion.js';

export const FACTOR_HISTORY_KEY = 'factor:history';
const MAX_HISTORY = 30;

export function sanitizeFactorHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(item => item && typeof item === 'object' && !Array.isArray(item))
    .filter(item => typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 128)
    .slice(0, MAX_HISTORY);
}

export async function loadFactorHistory() {
  try {
    return sanitizeFactorHistory(await kvGet(FACTOR_HISTORY_KEY));
  } catch {
    return [];
  }
}

async function mutateHistory(mutator) {
  return kvTransaction(async kv => {
    const current = sanitizeFactorHistory(await kv.get(FACTOR_HISTORY_KEY));
    const next = sanitizeFactorHistory(mutator(current));
    await kv.set(FACTOR_HISTORY_KEY, next);
    return next;
  });
}

export async function saveFactorExperiment(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('实验记录无效');
  const id = typeof record.id === 'string' && record.id ? record.id : `exp-${Date.now().toString(36)}`;
  const item = { schemaVersion: FACTOR_STORE_SCHEMA_VERSION, ...record, id };
  return mutateHistory(list => [item, ...list.filter(old => old.id !== id)].slice(0, MAX_HISTORY));
}

export async function updateFactorExperiment(id, updater) {
  if (typeof id !== 'string' || !id) throw new Error('实验 ID 无效');
  if (typeof updater !== 'function') throw new Error('实验更新器无效');
  return mutateHistory(list => list.map(item => (item.id === id ? (updater(item) || item) : item)));
}

export async function deleteFactorExperiment(id) {
  if (typeof id !== 'string' || !id) throw new Error('实验 ID 无效');
  return mutateHistory(list => list.filter(item => item.id !== id));
}

export async function clearFactorHistory() {
  return mutateHistory(() => []);
}
