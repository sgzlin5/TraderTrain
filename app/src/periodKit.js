// 周期组的 kit 版本：原 #periods 按钮全部保留（隐藏），selftest 仍查 `.active`、老代码仍能点；
// 上方挂一个 kit toggle-group 做视觉与点击入口，选择后转发成对原按钮的 click。
import { uiEnabled, createToggleGroup } from './uiKit.js';

let tg = null;
let nav = null;

const btns = () => (nav ? [...nav.querySelectorAll('button[data-key]')] : []);
const activeKey = () => btns().find(b => b.classList.contains('active'))?.dataset.key;

export function mountPeriodToggle() {
  if (!uiEnabled) return null;
  nav = document.getElementById('periods');
  if (!nav || !nav.children.length) return null;
  if (tg) { syncPeriodToggle(); return tg; }
  const items = btns().map(b => ({ value: b.dataset.key, label: (b.textContent || '').trim() }));
  tg = createToggleGroup({
    type: 'single',
    items,
    value: activeKey(),
    size: 'sm',
    onValueChange: (v) => {
      const key = Array.isArray(v) ? v[0] : v;
      const b = btns().find(x => x.dataset.key === key);
      if (b && !b.classList.contains('active')) b.click();
    }
  });
  nav.dataset.kitified = '1';
  nav.style.display = 'none';
  nav.after(tg.el);
  return tg;
}

/** 让 kit 的选中态跟上原按钮的 .active（周期切换、恢复存档、分屏换格都会触发） */
export function syncPeriodToggle() {
  if (!uiEnabled || !tg) return;
  const key = activeKey();
  if (!key) return;
  try { tg.setValue?.(key); } catch { /* 控件已销毁 */ }
}
