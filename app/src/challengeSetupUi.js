import { CHALLENGE_CLOSE, CHALLENGE_OPEN, dayKeyNow, loadChallengeHistory, makeChallenge, seedFrom } from './challenge.js';
import { fmtR } from './dashboardModel.js';
import { getProfiles, kvGet } from './db.js';
import { BarSource } from './source.js';
import { createButton, uiEnabled } from './uiKit.js';

export const CHALLENGE_LAUNCH_KEY = 'tt:challenge-launch';
export const CHALLENGE_LAUNCH_ERROR = 'tt:challenge-launch-error';
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'exceptZero' });

export function mountChallengeSetup(root) {
  document.getElementById('setupIntro').textContent = `纽约时间 ${CHALLENGE_OPEN} 开始，${CHALLENGE_CLOSE} 结算。开仓必须带止损。`;
  root.innerHTML = `<div class="db-challenge-rows">
    <section class="db-challenge-row" aria-labelledby="dbChallengeDailyTitle">
      <div class="db-challenge-summary">
        <span class="db-challenge-icon daily" aria-hidden="true"></span>
        <div><h2 id="dbChallengeDailyTitle">每日一题</h2><p>按纽约日期从本地历史行情出题，完成后计入成绩。</p></div>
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

  const dailyButton = actionButton('dbChallengeDailyStart', '开始今天这局', 'daily', $('dbChallengeDailyActions'));
  const randomButton = actionButton('dbChallengeRandomStart', '抽一题', 'random', $('dbChallengeRandomActions'));
  const isCurrent = attempt => attempt === version;
  const setEnabled = enabled => { symbols.disabled = dailyButton.disabled = randomButton.disabled = !enabled; };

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
      const [saved, history] = await Promise.all([getProfiles(), loadChallengeHistory(kvGet)]);
      if (!isCurrent(attempt)) return;
      profiles = saved.filter(p => p?.symbol && Number.isFinite(p.first) && Number.isFinite(p.last) && p.last > p.first)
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
        row.textContent = `${entry.day} · ${entry.symbol} · 挑战净盈亏 ${result} · ${fmtR(entry.r)}`;
        return row;
      }));
      const error = globalThis.sessionStorage.getItem(CHALLENGE_LAUNCH_ERROR);
      globalThis.sessionStorage.removeItem(CHALLENGE_LAUNCH_ERROR);
      say(error || '', !!error);
      setEnabled(profiles.length > 0);
    } catch (error) {
      if (isCurrent(attempt)) {
        say(`无法读取本地行情。${error.message}`, true);
        $('dbChallengeHistoryEmpty').textContent = '成绩暂时无法读取';
      }
    }
  }

  async function launch(mode) {
    if (dailyButton.disabled) return;
    const symbol = mode === 'random' ? selectedSymbol() : '';
    const candidates = symbol ? profiles.filter(profile => profile.symbol === symbol) : profiles;
    const day = dayKeyNow();
    const first = mode === 'daily' ? seedFrom(day) % candidates.length : Math.floor(Math.random() * candidates.length);
    const attempt = version;
    setEnabled(false);
    say('正在查找可用题目…');
    try {
      for (let offset = 0; offset < candidates.length; offset++) {
        const profile = candidates[(first + offset) % candidates.length];
        const challenge = await makeChallenge({ profile, source: new BarSource(profile), mode, day });
        if (!isCurrent(attempt)) return;
        if (!challenge) continue;
        const url = new URL('index.html', location.href);
        const ui = new URLSearchParams(location.search).get('ui');
        if (ui) url.searchParams.set('ui', ui);
        url.searchParams.set('launch', 'challenge');
        globalThis.sessionStorage.setItem(CHALLENGE_LAUNCH_KEY, JSON.stringify({ profileId: profile.id, mode, challenge }));
        location.assign(url);
        return;
      }
      throw new Error(symbol ? `${symbol} 没有找到可用的挑战行情，请换个品种。` : '本地行情中没有找到可用的交易日。');
    } catch (error) {
      if (isCurrent(attempt)) { say(error.message, true); setEnabled(true); }
    }
  }
  window.addEventListener('pagehide', () => { version++; });
  window.addEventListener('pageshow', event => { if (event.persisted) load(++version); });
  load(++version);
}
