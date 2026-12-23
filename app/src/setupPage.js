import { initUiKit, uiEnabled } from './uiKit.js';
import { applyThemeMode, loadTheme, saveTheme } from './theme.js';

const route = document.body.dataset.setup;
const header = document.getElementById('setupNav');
header.innerHTML = `
  <a class="db-brand" href="dashboard.html"><span class="db-mark">◧</span> TraderTrain</a>
  <nav class="db-nav" aria-label="主导航">
    <a href="dashboard.html">控制台</a>
    <a href="challenge.html" data-setup-route="challenge">挑战</a>
    <a href="propfirm.html" data-setup-route="pf">PF 考试</a>
    <a href="strategy.html" data-setup-route="strategy">策略回测</a>
    <a href="factor.html" data-setup-route="factor">因子实验室</a>
    <a href="course.html">课程</a>
    <a href="dashboard.html#data">数据</a>
    <a href="dashboard.html#help">教程</a>
  </nav>
  <div class="db-meta"><button class="db-icon" type="button" aria-label="切换明暗" title="切换明暗"></button></div>`;

const current = header.querySelector(`[data-setup-route="${route}"]`);
current.classList.add('on');
current.setAttribute('aria-current', 'page');

const themeButton = header.querySelector('button');
function renderTheme(theme) {
  applyThemeMode(theme);
  themeButton.textContent = document.documentElement.dataset.mode === 'light' ? '☀' : '☾';
}
renderTheme(await loadTheme());
if (uiEnabled) initUiKit();
themeButton.addEventListener('click', async () => {
  const theme = document.documentElement.dataset.mode === 'light' ? 'dark' : 'light';
  renderTheme(theme);
  await saveTheme(theme);
});

const content = document.getElementById('setupContent');
if (route === 'challenge') {
  const { mountChallengeSetup } = await import('./challengeSetupUi.js');
  mountChallengeSetup(content);
} else if (route === 'pf') {
  const { mountPfSetup } = await import('./pfSetupUi.js');
  mountPfSetup(content);
} else if (route === 'strategy') {
  const { mountStrategySetup } = await import('./strategySetupUi.js');
  mountStrategySetup(content);
} else if (route === 'factor') {
  const { mountFactorLab } = await import('./factorLabUi.js');
  mountFactorLab(content);
}

const ui = new URLSearchParams(location.search).get('ui');
if (ui) for (const link of document.querySelectorAll('a[href]')) {
  const url = new URL(link.href);
  url.searchParams.set('ui', ui);
  link.href = url;
}

document.body.dataset.ui = uiEnabled ? 'vela' : 'legacy';
