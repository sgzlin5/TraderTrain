import { initUiKit, uiEnabled } from './uiKit.js';
import { applyThemeMode, loadTheme, saveTheme } from './theme.js';
import { watchCloudHealth } from './cloudHealth.js';

// 登录/注册页：账号注册、登录、租约状态展示、退出登录。
// 所有请求走本地 serve.py（/api/auth/*），再由 Python 代理到 ECS；密码不在本地保存。
const $ = id => document.getElementById(id);

async function initPageShell() {
  applyThemeMode(await loadTheme());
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

void initPageShell();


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
  const map = {
    expired: '授权已过期，请重新登录或重新激活离线模式。',
    missing: '请先登录、注册账号，或激活纯离线本地模式。',
    device: '本机授权与设备不匹配，请重新登录或重新激活离线模式。',
    signature: '本机登录/离线授权信息无效，请重新登录或重新激活离线模式。',
  };
  return map[status.reason] || (status.message && status.reason ? `当前状态：${status.message}` : '');
}

function render(status) {
  $('regDeviceCode').textContent = status.deviceCode || '—';
  const licensed = !!status.licensed;
  const enforced = !!status.enforced;
  const banner = $('regBanner');

  $('regOfflineLogged').hidden = true;
  $('regLogged').hidden = !licensed;
  $('regAuth').hidden = licensed;

  const isOffline = licensed && (status.offline === true || status.mode === 'offline' || String(status.license?.kid || '') === 'k1');
  if (isOffline) {
    $('regLogged').hidden = true;
    $('regAuth').hidden = true;
    $('regOfflineLogged').hidden = false;
    const license = status.license || {};
    $('regOffSid').textContent = license.sid || '—';
    $('regOffName').textContent = license.name || '—';
    $('regOffExp').textContent = license.exp ? fmtExp(license.exp) : '永久';
    $('regOffDevice').textContent = status.deviceCode || '—';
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
    $('regName').textContent = user.username || license.name || '—';
    $('regNick').textContent = nick || '未设置';
    $('regNickInput').value = nick;
    $('regSid').textContent = user.sid || license.sid || '—';
    const aexp = user.accountExpiresAt || license.aexp;
    $('regAccountExp').textContent = (user.permanent || aexp >= 253402300799) ? '永久' : fmtExp(aexp);
    $('regLeaseExp').textContent = fmtExp(license.exp);
    banner.hidden = true;
    setMessage($('loginMessage'), '');
    setMessage($('registerMessage'), '');
    return;
  }

  if (!enforced) {
    banner.hidden = false;
    banner.className = 'reg-banner warn';
    banner.textContent = '当前为开发模式：登录门控未启用，可直接进入控制台。';
  } else if (status.reason && status.reason !== 'missing') {
    banner.hidden = false;
    banner.className = status.renewalPossible ? 'reg-banner warn' : 'reg-banner error';
    banner.textContent = status.renewalPossible ? '本机租约已到期，正在后台尝试续期，也可重新登录。' : reasonText(status);
  } else if (status.cloudConfigured === false) {
    banner.hidden = false;
    banner.className = 'reg-banner error';
    banner.textContent = '本机尚未配置认证服务器（cloud.json），无法登录/注册。';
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
    $('regDeviceCode').textContent = '读取失败';
    const banner = $('regBanner');
    banner.hidden = false;
    banner.className = 'reg-banner error';
    banner.textContent = `读取登录状态失败：${e.message || e}`;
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
    const err = new Error(data.message || `请求失败（HTTP ${r.status}）`);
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
  btn.textContent = '已复制';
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
    setMessage(msg, '请填写邮箱和密码。', 'error');
    return;
  }
  btn.disabled = true;
  setMessage(msg, '正在登录…');
  try {
    const data = await postJson('/api/auth/login', { username, password });
    $('loginPass').value = '';
    render(data);
    setMessage(msg, '登录成功，正在进入控制台…', 'ok');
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
      btn.textContent = '获取验证码';
      return;
    }
    btn.disabled = true;
    btn.textContent = `重新获取（${emailCodeCooldown}s）`;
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
    setMessage(hint, '请先填写有效的邮箱地址。', 'error');
    $('regUser').focus();
    return;
  }
  btn.disabled = true;
  setMessage(hint, '正在发送验证码…');
  try {
    const data = await postJson('/api/auth/email/send-code', { email });
    setMessage(hint, '验证码已发送，请查收邮箱（包括垃圾邮件箱），10 分钟内有效。', 'ok');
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
    setMessage(msg, '请填写邮箱和密码。', 'error');
    return;
  }
  if (!/^\d{6}$/.test(emailCode)) {
    setMessage(msg, '请输入邮件中的 6 位验证码。', 'error');
    $('regEmailCode').focus();
    return;
  }
  if (password !== password2) {
    setMessage(msg, '两次输入的密码不一致。', 'error');
    return;
  }
  btn.disabled = true;
  setMessage(msg, '正在注册…');
  try {
    const data = await postJson('/api/auth/register', { username, password, inviteCode, nickname, emailCode });
    $('regPass').value = '';
    $('regPass2').value = '';
    $('regNickname').value = '';
    $('regEmailCode').value = '';
    stopEmailCodeTimer();
    render(data);
    setMessage(msg, '注册成功，正在进入控制台…', 'ok');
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
    setMessage(msg, '请输入昵称。', 'error');
    return;
  }
  btn.disabled = true;
  setMessage(msg, '正在保存…');
  try {
    const data = await postJson('/api/auth/nickname', { nickname });
    render(data);
    setMessage(msg, '昵称已保存。', 'ok');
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
    banner.textContent = `退出登录失败：${e.message || e}`;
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
    banner.textContent = `退出离线授权失败：${e.message || e}`;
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
    setMessage(msg, '请填写发码机生成的离线注册码。', 'error');
    $('offlineCode').focus();
    return;
  }
  btn.disabled = true;
  setMessage(msg, '正在校验离线注册码…');
  try {
    const data = await postJson('/api/license/apply', { code });
    $('offlineCode').value = '';
    render(data);
    setMessage(msg, '离线模式已激活，正在进入控制台…', 'ok');
    setTimeout(() => location.assign('/app/dashboard.html'), 500);
  } catch (e) {
    setMessage(msg, e.message || String(e), 'error');
    btn.disabled = false;
  }
});

loadStatus();
watchCloudHealth($('cloudHealth'));
