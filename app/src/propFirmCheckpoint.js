// A minute can update existing pending orders and append closed trades. It
// cannot place new orders or change previously completed history.
export function pendingOrderIndices(orders = []) {
  const indices = [];
  for (let i = 0; i < orders.length; i++) if (!orders[i].done) indices.push(i);
  return indices;
}

export function splitCheckpoint(previous, checkpoint) {
  const account = checkpoint?.account;
  const indices = checkpoint?.orderIndices;
  if (!Array.isArray(account?.orders) || !Array.isArray(account.trades) ||
      !Array.isArray(indices) || indices.length !== account.orders.length) throw new Error('Invalid exam checkpoint');
  const pending = [], completed = [], retained = [];
  let last = -1;
  for (let i = 0; i < indices.length; i++) {
    const index = indices[i], order = account.orders[i];
    if (!Number.isInteger(index) || index <= last || index >= previous.length ||
        !order || order.id !== previous[index]?.id) throw new Error('Invalid exam checkpoint order');
    last = index;
    if (order.done) completed.push({ index, order });
    else { pending.push(order); retained.push(index); }
  }
  return { pending, completed, retained };
}

function mergeAccount(account, checkpoint, activeIndices, mutateOrders) {
  const before = activeIndices.map(i => account.orders[i]);
  const { retained } = splitCheckpoint(before, checkpoint);
  const updates = checkpoint.account.orders;
  const indices = checkpoint.orderIndices;
  let orders = account.orders, pendingIndices = activeIndices;
  if (activeIndices.length) {
    if (indices.length === activeIndices.length) {
      if (!mutateOrders) orders = orders.slice();
      for (let i = 0; i < updates.length; i++) orders[activeIndices[i]] = updates[i];
      pendingIndices = retained.map(i => activeIndices[i]);
    } else {
      // Settlement can drop pending orders. Keep completed records at their
      // original relative position and rebuild the index only on removal.
      const replacements = new Map(indices.map((index, i) => [activeIndices[index], updates[i]]));
      const active = new Set(activeIndices);
      orders = [];
      pendingIndices = [];
      for (let i = 0; i < account.orders.length; i++) {
        const order = active.has(i) ? replacements.get(i) : account.orders[i];
        if (!order) continue;
        if (!order.done) pendingIndices.push(orders.length);
        orders.push(order);
      }
    }
  }
  const trades = checkpoint.account.trades.length ? account.trades.concat(checkpoint.account.trades) : account.trades;
  return { account: { ...checkpoint.account, orders, trades }, pendingIndices };
}

/** Merge a committed minute into an in-memory logical record. Unchanged
 * history keeps its existing array, and modified orders retain placement order. */
export function mergeCheckpoint(account, checkpoint, activeIndices) {
  return mergeAccount(account, checkpoint, activeIndices, false);
}

/** Same merge for the writer's owned logical record: update active slots in
 * place instead of copying the whole completed-order history on quiet bars. */
export function applyCheckpointAccount(account, checkpoint, activeIndices) {
  return mergeAccount(account, checkpoint, activeIndices, true);
}
