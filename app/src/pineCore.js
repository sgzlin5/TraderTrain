import { t as tr } from './i18n.js';
// Pine 纯函数层：主线程与 Worker 共用（预处理 / 输入解析 / 序列化 / 绘图对象抽取）
import { decimalsFor } from './instruments.js';
import { PF_CONTRACTS } from './propFirm.js';
import { aggregate } from './aggregate.js';
import { createBacktestBroker } from './pineBacktestBroker.js';

export function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

/** 从源码里抠出 input.* 声明，用于参数面板（支持位置参数与 title=/minval=/maxval=/step=/defval=） */
export function parseInputs(src) {
  const out = [];
  const re = /^\s*([A-Za-z_]\w*)\s*=\s*input(?:\.(int|float|bool|string|source|color|time|session|symbol|timeframe))?\(([\s\S]*?)\)\s*(?:\/\/.*)?$/gm;
  let m;
  while ((m = re.exec(src))) {
    const [, name, typeRaw, argsRaw] = m;
    const type = typeRaw || 'any';
    // 拆参数：逗号切分但忽略括号/引号里的逗号
    const args = [];
    let depth = 0, quote = '', buf = '';
    for (const ch of argsRaw) {
      if (quote) { buf += ch; if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
      if ('([{'.includes(ch)) depth++;
      if (')]}'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { args.push(buf.trim()); buf = ''; continue; }
      buf += ch;
    }
    if (buf.trim()) args.push(buf.trim());

    const named = {};
    const positional = [];
    for (const a of args) {
      const nm = a.match(/^([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/);
      if (nm) named[nm[1]] = nm[2].trim(); else positional.push(a);
    }
    const unq = (v) => (v || '').replace(/^["']|["']$/g, '');
    // ['A','B','C'] / ["A","B"] → ['A','B','C']
    const arr = (raw) => {
      const t = String(raw ?? '').trim();
      if (!t.startsWith('[')) return [];
      const body = t.slice(1, t.lastIndexOf(']') === -1 ? t.length : t.lastIndexOf(']'));
      const out = [];
      let depth = 0, quote = '', buf = '';
      for (const ch of body) {
        if (quote) { buf += ch; if (ch === quote) quote = ''; continue; }
        if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
        if ('([{'.includes(ch)) depth++;
        if (')]}'.includes(ch)) depth--;
        if (ch === ',' && depth === 0) { out.push(unq(buf.trim())); buf = ''; continue; }
        buf += ch;
      }
      if (buf.trim()) out.push(unq(buf.trim()));
      return out.filter(x => x !== '');
    };
    const rawDef = named.defval ?? positional[0] ?? '';
    let title = unq(named.title ?? '') || unq(positional[1] ?? '') || name;

    let def = unq(rawDef);
    const rawText = String(rawDef ?? '').trim();
    const quoted = /^(['"]).*\1$/.test(rawText);
    const sourceNames = new Set(['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'volume']);
    const resolveStringConst = () => {
      if (quoted) return unq(rawDef);
      if (!/^[A-Za-z_]\w*$/.test(rawText)) return null;
      const m = src.match(new RegExp(`^\\s*${rawText}\\s*=\\s*(['"])([\\s\\S]*?)\\1\\s*(?://.*)?$`, 'm'));
      return m ? m[2] : null;
    };
    let literal = true;
    if (type === 'int') {
      if (/^-?\d+$/.test(rawText)) def = parseInt(rawText, 10);
      else { literal = false; def = ''; }
    } else if (type === 'float') {
      if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(rawText)) def = parseFloat(rawText);
      else { literal = false; def = ''; }
    } else if (type === 'bool') {
      if (/^(?:true|false)$/i.test(rawText)) def = rawText.toLowerCase() === 'true';
      else { literal = false; def = ''; }
    } else if (type === 'string') {
      const resolved = resolveStringConst();
      if (resolved != null) def = resolved;
      else { literal = false; def = ''; }
    } else if (type === 'source') {
      if (quoted) def = unq(rawDef);
      else if (sourceNames.has(rawText)) def = rawText;
      else { literal = false; def = 'close'; }
    } else if (type === 'any') {
      if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(rawText)) def = Number(rawText);
      else if (/^(?:true|false)$/i.test(rawText)) def = rawText.toLowerCase() === 'true';
      else if (quoted) def = unq(rawDef);
      else if (sourceNames.has(rawText)) def = rawText;
      else {
        const resolved = resolveStringConst();
        if (resolved != null) def = resolved;
        else { literal = false; def = ''; }
      }
    } else if (type === 'time') {
      if (/^-?\d+$/.test(rawText)) def = Number(rawText);
      else { literal = false; def = ''; }
    } else if (type === 'timeframe' || type === 'session' || type === 'symbol') {
      if (quoted) def = unq(rawDef);
      else { literal = false; def = ''; }
    } else {
      literal = false;
      def = '';
    }

    out.push({
      name, title, type, def, literal,
      min: named.minval != null ? Number(named.minval) : undefined,
      max: named.maxval != null ? Number(named.maxval) : undefined,
      step: named.step != null ? Number(named.step) : undefined,
      tooltip: unq(named.tooltip ?? '') || '',
      // options=[...]（Pine v5/v6 的下拉）优先，其次取第 3 个位置参数
      options: (named.options ? arr(named.options) : arr(positional[2] || '')).length
        ? (named.options ? arr(named.options) : arr(positional[2] || ''))
        : positional.slice(2).map(unq).filter(v => v && !v.startsWith('['))
    });
  }
  return out;
}

/**
 * 源码预处理（前向兼容补丁，不动 vendor）：
 *  - barstate.islast 在本运行时恒 false，导致大量"只在最后一根画表/画标签"的脚本整块不执行；
 *    这里把它替换成 `bar_index >= lastIndex`，语义等价（最后一根为 true）。
 *  - isconfirmed / isnew 恒 true；isfirst 等价 bar_index == 0。
 */
export function preprocessPine(src, bars) {
  const n = Math.max(1, bars?.length || 1);
  // 绘图对象用三元 + na 初始化时，运行时会把变量存成 na（对象创建了但后续 .cell()/.set_* 全是空操作）。
  // 这里把 `var table x = cond ? <new> : na` 改写成直接赋值，语义等价（对象一旦创建就复用）。
  src = src.split('\n').map(line => {
    const m = line.match(/^(\s*var\s+(?:table|line|label|box|polyline)\s+\w+\s*=\s*)(.+)$/);
    if (!m) return line;
    const body = m[2];
    if (!/\bna\s*$/.test(body)) return line;
    const q = body.lastIndexOf('?');
    if (q < 0) return line;
    const value = body.slice(q + 1).replace(/\s*:\s*na\s*$/, '').trim();
    return value ? m[1] + value : line;
  }).join('\n');
  return src
    .replace(/\bbarstate\.islastconfirmedhistory\b/g, 'true')
    .replace(/\bbarstate\.islast\b/g, `(bar_index >= ${n - 1})`)
    .replace(/\bbarstate\.isconfirmed\b/g, `(bar_index < ${n - 1})`)   // 最后一根是正在走的那根，不算确认
    .replace(/\bbarstate\.isnew\b/g, 'true')
    .replace(/\bbarstate\.isfirst\b/g, '(bar_index == 0)');
}

/** The entire backtest dataset consists of completed historical candles.
 * Keep isfirst/islast native so secondary contexts use their own bar count.
 * Leave comments and string literals untouched. */
export function preprocessBacktestPine(src) {
  return src.replace(/\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\bbarstate\.(?:ishistory|isrealtime|isconfirmed|islastconfirmedhistory)\b/g, token => {
    if (token === 'barstate.islastconfirmedhistory') return 'barstate.islast';
    if (token === 'barstate.isrealtime') return 'false';
    if (token === 'barstate.ishistory' || token === 'barstate.isconfirmed') return 'true';
    return token;
  });
}

/**
 * 兼容性预检：PineTS 是 v5 运行时，v6 语法大多能跑，但**部分内建函数会被静默忽略**（不报错、也没输出）。
 * 这里把已知坑扫出来，给用户看得懂的话，而不是等到"图上什么都没有"。
 */
export function scanCompat(src) {
  const ver = (src.match(/^\s*\/\/\s*@version\s*=\s*(\d+)/m) || [])[1] || null;
  const rules = [
    { re: /\bstrategy\s*\(/, msg: tr('pineCore.warn.strategy'), level: 'warn' },
    { re: /\btable\s*\./, msg: tr('pineCore.warn.table'), level: 'warn' },
    { re: /\blabel\s*\./, msg: tr('pineCore.warn.label'), level: 'warn' },
    { re: /\b(line|box|polyline)\s*\./, msg: tr('pineCore.warn.line'), level: 'warn' },
    { re: /\brequest\.security(?:_lower_tf)?\s*\(/, msg: tr('pineCore.warn.security'), level: 'warn' },
    { re: /\binput\.enum\b|\benum\s+[A-Z]\w*\s*$/m, msg: tr('pineCore.warn.enum'), level: 'warn' },
    { re: /\bmethod\s+\w+\s*\(/, msg: tr('pineCore.warn.method'), level: 'warn' },
    { re: /\bvarip\b/, msg: tr('pineCore.warn.varip'), level: 'warn' },
    { re: /\bmatrix\s*\./, msg: tr('pineCore.warn.matrix'), level: 'bad' },
    { re: /\b(plotshape|plotchar|plotarrow)\s*\(/, msg: tr('pineCore.warn.plotshape'), level: 'warn' },
    { re: /\b(bgcolor|barcolor|fill)\s*\(/, msg: tr('pineCore.warn.bgcolor'), level: 'warn' },
    { re: /\bstrategy\.(entry|exit|close)\b/, msg: tr('pineCore.warn.strategyOrder'), level: 'warn' }
  ];
  const hits = [];
  for (const r of rules) if (r.re.test(src)) hits.push({ msg: r.msg, level: r.level });
  const hasPlot = /\bplot\s*\(/.test(src);
  const hasDrawings = /\b(?:plotcandle|plotshape|plotchar|plotarrow|barcolor|bgcolor)\s*\(|\b(?:label|box|line|table|polyline)\s*\.\s*new\s*\(/.test(src);
  return {
    version: ver,
    versionNote: ver === '6'
      ? tr('pineCore.versionNote.v6')
      : ver && ver !== '5' ? tr('pineCore.versionNote.other', { ver }) : null,
    hits,
    hasPlot,
    hasDrawings,
    worst: hits.some(h => h.level === 'bad') ? 'bad' : hits.length ? 'warn' : 'ok'
  };
}

/** 把 plots 转成 klinecharts calc 能用的索引表 */
export function toPineSeries(ctx) {
  // bgcolor/barcolor/fill 在运行时里也会生成序列，但值是颜色、画出来是噪声线，直接丢掉
  const names = Object.keys(ctx.plots || {}).filter(n => !n.startsWith('__') && !/^(bgcolor|barcolor|fill)\b/.test(n));
  const series = {};
  for (const n of names) {
    const arr = ctx.plots[n]?.data || [];
    series[n] = arr.map(d => (typeof d.value === 'number' && !Number.isNaN(d.value) ? d.value : null));
  }
  const overlay = ctx.indicator?.overlay !== false;
  return { names, series, overlay, title: ctx.indicator?.title || 'PINE' };
}

/**
 * 编译 + 运行一次（用于检查）
 * @returns {Promise<{ok:boolean, error?:string, line?:number, names?:string[], overlay?:boolean, transpiledFn?:Function, ctx?:any}>}
 */
/**
 * 运行时（PineTS）要求每根 bar 带 openTime / closeTime（不是我们数据里的 timestamp），
 * 否则 `time` / `time_close` / `hour` 全是 null，`request.security("60", …)` 也拿不到别的周期。
 * 用当前周期计算 closeTime，休市或缺失的下一根不会延长这根 K 线。
 */
function candleSpan(bars, spanMs) {
  if (Number.isFinite(spanMs) && spanMs >= 60_000) return spanMs;
  let span = Infinity;
  for (let i = 1; i < bars.length && i <= 200; i++) {
    const diff = (bars[i].openTime ?? bars[i].timestamp) - (bars[i - 1].openTime ?? bars[i - 1].timestamp);
    if (diff > 0) span = Math.min(span, diff);
  }
  return Number.isFinite(span) ? span : 60_000;
}

export function toPineBars(bars, spanMs) {
  if (!Array.isArray(bars) || !bars.length) return bars;
  if (bars[0].openTime !== undefined) return bars;
  const span = candleSpan(bars, spanMs);
  return bars.map(b => ({
    ...b,
    openTime: b.timestamp,
    closeTime: b.timestamp + span
  }));
}

// Transfer a compact numeric buffer to the backtest worker instead of
// allocating and cloning hundreds of thousands of candle objects twice.
export function packPineBars(bars, spanMs) {
  const span = candleSpan(bars, spanMs);
  const packed = new Float64Array(bars.length * 8);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], j = i * 8;
    packed[j] = b.timestamp ?? b.openTime;
    packed[j + 1] = b.openTime ?? b.timestamp;
    packed[j + 2] = b.closeTime ?? packed[j + 1] + span;
    packed[j + 3] = b.open;
    packed[j + 4] = b.high;
    packed[j + 5] = b.low;
    packed[j + 6] = b.close;
    packed[j + 7] = b.volume ?? 0;
  }
  return packed;
}

export function unpackPineBars(packed) {
  const bars = new Array(packed.length / 8);
  for (let i = 0; i < bars.length; i++) {
    const j = i * 8;
    bars[i] = { timestamp: packed[j], openTime: packed[j + 1], closeTime: packed[j + 2],
      open: packed[j + 3], high: packed[j + 4], low: packed[j + 5],
      close: packed[j + 6], volume: packed[j + 7] };
  }
  return bars;
}

/**
 * PineTS 只在 source 是 provider 对象时才会调 getSymbolInfo()，
 * 传裸数组会让 syminfo.mintick / tickerid 全是 nan。这里包一层最小值。
 */
export function pineContractSymbol(value) {
  const text = String(value || '').split(':').pop().toUpperCase();
  const match = /^(ES|NQ|GC|MES|MNQ|MGC)(?:1!)?$/.exec(text);
  return match?.[1] || null;
}

export function pineTimeframeSpan(value) {
  const text = String(value);
  let match = /^(\d+)m?$/.exec(text);
  if (match) return Number(match[1]) * 60_000;
  match = /^(\d+)[hH]$/.exec(text);
  if (match) return Number(match[1]) * 3_600_000;
  if (/^(?:1)?[dD]$/.test(text)) return 86_400_000;
  if (/^(?:1)?[wW]$/.test(text)) return 7 * 86_400_000;
  if (/^(?:1)?M$/.test(text)) return 30 * 86_400_000;
  return null;
}

function pineCalendarTimeframe(value) {
  if (/^(?:1)?[wW]$/.test(String(value))) return '1W';
  if (/^(?:1)?M$/.test(String(value))) return '1M';
  return null;
}

export const pineDataSymbol = symbol => ({ MES: 'ES', MNQ: 'NQ', MGC: 'GC' })[symbol] || symbol;

function pineSymbolInfo(symbol, last) {
  const contract = Object.hasOwn(PF_CONTRACTS, symbol) ? PF_CONTRACTS[symbol] : null;
  const tick = { ES: 0.25, MES: 0.25, NQ: 0.25, MNQ: 0.25, GC: 0.1, MGC: 0.1 }[symbol];
  const magnifier = tick ? Math.round(1 / tick) : 10 ** decimalsFor(symbol, last?.close);
  const info = {
    tickerid: symbol || 'PINE', ticker: symbol || 'PINE', prefix: '', root: symbol || 'PINE',
    description: symbol || 'PINE', type: contract ? 'futures' : 'crypto', currency: 'USD', basecurrency: 'USD',
    timezone: contract ? 'America/New_York' : 'UTC',
    session: contract ? '1800-1700:23456' : '24x7', volumetype: 'base',
    mintick: 1 / magnifier, minmove: 1, pricescale: magnifier, pointvalue: contract?.pointValue ?? 1, mincontract: contract ? 1 : 0,
    current_contract: '', main_tickerid: symbol || 'PINE', isin: '', country: ''
  };
  return info;
}

/** PineTS evaluates security expressions against this provider. Only serve
 * the primary dataset for the exact chart symbol/timeframe; secondary data is
 * explicitly resolved, with a closed-candle cutoff. */
function pineSource(bars, symbol, span, loadMarketData, primaryTimeframe) {
  const primary = symbol || 'PINE';
  const last = bars[bars.length - 1];
  const first = bars[0];
  const end = last?.closeTime;
  const cache = new Map();
  const resolve = value => {
    if (value === primary || !value) return primary;
    const contract = pineContractSymbol(value);
    if (!contract) throw new Error(tr('pineCore.err.noMarket', { value }));
    return contract;
  };
  return {
    async getMarketData(ticker, timeframe, limit, start, stop) {
      const requested = resolve(ticker);
      const requestedSpan = pineTimeframeSpan(timeframe);
      const calendar = pineCalendarTimeframe(timeframe);
      if (!Number.isSafeInteger(requestedSpan) || requestedSpan < 60_000 || (!calendar && requestedSpan > 86_400_000))
        throw new Error(tr('pineCore.err.badTimeframe', { timeframe }));
      if (requested === primary && requestedSpan === span && calendar === pineCalendarTimeframe(primaryTimeframe) && start == null && stop == null) return bars;
      const cutoff = Math.min(stop ?? end, end);
      const key = JSON.stringify([requested, requestedSpan, calendar, limit, start, cutoff]);
      if (!cache.has(key)) cache.set(key, (async () => {
        let data;
        if (loadMarketData) {
          data = await loadMarketData({ symbol: requested, spanMs: requestedSpan, timeframe: calendar || timeframe, limit, startTs: start, endTs: cutoff });
        } else if (!calendar && pineDataSymbol(requested) === pineDataSymbol(primary) &&
          requestedSpan >= span && requestedSpan % span === 0) {
          // An indicator or direct caller without an archive can aggregate only
          // within its loaded window. Do not expose a partial first/last bucket.
          data = requestedSpan === span ? bars : aggregate(bars, requestedSpan).filter(b => b.timestamp >= first.openTime);
        } else {
          throw new Error(tr('pineCore.err.noIndependent', { requested, timeframe }));
        }
        if (data?.traderTrainPacked) {
          if (!data.length || data.at(-1).closeTime > cutoff || (start != null && data[0].openTime < start) ||
              (Number.isSafeInteger(limit) && limit > 0 && data.length > limit))
            throw new Error(tr('pineCore.err.longBounds'));
          return data;
        }
        let result = toPineBars(data, requestedSpan).filter(b => b.closeTime <= cutoff &&
          (start == null || b.openTime >= start));
        if (Number.isSafeInteger(limit) && limit > 0) result = result.slice(-limit);
        if (!result.length) throw new Error(tr('pineCore.err.incompleteRange', { requested, timeframe }));
        return result;
      })());
      return cache.get(key);
    },
    getSymbolInfo: async ticker => pineSymbolInfo(resolve(ticker), last)
  };
}


/** 把 ctx.plots 里绘图对象抽成可结构化克隆的形态（Worker → 主线程） */
export function pickDrawings(plots) {
  const out = {};
  for (const k of ['__tables__', '__labels__', '__boxes__', '__lines__']) {
    const p = plots && plots[k];
    if (!p || !Array.isArray(p.data)) continue;
    const data = [];
    for (const entry of p.data) {
      const vals = entry && entry.value;
      if (!Array.isArray(vals)) continue;
      const clean = [];
      for (const v of vals) {
        if (!v || v._deleted) continue;
        try { clean.push(structuredClone(v)); } catch { try { clean.push(JSON.parse(JSON.stringify(v))); } catch {} }
      }
      if (clean.length) data.push({ value: clean });
    }
    if (data.length) out[k] = { data };
  }
  return out;
}

/** 把 ctx.strategy 抽成可结构化克隆的形态（回测统计用） */
export function pickStrategy(s, pointValue = 1) {
  if (!s) return null;
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const trade = (t) => ({
    id: t.id, entry_id: t.entry_id, exit_id: t.exit_id ?? null,
    size: num(t.size), profit: num(t.profit), commission: num(t.commission), entry_commission: num(t._entry_commission ?? t.entry_commission),
    entry_time: num(t.entry_time), entry_price: num(t.entry_price), entry_bar: num(t.entry_bar_index),
    exit_time: num(t.exit_time), exit_price: num(t.exit_price), exit_bar: num(t.exit_bar_index),
    status: t.status || 'open'
  });
  return {
    pointValue, initial_capital: num(s.initial_capital), equity: num(s.equity),
    netprofit: num(s.netprofit), grossprofit: num(s.grossprofit), grossloss: num(s.grossloss),
    openprofit: num(s.openprofit), max_drawdown: num(s.max_drawdown), cagr: num(s.cagr),
    closed: (s.closedtrades || []).map(trade),
    open: (s.opentrades || []).map(trade)
  };
}

/** alert() 调用记录（结构化克隆用，最多 300 条） */
export function pickAlerts(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(-300).map(a => ({
    type: a?.type || 'alert', id: a?.id || '', message: String(a?.message ?? ''),
    title: a?.title || '', freq: a?.freq || '', bar: a?.bar_index ?? null, time: a?.time ?? null
  }));
}

/** 主线程内同步执行完整流程（Worker 不可用时的兜底） */
export async function runInThread(PineTS, src, pineBars, inputs, symbol, spanMs, options = {}) {
  const span = candleSpan(pineBars, spanMs);
  const timeframe = options.timeframe || (span === 86_400_000 ? '1D' : `${Math.max(1, Math.round(span / 60_000))}m`);
  const pt = new PineTS(pineSource(pineBars, symbol, span, options.loadMarketData, timeframe), symbol || 'PINE', timeframe, pineBars.length);
  let broker;
  if (options.backtest) {
    broker = createBacktestBroker({ symbol, spanMs: span, loadMarketData: options.loadMarketData,
      lastClose: pineBars.at(-1)?.closeTime, pf: options.pf, magnifier: options.magnifier, loadTicks: options.loadTicks,
      capital: options.capital });
    pt.setTraderTrainBroker(broker);
    if (pineBars[0] && (options.loadTicks || (options.pf && span > 60_000 && options.loadMarketData))) {
      await broker.candles(pineBars[0]);
    }
  }
  const ctx = options.Indicator
    ? await pt.run(new options.Indicator(src, inputs || {}))
    : inputs && Object.keys(inputs).length
    ? await (async () => {
        const base = await pt.run(src);
        if (typeof base.transpiledFn !== 'function') return base;
        return pt.runPretranspiled(base.transpiledFn, inputs);
      })()
    : await pt.run(src);
  const output = options.strategyOnly ? {} : { ...toPineSeries(ctx), plots: pickDrawings(ctx.plots) };
  return { ...output, strategy: pickStrategy(ctx.strategy, PF_CONTRACTS[symbol]?.pointValue), exam: broker?.exam,
    minuteVerification: broker?.minuteVerification?.() ?? null,
    pineVersion: ctx.pineVersion ?? null, alerts: pickAlerts(ctx.alerts), ctx };
}
