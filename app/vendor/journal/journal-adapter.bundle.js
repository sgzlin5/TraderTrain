// node_modules/@luxalgo/journal-core/dist/index.js
var FLAT_EPS = 1e-9;
var sum = (values) => values.reduce((total, v) => total + v, 0);
var openQuantityOf = (cycle) => sum(cycle.lots.map((lot) => lot.quantity));
var consumeLots = (cycle, quantity, method) => {
  let remaining = quantity;
  let matchedNotional = 0;
  if (method === "wavg") {
    const totalQty = openQuantityOf(cycle);
    const totalNotional = sum(cycle.lots.map((lot) => lot.quantity * lot.price));
    const avgPrice = totalQty > 0 ? totalNotional / totalQty : 0;
    matchedNotional = avgPrice * quantity;
    const scale = totalQty > 0 ? (totalQty - quantity) / totalQty : 0;
    cycle.lots = cycle.lots.map((lot) => ({ ...lot, quantity: lot.quantity * scale })).filter((lot) => lot.quantity > FLAT_EPS);
    return matchedNotional;
  }
  while (remaining > FLAT_EPS && cycle.lots.length > 0) {
    const index = method === "fifo" ? 0 : cycle.lots.length - 1;
    const lot = cycle.lots[index];
    const take = Math.min(lot.quantity, remaining);
    matchedNotional += take * lot.price;
    lot.quantity -= take;
    remaining -= take;
    if (lot.quantity <= FLAT_EPS) cycle.lots.splice(index, 1);
  }
  return matchedNotional;
};
var finalizeCycle = (cycle, accountId, symbol, assetClass, closedAt, keyCollisions) => {
  const openQuantity = openQuantityOf(cycle);
  const netPnl = cycle.grossPnl - cycle.fees;
  const isOpen = openQuantity > FLAT_EPS;
  const status = isOpen ? "open" : Math.abs(netPnl) <= 1e-9 ? "breakeven" : netPnl > 0 ? "win" : "loss";
  const baseKey = `${accountId}|${symbol}|${cycle.direction}|${cycle.openedAt}`;
  const collision = keyCollisions.get(baseKey) ?? 0;
  keyCollisions.set(baseKey, collision + 1);
  const key = collision === 0 ? baseKey : `${baseKey}|${collision}`;
  return {
    key,
    accountId,
    symbol,
    assetClass,
    direction: cycle.direction,
    status,
    openedAt: cycle.openedAt,
    closedAt: isOpen ? void 0 : closedAt,
    quantity: cycle.entryQuantity,
    openQuantity: isOpen ? openQuantity : 0,
    avgEntry: cycle.entryQuantity > 0 ? cycle.entryNotional / cycle.entryQuantity : 0,
    avgExit: cycle.exitQuantity > 0 ? cycle.exitNotional / cycle.exitQuantity : void 0,
    grossPnl: cycle.grossPnl,
    fees: cycle.fees,
    netPnl,
    executionCount: cycle.executionCount,
    executionIds: cycle.executionIds,
    exits: cycle.exits,
    durationMs: !isOpen && closedAt ? Date.parse(closedAt) - Date.parse(cycle.openedAt) : void 0
  };
};
var buildRoundTrips = (executions, options = {}) => {
  const method = options.method ?? "fifo";
  const trips = [];
  const keyCollisions = /* @__PURE__ */ new Map();
  const groups = /* @__PURE__ */ new Map();
  for (const execution of executions) {
    const groupKey = `${execution.accountId}\0${execution.symbol}`;
    const group = groups.get(groupKey);
    if (group) group.push(execution);
    else groups.set(groupKey, [execution]);
  }
  for (const group of groups.values()) {
    group.sort(
      (a, b) => Date.parse(a.executedAt) - Date.parse(b.executedAt) || a.id.localeCompare(b.id)
    );
    const { accountId, symbol } = group[0];
    const multiplier = options.multipliers?.[symbol] ?? 1;
    const assetClass = group.find((e) => e.assetClass)?.assetClass;
    let cycle = null;
    for (const execution of group) {
      let signedQty = execution.side === "buy" ? execution.quantity : -execution.quantity;
      let feeRemaining = execution.fee;
      let counted = false;
      while (Math.abs(signedQty) > FLAT_EPS) {
        if (!cycle) {
          cycle = {
            direction: signedQty > 0 ? "long" : "short",
            openedAt: execution.executedAt,
            lots: [],
            entryQuantity: 0,
            entryNotional: 0,
            exitQuantity: 0,
            exitNotional: 0,
            grossPnl: 0,
            fees: 0,
            executionIds: [],
            exits: [],
            executionCount: 0
          };
        }
        const isEntry = cycle.direction === "long" && signedQty > 0 || cycle.direction === "short" && signedQty < 0;
        if (!counted) {
          cycle.executionIds.push(execution.id);
          cycle.executionCount += 1;
          counted = true;
        } else if (!cycle.executionIds.includes(execution.id)) {
          cycle.executionIds.push(execution.id);
          cycle.executionCount += 1;
        }
        if (isEntry) {
          const qty = Math.abs(signedQty);
          cycle.lots.push({ quantity: qty, price: execution.price });
          cycle.entryQuantity += qty;
          cycle.entryNotional += qty * execution.price;
          cycle.fees += feeRemaining;
          feeRemaining = 0;
          signedQty = 0;
        } else {
          const openQty = openQuantityOf(cycle);
          const exitQty = Math.min(Math.abs(signedQty), openQty);
          const matchedNotional = consumeLots(cycle, exitQty, method);
          const exitNotional = exitQty * execution.price;
          const chunkGross = cycle.direction === "long" ? (exitNotional - matchedNotional) * multiplier : (matchedNotional - exitNotional) * multiplier;
          const feeShare = Math.abs(signedQty) > 0 ? feeRemaining * (exitQty / Math.abs(signedQty)) : 0;
          cycle.grossPnl += chunkGross;
          cycle.fees += feeShare;
          feeRemaining -= feeShare;
          cycle.exitQuantity += exitQty;
          cycle.exitNotional += exitNotional;
          cycle.exits.push({ executionId: execution.id, grossPnl: chunkGross, quantity: exitQty });
          signedQty += cycle.direction === "long" ? exitQty : -exitQty;
          if (openQuantityOf(cycle) <= FLAT_EPS) {
            trips.push(
              finalizeCycle(
                cycle,
                accountId,
                symbol,
                assetClass,
                execution.executedAt,
                keyCollisions
              )
            );
            cycle = null;
          }
        }
      }
      if (feeRemaining !== 0 && cycle) {
        cycle.fees += feeRemaining;
      }
    }
    if (cycle) {
      trips.push(finalizeCycle(cycle, accountId, symbol, assetClass, void 0, keyCollisions));
    }
  }
  trips.sort(
    (a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt) || a.key.localeCompare(b.key)
  );
  return trips;
};
var dateFormatters = /* @__PURE__ */ new Map();
var dateFormatter = (timeZone) => {
  let formatter = dateFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    dateFormatters.set(timeZone, formatter);
  }
  return formatter;
};
var dayKeyOf = (iso, timeZone = "UTC") => dateFormatter(timeZone).format(new Date(iso));
var closedByCloseTime = (trades) => trades.filter((t) => t.status !== "open" && !!t.closedAt).sort(
  (a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt) || a.key.localeCompare(b.key)
);
var equityCurve = (trades) => {
  let cum = 0;
  return closedByCloseTime(trades).map((trade) => {
    cum += trade.netPnl;
    return { t: trade.closedAt, cumNetPnl: cum };
  });
};
var dailyStats = (trades, timeZone = "UTC") => {
  const days = /* @__PURE__ */ new Map();
  for (const trade of closedByCloseTime(trades)) {
    const date = dayKeyOf(trade.closedAt, timeZone);
    let day = days.get(date);
    if (!day) {
      day = {
        date,
        netPnl: 0,
        grossPnl: 0,
        fees: 0,
        trades: 0,
        wins: 0,
        losses: 0,
        breakevens: 0,
        volume: 0
      };
      days.set(date, day);
    }
    day.netPnl += trade.netPnl;
    day.grossPnl += trade.grossPnl;
    day.fees += trade.fees;
    day.trades += 1;
    day.volume += trade.quantity;
    if (trade.status === "win") day.wins += 1;
    else if (trade.status === "loss") day.losses += 1;
    else day.breakevens += 1;
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
};
var drawdown = (curve, initialBalance = 0) => {
  let peak = 0;
  let maxDrawdown = 0;
  let maxDrawdownPct = null;
  for (const point of curve) {
    if (point.cumNetPnl > peak) peak = point.cumNetPnl;
    const dd = peak - point.cumNetPnl;
    if (dd > maxDrawdown) {
      maxDrawdown = dd;
      const base = initialBalance + peak;
      maxDrawdownPct = base > 0 ? dd / base : null;
    }
  }
  return { maxDrawdown, maxDrawdownPct, peak };
};
var mean = (values) => values.length === 0 ? null : values.reduce((total, v) => total + v, 0) / values.length;
var realizedR = (trade) => {
  const stop = trade.annotations?.stopLoss;
  if (stop === void 0 || trade.status === "open") return null;
  const riskPerUnit = Math.abs(trade.avgEntry - stop);
  if (riskPerUnit <= 0 || trade.quantity <= 0) return null;
  return trade.netPnl / (riskPerUnit * trade.quantity);
};
var computeMetrics = (trades, options = {}) => {
  const timeZone = options.timeZone ?? "UTC";
  const closed = trades.filter((t) => t.status !== "open");
  const wins = closed.filter((t) => t.status === "win");
  const losses = closed.filter((t) => t.status === "loss");
  const breakevens = closed.filter((t) => t.status === "breakeven");
  const grossProfit = wins.reduce((total, t) => total + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((total, t) => total + t.netPnl, 0));
  const days = dailyStats(closed, timeZone);
  const winningDays = days.filter((d) => d.netPnl > 0).length;
  const ordered = [...closed].sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt));
  let maxWinStreak = 0;
  let maxLossStreak = 0;
  let run = 0;
  for (const trade of ordered) {
    if (trade.status === "breakeven") continue;
    const direction = trade.status === "win" ? 1 : -1;
    run = Math.sign(run) === direction ? run + direction : direction;
    if (run > maxWinStreak) maxWinStreak = run;
    if (-run > maxLossStreak) maxLossStreak = -run;
  }
  const curve = equityCurve(closed);
  const dd = drawdown(curve, options.initialBalance ?? 0);
  const netPnl = closed.reduce((total, t) => total + t.netPnl, 0);
  const avgWin = mean(wins.map((t) => t.netPnl));
  const avgLoss = mean(losses.map((t) => Math.abs(t.netPnl)));
  const winRate = closed.length > 0 ? wins.length / closed.length : null;
  const dayProfits = days.filter((d) => d.netPnl > 0).map((d) => d.netPnl);
  const totalDayProfit = dayProfits.reduce((total, v) => total + v, 0);
  const rMultiples = trades.map((trade) => realizedR(trade)).filter((r) => r !== null);
  return {
    totalTrades: trades.length,
    closedTrades: closed.length,
    openTrades: trades.length - closed.length,
    wins: wins.length,
    losses: losses.length,
    breakevens: breakevens.length,
    netPnl,
    grossPnl: closed.reduce((total, t) => total + t.grossPnl, 0),
    fees: closed.reduce((total, t) => total + t.fees, 0),
    winRate,
    dayWinRate: days.length > 0 ? winningDays / days.length : null,
    tradingDays: days.length,
    profitFactor: closed.length === 0 ? null : grossLoss > 0 ? grossProfit / grossLoss : null,
    profitFactorIsInfinite: closed.length > 0 && grossLoss === 0 && grossProfit > 0,
    avgWin,
    avgLoss,
    avgWinLossRatio: avgWin !== null && avgLoss !== null && avgLoss > 0 ? avgWin / avgLoss : null,
    expectancy: closed.length > 0 ? netPnl / closed.length : null,
    largestWin: wins.length > 0 ? Math.max(...wins.map((t) => t.netPnl)) : 0,
    largestLoss: losses.length > 0 ? Math.min(...losses.map((t) => t.netPnl)) : 0,
    maxWinStreak,
    maxLossStreak,
    currentStreak: run,
    totalVolume: trades.reduce((total, t) => total + t.quantity, 0),
    avgDurationMs: mean(
      closed.map((t) => t.durationMs).filter((d) => d !== void 0)
    ),
    maxDrawdown: dd.maxDrawdown,
    maxDrawdownPct: dd.maxDrawdownPct,
    recoveryFactor: dd.maxDrawdown > 0 ? netPnl / dd.maxDrawdown : null,
    profitConcentration: totalDayProfit > 0 ? Math.max(...dayProfits) / totalDayProfit : null,
    avgRealizedR: mean(rMultiples),
    tradesWithRisk: rMultiples.length
  };
};
var DURATION_BUCKETS = [
  { key: "< 1m", maxMs: 6e4 },
  { key: "1-5m", maxMs: 3e5 },
  { key: "5-15m", maxMs: 9e5 },
  { key: "15-60m", maxMs: 36e5 },
  { key: "1-4h", maxMs: 144e5 },
  { key: "4-24h", maxMs: 864e5 },
  { key: "> 1d", maxMs: Number.POSITIVE_INFINITY }
];

// app/src/journalAdapter.js
function analyzeExecutions(fills, { initialBalance, timeZone = "America/New_York" } = {}) {
  if (!Array.isArray(fills) || !Number.isFinite(initialBalance) || initialBalance <= 0) throw new TypeError("invalid journal input");
  const ids = /* @__PURE__ */ new Set(), sequences = /* @__PURE__ */ new Set(), multipliers = /* @__PURE__ */ Object.create(null), instruments = /* @__PURE__ */ Object.create(null);
  let onlyAccount = null;
  const executions = fills.map((fill) => {
    const { id, accountId, instrumentId, symbol, contract, assetClass, side, quantity, price, fee, timestamp, sequence, pointValue } = fill || {};
    if (typeof id !== "string" || !id || typeof accountId !== "string" || !accountId || typeof instrumentId !== "string" || !instrumentId || typeof symbol !== "string" || !symbol || typeof contract !== "string" || !contract || !["futures", "forex", "crypto", "equity", "cfd", "other"].includes(assetClass) || !["buy", "sell"].includes(side) || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0 || !Number.isFinite(fee) || fee < 0 || !Number.isFinite(timestamp) || !Number.isSafeInteger(sequence) || sequence < 0 || !Number.isFinite(pointValue) || pointValue <= 0) throw new TypeError("invalid execution fact");
    if (onlyAccount !== null && accountId !== onlyAccount) throw new TypeError("journal input must contain one account");
    onlyAccount = accountId;
    const eventKey = `${accountId}\0${id}`, sequenceKey = `${accountId}\0${sequence}`;
    if (ids.has(eventKey) || sequences.has(sequenceKey)) throw new TypeError("duplicate execution identity");
    ids.add(eventKey);
    sequences.add(sequenceKey);
    const existing = instruments[instrumentId];
    if (existing && (existing.pointValue !== pointValue || existing.symbol !== symbol || existing.contract !== contract || existing.assetClass !== assetClass)) {
      throw new TypeError("instrument identity has conflicting specifications");
    }
    instruments[instrumentId] = { symbol, contract, assetClass, pointValue };
    multipliers[instrumentId] = pointValue;
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) throw new TypeError("invalid execution timestamp");
    return {
      id: `${String(sequence).padStart(16, "0")}:${id}`,
      accountId,
      symbol: instrumentId,
      side,
      quantity,
      price,
      fee,
      executedAt: date.toISOString(),
      assetClass,
      source: "manual"
    };
  });
  const trades = buildRoundTrips(executions, { method: "fifo", multipliers });
  const computed = computeMetrics(trades, { initialBalance, timeZone });
  const { avgRealizedR: _unverifiedR, tradesWithRisk: _unverifiedCount, ...metrics } = computed;
  return { trades, metrics, instruments };
}
export {
  analyzeExecutions
};
