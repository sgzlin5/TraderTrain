import { SAMPLE_STRATEGY, hasStrategyDeclaration } from './strategyLaunch.js';
import { t as tr } from './i18n.js';

export function validateStrategyDraft(src) {
  if (!String(src || '').trim()) return tr('strategy.err.empty');
  if (!hasStrategyDeclaration(src)) return tr('strategy.err.declaration');
  return '';
}

export function createStrategyEditor({ $, confirmDialog, isBusy = () => false, onSave, onRun }) {
  const overlay = $('stratEditorOverlay');
  if (!overlay) return null;
  const dialog = overlay.querySelector('.strat-editor-dialog');
  const nameEl = $('stratEditorName');
  const srcEl = $('stratEditorSrc');
  const gutterEl = $('stratEditorGutter');
  const dirtyEl = $('stratEditorDirty');
  const msgEl = $('stratEditorMsg');
  const sampleBtn = $('stratEditorSample');
  const closeBtn = $('stratEditorClose');
  const cancelBtn = $('stratEditorCancel');
  const saveBtn = $('stratEditorSave');
  const saveRunBtn = $('stratEditorSaveRun');

  let savedName = '';
  let savedSrc = '';
  let opened = false;
  let confirming = false;
  let lastFocus = null;

  const isDirty = () => nameEl.value !== savedName || srcEl.value !== savedSrc;

  function syncGutter() {
    const lines = Math.max(1, srcEl.value.split('\n').length);
    let text = '';
    for (let i = 1; i <= lines; i++) text += `${i}${i === lines ? '' : '\n'}`;
    gutterEl.textContent = text;
    gutterEl.scrollTop = srcEl.scrollTop;
  }

  function updateState() {
    const error = validateStrategyDraft(srcEl.value);
    const dirty = isDirty();
    if (dirtyEl) dirtyEl.hidden = !dirty;
    if (msgEl) {
      msgEl.textContent = error || tr('strategy.msg.ready');
      msgEl.classList.toggle('bad', !!error);
    }
    if (saveRunBtn) saveRunBtn.disabled = !!error || isBusy();
    if (saveBtn) saveBtn.disabled = !!error;
  }

  function setMessage(text, error = false) {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.classList.toggle('bad', error);
  }

  function close() {
    if (!opened) return;
    opened = false;
    overlay.hidden = true;
    document.body.classList.remove('strat-editor-open');
    if (lastFocus && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus(); } catch {}
    }
    lastFocus = null;
  }

  async function requestClose() {
    if (!opened || confirming) return;
    if (!isDirty()) { close(); return; }
    confirming = true;
    try {
      const discard = await confirmDialog({
        title: tr('strategy.confirm.discardTitle'),
        desc: tr('strategy.confirm.discardDesc'),
        ok: tr('strategy.confirm.discardOk'),
        cancel: tr('strategy.confirm.discardCancel'),
      });
      if (discard) close();
    } finally {
      confirming = false;
    }
  }

  function open({ name = '', src = '' } = {}) {
    savedName = String(name || '');
    savedSrc = String(src || '');
    nameEl.value = savedName;
    srcEl.value = savedSrc;
    srcEl.scrollTop = 0;
    syncGutter();
    updateState();
    if (!opened) lastFocus = document.activeElement;
    opened = true;
    overlay.hidden = false;
    document.body.classList.add('strat-editor-open');
    if (savedName) {
      srcEl.focus();
      srcEl.setSelectionRange(0, 0);
    } else {
      nameEl.focus();
    }
  }

  function save(mode = 'save') {
    const error = validateStrategyDraft(srcEl.value);
    if (error) {
      setMessage(error, true);
      srcEl.focus();
      return false;
    }
    if (mode === 'run' && isBusy()) {
      setMessage(tr('strategy.busy'), true);
      return false;
    }
    const nextName = nameEl.value.trim() || tr('strategy.defaultName');
    const nextSrc = srcEl.value;
    nameEl.value = nextName;
    onSave?.({ name: nextName, src: nextSrc });
    savedName = nextName;
    savedSrc = nextSrc;
    updateState();
    close();
    if (mode === 'run') onRun?.();
    return true;
  }

  function focusable() {
    if (!dialog) return [];
    return [...dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')]
      .filter(el => el.offsetParent !== null);
  }

  function trapFocus(e) {
    const list = focusable();
    if (!list.length) return;
    const first = list[0], last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  }

  nameEl.addEventListener('input', updateState);
  srcEl.addEventListener('input', () => { syncGutter(); updateState(); });
  srcEl.addEventListener('scroll', () => { gutterEl.scrollTop = srcEl.scrollTop; });
  srcEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    const start = srcEl.selectionStart, end = srcEl.selectionEnd;
    srcEl.value = `${srcEl.value.slice(0, start)}  ${srcEl.value.slice(end)}`;
    srcEl.selectionStart = srcEl.selectionEnd = start + 2;
    syncGutter();
    updateState();
  });
  function loadSample() {
    if (!nameEl.value.trim()) nameEl.value = 'SMA Cross';
    srcEl.value = SAMPLE_STRATEGY;
    srcEl.scrollTop = 0;
    syncGutter();
    updateState();
    srcEl.focus();
    srcEl.setSelectionRange(0, 0);
  }

  sampleBtn?.addEventListener('click', loadSample);
  closeBtn?.addEventListener('click', () => { void requestClose(); });
  cancelBtn?.addEventListener('click', () => { void requestClose(); });
  saveBtn?.addEventListener('click', () => save('save'));
  saveRunBtn?.addEventListener('click', () => save('run'));
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) void requestClose();
  });
  window.addEventListener('keydown', (e) => {
    if (!opened) return;
    if (confirming) return;
    if (document.querySelector('dialog[open]') || ($('ttModal') && !$('ttModal').hidden)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      void requestClose();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      save('run');
      return;
    }
    if (e.key === 'Tab') trapFocus(e);
  }, true);

  return {
    open,
    close,
    sample: loadSample,
    isOpen: () => opened,
    sync: () => { if (opened) updateState(); },
  };
}
