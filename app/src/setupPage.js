import { t } from './i18n.js';
import { initPageChrome } from './pageShell.js';
import { mountAppHeader, initHeaderMeta } from './appHeader.js';

await initPageChrome();
const route = document.body.dataset.setup;
const pageTitles = {
  challenge: 'page.challenge.title', pf: 'page.pf.title',
  strategy: 'page.strategy.title', factor: 'page.factor.title',
};
if (pageTitles[route]) document.title = t(pageTitles[route]);
const header = document.getElementById('setupNav');
const mounted = mountAppHeader(header, { active: route, variant: 'full' });
initHeaderMeta(mounted.meta, { showAvatar: true });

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
  try {
    const url = new URL(link.getAttribute('href'), location.href);
    url.searchParams.set('ui', ui);
    link.href = url.href;
  } catch { /* keep relative link */ }
}
