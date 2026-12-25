// 绘图样式面板 —— 第 7 批 7k 从 main.js 整段搬出，正文一行未改。
// 每个绘图工具的颜色 / 线型 / 粗细，加斐波那契层级与预设。
// 宿主依赖（state / $ / updateStatus / placeAt / toHexColor）由 initDrawStyleUi() 注入。

import { TOOLS } from './draw.js';
import { t as tr } from './i18n.js';
import {
  LINE_STYLE_OPTIONS, SIZE_OPTIONS, FIB_DEFAULT_LEVELS, FIB_PRESETS,
  defaultDrawStyles, saveDrawStyles, normalizeDrawStyles,
} from './drawStyles.js';

let state = null;
let $ = null;
let updateStatus = null;
let placeAt = null;
let toHexColor = null;

export function initDrawStyleUi(deps) {
  ({ state, $, updateStatus, placeAt, toHexColor } = deps);
}

function renderDrawStylePanel() {
  const st = state.drawStyles || defaultDrawStyles();
  const box = $('drawStyleRows');
  box.innerHTML = TOOLS.map(t => {
    const s = st[t.key] || {};
    return `<div class="ds-row">
      <span class="ds-name">${t.label}</span>
      <input type="color" class="swatch" data-color="${t.key}" value="${toHexColor(s.color)}" title="${tr('drawStyle.colorTitle')}">
      <select data-style="${t.key}" title="${tr('drawStyle.lineTitle')}">${LINE_STYLE_OPTIONS.map(o => `<option value="${o.key}"${s.style === o.key ? ' selected' : ''}>${o.label}</option>`).join('')}</select>
      <select data-size="${t.key}" title="${tr('drawStyle.sizeTitle')}">${SIZE_OPTIONS.map(n => `<option value="${n}"${Number(s.size) === n ? ' selected' : ''}>${n}px</option>`).join('')}</select>
      <button class="ds-reset" data-reset="${t.key}" title="${tr('drawStyle.resetTitle')}">⟲</button>
    </div>`;
  }).join('');

  box.querySelectorAll('input[data-color]').forEach(el => {
    el.oninput = () => setDrawStyle(el.dataset.color, { color: el.value });
  });
  box.querySelectorAll('select[data-style]').forEach(el => {
    el.onchange = () => setDrawStyle(el.dataset.style, { style: el.value });
  });
  box.querySelectorAll('select[data-size]').forEach(el => {
    el.onchange = () => setDrawStyle(el.dataset.size, { size: Number(el.value) });
  });
  box.querySelectorAll('button[data-reset]').forEach(el => {
    el.onclick = () => {
      const key = el.dataset.reset;
      const d = defaultDrawStyles()[key];
      state.drawStyles[key] = { ...d };
      commitDrawStyles();
      renderDrawStylePanel();
    };
  });

  // 斐波那契层级
  const lv = st.fibonacciLine?.levels || FIB_DEFAULT_LEVELS;
  $('fibLevels').innerHTML = lv.map((n, i) =>
    `<span class="ds-chip"><b>${(n * 100).toFixed(1)}%</b><button data-lv="${i}" title="${tr('drawStyle.deleteTitle')}">×</button></span>`
  ).join('') || '<span class="pl-hint">' + tr('drawStyle.noLevels') + '</span>';
  $('fibLevels').querySelectorAll('button[data-lv]').forEach(b => {
    b.onclick = () => {
      const i = Number(b.dataset.lv);
      const next = lv.slice();
      next.splice(i, 1);
      if (!next.length) { updateStatus(tr('drawStyle.minLevel'), true); return; }
      state.drawStyles.fibonacciLine.levels = next;
      commitDrawStyles();
      renderDrawStylePanel();
    };
  });
  $('fibPresets').innerHTML = FIB_PRESETS.map((p, i) =>
    `<button class="btn ghost" data-preset="${i}">${p.label}</button>`).join('');
  $('fibPresets').querySelectorAll('button[data-preset]').forEach(b => {
    b.onclick = () => {
      const p = FIB_PRESETS[Number(b.dataset.preset)];
      state.drawStyles.fibonacciLine.levels = p.levels.slice();
      commitDrawStyles();
      renderDrawStylePanel();
    };
  });
}

function setDrawStyle(toolKey, patch) {
  state.drawStyles[toolKey] = { ...state.drawStyles[toolKey], ...patch };
  commitDrawStyles();
}

function commitDrawStyles() {
  state.drawStyles = normalizeDrawStyles(state.drawStyles);
  saveDrawStyles(state.drawStyles);
  // 已有绘图按新样式重画
  try { state.draw?.restore(); } catch {}
}

function addFibLevel() {
  const raw = $('fibLevelInput').value.trim();
  if (!raw) return;
  let v = Number(raw);
  if (!Number.isFinite(v)) { updateStatus(tr('drawStyle.badLevel'), true); return; }
  if (v > 2 && v <= 200) v = v / 100;          // 允许直接输入 70.5 表示 70.5%
  if (v < -1 || v > 3) { updateStatus(tr('drawStyle.rangeLevel'), true); return; }
  const levels = (state.drawStyles.fibonacciLine.levels || []).slice();
  if (levels.some(n => Math.abs(n - v) < 1e-9)) { updateStatus(tr('drawStyle.dupLevel'), true); return; }
  levels.push(v);
  levels.sort((a, b) => b - a);
  state.drawStyles.fibonacciLine.levels = levels.slice(0, 16);
  $('fibLevelInput').value = '';
  commitDrawStyles();
  renderDrawStylePanel();
}

function openDrawStylePanel() {
  renderDrawStylePanel();
  const el = $('drawStylePanel');
  if (!el.hidden) return;
  const r = $('tools').getBoundingClientRect();
  placeAt(el, Math.round(Math.min(r.left, window.innerWidth - 360)), Math.round(r.bottom + 8));
}

function closeDrawStylePanel() { $('drawStylePanel').hidden = true; }

function wireDrawStylePanel() {
  $('closeDrawStyle').onclick = closeDrawStylePanel;
  $('drawStyleDone').onclick = closeDrawStylePanel;
  $('fibLevelAdd').onclick = addFibLevel;
  $('fibLevelInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addFibLevel(); });
  document.addEventListener('mousedown', (e) => {
    const el = $('drawStylePanel');
    if (el.hidden) return;
    if (el.contains(e.target) || $('tools').contains(e.target)) return;
    closeDrawStylePanel();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('drawStylePanel').hidden) closeDrawStylePanel();
  });
}


export {
  renderDrawStylePanel, setDrawStyle, commitDrawStyles, addFibLevel,
  openDrawStylePanel, closeDrawStylePanel, wireDrawStylePanel
};
