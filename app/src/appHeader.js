import { t, wireLanguageSelect } from './i18n.js';
import { uiEnabled, createBadge, createKbd } from './uiKit.js';
import { applyThemeMode, saveTheme } from './theme.js';
import { fetchLicenseStatus, isOfflineStatus } from './licenseMode.js';
import { watchCloudHealth } from './cloudHealth.js';

const NAV_ITEMS = [
  { key: 'dashboard', href: 'dashboard.html', label: 'nav.dashboard' },
  { key: 'challenge', href: 'challenge.html', label: 'nav.challenge' },
  { key: 'pf', href: 'propfirm.html', label: 'nav.pf' },
  { key: 'strategy', href: 'strategy.html', label: 'nav.strategy', strategyBacktest: true },
  { key: 'factor', href: 'factor.html', label: 'nav.factor' },
  { key: 'course', href: 'course.html', label: 'nav.course' },
  { key: 'data', href: 'dashboard.html#data', hash: '#data', label: 'nav.data' },
  { key: 'help', href: 'dashboard.html#help', hash: '#help', label: 'nav.help' },
];

const themeIcon = () => document.documentElement.dataset.mode === 'light' ? '☀' : '☾';

function avatarHue(text) {
  let h = 0;
  for (const ch of String(text || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

function createAvatarLink() {
  const a = document.createElement('a');
  a.className = 'db-avatar';
  a.id = 'dbAvatar';
  a.href = 'profile.html';
  a.title = t('nav.profile');
  a.setAttribute('aria-label', t('nav.profile'));
  a.hidden = true;
  const img = document.createElement('img');
  img.alt = '';
  img.hidden = true;
  const fallback = document.createElement('span');
  fallback.className = 'db-avatar-fallback';
  fallback.setAttribute('aria-hidden', 'true');
  a.append(img, fallback);
  return a;
}

export function paintHeaderAvatar(link, status, showAvatar = true) {
  if (!link) return;
  if (!showAvatar || !status || !status.ok || !status.licensed || isOfflineStatus(status) || !status.user) {
    link.hidden = true;
    return;
  }
  const user = status.user;
  const label = user.nickname || user.username || '?';
  link.title = t('dashboard.meta.profileTitle', { name: label });
  link.setAttribute('aria-label', t('dashboard.meta.profileAria', { name: label }));
  const img = link.querySelector('img');
  const fallback = link.querySelector('.db-avatar-fallback');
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
  link.hidden = false;
}

export function mountAppHeader(container, options = {}) {
  if (!container) return null;
  const { active = '', variant = 'full', showBack = false, dashboardHash = false } = options;
  container.classList.add('db-top');
  container.classList.toggle('db-top-auth', variant === 'auth');
  container.replaceChildren();

  const brand = document.createElement('a');
  brand.className = 'db-brand';
  brand.href = dashboardHash ? '#home' : 'dashboard.html';
  if (showBack) brand.dataset.returnDashboard = '';
  const mark = document.createElement('span');
  mark.className = 'db-mark';
  mark.textContent = '◧';
  brand.append(mark, document.createTextNode(' TraderTrain'));
  container.appendChild(brand);

  if (variant === 'full') {
    const nav = document.createElement('nav');
    nav.className = 'db-nav';
    nav.setAttribute('aria-label', t('nav.aria'));
    for (const item of NAV_ITEMS) {
      const a = document.createElement('a');
      a.href = dashboardHash && item.hash ? item.hash : item.href;
      a.textContent = t(item.label);
      if (item.key === active) {
        a.classList.add('on');
        a.setAttribute('aria-current', 'page');
      }
      if (item.strategyBacktest) a.dataset.strategyBacktest = '';
      if (showBack && item.key === 'dashboard') a.dataset.returnDashboard = '';
      nav.appendChild(a);
    }
    container.appendChild(nav);
  }

  const lang = document.createElement('select');
  lang.id = 'langSelect';
  lang.className = 'db-lang';
  lang.setAttribute('aria-label', t('common.language'));
  container.appendChild(lang);
  wireLanguageSelect(lang);

  const meta = document.createElement('div');
  meta.className = 'db-meta';
  meta.id = 'dbMeta';
  container.appendChild(meta);

  const ui = new URLSearchParams(location.search).get('ui');
  if (ui) {
    for (const link of container.querySelectorAll('a[href]')) {
      try {
        const url = new URL(link.getAttribute('href'), location.href);
        url.searchParams.set('ui', ui);
        link.href = url.href;
      } catch { /* keep relative link */ }
    }
  }
  return { container, brand, lang, meta, nav: container.querySelector('.db-nav') };
}

export function initHeaderMeta(meta, options = {}) {
  const {
    showBack = false,
    showAvatar = true,
    initialStatus = null,
    initialBuild = '',
    auto = true,
    forceStatus = true,
  } = options;
  if (!meta) {
    return {
      ready: Promise.resolve({ status: initialStatus, build: initialBuild }),
      refresh: async () => ({ status: initialStatus, build: initialBuild }),
      apply() {},
      dispose() {},
      get status() { return initialStatus; },
      get build() { return initialBuild; },
    };
  }
  let disposed = false;
  let currentStatus = initialStatus;
  let currentBuild = initialBuild || '';
  meta.replaceChildren();

  const health = document.createElement('span');
  health.className = 'db-badge';
  health.setAttribute('role', 'status');
  health.textContent = t('cloud.unknown');
  meta.appendChild(health);
  const stopHealth = watchCloudHealth(health);

  if (showBack) {
    const back = document.createElement('a');
    back.className = 'prof-back';
    back.href = 'dashboard.html';
    back.dataset.returnDashboard = '';
    back.textContent = t('nav.backDashboard');
    meta.appendChild(back);
  }

  const mode = uiEnabled
    ? createBadge({ text: t('common.localMode'), variant: 'outline' }).el
    : Object.assign(document.createElement('span'), { className: 'db-badge' });
  meta.appendChild(mode);

  const themeBtn = document.createElement('button');
  themeBtn.type = 'button';
  themeBtn.id = 'pageTheme';
  themeBtn.className = 'db-icon';
  themeBtn.setAttribute('aria-label', t('common.themeToggle'));
  themeBtn.title = t('common.themeToggle');
  themeBtn.textContent = themeIcon();
  themeBtn.addEventListener('click', async () => {
    const next = document.documentElement.dataset.mode === 'light' ? 'dark' : 'light';
    applyThemeMode(next);
    themeBtn.textContent = themeIcon();
    await saveTheme(next);
  });
  meta.appendChild(themeBtn);

  const buildEl = uiEnabled
    ? createKbd({ text: currentBuild }).el
    : Object.assign(document.createElement('span'), { className: 'db-build' });
  buildEl.hidden = !currentBuild;
  if (!uiEnabled) buildEl.textContent = currentBuild;
  meta.appendChild(buildEl);

  const avatar = showAvatar ? createAvatarLink() : null;
  if (avatar) meta.appendChild(avatar);

  let buildPromise = null;
  let statusPromise = null;

  function applyBuild(value) {
    currentBuild = value || '';
    buildEl.hidden = !currentBuild;
    buildEl.textContent = currentBuild;
  }
  function applyStatus(value) {
    currentStatus = value || null;
    mode.textContent = t(isOfflineStatus(currentStatus) ? 'common.offlineMode' : 'common.localMode');
    paintHeaderAvatar(avatar, currentStatus, showAvatar);
  }
  function apply(values = {}) {
    if (values.status !== undefined) applyStatus(values.status);
    if (values.build !== undefined) applyBuild(values.build);
  }
  async function loadBuild() {
    if (currentBuild) return currentBuild;
    if (!buildPromise) {
      buildPromise = fetch('BUILD', { cache: 'no-store' })
        .then(res => res.ok ? res.text() : '')
        .then(text => text.trim().split('+')[1] || '')
        .catch(() => '');
    }
    const value = await buildPromise;
    if (!disposed) applyBuild(value);
    return value;
  }
  async function refresh(opts = {}) {
    const force = opts.force !== undefined ? !!opts.force : forceStatus;
    if (opts.build !== undefined) applyBuild(opts.build);
    let status = currentStatus;
    if (opts.status !== undefined) {
      status = opts.status;
      if (!disposed) applyStatus(status);
    } else {
      if (!statusPromise || force) {
        statusPromise = fetchLicenseStatus({ force }).catch(() => null);
      }
      status = await statusPromise;
      if (!disposed) applyStatus(status);
    }
    return { status, build: currentBuild };
  }

  applyStatus(currentStatus);
  applyBuild(currentBuild);
  let ready;
  if (auto) {
    ready = Promise.all([loadBuild(), refresh({ force: forceStatus })])
      .then(([build, info]) => ({ build, status: info.status }));
  } else {
    ready = Promise.resolve({ build: currentBuild, status: currentStatus });
  }
  return {
    ready,
    refresh,
    apply,
    dispose() {
      disposed = true;
      stopHealth();
    },
    get status() { return currentStatus; },
    get build() { return currentBuild; },
    elements: { health, mode, themeBtn, buildEl, avatar },
  };
}
