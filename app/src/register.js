import { initUiKit, uiEnabled } from './uiKit.js';
import { applyThemeMode, loadTheme, saveTheme } from './theme.js';
import { watchCloudHealth } from './cloudHealth.js';
import { wireCloudConfig } from './cloudConfigUi.js';
import { initI18n, applyDomI18n, t, wireLanguageSelect } from './i18n.js';

// 登录/注册页：账号注册、登录、租约状态展示、退出登录。
// 所有请求走本地 serve.py（/api/auth/*），再由 Python 代理到 ECS；密码不在本地保存。
const $ = id => document.getElementById(id);

async function initPageShell() {
  await initI18n();
  applyThemeMode(await loadTheme());
  applyDomI18n(document);
  wireLanguageSelect($('langSelect'));
  if (uiEnabled) initUiKit(document.body);
  document.body.dataset.ui = uiEnabled ? 'vela' : 'legacy';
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

await initPageShell();


function setMessage(el, text, tone = '') {
  el.textContent = text || '';
  el.className = 'reg-message' + (tone ? ' ' + tone : '');
  el.hidden = !text;
}

function fmtExp(epoch) {
  if (!epoch) return '—';
  const d = new Date(epoch * 1000);
  const z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
}

function showTab(name) {
  const login = name === 'login', register = name === 'register', offline = name === 'offline';
  $('tabLogin').classList.toggle('active', login);
  $('tabRegister').classList.toggle('active', register);
  $('tabOffline').classList.toggle('active', offline);
  $('tabLogin').setAttribute('aria-selected', String(login));
  $('tabRegister').setAttribute('aria-selected', String(register));
  $('tabOffline').setAttribute('aria-selected', String(offline));
  $('loginForm').hidden = !login;
  $('registerForm').hidden = !register;
  $('offlineForm').hidden = !offline;
  setMessage($('loginMessage'), '');
  setMessage($('registerMessage'), '');
  setMessage($('offlineMessage'), '');
}

$('tabLogin').addEventListener('click', () => showTab('login'));
$('tabRegister').addEventListener('click', () => showTab('register'));
$('tabOffline').addEventListener('click', () => showTab('offline'));
$('toRegister').addEventListener('click', () => showTab('register'));

function reasonText(status) {
  const key = `register.reason.${status.reason}`;
  if (['expired', 'missing', 'device', 'signature'].includes(status.reason)) return t(key);
  return status.message && status.reason ? status.message : '';
}

function render(status) {
  $('regDeviceCode').textContent = status.deviceCode || t('common.unknown');
  const licensed = !!status.licensed;
  const enforced = !!status.enforced;
  const banner = $('regBanner');
  const serverCard = $('serverCard');

  $('regOfflineLogged').hidden = true;
  $('regLogged').hidden = !licensed;
  $('regAuth').hidden = licensed;
  if (serverCard) serverCard.hidden = false;

  const isOffline = licensed && (status.offline === true || status.mode === 'offline' || String(status.license?.kid || '') === 'k1');
  if (isOffline) {
    if (serverCard) serverCard.hidden = true;
    $('regLogged').hidden = true;
    $('regAuth').hidden = true;
    $('regOfflineLogged').hidden = false;
    const license = status.license || {};
    $('regOffSid').textContent = license.sid || t('common.unknown');
    $('regOffName').textContent = license.name || t('common.unknown');
    $('regOffExp').textContent = license.exp ? fmtExp(license.exp) : t('common.permanent');
    $('regOffDevice').textContent = status.deviceCode || t('common.unknown');
    banner.hidden = true;
    setMessage($('loginMessage'), '');
    setMessage($('registerMessage'), '');
    setMessage($('offlineMessage'), '');
    $('loginSubmit').disabled = false;
    $('registerSubmit').disabled = false;
    return;
  }

  if (licensed) {
    const license = status.license || {};
    const user = status.user || {};
    const nick = user.nickname || license.nick || '';
    $('regName').textContent = user.username || license.name || t('common.unknown');
    $('regNick').textContent = nick || t('register.nicknameUnset');
    $('regNickInput').value = nick;
    $('regSid').textContent = user.sid || license.sid || t('common.unknown');
    const aexp = user.accountExpiresAt || license.aexp;
    $('regAccountExp').textContent = (user.permanent || aexp >= 253402300799) ? t('common.permanent') : fmtExp(aexp);
    $('regLeaseExp').textContent = fmtExp(license.exp);
    banner.hidden = true;
    setMessage($('loginMessage'), '');
    setMessage($('registerMessage'), '');
    return;
  }

  if (!enforced) {
    banner.hidden = false;
    banner.className = 'reg-banner warn';
    banner.textContent = t('register.banner.devMode');
  } else if (status.reason && status.reason !== 'missing') {
    banner.hidden = false;
    banner.className = status.renewalPossible ? 'reg-banner warn' : 'reg-banner error';
    banner.textContent = status.renewalPossible ? t('register.banner.renewal') : reasonText(status);
  } else if (status.cloudConfigured === false) {
    banner.hidden = false;
    banner.className = 'reg-banner error';
    banner.textContent = t('register.banner.cloudMissing');
  } else {
    banner.hidden = true;
  }

  $('loginSubmit').disabled = false;
  $('registerSubmit').disabled = false;
}

let renewalPoll;

function watchExpiredLease() {
  clearTimeout(renewalPoll);
  async function poll() {
    try {
      const response = await fetch('/api/license/status', { cache: 'no-store' });
      const status = await response.json();
      if (response.ok && status.licensed) {
        // 正在手动登录、注册或激活时，由用户发起的操作接管页面。
        if (!$('loginSubmit').disabled && !$('registerSubmit').disabled && !$('offlineSubmit').disabled) {
          render(status);
        }
        return;
      }
      if (!status.renewalPossible) return;
    } catch { /* 本地服务暂不可用，下一次继续读取。 */ }
    renewalPoll = setTimeout(poll, 3000);
  }
  renewalPoll = setTimeout(poll, 3000);
}

async function loadStatus() {
  try {
    const r = await fetch('/api/license/status', { cache: 'no-store' });
    const data = await r.json();
    if (!r.ok || !data.ok) throw new Error(data.message || `HTTP ${r.status}`);
    render(data);
    clearTimeout(renewalPoll);
    if (data.renewalPossible) watchExpiredLease();
  } catch (e) {
    $('regDeviceCode').textContent = t('register.deviceCodeFailed');
    const banner = $('regBanner');
    banner.hidden = false;
    banner.className = 'reg-banner error';
    banner.textContent = t('register.readStatusFailed', { error: e.message || e });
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
    const err = new Error(data.message || t('register.err.requestFailed', { status: r.status }));
    err.code = data.error;
    throw err;
  }
  return data;
}

async function copyDeviceCode() {
  const text = $('regDeviceCode').textContent.trim();
  if (!text || text === '—') return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const range = document.createRange();
    range.selectNodeContents($('regDeviceCode'));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    try { document.execCommand('copy'); } catch { /* 可手动选中 */ }
    sel.removeAllRanges();
  }
  const btn = $('regCopy');
  const old = btn.textContent;
  btn.textContent = t('register.copied');
  setTimeout(() => { btn.textContent = old; }, 1200);
}

$('regCopy').addEventListener('click', copyDeviceCode);

$('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('loginSubmit');
  const msg = $('loginMessage');
  const username = $('loginUser').value.trim();
  const password = $('loginPass').value;
  if (!username || !password) {
    setMessage(msg, t('register.loginNeedFields'), 'error');
    return;
  }
  btn.disabled = true;
  setMessage(msg, t('register.loggingIn'));
  try {
    const data = await postJson('/api/auth/login', { username, password });
    $('loginPass').value = '';
    render(data);
    setMessage(msg, t('register.loginSuccess'), 'ok');
    setTimeout(() => location.assign('/app/dashboard.html'), 500);
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
    btn.disabled = false;
  }
});

let emailCodeTimer = 0;
let emailCodeCooldown = 0;

function stopEmailCodeTimer() {
  if (emailCodeTimer) clearInterval(emailCodeTimer);
  emailCodeTimer = 0;
}

function startEmailCodeCooldown(seconds) {
  stopEmailCodeTimer();
  emailCodeCooldown = Math.max(1, Number(seconds) || 60);
  const btn = $('regSendCode');
  const tick = () => {
    if (emailCodeCooldown <= 0) {
      stopEmailCodeTimer();
      btn.disabled = false;
      btn.textContent = t('register.sendCode');
      return;
    }
    btn.disabled = true;
    btn.textContent = t('register.resendCode', { s: emailCodeCooldown });
    emailCodeCooldown -= 1;
  };
  tick();
  emailCodeTimer = setInterval(tick, 1000);
}

$('regSendCode').addEventListener('click', async () => {
  const btn = $('regSendCode');
  const hint = $('regCodeHint');
  const email = $('regUser').value.trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setMessage(hint, t('register.emailInvalid'), 'error');
    $('regUser').focus();
    return;
  }
  btn.disabled = true;
  setMessage(hint, t('register.sendingCode'));
  try {
    const data = await postJson('/api/auth/email/send-code', { email });
    setMessage(hint, t('register.codeSent'), 'ok');
    startEmailCodeCooldown(data.cooldown || 60);
    $('regEmailCode').focus();
  } catch (e) {
    setMessage(hint, e.message || String(e), 'error');
    btn.disabled = false;
  }
});

$('regUser').addEventListener('input', () => {
  const hint = $('regCodeHint');
  if (hint && !hint.hidden) setMessage(hint, '');
});

$('registerForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('registerSubmit');
  const msg = $('registerMessage');
  const username = $('regUser').value.trim();
  const password = $('regPass').value;
  const password2 = $('regPass2').value;
  const inviteCode = $('regInvite').value.trim();
  const nickname = $('regNickname').value.trim();
  const emailCode = $('regEmailCode').value.trim();
  if (!username || !password) {
    setMessage(msg, t('register.loginNeedFields'), 'error');
    return;
  }
  if (!/^\d{6}$/.test(emailCode)) {
    setMessage(msg, t('register.codeRequired'), 'error');
    $('regEmailCode').focus();
    return;
  }
  if (password !== password2) {
    setMessage(msg, t('register.passwordMismatch'), 'error');
    return;
  }
  btn.disabled = true;
  setMessage(msg, t('register.registering'));
  try {
    const data = await postJson('/api/auth/register', { username, password, inviteCode, nickname, emailCode });
    $('regPass').value = '';
    $('regPass2').value = '';
    $('regNickname').value = '';
    $('regEmailCode').value = '';
    stopEmailCodeTimer();
    render(data);
    setMessage(msg, t('register.msg.registerSuccess'), 'ok');
    setTimeout(() => location.assign('/app/dashboard.html'), 500);
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
    btn.disabled = false;
  }
});

$('nickForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('regNickSave');
  const msg = $('regNickMessage');
  const nickname = $('regNickInput').value.trim();
  if (!nickname) {
    setMessage(msg, t('profile.nicknameRequired'), 'error');
    return;
  }
  btn.disabled = true;
  setMessage(msg, t('register.saving'));
  try {
    const data = await postJson('/api/auth/nickname', { nickname });
    render(data);
    setMessage(msg, t('register.nicknameSaved'), 'ok');
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
  } finally {
    btn.disabled = false;
  }
});

$('regLogout').addEventListener('click', async () => {
  try {
    await postJson('/api/auth/logout', {});
  } catch (e) {
    const banner = $('regBanner');
    banner.hidden = false;
    banner.className = 'reg-banner error';
    banner.textContent = t('register.logoutFailed', { error: e.message || e });
    return;
  }
  showTab('login');
  await loadStatus();
});

$('regOffLogout').addEventListener('click', async () => {
  try {
    await postJson('/api/auth/logout', {});
  } catch (e) {
    const banner = $('regBanner');
    banner.hidden = false;
    banner.className = 'reg-banner error';
    banner.textContent = t('register.logoutOfflineFailed', { error: e.message || e });
    return;
  }
  $('offlineCode').value = '';
  showTab('offline');
  await loadStatus();
});

$('offlineForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('offlineSubmit');
  const msg = $('offlineMessage');
  const code = $('offlineCode').value.trim();
  if (!code) {
    setMessage(msg, t('register.offlineNeedCode'), 'error');
    $('offlineCode').focus();
    return;
  }
  btn.disabled = true;
  setMessage(msg, t('register.offlineActivating'));
  try {
    const data = await postJson('/api/license/apply', { code });
    $('offlineCode').value = '';
    render(data);
    setMessage(msg, t('register.offlineActivated'), 'ok');
    setTimeout(() => location.assign('/app/dashboard.html'), 500);
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
    btn.disabled = false;
  }
});

wireCloudConfig({
  formId: 'serverForm',
  hostId: 'serverHost',
  portId: 'serverPort',
  messageId: 'serverMessage',
  statusId: 'serverStatus',
  buttonId: 'serverSave',
  onSaved: () => { void loadStatus(); },
});
loadStatus();
watchCloudHealth($('cloudHealth'));
