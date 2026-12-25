// 在线升级：登录后检查 ECS 更新清单（服务端已验签），用户确认后下载、校验并重启安装。
// 便携版继续替换便携 EXE；安装版下载并运行同目录 Setup，安装后核对构建号，失败可按数据兼容性回退。
import { t } from './i18n.js';

const CHECK_API = '/api/update/check';
const DOWNLOAD_API = '/api/update/download';
const INSTALL_API = '/api/update/install';
const STATUS_API = '/api/update/status';
const RECOVER_API = '/api/update/recover';
const SKIP_KEY = 'tt-update-skipped-build';
let activeDialog = null;
const beforeUpdateHooks = [];

async function requestJson(path, options = {}) {
  const res = await fetch(path, { cache: 'no-store', ...options });
  let data = {};
  try { data = JSON.parse(await res.text()); } catch { data = {}; }
  if (!res.ok || !data.ok) {
    const err = new Error(data.message || t('updater.requestFailed', { status: res.status }));
    err.code = data.error;
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function checkForUpdate() {
  return requestJson(CHECK_API);
}

export async function downloadUpdate(expectedBuild = '') {
  const body = expectedBuild ? { expectedBuild } : {};
  return requestJson(DOWNLOAD_API, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

export async function installUpdate(expectedBuild = '') {
  const body = expectedBuild ? { expectedBuild } : {};
  return requestJson(INSTALL_API, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

export async function getUpdateStatus() {
  return requestJson(STATUS_API);
}

export async function recoverUpdate(action = 'rollback') {
  return requestJson(RECOVER_API, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action })
  });
}

/** 注册“更新前保存当前工作”的钩子；返回注销函数。 */
export function registerBeforeUpdate(hook) {
  if (typeof hook !== 'function') return () => {};
  beforeUpdateHooks.push(hook);
  return () => {
    const i = beforeUpdateHooks.indexOf(hook);
    if (i >= 0) beforeUpdateHooks.splice(i, 1);
  };
}

async function runBeforeUpdate() {
  for (const hook of [...beforeUpdateHooks]) {
    await hook();
  }
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

function notesMarkup(notes) {
  const list = Array.isArray(notes) ? notes : (notes ? [notes] : []);
  if (!list.length) return '';
  return `<ul class="upd-notes">${list.map(n => `<li>${escapeHtml(String(n))}</li>`).join('')}</ul>`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function kindLabel(latest, info) {
  const kind = latest.kind || info.currentKind || 'portable';
  const arch = latest.arch || info.currentArch || 'x64';
  return `${t(kind === 'setup' ? 'updater.kind.setup' : 'updater.kind.portable')} · ${arch}`;
}

function statusText(status) {
  if (!status || !status.phase) return '';
  if (status.phase === 'downloading') {
    const total = Number(status.total) || 0;
    const done = Number(status.downloaded) || 0;
    const pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0;
    return t('updater.downloadingProgress', { pct, done: formatSize(done), total: formatSize(total) });
  }
  if (status.phase === 'ready' || status.phase === 'staged') return t('updater.stage.ready');
  if (status.phase === 'installing') return t('updater.stage.installing');
  if (status.phase === 'rolling_back') return t('updater.stage.rolling_back');
  return '';
}

function showUpdateDialog(info) {
  const latest = info.latest || {};
  if (activeDialog) return activeDialog;
  const manual = info.updateMode === 'setup-manual' || latest.manual === true;
  const dlg = document.createElement('dialog');
  dlg.className = 'upd-dialog';
  dlg.innerHTML = `
    <div class="upd-body">
      <h2>${escapeHtml(t('updater.title'))}</h2>
      <p class="upd-version">${escapeHtml(t('updater.current', { version: info.currentVersion || '', build: info.currentBuild || '' }))}
        → ${escapeHtml(t('updater.next', { version: latest.version || '', build: latest.build || '' }))}</p>
      <p class="upd-meta">${escapeHtml(t('updater.type', { type: kindLabel(latest, info) }))} · ${escapeHtml(t('updater.size', { size: formatSize(latest.size) }))}${latest.publishedAt ? escapeHtml(t('updater.published', { time: latest.publishedAt })) : ''}</p>
      ${notesMarkup(latest.notes)}
      ${manual ? `<p class="upd-meta">${escapeHtml(t('updater.manual'))}</p>` : ''}
      ${latest.kind === 'setup' && latest.downloadUrl ? `<p class="upd-meta"><a href="${escapeHtml(latest.downloadUrl)}" target="_blank" rel="noopener">${escapeHtml(t('updater.manualLink'))}</a></p>` : ''}
      <p class="upd-status" role="status" hidden></p>
      <div class="upd-actions">
        <button type="button" class="upd-btn ghost" data-act="later">${escapeHtml(t('updater.later'))}</button>
        <button type="button" class="upd-btn primary" data-act="now">${escapeHtml(manual ? t('updater.downloadSetup') : t('updater.updateNow'))}</button>
      </div>
    </div>`;
  document.body.appendChild(dlg);
  activeDialog = dlg;
  const status = dlg.querySelector('.upd-status');
  const laterBtn = dlg.querySelector('[data-act="later"]');
  const nowBtn = dlg.querySelector('[data-act="now"]');
  const setStatus = (text, tone = '') => {
    status.textContent = text || '';
    status.className = 'upd-status' + (tone ? ' ' + tone : '');
    status.hidden = !text;
  };
  const close = () => {
    try { dlg.close(); } catch { /* 已关 */ }
    try { dlg.remove(); } catch { /* 已移除 */ }
    activeDialog = null;
  };
  laterBtn.addEventListener('click', () => {
    try { globalThis.sessionStorage.setItem(SKIP_KEY, latest.build || ''); } catch { /* 忽略 */ }
    close();
  });
  dlg.addEventListener('cancel', event => {
    event.preventDefault();
    laterBtn.click();
  });
  nowBtn.addEventListener('click', async () => {
    laterBtn.disabled = true;
    nowBtn.disabled = true;
    let timer = null;
    const stopPolling = () => { if (timer) { clearInterval(timer); timer = null; } };
    try {
      if (manual) {
        setStatus(t('updater.downloadingSetup', { size: formatSize(latest.size) }));
        const res = await downloadUpdate(latest.build || '');
        setStatus(t('updater.downloadedSetup', { path: res.path || res.file }), 'ok');
        laterBtn.disabled = false;
        nowBtn.disabled = false;
        return;
      }
      setStatus(t('updater.pausing'));
      await runBeforeUpdate();
      setStatus(t('updater.downloading', { size: formatSize(latest.size) }));
      timer = setInterval(async () => {
        try {
          const st = await getUpdateStatus();
          const text = statusText(st.status);
          if (text) setStatus(text);
        } catch { /* 下载结束后界面会继续 */ }
      }, 450);
      await downloadUpdate(latest.build || '');
      stopPolling();
      setStatus(t('updater.verifying'));
      await installUpdate(latest.build || '');
      setStatus(t('updater.installing'), 'ok');
    } catch (e) {
      stopPolling();
      let message = e.message || String(e);
      try {
        const st = await getUpdateStatus();
        const last = st.lastUpdate || {};
        if (last.message && last.message !== message) {
          message = t('updater.errorWithLog', {
            message,
            last: last.message,
            log: last.logPath ? t('updater.errorLog', { path: last.logPath }) : '',
          });
        }
      } catch { /* 忽略状态补充 */ }
      setStatus(message, 'error');
      laterBtn.disabled = false;
      nowBtn.disabled = false;
    }
  });
  dlg.showModal();
  return dlg;
}

/** 检查更新；有更新时弹窗让用户确认。interactive=true 用于“检查更新”按钮。 */
export async function promptUpdateIfAvailable({ interactive = false } = {}) {
  const info = await checkForUpdate();
  if (!interactive) {
    if (!info.supported || !info.updateAvailable || !info.latest) return info;
    try {
      if (globalThis.sessionStorage.getItem(SKIP_KEY) === (info.latest.build || '')) return info;
    } catch { /* 忽略 */ }
    showUpdateDialog(info);
    return info;
  }
  if (!info.supported) return info;
  if (!info.updateAvailable) return info;
  showUpdateDialog(info);
  return info;
}
