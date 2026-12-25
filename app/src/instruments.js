// 可下载标的清单（前端内置，搜索不依赖后端）
// source：dukascopy（外汇/金属/指数 CFD，UTC，交易日制） / binance（加密，真实成交量，7×24）
// point：价格 = 原始整数 / point（Binance 的 CSV 已是小数，不用 point）
import { t as tr } from './i18n.js';

const inst = (code, cat, point, source, hasAlias = false) => ({
  code, point, source, _cat: cat,
  get name() { return tr(`instruments.${code}.name`); },
  get category() { return tr(`instruments.category.${cat}`); },
  get alias() { return hasAlias ? tr(`instruments.${code}.alias`) : ''; },
});

export const INSTRUMENTS = [
  inst('XAUUSD', 'metal', 1000, 'dukascopy', true),
  inst('XAGUSD', 'metal', 1000, 'dukascopy', true),
  inst('XAUEUR', 'metal', 1000, 'dukascopy'),
  inst('XAGEUR', 'metal', 1000, 'dukascopy'),
  inst('EURUSD', 'forex', 100000, 'dukascopy', true),
  inst('GBPUSD', 'forex', 100000, 'dukascopy', true),
  inst('USDJPY', 'forex', 1000, 'dukascopy', true),
  inst('USDCHF', 'forex', 100000, 'dukascopy'),
  inst('USDCAD', 'forex', 100000, 'dukascopy'),
  inst('AUDUSD', 'forex', 100000, 'dukascopy'),
  inst('NZDUSD', 'forex', 100000, 'dukascopy'),
  inst('EURJPY', 'forex', 1000, 'dukascopy'),
  inst('GBPJPY', 'forex', 1000, 'dukascopy'),
  inst('AUDJPY', 'forex', 1000, 'dukascopy'),
  inst('CADJPY', 'forex', 1000, 'dukascopy'),
  inst('CHFJPY', 'forex', 1000, 'dukascopy'),
  inst('EURGBP', 'forex', 100000, 'dukascopy'),
  inst('EURAUD', 'forex', 100000, 'dukascopy'),
  inst('EURCHF', 'forex', 100000, 'dukascopy'),
  inst('GBPCHF', 'forex', 100000, 'dukascopy'),
  inst('GBPAUD', 'forex', 100000, 'dukascopy'),
  inst('AUDNZD', 'forex', 100000, 'dukascopy'),
  inst('USDRUB', 'forex', 1000, 'dukascopy'),
  inst('DEUIDXEUR', 'index', 1000, 'dukascopy', true),
  inst('USA500IDXUSD', 'index', 1000, 'dukascopy', true),
  inst('USA30IDXUSD', 'index', 1000, 'dukascopy', true),
  inst('USATECHIDXUSD', 'index', 1000, 'dukascopy', true),
  inst('JPNIDXJPY', 'index', 1000, 'dukascopy', true),
  inst('GBRIDXGBP', 'index', 1000, 'dukascopy', true),
  inst('BTCUSDT', 'crypto', 1, 'binance', true),
  inst('ETHUSDT', 'crypto', 1, 'binance', true),
  inst('SOLUSDT', 'crypto', 1, 'binance', true),
  inst('BNBUSDT', 'crypto', 1, 'binance', true),
  inst('XRPUSDT', 'crypto', 1, 'binance', true),
  inst('DOGEUSDT', 'crypto', 1, 'binance', true),
  inst('ADAUSDT', 'crypto', 1, 'binance'),
  inst('AVAXUSDT', 'crypto', 1, 'binance'),
  inst('LINKUSDT', 'crypto', 1, 'binance'),
  inst('LTCUSDT', 'crypto', 1, 'binance'),
  inst('DOTUSDT', 'crypto', 1, 'binance'),
  inst('TRXUSDT', 'crypto', 1, 'binance'),
  inst('TONUSDT', 'crypto', 1, 'binance'),
  inst('SUIUSDT', 'crypto', 1, 'binance'),
  inst('APTUSDT', 'crypto', 1, 'binance'),
  inst('ARBUSDT', 'crypto', 1, 'binance'),
  inst('OPUSDT', 'crypto', 1, 'binance'),
  inst('NEARUSDT', 'crypto', 1, 'binance'),
  inst('INJUSDT', 'crypto', 1, 'binance'),
];

export const SOURCE_LABEL = { dukascopy: 'Dukascopy', binance: 'Binance' };

/** 代码 / 中文名 / 类别 / 数据源 模糊匹配 */
export function searchInstruments(term) {
  const q = String(term || '').trim();
  if (!q) return INSTRUMENTS.slice(0, 12);
  const lower = q.toLowerCase();
  const hit = INSTRUMENTS.filter(s =>
    s.code.toLowerCase().includes(lower) ||
    s.name.includes(q) ||
    s.category.includes(q) ||
    (s.alias || '').toLowerCase().includes(lower) ||
    s.source.includes(lower)
  );
  // 前缀命中的排前面（输入 BTC 时 BTCUSDT 优先于 WBTC… 这种）
  hit.sort((a, b) => {
    const ai = a.code.toLowerCase().startsWith(lower) ? 0 : 1;
    const bi = b.code.toLowerCase().startsWith(lower) ? 0 : 1;
    return ai - bi;
  });
  return hit.slice(0, 12);
}


/* ---------- 数字格式（参照 financial-ui-suite · number-formatting） ----------
   股票/金属 2 位；外汇 3 位（本数据源 point=1000 就是 3 位精度）；加密按量级：
   ≥1000 → 2，≥1 → 2~4，≥0.01 → 4，≥0.0001 → 6，更小 → 8，兜底指数。 */
export function decimalsFor(code, price) {
  const inst = INSTRUMENTS.find(i => i.code === code);
  const p = Number(price);
  // 名单里没有的币对（自导入的 SHIBUSDT 之类）也按加密口径走
  const crypto = (inst && inst.source === 'binance') || /(USDT|USDC|BUSD|FDUSD)$/i.test(String(code || ''));
  if (crypto) {
    if (!isFinite(p) || p <= 0) return 2;
    if (p >= 1000) return 2;
    if (p >= 1) return 2;
    if (p >= 0.01) return 4;
    if (p >= 0.0001) return 6;
    if (p >= 0.00000001) return 8;
    return 8;
  }
  if (!inst) return 2;
  const c = String(code || '').toUpperCase();
  if (/JPY/.test(c)) return 3;
  if (/^(XAU|XAG|XPT|XPD)/.test(c)) return 2;
  if (inst._cat === 'index' || inst._cat === 'stock') return 1;
  return 3;
}

/** 价格：千分位 + 该标的的小数位 */
export function fmtPrice(v, code) {
  const p = Number(v);
  if (!isFinite(p)) return '—';
  const dp = decimalsFor(code, p);
  return p.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/** 数量：股票整数、加密最多 6 位（去掉多余 0） */
export function fmtQty(v, code) {
  const n = Number(v);
  if (!isFinite(n)) return '—';
  const inst = INSTRUMENTS.find(i => i.code === code);
  const crypto = (inst && inst.source === 'binance') || /(USDT|USDC|BUSD|FDUSD)$/i.test(String(code || ''));
  return n.toLocaleString('en-US', { maximumFractionDigits: crypto ? 8 : 2 });
}
