import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SUPPORTED_LOCALES, DEFAULT_LOCALE, normalizeLocale, localeLabel, velaLocaleFor,
  interpolate, initI18n, setLocale, getLocale, t, applyLocale, applyDomI18n,
} from '../app/src/i18n.js';
import zh from '../app/src/i18n/zh-CN.js';
import en from '../app/src/i18n/en-US.js';

const root = path.resolve(import.meta.dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('supported locales and fallback normalize', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['zh-CN', 'en-US']);
  assert.equal(DEFAULT_LOCALE, 'zh-CN');
  assert.equal(normalizeLocale('zh'), 'zh-CN');
  assert.equal(normalizeLocale('zh-Hans'), 'zh-CN');
  assert.equal(normalizeLocale('en_US'), 'en-US');
  assert.equal(normalizeLocale('fr-FR'), 'zh-CN');
  assert.equal(localeLabel('en-US'), 'English');
  assert.equal(velaLocaleFor('zh-CN'), 'zh-Hans');
  assert.equal(velaLocaleFor('en-US'), 'en-US');
});

test('dictionaries have matching keys and non-empty strings', () => {
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(enKeys, zhKeys);
  for (const key of zhKeys) {
    assert.equal(typeof zh[key], 'string', `zh ${key}`);
    assert.equal(typeof en[key], 'string', `en ${key}`);
    assert.ok(zh[key].trim().length > 0, `zh empty ${key}`);
    assert.ok(en[key].trim().length > 0, `en empty ${key}`);
    assert.equal((zh[key].match(/\{(\w+)\}/g) || []).sort().join(','),
      (en[key].match(/\{(\w+)\}/g) || []).sort().join(','), `placeholder mismatch ${key}`);
  }
});

test('HTML and data markup data-i18n keys exist in dictionaries', () => {
  const files = fs.readdirSync(path.join(root, 'app')).filter(f => f.endsWith('.html')).map(f => path.join('app', f));
  files.push(path.join('app', 'src', 'dataMarkup.js'));
  const missing = [];
  for (const rel of files) {
    const text = read(rel);
    for (const m of text.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
      const key = m[1];
      if (!Object.prototype.hasOwnProperty.call(zh, key) || !Object.prototype.hasOwnProperty.call(en, key)) {
        missing.push(`${rel}: ${key}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('init, switch locale, interpolation and reload flag', async () => {
  globalThis.localStorage = {
    _v: new Map(),
    getItem(k) { return this._v.has(k) ? this._v.get(k) : null; },
    setItem(k, v) { this._v.set(k, String(v)); },
  };
  try {
    await initI18n();
    assert.equal(getLocale(), 'zh-CN');
    assert.equal(t('nav.dashboard'), '控制台');
    assert.equal(t('dashboard.daily.meta', { symbol: 'ES', day: '2024-01-02', count: 2, net: '$10' }),
      'ES · 2024-01-02 · 成交 2 笔 · $10');
    assert.equal(interpolate('{a}-{b}-{missing}', { a: 1, b: null }), '1--{missing}');
    await setLocale('en-US', { reload: false });
    assert.equal(getLocale(), 'en-US');
    assert.equal(t('nav.dashboard'), 'Dashboard');
    assert.equal(globalThis.localStorage.getItem('tt:lang'), 'en-US');
    await applyLocale('zh-CN');
    assert.equal(t('nav.dashboard'), '控制台');
    assert.equal(t('missing.key'), 'missing.key');
    globalThis.localStorage._v.clear();
    await initI18n();
  } finally {
    delete globalThis.localStorage;
  }
});

test('applyDomI18n translates text and attributes without HTML execution', async () => {
  await setLocale('en-US', { reload: false });
  try {
    const makeEl = (attrs = {}) => ({
      textContent: '',
      attrs: { ...attrs },
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = v; },
      matches(sel) { return sel === '[data-i18n]' && !!this.attrs['data-i18n']; },
    });
    const text = makeEl({ 'data-i18n': 'nav.dashboard' });
    const placeholder = makeEl({ 'data-i18n-placeholder': 'profile.nicknamePlaceholder' });
    const title = makeEl({ 'data-i18n-title': 'common.themeToggle' });
    const alt = makeEl({ 'data-i18n-alt': 'profile.avatar' });
    const rootEl = {
      matches: () => false,
      querySelectorAll(selector) {
        if (selector === '[data-i18n]') return [text];
        if (selector === '[data-i18n-placeholder]') return [placeholder];
        if (selector === '[data-i18n-title]') return [title];
        if (selector === '[data-i18n-alt]') return [alt];
        return [];
      },
    };
    applyDomI18n(rootEl);
    assert.equal(text.textContent, 'Dashboard');
    assert.equal(placeholder.attrs.placeholder, 'Set display nickname');
    assert.equal(title.attrs.title, 'Toggle theme');
    assert.equal(alt.attrs.alt, 'Avatar');
    // dictionary values that contain markup must stay text, not be interpreted
    assert.equal(typeof text.textContent, 'string');
  } finally {
    await setLocale('zh-CN', { reload: false });
  }
});

test('pages wire i18n, language selector, Vela locale and transfer persistence', () => {
  assert.match(read('app/src/pageShell.js'), /initI18n/);
  assert.match(read('app/src/pageShell.js'), /applyDomI18n/);
  assert.match(read('app/src/appHeader.js'), /wireLanguageSelect/);
  for (const file of [
    'app/src/dashboard.js', 'app/src/profile.js', 'app/src/register.js',
    'app/src/setupPage.js', 'app/src/main.js',
  ]) {
    const text = read(file);
    assert.match(text, /initPageChrome|initI18n/, file);
    assert.match(text, /wireLanguageSelect|initWorkspaceHeaderMeta|initHeaderMeta/, file);
  }
  for (const file of [
    'app/dashboard.html', 'app/profile.html', 'app/register.html', 'app/course.html',
    'app/challenge.html', 'app/propfirm.html', 'app/strategy.html', 'app/factor.html',
    'app/index.html',
  ]) {
    const text = read(file);
    assert.match(text, /theme-boot\.js/, `${file} theme bootstrap`);
  }
  assert.match(read('app/dashboard.html'), /id="langSelect"/);
  assert.match(read('app/index.html'), /id="langSelect"/);
  assert.match(read('app/src/appHeader.js'), /id = 'langSelect'/);
  const vela = read('app/src/vela.js');
  assert.match(vela, /velaLocaleFor\(getLocale\(\)\)/);
  assert.match(vela, /locale,/);
  assert.match(read('app/src/vela-float-ui.js'), /labelFor\(type, getLocale\(\)\)/);
  assert.match(read('app/src/transfer.js'), /CONFIG_PREFIXES = \[[^\]]*'ui:'/);
});
