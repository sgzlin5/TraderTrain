import { t as tr } from './i18n.js';
// 二次确认弹层的 kit 版本：契约与 main.js 原有 confirmDialog 一致（Promise<boolean>）。
// 每次调用新建一个 dialog，选完即销毁；关闭（Esc / 背板 / ✕）一律视为取消。
import { uiEnabled, createDialog, createButton } from './uiKit.js';

export function confirmWithKit({ title = tr('confirm.defaultTitle'), desc = '', ok = tr('confirm.defaultOk'), cancel = tr('confirm.defaultCancel'), destructive = false } = {}) {
  if (!uiEnabled) return null;
  return new Promise((resolve) => {
    let settled = false;
    const body = document.createElement('p');
    body.className = 'cf-desc';
    body.textContent = desc || '';
    const footer = document.createElement('div');
    footer.className = 'cf-foot';

    const dlg = createDialog({
      title,
      content: body,
      footer,
      modal: true,
      dimBackdrop: true,
      closeOnEscape: true,
      closeOnBackdrop: true,
      onOpenChange: (open) => { if (!open) finish(false); }
    });

    const cancelBtn = createButton({ text: cancel, variant: 'ghost', onClick: () => finish(false) });
    const okBtn = createButton({ text: ok, variant: destructive ? 'destructive' : 'default', onClick: () => finish(true) });
    footer.append(cancelBtn.el, okBtn.el);

    function finish(v) {
      if (settled) return;
      settled = true;
      try { dlg.hide(); } catch { /* 已关 */ }
      // 让它先播完退场动画再销毁，避免残留 positioner
      setTimeout(() => { try { dlg.destroy(); } catch { /* 已销毁 */ } }, 260);
      resolve(v);
    }

    dlg.show();
    setTimeout(() => { if (!settled) (destructive ? cancelBtn : okBtn).el.focus(); }, 30);
  });
}
