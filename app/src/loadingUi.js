// 图表加载遮罩与指标图例加载点：对应用户参考的 Vela 应用加载动画。
// 数据加载时显示居中粒子加载动画 +「加载中 SYMBOL · 周期」；
// 指标重算/添加时在图例标题右侧显示 Vela 风格三点动画。

const MIN_SHOW_MS = 180;
const entries = new Map();          // key(app 或 'global') -> cell element | null
const flashTimers = new WeakMap();  // cell -> timeout id
let shownAt = 0;
let hideTimer = null;
let observer = null;
let observerRaf = 0;

const $id = (id) => document.getElementById(id);

function activeCell() {
  return document.querySelector('#chart .cell.active') || document.querySelector('#chart .cell');
}

function legendRows(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  return [...root.querySelectorAll('[data-vela-pane] > div')];
}

function decorateRow(row, on) {
  if (!row || !row.children || row.children.length < 2) return;
  if (!on) {
    try { row.classList.remove('tt-legend-loading'); } catch {}
    row.querySelector(':scope > .tt-leg-dots')?.remove();
    return;
  }
  const title = row.children[0];
  if (!title || !String(title.textContent || '').trim()) return;
  const kids = [...row.children].filter(k => k.tagName === 'SPAN');
  if (kids.length >= 4) {
    kids[kids.length - 2].classList.add('tt-leg-values');
    kids[kids.length - 1].classList.add('tt-leg-ctrls');
  }
  if (!row.querySelector(':scope > .tt-leg-dots')) {
    const dots = document.createElement('span');
    dots.className = 'tt-leg-dots';
    dots.setAttribute('aria-hidden', 'true');
    dots.innerHTML = '<i></i><i></i><i></i>';
    title.insertAdjacentElement('afterend', dots);
  }
  row.classList.add('tt-legend-loading');
}

function decorateRoot(root, on) {
  if (!root) return;
  if (!on) {
    try { root.classList.remove('tt-chart-loading'); } catch {}
    for (const row of legendRows(root)) decorateRow(row, false);
    return;
  }
  try { root.classList.add('tt-chart-loading'); } catch {}
  for (const row of legendRows(root)) decorateRow(row, true);
}

function stopObserver() {
  if (observer) { try { observer.disconnect(); } catch {} observer = null; }
  if (observerRaf) { window.cancelAnimationFrame(observerRaf); observerRaf = 0; }
}

function startObserver() {
  if (observer || typeof MutationObserver === 'undefined') return;
  const root = $id('chart');
  if (!root) return;
  observer = new MutationObserver(() => {
    if (!entries.size || observerRaf) return;
    observerRaf = window.requestAnimationFrame(() => {
      observerRaf = 0;
      if (!entries.size) return;
      for (const cell of new Set(entries.values())) {
        if (cell && cell.isConnected) decorateRoot(cell, true);
      }
    });
  });
  try { observer.observe(root, { childList: true, subtree: true }); } catch {}
}

function setOverlayMeta(symbol, timeframe) {
  const meta = $id('chartLoadingMeta');
  if (!meta) return;
  const sym = String(symbol || '').trim();
  const tf = String(timeframe || '').trim();
  if (!sym && !tf) { meta.textContent = ''; return; }
  meta.textContent = sym && tf ? ` ${sym} · ${tf}` : sym ? ` ${sym}` : ` · ${tf}`;
}

function showOverlay(symbol, timeframe) {
  setOverlayMeta(symbol, timeframe);
  const box = $id('chartLoading');
  if (!box) return;
  box.hidden = false;
  box.setAttribute('aria-busy', 'true');
  box.classList.remove('cl-leave');
  box.classList.add('cl-show');
}

function hideOverlayNow() {
  const box = $id('chartLoading');
  if (box) { box.hidden = true; box.setAttribute('aria-busy', 'false'); box.classList.remove('cl-show', 'cl-leave'); }
  setOverlayMeta('', '');
  for (const cell of [...document.querySelectorAll('#chart .tt-chart-loading')]) decorateRoot(cell, false);
  stopObserver();
}

/** 开始一次图表数据加载（Vela load:start / 图表挂载 / 重载窗口） */
export function beginChartLoad(info = {}, app = null) {
  const key = app || 'global';
  const cell = (app && app.container && app.container.nodeType === 1) ? app.container : activeCell();
  const first = entries.size === 0;
  if (first) shownAt = performance.now();
  entries.set(key, cell || null);
  clearTimeout(hideTimer);
  hideTimer = null;
  for (const c of new Set([...entries.values()].filter(Boolean))) decorateRoot(c, true);
  const sym = info?.symbol || app?.profile?.symbol || (cell?.querySelector('.cell-tag')?.textContent || '').split('·')[0]?.trim();
  const tf = info?.timeframe || app?.periodKey || '';
  showOverlay(sym, tf);
  startObserver();
}

/** 结束一次图表数据加载（load:end 或 historyComplete 之后） */
export function endChartLoad(info = {}, app = null) {
  const key = app || 'global';
  if (!entries.has(key)) return;
  entries.delete(key);
  const cell = app?.container && app.container.nodeType === 1 ? app.container : null;
  if (cell && ![...entries.values()].includes(cell) && !flashTimers.has(cell)) decorateRoot(cell, false);
  if (entries.size) return;
  clearTimeout(hideTimer);
  const wait = Math.max(0, MIN_SHOW_MS - (performance.now() - shownAt));
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (entries.size) return;
    hideOverlayNow();
  }, wait);
}

/** 强制清除加载态（启动失败/退出图表等） */
export function hideChartLoading() {
  clearTimeout(hideTimer); hideTimer = null;
  entries.clear();
  hideOverlayNow();
}

/** 添加/重算指标时的图例三点加载动画（短暂展示，避免同步计算看不到） */
export function flashIndicatorLoading(app = null, ms = 260) {
  const cell = (app && app.container && app.container.nodeType === 1) ? app.container : activeCell();
  if (!cell) return;
  decorateRoot(cell, true);
  clearTimeout(flashTimers.get(cell));
  flashTimers.set(cell, setTimeout(() => {
    flashTimers.delete(cell);
    if (entries.size) return;
    if (!cell.classList.contains('tt-chart-loading')) return;
    decorateRoot(cell, false);
  }, Math.max(120, Number(ms) || 260)));
}

/** 页面启动即展示（HTML 默认打开）；没有图表数据时可由调用方关闭 */
export function showStartupLoading() {
  const box = $id('chartLoading');
  if (!box) return;
  box.hidden = false;
  setOverlayMeta('', '');
}
