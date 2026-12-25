// 多图分屏工作区：N 个图表实例（同品种不同周期），共享回放游标
// [vela P1] 图表层换 Vela：VelaChartApp / ReplayV 原生回放；Draw/Pine 走占位层（P3/P4 接回）
import { VelaChartApp, ReplayV } from './vela.js';
import { DrawLayerV } from './vela-draw.js';
import { PineManagerV, registerChartRoot, wireSmcLayerTriggers } from './vela-ind.js';
import { kick } from './layerBus.js';
import { t as tr } from './i18n.js';

/** 分屏布局表：cells = 格子数，css = 容器 grid 模板，areas = 每格 grid-area */
export const LAYOUTS = [
  { key: '1', get label() { return tr('workspace.layout.1'); }, cells: 1, cols: '1fr', rows: '1fr', areas: ['1 / 1 / 2 / 2'] },
  { key: '2h', get label() { return tr('workspace.layout.2h'); }, cells: 2, cols: '1fr', rows: '1fr 1fr', areas: ['1 / 1 / 2 / 2', '2 / 1 / 3 / 2'] },
  { key: '2v', get label() { return tr('workspace.layout.2v'); }, cells: 2, cols: '1fr 1fr', rows: '1fr', areas: ['1 / 1 / 2 / 2', '1 / 2 / 2 / 3'] },
  { key: '3h', get label() { return tr('workspace.layout.3h'); }, cells: 3, cols: '1fr', rows: '1fr 1fr 1fr', areas: ['1 / 1 / 2 / 2', '2 / 1 / 3 / 2', '3 / 1 / 4 / 2'] },
  { key: '3v', get label() { return tr('workspace.layout.3v'); }, cells: 3, cols: '1fr 1fr 1fr', rows: '1fr', areas: ['1 / 1 / 2 / 2', '1 / 2 / 2 / 3', '1 / 3 / 2 / 4'] },
  { key: '3lv', get label() { return tr('workspace.layout.3lv'); }, cells: 3, cols: '1.15fr 1fr', rows: '1fr 1fr', areas: ['1 / 1 / 3 / 2', '1 / 2 / 2 / 3', '2 / 2 / 3 / 3'] },
  { key: '3rv', get label() { return tr('workspace.layout.3rv'); }, cells: 3, cols: '1fr 1.15fr', rows: '1fr 1fr', areas: ['1 / 1 / 2 / 2', '2 / 1 / 3 / 2', '1 / 2 / 3 / 3'] },
  { key: '3th', get label() { return tr('workspace.layout.3th'); }, cells: 3, cols: '1fr 1fr', rows: '1.15fr 1fr', areas: ['1 / 1 / 2 / 3', '2 / 1 / 3 / 2', '2 / 2 / 3 / 3'] },
  { key: '3bh', get label() { return tr('workspace.layout.3bh'); }, cells: 3, cols: '1fr 1fr', rows: '1fr 1.15fr', areas: ['1 / 1 / 2 / 2', '1 / 2 / 2 / 3', '2 / 1 / 3 / 3'] },
  { key: '4g', get label() { return tr('workspace.layout.4g'); }, cells: 4, cols: '1fr 1fr', rows: '1fr 1fr', areas: ['1 / 1 / 2 / 2', '1 / 2 / 2 / 3', '2 / 1 / 3 / 2', '2 / 2 / 3 / 3'] },
  { key: '4t', get label() { return tr('workspace.layout.4t'); }, cells: 4, cols: '1fr 1fr 1fr', rows: '1.15fr 1fr', areas: ['1 / 1 / 2 / 4', '2 / 1 / 3 / 2', '2 / 2 / 3 / 3', '2 / 3 / 3 / 4'] },
  { key: '4b', get label() { return tr('workspace.layout.4b'); }, cells: 4, cols: '1fr 1fr 1fr', rows: '1fr 1.15fr', areas: ['1 / 1 / 2 / 2', '1 / 2 / 2 / 3', '1 / 3 / 2 / 4', '2 / 1 / 3 / 4'] }
];

export function layoutByKey(key) {
  return LAYOUTS.find(l => l.key === key) || LAYOUTS[0];
}

const DEFAULT_PERIODS = ['1m', '5m', '15m', '1h'];

/** 多图工作区 */
export class Workspace {
  constructor(rootEl, profile, opts = {}) {
    this.root = rootEl;
    this.profile = profile;
    this.cells = [];              // [{ i, el, app, draw, pine, replay }]
    this.activeIndex = 0;
    this.layoutKey = '1';
    this.opts = opts;             // { getStyles, onChange, onTick, onState, periods }
  }

  get active() { return this.cells[this.activeIndex] || this.cells[0] || null; }
  get app() { return this.active?.app || null; }
  get draw() { return this.active?.draw || null; }
  get pine() { return this.active?.pine || null; }
  get chart() { return this.active?.app?.chart || null; }

  _mkEl(i) {
    const el = document.createElement('div');
    el.className = 'cell';
    el.dataset.cell = String(i);
    el.innerHTML = '<div class="cell-tag"></div>';
    el.addEventListener('mousedown', () => this.setActive(i), true);
    this.root.appendChild(el);
    return el;
  }

  _gridSignature(layout) {
    return `${layout.cols}|${layout.rows}`;
  }

  applyGrid(layout) {
    this.root.classList.toggle('split', layout.cells > 1);
    this.root.style.gridTemplateColumns = layout.cols;
    this.root.style.gridTemplateRows = layout.rows;
    this.cells.forEach((c, i) => {
      const area = layout.areas[i] || layout.areas[layout.areas.length - 1];
      c.el.style.gridArea = area;
      c.el.style.display = i < layout.cells ? '' : 'none';
    });
  }

  /** 建一格：挂图表 + 绘图层 + Pine 管理器 */
  async _createCell(i, period, profile = null, { hidden = false } = {}) {
    const prof = profile || this.profile;
    const el = this._mkEl(i);
    el.style.visibility = 'hidden';
    const app = new VelaChartApp(el, prof, { period, replayStart: this.opts.initialReplayAnchor });
    app.replayEndTs = this.opts.replayEndTs;
    try {
    app.canLoadOlder = () => this.opts.canLoadOlder?.() !== false;
    app.isReplayPlaying = () => this.multi?.playing === true || this.multi?._stepBusy === true;
    el.__ttApp = app;   // [vela P5] 主题切换经 DOM 找到每格图表
    registerChartRoot(app); // renderer may mount synchronously inside new Vela()
    await app.mount();
    wireSmcLayerTriggers(app);
    await app.waitLoaded();
    const draw = new DrawLayerV(app.chart, {
      symbol: prof.symbol,
      periodKey: app.periodKey,
      onChange: () => this.opts.onChange?.(),
      getStyles: () => this.opts.getStyles?.()
    });
    draw.sessionId = this.opts.getDrawingSessionId?.() || null;
    const pine = new PineManagerV(app.chart, this.opts.tabId ? `pine:applied:${this.opts.tabId}:${i}` : undefined);
    const replay = new ReplayV(app, {
      canAdvance: () => this.opts.canAdvance?.() !== false,
      beforeAdvance: i === 0 ? cursor => this.opts.beforeAdvance?.(cursor) : null,
      controlledAdvance: i === 0 ? replay => this.opts.controlledAdvance?.(replay) : null,
      controlledReplay: () => this.opts.controlledReplay?.() === true,
      minuteCutoff: i === 0 ? () => this.opts.minuteCutoff?.() : null,
      onTick: (bar) => { if (i === 0) this.opts.onTick?.(bar); },
      onState: () => { if (i === 0) this.opts.onState?.(this.multi.state()); }
    });
    app.replayRef = replay;   // lastBar() 回放中取渲染态 forming 桶用
    try { await draw.load(); } catch {}
    const cell = { i, el, app, draw, pine, replay, profile: prof };
    const tag = cell.el.querySelector('.cell-tag');
    tag.textContent = `${prof.symbol} · ${app.periodKey.toUpperCase()}`;
    tag.title = tr('workspace.cell.switchSymbol');
    tag.style.cursor = 'pointer';
    tag.onclick = (e) => { e.stopPropagation(); this.opts.onPickSymbol?.(i); };
    if (!hidden) el.style.visibility = '';
    return cell;
    } catch (error) {
      try { app.dispose(); } catch {}
      el.remove();
      throw error;
    }
  }

  /** 按布局同步格子数量（保留已有格子） */
  async applyLayout(key, { periods, profiles } = {}) {
    const layout = layoutByKey(key);
    this.multi?.pause();
    this.layoutKey = layout.key;

    // 补格子
    for (let i = this.cells.length; i < layout.cells; i++) {
      const period = (periods && periods[i]) || DEFAULT_PERIODS[i] || '1m';
      const prof = (profiles && profiles[i]) || this.cells[i]?.profile || this.profile;
      const cell = await this._createCell(i, period, prof);
      this.cells.push(cell);
    }
    // 多出来的格子先留着（切回时复用），只隐藏并暂停
    this.applyGrid(layout);
    this.multi = new MultiReplay(this.cells.slice(0, layout.cells).map(c => c.replay), { canSeek: this.opts.canSeek, canAdvance: this.opts.canAdvance, onCursor: this.opts.onCursor });
    if (this.activeIndex >= layout.cells) this.activeIndex = 0;
    this.setActive(this.activeIndex);
    return layout;
  }

  /** 切换主/激活格：绘图、交易、指标都跟着走 */
  setActive(i) {
    this.activeIndex = Math.max(0, Math.min(i, this.cells.length - 1));
    this.cells.forEach((c, k) => c.el.classList.toggle('active', k === this.activeIndex));
    kick(this.active?.app?.chart);
    this.opts.onActive?.(this.active, this.activeIndex);
    return this.active;
  }

  /** 只重建某一格（换品种） */
  async setCellSymbol(i, profile) {
    const cell = this.cells[i];
    if (!cell || !profile) return false;
    if (cell.profile?.id === profile.id) return true;
    const period = cell.app.periodKey;
    const layout = this.layoutKey;
    const fresh = await this._createCell(i, period, profile, { hidden: true });
    try {
      if (this.multi?.primary?.app?.chart?.replay?.state?.active) {
        await fresh.replay.setStart(this.multi.cursor, { skipAccountNavigation: true });
      }
    } catch (error) {
      try { fresh.app.dispose(); } catch {}
      fresh.el.remove();
      throw error;
    }
    const oldEmitter = this.multi?._emit || null;
    this.cells[i] = fresh;
    try { cell.app.dispose(); } catch {}
    cell.el.remove();
    fresh.el.style.visibility = '';
    this.applyGrid(layoutByKey(layout));
    this.multi = new MultiReplay(this.cells.slice(0, layoutByKey(layout).cells).map(c => c.replay), { canSeek: this.opts.canSeek, canAdvance: this.opts.canAdvance, onCursor: this.opts.onCursor });
    if (oldEmitter) this.multi.setEmitter(oldEmitter);
    // 新格的数据区间可能不覆盖当前游标：落到它自己的最后一根，避免“空图”
    const cur = this.multi.cursor;
    if (cur && profile.last && cur > profile.last) {
      try { await fresh.app.seek(profile.last); } catch {}
    }
    // 旧格的缩放/可见区间对不上新数据时锚点会落在窗口外 —— 这里再兜一次，确保一换就有图
    try {
      const m = fresh.app.feed?.mirror || [];
      const a = fresh.app.anchor;
      if (m.length && (!(a >= m[0].time) || !(a <= m[m.length - 1].time))) await fresh.app.seek(profile.last || m[m.length - 1].time);
    } catch {}
    this.setActive(this.activeIndex);
    this.opts.onCellsChanged?.();
    return true;
  }

  setPeriodAll(key) { this.cells.forEach(c => { c.app.periodKey = key; }); }

  /** 主题：所有格子一起换 */
  setStyles(styles) {
    this.cells.forEach(c => { try { c.app.chart.setStyles(styles); } catch {} });
  }

  resizeAll() { this.cells.forEach(c => { try { c.app.chart.resize(); } catch {} }); }

  dispose() {
    this.cells.forEach(c => { try { c.app.dispose(); } catch {} c.el.remove(); });
    this.cells = [];
  }
}

/** 共享游标的回放控制：所有格子同步（每格按自己的周期聚合） */
export class MultiReplay {
  constructor(replays, { canSeek, canAdvance, onCursor } = {}) {
    this.list = replays.filter(Boolean);
    this.playing = false;
    this.speed = 1;
    this.timer = null;
    this._emit = null;
    this.canSeek = canSeek || (() => true);
    this.canAdvance = canAdvance || (() => true);
    this.onCursor = onCursor || (() => {});
    this._stepBusy = false;
  }

  get primary() { return this.list[0]; }
  get source() { return this.primary?.source || null; }
  get spanMs() { return this.primary?.spanMs || 60000; }
  get cursor() { return this.primary?.cursor || null; }
  set cursor(v) { this.list.forEach(r => { r.cursor = v; }); }
  get bucket() { return this.primary?.bucket || null; }
  set bucket(v) { this.list.forEach(r => { r.bucket = v; }); }

  state() {
    const s = this.primary?.state() || {};
    return { ...s, cells: this.list.length, playing: this.playing, speed: this.speed };
  }

  emit() { this._emit?.(this.state()); }
  setEmitter(fn) { this._emit = fn; }

  async _waitIdle() {
    // _seekBusy blocks new steps/period changes while we drain these in-flight operations.
    // A seek requested by the step itself (e.g. challenge settlement) must not wait on itself.
    const pending = [];
    if (this._currentStep && !this._inStep) pending.push(this._currentStep.catch(() => {}));
    if (this._periodChange && !this._inPeriod) pending.push(this._periodChange.catch(() => {}));
    if (pending.length) await Promise.all(pending);
  }

  async _setStartNow(ts, opts = {}) {
    if (!this.canSeek(ts, opts)) return false;
    // [vela P1] 交给每格的 ReplayV：回放中 = 原生 seek；未在回放 = 重灌窗口
    // opts 必须透传：{enter:false} 是"退出回放/追实时"的语义，丢了它每格会重新进回放态
    // （症状：点回放开关退出后，图表仍停在旧游标，实时数据永远追不上）
    try {
      for (const r of this.list) await r.setStart(ts, opts);
    } catch (error) {
      console.error('回放定位失败', error);
      this._syncFailed = true;
      this.pause();
      return false;
    }
    this._syncFailed = false;
    this.onCursor(this.cursor, { enter: opts.enter !== false });
    this.emit();
    return true;
  }

  async setStart(ts, opts = {}) {
    this.pause();
    if (this._seekBusy) return false;
    this._seekBusy = true;
    try {
      await this._waitIdle();
      return await this._setStartNow(ts, opts);
    } finally { this._seekBusy = false; }
  }

  async changePeriod(change) {
    if (this._seekBusy) return false;
    const pending = Promise.allSettled([this._periodChange, this._currentStep]).then(async () => {
      this._inPeriod = true;
      try { return await change(); }
      finally { this._inPeriod = false; }
    });
    this._periodChange = pending;
    this.pause();
    try { return await pending; }
    finally { if (this._periodChange === pending) this._periodChange = null; }
  }

  async step(n = 1) {
    if (this._stepBusy || this._seekBusy || this._periodChange || this._syncFailed || !this.canAdvance()) return 0;
    this._stepBusy = true;
    const run = (async () => {
      this._inStep = true;
      try { return await this._step(n); }
      finally { this._inStep = false; this._stepBusy = false; this._currentStep = null; }
    })();
    this._currentStep = run;
    return await run;
  }

  async _step(n) {
    try {
      let advanced = 0;
      for (let i = 0; i < n; i++) {
        const count = await this.primary?.step(1) || 0;
        if (!count) break;
        advanced += count;
        const c = this.primary.cursor;
        // Restart each follower at the committed clock. Only refill followers
        // whose loaded data can no longer form the requested candle.
        const results = await Promise.allSettled(this.list.slice(1).map(r =>
          r.setStart(c, { skipAccountNavigation: true, reuseReplayWindow: true })));
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      }
      if (advanced) { await this.onCursor(this.cursor, { enter: true, advanced: true }); this.emit(); }
      return advanced;
    } catch (error) {
      this._syncFailed = true;
      this.pause();
      throw error;
    }
  }

  async back(n = 1) {
    this.pause();
    if (this._seekBusy) return false;
    this._seekBusy = true;
    try {
      await this._waitIdle();
      const p = this.primary;
      if (!p) return false;
      let ts = p.cursor;
      for (let i = 0; i < n; i++) {
        const prev = await p.source.prevBar(ts);
        if (!prev) break;
        ts = prev.timestamp;
      }
      return await this._setStartNow(ts);
    } finally { this._seekBusy = false; }
  }

  msPerBar() { return Math.max(16, 260 / Math.max(0.25, this.speed)); }

  play() {
    if (this.playing || this._seekBusy || this._periodChange || !this.canAdvance()) return;
    this.playing = true;
    this._playGen = (this._playGen || 0) + 1;
    const gen = this._playGen;
    this.emit();
    const tick = async () => {
      if (!this.playing || gen !== this._playGen) return;
      const n = await this.step(1);
      if (!this.playing || gen !== this._playGen) return;
      if (!n) {
        if (this._stepBusy || this._seekBusy || this._periodChange) {
          this.timer = setTimeout(tick, Math.max(40, this.msPerBar()));
          return;
        }
        this.pause();
        return;
      }
      this.timer = setTimeout(tick, this.msPerBar());
    };
    this.timer = setTimeout(tick, 0);
  }

  pause() {
    this.playing = false;
    this._playGen = (this._playGen || 0) + 1;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.list.forEach(r => r.pause());
    this.emit();
  }

  toggle() { this.playing ? this.pause() : this.play(); }
  setSpeed(x) { this.speed = x; this.emit(); }
}
