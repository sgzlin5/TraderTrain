// CR FLEX 50K rules, independent of the ordinary spot-style simulator.
// Values are USD per point and per side, respectively.
export const PF_CONTRACTS = Object.freeze({
  ES: Object.freeze({ pointValue: 50, fee: 1.75 }),
  NQ: Object.freeze({ pointValue: 20, fee: 1.75 }),
  GC: Object.freeze({ pointValue: 100, fee: 2.30 }),
  MES: Object.freeze({ pointValue: 5, fee: 0.61 }),
  MNQ: Object.freeze({ pointValue: 2, fee: 0.61 }),
  MGC: Object.freeze({ pointValue: 10, fee: 0.96 })
});

// XAUUSD is only a price proxy for GC; the two markets can diverge.
// The exam applies GC contract specifications to this spot-price series.
export function pfXauProxyContract(micro = false) {
  return micro ? PF_CONTRACTS.MGC : PF_CONTRACTS.GC;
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

const etClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
export function pfEasternTime(timestamp) {
  if (!Number.isFinite(timestamp)) throw new RangeError('Invalid timestamp');
  const parts = Object.fromEntries(etClock.formatToParts(new Date(timestamp)).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

// The evening session belongs to the following ET calendar day.
export function pfTradingDay(timestamp) {
  const { day, minutes } = pfEasternTime(timestamp);
  if (minutes < 18 * 60) return day;
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}
export function pfTradingAllowed(timestamp) {
  const { minutes } = pfEasternTime(timestamp);
  return minutes < 16 * 60 + 45 || minutes >= 18 * 60;
}
