import { CHALLENGE_CLOSE, CHALLENGE_OPEN, dailyChallengeClock, dayKeyNow, loadChallengeHistory, makeChallenge, saveChallengeResult } from './challenge.js';
import { fetchDailyQuestion, validateDailyQuestion, fetchDailyStatus, getDailyRun, acquireDailyRun, saveDailyRun } from './dailyChallenge.js';
import { loadManifest } from './loader.js';
import { fmtR } from './dashboardModel.js';
import { getProfiles, kvGet, kvSet } from './db.js';
import { BarSource } from './source.js';
import { createButton, uiEnabled } from './uiKit.js';
import { fetchLeaderboard, submitDailyScore } from './leaderboard.js';
import { fetchLicenseStatus, isOfflineStatus } from './licenseMode.js';
import { pfSymbolSupported } from './propFirm.js';
import { t } from './i18n.js';

export const CHALLENGE_LAUNCH_KEY = 'tt:challenge-launch';
export const CHALLENGE_LAUNCH_ERROR = 'tt:challenge-launch-error';
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'exceptZero' });

export function mountChallengeSetup(root) {
  document.getElementById('setupIntro').textContent = t('challenge.intro', { open: CHALLENGE_OPEN, close: CHALLENGE_CLOSE });
  root.innerHTML = `<div class="db-challenge-rows">
    <section class="db-challenge-row" aria-labelledby="dbChallengeDailyTitle">
      <div class="db-challenge-summary">
        <span class="db-challenge-icon daily" aria-hidden="true"></span>
        <div><h2 id="dbChallengeDailyTitle">${t('challenge.dailyTitle')}</h2><p>${t('challenge.dailyDesc')}</p><p id="dbDailyIssueClock"></p></div>
      </div>
      <div class="db-challenge-actions" id="dbChallengeDailyActions"></div>
    </section>
    <section class="db-challenge-row" aria-labelledby="dbChallengeRandomTitle">
      <div class="db-challenge-summary">
        <span class="db-challenge-icon random" aria-hidden="true"></span>
        <div><h2 id="dbChallengeRandomTitle">${t('challenge.randomTitle')}</h2><p>${t('challenge.randomDesc')}</p></div>
      </div>
      <div class="db-challenge-actions" id="dbChallengeRandomActions">
        <fieldset class="db-challenge-symbols" id="dbChallengeSymbols" aria-label="${t('challenge.symbolsAria')}" disabled></fieldset>
      </div>
    </section>
  </div>
  <p id="dbChallengeNoData" class="db-setup-no-data" hidden>${t('challenge.noData')}</p>
  <p id="dbChallengeStatus" role="status" hidden></p>
  <section class="db-section db-setup-results" id="dbLeaderboard" aria-labelledby="dbLeaderboardTitle">
    <header class="db-challenge-history-head">
      <h2 id="dbLeaderboardTitle">${t('challenge.leaderboardTitle')}</h2>
      <div class="db-leaderboard-tabs" role="tablist" aria-label="${t('challenge.leaderboardTabsAria')}">
        <button type="button" class="db-lb-tab on" data-scope="day" role="tab" aria-selected="true">${t('challenge.tab.day')}</button>
        <button type="button" class="db-lb-tab" data-scope="week" role="tab" aria-selected="false">${t('challenge.tab.week')}</button>
        <button type="button" class="db-lb-tab" data-scope="total" role="tab" aria-selected="false">${t('challenge.tab.total')}</button>
      </div>
    </header>
    <p id="dbLeaderboardNote" class="db-leaderboard-note"></p>
    <p id="dbLeaderboardStatus" class="db-empty">${t('challenge.leaderboardLoading')}</p>
    <ol id="dbLeaderboardList" class="db-leaderboard-list"></ol>
  </section>
  <section class="db-section db-setup-results" id="dbChallengeHistory" aria-labelledby="dbChallengeHistoryTitle">
    <header class="db-challenge-history-head">
      <h2 id="dbChallengeHistoryTitle">${t('challenge.historyTitle')}</h2>
      <a href="dashboard.html" id="dbChallengeCancel">${t('nav.backDashboard')}</a>
    </header>
    <p id="dbChallengeHistoryEmpty" class="db-empty">${t('challenge.historyLoading')}</p>
    <ul id="dbChallengeHistoryList" class="db-setup-history"></ul>
  </section>`;

  const $ = id => root.querySelector(`#${id}`);
  const symbols = $('dbChallengeSymbols'), status = $('dbChallengeStatus');
  const selectedSymbol = () => symbols.querySelector(':checked')?.value || '';
  let profiles = [], version = 0;
  let dailyPlayed = false;
  let dailyRun = null, dailySid = null;
  let dailyIssueDay = dayKeyNow(), dayRefreshTimer = null;
  let offlineMode = false;

  const dailyButton = actionButton('dbChallengeDailyStart', t('challenge.startToday'), 'daily', $('dbChallengeDailyActions'));
  const randomButton = actionButton('dbChallengeRandomStart', t('challenge.drawOne'), 'random', $('dbChallengeRandomActions'));
  const isCurrent = attempt => attempt === version;
  const setEnabled = enabled => {
    symbols.disabled = randomButton.disabled = !enabled || !profiles.length;
    if (offlineMode) {
      dailyButton.disabled = true;
      dailyButton.textContent = t('challenge.offlineUnavailable');
      return;
    }
    const pendingResult = dailyRun?.result && !dailyRun.submitted;
    dailyButton.disabled = !enabled || dailyPlayed || (!profiles.length && !pendingResult);
    dailyButton.textContent = dailyRun?.result && !dailyRun.submitted ? t('challenge.retrySubmit') : dailyPlayed ? t('challenge.playedToday') :
      dailyRun ? t('challenge.continueToday') : t('challenge.startToday');
  };

  function applyOfflineUi() {
    if (!offlineMode) return;
    const dailyRow = root.querySelector('[aria-labelledby="dbChallengeDailyTitle"]');
    dailyRow?.classList.add('offline-disabled');
    const desc = dailyRow?.querySelector('p');
    if (desc) desc.textContent = t('challenge.offlineDailyDesc');
    dailyButton.disabled = true;
    dailyButton.textContent = t('challenge.offlineUnavailable');
    const board = $('dbLeaderboard');
    if (board) board.hidden = true;
  }

  function actionButton(id, text, mode, container) {
    const button = uiEnabled ? createButton({ text, size: 'sm', variant: 'default' }).el : document.createElement('button');
    if (!uiEnabled) button.textContent = text;
    button.id = id;
    button.type = 'button';
    button.disabled = true;
    button.classList.add('db-challenge-button');
    button.addEventListener('click', () => launch(mode));
    container.append(button);
    return button;
  }

  function renderSymbols(previous) {
    const available = [...new Set(profiles.map(profile => profile.symbol))];
    const selected = available.includes(previous) ? previous : '';
    symbols.replaceChildren(...['', ...available].map(symbol => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'challengeSymbol';
      input.value = symbol;
      input.checked = symbol === selected;
      const caption = document.createElement('span');
      caption.textContent = symbol || t('challenge.random');
      label.append(input, caption);
      return label;
    }));
  }

  function say(message, error = false) {
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle('db-new-error', error);
  }

  async function load(attempt) {
    setEnabled(false);
    $('dbChallengeNoData').hidden = true;
    say(t('challenge.loadingData'));
    try {
      const [saved, history, lic] = await Promise.all([
        getProfiles(), loadChallengeHistory(kvGet), fetchLicenseStatus().catch(() => null),
      ]);
      if (!isCurrent(attempt)) return;
      offlineMode = isOfflineStatus(lic);
      applyOfflineUi();
      const today = dayKeyNow();
      const sid = lic?.user?.sid ?? null;
      const run = await getDailyRun(sid, today);
      if (!isCurrent(attempt)) return;
      dailyIssueDay = today;
      dailySid = sid;
      dailyRun = run;
      dailyPlayed = !!dailyRun?.submitted;
      profiles = saved.filter(p => pfSymbolSupported(p?.symbol) && Number.isFinite(p.first) && Number.isFinite(p.last) && p.last > p.first)
        .sort((a, b) => a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));
      renderSymbols(selectedSymbol());
      $('dbChallengeNoData').hidden = profiles.length > 0;
      const recent = history.filter(entry => entry && typeof entry.day === 'string').slice(0, 5);
      const historyEmpty = $('dbChallengeHistoryEmpty');
      historyEmpty.textContent = t('challenge.historyEmpty');
      historyEmpty.hidden = !!recent.length;
      $('dbChallengeHistoryList').replaceChildren(...recent.map(entry => {
        const row = document.createElement('li');
        const result = Number.isFinite(entry.net) ? money.format(entry.net) : '—';
        const tag = entry.mode === 'daily' ? (entry.uploaded ? t('challenge.tag.uploaded') : t('challenge.tag.notUploaded')) : t('challenge.tag.random');
        row.textContent = t('challenge.historyRow', { day: entry.day, symbol: entry.symbol, net: result, r: fmtR(entry.r), tag });
        return row;
      }));
      const error = globalThis.sessionStorage.getItem(CHALLENGE_LAUNCH_ERROR);
      globalThis.sessionStorage.removeItem(CHALLENGE_LAUNCH_ERROR);
      say(error || '', !!error);
      setEnabled(true);
      // 服务端状态以服务端为准（解锁测试/跨设备时不受本地成绩限制）；纯离线模式不查询远端
      if (!offlineMode) void fetchDailyStatus().then(dailyStatus => {
        if (!isCurrent(attempt)) return;
        if (dailyStatus.issueDay !== today) {
          if (dayKeyNow() !== today) { void refreshIssueDay(); return; }
          dailyButton.disabled = true;
          say(t('challenge.serverDateMismatch', { day: dailyStatus.issueDay }), true);
          return;
        }
        if (dailyRun?.questionVersion !== dailyStatus.questionVersion || (dailyStatus.unlocked && dailyRun?.submitted)) dailyRun = null;
        dailyPlayed = dailyRun ? !!dailyRun.submitted : Boolean(dailyStatus.attempted || dailyStatus.completed);
        setEnabled(true);
      }).catch(() => {});
    } catch (error) {
      if (isCurrent(attempt)) {
        say(t('challenge.errorLoadData', { error: error.message }), true);
        $('dbChallengeHistoryEmpty').textContent = t('challenge.historyUnavailable');
      }
    }
  }

  const lbStatus = $('dbLeaderboardStatus'), lbNote = $('dbLeaderboardNote'), lbList = $('dbLeaderboardList');
  let lbScope = 'day', lbAttempt = 0;
  const fmtSignedR = r => Number.isFinite(r) ? `${r >= 0 ? '+' : ''}${r.toFixed(2)}R` : '—';
  async function loadLeaderboard(scope = lbScope) {
    if (offlineMode) {
      lbStatus.hidden = false;
      lbStatus.classList.remove('db-new-error');
      lbStatus.textContent = t('challenge.leaderboardOffline');
      return;
    }
    lbScope = scope;
    const attempt = ++lbAttempt;
    document.querySelectorAll('.db-lb-tab').forEach(btn => {
      const on = btn.dataset.scope === scope;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', String(on));
    });
    lbStatus.hidden = false;
    lbStatus.classList.remove('db-new-error');
    lbStatus.textContent = t('challenge.leaderboardLoading');
    lbNote.textContent = '';
    lbList.replaceChildren();
    try {
      const data = await fetchLeaderboard(scope);
      if (attempt !== lbAttempt) return;
      const entries = data.entries || [];
      if (scope === 'day') {
        lbNote.textContent = t('challenge.noteDay', { day: data.issueDay || dayKeyNow() });
      } else if (scope === 'week') {
        lbNote.textContent = t('challenge.noteWeek', { start: data.weekStart || '', end: data.weekEnd || '', min: data.minGames || 3 });
      } else {
        lbNote.textContent = t('challenge.noteTotal', { min: data.minGames || 3 });
      }
      if (!entries.length) {
        lbStatus.textContent = t('challenge.noLeaderboard');
        return;
      }
      lbStatus.hidden = true;
      lbList.replaceChildren(...entries.map(entry => {
        const row = document.createElement('li');
        row.className = 'db-lb-row' + (entry.isMe ? ' me' : '');
        const cells = [`#${entry.rank}`, entry.nickname || '—', fmtSignedR(entry.r)];
        if (scope === 'day') cells.push(t('challenge.rankTrades', { net: money.format(entry.net ?? 0), trades: entry.trades ?? 0 }));
        else cells.push(t('challenge.rankGames', { games: entry.games ?? 0 }));
        cells.forEach((text, i) => {
          const span = document.createElement('span');
          span.textContent = text;
          if (i === 2) span.className = Number(entry.r) >= 0 ? 'up' : 'down';
          row.append(span);
        });
        return row;
      }));
    } catch (error) {
      if (attempt !== lbAttempt) return;
      lbStatus.hidden = false;
      lbStatus.classList.add('db-new-error');
      lbStatus.textContent = t('challenge.leaderboardUnavailable', { error: error.message || error });
    }
  }
  document.querySelectorAll('.db-lb-tab').forEach(btn => {
    btn.addEventListener('click', () => loadLeaderboard(btn.dataset.scope));
  });

  async function reload() {
    const attempt = ++version;
    await load(attempt);
    if (isCurrent(attempt) && !offlineMode) void loadLeaderboard(lbScope);
  }

  function refreshIssueDay() {
    const clock = dailyChallengeClock();
    const reset = new Date(clock.nextResetAt).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    });
    $('dbDailyIssueClock').textContent = t('challenge.dailyTimer', { day: clock.issueDay, reset });
    clearTimeout(dayRefreshTimer);
    dayRefreshTimer = setTimeout(refreshIssueDay, Math.max(100, clock.nextResetAt - Date.now() + 100));
    if (clock.issueDay === dailyIssueDay) return;
    dailyIssueDay = clock.issueDay;
    dailyRun = null;
    dailyPlayed = false;
    return reload();
  }

  function launchEditor(profile, mode, challenge) {
    const url = new URL('index.html', location.href);
    const ui = new URLSearchParams(location.search).get('ui');
    if (ui) url.searchParams.set('ui', ui);
    url.searchParams.set('launch', 'challenge');
    globalThis.sessionStorage.setItem(CHALLENGE_LAUNCH_KEY, JSON.stringify({ profileId: profile.id, mode, challenge }));
    location.assign(url);
  }

  async function launchDaily() {
    const attempt = version;
    setEnabled(false);
    say(t('challenge.fetchingQuestion'));
    try {
      const day = dayKeyNow();
      if (dailyRun?.issueDay === day && dailyRun.result && !dailyRun.submitted) {
        const release = await acquireDailyRun(dailySid, day);
        try {
          const run = await getDailyRun(dailySid, day);
          if (!run?.result || run.submitted) { await reload(); return; }
          const { score } = await submitDailyScore({ ...run.result, attemptId: run.attemptId, trades: run.account.trades });
          run.result = { ...run.result, ...score, at: run.result.at, uploaded: !!score.rankable, submitError: null };
          run.submitted = true;
          await saveDailyRun(dailySid, run);
          await saveChallengeResult(kvGet, kvSet, run.result);
          if (isCurrent(attempt)) {
            await reload();
            if (dayKeyNow() === day) say(score.rankable ? t('challenge.submittedRankable') : t('challenge.submittedNotRanked'));
          }
        } finally { await release(); }
        return;
      }
      const question = await fetchDailyQuestion();
      if (!isCurrent(attempt)) return;
      const manifest = await loadManifest();
      if (!isCurrent(attempt)) return;
      const { profile, challenge } = await validateDailyQuestion(question, { manifest, profiles, issueDay: day });
      if (!isCurrent(attempt)) return;
      launchEditor(profile, 'daily', challenge);
    } catch (error) {
      if (isCurrent(attempt)) {
        if (dayKeyNow() !== dailyIssueDay) { void refreshIssueDay(); return; }
        if (error?.code === 'daily_already_played') dailyPlayed = true;
        say(error.message || String(error), true);
        setEnabled(true);
      }
    }
  }

  async function launch(mode) {
    if (mode === 'daily' && dayKeyNow() !== dailyIssueDay) await refreshIssueDay();
    if (mode === 'daily' && offlineMode) { say(t('challenge.offlineDailyError'), true); return; }
    if (mode === 'daily') {
      if (dailyButton.disabled || dailyPlayed) { say(t('challenge.alreadyPlayed'), true); return; }
      return launchDaily();
    }
    if (!profiles.length) return;
    const symbol = selectedSymbol();
    const candidates = symbol ? profiles.filter(profile => profile.symbol === symbol) : profiles;
    const day = dayKeyNow();
    const first = Math.floor(Math.random() * candidates.length);
    const attempt = version;
    setEnabled(false);
    say(t('challenge.findingChallenge'));
    try {
      for (let offset = 0; offset < candidates.length; offset++) {
        const profile = candidates[(first + offset) % candidates.length];
        const challenge = await makeChallenge({ profile, source: new BarSource(profile), mode, day });
        if (!isCurrent(attempt)) return;
        if (!challenge) continue;
        launchEditor(profile, mode, challenge);
        return;
      }
      throw new Error(symbol ? t('challenge.noSymbolChallenge', { symbol }) : t('challenge.noDayFound'));
    } catch (error) {
      if (isCurrent(attempt)) { say(error.message, true); setEnabled(true); }
    }
  }
  window.addEventListener('pagehide', () => { version++; clearTimeout(dayRefreshTimer); });
  window.addEventListener('pageshow', event => {
    if (event.persisted && !refreshIssueDay()) void reload();
  });
  window.addEventListener('focus', () => { void refreshIssueDay(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshIssueDay(); });
  void refreshIssueDay();
  void reload();
}
