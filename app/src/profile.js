import { initUiKit, uiEnabled } from './uiKit.js';
import { applyThemeMode, loadTheme, saveTheme, localTheme } from './theme.js';
import { promptUpdateIfAvailable, getUpdateStatus, recoverUpdate } from './updater.js';
import { watchCloudHealth } from './cloudHealth.js';
import { wireCloudConfig } from './cloudConfigUi.js';
import { initI18n, applyDomI18n, t, wireLanguageSelect } from './i18n.js';

// 个人信息页：展示账号信息、修改昵称与头像（经本地 serve.py 代理到 ECS）。
const $ = id => document.getElementById(id);

async function initPageShell() {
  const initialTheme = localTheme();
  if (initialTheme) applyThemeMode(initialTheme);
  if (uiEnabled) initUiKit(document.body);
  delete document.documentElement.dataset.uiPre;
  document.body.dataset.ui = uiEnabled ? 'vela' : 'legacy';
  await initI18n();
  applyDomI18n(document);
  wireLanguageSelect($('langSelect'));
  applyThemeMode(initialTheme || await loadTheme());
  const btn = $('pageTheme');
  if (btn) {
    btn.textContent = document.documentElement.dataset.mode === 'light' ? '☀' : '☾';
    btn.addEventListener('click', async () => {
      const next = document.documentElement.dataset.mode === 'light' ? 'dark' : 'light';
      applyThemeMode(next);
      btn.textContent = next === 'light' ? '☀' : '☾';
      await saveTheme(next);
    });
  }
}

function wireDashboardReturn() {
  if (!document.referrer) return;
  try {
    const ref = new URL(document.referrer);
    if (ref.origin !== location.origin || !/\/dashboard\.html$/.test(ref.pathname) || window.history.length < 2) return;
  } catch { return; }
  for (const link of document.querySelectorAll('a[data-return-dashboard]')) {
    link.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      window.history.back();
    });
  }
}

wireDashboardReturn();
await initPageShell();

const PERMANENT_EXP = 253402300799;

function setMessage(el, text, tone = '') {
  el.textContent = text || '';
  el.className = 'prof-msg' + (tone ? ' ' + tone : '');
  el.hidden = !text;
}

function fmtExp(epoch) {
  if (!epoch) return t('common.unknown');
  const d = new Date(epoch * 1000);
  const z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
}

function avatarHue(text) {
  let h = 0;
  for (const ch of String(text || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

function paintAvatar(user) {
  const label = user.nickname || user.username || '?';
  const img = $('profAvatarImg');
  const fallback = $('profAvatarFallback');
  if (user.avatar) {
    img.src = user.avatar;
    img.hidden = false;
    fallback.hidden = true;
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    fallback.hidden = false;
    fallback.textContent = Array.from(label.trim())[0]?.toUpperCase() || '?';
    fallback.style.background = `hsl(${avatarHue(label)} 55% 38%)`;
  }
}

function render(status) {
  const banner = $('profBanner');
  const card = $('profCard');
  const offCard = $('profOfflineCard');
  const serverCard = $('profServerCard');
  const isOffline = !!status.licensed && (status.offline === true || status.mode === 'offline' || String(status.license?.kid || '') === 'k1');
  if (serverCard) serverCard.hidden = false;
  if (isOffline) {
    const license = status.license || {};
    banner.hidden = true;
    card.hidden = true;
    if (serverCard) serverCard.hidden = true;
    offCard.hidden = false;
    $('profSub').textContent = t('profile.sub.offline');
    $('profOffSid').textContent = license.sid || t('common.unknown');
    $('profOffName').textContent = license.name || t('common.unknown');
    $('profOffExp').textContent = license.exp ? fmtExp(license.exp) : t('common.permanent');
    $('profOffDevice').textContent = status.deviceCode || t('common.unknown');
    return;
  }
  offCard.hidden = true;
  if (!status.licensed || !status.user) {
    card.hidden = true;
    banner.hidden = false;
    banner.className = 'prof-banner error';
    banner.innerHTML = t('profile.notLoggedIn');
    $('profSub').textContent = t('profile.sub.login');
    return;
  }
  const user = status.user;
  const license = status.license || {};
  banner.hidden = true;
  card.hidden = false;
  $('profSub').textContent = t('profile.sub.manage');
  $('profEmail').textContent = user.username || t('common.unknown');
  $('profSid').textContent = user.sid || t('common.unknown');
  const aexp = user.accountExpiresAt || license.aexp;
  $('profAccountExp').textContent = (user.permanent || aexp >= PERMANENT_EXP) ? t('common.permanent') : fmtExp(aexp);
  $('profLeaseExp').textContent = fmtExp(license.exp);
  const nick = user.nickname || license.nick || '';
  if ($('profNickInput').value.trim() !== nick) $('profNickInput').value = nick;
  paintAvatar(user);
}

async function loadStatus() {
  try {
    const r = await fetch('/api/license/status', { cache: 'no-store' });
    const data = await r.json();
    if (!r.ok || !data.ok) throw new Error(data.message || `HTTP ${r.status}`);
    render(data);
  } catch (e) {
    $('profBanner').hidden = false;
    $('profBanner').className = 'prof-banner error';
    $('profBanner').textContent = t('profile.readStatusFailed', { error: e.message || e });
  }
}

async function postJson(path, body) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify(body || {}),
  });
  let data = {};
  try { data = await r.json(); } catch { data = {}; }
  if (!r.ok || !data.ok) {
    const err = new Error(data.message || t('profile.err.requestFailed', { status: r.status }));
    err.code = data.error;
    throw err;
  }
  return data;
}

function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t('profile.err.imageRead')));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error(t('profile.err.imageParse')));
      img.onload = () => {
        const draw = size => {
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          const side = Math.min(img.width, img.height);
          const sx = (img.width - side) / 2;
          const sy = (img.height - side) / 2;
          ctx.fillStyle = '#0a131f';
          ctx.fillRect(0, 0, size, size);
          ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
          return canvas.toDataURL('image/jpeg', 0.85);
        };
        let data = '';
        for (const size of [128, 96, 64]) {
          data = draw(size);
          const payloadLen = (data.split(',')[1] || '').length;
          if (Math.floor(payloadLen * 3 / 4) <= 60 * 1024) break;
        }
        resolve(data);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function uploadAvatarFile(file) {
  const msg = $('profAvatarMessage');
  if (!file) return;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    setMessage(msg, t('profile.avatarTypeError'), 'error');
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    setMessage(msg, t('profile.avatarTooLarge'), 'error');
    return;
  }
  setMessage(msg, t('profile.avatarUploading'));
  try {
    const avatar = await resizeImage(file);
    const data = await postJson('/api/auth/avatar', { avatar });
    render(data);
    setMessage(msg, t('profile.avatarUpdated'), 'ok');
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
  } finally {
    $('profAvatarFile').value = '';
  }
}

$('profAvatarPick').addEventListener('click', () => $('profAvatarFile').click());
$('profAvatarPreview').addEventListener('click', () => $('profAvatarFile').click());
$('profAvatarFile').addEventListener('change', event => {
  void uploadAvatarFile(event.target.files?.[0]);
});

$('profAvatarClear').addEventListener('click', async () => {
  const msg = $('profAvatarMessage');
  setMessage(msg, t('profile.avatarRemoving'));
  try {
    const data = await postJson('/api/auth/avatar', { avatar: '' });
    render(data);
    setMessage(msg, t('profile.avatarRemoved'), 'ok');
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
  }
});

$('profNickForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('profNickSave');
  const msg = $('profNickMessage');
  const nickname = $('profNickInput').value.trim();
  if (!nickname) {
    setMessage(msg, t('profile.nicknameRequired'), 'error');
    return;
  }
  btn.disabled = true;
  setMessage(msg, t('profile.saving'));
  try {
    const data = await postJson('/api/auth/nickname', { nickname });
    render(data);
    setMessage(msg, t('profile.nicknameSaved'), 'ok');
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
  } finally {
    btn.disabled = false;
  }
});

async function checkForUpdatesInteractive() {
  const btn = $('profCheckUpdate');
  const msg = $('profUpdateMsg');
  btn.disabled = true;
  setMessage(msg, t('profile.updateChecking'));
  try {
    const info = await promptUpdateIfAvailable({ interactive: true });
    if (!info.supported) {
      setMessage(msg, info.message || t('profile.updateUnsupported'));
    } else if (!info.updateAvailable) {
      setMessage(msg, t('profile.updateLatest', { version: info.currentVersion || '', build: info.currentBuild || '' }), 'ok');
    } else {
      setMessage(msg, t('profile.updateAvailable', { version: info.latest?.version || '' }), 'ok');
    }
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
  } finally {
    btn.disabled = false;
  }
}

$('profCheckUpdate').addEventListener('click', () => { void checkForUpdatesInteractive(); });

function renderUpdateState(st) {
  const box = $('profUpdateRecovery');
  if (!box) return;
  const last = st?.lastUpdate || {};
  const phase = last.phase || st?.status?.phase || '';
  const active = ['rolling_back', 'rolling_back_complete'].includes(phase);
  const failure = ['failed', 'rolled_back', 'rollback_blocked'].includes(phase) ||
    (st?.status?.phase === 'failed') || (st?.status?.phase === 'rolled_back') || (st?.status?.phase === 'rollback_blocked');
  if (!active && !failure) { box.hidden = true; return; }
  box.hidden = false;
  const bits = [];
  if (last.message) bits.push(last.message);
  else if (last.error) bits.push(last.error);
  else if (st?.status?.message) bits.push(st.status.message);
  else bits.push(t('profile.updateRecoveryDefault'));
  if (last.target?.build) bits.push(t('profile.updateTarget', { version: last.target.version || '', build: last.target.build }));
  if (last.setupExitCode != null) bits.push(t('profile.setupExit', { code: last.setupExitCode }));
  if (last.logPath) bits.push(t('profile.installLog', { path: last.logPath }));
  if (last.rollbackBlockedReason) bits.push(last.rollbackBlockedReason);
  $('profUpdateLast').textContent = bits.join('; ');
  const rollback = $('profUpdateRollback');
  rollback.disabled = !last.canRollback;
  if (!last.canRollback) rollback.title = last.rollbackBlockedReason || t('profile.rollbackTitleDisabled');
  else rollback.title = t('profile.rollbackTitle');
}

async function refreshUpdateState() {
  try {
    renderUpdateState(await getUpdateStatus());
  } catch { /* 仅展示本机更新状态时失败不打断页面 */ }
}

$('profUpdateRetry')?.addEventListener('click', () => { void checkForUpdatesInteractive(); });
$('profUpdateRollback')?.addEventListener('click', async () => {
  const msg = $('profUpdateRecoveryMsg');
  const btn = $('profUpdateRollback');
  if (!globalThis.confirm(t('profile.rollbackConfirm'))) return;
  btn.disabled = true;
  setMessage(msg, t('profile.rollingBack'));
  try {
    await recoverUpdate('rollback');
    setMessage(msg, t('profile.rollingBackWait'), 'ok');
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
    btn.disabled = false;
  }
});

$('profLogout').addEventListener('click', async () => {
  try {
    await postJson('/api/auth/logout', {});
    location.assign('register.html');
  } catch (e) {
    $('profBanner').hidden = false;
    $('profBanner').className = 'prof-banner error';
    $('profBanner').textContent = t('profile.err.logoutFailed', { error: e.message || e });
  }
});

$('profOffLogout').addEventListener('click', async () => {
  const msg = $('profOffMsg');
  setMessage(msg, t('profile.msg.loggingOutOffline'));
  try {
    await postJson('/api/auth/logout', {});
    location.assign('register.html');
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
  }
});

wireCloudConfig({
  formId: 'profServerForm',
  hostId: 'profServerHost',
  portId: 'profServerPort',
  messageId: 'profServerMessage',
  statusId: 'profServerStatus',
  buttonId: 'profServerSave',
  onSaved: () => { void loadStatus(); void refreshUpdateState(); },
});
void loadStatus();
void refreshUpdateState();
watchCloudHealth($('cloudHealth'));
