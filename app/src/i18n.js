// Lightweight app i18n: zh-CN / en-US. No framework dependency.
// Messages live in app/src/i18n/<locale>.js; zh-CN is the fallback dictionary.
export const SUPPORTED_LOCALES = ['zh-CN', 'en-US'];
export const DEFAULT_LOCALE = 'zh-CN';
export const LOCALE_KEY = 'ui:language';
export const LOCALE_LOCAL_KEY = 'tt:lang';

const LOCALE_LABELS = {
  'zh-CN': '简体中文',
  'en-US': 'English',
};

let currentLocale = DEFAULT_LOCALE;
let currentDict = null;
let fallbackDict = null;
let initPromise = null;
let warnedMissing = false;

export function normalizeLocale(value) {
  const raw = String(value || '').trim().toLowerCase().replace('_', '-');
  if (raw.startsWith('zh')) return 'zh-CN';
  if (raw.startsWith('en')) return 'en-US';
  return DEFAULT_LOCALE;
}

export function getLocale() {
  return currentLocale;
}

export function localeLabel(locale = currentLocale) {
  return LOCALE_LABELS[normalizeLocale(locale)] || locale;
}

export function velaLocaleFor(locale = currentLocale) {
  return normalizeLocale(locale) === 'zh-CN' ? 'zh-Hans' : 'en-US';
}

export function interpolate(text, params = {}) {
  return String(text ?? '').replace(/\{(\w+)\}/g, (match, name) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    const value = params[name];
    return value == null ? '' : String(value);
  });
}

export function translate(locale, key, params = {}, dict = null) {
  const loc = normalizeLocale(locale);
  let raw = null;
  if (dict && loc === currentLocale && Object.prototype.hasOwnProperty.call(dict, key)) raw = dict[key];
  if (raw == null && loc === currentLocale && currentDict && Object.prototype.hasOwnProperty.call(currentDict, key)) raw = currentDict[key];
  if (raw == null && fallbackDict && Object.prototype.hasOwnProperty.call(fallbackDict, key)) raw = fallbackDict[key];
  if (raw == null) {
    if (!warnedMissing && typeof console !== 'undefined') {
      warnedMissing = true;
      console.warn('[i18n] missing key:', key);
    }
    return key;
  }
  return interpolate(raw, params);
}

export function t(key, params = {}) {
  return translate(currentLocale, key, params, currentDict);
}

async function loadDictionary(locale) {
  const mod = await import(`./i18n/${locale}.js`);
  return mod.default || mod;
}

async function ensureFallback() {
  if (!fallbackDict) fallbackDict = await loadDictionary(DEFAULT_LOCALE);
  return fallbackDict;
}

function applyDocumentLocale(locale) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.lang = locale;
  document.documentElement.dir = 'ltr';
}

function readLocalLocale() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage.getItem(LOCALE_LOCAL_KEY);
  } catch { /* ignore */ }
  return null;
}

async function readStoredLocale() {
  const local = readLocalLocale();
  if (local) return local;
  try {
    const { kvGet } = await import('./db.js');
    if (typeof indexedDB !== 'undefined' || typeof window !== 'undefined') {
      return await kvGet(LOCALE_KEY);
    }
  } catch { /* ignore */ }
  return null;
}

function writeLocalLocale(locale) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LOCALE_LOCAL_KEY, locale);
  } catch { /* ignore */ }
}

async function writeStoredLocale(locale) {
  try {
    const { kvSet } = await import('./db.js');
    if (typeof indexedDB !== 'undefined' || typeof window !== 'undefined') {
      await kvSet(LOCALE_KEY, locale);
    }
  } catch { /* ignore */ }
}

export async function applyLocale(locale) {
  const next = normalizeLocale(locale);
  currentLocale = next;
  fallbackDict = await ensureFallback();
  currentDict = next === DEFAULT_LOCALE ? fallbackDict : await loadDictionary(next);
  applyDocumentLocale(next);
  return next;
}

export async function initI18n() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const stored = await readStoredLocale();
    const locale = normalizeLocale(stored || DEFAULT_LOCALE);
    await applyLocale(locale);
    writeLocalLocale(locale);
    return locale;
  })();
  try {
    return await initPromise;
  } catch (error) {
    initPromise = null;
    if (typeof console !== 'undefined') console.warn('[i18n] init failed:', error);
    await applyLocale(DEFAULT_LOCALE).catch(() => {});
    return DEFAULT_LOCALE;
  }
}

export async function setLocale(locale, { reload = true } = {}) {
  const next = normalizeLocale(locale);
  await applyLocale(next);
  writeLocalLocale(next);
  await writeStoredLocale(next);
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent('tt:locale', { detail: { locale: next } }));
    }
  } catch { /* ignore */ }
  if (reload && typeof location !== 'undefined' && typeof location.reload === 'function') {
    location.reload();
  }
  return next;
}

export function onLocaleChange(handler) {
  if (typeof window === 'undefined' || typeof handler !== 'function') return () => {};
  const listener = event => handler(event?.detail?.locale || getLocale());
  window.addEventListener('tt:locale', listener);
  return () => window.removeEventListener('tt:locale', listener);
}

function setAttr(el, attr, key) {
  if (!el || !attr || !key) return;
  const value = t(key);
  if (el.getAttribute(attr) !== value) el.setAttribute(attr, value);
}

export function applyDomI18n(root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const scope = root;
  const list = (selector) => {
    const out = [];
    if (typeof scope.matches === 'function' && scope.matches(selector)) out.push(scope);
    if (typeof scope.querySelectorAll === 'function') out.push(...scope.querySelectorAll(selector));
    return out;
  };
  for (const el of list('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) {
      const value = t(key);
      if (el.textContent !== value) el.textContent = value;
    }
  }
  for (const el of list('[data-i18n-placeholder]')) setAttr(el, 'placeholder', el.getAttribute('data-i18n-placeholder'));
  for (const el of list('[data-i18n-title]')) setAttr(el, 'title', el.getAttribute('data-i18n-title'));
  for (const el of list('[data-i18n-alt]')) setAttr(el, 'alt', el.getAttribute('data-i18n-alt'));
  for (const el of list('[data-i18n-aria-label]')) setAttr(el, 'aria-label', el.getAttribute('data-i18n-aria-label'));
}

export function formatNumber(value, options = {}) {
  try { return new Intl.NumberFormat(currentLocale, options).format(value); }
  catch { return String(value); }
}

export function formatDate(value, options = {}) {
  try { return new Intl.DateTimeFormat(currentLocale, options).format(value); }
  catch { return String(value); }
}

export function formatDateTime(value, options = {}) {
  try {
    return new Intl.DateTimeFormat(currentLocale, {
      dateStyle: 'medium', timeStyle: 'short', ...options,
    }).format(value);
  } catch { return String(value); }
}

export function createLanguageSelect(select) {
  if (!select) return null;
  select.innerHTML = '';
  for (const loc of SUPPORTED_LOCALES) {
    const option = document.createElement('option');
    option.value = loc;
    option.textContent = localeLabel(loc);
    select.appendChild(option);
  }
  select.value = currentLocale;
  select.setAttribute('aria-label', t('common.language'));
  select.title = t('common.language');
  return select;
}

export async function wireLanguageSelect(select) {
  if (!select) return;
  if (!select.options || select.options.length === 0) createLanguageSelect(select);
  else {
    select.value = currentLocale;
    select.setAttribute('aria-label', t('common.language'));
    select.title = t('common.language');
  }
  if (select.dataset.i18nWired === '1') return;
  select.dataset.i18nWired = '1';
  select.addEventListener('change', () => { void setLocale(select.value, { reload: true }); });
}

export function registerLocale(locale, messages = {}) {
  const loc = normalizeLocale(locale);
  if (!currentDict) currentDict = {};
  if (loc === currentLocale && messages && typeof messages === 'object') {
    Object.assign(currentDict, messages);
  }
}
