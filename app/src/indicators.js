import { kvGet, kvSet } from './db.js';
import { SMC_PRESETS, SMC_PRESET_BY_ID, loadSmcPreset } from './smcPreset.js';
import { libList, loadPineApplied } from './pine.js';
import { CUSTOM_META } from './customIndicators.js';
import { OSC_META } from './oscIndicators.js';
import { supportedNames, forget, setCalcLen, setStyles, figureKeys, styles } from './indState.js';
import { dropLayer, kick } from './layerBus.js';
export { CUSTOM_META, OSC_META };

// 指标库：klinecharts 内置指标 + 本地 Pine 自编
// 只做“有没有上图”的开关与面板数量控制，指标本身的算法全交给内核 / PineTS
export const OVERLAY_INDS = new Set(['MA', 'EMA', 'SMA', 'BOLL', 'SAR', 'BBI',
  ...Object.keys(CUSTOM_META)]);                 // 自建指标都是主图叠加

export const LABELS = {
  MA: '均线 MA', EMA: '指数均线 EMA', SMA: '简单均线 SMA', BOLL: '布林带 BOLL',
  SAR: '抛物线 SAR', BBI: '多空指数 BBI',
  MACD: 'MACD', RSI: '相对强弱 RSI', KDJ: '随机指标 KDJ', CCI: '顺势 CCI',
  WR: '威廉指标 WR', BIAS: '乖离率 BIAS', DMI: '趋向指标 DMI', CR: '能量指标 CR',
  PSY: '心理线 PSY', ROC: '变动率 ROC', MTM: '动量 MTM', TRIX: '三重指数 TRIX',
  OBV: '能量潮 OBV', VR: '量比 VR', DMA: '平均差 DMA',
  AVP: '均价 AVP', AO: '动量 AO', EMV: '简易波动 EMV', PVT: '价量 PVT', VOL: '成交量 VOL'
};

/** 一句话说明（指标库里展示） */
const DESCS = {
  MA: '多条简单移动平均，判断趋势方向与排列',
  EMA: '指数加权均线，比 MA 更贴近最近价格',
  SMA: '简单移动平均',
  BOLL: '均线 ±N 倍标准差，看波动区间与挤压缩放',
  SAR: '抛物线转向，跟踪止损/趋势翻转',
  BBI: '多空指数：多条均线再平均，过滤假突破',
  MACD: '快慢 EMA 差与信号线，动量与背离',
  RSI: '相对强弱，超买超卖与背离',
  KDJ: '随机指标，短线超买超卖',
  CCI: '顺势指标，判断异常波动',
  WR: '威廉指标，超买超卖',
  BIAS: '乖离率：价格偏离均线的百分比',
  DMI: '趋向指标：+DI/-DI/ADX，衡量趋势强度',
  CR: '能量指标，量价配合',
  PSY: '心理线：上涨天数占比',
  ROC: '变动率：N 根涨跌幅',
  MTM: '动量：当前价与 N 根前的差',
  TRIX: '三重指数平滑，过滤噪音',
  OBV: '能量潮：按涨跌累计成交量',
  VR: '量比：涨跌成交量比值',
  DMA: '平均差：快慢均线之差',
  AVP: '均价线',
  AO: '动量震荡：中值均线差',
  EMV: '简易波动：量价综合的波动强度',
  PVT: '价量趋势：按涨跌幅累计成交量',
  VOL: '成交量柱'
};

/** 指标库分类（顺序即面板里的顺序） */
export const IND_CATS = [
  { key: 'fav', label: '我的收藏', group: '我的' },
  { key: 'combos', label: '组合模板', group: '我的' },
  { key: 'pine', label: 'Pine / 自编', group: '我的' },
  { key: 'vela-all', label: '全部 Vela 指标', group: 'VELA 内置' },
  { key: 'vela-trend', label: '趋势与均线', group: 'VELA 内置' },
  { key: 'vela-momentum', label: '摆动震荡', group: 'VELA 内置' },
  { key: 'vela-volatility', label: '波动与通道', group: 'VELA 内置' },
  { key: 'vela-volume', label: '成交量与资金流', group: 'VELA 内置' },
  { key: 'vela-structure', label: '结构与关键位', group: 'VELA 内置' },
  { key: 'smc', label: 'SMC / ICT', group: 'LUXALGO' },
  { key: 'key', label: '关键位', group: '本地扩展' },
  { key: 'flow', label: '订单流', group: '本地扩展' },
  { key: 'ma', label: '均线', group: '本地扩展' },
  { key: 'general', label: '通用', group: '本地扩展' }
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

const NATIVE_LABELS = {
  sma: '简单均线 SMA', ema: '指数均线 EMA', 'moving-average': '均线 MA', rma: '怀尔德平滑 RMA',
  zlema: '零延迟均线 ZLEMA', vidya: '可变指数动态均线 VIDYA', 'ma-envelope': '均线包络 MA Env',
  lsma: '最小二乘均线 LSMA', 'linear-regression-slope': '线性回归斜率 LRS', 'ma-cross': '均线交叉 MA Cross',
  'ema-cross': 'EMA 交叉 EMA Cross', 'ma-with-ema-cross': 'MA / EMA 交叉', 'moving-average-double': '双均线 MA Double',
  'moving-average-triple': '三均线 MA Triple', 'moving-average-multiple': '多均线 MA Multiple',
  'guppy-multiple-moving-average': '顾比复合均线 GMMA', supertrend: 'SuperTrend 趋势跟踪',
  'chandelier-exit': '吊灯止损 Chandelier Exit', 'chande-kroll-stop': 'Chande Kroll 止损',
  'williams-alligator': '威廉鳄鱼线 Alligator', 'ichimoku-cloud': '一目均衡表 Ichimoku',
  'parabolic-sar': '抛物线转向 SAR', rsi: '相对强弱 RSI', 'stochastic': '随机指标 Stoch',
  'stochastic-rsi': 'Stoch RSI', macd: 'MACD', ppo: '百分比价格振荡 PPO',
  'awesome-oscillator': '动量振荡 AO', 'accelerator-oscillator': '加速振荡 AC',
  'commodity-channel-index': '顺势指标 CCI', 'williams-percent-r': '威廉指标 %R',
  'chande-momentum-oscillator': '动量振荡 CMO', 'connors-rsi': 'Connors RSI',
  'fisher-transform': '费舍尔转换 Fisher', trix: '三重指数 TRIX', 'true-strength-index': '真实强度 TSI',
  'smi-ergodic': 'SMI Ergodic', 'schaff-trend-cycle': '沙夫趋势周期 STC', 'know-sure-thing': 'KST 指标',
  'coppock-curve': 'Coppock 曲线', 'detrended-price-oscillator': '去趋势价格 DPO',
  'rate-of-change': '变动率 ROC', momentum: '动量 Momentum', 'ultimate-oscillator': '终极振荡 UO',
  'relative-vigor-index': '相对活力 RVGI', 'relative-volatility-index': '相对波动率 RVI',
  'balance-of-power': '买卖力量 BOP', 'elder-ray': 'Elder Ray', 'accumulative-swing-index': '摆动指数 ASI',
  'rank-correlation-index': '秩相关 RCI', 'majority-rule': '多数规则 Majority Rule',
  aroon: '阿隆指标 Aroon', 'average-directional-index': '趋向指标 ADX', 'vortex-indicator': '涡流指标 VI',
  'trend-strength-index': '趋势强度 TSI', 'chop-zone': '震荡区 Chop Zone',
  'bollinger-bands': '布林带 BOLL', 'percent-b': '%B 布林位置', bandwidth: '布林带宽 BandWidth',
  'keltner-channels': '凯特纳通道 KC', 'donchian-channels': '唐奇安通道 DC',
  'moving-average-channel': '均线通道 MAC', 'standard-error-bands': '标准误差带 SEB',
  'volatility-index': '波动率指数 Vol Index', 'average-true-range': '平均真实波幅 ATR',
  'historical-volatility': '历史波动率 HV', 'volatility-close-to-close': '收盘波动率 Vol Close',
  'volatility-ohlc': 'OHLC 波动率 Vol OHLC', 'volatility-zero-trend': '零趋势波动率',
  'chaikin-volatility': '蔡金波动率 CHV', 'mass-index': '质量指数 MI', 'standard-deviation': '标准差 StdDev',
  'standard-error': '标准误差 StdErr', 'ulcer-index': '溃疡指数 Ulcer', 'choppiness-index': '震荡指数 CHOP',
  'gator-oscillator': '鳄鱼振荡 Gator', 'ttm-squeeze': 'TTM Squeeze',
  volume: '成交量 Volume', vpvr: '可见范围量价 VRVP', 'on-balance-volume': '能量潮 OBV',
  'net-volume': '净成交量 Net Volume', 'accumulation-distribution': '累积派发 A/D',
  'chaikin-money-flow': '蔡金资金流 CMF', 'chaikin-oscillator': '蔡金振荡 Chaikin Osc',
  'ease-of-movement': '简易波动 EOM', 'force-index': '力度指数 FI', 'klinger-oscillator': '克林格振荡 KVO',
  'money-flow-index': '资金流量 MFI', 'negative-volume-index': '负成交量 NVI',
  'positive-volume-index': '正成交量 PVI', 'price-volume-trend': '价量趋势 PVT',
  'volume-oscillator': '成交量振荡 Vol Osc', pvo: '成交量百分比振荡 PVO',
  'volume-flow-indicator': '量流指标 VFI', 'intraday-intensity': '日内强度 Intraday Int',
  'advance-decline': '涨跌线 A/D',
  'pivot-points': '枢轴点 Pivot Points', '52-week-high-low': '52 周高低点', zigzag: 'ZigZag 转向',
  'williams-fractal': '威廉分形 Fractals', 'median-price': '中位价 Median Price',
  'typical-price': '典型价 Typical Price', 'average-price': '平均价 Average Price',
  vwap: '成交量加权均价 VWAP', compare: '品种对比 Compare'
};

const NATIVE_DESCS = {
  rsi: '相对强弱 · 超买超卖与背离', macd: '快慢均线差与信号线', 'moving-average': '多条移动平均线与交叉判断',
  ema: '指数加权移动平均线', sma: '简单移动平均线', 'bollinger-bands': '均线 ± N 倍标准差，看波动区间',
  supertrend: 'ATR 趋势跟踪与翻转止损', 'ichimoku-cloud': '一目均衡表 · 转换/基准/云层',
  vwap: '按成交量加权的均价与锚定区间', 'parabolic-sar': '抛物线转向跟踪止损',
  stochastic: '随机指标 · 超买超卖', 'average-true-range': '平均真实波幅 · 仓位与止损参考',
  volume: '成交量柱', vpvr: '可见范围量价分布 POC / 价值区', 'pivot-points': '枢轴点与支撑阻力',
  zigzag: '摆动高低点连线', 'williams-fractal': '局部顶底分形标记',
  'ma-cross': '快慢均线交叉信号', 'ema-cross': '快慢 EMA 交叉信号',
  'keltner-channels': 'EMA ± ATR 通道', 'donchian-channels': 'N 周期高低点通道'
};

const VELA_NATIVE_CATS = { key: 'vela-all', label: '全部 Vela 指标', desc: '来自 Vela 内核的原生内置指标' };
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
      desc: NATIVE_DESCS[type] || `Vela 原生内置 · ${d.overlay ? '主图叠加' : '副图'} · ${d.title || type}`,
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
  const sig = Array.isArray(raw) ? `${raw.length}:${raw[0]?.type || ''}:${raw[raw.length - 1]?.type || ''}` : 'none';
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
    desc: DESCS[name] || (OVERLAY_INDS.has(name) ? '主图叠加指标' : '副图指标'),
    rate: RATE[name] ?? 3.5
  }));
  const nativeTypes = new Set(nativeCatalog().map(x => x.name));
  const nativeEquiv = { EMA: 'ema', RMA: 'rma', ZLEMA: 'zlema', MACD: 'macd', RSI: 'rsi', ATR: 'average-true-range' };
  for (const [name, m] of Object.entries(custom)) {
    if (m.cat === 'SMC') continue; // 旧 SMC 类型保留兼容存档，但不再列为新建项
    const catMap = { SMC: 'smc', '订单流': 'flow', '关键位': 'key', '均线': 'ma', '通用': 'general' };
    const dup = nativeEquiv[name] && nativeTypes.has(nativeEquiv[name]);
    list.push({ name, label: dup ? `${m.label}（本地）` : m.label, overlay: m.overlay !== false, cat: catMap[m.cat] || 'key',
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
  if (!items.length) throw new Error('当前图上一个指标都没有');
  const combos = await loadCombos();
  const combo = {
    id: `C${Date.now().toString(36)}`,
    name: (name || '').trim().slice(0, 20) || `组合 ${combos.length + 1}`,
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
  { key: 1, label: '单图' },
  { key: 2, label: '双图' },
  { key: 3, label: '三图' },
  { key: 4, label: '四图' }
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
