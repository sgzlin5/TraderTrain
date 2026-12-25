import { initUiKit, uiEnabled } from './uiKit.js';
import { applyThemeMode, loadTheme, saveTheme } from './theme.js';
import { initI18n, applyDomI18n, t, wireLanguageSelect } from './i18n.js';

await initI18n();
const route = document.body.dataset.setup;
const pageTitles = {
  challenge: 'page.challenge.title', pf: 'page.pf.title',
  strategy: 'page.strategy.title', factor: 'page.factor.title',
};
if (pageTitles[route]) document.title = t(pageTitles[route]);
const header = document.getElementById('setupNav');
header.innerHTML = `
  <a class="db-brand" href="dashboard.html"><span class="db-mark">◧</span> TraderTrain</a>
  <nav class="db-nav" aria-label="${t('nav.aria')}">
    <a href="dashboard.html" data-i18n="nav.dashboard">${t('nav.dashboard')}</a>
    <a href="challenge.html" data-setup-route="challenge" data-i18n="nav.challenge">${t('nav.challenge')}</a>
    <a href="propfirm.html" data-setup-route="pf" data-i18n="nav.pf">${t('nav.pf')}</a>
    <a href="strategy.html" data-setup-route="strategy" data-i18n="nav.strategy">${t('nav.strategy')}</a>
    <a href="factor.html" data-setup-route="factor" data-i18n="nav.factor">${t('nav.factor')}</a>
    <a href="course.html" data-i18n="nav.course">${t('nav.course')}</a>
    <a href="dashboard.html#data" data-i18n="nav.data">${t('nav.data')}</a>
    <a href="dashboard.html#help" data-i18n="nav.help">${t('nav.help')}</a>
  </nav>
  <div class="db-meta">
    <select id="langSelect" class="db-lang" aria-label="Language"></select>
    <button class="db-icon" type="button" aria-label="${t('common.themeToggle')}" title="${t('common.themeToggle')}"></button>
  </div>`;
wireLanguageSelect(header.querySelector('#langSelect'));
applyDomI18n(document);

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
