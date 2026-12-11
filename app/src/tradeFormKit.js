// 下单表单的 kit 化：原 input/select 仍然是"真身"（隐藏保留，业务代码照旧读它），
// 旁边挂一个 vela-ui 控件做显示与输入，双向同步。这样所有既有监听器、自检和快捷键都不用改。
import { uiEnabled, createNumberInput, createSelect, createSwitch } from './uiKit.js';

function syncFromOrig(kit, orig, kind) {
  const raw = orig.value;
  try {
    if (kind === 'number') kit.setValue?.(raw === '' ? null : Number(raw));
    else kit.setValue?.(raw);
  } catch { /* 控件可能已销毁 */ }
}

/** 把一个 <input type=number> 换成 kit 的 number-input（原元素隐藏保留） */
export function mirrorNumber(id, { step } = {}) {
  const orig = document.getElementById(id);
  if (!uiEnabled || !orig || orig.dataset.kitified) return null;
  const kit = createNumberInput({
    value: orig.value === '' ? undefined : Number(orig.value),
    placeholder: orig.placeholder || '',
    step: step ?? (Number(orig.step) || undefined),
    fill: true,
    onChange: (v) => {
      orig.value = v == null || v === '' ? '' : String(v);
      orig.dispatchEvent(new Event('input', { bubbles: true }));
      orig.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  orig.dataset.kitified = '1';
  orig.style.display = 'none';
  orig.after(kit.el);
  orig.addEventListener('change', () => syncFromOrig(kit, orig, 'number'));
  return kit;
}

/** 把一个 <select> 换成 kit 的 select（选项取原 select） */
export function mirrorSelect(id) {
  const orig = document.getElementById(id);
  if (!uiEnabled || !orig || orig.dataset.kitified) return null;
  const options = [...orig.options].map(o => ({ value: o.value, label: o.textContent.trim() }));
  const kit = createSelect({
    options,
    defaultValue: orig.value,
    fill: true,
    onValueChange: (v) => {
      orig.value = v;
      orig.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  orig.dataset.kitified = '1';
  orig.style.display = 'none';
  orig.after(kit.el);
  orig.addEventListener('change', () => syncFromOrig(kit, orig, 'text'));
  return kit;
}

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

/** 下单面板是懒挂载的：出现 #ttQty 时补做 kit 化（只观察一次） */
export function watchTradeForm() {
  if (!uiEnabled) return null;
  const until = Date.now() + 5 * 60e3;
  const tick = () => {
    if (kitifyTradeForm().length === 0) return;
    if (Date.now() > until) return;
    setTimeout(tick, 400);
  };
  const obs = new MutationObserver(() => { if (document.getElementById('ttQty') && !document.getElementById('ttQty').dataset.kitified) tick(); });
  obs.observe(document.body, { childList: true, subtree: true });
  return obs;
}

/** 下单面板整体套用；返回没找到的 id */
export function kitifyTradeForm() {
  const missed = [];
  for (const id of ['ttQty', 'sl', 'tp', 'limitPrice']) {
    if (!mirrorNumber(id)) missed.push(id);
  }
  if (!mirrorSelect('ordKind')) missed.push('ordKind');
  return missed;
}
