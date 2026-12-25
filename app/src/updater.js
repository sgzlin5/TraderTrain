// 在线升级：登录后检查 ECS 更新清单（服务端已验签），用户确认后下载、校验并重启安装。
// 便携版继续替换便携 EXE；安装版下载并运行同目录 Setup，安装后核对构建号，失败可按数据兼容性回退。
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
    const err = new Error(data.message || `请求失败（HTTP ${res.status}）`);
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
  return `${kind === 'setup' ? '安装版 Setup' : '便携版 EXE'} · ${arch}`;
}

function statusText(status) {
  if (!status || !status.phase) return '';
  if (status.phase === 'downloading') {
    const total = Number(status.total) || 0;
    const done = Number(status.downloaded) || 0;
    const pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0;
    return `正在下载更新 ${pct}%（${formatSize(done)} / ${formatSize(total)}）…`;
  }
  if (status.phase === 'ready' || status.phase === 'staged') return '下载完成，正在校验安装包…';
  if (status.phase === 'installing') return '正在安装更新并等待新版本启动…';
  if (status.phase === 'rolling_back') return '正在恢复上一版本…';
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
      <h2>发现新版本</h2>
      <p class="upd-version">当前：${escapeHtml(info.currentVersion || '')} · ${escapeHtml(info.currentBuild || '')}
        → 新版本：${escapeHtml(latest.version || '')} · ${escapeHtml(latest.build || '')}</p>
      <p class="upd-meta">类型：${escapeHtml(kindLabel(latest, info))} · 更新包大小：${formatSize(latest.size)}${latest.publishedAt ? ` · 发布时间：${escapeHtml(latest.publishedAt)}` : ''}</p>
      ${notesMarkup(latest.notes)}
      ${manual ? '<p class="upd-meta">安装版请下载 Setup 安装包并手动运行覆盖升级。</p>' : ''}
      ${latest.kind === 'setup' && latest.downloadUrl ? `<p class="upd-meta"><a href="${escapeHtml(latest.downloadUrl)}" target="_blank" rel="noopener">也可手动下载 Setup 安装包</a></p>` : ''}
      <p class="upd-status" role="status" hidden></p>
      <div class="upd-actions">
        <button type="button" class="upd-btn ghost" data-act="later">稍后</button>
        <button type="button" class="upd-btn primary" data-act="now">${manual ? '下载 Setup' : '立即更新'}</button>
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
        setStatus(`正在下载 Setup 安装包（${formatSize(latest.size)}）…`);
        const res = await downloadUpdate(latest.build || '');
        setStatus(`安装包已下载到：${res.path || res.file}。请关闭应用后运行该 Setup 覆盖升级。`, 'ok');
        laterBtn.disabled = false;
        nowBtn.disabled = false;
        return;
      }
      setStatus('正在暂停回放并保存当前进度…');
      await runBeforeUpdate();
      setStatus(`正在下载更新（${formatSize(latest.size)}）…`);
      timer = setInterval(async () => {
        try {
          const st = await getUpdateStatus();
          const text = statusText(st.status);
          if (text) setStatus(text);
        } catch { /* 下载结束后界面会继续 */ }
      }, 450);
      await downloadUpdate(latest.build || '');
      stopPolling();
      setStatus('下载完成，正在校验并安装更新…');
      await installUpdate(latest.build || '');
      setStatus('正在重启应用并核对新版本，请稍候…', 'ok');
    } catch (e) {
      stopPolling();
      let message = e.message || String(e);
      try {
        const st = await getUpdateStatus();
        const last = st.lastUpdate || {};
        if (last.message && last.message !== message) message += `（${last.message}${last.logPath ? `；日志：${last.logPath}` : ''}）`;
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
