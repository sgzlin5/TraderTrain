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

export const CHALLENGE_LAUNCH_KEY = 'tt:challenge-launch';
export const CHALLENGE_LAUNCH_ERROR = 'tt:challenge-launch-error';
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'exceptZero' });

export function mountChallengeSetup(root) {
  document.getElementById('setupIntro').textContent = `每日题北京时间 00:00 换题。历史行情时段为纽约时间 ${CHALLENGE_OPEN}–${CHALLENGE_CLOSE}，开仓必须带止损。`;
  root.innerHTML = `<div class="db-challenge-rows">
    <section class="db-challenge-row" aria-labelledby="dbChallengeDailyTitle">
      <div class="db-challenge-summary">
        <span class="db-challenge-icon daily" aria-hidden="true"></span>
        <div><h2 id="dbChallengeDailyTitle">每日一题</h2><p>题目由服务端统一下发（全体同题，仅内置标准行情可参加）；连不上服务端或本地数据不一致时不可用。</p><p id="dbDailyIssueClock"></p></div>
      </div>
      <div class="db-challenge-actions" id="dbChallengeDailyActions"></div>
    </section>
    <section class="db-challenge-row" aria-labelledby="dbChallengeRandomTitle">
      <div class="db-challenge-summary">
        <span class="db-challenge-icon random" aria-hidden="true"></span>
        <div><h2 id="dbChallengeRandomTitle">随机一题</h2><p>从本地历史行情抽取一个交易日，可以指定品种。</p></div>
      </div>
      <div class="db-challenge-actions" id="dbChallengeRandomActions">
        <fieldset class="db-challenge-symbols" id="dbChallengeSymbols" aria-label="随机挑战品种" disabled></fieldset>
      </div>
    </section>
  </div>
  <p id="dbChallengeNoData" class="db-setup-no-data" hidden>请先到<a href="dashboard.html#data">数据页</a>导入行情。</p>
  <p id="dbChallengeStatus" role="status" hidden></p>
  <section class="db-section db-setup-results" id="dbLeaderboard" aria-labelledby="dbLeaderboardTitle">
    <header class="db-challenge-history-head">
      <h2 id="dbLeaderboardTitle">每日挑战 R 排行榜</h2>
      <div class="db-leaderboard-tabs" role="tablist" aria-label="排行榜范围">
        <button type="button" class="db-lb-tab on" data-scope="day" role="tab" aria-selected="true">今日榜</button>
        <button type="button" class="db-lb-tab" data-scope="week" role="tab" aria-selected="false">本周榜</button>
        <button type="button" class="db-lb-tab" data-scope="total" role="tab" aria-selected="false">总榜</button>
      </div>
    </header>
    <p id="dbLeaderboardNote" class="db-leaderboard-note"></p>
    <p id="dbLeaderboardStatus" class="db-empty">正在读取排行榜…</p>
    <ol id="dbLeaderboardList" class="db-leaderboard-list"></ol>
  </section>
  <section class="db-section db-setup-results" id="dbChallengeHistory" aria-labelledby="dbChallengeHistoryTitle">
    <header class="db-challenge-history-head">
      <h2 id="dbChallengeHistoryTitle">最近挑战成绩</h2>
      <a href="dashboard.html" id="dbChallengeCancel">返回控制台</a>
    </header>
    <p id="dbChallengeHistoryEmpty" class="db-empty">正在读取成绩…</p>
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

  const dailyButton = actionButton('dbChallengeDailyStart', '开始今天这局', 'daily', $('dbChallengeDailyActions'));
  const randomButton = actionButton('dbChallengeRandomStart', '抽一题', 'random', $('dbChallengeRandomActions'));
  const isCurrent = attempt => attempt === version;
  const setEnabled = enabled => {
    symbols.disabled = randomButton.disabled = !enabled || !profiles.length;
    if (offlineMode) {
      dailyButton.disabled = true;
      dailyButton.textContent = '离线模式不可用';
      return;
    }
    const pendingResult = dailyRun?.result && !dailyRun.submitted;
    dailyButton.disabled = !enabled || dailyPlayed || (!profiles.length && !pendingResult);
    dailyButton.textContent = dailyRun?.result && !dailyRun.submitted ? '重试提交成绩' : dailyPlayed ? '今日已挑战' :
      dailyRun ? '继续今天这局' : '开始今天这局';
  };

  function applyOfflineUi() {
    if (!offlineMode) return;
    const dailyRow = root.querySelector('[aria-labelledby="dbChallengeDailyTitle"]');
    dailyRow?.classList.add('offline-disabled');
    const desc = dailyRow?.querySelector('p');
    if (desc) desc.textContent = '纯离线本地模式不可用，联网登录账号后可用。';
    dailyButton.disabled = true;
    dailyButton.textContent = '离线模式不可用';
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
      caption.textContent = symbol || '随机';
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
    say('正在读取本地行情…');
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
      historyEmpty.textContent = '暂无挑战成绩';
      historyEmpty.hidden = !!recent.length;
      $('dbChallengeHistoryList').replaceChildren(...recent.map(entry => {
        const row = document.createElement('li');
        const result = Number.isFinite(entry.net) ? money.format(entry.net) : '—';
        const tag = entry.mode === 'daily' ? (entry.uploaded ? ' · 已上榜' : ' · 未上榜') : ' · 随机练习';
        row.textContent = `${entry.day} · ${entry.symbol} · 挑战净盈亏 ${result} · ${fmtR(entry.r)}${tag}`;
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
          say(`服务器当前题目日期为 ${dailyStatus.issueDay}，请检查本机时间后重试。`, true);
          return;
        }
        if (dailyRun?.questionVersion !== dailyStatus.questionVersion || (dailyStatus.unlocked && dailyRun?.submitted)) dailyRun = null;
        dailyPlayed = dailyRun ? !!dailyRun.submitted : Boolean(dailyStatus.attempted || dailyStatus.completed);
        setEnabled(true);
      }).catch(() => {});
    } catch (error) {
      if (isCurrent(attempt)) {
        say(`无法读取本地行情。${error.message}`, true);
        $('dbChallengeHistoryEmpty').textContent = '成绩暂时无法读取';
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
      lbStatus.textContent = '纯离线本地模式不可用每日排行榜。';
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
    lbStatus.textContent = '正在读取排行榜…';
    lbNote.textContent = '';
    lbList.replaceChildren();
    try {
      const data = await fetchLeaderboard(scope);
      if (attempt !== lbAttempt) return;
      const entries = data.entries || [];
      if (scope === 'day') {
        lbNote.textContent = `${data.issueDay || dayKeyNow()}（北京时间） · 今日题 R 值（在线结算，同日首次有效）`;
      } else if (scope === 'week') {
        lbNote.textContent = `${data.weekStart || ''} ~ ${data.weekEnd || ''} · 累计 R（至少 ${data.minGames || 3} 局）`;
      } else {
        lbNote.textContent = `总榜累计 R（至少 ${data.minGames || 3} 局）`;
      }
      if (!entries.length) {
        lbStatus.textContent = '暂时还没有上榜成绩。';
        return;
      }
      lbStatus.hidden = true;
      lbList.replaceChildren(...entries.map(entry => {
        const row = document.createElement('li');
        row.className = 'db-lb-row' + (entry.isMe ? ' me' : '');
        const cells = [`#${entry.rank}`, entry.nickname || '—', fmtSignedR(entry.r)];
        if (scope === 'day') cells.push(`${money.format(entry.net ?? 0)} · ${entry.trades ?? 0} 笔`);
        else cells.push(`${entry.games ?? 0} 局`);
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
      lbStatus.textContent = `排行榜暂不可用：${error.message || error}`;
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
    $('dbDailyIssueClock').textContent = `当前题目：${clock.issueDay}（北京时间） · 每日北京 00:00 换题 · 下次刷新 ${reset}（北京时间）`;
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
    say('正在从服务端获取今日题目…');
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
            if (dayKeyNow() === day) say(score.rankable ? '成绩已上榜。' : '成绩已确认，本局未达到排名条件。');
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
    if (mode === 'daily' && offlineMode) { say('纯离线本地模式不可用每日一题，联网登录账号后可用。', true); return; }
    if (mode === 'daily') {
      if (dailyButton.disabled || dailyPlayed) { say('今日挑战已挑战过，明天再来。', true); return; }
      return launchDaily();
    }
    if (!profiles.length) return;
    const symbol = selectedSymbol();
    const candidates = symbol ? profiles.filter(profile => profile.symbol === symbol) : profiles;
    const day = dayKeyNow();
    const first = Math.floor(Math.random() * candidates.length);
    const attempt = version;
    setEnabled(false);
    say('正在查找可用题目…');
    try {
      for (let offset = 0; offset < candidates.length; offset++) {
        const profile = candidates[(first + offset) % candidates.length];
        const challenge = await makeChallenge({ profile, source: new BarSource(profile), mode, day });
        if (!isCurrent(attempt)) return;
        if (!challenge) continue;
        launchEditor(profile, mode, challenge);
        return;
      }
      throw new Error(symbol ? `${symbol} 没有找到可用的挑战行情，请换个品种。` : '本地行情中没有找到可用的交易日。');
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
