import { t as tr } from './i18n.js';
// 本机授权模式：在线账号租约（kid=s1）或纯离线本地模式（发码机 kid=k1）。
let cached = null;
let pending = null;

export function isOfflineStatus(status) {
  return !!(status && (status.offline === true || status.mode === 'offline' ||
    (status.licensed && String(status.license?.kid || '') === 'k1')));
}

export function clearLicenseStatusCache() {
  cached = null;
  pending = null;
}

export async function fetchLicenseStatus({ force = false } = {}) {
  if (!force && cached) return cached;
  if (!force && pending) return pending;
  pending = fetch('/api/license/status', { cache: 'no-store' }).then(async res => {
    let data = {};
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok || !data.ok) throw new Error(data.message || tr('license.err.statusFailed', { status: res.status }));
    cached = data;
    return data;
  }).finally(() => { pending = null; });
  return pending;
}
