// 在线升级：登录后检查 ECS 更新清单（服务端已验签），用户确认后下载、校验并重启安装。
const CHECK_API = '/api/update/check';
const DOWNLOAD_API = '/api/update/download';
const INSTALL_API = '/api/update/install';
const SKIP_KEY = 'tt-update-skipped-build';
let activeDialog = null;

async function requestJson(path, options = {}) {
  const res = await fetch(path, { cache: 'no-store', ...options });
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data.ok) {
    const err = new Error(data.message || `请求失败（HTTP ${res.status}）`);
    err.code = data.error;
    throw err;
  }
  return data;
}

export async function checkForUpdate() {
  return requestJson(CHECK_API);
}

export async function downloadUpdate() {
  return requestJson(DOWNLOAD_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
}

export async function installUpdate() {
  return requestJson(INSTALL_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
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
  return text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function showUpdateDialog(info) {
  const latest = info.latest || {};
  if (activeDialog) return activeDialog;
  const dlg = document.createElement('dialog');
  dlg.className = 'upd-dialog';
  dlg.innerHTML = `
    <div class="upd-body">
      <h2>发现新版本</h2>
      <p class="upd-version">当前：${escapeHtml(info.currentVersion || '')} · ${escapeHtml(info.currentBuild || '')}
        → 新版本：${escapeHtml(latest.version || '')} · ${escapeHtml(latest.build || '')}</p>
      <p class="upd-meta">更新包大小：${formatSize(latest.size)}${latest.publishedAt ? ` · 发布时间：${escapeHtml(latest.publishedAt)}` : ''}</p>
      ${notesMarkup(latest.notes)}
      <p class="upd-status" role="status" hidden></p>
      <div class="upd-actions">
        <button type="button" class="upd-btn ghost" data-act="later">稍后</button>
        <button type="button" class="upd-btn primary" data-act="now">立即更新</button>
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
    try {
      setStatus(`正在下载更新（${formatSize(latest.size)}）…`);
      await downloadUpdate();
      setStatus('下载完成，正在安装并重启应用…');
      await installUpdate();
      setStatus('正在重启应用，请稍候…', 'ok');
    } catch (e) {
      setStatus(e.message || String(e), 'error');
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
