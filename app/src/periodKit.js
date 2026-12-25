// Native-style timeframe picker with favorites (favorites stay inline, not folded
// into the dropdown) while keeping the original #periods buttons as command targets.
import { uiEnabled } from './uiKit.js';
import { kvGet, kvSet } from './db.js';
import { t as tr } from './i18n.js';

const FAV_KEY = 'ui:periodFavs';
const DEFAULT_FAVS = ['1m', '5m', '15m', '30m', '1h', '4h'];
const GROUPS = [
  { key: 'minutes', keys: ['1m', '5m', '15m', '30m'] },
  { key: 'hours', keys: ['1h', '4h'] },
  { key: 'days', keys: ['1d'] }
];

let root = null, nav = null, favsEl = null, trigger = null, menu = null;
let favs = new Set(DEFAULT_FAVS);
let loaded = false;

const btns = () => (nav ? [...nav.querySelectorAll('button[data-key]')] : []);
const activeKey = () => btns().find(b => b.classList.contains('active'))?.dataset.key;
const labelOf = key => (btns().find(b => b.dataset.key === key)?.textContent || key).trim();
const keys = () => btns().map(b => b.dataset.key);

function saveFavs() {
  kvSet(FAV_KEY, [...favs]).catch(() => {});
}

function activate(key) {
  const b = btns().find(x => x.dataset.key === key);
  if (b && !b.classList.contains('active')) {
    b.click();
    Promise.resolve().then(syncPeriodToggle);
  }
  closeMenu();
}

function starFor(key) {
  const star = document.createElement('button');
  star.type = 'button';
  star.className = 'tf-star';
  star.dataset.star = key;
  const paint = () => {
    const on = favs.has(key);
    star.textContent = on ? '★' : '☆';
    star.classList.toggle('on', on);
    star.setAttribute('aria-pressed', String(on));
    const action = on ? tr('period.removeFav') : tr('period.addFav');
    star.setAttribute('aria-label', tr('period.starAria', { action, label: labelOf(key) }));
    star.title = on ? tr('period.removeFav') : tr('period.addFavTitle');
  };
  paint();
  star.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (favs.has(key)) favs.delete(key); else favs.add(key);
    saveFavs();
    paint();
    renderFavorites();
    syncPeriodToggle();
  });
  star._paint = paint;
  return star;
}

function renderFavorites() {
  if (!favsEl) return;
  favsEl.innerHTML = '';
  const current = activeKey();
  for (const key of keys()) {
    if (!favs.has(key)) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tf-fav' + (key === current ? ' active' : '');
    b.dataset.key = key;
    b.textContent = labelOf(key);
    b.title = tr('period.favTitle', { label: labelOf(key) });
    b.addEventListener('click', () => activate(key));
    favsEl.appendChild(b);
  }
}

function buildMenu() {
  menu = document.createElement('div');
  menu.className = 'tf-menu';
  menu.hidden = true;
  menu.setAttribute('role', 'menu');
  const allKeys = keys();
  for (const group of GROUPS) {
    const groupKeys = group.keys.filter(k => allKeys.includes(k));
    if (!groupKeys.length) continue;
    const title = document.createElement('div');
    title.className = 'tf-group-title';
    title.textContent = tr(`period.group.${group.key}`);
    menu.appendChild(title);
    const grid = document.createElement('div');
    grid.className = 'tf-grid';
    for (const key of groupKeys) {
      const wrap = document.createElement('div');
      wrap.className = 'tf-opt';
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'tf-item';
      item.dataset.slot = 'select-item';
      item.dataset.key = key;
      item.setAttribute('role', 'menuitemradio');
      item.textContent = labelOf(key);
      item.addEventListener('click', () => activate(key));
      const star = starFor(key);
      wrap.append(item, star);
      grid.appendChild(wrap);
    }
    menu.appendChild(grid);
  }
}

function closeMenu() {
  if (menu) menu.hidden = true;
  trigger?.setAttribute('aria-expanded', 'false');
}

function toggleMenu() {
  if (!menu) return;
  const open = menu.hidden;
  menu.hidden = !open;
  trigger?.setAttribute('aria-expanded', String(open));
}

function onDocPointer(e) {
  if (!root || root.contains(e.target)) return;
  closeMenu();
}

function loadFavs() {
  if (loaded) return;
  loaded = true;
  kvGet(FAV_KEY).then(v => {
    if (Array.isArray(v)) {
      const valid = new Set(keys());
      favs = new Set(v.filter(k => valid.has(k)));
      // refresh star buttons and inline favorites after async load
      menu?.querySelectorAll('.tf-star[data-star]').forEach(s => s._paint?.());
      renderFavorites();
      syncPeriodToggle();
    }
  }).catch(() => {});
}

export function mountPeriodToggle() {
  if (!uiEnabled) return null;
  nav = document.getElementById('periods');
  if (!nav || !nav.children.length) return null;
  if (!root) {
    root = document.createElement('div');
    root.className = 'tt-period-picker';
    favsEl = document.createElement('div');
    favsEl.className = 'tf-favs';
    trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'tf-trigger';
    trigger.dataset.slot = 'select-trigger';
    trigger.setAttribute('aria-label', tr('period.triggerAria'));
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.innerHTML = '<span class="tf-current-text"></span><svg class="tf-caret" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2 3.6 5 6.6l3-3"/></svg>';
    trigger.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(); });
    buildMenu();
    root.append(favsEl, trigger, menu);
    nav.dataset.kitified = '1';
    nav.style.display = 'none';
    nav.after(root);
    document.addEventListener('pointerdown', onDocPointer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
    loadFavs();
  }
  syncPeriodToggle();
  return root;
}

export function syncPeriodToggle() {
  if (!uiEnabled || !root) return;
  const key = activeKey();
  if (!key) return;
  const label = labelOf(key);
  const cur = trigger?.querySelector('.tf-current-text');
  if (cur && cur.textContent !== label) cur.textContent = label;
  trigger?.classList.toggle('in-fav', favs.has(key));
  renderFavorites();
  if (menu) {
    menu.querySelectorAll('[data-slot="select-item"]').forEach(it => {
      const on = it.dataset.key === key;
      it.classList.toggle('active', on);
      it.setAttribute('aria-checked', String(on));
    });
    menu.querySelectorAll('.tf-star[data-star]').forEach(s => s._paint?.());
  }
}
