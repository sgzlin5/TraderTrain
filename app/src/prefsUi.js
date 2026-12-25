// 偏好落盘：配置存档（Ctrl+S 快照 / 启动恢复）、主题套用、主题下拉菜单
// —— 第 7 批 7i 从 main.js 搬出，正文一行未改。
// 宿主依赖由 initPrefsUi() 注入；脏标记（_dirty）随本模块迁走，main.js 只留同名薄壳。

import { saveConfigSnapshot } from './config.js';
import { t as tr } from './i18n.js';
import { THEMES, applyThemeMode, themeMeta, migrateLayoutColors, normalize, saveLayout, saveTheme } from './theme.js';
import { isMagnetOn, setMagnetOn } from './magnet.js';
import { normalizeDrawStyles, normalizeTemplateStore } from './drawStyles.js';

let state = null;
let $ = null;
let updateStatus = null;
let renderReplay = null;
let applyChartThemeAll = null;
let applyThemePaneLayout = null;
let syncLayoutUI = null;
let toolsState = null;
let placeTools = null;
let placeAt = null;

export function initPrefsUi(deps) {
  ({ state, $, updateStatus, renderReplay, applyChartThemeAll, applyThemePaneLayout,
     syncLayoutUI, toolsState, placeTools, placeAt } = deps);
}

/* ---------------- 配置存档（保存到本地） ---------------- */

let _dirty = false;
let _savedFlash = null;

function updateSaveDot() {
  const btn = $('btnSave');
  if (!btn) return;
  btn.classList.toggle('dirty', _dirty);
  btn.title = _dirty ? tr('prefs.dirty') : tr('prefs.saved');
}

function markDirty() {
  if (_dirty) return;
  _dirty = true;
  updateSaveDot();
}

function setDirty(v) { _dirty = !!v; updateSaveDot(); }

function collectWorkspace() {
  return {
    symbol: state.profile?.symbol || null,
    period: state.app?.periodKey || null,
    start: state.replay?.cursor || null,
    theme: state.theme,
    magnet: isMagnetOn(),
    layout: state.layout,
    drawStyles: state.drawStyles,
    drawTemplates: state.drawTemplates,
    tools: toolsState(),
    split: state.workspace ? { key: state.wsLayout, periods: state.workspace.cells.map(c => c.app.periodKey) } : null
  };
}

async function saveWorkspace(quiet = false) {
  const snap = await saveConfigSnapshot(collectWorkspace());
  if (!snap) { updateStatus(tr('prefs.saveUnavailable')); return null; }
  setDirty(false);
  const btn = $('btnSave');
  btn.classList.add('saved');
  clearTimeout(_savedFlash);
  _savedFlash = setTimeout(() => btn.classList.remove('saved'), 1200);
  if (!quiet) updateStatus(tr('prefs.savedAt', { time: new Date(snap.savedAt).toLocaleTimeString(tr('ind.dateLocale'), { hour12: false }) }));
  return snap;
}

/** 启动时按存档恢复（主题/版面/吸附/绘图样式/模板/工具栏/周期） */
async function applyWorkspaceSnapshot(snap) {
  if (!snap) return false;
  try {
    if (snap.theme) { state.theme = applyThemeMode(snap.theme); updateThemeButton(); }
    if (snap.layout) {
      state.layout = normalize(snap.layout);
      applyThemePaneLayout();
      syncLayoutUI();
    }
    if (typeof snap.magnet === 'boolean') setMagnetOn(snap.magnet);
    if (snap.drawStyles) {
      state.drawStyles = normalizeDrawStyles(snap.drawStyles);
      state.drawTemplates = snap.drawTemplates ? normalizeTemplateStore(snap.drawTemplates) : state.drawTemplates;
    }
    if (snap.tools) { state.tools = snap.tools; toolsState(); placeTools(); }
    if (snap.split && state.workspace && snap.split.key && snap.split.key !== state.wsLayout) {
      state.wsLayout = snap.split.key;
      state.wsPeriods = Array.isArray(snap.split.periods) ? snap.split.periods : null;
      await state.workspace.applyLayout(snap.split.key, { periods: state.wsPeriods });
      state.replay.setEmitter((s) => { renderReplay(s); updateStatus(); });
    }
    if (snap.period && state.app && snap.period !== state.app.periodKey) {
      await state.app.switchPeriod(snap.period);
      state.replay && (state.replay.bucket = null);
      if (state.draw) { state.draw.periodKey = snap.period; await state.draw.load(); }
    }
    return true;
  } catch (e) {
    console.warn('[config] 恢复失败', e?.message);
    return false;
  }
}

function wireSaveButton() {
  updateSaveDot();
  $('btnSave').onclick = () => saveWorkspace();
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      saveWorkspace();
    }
  });
}



/* ---------------- 主题 ---------------- */

function updateThemeButton() {
  const meta = themeMeta(state.theme);
  $('themeIcon').textContent = meta.mode === 'light' ? '☾' : '☀';
  $('btnTheme').title = tr('prefs.themeTitle', { label: meta.label });
}

async function setTheme(key) {
  const next = themeMeta(key).key;
  const prev = state.theme;
  state.theme = applyThemeMode(next);
  updateThemeButton();
  renderThemeMenu();
  await saveTheme(state.theme);
  markDirty();
  // 用户没改过涨跌色时，让它跟着主题走
  if (prev !== next) {
    state.layout = migrateLayoutColors(state.layout, prev, next);
    saveLayout(state.layout);
    markDirty();
    syncLayoutUI();
  }
  const chart = state.app?.chart;
  if (chart) {
    applyChartThemeAll();
    applyThemePaneLayout();             // 版面里自定义的涨跌色要重新盖回去
  }
}




/* ---------------- 主题下拉 ---------------- */

function renderThemeMenu() {
  const box = $('themeRows');
  if (!box) return;
  box.innerHTML = THEMES.map(t => {
    const s = t.swatch;
    const candles = `
      <i style="height:14px;background:${s.up}"></i>
      <i style="height:20px;background:${s.down}"></i>
      <i style="height:11px;background:${s.up};opacity:.85"></i>`;
    return `<button class="theme-row ${state.theme === t.key ? 'on' : ''}" data-theme="${t.key}" role="menuitemradio" aria-checked="${state.theme === t.key}">
      <span class="theme-prev" style="background:${s.bg};border-color:${s.line}">${candles}</span>
      <span class="theme-meta"><span class="theme-name">${t.label}</span><span class="theme-desc">${t.desc}</span></span>
    </button>`;
  }).join('');
  box.querySelectorAll('.theme-row').forEach(b => {
    b.onclick = async () => {
      await setTheme(b.dataset.theme);
      closeThemeMenu();
      updateStatus(tr('prefs.themeStatus', { label: themeMeta(state.theme).label }));
    };
  });
}

function closeThemeMenu() {
  $('themeMenu').hidden = true;
  $('btnTheme').classList.remove('on');
  $('btnTheme').setAttribute('aria-expanded', 'false');
}

function wireThemeMenu() {
  renderThemeMenu();
  $('btnTheme').onclick = (e) => {
    e.stopPropagation();
    const el = $('themeMenu');
    if (!el.hidden) { closeThemeMenu(); return; }
    renderThemeMenu();
    const r = $('btnTheme').getBoundingClientRect();
    placeAt(el, Math.round(r.right - 246), Math.round(r.bottom + 8));
    el.hidden = false;
    $('btnTheme').classList.add('on');
    $('btnTheme').setAttribute('aria-expanded', 'true');
  };
  document.addEventListener('mousedown', (e) => {
    if ($('themeMenu').hidden) return;
    if ($('themeMenu').contains(e.target) || $('btnTheme').contains(e.target)) return;
    closeThemeMenu();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('themeMenu').hidden) closeThemeMenu();
  });
}


export {
  markDirty, saveWorkspace, applyWorkspaceSnapshot, wireSaveButton,
  updateThemeButton, setTheme, renderThemeMenu, closeThemeMenu, wireThemeMenu
};
