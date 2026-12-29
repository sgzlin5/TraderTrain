import { initI18n, applyDomI18n } from './i18n.js';
import { uiEnabled, initUiKit } from './uiKit.js';
import { applyThemeMode, loadTheme, localTheme } from './theme.js';

/** Shared page bootstrap: early theme/UI kit, i18n, and current theme sync. */
export async function initPageChrome() {
  const initialTheme = localTheme();
  if (initialTheme) applyThemeMode(initialTheme);
  if (uiEnabled) initUiKit(document.body);
  delete document.documentElement.dataset.uiPre;
  document.body.dataset.ui = uiEnabled ? 'vela' : 'legacy';
  await initI18n();
  applyDomI18n(document);
  applyThemeMode(initialTheme || await loadTheme());
}
