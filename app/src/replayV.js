import { t as tr } from './i18n.js';
// Vela 原生回放：公开面 = 旧 replay.js 的 Replay。
// 从 vela.js 拆出来 —— 回放是独立的一块（游标 / 跑道 / tick 源），与图表窗口装配无耦合，
// 只是都挂在同一个 app 上。调用方仍从 './vela.js' 拿（vela.js 里 re-export），导入点不用改。
import { periodSpanMs } from './aggregate.js';

const BASE_MS = 500;                    // 1x = 500 ms/根（与旧 Replay 一致）

// The account owner registers once; only the primary replay invokes this on a rewind.
let accountNavigator = null;
export function setReplayAccountNavigator(fn) { accountNavigator = fn; }

const toBiz = (b) => ({ timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });

/**
 * 回放（Vela 原生 replay）：公开面 = 旧 replay.js 的 Replay。
 * - 1m 图：step() 逐根整根揭示；
 * - >1m 图：replaySetTicks 把每根聚合 bar 按其 1m 组成逐 tick 展开 —— 与旧「推桶」语义一致
 *   （forming 桶每分钟长一次），且指标/图表按 live 路径跟随。
 * - onTick(bar1m) 每 1m 步触发一次（交易撮合/状态栏依赖它，bar 为 klinecharts 形状）。
 */
export class ReplayV {
  constructor(app, { onTick, onState, canAdvance, beforeAdvance, controlledAdvance, controlledReplay, minuteCutoff } = {}) {
    this.app = app;
    this.source = app.source;
    this.cursor = app.profile.last;
    this.playing = false;
    this.speed = 1;
    this.bucket = null;                 // 旧接口兼容（Vela 无桶，恒 null）
    this.onTick = onTick || (() => {});
    this.onState = onState || (() => {});
    this.canAdvance = canAdvance || (() => true);
    this.beforeAdvance = beforeAdvance || null;
    this.controlledAdvance = controlledAdvance || null;
    this.controlledReplay = controlledReplay || (() => false);
    this.minuteCutoff = minuteCutoff || (() => null);
    this._tickMap = new Map();          // bar.time → 该桶的 1m 组成（tick 源会被预取，必须按桶键控）
    this._startTs = null;               // 回放起点（起点桶的 ≤ 起点部分要折成预置 tick）
    this._rendered = null;              // 渲染态的最后一根（forming 桶 ≠ store 里的完整桶）
    this._wired = false;
    this._wire();
  }

  get spanMs() { return periodSpanMs(this.app.periodKey); }
  get revealedThrough() {
    const span = this.spanMs, cursor = this.cursor;
    if (this._completedBucket == null || this._completedBucket !== Math.floor(cursor / span) * span) return cursor;
    return Math.min(this._completedBucket + span - 60_000, (this.app.replayEndTs ?? Infinity) - 60_000);
  }
  msPerBar() { return Math.max(16, BASE_MS / this.speed); }

  state() {
    const s = this._rs() || {};
    return {
      cursor: this.cursor,              // 1m 分辨率（跨格共享时钟语义；cursorTime 是桶级）
      playing: s.playing ?? this.playing,
      speed: this.speed,
      period: this.app.periodKey,
      total: this.app.profile.last,
      buckets: null
    };
  }
  _rs() { try { return this.app.chart?.replay?.state || null; } catch { return null; } }
  emit() { this.onState(this.state()); }

  /** forming 桶的渲染态：组成数组 [0..index] 聚合（时间 = 桶开盘时间） */
  _renderFrom(bucketTs, index, arr) {
    if (!arr || !arr.length) return;
    const upto = arr.slice(0, Math.min(index, arr.length - 1) + 1);
    if (!upto.length) return;
    this._rendered = {
      timestamp: bucketTs,
      open: upto[0].open,
      high: Math.max(...upto.map(b => b.high)),
      low: Math.min(...upto.map(b => b.low)),
      close: upto[upto.length - 1].close,
      volume: upto.reduce((s, b) => s + (b.volume || 0), 0)
    };
  }

  _wire() {
    if (this._wired || !this.app.chart) return;
    this._wired = true;
    const c = this.app.chart;
    c.on('replay:start', () => { this.emit(); });
    c.on('replay:play', () => { this.playing = true; this.emit(); });
    c.on('replay:pause', () => { this.playing = false; this.emit(); });
    c.on('replay:end', () => { this.playing = false; this._rendered = null; this._tickMap = new Map(); this.emit(); });
    // >1m：每个 tick = 一根 1m 组成（tickSource 按序消费），喂给交易撮合/状态栏
    c.on('replay:tick', ({ cursorTime, index }) => {
      const arr = this._tickMap?.get(cursorTime);
      const b = arr?.[index];
      if (b) {
        this.cursor = b.timestamp;
        // 预烤 tick 只还原已揭示行情，不能作为新的分钟成交数据。
        if (!this._seeking && !this._steppingMinuteBucket && !b.renderOnly) this.onTick(b, b);
        this._renderFrom(cursorTime, index, arr);
      }
      this.emit();
    });
    // 桶完成（最后一个 tick 收敛）：渲染态 = store 里的完整桶
    c.on('replay:step', ({ cursorTime }) => {
      const b = this.app.feed ? this.app.feed.barAtOrBefore(cursorTime) : null;
      if (b) this._rendered = b;
      if (!this._seeking) this._completedBucket = cursorTime;
    });
    // 1m（或无 ticks 时整根揭示）：'bar' 事件 = 一根新bar（回放揭示也走它）
    // 只在回放态消费：历史装载不触发（'bar' 只在 live tick / 揭示时发，但加载尾部也可能算
    // "appended"——用 replay.active 把口子收死，避免 boot 时对每根历史 bar 调 onTick）
    c.on('bar', (payload) => {
      if (this._controlledRebuild) return;
      const b = payload && payload.bar ? payload.bar : payload;
      if (b && b.time != null) this._lastBarEvent = toBiz(b);
      const s = this._rs();
      if (!s?.active) return;
      if (b && b.time != null) {
        const bb = toBiz(b);
        this.cursor = bb.timestamp;
        this._rendered = bb;            // 整根揭示：渲染态 = 揭示的那根
        // >1m 的聚合 bar 不能喂给交易/挑战账户；撮合只认真实 1m tick。
        if (!this._seeking && this.spanMs <= 60_000) this.onTick(bb, bb);
      }
      this.emit();
    });
  }

  /** >1m 周期装上 tick 源：每根聚合 bar 的 tick = 它 span 内的 1m 根。
   *  起点桶特殊：≤ 起点的成员折成一个「预置 tick」（旧模型窗口构建时预烤部分桶的语义，
   *  步进从起点的下一根开始），其后 tick 正常逐根。 */
  _bindTicks() {
    const r = this.app.chart?.replay;
    if (!r || this.spanMs === 60_000) return;
    const span = this.spanMs;
    const need = Math.ceil(span / 60_000) + 2;
    const startTs = this._startTs;
    const tickMap = this._tickMap;
    r.setTicks(async (bar, { end, signal }) => {
      try {
        end = Math.min(end, bar.time + span, this.app.replayEndTs ?? Infinity);
        const bars = await this.source.nextBars(bar.time - 1, need);
        if (signal?.aborted) return [];
        const inSpan = bars.filter(b => b.timestamp >= bar.time && b.timestamp < end);
        if (startTs != null && bar.time <= startTs && startTs < end) {
          const pre = inSpan.filter(b => b.timestamp <= startTs);
          const rest = inSpan.filter(b => b.timestamp > startTs);
          if (pre.length) {
            const synth = {
              timestamp: pre[pre.length - 1].timestamp,   // 游标语义 = 预烤到的最后一根 1m
              renderOnly: true,
              open: pre[0].open,
              high: Math.max(...pre.map(b => b.high)),
              low: Math.min(...pre.map(b => b.low)),
              close: pre[pre.length - 1].close,
              volume: pre.reduce((s, b) => s + (b.volume || 0), 0)
            };
            tickMap.set(bar.time, [synth, ...rest]);
            return [
              { price: synth.close, high: synth.high, low: synth.low, open: synth.open, volume: synth.volume },
              ...rest.map(b => ({ price: b.close, high: b.high, low: b.low, open: b.open, volume: b.volume }))
            ];
          }
        }
        tickMap.set(bar.time, inSpan);
        return inSpan.map(b => ({ price: b.close, high: b.high, low: b.low, open: b.open, volume: b.volume }));
      } catch {
        return [];                      // 空列表 = 整根揭示（引擎文档语义）
      }
    });
  }

  /** start 的 from 口径：>1m 用「起点所在桶的桶边界 - 1」（该桶保持隐藏、以 ticks 逐分钟
   *  展开 = 旧「部分桶」语义；ts 在桶中间时只减 1ms 藏不掉它 —— 05:58 的 5m 桶 05:55 仍会被
   *  整根保留，实测踩过）；1m 用 ts（起点根可见，首步揭示下一根 = 旧 nextBars 推进） */
  _fromFor(ts) {
    if (this.spanMs <= 60_000) return ts;
    return Math.floor(ts / this.spanMs) * this.spanMs - 1;
  }

  /** 确保处于回放态（不在则进入：游标落在起点口径上） */
  async _ensureReplay() {
    const r = this.app.chart?.replay;
    if (!r) return;
    if (!r.state.active) {
      this.app.replayParked = false;                       // 重新进回放：解除 parked 封顶
      this._startTs = this.cursor || this.app.profile.last;
      await r.start({ from: this._fromFor(this.cursor || this.app.profile.last) });
      this._bindTicks();
    }
  }

  /** 把起点桶的预置 tick 立刻消费掉（旧模型：部分桶在窗口构建时就已「预烤」在图上，
   *  不占步数 —— setStart 后图上直接可见起点桶的已走部分，步进从起点下一根开始）。
   *  守卫：只有「首个隐藏桶包含起点」时才有预烤（起点落在缺口上时下一个桶在起点之后，
   *  没有已走部分，消费一步反而会多走一根）。 */
  async _prebake() {
    const r = this.app.chart?.replay;
    const span = this.spanMs;
    if (!r || span <= 60_000 || !r.state.active) return;
    const st = this._startTs;
    if (st == null) return;
    // 起点所在桶被 _fromFor 整根藏掉了：按 1m tick 把「起点之前的已走部分」烤出来，
    // 否则图上只有一个 1m 的小尖（1D 就是 1/1440 根）。tick 固定是 1m，可直接算条数。
    const bucketStart = Math.floor(st / span) * span;
    const previous = await this.source.prevBar(st + 1);
    if (!previous || previous.timestamp < bucketStart) return;
    // _bindTicks folds the entire known portion into ONE synthetic tick.
    // Vela may accept the step before the tick source has delivered it.
    const ticks = this._tickMap;
    let requested = false;
    for (let i = 0; i < 200; i++) {
      if (!requested) requested = r.stepUpdate();
      if (requested && this.cursor === previous.timestamp && ticks.get(bucketStart)?.[0]?.timestamp === previous.timestamp &&
          (this._rendered?.timestamp === bucketStart || !r.state.active)) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(tr('replay.err.prebakeTimeout'));
  }

  /** 把 Vela 内部回放停干净。它在 setMarket/historyComplete 之后会把 active **异步续回来**
   *  （"换周期把回放续到新数据"），单次 stop 会漏 —— 必须连续两次检测到 inactive 才算停稳。 */
  async _stopReplayHard(r, tries = 12) {
    if (!r) return false;
    let calm = 0;
    for (let i = 0; i < tries; i++) {
      const active = (() => { try { return !!r.state.active; } catch { return false; } })();
      if (active) { calm = 0; try { r.stop(); } catch {} }
      else if (++calm >= 2) return true;
      await new Promise((res) => setTimeout(res, 50));
    }
    try { return !r.state.active; } catch { return false; }
  }

  /** 设定回放起点。启动时可复用已经按起点读取的窗口。 */
  async setStart(ts, { enter = true, skipAccountNavigation = false, reuseLoadedWindow = false, reuseReplayWindow = false, period } = {}) {
    this.pause();
    if (enter && !skipAccountNavigation && ts < this.cursor && accountNavigator) await accountNavigator(this.cursor, ts, this);
    const previousCursor = this.cursor;
    const container = this.app.container;
    if (container && this._seekVisibility == null) this._seekVisibility = container.style.visibility;
    if (container) container.style.visibility = 'hidden';
    let complete = false;
    this._seeking = true;
    try {
      this.cursor = ts;
      this._startTs = ts;
      this._completedBucket = null;
      this.bucket = null;
      const r = this.app.chart?.replay;
      // Vela 可能在切换行情后恢复回放。退出时用 parked 保留实时视图。
      this.app.replayParked = !enter;
      const bounds = r?.bounds;
      const from = this._fromFor(ts);
      const canReuse = !period && enter && r && bounds;
      const useLoaded = canReuse && reuseLoadedWindow && !r.state.active && this.spanMs === 60_000 &&
        this.app.anchor === ts && this.app.feed?.barAt(ts) && bounds.last > ts;
      const useReplay = canReuse && reuseReplayWindow && r.state.active && from >= bounds.first && from < bounds.last;
      if (!useLoaded && !useReplay) {
        await this._stopReplayHard(r);
        if (period) this.app.periodKey = period;
        await this.app.seek(ts);
        if (this.app.dataError) throw this.app.dataError;
      }
      if (r && enter) {
        await r.start({ from: this._fromFor(ts) });
        this._rendered = null; this._tickMap = new Map(); this._bindTicks();
        await this._prebake();
      } else if (r) {
        await this._stopReplayHard(r);
      }
      this.cursor = ts;
      this.emit();
      complete = true;
    } finally {
      this._seeking = false;
      if (container) container.style.visibility = this._seekVisibility ?? '';
      this._seekVisibility = null;
      if (!complete) this.cursor = previousCursor;
    }
  }

  /** 在挑战中揭示一个高周期桶，并依次撮合其中所有尚未执行的真实分钟。 */
  async _stepMinuteBucket(engine, cutoff) {
    const bucket = engine.state.nextTime;
    const cursor = this.cursor;
    if (!Number.isFinite(bucket) || !Number.isFinite(cursor)) return false;
    const end = Math.min(bucket + this.spanMs, cutoff);
    if (end <= cursor) return false;
    const bars = await this.source.nextBars(cursor, Math.ceil(this.spanMs / 60_000) + 1);
    if (!this.canAdvance() || this.cursor !== cursor || engine.state.nextTime !== bucket) return false;
    const minutes = bars.filter(bar => bar.timestamp < end);
    if (minutes.some(bar => bar.timestamp <= cursor || bar.timestamp < bucket) ||
        (!minutes.length && cursor < bucket)) throw new Error(tr('replay.err.challengeMinutes'));

    // 原生 step 可能只发出最后一个 tick，或直接揭示整根聚合线。
    // 图表完成这一桶后，按原始分钟顺序撮合所有新揭示的行情。
    this._steppingMinuteBucket = true;
    let revealed;
    try { revealed = engine.step(); }
    finally { this._steppingMinuteBucket = false; }
    if (!revealed) return false;
    if (this._completedBucket !== bucket) throw new Error(tr('replay.err.challengeBucket'));
    this.cursor = cursor;
    for (const bar of minutes) {
      this.cursor = bar.timestamp;
      this.onTick(bar, bar);
    }
    return true;
  }

  /** 前进 n 根图表 K 线；有限时段挑战在每根高周期 K 线内逐分钟撮合。 */
  async step(n = 1) {
    const r = this.app.chart?.replay;
    if (!r || !this.canAdvance()) return 0;
    let advanced = 0;
    for (let i = 0; i < n; i++) {
      if (!this.canAdvance()) break;
      const controlled = this.controlledAdvance?.(this);
      if (controlled != null) {
        if (!await controlled) break;
        advanced++;
        continue;
      }
      if (this.beforeAdvance && await this.beforeAdvance(this.cursor) === false) break;
      await this._ensureReplay();
      if (!this.canAdvance()) break;
      // 统一用「揭示下一根 bar」：>1m 时 stepUpdate 只推进一个 1m tick（一根 1D 要 1440 次），
      // 看起来就是按了没反应。step() 会把正在成形的桶直接收完，语义 = 旧版「前进一根」。
      const cutoff = this.minuteCutoff();
      const step = () => this.spanMs > 60_000 && Number.isFinite(cutoff) ? this._stepMinuteBucket(r, cutoff) : r.step();
      let ok = await step();
      if (!ok) {
        const extension = await this._extendIfNeeded();
        if (!extension) break;
        ok = extension === 'revealed' || await step();
        if (!ok) break;
        const to = r.state.cursorTime;
        const view = this.app.chart.getVisibleRange?.();
        if (to != null && (!view || to < view.from || to > view.to)) {
          const from = to - this.spanMs * this.app.pageFor(this.app.periodKey);
          this.app.chart.setVisibleRange({ from, to });
        }
      }
      advanced++;
    }
    if (advanced) this.emit();
    return advanced;
  }

  /** store 跑道耗尽（remaining=0 且还没到档案最后一根）：以 cursor 为锚重建窗口再续。
   *  （Vela 回放只揭示已在内存里的根 —— P0-c；跑道 = store 在游标右侧的余量） */
  async _extendIfNeeded() {
    // Exams may only reveal the next candle through their committed-bar gate.
    if (this.controlledReplay()) return false;
    const r = this.app.chart.replay;
    const s = r.state;
    // Vela may set active=false as soon as the current window runs out even
    // though later data exists. Only a deliberately parked replay is closed.
    if (!s.active && this.app.replayParked) return false;
    if (s.active && s.remaining > 0) return true;
    const last = this.app.profile.last || 0;
    if (!last || this.cursor + this.spanMs > last) return false;   // 真到头
    if (this.spanMs === 60_000) {
      const next = (await this.source.nextBars(this.cursor, 1))?.[0];
      if (!next || !this.canAdvance()) return false;
      if (next.timestamp > this.cursor + this.spanMs) {
        // Start the new window on the first real candle. Carrying the old
        // candle across the gap makes Vela infer a multi-year bar interval.
        await this.setStart(next.timestamp, { skipAccountNavigation: true });
        const revealed = this.app.feed?.barAt(next.timestamp);
        if (!revealed || !this.canAdvance()) return false;
        this._rendered = revealed;
        this.onTick(revealed, revealed);
        return 'revealed';
      }
    }
    const cursor = this.cursor;
    const wasSeeking = this._seeking;
    this._seeking = true;
    this._startTs = cursor;
    try {
      try { r.stop(); } catch {} // 同 setStart：先退出再重建
      try { await this.app.seek(cursor); }
      catch { return false; }
      this.app.replayParked = false;
      await r.start({ from: this._fromFor(cursor) });
      this._rendered = null;
      this._tickMap = new Map();
      this._bindTicks();
      await this._prebake();
      this.cursor = cursor;
      return true;
    } finally {
      this._seeking = wasSeeking;
    }
  }

  /** Reveal one committed 1m exam bar on a >1m chart without disclosing later bars.
   * Fast path steps exactly one forming-bucket tick when the buffered tick is
   * provably the committed bar; otherwise rebuilds the window at that minute. */
  async revealCommittedHigher(bar, validate) {
    if (this.spanMs === 60_000 || !bar || typeof validate !== 'function' || !validate()) throw new Error(tr('replay.err.cannotReveal'));
    const app = this.app, chartReplay = app.chart?.replay;
    const finish = async () => {
      if (!validate()) throw new Error(tr('pfGate.err.stateChanged'));
      const shown = app.lastBar();
      if (this.cursor !== bar.timestamp || !shown || Math.abs(shown.close - bar.close) > 1e-9) {
        throw new Error(tr('replay.err.chartNotShown'));
      }
      return { ...bar };
    };
    if (chartReplay?.state?.active) {
      const bucketTs = chartReplay.state.nextTime;
      const arr = bucketTs != null ? this._tickMap?.get(bucketTs) : null;
      if (arr?.length) {
        const idx = arr.findIndex(b => b.timestamp === this.cursor);
        const sameBucket = this._rendered?.timestamp === bucketTs;
        const next = arr[idx + 1];
        if ((sameBucket ? idx >= 0 : idx === -1) && next?.timestamp === bar.timestamp) {
          chartReplay.stepUpdate();
          if (this.cursor !== bar.timestamp) {
            const deadline = performance.now() + 1200;
            while (this.cursor !== bar.timestamp && performance.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 10));
            }
          }
          if (this.cursor === bar.timestamp) return await finish();
        }
      }
    }
    await this.setStart(bar.timestamp, { skipAccountNavigation: true, period: app.periodKey });
    return await finish();
  }

  /** Rebuild a depleted 1m window only after its target bar is committed.
   * The caller owns the account lock and validates that commit throughout. */
  async revealCommittedByReload(bar, validate) {
    if (this.spanMs !== 60000 || !bar || typeof validate !== 'function' || !validate()) throw new Error(tr('replay.err.cannotRebuild'));
    const app = this.app, replay = app.chart?.replay, previousCursor = this.cursor;
    if (!replay || !app.container || app._controlledRebuild || app._pfHiddenRestore) throw new Error(tr('replay.err.chartCannotRebuild'));
    const carry = await this.source.prevBar(previousCursor + 1);
    if (!carry || carry.timestamp !== previousCursor || !validate()) throw new Error(tr('replay.err.missingCarry'));
    const container = app.container, oldVisibility = container.style.visibility;
    const oldInert = container.inert, oldAria = container.getAttribute('aria-hidden');
    const restoreChart = () => {
      container.style.visibility = oldVisibility;
      container.inert = oldInert;
      if (oldAria === null) container.removeAttribute('aria-hidden'); else container.setAttribute('aria-hidden', oldAria);
      app._pfHiddenRestore = null;
    };
    const shield = document.createElement('div');
    shield.textContent = tr('replay.err.loadingShield');
    Object.assign(shield.style, { position: 'fixed', inset: '0', zIndex: '2147483647',
      background: '#101114', color: '#fff', display: 'grid', placeItems: 'center', fontSize: '16px' });
    const blockKey = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    document.body.appendChild(shield);
    window.addEventListener('keydown', blockKey, true);
    container.style.visibility = 'hidden'; container.inert = true; container.setAttribute('aria-hidden', 'true');
    app._controlledRebuild = true; this._controlledRebuild = true;
    let complete = false;
    try {
      await this._stopReplayHard(replay);
      if (!validate()) throw new Error(tr('pfGate.err.stateChanged'));
      app.replayCarryBar = carry;
      try { await app.seek(bar.timestamp); }
      finally { app.replayCarryBar = null; }
      if (!validate()) throw new Error(tr('pfGate.err.stateChanged'));
      app.replayParked = false;
      await replay.start({ from: bar.timestamp });
      if (replay.state.cursorTime == null && validate()) {
        await this._stopReplayHard(replay);
        app.replayCarryBar = carry;
        try { await app.seek(bar.timestamp); } finally { app.replayCarryBar = null; }
        await this._stopReplayHard(replay);
        if (!validate()) throw new Error(tr('pfGate.err.stateChanged'));
        await replay.start({ from: bar.timestamp });
      }
      const actual = app.feed.barAt(bar.timestamp), state = replay.state;
      if (!validate() || !state.active || state.cursorTime !== bar.timestamp || !actual ||
          ['timestamp', 'open', 'high', 'low', 'close'].some(k => actual[k] !== bar[k]) ||
          (actual.volume ?? 0) !== (bar.volume ?? 0)) throw new Error(tr('replay.err.windowMismatch'));
      this.cursor = bar.timestamp; this._rendered = { ...actual }; this._tickMap = new Map();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (!validate() || !replay.state.active || replay.state.cursorTime !== bar.timestamp) throw new Error(tr('replay.err.stateAfterWindow'));
      complete = true;
      return actual;
    } finally {
      app._controlledRebuild = false; this._controlledRebuild = false;
      app.replayCarryBar = null;
      if (complete) restoreChart();
      else app._pfHiddenRestore = restoreChart;
      window.removeEventListener('keydown', blockKey, true);
      shield.remove();
      if (complete) { this.onTick(bar, bar); this.emit(); }
    }
  }

  /** 回退 n 根（重建窗口，游标落在目标根） */
  async back(n = 1) {
    this.pause();
    let ts = this.cursor;
    for (let i = 0; i < n; i++) {
      const p = await this.source.prevBar(ts);
      if (!p) break;
      ts = p.timestamp;
    }
    await this.setStart(ts);
  }

  async jump(ts) { await this.setStart(ts); }

  play() {
    if (this.playing) return;
    const r = this.app.chart?.replay;
    if (!r) return;
    this._ensureReplay().then(() => {
      if (this.playing) r.play(this.msPerBar());
    });
    this.playing = true;
    this.emit();
  }

  pause() {
    this.playing = false;
    try { this.app.chart?.replay?.pause(); } catch {}
    this.emit();
  }

  toggle() { this.playing ? this.pause() : this.play(); }
  setSpeed(x) {
    this.speed = x;
    if (this.playing) { try { this.app.chart.replay.play(this.msPerBar()); } catch {} }
    this.emit();
  }
}
