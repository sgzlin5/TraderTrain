// 将仍使用 HTML checkbox 的设置面板接入 Vela UI switch。
import { uiEnabled, createSwitch } from './uiKit.js';

/** 把 <input type=checkbox> 换成 kit 的 switch（原 input 隐藏保留，onchange 照旧触发） */
export function mirrorCheckbox(id, { label } = {}) {
  const orig = document.getElementById(id);
  if (!uiEnabled || !orig || orig.dataset.kitified) return null;
  const kit = createSwitch({
    defaultChecked: orig.checked,
    label: label || orig.closest('label')?.textContent?.trim() || undefined,
    onCheckedChange: (v) => {
      orig.checked = !!v;
      orig.dispatchEvent(new Event('input', { bubbles: true }));
      orig.dispatchEvent(new Event('change', { bubbles: true }));
      orig.onchange?.({ target: orig });   // 有些面板用 onchange 属性挂的
    }
  });
  orig.dataset.kitified = '1';
  orig.style.display = 'none';
  orig.after(kit.el);
  orig.addEventListener('change', () => { try { kit.setChecked?.(orig.checked); } catch {} });
  return kit;
}

/** 面板里的所有 checkbox（按 id 列表） */
export function kitifySwitches(ids) {
  const missed = [];
  for (const id of ids) if (!mirrorCheckbox(id)) missed.push(id);
  return missed;
}
