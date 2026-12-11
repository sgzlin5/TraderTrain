// Convert complete simulator fill facts into the Journal Core's analysis model.
// Legacy round-trip summaries are deliberately not accepted as execution facts.
import { buildRoundTrips, computeMetrics } from '@luxalgo/journal-core';

export function analyzeExecutions(fills, { initialBalance, timeZone = 'America/New_York' } = {}) {
  if (!Array.isArray(fills) || !Number.isFinite(initialBalance) || initialBalance <= 0) throw new TypeError('invalid journal input');
  const ids = new Set(), sequences = new Set(), multipliers = Object.create(null), instruments = Object.create(null);
  let onlyAccount = null;
  const executions = fills.map(fill => {
    const { id, accountId, instrumentId, symbol, contract, assetClass, side, quantity, price, fee, timestamp, sequence, pointValue } = fill || {};
    if (typeof id !== 'string' || !id || typeof accountId !== 'string' || !accountId ||
        typeof instrumentId !== 'string' || !instrumentId || typeof symbol !== 'string' || !symbol ||
        typeof contract !== 'string' || !contract || !['futures', 'forex', 'crypto', 'equity', 'cfd', 'other'].includes(assetClass) || !['buy', 'sell'].includes(side) ||
        !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0 ||
        !Number.isFinite(fee) || fee < 0 || !Number.isFinite(timestamp) || !Number.isSafeInteger(sequence) || sequence < 0 ||
        !Number.isFinite(pointValue) || pointValue <= 0) throw new TypeError('invalid execution fact');
    if (onlyAccount !== null && accountId !== onlyAccount) throw new TypeError('journal input must contain one account');
    onlyAccount = accountId;
    const eventKey = `${accountId}\u0000${id}`, sequenceKey = `${accountId}\u0000${sequence}`;
    if (ids.has(eventKey) || sequences.has(sequenceKey)) throw new TypeError('duplicate execution identity');
    ids.add(eventKey); sequences.add(sequenceKey);
    const existing = instruments[instrumentId];
    if (existing && (existing.pointValue !== pointValue || existing.symbol !== symbol || existing.contract !== contract || existing.assetClass !== assetClass)) {
      throw new TypeError('instrument identity has conflicting specifications');
    }
    instruments[instrumentId] = { symbol, contract, assetClass, pointValue };
    multipliers[instrumentId] = pointValue;
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) throw new TypeError('invalid execution timestamp');
    return { id: `${String(sequence).padStart(16, '0')}:${id}`, accountId, symbol: instrumentId, side, quantity,
      price, fee, executedAt: date.toISOString(), assetClass, source: 'manual' };
  });
  const trades = buildRoundTrips(executions, { method: 'fifo', multipliers });
  const computed = computeMetrics(trades, { initialBalance, timeZone });
  // Journal Core 0.1.0's futures R does not include the contract multiplier.
  // Leave R unavailable here; it must come from our immutable initial-risk data.
  const { avgRealizedR: _unverifiedR, tradesWithRisk: _unverifiedCount, ...metrics } = computed;
  return { trades, metrics, instruments };
}
