// vela-ui 接入层：唯一的组件来源 + 主题宿主 + 灰度开关（?ui=legacy 回到旧界面）。
// 页面里禁止直接 import 裸包名（@luxalgo/vela-ui/*）——一律从这里再导出。
import {
  createTheme, ensureUIHost, applyTheme,
  createButton, createCard, createBadge, createKbd, createEmpty,
  createTabs, createToggleGroup, createDropdownMenu, createTooltip, createDrawer, createFigure, createDataTable, createNumberInput, createSelect, createSwitch, createDialog,
  createToaster, toast
} from '../vendor/vela-ui/vela-ui.bundle.js';

/** ?ui=legacy 时整套 kit 不启用，界面维持旧实现 */
export const uiEnabled = new URLSearchParams(location.search).get('ui') !== 'legacy';

/** ?theme=light 时用 kit 的亮色基线（实验性：应用自身色板仍是深色，需配合看） */
const THEME_BASE = new URLSearchParams(location.search).get('theme') === 'light' ? 'light' : 'dark';

/** 品牌主题：把交易台现有色板映射到 kit token */
export const theme = createTheme({
  base: THEME_BASE,
  accent: '#b6efff',
  radius: 'md',
  font: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  tokens: {
    'surface-elev': '#0b1522',
    'surface-sunken': '#04090f'
  }
});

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
  host = ensureUIHost(root, theme);
  root.dataset.uiKit = 'on';
  // Vela 皮肤：图表底色也换成官方 dark 的 #151619（Vela 不读 CSS 变量，theme.js 会读这个值）
  try { document.documentElement.style.setProperty('--chart-bg', '#151619'); } catch {}
  return host;
}

export function setUiTheme(root = document.body) {
  if (!uiEnabled || !root) return;
  applyTheme(root, theme);
}

export {
  createTheme, ensureUIHost, applyTheme,
  createButton, createCard, createBadge, createKbd, createEmpty,
  createTabs, createToggleGroup, createDropdownMenu, createTooltip, createDrawer, createFigure, createDataTable, createNumberInput, createSelect, createSwitch, createDialog,
  createToaster, toast
};
