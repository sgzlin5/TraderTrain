// Chart-local floating panels: drag only from a dedicated grip/header, never from controls.
const controllers = new WeakMap();

export function clampFloatingPosition(position, viewport, panel) {
  const maxX = Math.max(0, viewport.width - panel.width);
  const maxY = Math.max(0, viewport.height - panel.height);
  return {
    left: Math.round(Math.min(maxX, Math.max(0, position.left))),
    top: Math.round(Math.min(maxY, Math.max(0, position.top))),
  };
}

export function makeFloatingPanelDraggable({ panel, handle, host, key, storage = globalThis.localStorage }) {
  if (controllers.has(panel)) return controllers.get(panel);
  const read = () => {
    const css = globalThis.getComputedStyle?.(panel);
    const coord = (inline, computed) => {
      const n = Number.parseFloat(inline);
      return Number.isFinite(n) ? n : (Number.parseFloat(computed) || 0);
    };
    return { left: coord(panel.style.left, css?.left), top: coord(panel.style.top, css?.top) };
  };
  const place = ({ left, top }) => { panel.style.left = `${left}px`; panel.style.top = `${top}px`; };
  const clamp = () => {
    if (panel.hidden) return;
    place(clampFloatingPosition(read(),
      { width: host.clientWidth, height: host.clientHeight },
      { width: panel.offsetWidth, height: panel.offsetHeight }));
  };
  try {
    const saved = JSON.parse(storage?.getItem(key) || 'null');
    if (Number.isFinite(saved?.left) && Number.isFinite(saved?.top)) {
      place(saved);
      panel.dataset.dragPosition = '1';
    }
  } catch {} // Restricted storage must not prevent the UI from loading.
  clamp();

  let active = null;
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || active) return;
    active = { id: e.pointerId, x: e.clientX, y: e.clientY, ...read(), moved: false };
    try { handle.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
    e.stopPropagation();
  });
  handle.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== active.id) return;
    const next = clampFloatingPosition({ left: active.left + e.clientX - active.x,
      top: active.top + e.clientY - active.y },
    { width: host.clientWidth, height: host.clientHeight },
    { width: panel.offsetWidth, height: panel.offsetHeight });
    place(next);
    active.moved ||= e.clientX !== active.x || e.clientY !== active.y;
    if (active.moved) panel.dataset.dragPosition = '1';
    e.preventDefault();
    e.stopPropagation();
  });
  const finish = (e) => {
    if (!active || e.pointerId !== active.id) return;
    const moved = active.moved;
    active = null;
    try { handle.releasePointerCapture(e.pointerId); } catch {}
    if (moved) {
      try { storage?.setItem(key, JSON.stringify(read())); } catch {}
      e.preventDefault();
      e.stopPropagation();
    }
  };
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
  globalThis.addEventListener?.('resize', clamp);
  if (globalThis.ResizeObserver) {
    const observer = new ResizeObserver(clamp);
    observer.observe(host);
    observer.observe(panel);
  }
  const controller = { clamp };
  controllers.set(panel, controller);
  return controller;
}
