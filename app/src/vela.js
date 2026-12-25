import { t as tr } from './i18n.js';
// Vela 0.9.3 装配：数据窗口（自定义 DataProvider）/ 原生回放（replay + setTicks 1m 推桶）/ 查询面。
// 对 main.js / workspace.js 暴露与旧 ChartApp / Replay 相同的公开面，业务层零改动（D4：本分支只有 Vela）。
import { PERIODS, periodSpanMs } from './aggregate.js';
import { BarSource } from './source.js';
import { TTFeed, windowDepthFor } from './vela-data.js';
import { decimalsFor } from './instruments.js';
import { registerVelaZhHans } from './vela-locale-zh.js';
import { getLocale, velaLocaleFor } from './i18n.js';
import { buildVelaTheme, currentThemeMode } from './chart.js';
import { ChartCompat } from './vela-compat.js';
import { beginChartLoad, endChartLoad, flashIndicatorLoading as pulseIndicatorLoading } from './loadingUi.js';

const VELA = () => window.VelaSDK;

const velaTheme = currentThemeMode;      // 亮暗模式只有 chart.js 一个真相源

/** 把 klinecharts 形状的方法挂到 Vela 实例上（`app.chart` 就是它，存量自检/旧代码直接调）。
 *  语义全落到 VelaChartApp 的兼容实现，这里只做转接 —— 不给内核塞状态。 */
function installChartCompat(chart, app) {
  if (!chart || chart.__ttCompat) return chart;
  const def = (k, fn) => { try { chart[k] = fn; } catch {} };
  def('getIndicators', () => app.indicators());
  def('createIndicator', (cfg, ...rest) => app.createIndicator(cfg, ...rest));
  def('removeIndicator', (q) => app.removeIndicator(q));
  def('overrideIndicator', (cfg) => app.overrideIndicator(cfg));
  def('getStyles', () => app.getStyles());
  def('setStyles', (s, ...rest) => app.setStyles(s, ...rest));
  def('getPaneOptions', () => app.getPaneOptions());
  def('getSize', () => app.getSize());
  def('setPaneOptions', (o) => app.setPaneOptions(o));
  def('removeOverlay', (q) => app.removeOverlay(q));
  def('getSupportedIndicators', () => app.getSupportedIndicators());
  def('getSupportedOverlays', () => app.getSupportedOverlays());
  chart.__ttCompat = true;
  chart.isVela = true;                  // 旧调用方（indicators.toggleBuiltin 等）据此走 vela 分支
  return chart;
}

/** 图表应用（Vela 版）：公开面 = 旧 chart.js 的 ChartApp。
 *  klinecharts 兼容面在 ChartCompat 基类里（vela-compat.js），这里是窗口重建 / 回放 / 资产查询这些 core。 */
export class VelaChartApp extends ChartCompat {
  /** 图表内核标记（selftest / 功能探测用） */
  isVela = true;
  constructor(container, profile, { period = '1m', replayStart = null } = {}) {
    super();                            // 派生自 ChartCompat（兼容面基类，无构造参数）
    this.container = container;
    this.profile = profile;
    this.source = new BarSource(profile);
    this.periodKey = PERIODS.some(p => p.key === period) ? period : '1m';
    // 有实时段时默认锚在实时边缘，否则锚在历史末尾（开盘即最新）——与旧版一致
    const liveEnd = profile.live?.last || 0;
    this.initialReplayAnchor = Number.isFinite(replayStart) && replayStart >= profile.first && replayStart <= profile.last ? replayStart : null;
    this.anchor = this.initialReplayAnchor ?? Math.max(profile.last || 0, liveEnd);
    this.depth = 20000;                 // 回放窗口深度（0.11 起允许 20k：1m≈14 天，堆 ~1 MB）
    this.chart = null;
    this.feed = null;          // 自定义 MarketDataFeed（store 锚定可见窗口）
    this._seekSeq = 0;
    this.stats = { loads: 0, lastMs: 0, lastCount: 0 };
    this._waiters = [];
    this._onInit = null;
    this.replayParked = false;   // true = 宿主不在回放态（内部 replay 若被 Vela 续上也不据其游标封顶）
  }

  /** Business queries must not expose the feed's undisclosed replay runway. */
  get bars() {
    const feed = this.feed, app = this;
    if (!feed) return null;
    if (this._businessBars?.feed === feed) return this._businessBars.view;
    const bound = (ts, n, inclusive = false) => {
      const bars = feed.mirror;
      let lo = 0, hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const time = bars[mid].time;
        if (inclusive ? time <= ts : time < ts) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const count = () => {
      if (app._controlledRebuild) return 0;
      const cap = app._cursorCap(), bars = feed.mirror;
      if (cap == null) return bars.length;
      const lo = bound(cap, bars.length, true);
      // A higher-timeframe forming bar must not use the full future bucket.
      if (lo && app.spanIsForming() && app.replayRef?._rendered?.timestamp !== bars[lo - 1].time) return lo - 1;
      return lo;
    };
    const read = (i, n) => {
      if (i < 0 || i >= n) return null;
      const b = feed.mirror[i];
      if (i === n - 1) {
        const forming = app.replayRef?._rendered;
        if (forming?.timestamp === b.time && forming.timestamp === app._cursorCap()) return { ...forming };
      }
      return { timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    };
    const range = (start, end, n) => {
      const bars = new Array(end - start);
      for (let i = start; i < end; i++) bars[i - start] = read(i, n);
      return bars;
    };
    const view = {
      get length() { return count(); },
      allBars: () => { const n = count(); return range(0, n, n); },
      lastBar: () => app.lastBar(),
      indexAtOrAfter: ts => Math.min(feed.indexAtOrAfter(ts), count()),
      barAt: ts => {
        const n = count(), i = bound(ts, n);
        return feed.mirror[i]?.time === ts ? read(i, n) : null;
      },
      barAtOrBefore: ts => {
        if (Number.isNaN(Number(ts))) return null;
        const n = count();
        return read(bound(ts, n, true) - 1, n);
      },
      barAtOrAfter: ts => {
        if (Number.isNaN(Number(ts))) return null;
        const n = count();
        return read(bound(ts, n), n);
      },
      barsInRange: (from, to) => {
        if (!(Number(from) <= Number(to))) return [];
        const n = count(), start = bound(from, n), end = bound(to, n, true);
        return range(start, Math.max(start, end), n);
      }
    };
    this._businessBars = { feed, view };
    return view;
  }

  spanIsForming() {
    return this.periodKey !== '1m' && !this.replayParked &&
      (!!this.chart?.replay?.state?.active || this.replayRef?._startTs != null);
  }

  /** 绘图列表（klinecharts overlay 形状，main.js 的样式面板/管理面板/右键菜单零改动） */
  overlayList() {
    const d = this.chart?.drawings;
    if (!d) return [];
    const REV = { trendline: 'segment', polyline: 'polyline', ray: 'rayLine', hline: 'horizontalStraightLine',
      hray: 'horizontalRayLine', fibretracement: 'fibonacciLine', parallelchannel: 'priceChannelLine',
      freehand: 'brush', position: 'longPosition' };
    let list = [];
    try { list = d.toJSON().drawings || []; } catch {}
    return list.map(x => ({
      id: x.id,
      name: (this.chart?.__ttDrawNames || window.__TT_DRAW_NAMES__ || {})[x.id] || x.props?.tt || REV[x.type] || x.type,
      points: (x.anchors || []).map(a => ({ timestamp: a.time, value: a.price })),
      styles: { line: { color: x.style?.lineColor, size: x.style?.lineWidth, style: x.style?.lineStyle,
        dashedValue: x.style?.lineStyle === 'dashed' ? [4, 4] : [1, 0] } },
      locked: !!x.locked, visible: x.visible !== false
    }));
  }

  /** 磁吸开关 → 原生吸附（weak = 吸最近 OHLC） */
  setMagnet(on) {
    try { this.chart?.drawings?.setSnapMode(on ? 'weak' : 'off'); } catch {}
  }

  /** 查询封顶：回放中 = 游标（旧 getDataList 回放时只含已揭示的根）；非回放 = 窗口锚点
   *  （store 为回放跑道在锚点右侧多放的根，对业务层不可见 —— 旧窗口右端 = 锚点的语义） */
  _cursorCap() {
    try {
      const s = this.chart?.replay?.state;
      // replayParked：宿主已退出回放（setStart({enter:false})）。Vela 的 setMarket 会「把回放续到
      // 新数据」把 active 又拉回来 —— 只要宿主不在回放态，就绝不能用它的游标封顶，
      // 否则实时永远追不上（症状：退不出回放 / 图表冻在旧游标 / 每轮重复"补齐 N 根"空转）。
      if (s?.active && s.cursorTime && !this.replayParked) return s.cursorTime;
    } catch {}
    // At the end of a loaded window Vela may temporarily deactivate replay.
    // Keep business queries capped at the replay cursor during that transition.
    if (!this.replayParked && this.replayRef?._startTs != null && Number.isFinite(this.replayRef.cursor)) {
      const span = periodSpanMs(this.periodKey);
      return Math.floor(this.replayRef.cursor / span) * span;
    }
    return this.anchor || null;
  }

  pageFor(key) { return (PERIODS.find(p => p.key === key) || PERIODS[0]).page; }

  async mount() {
    const { Vela } = VELA();
    registerVelaZhHans(VELA());       // [P5] zh-Hans 语言包（绘图工作流可见文本，未覆盖键回退英文）
    const locale = velaLocaleFor(getLocale());
    this.feed = new TTFeed(this, this.source);
    beginChartLoad({ symbol: this.profile?.symbol, timeframe: this.periodKey }, this);
    this.chart = new Vela(this.container, {
      theme: velaTheme(),
      locale,
      animations: { zoom: 35, pan: true, intro: false, liveBar: false },
      drawings: { toolbar: true },   // [P5] 官方原生绘图工具栏（工具全集 + 设置弹窗 + 撤销重做）
      live: true,                       // [R15] Pine 首跑依赖 feed 的合成首 tick
      ...this._marketWindow(this.anchor)
    }, { dataFeed: this.feed });
    // Vela 的 load:start / load:end 驱动加载遮罩与图例三点动画（切周期/定位/重灌窗口都会触发）
    try {
      this._offLoadStart = this.chart.on?.('load:start', (info) => beginChartLoad(info || {}, this));
      this._offLoadEnd = this.chart.on?.('load:end', (info) => endChartLoad(info || {}, this));
    } catch (e) { console.warn('[vela:loading-hooks]', e?.message || e); }
    this._theme = buildVelaTheme(velaTheme());     // 主题对象基线：setStyles 在它上面盖用户改的涨跌色/网格
    installChartCompat(this.chart, this);
    try { await this.chart.historyComplete(); } finally {
      this._recordWindow(this.anchor);
      endChartLoad({}, this);
    }
    // 容器尺寸变化兜底（Vela 自带观察，这里只防面板开合的极端情况）
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => { try { this.chart.resize(); } catch {} });
      this._ro.observe(this.container);
    }
    this.startOlderWatch();          // 左拉顶到窗口最前面时自动取更早的一段
    this.bindDrawingShortcuts();     // Alt+T/H/V… 选工具 + 原生 flyout 里的快捷键提示
    return this.chart;
  }

  /** 按 anchor 重建窗口。force 直接重读当前周期，无需切到另一个周期再切回来。 */
  async reloadWindow(anchorTs, { identity = false } = {}) {
    this._suppressOlder = true;
    this._reloading = (this._reloading || 0) + 1;
    try { return await this._reloadWindow(anchorTs, { identity }); }
    finally {
      this._reloading = Math.max(0, (this._reloading || 1) - 1);
      setTimeout(() => { this._suppressOlder = false; }, 120);
    }
  }

  _marketWindow(anchorTs) {
    const span = periodSpanMs(this.periodKey);
    const page = this.pageFor(this.periodKey);
    return {
      symbol: this.profile.symbol,
      timeframe: this.periodKey,
      bars: windowDepthFor(span, this.depth, page + 2),
      visibleRange: { from: anchorTs - page * span, to: anchorTs + span - 1 }
    };
  }

  async _reloadWindow(anchorTs, { identity = false } = {}) {
    const t0 = performance.now();
    await this.chart.setMarket({ ...this._marketWindow(anchorTs), force: !identity });
    try { await this.chart.historyComplete(); } catch {}   // 深度回填落地后再继续（防乱序/镜像未齐）
    this._recordWindow(anchorTs);
    return performance.now() - t0;
  }

  _recordWindow(anchorTs) {
    const span = periodSpanMs(this.periodKey);
    // 只有新窗口真的覆盖了 anchor 才认这次锚点：重灌可能被 setMarket 的身份缓存挡掉，
    // 那时窗口没动、anchor 却被推走 → app.bars 一根都取不到（实测：换品种后主图空白、
    // 右侧价格轴还停在上一个品种）。覆盖不到就保留旧锚并记一次 miss。
    const mm = this.feed?.mirror;
    const covered = !!(mm && mm.length && mm[0].time <= anchorTs && mm[mm.length - 1].time >= anchorTs - span);
    if (covered) { this.anchor = anchorTs; this._reloadMissed = 0; }
    else this._reloadMissed = (this._reloadMissed || 0) + 1;
    this.stats = {
      loads: this.stats.loads + 1,
      lastMs: +(this.feed.lastReadMs || 0).toFixed(1),
      lastCount: this.feed.length
    };
    this._markLoaded(this.feed.length);
    if (this._onInit) { const f = this._onInit; this._onInit = null; f(this.feed.length); }
  }

  /** 窗口右端定到 ts 并重灌（回放起点 / 跳转 / 回退共用）——语义同旧 seek */
  async seek(ts) {
    await this.reloadWindow(ts);
    return this.lastTs();
  }

  async goto(timestampMs) { return this.seek(timestampMs); }

  /** 实时续传后把「窗口右端」跟到最新一根（只推 anchor，不重建 store）。
   *  不跟进的话 lastTs() 会永远停在退出回放时的锚点：实时追赶每轮都判定"落后 N 根"，
   *  重复推同样的根，图表看着就是不走（实测症状）。 */
  /** 绘图工具快捷键（Alt+ 组合）。功能键由 host 绑定，提示用
   *  chart.drawings.setToolShortcuts() 推给原生 flyout —— 文档："Hints are pushed as
   *  display strings via setToolShortcuts, so they always match the host's bindings". */
  static DRAW_KEYS = {
    trendline: 't', hline: 'h', vline: 'v', ray: 'r',
    parallelchannel: 'p', rectangle: 'b', text: 'x'
  };

  bindDrawingShortcuts() {
    const d = this.chart?.drawings;
    if (!d || this._drawKeysBound) return;
    this._drawKeysBound = true;
    const hints = {};
    for (const [tool, key] of Object.entries(VelaChartApp.DRAW_KEYS)) hints[tool] = `Alt+${key.toUpperCase()}`;
    try { d.setToolShortcuts?.(hints); } catch (e) { console.warn('[vela:shortcuts]', e?.message || e); }
    const onKey = (ev) => {
      if (!ev.altKey || ev.ctrlKey || ev.metaKey) return;
      const tag = (ev.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || ev.target?.isContentEditable) return;
      const hit = Object.entries(VelaChartApp.DRAW_KEYS).find(([, k]) => k === ev.key.toLowerCase());
      if (!hit) return;
      ev.preventDefault();
      try { d.setTool(hit[0]); } catch (e) { console.warn('[vela:shortcut]', e?.message || e); }
    };
    window.addEventListener('keydown', onKey, true);
    this._drawKeyOff = () => window.removeEventListener('keydown', onKey, true);
  }

  /** 视口左缘顶到窗口最前面时自动换锚取更早的一段。
   *  Vela 0.11 的 feed 只有 load（整窗）+ loadRange（尾部续传），左拉不会自己取历史
   *  （实测：panBy 之后 feed.calls 为空、镜像首根不变）——只能按新锚重建窗口。 */
  startOlderWatch() {
    if (this._olderEvents || !this.container) return;
    const events = new AbortController();
    const opts = { passive: true, capture: true, signal: events.signal };
    let drag = null;
    const mark = () => {
      this._userPanAt = performance.now();
      clearTimeout(this._olderTimer);
      this._olderTimer = setTimeout(() => {
        this._olderTimer = null;
        this._checkOlder();
      }, 200);
    };
    this.container.addEventListener('wheel', mark, opts);
    this.container.addEventListener('pointerdown', event => {
      if (event.button === 0 && event.isPrimary) drag = { id: event.pointerId, x: event.clientX, moved: false };
    }, opts);
    this.container.addEventListener('pointermove', event => {
      if (drag?.id !== event.pointerId || Math.abs(event.clientX - drag.x) < 4) return;
      drag.x = event.clientX;
      drag.moved = true;
      this._draggingHistory = true;
      mark();
    }, opts);
    const finish = event => {
      if (event.type !== 'blur' && event.pointerId !== drag?.id) return;
      if (drag?.moved) mark();
      drag = null;
      this._draggingHistory = false;
    };
    const win = this.container.ownerDocument.defaultView;
    for (const type of ['pointerup', 'pointercancel', 'blur']) win.addEventListener(type, finish, opts);
    this._olderEvents = events;
  }

  stopOlderWatch() {
    if (this._olderTimer) { clearTimeout(this._olderTimer); this._olderTimer = null; }
    this._olderEvents?.abort();
    this._olderEvents = null;
    this._userPanAt = null;
    this._draggingHistory = false;
  }

  async _checkOlder() {
    const m = this.feed?.mirror, c = this.chart;
    if (!m?.length || !c || this._suppressOlder || this._olderBusy || this._reloading || this.canLoadOlder?.() === false) return;
    const idle = performance.now() - (this._userPanAt ?? -Infinity);
    if (this._draggingHistory || idle < 180 || idle > 1200) return;
    if (c.replay?.state?.playing || this.isReplayPlaying?.()) return;
    let vr = null;
    try { vr = c.getVisibleRange(); } catch { return; }
    const from = vr?.from;
    if (!Number.isFinite(from)) return;
    // 可见区间只有几根宽 = 缩放塌了（换档案恢复旧区间时会这样），这不是用户在左拉，
    // 再翻页只会把 anchor 越推越远、主图更空。
    if (!Number.isFinite(vr?.to) || vr.to - from < periodSpanMs(this.periodKey) * 3) return;
    const span = periodSpanMs(this.periodKey);
    const first = m[0].time;
    // 可见区间左端比窗口还早 = 用户把镜头拉得比窗口更宽（换品种后恢复旧缩放也会这样）。
    // 这时再「向前翻页」会让 anchor 一路走到窗口之前 → 一根 K 线都画不出来（实测：主图空白、
    // 右侧还留着上一个品种的价格轴）。只在左缘正好压在窗口起点时才翻页。
    if (from < first) return;
    // 留一段跑道就提前取：等真的顶到左缘再取，用户必然会看到 1~2 秒空白。
    if (from > first + span * 120) return;               // 距窗口起点还远（2 小时 1m 跑道）
    const oldest = this.profile?.first ?? first;
    if (first <= oldest + span * 2) return;                      // 档案最老就在这儿了
    const replayCursor = c.replay?.state?.cursorTime;
    // One refill per gesture. SetMarket replaces the series, so keep it out of the
    // drag itself and restore the user's view after the earlier bars arrive.
    this._userPanAt = null;
    this._olderBusy = true;
    const before = first;
    try {
      // 一次多取几屏：步长太小 → 每拖一点就再等一轮，体感就是「总要等 1~2 秒」。
      await this.reloadWindow(Math.max(oldest, from - span * this.pageFor(this.periodKey) * 2));
      const after = this.feed?.mirror?.[0]?.time;
      if (!this._userPanAt && after < before && c === this.chart &&
          (replayCursor == null || c.replay?.state?.cursorTime === replayCursor)) {
        c.setVisibleRange(vr);
      }
    } catch (e) {
      console.warn('[vela:older]', e?.message || e);
    } finally {
      const after = this.feed?.mirror?.[0]?.time;
      // 窗口没往前挪（重灌被挡 / 已到能取到的最老）就别再翻，否则 anchor 会一路走到窗口
      // 之外，图表整片空白，而且每次 400ms 都再撞一次。
      if (after == null || after >= before) this._olderMisses = (this._olderMisses || 0) + 1;
      else this._olderMisses = 0;
      const backoff = this._olderMisses >= 2 ? 5000 : 120;
      setTimeout(() => { this._olderBusy = false; }, backoff);
    }
  }

  followLive(ts) {
    const t = Number(ts);
    if (!Number.isFinite(t) || t <= 0) return;
    try { if (this.chart?.replay?.state?.active) return; } catch {}
    if (t > (this.anchor || 0)) this.anchor = t;
  }

  /** 样式适配：main.js/theme.js 仍是按 klinecharts 的 setStyles 形状调（版面设置里改涨跌色、
   *  网格、主题切换），Vela 内核只有 setTheme(theme 对象) —— 在这里做最小映射，
   *  否则这些「图表设置」在 vela 分支上全是无声 no-op（且每次切 tab 抛一条 TypeError）。 */
  setStyles(styles = {}) {
    try {
      const base = buildVelaTheme(velaTheme());   // 每次按当前亮暗模式重算：切主题时底色/文字色才会跟着换
      const bar = styles.candle?.bar || {};
      const up = bar.upColor || base.upColor;
      const down = bar.downColor || base.downColor;
      const gridOn = styles.grid?.show !== false;
      const gridColor = styles.grid?.horizontal?.line?.color || styles.grid?.vertical?.line?.color;
      const theme = { ...base };
      if (gridColor) theme.gridColor = gridOn ? gridColor : 'rgba(0,0,0,0)';
      // 自定义底色：applyLayout 把颜色写在 --chart-bg 上（Vela 不读 CSS 变量），这里同步给内核
      try {
        const bg = getComputedStyle(document.documentElement).getPropertyValue('--chart-bg').trim();
        if (bg) theme.background = bg;
      } catch {}
      this.chart?.setTheme?.(theme);
      // 涨跌色不在 theme 里（内核 deriveTheme 会用 config.candles 覆盖），必须走 applyConfig
      const upBorder = bar.upBorderColor || up;
      const downBorder = bar.downBorderColor || down;
      try {
        this.chart?.renderer?.applyConfig?.({ candles: {
          upColor: up, downColor: down,
          borderUpColor: upBorder, borderDownColor: downBorder,
          wickUpColor: bar.upWickColor || upBorder, wickDownColor: bar.downWickColor || downBorder
        } });
      } catch (e) { console.warn('[vela:styles:candles]', e?.message || e); }
      this._theme = theme;
      this._userStyles = styles;      // getStyles 回读（旧口径）
      return true;
    } catch (e) { console.warn('[vela:styles]', e?.message || e); return false; }
  }


  async switchPeriod(key) {
    if (!PERIODS.some(p => p.key === key)) return;
    this.periodKey = key;
    await this.reloadWindow(this.anchor, { identity: true });
  }

  /** 当前最后一根的时间戳（没有就 null）；回放中封顶在游标 */
  lastTs() {
    if (this._controlledRebuild) return null;
    const cap = this._cursorCap();
    const b = cap ? this.feed?.barAtOrBefore(cap) : this.feed?.lastBar();
    return b ? b.timestamp : null;
  }

  lastBar() {
    if (this._controlledRebuild) return null;
    const cap = this._cursorCap();
    if (cap == null) return this.feed?.lastBar() || null;
    // 回放中：>1m 的 forming 桶是逐 tick 的渲染态，store 里只有完整桶 —— 优先取渲染态
    return this.replayRef?._rendered || this.feed?.barAtOrBefore(cap) || null;
  }

  /** 实时数据落库后刷新「有实时段」的标志（语义同旧版） */
  async refreshLive() {
    try {
      const { getProfile } = await import('./db.js');
      const p = await getProfile(this.profile.id);
      if (p) {
        this.profile = { ...this.profile, ...p };
        this.source.hasLive = !!(p.live && (p.live.days || []).length);
      }
      return !!this.source.hasLive;
    } catch { return false; }
  }

  /** 旧回放推杆：Vela 用原生 replay，推bar语义作废（保留空实现防旧调用点炸） */
  pushBar() {}

  /** 数据到手后再定小数位（Vela 侧由 getSymbolInfo 提供，这里只返回位数保持兼容） */
  applyPrecisionFromData() {
    try {
      const b = this.lastBar();
      return decimalsForSafe(this.profile.symbol, b ? b.close : null);
    } catch { return null; }
  }

  waitLoaded(timeout = 8000) {
    const n = this.feed?.length || 0;
    if (n > 0) return Promise.resolve(n);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(tr('vela.err.loadTimeout'))), timeout);
      this._waiters.push((count) => { clearTimeout(timer); resolve(count); });
    });
  }

  /** 兼容旧接口：等一次窗口重建落地 */
  waitInit(timeout = 8000) {
    if (this.feed?.length > 0) return Promise.resolve(this.feed.length);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this._onInit = null; reject(new Error(tr('vela.err.loadTimeout'))); }, timeout);
      this._onInit = (n) => { clearTimeout(timer); this._onInit = null; resolve(n); };
    });
  }

  _markLoaded(n) {
    const waiters = this._waiters;
    this._waiters = [];
    for (const fn of waiters) fn(n);
  }

  /** 图例三点加载动画（添加/重算指标时短暂展示） */
  flashIndicatorLoading(ms = 260) { pulseIndicatorLoading(this, ms); }

  dispose() {
    this.stopOlderWatch();
    try { this._drawKeyOff?.(); } catch {}
    this._drawKeyOff = null;
    this._smcDispose?.();
    this._smcDispose = null;
    this._businessBars = null;
    try { this._offLoadStart?.(); } catch {}
    try { this._offLoadEnd?.(); } catch {}
    this._offLoadStart = null; this._offLoadEnd = null;
    endChartLoad({}, this);
    try { this._ro?.disconnect(); } catch {}
    try { this.chart?.destroy(); } catch {}
    this.chart = null;
  }
}
function decimalsForSafe(symbol, close) {
  try { return decimalsFor(symbol, close); } catch { return 2; }
}

// 回放拆到 replayV.js（游标/跑道/tick 源自成一块）；这里 re-export，调用方导入点不变。
export { ReplayV } from './replayV.js';
