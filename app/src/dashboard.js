// 控制台（默认首页）：读本地档案与挑战历史，渲染卡片，不做任何网络请求。
// 外壳由 vela-ui 组件渲染（?ui=legacy 回到自建样式）。
import { getProfiles, kvGet } from './db.js';
import { dailyChallengeClock, dayKeyNow, HISTORY_KEY } from './challenge.js';
import { instrumentRows, dailyCard, dashboardOverview, dashboardSession, sessionCapital, fmtDay, fmtR } from './dashboardModel.js';
import { uiEnabled, initUiKit, createCard, createButton, createBadge, createEmpty, createKbd } from './uiKit.js';
import { loadTheme, saveTheme, applyThemeMode, localTheme } from './theme.js';
import { createBacktestDialog } from './newBacktestUi.js';
import { initDataUi, renderProfiles, renderAvail, renderUsage, wireCsvImport, wireDataSources } from './dataUi.js';
import { dataSections } from './dataMarkup.js';
import { loadManifest } from './loader.js';
import { SessionStore, download, sessionToJson, tradesToCsv } from './session.js';
import { printSessionReport } from './sessionPrint.js';
import { wireTransfer } from './transferUi.js';
import { shortcutRows } from './helpContent.js';
import { renderDashboardSessions } from './dashboardSessionsUi.js';
import { renderSessionReport, redrawReport, cancelReport } from './reportUi.js';
import { pfContractFor, pfSymbolSupported } from './propFirm.js';
import { SESSION_LAUNCH_ERROR, sessionChartUrl } from './sessionLaunch.js';
import { confirmWithKit } from './confirmKit.js';
import { promptUpdateIfAvailable } from './updater.js';
import { fetchLicenseStatus, isOfflineStatus } from './licenseMode.js';
import { watchCloudHealth } from './cloudHealth.js';
import { initI18n, applyDomI18n, t, t as tr, wireLanguageSelect } from './i18n.js';

const $ = id => document.getElementById(id);
const data = { profiles: [] };
let licStatus = null;
const sessions = new SessionStore();
let newRun = null;
let activeReport = null;
let latestReviewId = null;
let overviewRequest = 0;
let clearingSessions = false;
let buildStamp = '';
let displayedDailyDay = null;
let dailyRefreshTimer = null;
const money = v => {
  const n = Number(v) || 0;
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : ''}$${s}`;
};

/* ---------------- 内容 ---------------- */

const startMarkup = () => `
  <div class="db-start-copy db-section"><h2>${t('dashboard.startFirstTitle')}</h2>
    <p class="db-sub">${t('dashboard.startFirstDesc')}</p>
    <p class="db-warn" id="dbNoData" hidden>${t('dashboard.needData')}</p>
  </div>`;

const dailyMarkup = () => `
  <div class="db-daily-head"><span>${t('dashboard.daily.title')}</span><span id="dbDailyTagSlot"></span></div>
  <div id="dbDailyBody" class="db-daily-body"><p class="db-empty">${t('dashboard.daily.empty')}</p></div>
  <div class="db-scaleline" id="dbScale">
    <span>09:30 ET</span><div class="db-scale"><i></i></div><span>16:00 ET</span>
  </div>
  <div class="db-daily-foot" id="dbDailyFoot"></div>`;

function launchSetup(file) {
  const url = new URL(file, location.href);
  url.search = location.search;
  return url;
}

function buildDailyCard() {
  const holder = document.createElement('div');
  holder.className = 'db-daily';
  holder.innerHTML = dailyMarkup();
  const card = createCard({ variant: 'default', content: holder });
  $('dbDailyCard').replaceChildren(card.el);
  const go = createButton({
    text: t('dashboard.daily.go'), variant: 'outline',
    onClick: () => { location.assign(launchSetup('challenge.html')); }
  });
  go.el.id = 'dbGoChallenge';
  holder.querySelector('#dbDailyFoot').appendChild(go.el);
  return card;
}

/* ---------------- 渲染 ---------------- */

function paintInstruments(profiles) {
  const rows = instrumentRows(profiles.filter(profile => pfSymbolSupported(profile?.symbol)));
  const box = $('dbInstruments');
  if (!rows.length) {
    if (uiEnabled) {
      const empty = createEmpty({ title: t('dashboard.instruments.emptyTitle'), description: t('dashboard.instruments.emptyDesc') });
      const li = document.createElement('li');
      li.className = 'db-empty-block';
      li.appendChild(empty.el);
      box.replaceChildren(li);
    } else {
      const li = document.createElement('li');
      li.className = 'db-empty';
      li.textContent = t('dashboard.instruments.empty');
      box.replaceChildren(li);
    }
    if ($('dbNoData')) $('dbNoData').hidden = false;
    return;
  }
  box.replaceChildren(...rows.map(r => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="sym"></span><span class="span"></span>';
    li.querySelector('.sym').textContent = r.symbol;
    li.querySelector('.span').textContent = tr('dashboard.rangeTo', { first: fmtDay(r.first), last: fmtDay(r.last) });
    return li;
  }));
  if ($('dbNoData')) $('dbNoData').hidden = true;
}

function paintDaily(history, offline = false) {
  displayedDailyDay = dayKeyNow();
  const card = dailyCard(history, displayedDailyDay);
  const slot = $('dbDailyTagSlot') || $('dbDailyTag');
  const body = $('dbDailyBody');
  const setTag = (text, done) => {
    if (!slot) return;
    if (uiEnabled) {
      slot.replaceChildren(createBadge({ text, variant: done ? 'up' : 'outline' }).el);
    } else {
      slot.textContent = text;
      slot.classList.toggle('done', !!done);
    }
  };
  const go = $('dbGoChallenge');
  const scale = $('dbScale');
  if (offline) {
    setTag(t('dashboard.daily.offlineTag'), false);
    body.innerHTML = `<p class="db-empty">${t('dashboard.daily.offlineBody')}</p>`;
    if (scale) { scale.style.display = 'none'; scale.style.opacity = '0'; }
    if (go) { go.hidden = true; go.style.display = 'none'; }
    return;
  }
  if (scale) scale.style.display = '';
  if (go) { go.hidden = false; go.style.display = ''; }
  if (card.today) {
    setTag(t('dashboard.daily.doneTag'), true);
    const result = document.createElement('p');
    result.className = 'db-daily-r';
    result.style.color = card.today.net >= 0 ? 'var(--up)' : 'var(--down)';
    result.textContent = t('dashboard.daily.todayResult', { r: fmtR(card.today.r) });
    const meta = document.createElement('p');
    meta.className = 'db-daily-meta';
    meta.textContent = t('dashboard.daily.meta', {
      symbol: card.today.symbol || '—', day: card.today.day,
      count: card.today.count ?? 0, net: money(card.today.net),
    });
    body.replaceChildren(result, meta);
    $('dbScale').style.opacity = '1';
  } else {
    setTag(t('dashboard.daily.notStartedTag'), false);
    body.innerHTML = `<p class="db-empty">${t('dashboard.daily.notStartedBody')}</p>`;
    $('dbScale').style.opacity = '.55';
  }
  const stats = document.createElement('div');
  stats.className = 'db-daily-stats';
  stats.innerHTML = `
    <div><b>${fmtR(card.cumulativeR)}</b><span>${t('dashboard.daily.cumulativeR')}</span></div>
    <div><b>${card.avgR == null ? '—' : fmtR(card.avgR)}</b><span>${t('dashboard.daily.avgR')}</span></div>
    <div><b>${card.record.wins} / ${card.record.total}</b><span>${t('dashboard.daily.record')}</span></div>`;
  body.appendChild(stats);
}

function refreshDailyDate() {
  const clock = dailyChallengeClock();
  clearTimeout(dailyRefreshTimer);
  dailyRefreshTimer = setTimeout(refreshDailyDate, Math.max(100, clock.nextResetAt - Date.now() + 100));
  if (clock.issueDay === displayedDailyDay) return;
  displayedDailyDay = clock.issueDay;
  void kvGet(HISTORY_KEY).catch(() => []).then(history => {
    if (dayKeyNow() === clock.issueDay) paintDaily(history, isOfflineStatus(licStatus));
  });
}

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

async function paintAvatar(statusArg) {
  const link = $('dbAvatar');
  if (!link) return;
  try {
    const status = statusArg || await fetchLicenseStatus();
    if (!status || !status.ok || !status.licensed || status.offline || !status.user) {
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
  } catch {
    link.hidden = true;
  }
}

function paintMeta(build, offline = false) {
  const box = $('dbMeta');
  if (!box) return;
  const modeText = offline ? t('common.offlineMode') : t('common.localMode');
  const health = document.createElement('span');
  health.className = 'db-badge';
  health.setAttribute('role', 'status');
  health.textContent = t('common.loading');
  const showHealth = licStatus?.mode === 'online';
  const toggleTheme = async button => {
    const next = document.documentElement.dataset.mode === 'light' ? 'dark' : 'light';
    applyThemeMode(next);
    button.textContent = next === 'light' ? '☀' : '☾';
    await saveTheme(next);
  };
  if (!uiEnabled) {
    box.innerHTML = `<span class="db-badge">${modeText}</span>
      <button class="db-icon" id="dbTheme" title="${tr('common.themeToggle')}">☾</button>
      <span class="db-build" id="dbBuild">${build}</span>`;
    box.appendChild(createAvatarLink());
    if (showHealth) {
      box.prepend(health);
      watchCloudHealth(health);
    }
    $('dbTheme')?.addEventListener('click', () => {
      toggleTheme($('dbTheme'));
    });
    void paintAvatar(licStatus);
    return;
  }
  const mode = createBadge({ text: modeText, variant: 'outline' });
  const themeBtn = createButton({ text: document.documentElement.dataset.mode === 'light' ? '☀' : '☾', size: 'icon-sm', variant: 'ghost', label: t('common.themeToggle') });
  const kbd = build ? createKbd({ text: build }) : null;
  box.replaceChildren(mode.el, themeBtn.el, ...(kbd ? [kbd.el] : []), createAvatarLink());
  if (showHealth) {
    box.prepend(health);
    watchCloudHealth(health);
  }
  themeBtn.el.addEventListener('click', () => {
    toggleTheme(themeBtn.el);
  });
  void paintAvatar(licStatus);
}

async function loadDashboard() {
  const openBacktest = () => {
    newRun ??= createBacktestDialog(data.profiles);
    newRun.show();
  };
  const primary = uiEnabled ? createButton({ text: `＋ ${t('dashboard.newBacktest')}`, onClick: openBacktest }).el : document.createElement('button');
  if (!uiEnabled) {
    primary.className = 'db-session-button primary';
    primary.type = 'button';
    primary.textContent = `＋ ${t('dashboard.newBacktest')}`;
    primary.addEventListener('click', openBacktest);
  }
  primary.id = 'dbNewRun';
  primary.setAttribute('aria-keyshortcuts', 'N');
  primary.disabled = true;
  $('dbNewRunSlot').replaceChildren(primary);
  $('dbStartCard').innerHTML = startMarkup();
  if (uiEnabled) {
    buildDailyCard();
  } else {
    const daily = document.createElement('aside');
    daily.className = 'db-card db-daily';
    daily.innerHTML = dailyMarkup().replace('id="dbDailyTagSlot"', 'id="dbDailyTag"');
    $('dbDailyCard').replaceChildren(daily);
    const foot = daily.querySelector('#dbDailyFoot');
    foot.outerHTML = `<a class="db-cta ghost" id="dbGoChallenge">${tr('dashboard.daily.viewChallenge')} <span aria-hidden="true">›</span></a>`;
    $('dbGoChallenge').href = launchSetup('challenge.html');
  }

  const buildPromise = fetch('BUILD', { cache: 'no-store' })
    .then(res => res.ok ? res.text() : '')
    .then(text => text.trim().split('+')[1] || '')
    .catch(() => '');
  const [profiles, history, build, license] = await Promise.all([
    getProfiles().catch(() => []),
    kvGet(HISTORY_KEY).catch(() => []),
    buildPromise,
    fetchLicenseStatus({ force: true }).catch(() => null),
  ]);
  data.profiles = profiles;
  buildStamp = build;
  licStatus = license;
  primary.disabled = false;
  const offlineMode = isOfflineStatus(licStatus);
  paintMeta(build, offlineMode);
  paintInstruments(data.profiles);
  paintDaily(history, offlineMode);
  await refreshOverview();
}

async function refreshOverview() {
  const request = ++overviewRequest;
  const dataRows = [];
  const playableProfiles = data.profiles.filter(profile => pfSymbolSupported(profile.symbol));
  try {
    for (const brief of await sessions.list()) {
      const row = dashboardSession(await sessions.get(brief.id), playableProfiles);
      if (row) dataRows.push(row);
    }
  } catch (error) {
    if (request === overviewRequest) showSessionError(t('dashboard.sessions.error', { error: error.message }));
    return;
  }
  if (request !== overviewRequest) return;
  const overview = dashboardOverview(dataRows);
  const latest = overview.sessions[0];
  latestReviewId = latest?.id ?? null;
  $('dbQuickReview').disabled = false;
  const last = latest?.activityAt;
  $('dbSub').textContent = overview.sessions.length ? t('dashboard.sessions.count', { n: overview.sessions.length }) + (Number.isFinite(last)
    ? t('dashboard.sessions.lastReview', { time: new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(last) }) : '') : t('dashboard.sessions.none');
  renderDashboardSessions(overview, {
    onNew: () => $('dbNewRun').click(),
    onResume: id => location.assign(sessionChartUrl(id)),
    onReport: showReport,
    onClear: clearBacktestSessions
  });
}

async function clearBacktestSessions(ids, button) {
  if (clearingSessions || !ids.length) return;
  clearingSessions = true;
  try {
    const title = tr('dashboard.sessions.clearTitle');
    const desc = tr('dashboard.sessions.clearDesc', { n: ids.length });
    const confirmed = await (confirmWithKit({ title, desc, ok: tr('dashboard.sessions.clearOk'), destructive: true }) ?? window.confirm(`${title}\n${desc}`));
    if (!confirmed) return;
    button.disabled = true;
    showSessionError('');
    await sessions.removeMany(ids);
    await refreshOverview();
    $('dbNewRunBottom')?.focus();
  } catch (error) {
    showSessionError(t('dashboard.sessions.errorClear', { error: error.message }));
  } finally {
    clearingSessions = false;
    button.disabled = false;
  }
}

function showSessionError(message) {
  const el = $('dbSessionError');
  el.hidden = !message;
  el.textContent = message || '';
}

function showReport(id) {
  location.hash = `report/${encodeURIComponent(id)}`;
}

function wireQuickNav() {
  $('dbQuickReview').addEventListener('click', () => {
    if (latestReviewId) showReport(latestReviewId);
    else $('dbSessions').scrollIntoView({ block: 'start' });
  });
}

function reportActionStatus(text = '', error = false) {
  const status = $('dbReportActionStatus');
  status.textContent = text;
  status.hidden = !text;
  status.classList.toggle('db-new-error', error);
}

function wireReportActions() {
  const fields = $('dbReportFields');
  const run = action => async event => {
    event.preventDefault();
    const report = activeReport;
    if (!report || fields.disabled || location.hash !== report.hash) return;
    fields.disabled = true;
    reportActionStatus();
    try {
      const session = await sessions.get(report.id);
      if (!session || session.account?.exam) throw new Error(tr('session.ui.missing'));
      if (activeReport === report) await action(session, report);
    } catch (error) {
      if (activeReport === report) reportActionStatus(error.message, true);
    } finally {
      if (activeReport === report) fields.disabled = false;
    }
  };

  $('dbSessionMeta').addEventListener('submit', run(async (session, report) => {
    const name = $('dbSessionName').value.trim();
    if (!name) throw new Error(tr('dashboard.sessions.nameRequired'));
    const saved = await sessions.updateMeta(session.id, { name, note: $('dbSessionNote').value });
    if (!saved) throw new Error(tr('dashboard.sessions.deleted'));
    if (activeReport === report) {
      $('dbReportTitle').textContent = saved.name;
      $('dbSessionName').value = saved.name;
      reportActionStatus(tr('dashboard.sessions.saved'));
    }
    await refreshOverview();
  }));
  $('dbSessionJson').addEventListener('click', run(session =>
    download(`${session.symbol}-${session.id}.json`, sessionToJson(session))));
  $('dbSessionCsv').addEventListener('click', run(session =>
    download(`${session.symbol}-${session.id}.csv`, '\ufeff' + tradesToCsv(session.trades || [], session.account?.kind === 'futures' ? tr('trade.unit.contracts') : 'oz'), 'text/csv')));
  $('dbSessionPrint').addEventListener('click', run(session => printSessionReport(session, sessions)));
  $('dbSessionDelete').addEventListener('click', run(async (session, report) => {
    const title = tr('dashboard.sessions.deleteTitle');
    const desc = tr('dashboard.sessions.deleteDesc', { name: session.name });
    const confirmed = await (confirmWithKit({ title, desc, ok: tr('dashboard.sessions.deleteOk'), destructive: true }) ?? window.confirm(`${title}\n${desc}`));
    if (!confirmed || activeReport !== report) return;
    await sessions.remove(session.id);
    await refreshOverview();
    if (activeReport === report) location.hash = 'home';
  }));
}

async function openSessionReport(id, hash) {
  $('dbReportBody').hidden = true;
  $('dbReportTitle').textContent = tr('dashboard.report.title');
  $('dbReportStatus').textContent = tr('dashboard.sessions.loading');
  reportActionStatus();
  activeReport = null;
  cancelReport($);
  try {
    const session = await sessions.get(id);
    if (location.hash !== hash) return;
    if (!session || session.account?.exam) throw new Error(tr('session.ui.missing'));
    const { symbol, account } = session;
    const trades = (session.trades || []).filter(t => Number.isFinite(t?.pnl));
    const initial = sessionCapital(session);
    const isFutures = account?.kind === 'futures';
    const contract = isFutures ? pfContractFor(account.symbol || symbol, account.micro) : null;
    activeReport = { id, hash };
    $('dbReportTitle').textContent = session.name || tr('dashboard.report.title');
    $('dbReportStatus').textContent = tr('dashboard.report.status', { symbol, period: session.period || '1m', state: session.endedAt ? tr('main.session.archived') : tr('dashboard.report.backtest') });
    $('dbSessionName').value = session.name || '';
    $('dbSessionNote').value = session.note || '';
    $('dbReportFields').disabled = false;
    $('dbReportBody').hidden = false;
    renderSessionReport($, { trades, initial, journal: { symbol, pointValue: contract?.pointValue ?? 1,
      feePerSide: isFutures ? account.fee ?? contract.fee : 0 } });
  } catch (error) {
    if (location.hash === hash) {
      activeReport = null;
      $('dbReportBody').hidden = true;
      $('dbReportStatus').textContent = t('dashboard.report.error', { error: error.message });
    }
  }
}

async function mountData() {
  $('dbData').innerHTML = dataSections;
  const msg = (text, error = false) => {
    $('importMsg').textContent = text;
    $('importMsg').classList.toggle('bad', error);
  };
  const refresh = async () => {
    data.profiles = await getProfiles();
    newRun?.dialog.remove();
    newRun = null;
    if ($('dbInstruments')) paintInstruments(data.profiles);
    if ($('dbNewRun')) await refreshOverview();
    await renderProfiles();
    await renderUsage();
    applyDomI18n($('dbData'));
  };
  initDataUi({ state: data, $, MB: value => +((Number(value) || 0) / 1048576).toFixed(1), msg, store: new SessionStore(), refresh });
  wireCsvImport();
  wireDataSources(async manifest => {
    if (manifest) data.manifest = manifest;
    await renderAvail();
    await refresh();
  });
  wireTransfer();
  await Promise.all([
    refresh().catch(error => msg(tr('dashboard.storage.error', { error: error.message }), true)),
    loadManifest().then(manifest => { data.manifest = manifest; }).catch(() => {}).then(renderAvail)
  ]);
  applyDomI18n($('dbData'));
}

async function boot() {
  const initialTheme = localTheme();
  if (initialTheme) applyThemeMode(initialTheme);
  if (uiEnabled) initUiKit(document.body);
  delete document.documentElement.dataset.uiPre;
  document.body.dataset.ui = uiEnabled ? 'vela' : 'legacy';
  await initI18n();
  applyDomI18n(document);
  wireLanguageSelect($('langSelect'));
  applyThemeMode(initialTheme || await loadTheme());
  wireQuickNav();
  wireReportActions();
  $('dbShortcuts').innerHTML = shortcutRows();
  let view = 'home', dataReady = null;
  const titles = {
    home: t('dashboard.heading'), data: t('dashboard.data.title'),
    help: t('dashboard.help.title'), report: t('dashboard.report.title'),
  };
  const setupPages = { pf: 'propfirm.html', challenge: 'challenge.html', factor: 'factor.html' };
  const showView = (focus = false) => {
    const section = location.hash.slice(1);
    if (Object.hasOwn(setupPages, section)) { location.replace(launchSetup(setupPages[section])); return; }
    const reportId = section.startsWith('report/') ? section.slice(7) : '';
    view = reportId ? 'report' : Object.hasOwn(titles, section) ? section : 'home';
    for (const main of document.querySelectorAll('[data-view]')) main.hidden = main.dataset.view !== view;
    for (const link of document.querySelectorAll('.db-nav a[href^="#"]')) {
      const current = link.hash === '#' + view;
      link.classList.toggle('on', current);
      if (current) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    document.title = `${titles[view]} · TraderTrain`;
    if (view === 'data') dataReady ??= mountData();
    if (reportId) {
      try { openSessionReport(decodeURIComponent(reportId), location.hash); }
      catch { $('dbReportStatus').textContent = t('dashboard.report.invalid'); }
    } else { activeReport = null; cancelReport($); }
    if (focus) document.querySelector(`main[data-view="${view}"] h1`).focus();
  };
  for (const file of Object.values(setupPages)) document.querySelector(`.db-nav a[href="${file}"]`).href = launchSetup(file);
  for (const link of document.querySelectorAll('.db-nav a[data-strategy-backtest]')) {
    link.href = launchSetup('strategy.html').href;
  }
  for (const link of document.querySelectorAll('.db-nav a[href="course.html"]')) {
    link.href = launchSetup('course.html').href;
  }
  showView();
  window.addEventListener('hashchange', () => showView(true));
  document.addEventListener('keydown', event => {
    if (view !== 'home' || event.key.toLowerCase() !== 'n' || event.ctrlKey || event.metaKey || event.altKey ||
        event.repeat || document.querySelector('dialog[open]') || event.target.closest?.('input, textarea, select, [contenteditable]')) return;
    $('dbNewRun')?.click();
  });
  window.addEventListener('resize', () => {
    if (view === 'report' && activeReport) redrawReport($);
  });
  await loadDashboard();
  refreshDailyDate();
  window.addEventListener('focus', refreshDailyDate);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshDailyDate(); });
  window.addEventListener('pagehide', () => clearTimeout(dailyRefreshTimer));
  // 登录后检查在线升级（离线本地模式不联网检查）
  if (!isOfflineStatus(licStatus)) void promptUpdateIfAvailable({ interactive: false }).catch(() => {});
  const params = new URLSearchParams(location.search);
  if (params.has('newReplay')) {
    newRun ??= createBacktestDialog(data.profiles);
    newRun.show({ kind: params.get('newReplay'), profileId: params.get('profile') });
    params.delete('newReplay');
    params.delete('profile');
    globalThis.history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}${location.hash}`);
  }
  window.addEventListener('pageshow', async event => {
    if (!event.persisted) return;
    const [profiles, history, license] = await Promise.all([
      getProfiles().catch(() => data.profiles),
      kvGet(HISTORY_KEY).catch(() => []),
      fetchLicenseStatus({ force: true }).catch(() => licStatus),
    ]);
    data.profiles = profiles;
    licStatus = license;
    newRun?.dialog.remove();
    newRun = null;
    paintMeta(buildStamp, isOfflineStatus(licStatus));
    paintInstruments(profiles);
    paintDaily(history, isOfflineStatus(licStatus));
    refreshDailyDate();
    await refreshOverview();
  });
  showSessionError(globalThis.sessionStorage.getItem(SESSION_LAUNCH_ERROR) || $('dbSessionError').textContent);
  globalThis.sessionStorage.removeItem(SESSION_LAUNCH_ERROR);
}

boot();
