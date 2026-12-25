import { kvGet, kvSet } from './db.js';
import { SMC_PRESETS, SMC_PRESET_BY_ID, loadSmcPreset } from './smcPreset.js';
import { libList, loadPineApplied } from './pine.js';
import { CUSTOM_META } from './customIndicators.js';
import { OSC_META } from './oscIndicators.js';
import { supportedNames, forget, setCalcLen, setStyles, figureKeys, styles } from './indState.js';
import { dropLayer, kick } from './layerBus.js';
export { CUSTOM_META, OSC_META };
import { t as tr, getLocale } from './i18n.js';

function localizedMap(prefix, source) {
  const out = {};
  for (const key of Object.keys(source)) {
    Object.defineProperty(out, key, { enumerable: true, get() { return tr(`${prefix}.${key}`); } });
  }
  return out;
}


// 指标库：klinecharts 内置指标 + 本地 Pine 自编
// 只做“有没有上图”的开关与面板数量控制，指标本身的算法全交给内核 / PineTS
export const OVERLAY_INDS = new Set(['MA', 'EMA', 'SMA', 'BOLL', 'SAR', 'BBI',
  ...Object.keys(CUSTOM_META)]);                 // 自建指标都是主图叠加

export const LABELS = localizedMap('indicator.labels', {
  MA: true,
  EMA: true,
  SMA: true,
  BOLL: true,
  SAR: true,
  BBI: true,
  MACD: true,
  RSI: true,
  KDJ: true,
  CCI: true,
  WR: true,
  BIAS: true,
  DMI: true,
  CR: true,
  PSY: true,
  ROC: true,
  MTM: true,
  TRIX: true,
  OBV: true,
  VR: true,
  DMA: true,
  AVP: true,
  AO: true,
  EMV: true,
  PVT: true,
  VOL: true
});

/** 一句话说明（指标库里展示） */
const DESCS = localizedMap('indicator.descs', {
  MA: true,
  EMA: true,
  SMA: true,
  BOLL: true,
  SAR: true,
  BBI: true,
  MACD: true,
  RSI: true,
  KDJ: true,
  CCI: true,
  WR: true,
  BIAS: true,
  DMI: true,
  CR: true,
  PSY: true,
  ROC: true,
  MTM: true,
  TRIX: true,
  OBV: true,
  VR: true,
  DMA: true,
  AVP: true,
  AO: true,
  EMV: true,
  PVT: true,
  VOL: true
});

/** 指标库分类（顺序即面板里的顺序） */
export const IND_CATS = [
  { key: 'fav', get label() { return tr('indicator.cats.fav.label'); }, get group() { return tr('indicator.groups.my'); } },
  { key: 'combos', get label() { return tr('indicator.cats.combos.label'); }, get group() { return tr('indicator.groups.my'); } },
  { key: 'pine', get label() { return tr('indicator.cats.pine.label'); }, get group() { return tr('indicator.groups.my'); } },
  { key: 'vela-all', get label() { return tr('indicator.cats.vela-all.label'); }, get group() { return tr('indicator.groups.vela'); } },
  { key: 'vela-trend', get label() { return tr('indicator.cats.vela-trend.label'); }, get group() { return tr('indicator.groups.vela'); } },
  { key: 'vela-momentum', get label() { return tr('indicator.cats.vela-momentum.label'); }, get group() { return tr('indicator.groups.vela'); } },
  { key: 'vela-volatility', get label() { return tr('indicator.cats.vela-volatility.label'); }, get group() { return tr('indicator.groups.vela'); } },
  { key: 'vela-volume', get label() { return tr('indicator.cats.vela-volume.label'); }, get group() { return tr('indicator.groups.vela'); } },
  { key: 'vela-structure', get label() { return tr('indicator.cats.vela-structure.label'); }, get group() { return tr('indicator.groups.vela'); } },
  { key: 'smc', get label() { return tr('indicator.cats.smc.label'); }, get group() { return tr('indicator.groups.luxalgo'); } },
  { key: 'key', get label() { return tr('indicator.cats.key.label'); }, get group() { return tr('indicator.groups.local'); } },
  { key: 'flow', get label() { return tr('indicator.cats.flow.label'); }, get group() { return tr('indicator.groups.local'); } },
  { key: 'ma', get label() { return tr('indicator.cats.ma.label'); }, get group() { return tr('indicator.groups.local'); } },
  { key: 'general', get label() { return tr('indicator.cats.general.label'); }, get group() { return tr('indicator.groups.local'); } }
];

/* ---------------- Vela 原生指标目录 ---------------- */

const VELA_TREND = new Set(['sma', 'ema', 'moving-average', 'rma', 'zlema', 'vidya', 'ma-envelope',
  'lsma', 'linear-regression-slope', 'ma-cross', 'ema-cross', 'ma-with-ema-cross', 'moving-average-double',
  'moving-average-triple', 'moving-average-multiple', 'guppy-multiple-moving-average', 'supertrend',
  'chandelier-exit', 'chande-kroll-stop', 'williams-alligator', 'ichimoku-cloud', 'parabolic-sar']);
const VELA_MOMENTUM = new Set(['rsi', 'stochastic', 'stochastic-rsi', 'macd', 'ppo', 'awesome-oscillator',
  'accelerator-oscillator', 'commodity-channel-index', 'williams-percent-r', 'chande-momentum-oscillator',
  'connors-rsi', 'fisher-transform', 'trix', 'true-strength-index', 'smi-ergodic', 'schaff-trend-cycle',
  'know-sure-thing', 'coppock-curve', 'detrended-price-oscillator', 'rate-of-change', 'momentum',
  'ultimate-oscillator', 'relative-vigor-index', 'relative-volatility-index', 'balance-of-power', 'elder-ray',
  'accumulative-swing-index', 'rank-correlation-index', 'majority-rule', 'aroon', 'average-directional-index',
  'vortex-indicator', 'trend-strength-index', 'chop-zone']);
const VELA_VOLATILITY = new Set(['bollinger-bands', 'percent-b', 'bandwidth', 'keltner-channels',
  'donchian-channels', 'moving-average-channel', 'standard-error-bands', 'volatility-index',
  'average-true-range', 'historical-volatility', 'volatility-close-to-close', 'volatility-ohlc',
  'volatility-zero-trend', 'chaikin-volatility', 'mass-index', 'standard-deviation', 'standard-error',
  'ulcer-index', 'choppiness-index', 'gator-oscillator', 'ttm-squeeze']);
const VELA_VOLUME = new Set(['volume', 'vpvr', 'on-balance-volume', 'net-volume', 'accumulation-distribution',
  'chaikin-money-flow', 'chaikin-oscillator', 'ease-of-movement', 'force-index', 'klinger-oscillator',
  'money-flow-index', 'negative-volume-index', 'positive-volume-index', 'price-volume-trend',
  'volume-oscillator', 'pvo', 'volume-flow-indicator', 'intraday-intensity', 'advance-decline']);
const VELA_STRUCTURE = new Set(['pivot-points', '52-week-high-low', 'zigzag', 'williams-fractal',
  'median-price', 'typical-price', 'average-price', 'vwap', 'compare']);

const NATIVE_LABELS = localizedMap('indicator.native.labels', {
  sma: true,
  ema: true,
  'moving-average': true,
  rma: true,
  zlema: true,
  vidya: true,
  'ma-envelope': true,
  lsma: true,
  'linear-regression-slope': true,
  'ma-cross': true,
  'ema-cross': true,
  'ma-with-ema-cross': true,
  'moving-average-double': true,
  'moving-average-triple': true,
  'moving-average-multiple': true,
  'guppy-multiple-moving-average': true,
  supertrend: true,
  'chandelier-exit': true,
  'chande-kroll-stop': true,
  'williams-alligator': true,
  'ichimoku-cloud': true,
  'parabolic-sar': true,
  rsi: true,
  stochastic: true,
  'stochastic-rsi': true,
  macd: true,
  ppo: true,
  'awesome-oscillator': true,
  'accelerator-oscillator': true,
  'commodity-channel-index': true,
  'williams-percent-r': true,
  'chande-momentum-oscillator': true,
  'connors-rsi': true,
  'fisher-transform': true,
  trix: true,
  'true-strength-index': true,
  'smi-ergodic': true,
  'schaff-trend-cycle': true,
  'know-sure-thing': true,
  'coppock-curve': true,
  'detrended-price-oscillator': true,
  'rate-of-change': true,
  momentum: true,
  'ultimate-oscillator': true,
  'relative-vigor-index': true,
  'relative-volatility-index': true,
  'balance-of-power': true,
  'elder-ray': true,
  'accumulative-swing-index': true,
  'rank-correlation-index': true,
  'majority-rule': true,
  aroon: true,
  'average-directional-index': true,
  'vortex-indicator': true,
  'trend-strength-index': true,
  'chop-zone': true,
  'bollinger-bands': true,
  'percent-b': true,
  bandwidth: true,
  'keltner-channels': true,
  'donchian-channels': true,
  'moving-average-channel': true,
  'standard-error-bands': true,
  'volatility-index': true,
  'average-true-range': true,
  'historical-volatility': true,
  'volatility-close-to-close': true,
  'volatility-ohlc': true,
  'volatility-zero-trend': true,
  'chaikin-volatility': true,
  'mass-index': true,
  'standard-deviation': true,
  'standard-error': true,
  'ulcer-index': true,
  'choppiness-index': true,
  'gator-oscillator': true,
  'ttm-squeeze': true,
  volume: true,
  vpvr: true,
  'on-balance-volume': true,
  'net-volume': true,
  'accumulation-distribution': true,
  'chaikin-money-flow': true,
  'chaikin-oscillator': true,
  'ease-of-movement': true,
  'force-index': true,
  'klinger-oscillator': true,
  'money-flow-index': true,
  'negative-volume-index': true,
  'positive-volume-index': true,
  'price-volume-trend': true,
  'volume-oscillator': true,
  pvo: true,
  'volume-flow-indicator': true,
  'intraday-intensity': true,
  'advance-decline': true,
  'pivot-points': true,
  '52-week-high-low': true,
  zigzag: true,
  'williams-fractal': true,
  'median-price': true,
  'typical-price': true,
  'average-price': true,
  vwap: true,
  compare: true
});

const NATIVE_DESCS = localizedMap('indicator.native.descs', {
  rsi: true,
  macd: true,
  'moving-average': true,
  ema: true,
  sma: true,
  'bollinger-bands': true,
  supertrend: true,
  'ichimoku-cloud': true,
  vwap: true,
  'parabolic-sar': true,
  stochastic: true,
  'average-true-range': true,
  volume: true,
  vpvr: true,
  'pivot-points': true,
  zigzag: true,
  'williams-fractal': true,
  'ma-cross': true,
  'ema-cross': true,
  'keltner-channels': true,
  'donchian-channels': true
});

const VELA_NATIVE_CATS = { key: 'vela-all', get label() { return tr('indicator.cats.vela-all.label'); }, get desc() { return tr('indicator.velaNativeCatDesc'); } };
let _nativeCatalog = null;
let _nativeSignature = '';

function nativeCatOf(type) {
  if (VELA_VOLUME.has(type)) return 'vela-volume';
  if (VELA_VOLATILITY.has(type)) return 'vela-volatility';
  if (VELA_MOMENTUM.has(type)) return 'vela-momentum';
  if (VELA_STRUCTURE.has(type)) return 'vela-structure';
  if (VELA_TREND.has(type)) return 'vela-trend';
  return 'vela-trend';
}

function buildNativeCatalog() {
  const V = globalThis.VelaSDK;
  if (!V) return [];
  let raw = [];
  try {
    raw = typeof V.nativeIndicatorDescriptors === 'function' ? V.nativeIndicatorDescriptors() : V.nativeIndicatorDescriptors;
  } catch { raw = []; }
  if (!Array.isArray(raw)) return [];
  return raw.filter(d => d && d.type && !String(d.type).startsWith('TT_')).map(d => {
    let inputsSchema = [];
    let defaults = {};
    try { inputsSchema = typeof d.inputsSchema === 'function' ? (d.inputsSchema() || []) : (d.inputsSchema || []); } catch {}
    try { defaults = typeof d.defaultInputs === 'function' ? (d.defaultInputs() || {}) : (d.defaultInputs || {}); } catch {}
    const type = String(d.type);
    return {
      name: type,
      label: NATIVE_LABELS[type] || d.title || type,
      overlay: d.overlay !== false && d.paneHint === 'price',
      paneHint: d.paneHint || (d.overlay ? 'price' : 'new'),
      cat: nativeCatOf(type),
      desc: NATIVE_DESCS[type] || tr('indicator.velaNativeDesc', { pane: d.overlay ? tr('indicator.pane.overlay') : tr('indicator.pane.sub'), title: d.title || type }),
      native: true,
      rate: NATIVE_LABELS[type] ? 4.5 : 4,
      title: d.title || type,
      shortTitle: d.shortTitle || '',
      multiInstance: d.multiInstance !== false,
      inputsSchema,
      defaultInputs: defaults
    };
  });
}

/** 当前 Vela 内核注册的原生指标（不含 TT_ 自研类型）。 */
export function nativeCatalog() {
  const V = globalThis.VelaSDK;
  let raw = [];
  try {
    raw = V ? (typeof V.nativeIndicatorDescriptors === 'function' ? V.nativeIndicatorDescriptors() : V.nativeIndicatorDescriptors) : [];
  } catch { raw = []; }
  const sig = (Array.isArray(raw) ? `${raw.length}:${raw[0]?.type || ''}:${raw[raw.length - 1]?.type || ''}` : 'none') + '|' + getLocale();
  if (!_nativeCatalog || sig !== _nativeSignature) {
    _nativeCatalog = buildNativeCatalog();
    _nativeSignature = sig;
  }
  return _nativeCatalog;
}

export function nativeMeta(name) {
  return nativeCatalog().find(item => item.name === name) || null;
}

export const isNativeIndicator = (name) => !!nativeMeta(name);

/** 推荐度（编辑口径：常用/好上手，不是回测胜率），用于列表左侧星级 */
const RATE = {
  EMA: 4.5, MA: 4, BOLL: 4.5, MACD: 4.5, RSI: 4.5, KDJ: 4, VOL: 4, ATR: 4,
  SAR: 3.5, BBI: 3.5, DMI: 3.5, OBV: 3.5, WR: 3.5, CCI: 3.5, BIAS: 3,
  TRIX: 3, ROC: 3, MTM: 3, DMA: 3, CR: 3, PSY: 3, VR: 3, AO: 3, EMV: 3, PVT: 3,
  AVP: 3, SMA: 3.5,
  PDHL: 4.5, ORB: 4.5, AVWAP: 4, ZLEMA: 4.5, RMA: 4,
  SMC_FVG: 4.5, SMC_MST: 4.5, SMC_ICT: 4, SMC_HTF: 4,
  FLOW_VOL: 3.5, FLOW_VP: 4.5, FLOW_WALL: 4.5, FLOW_DEPTH: 4.5,
  PINE: 4
};

export function rateOf(name) {
  return RATE[name] ?? 3.5;
}

/** ★★★★☆ 形式 */
export function starsHtml(rate) {
  const full = Math.round(rate);
  return '★★★★★'.slice(0, full) + '☆☆☆☆☆'.slice(0, 5 - full);
}

/** 全部可用指标（内置 + 自建），带分类与说明
 *  [vela] 可用清单来自 vela-ind 的注册表（indState.supportedNames），不再问 klinecharts —— 它在这儿是死的 */
export function builtinList() {
  const custom = { ...CUSTOM_META, ...OSC_META };
  const reg = supportedNames();
  const all = [...new Set(reg)].filter(n => !custom[n]);
  const list = all.map(name => ({
    name,
    label: LABELS[name] || name,
    overlay: OVERLAY_INDS.has(name),
    cat: 'general',
    desc: DESCS[name] || (OVERLAY_INDS.has(name) ? tr('indicator.desc.overlay') : tr('indicator.desc.sub')),
    rate: RATE[name] ?? 3.5
  }));
  const nativeTypes = new Set(nativeCatalog().map(x => x.name));
  const nativeEquiv = { EMA: 'ema', RMA: 'rma', ZLEMA: 'zlema', MACD: 'macd', RSI: 'rsi', ATR: 'average-true-range' };
  for (const [name, m] of Object.entries(custom)) {
    if (m.cat === 'SMC') continue; // 旧 SMC 类型保留兼容存档，但不再列为新建项
    const catMap = { SMC: 'smc', '订单流': 'flow', '关键位': 'key', '均线': 'ma', '通用': 'general' };
    const dup = nativeEquiv[name] && nativeTypes.has(nativeEquiv[name]);
    list.push({ name, label: dup ? tr('indicator.localSuffix', { name: m.label }) : m.label, overlay: m.overlay !== false, cat: catMap[m.cat] || 'key',
      desc: m.desc, custom: true, rate: RATE[name] ?? 4 });
  }
  for (const preset of SMC_PRESETS) {
    list.push({ name: preset.id, label: preset.label, overlay: true,
      cat: 'smc', desc: preset.desc, pine: true, rate: preset.rate });
  }
  for (const item of nativeCatalog()) list.push(item);
  return list;
}

/* ---------------- 我的收藏 ---------------- */

const FAV_KEY = 'ind:fav';

export async function loadFavs() { try { return (await kvGet(FAV_KEY)) || []; } catch { return []; } }
export async function saveFavs(list) { try { await kvSet(FAV_KEY, [...new Set(list)]); } catch {} }

/* ---------------- 组合模板（当前上图的一套指标存下来） ---------------- */

const COMBO_KEY = 'ind:combos';

export async function loadCombos() { try { return (await kvGet(COMBO_KEY)) || []; } catch { return []; } }
export async function saveCombos(list) { try { await kvSet(COMBO_KEY, list || []); } catch {} }

/** 把当前图上的指标存成一个组合 */
export async function saveComboFromChart(chart, name, prefs, pine) {
  const items = (chart.getIndicators?.() || []).map(i => i.name);
  if (!items.length) throw new Error(tr('indicator.err.noActive'));
  const combos = await loadCombos();
  const combo = {
    id: `C${Date.now().toString(36)}`,
    name: (name || '').trim().slice(0, 20) || tr('indicator.defaultComboName', { n: combos.length + 1 }),
    items,
    prefs: Object.fromEntries(items.map(n => [n, prefs?.[n] || null])),
    pine: Object.fromEntries((pine?.appliedRecords() || []).map(script => [`PINE_${script.id}`, script])
      .filter(([key]) => items.includes(key))),
    createdAt: new Date().toISOString()
  };
  const next = [combo, ...combos.filter(c => c.name !== combo.name)].slice(0, 30);
  await saveCombos(next);
  return combo;
}

/** 应用一个组合：清掉现有一切指标，再按保存的顺序建回来 */
export async function applyCombo(chart, combo, pine) {
  const result = { applied: 0, failed: [] };
  if (!chart || !combo) return result;
  const scripts = new Map(Object.entries(combo.pine || {}));
  const legacy = combo.items.filter(name => name.startsWith('PINE_') && !scripts.get(name)?.src);
  if (legacy.length && pine) {
    const [library, saved] = await Promise.all([libList(), loadPineApplied()]);
    const candidates = new Map([...library, ...saved, ...pine.appliedRecords()].map(script => [`PINE_${script.id}`, script]));
    for (const name of legacy) {
      const entry = candidates.get(name);
      const presetId = name.startsWith('PINE_') ? name.slice(5) : null;
      if (entry?.src) scripts.set(name, entry);
      else if (presetId && SMC_PRESET_BY_ID[presetId]) {
        try { scripts.set(name, await loadSmcPreset(presetId)); } catch {}
      }
    }
  }
  await pine?.clear();
  for (const ind of chart.getIndicators() || []) {
    try { chart.removeIndicator({ name: ind.name }); } catch {}
  }
  for (const name of combo.items) {
    let restored;
    if (name.startsWith('PINE_')) {
      const script = scripts.get(name);
      restored = script?.src && (await pine?.apply(script))?.ok;
    } else if (isNativeIndicator(name)) {
      restored = toggleNativeIndicator(chart, name, combo.prefs?.[name]);
    } else {
      restored = toggleBuiltin(chart, name, OVERLAY_INDS.has(name), combo.prefs?.[name]);
    }
    if (restored) result.applied++;
    else result.failed.push(name);
  }
  return result;
}

export async function removeCombo(id) {
  const next = (await loadCombos()).filter(c => c.id !== id);
  await saveCombos(next);
  return next;
}

export function activeNames(chart) {
  if (chart?.getIndicators) return (chart.getIndicators() || []).map(i => i.name);
  return (chart?.indicators?.() || []).map(h => String(h.nativeType || h.id || '').replace(/^TT_/, '')).filter(Boolean);
}

/* ---------------- 指标参数 / 颜色偏好 ---------------- */

const PREF_KEY = 'ind:prefs';

export async function loadIndPrefs() {
  try { return (await kvGet(PREF_KEY)) || {}; } catch { return {}; }
}

export async function saveIndPrefs(prefs) {
  try { await kvSet(PREF_KEY, prefs || {}); } catch {}
}

/** 把偏好（calcParams / lines）套到一个已在图的指标上 */
export function applyIndPrefs(chart, name, prefs) {
  if (!chart || !prefs) return false;
  const cur = (chart.getIndicators?.() || []).find(i => i.name === name);
  if (!cur) return false;
  if (isNativeIndicator(name)) {
    const inputs = prefs.inputs && typeof prefs.inputs === 'object' ? prefs.inputs : null;
    if (!inputs) return true;
    try { return chart.overrideIndicator({ name, inputs }); } catch { return false; }
  }
  const patch = { name, paneId: cur.paneId };
  if (Array.isArray(prefs.calcParams) && prefs.calcParams.length) patch.calcParams = prefs.calcParams;
  if (Array.isArray(prefs.lines) && prefs.lines.length) patch.styles = { lines: prefs.lines };
  try { return chart.overrideIndicator(patch); } catch { return false; }
}

/** 开关一个 Vela 原生内置指标（name 即 Vela 原生 type，如 rsi / ema / bollinger-bands） */
export function toggleNativeIndicator(chart, type, prefs = null) {
  if (!chart || !type) return false;
  const active = (chart.getIndicators?.() || []).some(i => i.nativeType === type || i.name === type)
    || (chart.indicators?.() || []).some(h => h.nativeType === type || h.id === type);
  if (active) {
    try {
      if (typeof chart.removeIndicator === 'function') chart.removeIndicator({ name: type, nativeType: type });
      else {
        const handle = (chart.indicators?.() || []).find(h => h.nativeType === type || h.id === type);
        handle?.remove?.();
      }
    } catch (e) { console.warn('[vela-native:remove]', type, e?.message); }
    return false;
  }
  const inputs = prefs && prefs.inputs && typeof prefs.inputs === 'object' ? prefs.inputs : null;
  try {
    if (typeof chart.addNativeIndicator === 'function') {
      const handle = chart.addNativeIndicator(type, inputs ? { inputs } : undefined);
      // 部分原生类型忽略 add 选项，显式再套一次参数
      if (inputs && handle) { try { chart.overrideIndicator?.({ name: type, inputs }); } catch {} }
      return true;
    }
    chart.createIndicator?.({ name: type, ...(inputs ? { inputs } : {}) }, true);
    return true;
  } catch (e) {
    console.warn('[vela-native:add]', type, e?.message);
    return false;
  }
}

/** 开关一个内置指标（叠加指标挂主图，其余自动新建副图）；带上已保存的参数/颜色 */
export function toggleBuiltin(chart, name, overlay, prefs = null) {
  // [vela P4] Vela 路径：自建指标以 TT_<name> 注册为 native，params 走 inputs
  if (chart.isVela || !chart.createIndicator) {
    const type = 'TT_' + name;
    const handle = (chart.indicators?.() || []).find(i => i.nativeType === type || i.id === type);
    if (handle) {
      if (chart.__ttCompat) chart.removeIndicator({ id: handle.id });
      else {
        try { handle.remove?.(); } catch {}
        dropLayer(type, chart);
        kick(chart);
      }
      return false;
    }
    // 新建即默认：把上一个实例留下的「活跃参数个数 / 线色覆盖」清掉，否则恢复默认后仍被裁成 1 条线
    const scope = chart.data;
    forget(scope, name);
    const inputs = {};
    if (prefs && Array.isArray(prefs.calcParams) && prefs.calcParams.length) {
      prefs.calcParams.forEach((v, i) => { inputs['p' + i] = v; });
    }
    try {
      chart.addNativeIndicator(type, Object.keys(inputs).length ? { inputs } : undefined);
      // 偏好回填：参数个数决定线数，线色/线宽按图形 key 覆盖（内核 props 面不承载业务线色）
      if (prefs && Array.isArray(prefs.calcParams) && prefs.calcParams.length) {
        setCalcLen(scope, name, prefs.calcParams.length);
      }
      if (prefs && Array.isArray(prefs.lines) && prefs.lines.length) {
        const keys = figureKeys(name);
        const bag = { ...(styles(scope, name) || {}) };
        prefs.lines.forEach((l, i) => {
          const k = keys[i];
          if (!k || !l) return;
          bag[k] = { color: l.hidden ? 'rgba(0,0,0,0)' : l.color, size: l.size };
        });
        setStyles(scope, name, bag);
      }
      try { kick(chart); } catch {}
      return true;
    }
    catch (e) { console.warn('[vela-ind:add]', name, e?.message); return false; }
  }
  const has = (chart.getIndicators?.() || []).some(i => i.name === name);
  if (has) { chart.removeIndicator({ name }); return false; }
  const create = { name };
  if (overlay) create.paneId = 'candle_pane';
  if (prefs && Array.isArray(prefs.calcParams) && prefs.calcParams.length) create.calcParams = prefs.calcParams;
  if (prefs && Array.isArray(prefs.lines) && prefs.lines.length) create.styles = { lines: prefs.lines };
  chart.createIndicator(create, true);
  return true;
}

export const PANE_LAYOUTS = [
  { key: 1, get label() { return tr('indicator.paneLayout.1'); } },
  { key: 2, get label() { return tr('indicator.paneLayout.2'); } },
  { key: 3, get label() { return tr('indicator.paneLayout.3'); } },
  { key: 4, get label() { return tr('indicator.paneLayout.4'); } }
];

const SUB_FILL = ['MACD', 'RSI', 'KDJ'];
const RATIOS = {
  1: [1],
  2: [0.68, 0.32],
  3: [0.56, 0.22, 0.22],
  4: [0.46, 0.18, 0.18, 0.18]
};

/** 除主图外的面板数（时间轴面板不算） */
export function paneCount(chart) {
  return (chart?.getPaneOptions?.() || []).filter(p => p.id !== 'x_axis_pane').length;
}

function subPanes(chart) {
  return (chart.getPaneOptions?.() || [])
    .filter(p => p.id !== 'x_axis_pane' && p.id !== 'candle_pane')
    .sort((a, b) => a.order - b.order);
}

/** 切换面板布局：补/删副图面板，并按比例分配高度
 *  [vela] 副图面板是内核异步建的（addNativeIndicator 返回后 pane 还没生成），
 *  所以每加一个要让出一帧再数，否则循环会一路空转到 guard 上限。 */
export async function applyPaneLayout(chart, target) {
  if (!chart) return 0;
  const want = Math.max(1, Math.min(PANE_LAYOUTS.length, Number(target) || 1));
  const tick = () => new Promise(r => setTimeout(r, 80));

  // 补：缺的副图用默认指标填上（MACD → RSI → KDJ 循环）
  let guard = 0;
  while (paneCount(chart) < want && guard++ < 8) {
    const name = SUB_FILL[(paneCount(chart) - 1) % SUB_FILL.length];
    chart.createIndicator({ name }, true);
    await tick();
  }
  // 删：从最后一个副图面板开始清空
  guard = 0;
  while (paneCount(chart) > want && guard++ < 8) {
    const subs = subPanes(chart);
    const last = subs[subs.length - 1];
    if (!last) break;
    chart.removeIndicator({ paneId: last.id });
    await tick();
  }

  // 高度：主图比例略大，副图均分
  const total = Math.max(200, chart.getSize().height - 26);
  const ratios = RATIOS[want] || RATIOS[1];
  const panes = (chart.getPaneOptions?.() || [])
    .filter(p => p.id !== 'x_axis_pane')
    .sort((a, b) => a.order - b.order);
  panes.forEach((p, i) => {
    const r = ratios[i] ?? ratios[ratios.length - 1];
    try { chart.setPaneOptions({ id: p.id, height: Math.max(48, Math.round(total * r)) }); } catch {}
  });
  return paneCount(chart);
}
