// Vela 的 klinecharts 兼容面：把「旧调用方按 klinecharts 形状调」的那些口子，映射到 Vela 原生 API。
// 这些方法只读 this.chart / this.profile / this.periodKey 等实例字段，不含状态，所以放成一个基类，
// VelaChartApp 继承它 —— 语义与搬移前逐行一致，只是不再和 core（窗口重建 / 回放 / 资产查询）混在一个类里。
// 新代码请直接用 Vela 原生面；这层只为存量调用方（自检、旧面板）活着。
import { buildVelaTheme, currentThemeMode } from './chart.js';
import {
  calcLen, clearCalcLen, setCalcLen, setStyles, nativeTypes,
  figures, figureKeys, styles as indStyles,
  lastValues as indLastValues, rows as indRows, rowAt, pineOf
} from './indState.js';
import { layer, flow, dropLayer, kick } from './layerBus.js';

const velaTheme = currentThemeMode;

export class ChartCompat {
  /* ---------------- klinecharts 兼容面 ----------------
     存量 selftest*.js 与少量旧代码仍按 klinecharts 形状调（getIndicators / createIndicator /
     removeIndicator / getStyles / removeOverlay / getSupportedIndicators）。这里把同一语义映射到
     vela 原生 API：既不整批作废用例，也不让旧调用静默失败。新代码请直接用 vela 原生面。 */

  /** 指标把手列表（补 name / paneId / remove 别名，保留 id / nativeType）
   *  name 用「去 TT_ 前缀的旧名」：存量代码/面板都按 i.name === 'ZLEMA' 这种口径判断 */
  indicators() {
    let raw = [];
    try { raw = this.chart?.indicators?.() || []; } catch { raw = []; }
    // 指标归属哪个 pane：内核把手不带 paneId，只能反查 panesControl 的 indicators 列表
    const paneOf = {};
    try {
      let plist = this.chart?.panesControl?.list?.() || [];
      if (!Array.isArray(plist)) plist = [plist];
      for (const p of plist) {
        const pid = (p?.kind === 'price' || p?.id === 'price') ? 'candle_pane' : (p?.id || 'pane');
        const ids = Array.isArray(p?.indicators) ? p.indicators : Object.keys(p?.indicators || {});
        for (const x of ids) paneOf[typeof x === 'string' ? x : (x?.id)] = pid;
      }
    } catch {}
    const chart = this.chart;
    const scope = chart?.data;
    // Pine 脚本指标：内核按脚本 id 建，旧口径按 PINE_<id> 认它
    return raw.map((h) => {
      const nt = h.nativeType || h.id || '';
      const pr = pineOf(chart, `PINE_${h.id}`) || pineOf(chart, `PINE_${nt}`);
      const lname = String(nt).replace(/^TT_/, '');      // 旧口径名（不带 TT_）
      return {
        id: h.id,
        nativeType: pr ? pr.kernelId : h.nativeType,
        name: pr ? `PINE_${pr.kernelId}` : (h.name || String(nt).replace(/^TT_/, '')),
        shortName: pr ? String(pr.name || '').slice(0, 20) : undefined,
        paneId: paneOf[h.id] || h.paneId || h.pane || 'candle_pane',
        visible: h.visible !== false,
        calcParams: (() => {
          try {
            const v = typeof h.inputValues === 'function' ? h.inputValues() : (h.values || {});
            const arr = Object.keys(v || {}).sort().map((k) => Number(v[k])).filter((n) => Number.isFinite(n));
            const lim = calcLen(scope, lname);
            return (Number.isFinite(lim) && lim > 0) ? arr.slice(0, lim) : arr;
          } catch { return []; }
        })(),
        styles: (() => {
          if (pr) return { lines: (pr.lines || []).map((l) => ({ key: l.key, c: l.color, color: l.color, size: l.size })) };
          const over = indStyles(scope, lname) || {};
          const defs = figures(lname);
          const keys = figureKeys(lname);
          const src0 = defs.length ? defs : keys.map((k) => ({ key: k, color: '#8adeff', size: 1 }));
          const lim = calcLen(scope, lname);
          const src = (Number.isFinite(lim) && lim > 0) ? src0.slice(0, lim) : src0;
          return { lines: src.map((d) => {
            const c = over[d.key]?.color || d.color;
            return { key: d.key, c, color: c, size: over[d.key]?.size ?? d.size };
          }) };
        })(),
        figures: pr
          ? (pr.names || []).map((n) => ({ key: n, title: n, type: 'line', color: '#8adeff', size: 1 }))
          : figures(lname),
        // Pine 用自留快照，其余指标读 emit 时发布的末根值
        lastValues: pr
          ? ((pr.data || [])[(pr.data || []).length - 1] || null)
          : indLastValues(scope, lname),
        valueAt: time => pr ? null : rowAt(scope, lname, time),
        // 旧口径把指标载荷挂在 result.__smc（SMC/Flow 自绘层的数据源）
        get result() {
          if (pr) return (pr.data || []).slice();          // Pine 脚本：逐根快照
          const t = String(nt || '');
          if (!t.startsWith('TT_')) return undefined;
          const per = indRows(scope, lname);
          const lay = layer(t, chart);
          const pay = lay?.__smc || flow(t, chart) || null;
          const arr = Array.isArray(per) ? per.slice() : (pay ? [] : null);
          if (!arr) return undefined;
          if (pay) arr.__smc = pay;
          return arr;
        },
        raw: h,
        remove: () => { try { h.remove?.(); } catch {} }
      };
    });
  }

  getIndicators() { return this.indicators(); }

  /** 按 id / nativeType / 旧名（TT_ 前缀可省）/ paneId 删指标。
   *  同名多实例时逐个删：一次删一个后要把列表重新读一遍（内核会重排把手）。 */
  removeIndicator(q = {}) {
    const name = typeof q === 'object' ? (q.name || null) : String(q);
    const match = (h) => (
      (q.id && h.id === q.id) ||
      (q.nativeType && h.nativeType === q.nativeType) ||
      (name && (h.name === name || h.nativeType === name || h.nativeType === 'TT_' + name)) ||
      (q.paneId && h.paneId === q.paneId)
    );
    let removed = 0;
    for (let guard = 0; guard < 16; guard++) {
      const hit = this.indicators().find(match);
      if (!hit) break;
      const nt = hit.nativeType;
      hit.remove();
      // 自绘层（SMC/Flow）摘指标后画布不会自己擦：清载荷 + 直接擦 canvas，避免残影
      if (nt && String(nt).startsWith('TT_')) {
        try { dropLayer(nt, this.chart); } catch {}
      }
      removed++;
    }
    try { kick(this.chart); } catch {}
    return removed > 0;
  }

  /** 旧建指标口子：一律映射成注册过的 native 指标（TT_<name>） */
  createIndicator(cfg = {}) {
    const scope = this.chart?.data;
    try {
      const nm = typeof cfg === 'string' ? cfg : (cfg?.name || cfg?.nativeType);
      if (nm) clearCalcLen(scope, String(nm).replace(/^TT_/, ''));
    } catch {}
    const name = typeof cfg === 'string' ? cfg : (cfg.name || cfg.nativeType);
    if (!name) return null;
    // 旧口径习惯在建指标时就把 calcParams / lines 一起塞进来，这里等价落到 inputs 与样式表
    if (typeof cfg === 'object' && cfg) {
      if (Array.isArray(cfg.calcParams) && cfg.calcParams.length) {
        cfg.inputs = Object.assign({}, cfg.inputs);
        cfg.calcParams.forEach((v, i) => { cfg.inputs['p' + i] = v; });
        setCalcLen(scope, name, cfg.calcParams.length);
      }
      if (Array.isArray(cfg.styles?.lines) && cfg.styles.lines.length) {
        const keys = figureKeys(name);
        const bag = { ...(indStyles(scope, name) || {}) };
        cfg.styles.lines.forEach((l, i) => {
          const k = l?.key || keys[i];
          if (!k || !l) return;
          bag[k] = { ...(bag[k] || {}), ...(l.hidden ? { color: 'rgba(0,0,0,0)' } : (l.c || l.color ? { color: l.c || l.color } : {})), ...(Number.isFinite(l.size || l.width) ? { size: l.size || l.width } : {}) };
        });
        setStyles(scope, name, bag);
      }
    }
    // 先按自研指标（TT_<name>）找，找不到就用内核自带原生类型（MACD/RSI/KDJ/BOLL…）
    let type = name.startsWith('TT_') ? name : 'TT_' + name;
    try {
      const known = nativeTypes();
      if (Array.isArray(known) && known.length && !known.includes(type) && !name.startsWith('TT_')) type = name;
    } catch {}
    try {
      this.chart?.addNativeIndicator?.(type, cfg.inputs ? { inputs: cfg.inputs } : undefined);
      try { kick(this.chart); } catch {}     // SMC/Flow 自绘层：载荷由 host 侧算，加完要踢一下
      return { id: type, name, paneId: cfg.paneId || 'candle_pane' };
    } catch (e) { console.warn('[vela:createIndicator]', type, e?.message || e); return null; }
  }

  /** 旧样式读回（只覆盖我们会写的那几个键）。base 必须按当前主题重算，否则切主题读不到新色 */
  getStyles() {
    const s = this._userStyles || {};
    const base = buildVelaTheme(velaTheme());
    const bar = s.candle?.bar || {};
    const grid = s.grid || {};
    return {
      candle: { bar: {
        upColor: bar.upColor || base.upColor, downColor: bar.downColor || base.downColor,
        upBorderColor: bar.upBorderColor || bar.upColor || base.upColor,
        downBorderColor: bar.downBorderColor || bar.downColor || base.downColor,
        upWickColor: bar.upWickColor || bar.upColor || base.upColor,
        downWickColor: bar.downWickColor || bar.downColor || base.downColor
      } },
      grid: {
        show: grid.show !== false,
        horizontal: { line: { color: grid?.horizontal?.line?.color || base.gridColor } },
        vertical: { line: { color: grid?.vertical?.line?.color || base.gridColor } }
      }
    };
  }

  /** 旧面板改参口子 → Vela panesControl.setHeightWeight（height 当权重用，比例等价） */
  setPaneOptions(opt = {}) {
    const ctrl = this.chart?.panesControl;
    if (!ctrl?.list) return false;
    let list = [];
    try { list = ctrl.list() || []; } catch { return false; }
    if (!Array.isArray(list)) list = [list];
    const key = opt.id;
    const hit = list.find(p => (p.id === key) || (key === 'candle_pane' && (p.id === 'price' || p.kind === 'price')));
    if (!hit) return false;
    const h = Number(opt.height);
    if (Number.isFinite(h) && h > 0 && typeof ctrl.setHeightWeight === 'function') {
      try { ctrl.setHeightWeight(hit.id, h); return true; } catch { return false; }
    }
    return false;
  }

  /** 旧画布尺寸查询 → 容器实际像素 */
  getSize() {
    const el = this.chart?.container || this.container;
    if (!el) return { width: 0, height: 0 };
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: el.clientWidth, height: el.clientHeight };
    return { width: Math.round(r.width), height: Math.round(r.height) };
  }

  /** 旧面板查询口子 → Vela panesControl（主图 id 统一报 candle_pane，`x_axis_pane` 语义不变） */
  getPaneOptions() {
    const ctrl = this.chart?.panesControl;
    let list = [];
    try { list = ctrl?.list?.() || []; } catch { list = []; }
    if (!Array.isArray(list)) list = list ? [list] : [];
    const weights = list.reduce((s, p) => s + (Number(p?.heightWeight) || 1), 0) || 1;
    const H = this.chart?.container?.clientHeight || this.container?.clientHeight || 0;
    return list.map((p, i) => ({
      id: (p?.kind === 'price' || p?.id === 'price') ? 'candle_pane' : (p?.id || 'pane-' + i),
      order: Number.isFinite(p?.order) ? p.order : i,
      type: p?.kind,
      height: H ? Math.round(((Number(p?.heightWeight) || 1) / weights) * H) : 0,
      data: p
    }));
  }

  /** 旧清图画口子 → 清空 Vela 绘图 */
  removeOverlay() {
    try {
      const dr = this.chart?.drawings;
      const all = dr?.all?.() || [];
      if (all.length) dr.removeMany?.(all.map((d) => d.id));
      else all.forEach((d) => { try { dr?.remove?.(d.id); } catch {} });
      return true;
    } catch { return false; }
  }

  /** 旧「可用指标」查询 → 当前挂图的原生类型（TT_ 前缀去掉给旧名） */
  /** 已注册指标清单（旧口径问「库里有啥」）：自研 native 的旧名 + 内核自带原生类型 */
  getSupportedIndicators() {
    const out = new Set();
    try {
      for (const t of nativeTypes()) out.add(String(t).replace(/^TT_/, ''));
    } catch {}
    try {
      const kern = this.chart?.availableNativeIndicators?.();
      const add = (v) => { if (typeof v === 'string') out.add(v); else if (v && typeof v === 'object') out.add(v.type || v.id || v.name); };
      if (Array.isArray(kern)) kern.forEach(add);
      else if (kern && typeof kern === 'object') Object.keys(kern).forEach((k) => out.add(k));
    } catch {}
    return [...out].filter(Boolean);
  }

  /** 旧改参口子：calcParams → inputs.p0/p1…（Vela 侧指标参数是 inputs 对象） */
  overrideIndicator(cfg = {}) {
    const scope = this.chart?.data;
    const name = cfg.name || cfg.nativeType;
    const h = this.indicators().find((x) => name && (
      x.name === name || x.nativeType === name || x.nativeType === 'TT_' + name
    ));
    const raw = h?.raw;
    if (!raw) return false;
    if (cfg.visible !== undefined && typeof raw.setVisible === 'function') {
      try { raw.setVisible(!!cfg.visible); } catch {}
      if (h.nativeType?.startsWith('TT_FLOW_')) {
        if (!cfg.visible) {
          dropLayer(h.nativeType, this.chart);
          this.chart.resize?.();
        }
        kick(this.chart);
      }
      if (!cfg.calcParams && !cfg.styles && !cfg.inputs) return true;
    }
    let inputs = cfg.inputs || null;
    if (!inputs && Array.isArray(cfg.calcParams)) {
      inputs = {};
      cfg.calcParams.forEach((v, i) => { inputs['p' + i] = v; });
      // 旧口径：参数个数即线数，多于该数的线不再画
      setCalcLen(scope, h.name, cfg.calcParams.length);
    }
    // 线样式覆盖：内核不承载业务线色（props 面为空），改由 emit 时按 key 覆盖
    let styleTouched = false;
    const lines = cfg.styles?.lines || cfg.styles?.series;
    if (Array.isArray(lines) && lines.length) {
      const keys = figureKeys(h.name);
      const bag = { ...(indStyles(scope, h.name) || {}) };
      lines.forEach((ln, i) => {
        const key = ln?.key || keys[i];
        if (!key || !ln) return;
        bag[key] = { ...(bag[key] || {}),
          ...(ln.c ? { color: ln.c } : {}),
          ...(ln.color ? { color: ln.color } : {}),
          ...(Number.isFinite(ln.size) ? { size: ln.size } : {}),
          ...(Number.isFinite(ln.width) ? { size: ln.width } : {}) };
        styleTouched = true;
      });
      setStyles(scope, h.name, bag);
    }
    if (!inputs && !styleTouched) return false;
    // 参数变更走内核输入面；只改颜色时用同样的参数回灌一次，强制重算重绘
    const vals = inputs || (typeof raw.inputValues === 'function' ? { ...raw.inputValues() } : null);
    if (vals) {
      for (const fn of ['setInputs', 'updateInputs', 'setParams', 'reconfigure']) {
        if (typeof raw[fn] === 'function') {
          try {
            raw[fn](vals);
            if (h.nativeType?.startsWith('TT_FLOW_')) kick(this.chart);
            return true;
          } catch {}
        }
      }
    }
    return styleTouched;
  }

  /** 旧「可用绘图」查询 → Vela 原生绘图工具清单 */
  getSupportedOverlays() {
    try {
      const s = this.chart?.drawings?.supported;
      const v = typeof s === 'function' ? s() : s;
      if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x.type || x.id || x.name)).filter(Boolean);
      if (v && typeof v === 'object') return Object.keys(v);
    } catch {}
    return [];
  }
}
