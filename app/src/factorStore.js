// 因子实验历史：存 IndexedDB kv（键 factor:history），最多保留 30 条。
import { kvGet, kvSet } from './db.js';

export const FACTOR_HISTORY_KEY = 'factor:history';
const MAX_HISTORY = 30;

export async function loadFactorHistory() {
  try {
    const raw = await kvGet(FACTOR_HISTORY_KEY);
    return Array.isArray(raw) ? raw.filter(item => item && typeof item === 'object') : [];
  } catch {
    return [];
  }
}

export async function saveFactorExperiment(record) {
  if (!record || typeof record !== 'object') return [];
  const list = await loadFactorHistory();
  const id = record.id || `exp-${Date.now().toString(36)}`;
  const item = { ...record, id };
  const next = [item, ...list.filter(old => old.id !== id)].slice(0, MAX_HISTORY);
  try { await kvSet(FACTOR_HISTORY_KEY, next); } catch {}
  return next;
}

export async function deleteFactorExperiment(id) {
  const list = await loadFactorHistory();
  const next = list.filter(item => item.id !== id);
  try { await kvSet(FACTOR_HISTORY_KEY, next); } catch {}
  return next;
}

export async function clearFactorHistory() {
  try { await kvSet(FACTOR_HISTORY_KEY, []); } catch {}
  return [];
}
