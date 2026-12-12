// Match the native Workspace's compact timeframe selector while retaining the
// original buttons as the application command targets.
import { uiEnabled, createSelect } from './uiKit.js';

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
  tg = createSelect({
    options: items,
    defaultValue: activeKey(),
    size: 'sm',
    onValueChange: (v) => {
      const b = btns().find(x => x.dataset.key === v);
      if (b && !b.classList.contains('active')) {
        b.click();
        // The host may reject a change (e.g. during an exam). Reflect the
        // actual chart period rather than leaving the selector on a rejected value.
        Promise.resolve().then(syncPeriodToggle);
      }
    }
  });
  tg.el.classList.add('tt-period-picker');
  tg.trigger?.setAttribute('aria-label', '图表周期');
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
