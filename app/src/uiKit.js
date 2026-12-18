// vela-ui 接入层：唯一的组件来源 + 主题宿主 + 灰度开关（?ui=legacy 回到旧界面）。
// 页面里禁止直接 import 裸包名（@luxalgo/vela-ui/*）——一律从这里再导出。
import {
  createTheme, ensureUIHost, applyTheme,
  createButton, createCard, createBadge, createKbd, createEmpty,
  createTabs, createToggleGroup, createDropdownMenu, createTooltip, createDrawer, createFigure, createDataTable, createNumberInput, createSelect, createSwitch, createDialog,
  createToaster, toast
} from '../vendor/vela-ui/vela-ui.bundle.js';

/** ?ui=legacy 时整套 kit 不启用，界面维持旧实现 */
export const uiEnabled = typeof location !== 'undefined' && new URLSearchParams(location.search).get('ui') !== 'legacy';

/** Use Vela's own palette; keep the same typeface for Chinese labels. */
const common = {
  radius: 'md',
  font: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
};
export const theme = createTheme({ ...common, base: 'dark' });
const lightTheme = createTheme({ ...common, base: 'light' });
const currentTheme = () => document.documentElement.dataset.mode === 'light' ||
  (!document.documentElement.dataset.mode && new URLSearchParams(location.search).get('theme') === 'light') ? lightTheme : theme;

/**
 * 把现有元素「换成 kit 按钮」而不动它的监听器：
 * 原元素留在 DOM 里但视觉隐藏，点击新按钮等于点原元素（原元素上的所有行为原样生效）。
 */
export function kitifyButton(el, { variant = 'outline', size = 'sm', text = null } = {}) {
  if (!uiEnabled || !el) return null;
  const label = text ?? (el.textContent || '').trim();
  const btn = createButton({
    text: label, variant, size,
    onClick: () => el.click()
  });
  btn.el.id = `${el.id}Kit`;
  if (el.title) btn.el.title = el.title;
  el.dataset.kitified = '1';
  el.style.display = 'none';
  el.setAttribute('aria-hidden', 'true');
  el.after(btn.el);
  return btn;
}

/** 批量套用；返回失败的 id 列表，便于排查 */
export function kitifyByIds(ids, opts = {}) {
  const missed = [];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el) { missed.push(id); continue; }
    try { kitifyButton(el, opts); } catch { missed.push(id); }
  }
  return missed;
}

let host = null;

/** 把一个元素变成 kit 宿主：主题、基础样式、浮层挂载点都跟着它 */
export function initUiKit(root = document.body) {
  if (!uiEnabled || !root) return null;
  if (host && host !== root) return host;
  ensureUIHost(root, currentTheme());
  host = root;
  root.dataset.uiKit = 'on';
  document.documentElement.dataset.uiKit = 'on';
  return host;
}

export function setUiTheme(root = document.body) {
  if (!uiEnabled || !root || !host) return;
  applyTheme(root, currentTheme());
}

export {
  createTheme, ensureUIHost, applyTheme,
  createButton, createCard, createBadge, createKbd, createEmpty,
  createTabs, createToggleGroup, createDropdownMenu, createTooltip, createDrawer, createFigure, createDataTable, createNumberInput, createSelect, createSwitch, createDialog,
  createToaster, toast
};
