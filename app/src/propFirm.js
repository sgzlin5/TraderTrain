// CR FLEX 50K rules, independent of the ordinary spot-style simulator.
// Values are USD per point and per side, respectively.
// GC/MGC 对应 100 oz 黄金：数据源里的 QGC#C 连续合约也是 100 oz，规格与 GC 相同（已与用户核实）。
// tickSize is the minimum exchange price increment used by the Pine broker.
import { t as tr } from './i18n.js';

export const PF_CONTRACTS = Object.freeze({
  ES: Object.freeze({ pointValue: 50, fee: 1.75, tickSize: 0.25 }),
  NQ: Object.freeze({ pointValue: 20, fee: 1.75, tickSize: 0.25 }),
  GC: Object.freeze({ pointValue: 100, fee: 2.30, tickSize: 0.1 }),
  MES: Object.freeze({ pointValue: 5, fee: 0.61, tickSize: 0.25 }),
  MNQ: Object.freeze({ pointValue: 2, fee: 0.61, tickSize: 0.25 }),
  MGC: Object.freeze({ pointValue: 10, fee: 0.96, tickSize: 0.1 })
});

const PF_SPECS = Object.freeze({
  ES: { standard: 'ES', micro: 'MES' },
  NQ: { standard: 'NQ', micro: 'MNQ' },
  GC: { standard: 'GC', micro: 'MGC' },
  XAUUSD: { standard: 'GC', micro: 'MGC' }
});
export const PF_TRADABLE = Object.freeze(['ES', 'NQ', 'GC']);
export const PF_SYMBOLS = PF_TRADABLE;
export const PF_START_EQUITY = 50000;
export const PF_TRAILING_DRAWDOWN = 2000;
export const PF_MAX_STANDARD_QTY = 4;
export const PF_MAX_MICRO_QTY = 40;

export const pfSymbolSupported = symbol => PF_TRADABLE.includes(String(symbol || '').toUpperCase());

// Keep the legacy contract mapping for saved reports and balances.
export function pfContractFor(symbol, micro = false) {
  const spec = PF_SPECS[String(symbol || '').toUpperCase()];
  if (!spec) throw new RangeError(tr('pf.err.unsupportedSymbol', { symbol }));
  return PF_CONTRACTS[micro ? spec.micro : spec.standard];
}

/** 考试持仓上限：标准 4 手 / Micro 40 手 */
export const pfMaxQty = micro => (micro ? PF_MAX_MICRO_QTY : PF_MAX_STANDARD_QTY);

export function pfContractLabel(symbol, micro = false) {
  const spec = PF_SPECS[String(symbol || '').toUpperCase()];
  if (!spec) return String(symbol || '—');
  return micro ? spec.micro : spec.standard;
}

const cents = n => Math.round((n + Number.EPSILON) * 100) / 100;

export function pfTradePnl({ symbol, side, qty, entry, exit }) {
  const contract = PF_CONTRACTS[symbol];
  if (!contract || !['long', 'short'].includes(side) || !Number.isInteger(qty) || qty < 1 ||
      !Number.isFinite(entry) || !Number.isFinite(exit) || entry <= 0 || exit <= 0) {
    throw new RangeError('Invalid futures trade');
  }
  return cents((side === 'long' ? exit - entry : entry - exit) * contract.pointValue * qty - contract.fee * qty * 2);
}

// Apply only at the daily close, after forced liquidation and fees have settled.
export function pfClosingFloor(previousFloor, closingBalance) {
  if (!Number.isFinite(previousFloor) || !Number.isFinite(closingBalance)) throw new RangeError('Invalid balance');
  return cents(Math.max(previousFloor, Math.min(50100, closingBalance - 2000)));
}

export function pfDailyProfits(exam, balance) {
  const daily = { ...exam.daily };
  if (exam.day) {
    daily[exam.day] = cents((daily[exam.day] ?? 0) + balance - (exam.dayStartBalance ?? balance));
  }
  return daily;
}

export function pfTarget(dailyProfits) {
  if (!Array.isArray(dailyProfits) || !dailyProfits.every(Number.isFinite)) throw new RangeError('Invalid daily profits');
  // Round upwards: rounding to the nearest cent could admit a result that is
  // fractionally below the 40% consistency requirement.
  return Math.ceil((Math.max(3000, Math.max(0, ...dailyProfits) / 0.4) - 1e-9) * 100) / 100;
}

export function pfResult({ balance, floor, dailyProfits }) {
  if (!Number.isFinite(balance) || !Number.isFinite(floor)) throw new RangeError('Invalid balance');
  const target = pfTarget(dailyProfits);
  const profit = cents(balance - 50000);
  return { status: balance <= floor ? 'failed' : profit >= target ? 'passed' : 'active', profit, target, floor };
}

function pfResultFromBest(balance, floor, best) {
  if (!Number.isFinite(balance) || !Number.isFinite(floor)) throw new RangeError('Invalid balance');
  const target = Math.ceil((Math.max(3000, Math.max(0, best) / 0.4) - 1e-9) * 100) / 100;
  const profit = cents(balance - 50000);
  return { status: balance <= floor ? 'failed' : profit >= target ? 'passed' : 'active', profit, target, floor };
}

/** The conservative minute-bar examination policy is shared by replay and
 * automated strategy accounts. Opening gaps precede protective orders. A
 * reachable stop that stays above the floor protects against later extremes. */
export function pfRiskMark({ opening, adverse, stop, side, floor, equityAt }) {
  if (Number.isFinite(opening) && cents(equityAt(opening)) <= floor) return opening;
  const hit = Number.isFinite(stop) && stop > 0 &&
    (side === 'long' ? adverse <= stop : adverse >= stop);
  if (hit && cents(equityAt(stop)) > floor) return null;
  return Number.isFinite(adverse) && cents(equityAt(adverse)) <= floor ? adverse : null;
}

export function pfConservativePath(candle, side) {
  if (side === 'long') return [candle.open, candle.low, candle.high, candle.close];
  if (side === 'short') return [candle.open, candle.high, candle.low, candle.close];
  return null;
}

const examCache = new WeakMap();
const dailyMeta = new WeakMap();

function installDailyAccessor(daily, meta, day) {
  let desc;
  try { desc = Object.getOwnPropertyDescriptor(daily, day); } catch { return false; }
  if (!desc || desc.get || desc.set || !Object.prototype.hasOwnProperty.call(desc, 'value')) return true;
  try {
    let value = desc.value;
    Object.defineProperty(daily, day, {
      enumerable: desc.enumerable,
      configurable: true,
      get() { return value; },
      set(next) {
        if (!Object.is(value, next)) {
          value = next;
          meta.version++;
        }
      }
    });
    return true;
  } catch { return false; }
}

function prepareDaily(daily) {
  if (!daily || typeof daily !== 'object') return null;
  let meta = dailyMeta.get(daily);
  if (!meta) {
    meta = { version: 0, proxy: false, uninstrumentable: false };
    dailyMeta.set(daily, meta);
  }
  if (meta.uninstrumentable) return meta;
  if (!meta.proxy) {
    try {
      const base = Object.getPrototypeOf(daily) || Object.prototype;
      Object.setPrototypeOf(daily, new Proxy(base, {
        set(target, prop, value, receiver) {
          if (receiver === daily) {
            Object.defineProperty(daily, prop, { value, writable: true, enumerable: true, configurable: true });
            meta.version++;
            return true;
          }
          return Reflect.set(target, prop, value, receiver);
        }
      }));
      meta.proxy = true;
    } catch {
      meta.uninstrumentable = true;
    }
  }
  return meta;
}

/** Invalidate the per-exam settled-day cache when a caller replaces or
 * restores the ledger without going through the instrumented object. */
export function invalidatePfExamCache(exam) {
  if (exam && typeof exam === 'object') examCache.delete(exam);
}

/** Evaluate the ledger with a WeakMap cache of the best settled day. Direct
 * writes to exam.daily, replacing exam.daily, copying/restoring the exam and
 * changing exam.day all invalidate the cached summary; nothing is written to
 * the persisted exam record. */
export function pfExamResult(exam, balance) {
  const day = exam.day ?? null;
  const daily = exam.daily;
  if (!daily || typeof daily !== 'object') {
    const current = day ? cents((0) + balance - (exam.dayStartBalance ?? balance)) : 0;
    if (!Number.isFinite(current)) throw new RangeError('Invalid daily profits');
    return pfResultFromBest(balance, exam.floor, Math.max(0, current));
  }
  const meta = prepareDaily(daily);
  let entry = examCache.get(exam);
  if (!meta || meta.uninstrumentable) entry = null;
  if (!entry || entry.daily !== daily || entry.day !== day || entry.version !== meta.version) {
    let best = 0;
    let cacheable = !!(meta && !meta.uninstrumentable);
    for (const key of Object.keys(daily)) {
      if (cacheable && !installDailyAccessor(daily, meta, key)) cacheable = false;
      if (day && key === day) continue;
      const profit = daily[key];
      if (!Number.isFinite(profit)) throw new RangeError('Invalid daily profits');
      if (profit > best) best = profit;
    }
    if (cacheable) {
      entry = { daily, day, version: meta.version, best };
      examCache.set(exam, entry);
    } else {
      examCache.delete(exam);
      entry = { daily, day, version: -1, best };
    }
  }
  let best = entry.best;
  if (day) {
    const current = cents((daily[day] ?? 0) + balance - (exam.dayStartBalance ?? balance));
    if (!Number.isFinite(current)) throw new RangeError('Invalid daily profits');
    best = Math.max(best, current);
  }
  return pfResultFromBest(balance, exam.floor, best);
}

const etClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
function readEasternTime(timestamp) {
  let year, month, day, hour, minute;
  for (const part of etClock.formatToParts(timestamp)) {
    switch (part.type) {
      case 'year': year = part.value; break;
      case 'month': month = part.value; break;
      case 'day': day = part.value; break;
      case 'hour': hour = part.value; break;
      case 'minute': minute = part.value; break;
    }
  }
  return { day: `${year}-${month}-${day}`, minutes: Number(hour) * 60 + Number(minute) };
}

const ET_MINUTE = 60_000;
const ET_DAY = 86_400_000;
const ET_CACHE_LIMIT = 512;
const ET_CACHE_START = Date.UTC(1970, 0, 1);
const ET_CACHE_END = Date.UTC(2101, 0, 1);
const etDays = new Map();
let recentEtDay = null;

// New York's modern UTC offsets and transitions are minute-aligned. Build
// each UTC day's offset intervals from ICU, including historical DST rules.
// Other historical dates keep the original formatter (older offsets could
// include seconds). Returning a new object keeps callers independent.
function easternDay(utcDay) {
  if (recentEtDay?.utcDay === utcDay) return recentEtDay;
  let entry = etDays.get(utcDay);
  if (entry) {
    etDays.delete(utcDay);
    etDays.set(utcDay, entry);
    return recentEtDay = entry;
  }
  const first = readEasternTime(utcDay);
  const last = readEasternTime(utcDay + ET_DAY - ET_MINUTE);
  const before = first.minutes - 1440;
  const after = last.minutes - 1439;
  let change = 1440;
  if (before !== after) {
    let lo = 1, hi = 1439;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const local = readEasternTime(utcDay + mid * ET_MINUTE);
      const offset = local.minutes - mid - (local.day === first.day ? 1440 : 0);
      if (offset === before) lo = mid + 1;
      else hi = mid;
    }
    change = lo;
  }
  entry = { utcDay, firstDay: first.day, lastDay: last.day, before, after, change };
  etDays.set(utcDay, entry);
  if (etDays.size > ET_CACHE_LIMIT) etDays.delete(etDays.keys().next().value);
  return recentEtDay = entry;
}

export function pfEasternTime(timestamp) {
  if (!Number.isFinite(timestamp)) throw new RangeError('Invalid timestamp');
  if (timestamp < ET_CACHE_START || timestamp >= ET_CACHE_END) return readEasternTime(timestamp);
  const utcDay = Math.floor(timestamp / ET_DAY) * ET_DAY;
  const entry = easternDay(utcDay);
  const minute = Math.floor((timestamp - utcDay) / ET_MINUTE);
  const local = minute + (minute < entry.change ? entry.before : entry.after);
  return local < 0 ? { day: entry.firstDay, minutes: local + 1440 } : { day: entry.lastDay, minutes: local };
}

// The evening session belongs to the following ET calendar day.
export function pfTradingDay(timestamp) {
  return pfTradingDayFromEastern(pfEasternTime(timestamp));
}

/** Convert an unambiguous New York session boundary to UTC, including DST. */
export function pfEasternTimestamp(day, minutes) {
  const local = Date.parse(day + 'T00:00:00Z') + minutes * ET_MINUTE;
  let utc = local;
  for (let i = 0; i < 3; i++) {
    const parts = pfEasternTime(utc);
    const actual = Date.parse(parts.day + 'T00:00:00Z') + parts.minutes * ET_MINUTE;
    const delta = local - actual;
    if (!delta) return utc;
    utc += delta;
  }
  throw new RangeError(tr('pf.err.nyBoundary'));
}
let eveningDay = null, eveningNext = null;
export function pfTradingDayFromEastern({ day, minutes }) {
  if (minutes < 18 * 60) return day;
  if (typeof day === 'string' && day === eveningDay) return eveningNext;
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const nextDay = next.toISOString().slice(0, 10);
  if (typeof day === 'string') { eveningDay = day; eveningNext = nextDay; }
  return nextDay;
}
export function pfTradingAllowed(timestamp) {
  return pfTradingAllowedFromEastern(pfEasternTime(timestamp));
}
export const pfTradingAllowedFromEastern = ({ minutes }) => minutes < 16 * 60 + 45 || minutes >= 18 * 60;
