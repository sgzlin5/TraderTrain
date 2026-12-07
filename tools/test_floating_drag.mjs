import test from 'node:test';
import assert from 'node:assert/strict';
import { clampFloatingPosition, makeFloatingPanelDraggable } from '../app/src/floatingDrag.js';

class Target {
  constructor() { this.events = new Map(); this.style = {}; this.dataset = {}; this.clientWidth = 0; this.clientHeight = 0; this.offsetWidth = 0; this.offsetHeight = 0; }
  addEventListener(type, fn) { this.events.set(type, fn); }
  dispatch(type, values = {}) {
    const event = { button: 0, pointerId: 1, pointerType: 'mouse', preventDefault() {}, stopPropagation() {}, ...values };
    this.events.get(type)?.(event);
    return event;
  }
  setPointerCapture(id) { this.captured = id; }
  releasePointerCapture(id) { this.released = id; }
  getBoundingClientRect() { return { left: Number.parseFloat(this.style.left) || 0, top: Number.parseFloat(this.style.top) || 0 }; }
}

function setup(saved = null) {
  const host = new Target(); host.clientWidth = 400; host.clientHeight = 260;
  const panel = new Target(); panel.offsetWidth = 214; panel.offsetHeight = 160;
  panel.style.left = '52px'; panel.style.top = '44px';
  const grip = new Target();
  const store = new Map(saved ? [['ui:float:test', JSON.stringify(saved)]] : []);
  const storage = { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) };
  const drag = makeFloatingPanelDraggable({ panel, handle: grip, host, storage, key: 'ui:float:test' });
  return { host, panel, grip, store, drag };
}

test('drag from grip stays inside chart and saves its final position', () => {
  const { host, panel, grip, store, drag } = setup();
  grip.dispatch('pointerdown', { clientX: 60, clientY: 50 });
  grip.dispatch('pointermove', { clientX: 800, clientY: 800 });
  assert.equal(panel.style.left, '186px');
  assert.equal(panel.style.top, '100px');
  grip.dispatch('pointerup');
  assert.deepEqual(JSON.parse(store.get('ui:float:test')), { left: 186, top: 100 });
  host.clientWidth = 300;
  host.clientHeight = 200;
  drag.clamp();
  assert.equal(panel.style.left, '86px');
  assert.equal(panel.style.top, '40px');
});

test('saved positions restore with bounds and invalid values cannot hide the grip', () => {
  const restored = setup({ left: 99999, top: -500 });
  assert.equal(restored.panel.style.left, '186px');
  assert.equal(restored.panel.style.top, '0px');
  const invalid = setup({ left: 'bad', top: 99999 });
  assert.equal(invalid.panel.style.left, '52px');
  assert.equal(invalid.panel.style.top, '44px');
});

test('non-primary pointer and unrelated click do not start dragging', () => {
  const { panel, grip } = setup();
  grip.dispatch('pointerdown', { button: 2, clientX: 60, clientY: 50 });
  grip.dispatch('pointermove', { clientX: 200, clientY: 200 });
  assert.equal(panel.style.left, '52px');
  assert.equal(panel.style.top, '44px');
});

test('geometry clips panels even if the viewport becomes smaller than the panel', () => {
  assert.deepEqual(clampFloatingPosition({ left: 500, top: 900 }, { width: 120, height: 70 }, { width: 240, height: 90 }), { left: 0, top: 0 });
});

test('initial placement respects CSS top and left when no inline style is set', () => {
  const host = new Target(); host.clientWidth = 400; host.clientHeight = 260;
  const panel = new Target(); panel.offsetWidth = 214; panel.offsetHeight = 160;
  const grip = new Target();
  const prior = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ left: '52px', top: '6px' });
  try {
    makeFloatingPanelDraggable({ panel, handle: grip, host, key: 'css-default', storage: { getItem: () => null } });
    assert.equal(panel.style.left, '52px');
    assert.equal(panel.style.top, '6px');
  } finally { globalThis.getComputedStyle = prior; }
});
