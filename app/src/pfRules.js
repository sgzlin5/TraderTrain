// Pure PF (prop-firm) rule kernel shared by manual replay and strategy backtests.
// Callers own account state, persistence and UI; this module only computes
// protection coverage and ordered price-path exit events.
const EPSILON = 1e-9;
const positive = value => Number.isFinite(value) && value > 0;
const integerQty = value => Number.isFinite(value) && value > 0 ? value : 0;

export function normalizePfSide(value) {
  if (value === 'long' || value === 1) return 1;
  if (value === 'short' || value === -1) return -1;
  return 0;
}

function normalizePosition(position, index) {
  const side = normalizePfSide(position?.side ?? position?.direction);
  const qty = integerQty(Number(position?.qty ?? position?.size));
  const entryPrice = Number(position?.entryPrice ?? position?.entry_price ?? position?.entry);
  if (!side || !Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(qty) || qty < 0)
    throw new Error('Invalid PF position');
  return {
    index,
    id: String(position?.id ?? position?.entry_id ?? index),
    side,
    qty,
    entryPrice,
    source: position
  };
}

function normalizeExitOrder(order, index) {
  if (!order || (order.status != null && order.status !== 'pending') ||
      (order.category != null && order.category !== 'exit')) return null;
  const fromEntry = order.from_entry ?? order.fromEntry ?? null;
  const requestedQty = positive(order.qty) ? order.qty : null;
  const requestedPercent = positive(order.qty_percent ?? order.qtyPercent) ? (order.qty_percent ?? order.qtyPercent) : null;
  const stop = positive(order.stop) ? order.stop : null;
  const loss = positive(order.loss) ? order.loss : null;
  const limit = positive(order.limit) ? order.limit : null;
  const profit = positive(order.profit) ? order.profit : null;
  if (!stop && !loss && !limit && !profit) return null;
  return {
    index,
    id: String(order.id ?? index),
    fromEntry: fromEntry == null ? null : String(fromEntry),
    requestedQty,
    requestedPercent,
    stop,
    loss,
    limit,
    profit
  };
}

function stopPriceFor(order, position, mintick, newEntry) {
  if (order.stop != null) {
    if (newEntry && (position.side > 0 ? order.stop >= position.entryPrice : order.stop <= position.entryPrice)) return null;
    return order.stop;
  }
  if (order.loss != null) return position.entryPrice - position.side * order.loss * mintick;
  return null;
}

function targetPriceFor(order, position, mintick) {
  if (order.limit != null) return order.limit;
  if (order.profit != null) return position.entryPrice + position.side * order.profit * mintick;
  return null;
}

/**
 * Reserve exit orders in declaration order against open position batches.
 * A first target/stop order consumes its requested quantity; later orders
 * cannot count the already-reserved quantity as additional protection.
 */
export function allocateExitOrders({ positions = [], orders = [], mintick = 1, newEntry = false } = {}) {
  const normalized = positions.map(normalizePosition);
  const remaining = normalized.map(position => position.qty);
  const allocations = [];
  const normalizedOrders = orders.map(normalizeExitOrder).filter(Boolean);
  for (const order of normalizedOrders) {
    const targets = order.fromEntry == null ? normalized : normalized.filter(position => position.id === order.fromEntry);
    if (!targets.length) continue;
    const targetIndexes = targets.map(position => position.index);
    const originalTargetQty = targets.reduce((sum, position) => sum + position.qty, 0);
    const totalTargetQty = targetIndexes.reduce((sum, index) => sum + remaining[index], 0);
    if (totalTargetQty <= EPSILON) continue;
    let requested = order.requestedQty != null ? order.requestedQty
      : order.requestedPercent != null ? originalTargetQty * order.requestedPercent / 100
        : totalTargetQty;
    if (!(requested > EPSILON)) continue;
    for (const index of targetIndexes) {
      if (requested <= EPSILON) break;
      const position = normalized[index];
      const qty = Math.min(requested, remaining[index]);
      if (qty <= EPSILON) continue;
      const stopPrice = stopPriceFor(order, position, mintick, newEntry);
      const targetPrice = targetPriceFor(order, position, mintick);
      allocations.push({
        orderIndex: order.index,
        orderId: order.id,
        positionIndex: index,
        positionId: position.id,
        qty,
        stopPrice,
        targetPrice,
        hasStop: stopPrice != null && Number.isFinite(stopPrice) && stopPrice > 0
      });
      remaining[index] -= qty;
      requested -= qty;
    }
  }
  const covered = normalized.map(() => 0);
  for (const allocation of allocations) {
    if (allocation.hasStop) covered[allocation.positionIndex] += allocation.qty;
  }
  const resultPositions = normalized.map((position, index) => ({
    ...position.source,
    index,
    id: position.id,
    side: position.side > 0 ? 'long' : 'short',
    qty: position.qty,
    entryPrice: position.entryPrice,
    coveredQty: covered[index],
    uncoveredQty: Math.max(0, position.qty - covered[index])
  }));
  return {
    positions: resultPositions,
    allocations,
    fullyCovered: resultPositions.every(position => position.uncoveredQty <= EPSILON),
    uncoveredQty: resultPositions.reduce((sum, position) => sum + position.uncoveredQty, 0)
  };
}

export function pathForCandle(candle, side) {
  const direction = normalizePfSide(side);
  if (!direction) return null;
  return direction > 0
    ? [candle.open, candle.low, candle.high, candle.close]
    : [candle.open, candle.high, candle.low, candle.close];
}

function eventPnl(position, price, qty, pointValue, feePerContract) {
  const gross = (price - position.entryPrice) * position.side * qty * pointValue;
  const fee = feePerContract * qty;
  return { gross, fee, net: gross - fee };
}

/**
 * Plan PF exits along the conservative minute path. The kernel returns only
 * events and final state; callers apply them to manual or strategy accounts.
 * `baseEquity` is equity including already realized P&L (and paid entry fees),
 * excluding floating P&L of the supplied positions.
 */
export function planPfBar({
  positions = [], orders = [], candle,
  baseEquity = 0, pointValue = 1, feePerContract = 0,
  floor = -Infinity, mintick = 1, deferTarget = false
} = {}) {
  if (!candle || !['open', 'high', 'low', 'close'].every(key => Number.isFinite(candle[key])))
    throw new Error('Invalid PF candle');
  if (!Number.isFinite(baseEquity) || !Number.isFinite(pointValue) || pointValue <= 0 ||
      !Number.isFinite(feePerContract) || feePerContract < 0) throw new Error('Invalid PF account inputs');
  const normalized = positions.map(normalizePosition);
  if (!normalized.length) {
    return { events: [], remainingPositions: [], realized: 0, finalEquity: baseEquity, status: 'active', failureReason: null };
  }
  const direction = normalized[0].side;
  if (normalized.some(position => position.side !== direction))
    throw new Error('PF path expects one net position direction');
  const allocations = allocateExitOrders({ positions, orders, mintick }).allocations.map(item => ({ ...item }));
  const remaining = new Map(normalized.map(position => [position.index, position.qty]));
  const events = [];
  let realized = 0;
  let status = 'active';
  let failureReason = null;
  const timestamp = Number.isFinite(candle.timestamp) ? candle.timestamp : null;

  const floatingAt = price => normalized.reduce((sum, position) => {
    const qty = remaining.get(position.index) || 0;
    return sum + (price - position.entryPrice) * position.side * qty * pointValue;
  }, 0);
  const equityAt = price => baseEquity + realized + floatingAt(price);
  const openPositions = () => normalized.filter(position => (remaining.get(position.index) || 0) > EPSILON);
  const closeQty = (position, qty, price, reason) => {
    const amount = Math.min(qty, remaining.get(position.index) || 0);
    if (amount <= EPSILON) return null;
    const pnl = eventPnl(position, price, amount, pointValue, feePerContract);
    remaining.set(position.index, (remaining.get(position.index) || 0) - amount);
    realized += pnl.net;
    const event = {
      type: reason === 'drawdown' ? 'liquidation' : 'exit',
      reason,
      positionId: position.id,
      positionIndex: position.index,
      qty: amount,
      price,
      gross: pnl.gross,
      fee: pnl.fee,
      pnl: pnl.net,
      time: timestamp
    };
    events.push(event);
    return event;
  };
  const liquidateRemaining = price => {
    for (const position of openPositions()) closeQty(position, remaining.get(position.index), price, 'drawdown');
    status = 'failed';
    failureReason = 'drawdown';
  };

  // Opening gap: the account may already be below its floor before any exit.
  if (Number.isFinite(floor) && equityAt(candle.open) <= floor) {
    liquidateRemaining(candle.open);
    return {
      events,
      remainingPositions: openPositions().map(position => ({ ...position.source, id: position.id, side: direction > 0 ? 'long' : 'short',
        qty: remaining.get(position.index), entryPrice: position.entryPrice })),
      realized, finalEquity: equityAt(candle.close), status, failureReason
    };
  }

  const adverse = direction > 0 ? candle.low : candle.high;
  const favorable = direction > 0 ? candle.high : candle.low;
  let currentPrice = candle.open;

  const floorCrossingPrice = extreme => {
    if (!Number.isFinite(floor) || status !== 'active' || !openPositions().length) return null;
    const startEquity = equityAt(currentPrice), endEquity = equityAt(extreme);
    if (startEquity <= floor || endEquity > floor) return null;
    const slope = normalized.reduce((sum, position) =>
      sum + position.side * (remaining.get(position.index) || 0) * pointValue, 0);
    if (!Number.isFinite(slope) || Math.abs(slope) < EPSILON) return null;
    const raw = currentPrice + (floor - startEquity) / slope;
    let crossing = Math.min(Math.max(raw, Math.min(currentPrice, extreme)), Math.max(currentPrice, extreme));
    if (Number.isFinite(mintick) && mintick > 0) {
      crossing = direction > 0 ? Math.floor(crossing / mintick) * mintick : Math.ceil(crossing / mintick) * mintick;
      crossing = Math.min(Math.max(crossing, Math.min(currentPrice, extreme)), Math.max(currentPrice, extreme));
    }
    return crossing;
  };

  const activeStop = () => {
    let chosen = null;
    for (const allocation of allocations) {
      if (!allocation.hasStop || !(remaining.get(allocation.positionIndex) > EPSILON)) continue;
      const position = normalized[allocation.positionIndex];
      if (!position) continue;
      const stop = allocation.stopPrice;
      if (direction > 0) {
        if (stop < adverse) continue;
        const trigger = stop >= candle.open ? candle.open : stop;
        if (!chosen || trigger > chosen.trigger ||
            trigger === chosen.trigger && allocation.orderIndex < chosen.allocation.orderIndex) {
          chosen = { allocation, trigger, fill: Math.min(stop, candle.open) };
        }
      } else {
        if (stop > adverse) continue;
        const trigger = stop <= candle.open ? candle.open : stop;
        if (!chosen || trigger < chosen.trigger ||
            trigger === chosen.trigger && allocation.orderIndex < chosen.allocation.orderIndex) {
          chosen = { allocation, trigger, fill: Math.max(stop, candle.open) };
        }
      }
    }
    return chosen;
  };

  // Adverse leg: opening gap, reachable stops and floor crossing are handled
  // in the order they can be reached. This is where partial stops differ from
  // treating the whole position at the single worst stop price.
  while (status === 'active' && openPositions().length) {
    const stop = activeStop();
    const crossing = floorCrossingPrice(adverse);
    if (!stop && crossing == null) break;
    if (stop && (crossing == null || (direction > 0 ? stop.trigger >= crossing : stop.trigger <= crossing))) {
      const allocation = stop.allocation;
      const position = normalized[allocation.positionIndex];
      closeQty(position, allocation.qty, stop.fill, 'stop');
      allocations.splice(allocations.indexOf(allocation), 1);
      currentPrice = stop.trigger;
      if (Number.isFinite(floor) && equityAt(currentPrice) <= floor) {
        liquidateRemaining(currentPrice);
        break;
      }
      continue;
    }
    liquidateRemaining(crossing);
    break;
  }

  // Favorable leg: conservative stop handling already happened above, so only
  // targets reachable after the adverse extreme remain. Intrabar entries defer
  // targets until the next bar, matching manual replay.
  if (status === 'active' && !deferTarget) {
    const targetAllocations = allocations.filter(allocation => {
      if (!(remaining.get(allocation.positionIndex) > EPSILON) || allocation.targetPrice == null) return false;
      return direction > 0 ? allocation.targetPrice <= favorable : allocation.targetPrice >= favorable;
    }).sort((a, b) => direction > 0
      ? a.targetPrice - b.targetPrice || a.orderIndex - b.orderIndex
      : b.targetPrice - a.targetPrice || a.orderIndex - b.orderIndex);
    for (const allocation of targetAllocations) {
      if (status !== 'active') break;
      const position = normalized[allocation.positionIndex];
      if (!(remaining.get(allocation.positionIndex) > EPSILON)) continue;
      closeQty(position, allocation.qty, allocation.targetPrice, 'target');
      allocations.splice(allocations.indexOf(allocation), 1);
      if (Number.isFinite(floor) && equityAt(candle.close) <= floor) {
        liquidateRemaining(candle.close);
        break;
      }
    }
  }

  const finalRemaining = openPositions().map(position => ({
    ...position.source,
    id: position.id,
    side: direction > 0 ? 'long' : 'short',
    qty: remaining.get(position.index),
    entryPrice: position.entryPrice
  }));
  return {
    events,
    remainingPositions: finalRemaining,
    realized,
    finalEquity: equityAt(candle.close),
    status,
    failureReason
  };
}
