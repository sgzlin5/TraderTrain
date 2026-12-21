import { createBadge, createButton, createDataTable, createEmpty, createNumberInput, createTabs, createToggleGroup } from './uiKit.js';
import { cancelOrderConfirmation, confirmOrder, requestOrderConfirmation, subscribeOrderDraft, updateOrderDraft } from './trade-ui.js';

const SIDES = [{ value: 'long', label: '买入', tone: 'up' }, { value: 'short', label: '卖出', tone: 'down' }];
const ORDER_TYPES = [{ value: 'market', label: '市价' }, { value: 'limit', label: '限价' },
  { value: 'stop', label: '止损单' }, { value: 'stopLimit', label: '止损限价' }];
const orderName = type => ORDER_TYPES.find(item => item.value === type)?.label || '限价';
const priceText = value => Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 8 }) : '—';
const pnlText = value => `${value > 0 ? '+' : ''}${Number(value || 0).toFixed(2)}`;

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function numberField(id, label, opts) {
  const el = node('label', 'trade-ticket-field');
  const caption = node('span', 'trade-ticket-label', label);
  const input = createNumberInput({ id, size: 'sm', fill: true, clamp: false, ...opts });
  el.append(caption, input.el);
  return { el, caption, input };
}

function readNumber(field) {
  const value = field.input.input.value.trim();
  return value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
}

function showNumber(field, value) {
  const next = value ?? 0;
  if (field.input.value !== next || readNumber(field) !== value) field.input.setValue(next);
}

function sideBadge(side) {
  return createBadge({ text: side === 'long' ? '多' : '空', variant: side === 'long' ? 'up' : 'down' }).el;
}

/** Vela UI order entry and account views, driven solely by the selected local account. */
export function mountTradeTicket(root, { readBar, getAccount, isBlocked, changeQty, closePosition, cancelAll, cancelOrder }) {
  let side = 'long', type = 'market', draft = null, account = null, snapshot = null, locked = true;
  const ticket = node('section', 'trade-ticket');
  const header = node('div', 'trade-ticket-header');
  const contract = node('strong', 'trade-ticket-symbol', '—');
  const mode = createBadge({ text: '模拟', variant: 'outline' });
  header.append(contract, mode.el);
  ticket.append(header);

  const direction = createToggleGroup({ items: SIDES, label: '下单方向', defaultValue: side, fill: true,
    onValueChange: value => {
      if (value === side) return;
      cancelOrderConfirmation();
      side = value;
      showNumber(stop, null); showNumber(target, null);
      refreshActions();
    } });
  direction.el.id = 'tradeTicketDirection';
  ticket.append(direction.el);
  const orderTypes = createToggleGroup({ items: ORDER_TYPES, label: '订单类型', defaultValue: type, fill: true,
    size: 'sm', onValueChange: value => {
      if (value === type) return;
      cancelOrderConfirmation();
      type = value;
      updateFields();
      refreshActions();
    } });
  orderTypes.el.id = 'tradeTicketTypes';
  ticket.append(orderTypes.el);

  const quantity = numberField('tradeTicketQty', '数量（手）', { value: 1, step: 1, steppers: true,
    onChange: value => applyQuantity(value) });
  const editablePrice = (id, label, placeholder, key) => numberField(id, label, {
    value: 0, emptyValue: 0, placeholder, step: 0.01, steppers: false,
    onChange: value => { if (draft) updateOrderDraft({ [key]: value === 0 ? null : value }); },
  });
  const entry = editablePrice('tradeTicketEntry', '入场价格', '当前价格', 'price');
  const limit = editablePrice('tradeTicketLimit', '限价', '同触发价', 'limit');
  const stop = editablePrice('tradeTicketStop', '止损（必填）', '自动预设', 'sl');
  const target = editablePrice('tradeTicketTarget', '止盈', '自动预设', 'tp');
  const entries = node('div', 'trade-ticket-fields');
  entries.append(quantity.el, entry.el, limit.el);
  const exits = node('div', 'trade-ticket-fields');
  exits.append(stop.el, target.el);
  ticket.append(entries, exits);

  const actions = node('div', 'trade-ticket-buttons');
  const submit = createButton({ text: '预览买入', variant: 'up', onClick: () => {
    if (!canAct()) return;
    if (draft) { confirmOrder(); return; }
    const qty = readNumber(quantity);
    if (!applyQuantity(qty)) return;
    const mark = readBar()?.close;
    const price = type === 'market' ? mark : readNumber(entry) ?? mark;
    const limitPrice = type === 'stopLimit' ? readNumber(limit) ?? price : null;
    const sl = readNumber(stop), tp = readNumber(target);
    if ((sl != null && sl <= 0) || (tp != null && tp <= 0)) {
      notice.textContent = '止盈止损价格必须大于零'; return;
    }
    requestOrderConfirmation({ side, type, price, limit: limitPrice, readBar,
      options: { sl, tp } });
  } });
  submit.el.id = 'tradeTicketSubmit';
  const cancel = createButton({ text: '取消', variant: 'outline', onClick: () => cancelOrderConfirmation() });
  cancel.el.id = 'tradeTicketCancel';
  actions.append(submit.el, cancel.el);
  const notice = node('p', 'trade-ticket-notice');
  notice.id = 'tradeTicketNotice'; notice.setAttribute('role', 'status');
  ticket.append(actions, notice);

  const ledger = node('section', 'trade-ticket-ledger');
  const tabs = createTabs({ variant: 'line', defaultValue: 'positions', items: [
    { value: 'positions', label: '持仓', count: 0 },
    { value: 'orders', label: '挂单', count: 0 },
    { value: 'trades', label: '成交', count: 0 },
  ] });
  tabs.el.id = 'tradeTicketTabs';
  const positions = node('div', 'trade-ticket-records');
  const orders = node('div', 'trade-ticket-records');
  const trades = node('div', 'trade-ticket-records');
  tabs.panel('positions', positions);
  tabs.panel('orders', orders);
  tabs.panel('trades', trades);
  ledger.append(tabs.el, positions, orders, trades);

  const positionEmpty = createEmpty({ title: '当前空仓' }).el;
  const positionInfo = node('div', 'trade-ticket-position');
  const positionHeading = node('div', 'trade-ticket-position-heading');
  const positionSide = createBadge({ text: '多', variant: 'up' });
  const positionEntry = node('strong');
  const positionPnl = node('b', 'trade-ticket-pnl');
  positionHeading.append(positionSide.el, positionEntry, positionPnl);
  const protection = node('div', 'trade-ticket-protection');
  const positionStop = node('span'), positionTarget = node('span');
  protection.append(positionStop, positionTarget);
  positionInfo.append(positionHeading, protection);
  positions.append(positionInfo, positionEmpty);

  const orderTable = createDataTable({ rowKey: order => String(order.id), columns: [
    { id: 'side', header: '方向', cell: order => sideBadge(order.side) },
    { id: 'type', header: '类型', cell: order => orderName(order.kind) },
    { id: 'price', header: '价格', align: 'end', cell: order => {
      const box = node('div', 'trade-ticket-order-price', order.kind === 'stopLimit'
        ? `${priceText(order.price)} → ${priceText(order.limit)}` : priceText(order.price));
      box.append(node('small', '', `SL ${priceText(order.sl)} · TP ${priceText(order.tp)}`));
      return box;
    } },
    { id: 'qty', header: '手', align: 'end', cell: order => String(order.qty) },
    { id: 'cancel', header: '', cell: order => {
      const button = createButton({ text: '撤', size: 'xs', variant: 'ghost', disabled: locked,
        onClick: () => { if (canAct()) cancelOrder(order.id); } }).el;
      button.setAttribute('aria-label', `撤销挂单 ${order.id}`);
      return button;
    } },
  ], empty: () => createEmpty({ title: '暂无挂单' }).el });
  orders.append(orderTable.el);

  const tradeTable = createDataTable({ rowKey: trade => String(trade.index), columns: [
    { id: 'side', header: '方向', cell: trade => sideBadge(trade.side) },
    { id: 'qty', header: '手', align: 'end', cell: trade => String(trade.qty) },
    { id: 'prices', header: '入场 / 出场', cell: trade => `${priceText(trade.entry)} / ${priceText(trade.exit)}` },
    { id: 'pnl', header: '盈亏', align: 'end', cell: trade => pnlText(trade.pnl), tone: trade => trade.pnl >= 0 ? 'profit' : 'loss' },
  ], empty: () => createEmpty({ title: '暂无成交' }).el });
  trades.append(tradeTable.el);

  const management = node('div', 'trade-ticket-buttons trade-ticket-management');
  const flat = createButton({ text: '平仓', variant: 'outline', size: 'sm', onClick: () => { if (canAct()) closePosition(); } });
  const cancelOrders = createButton({ text: '全部撤单', variant: 'outline', size: 'sm', onClick: () => { if (canAct()) cancelAll(); } });
  flat.el.id = 'tradeTicketFlat'; cancelOrders.el.id = 'tradeTicketCancelAll';
  management.append(flat.el, cancelOrders.el);
  ledger.prepend(management);
  root.replaceChildren(ticket, ledger);
  root.hidden = false;

  function accountLocked() {
    const sim = getAccount();
    return !sim || !!sim.readOnly || !!sim.suspended || (!!sim.exam && sim.exam.status !== 'active') || !!isBlocked();
  }

  function canAct() {
    if (accountLocked() || getAccount() !== account) {
      refreshState();
      notice.textContent = '账户暂时无法交易';
      return false;
    }
    return true;
  }

  function applyQuantity(value) {
    if (!canAct()) return false;
    const sim = getAccount();
    if (!sim || !Number.isFinite(value) || value <= 0) {
      notice.textContent = '请输入有效数量'; return false;
    }
    const result = value === sim.qty ? { ok: true } : changeQty(value);
    if (result?.ok === false) {
      notice.textContent = result.reason;
      showNumber(quantity, draft?.qty ?? sim.qty);
      return false;
    }
    if (draft) updateOrderDraft({ qty: sim.sizeFor(draft.price) });
    return true;
  }

  function updateFields() {
    entry.el.hidden = type === 'market' && !draft;
    entry.caption.textContent = type === 'market' ? '确认价格' : type === 'stop' || type === 'stopLimit' ? '触发价格' : '入场价格';
    limit.el.hidden = type !== 'stopLimit';
    target.input.input.placeholder = draft ? '可选，清空即取消' : '自动预设';
    entries.classList.toggle('trade-ticket-fields-single', type === 'market' && !draft);
  }

  function refreshActions() {
    submit.setText(`${draft ? '确认' : '预览'}${side === 'long' ? '买入' : '卖出'}`);
    submit.el.dataset.variant = side === 'long' ? 'up' : 'down';
    submit.setDisabled(locked || !!draft?.error);
    cancel.el.hidden = !draft;
    cancel.setDisabled(!draft);
    direction.el.inert = locked;
    orderTypes.el.inert = locked;
    for (const field of [quantity, entry, limit, stop, target]) {
      const disabled = locked || (field === entry && type === 'market');
      field.el.inert = disabled;
      field.input.input.disabled = disabled;
    }
    flat.setDisabled(locked || !snapshot?.pos);
    cancelOrders.setDisabled(locked || !(snapshot?.pendingOrders?.length ?? snapshot?.orders.some(order => !order.done)));
  }

  function refreshState() {
    const next = accountLocked();
    if (draft && (account?.readOnly || account?.suspended || (account?.exam && account.exam.status !== 'active'))) cancelOrderConfirmation();
    if (next === locked) return;
    locked = next;
    refreshActions();
    if (snapshot) orderTable.setRows((snapshot.pendingOrders ?? snapshot.orders.filter(order => !order.done)));
  }

  // A chart can replace several drafts in one turn. Coalesce programmatic selection
  // writes so Zag's asynchronous reports cannot be mistaken for user selections.
  let groupSyncQueued = false;
  function syncGroups() {
    if (groupSyncQueued) return;
    groupSyncQueued = true;
    globalThis.queueMicrotask(() => {
      groupSyncQueued = false;
      direction.setValue(side);
      orderTypes.setValue(type);
    });
  }

  subscribeOrderDraft(next => {
    const previous = draft;
    draft = next;
    if (next) {
      side = next.side; type = next.type;
      syncGroups();
      showNumber(quantity, next.qty);
      showNumber(entry, next.price); showNumber(limit, next.limit);
      showNumber(stop, next.sl); showNumber(target, next.tp);
      notice.textContent = [next.message, next.error].filter(Boolean).join('。');
    } else if (previous) {
      for (const field of [entry, limit, stop, target]) showNumber(field, null);
      showNumber(quantity, getAccount()?.qty ?? 1);
      notice.textContent = '';
    }
    notice.classList.toggle('trade-ticket-error', !!next?.error);
    updateFields(); refreshActions();
  });

  function updateFloating(snap) {
    positionPnl.textContent = pnlText(snap.floating);
    positionPnl.classList.toggle('pos', snap.floating > 0);
    positionPnl.classList.toggle('neg', snap.floating < 0);
  }

  function update(snap, { symbol, accountLabel } = {}) {
    const sim = getAccount();
    if (account !== sim || contract.textContent !== (symbol || '—')) {
      account = sim;
      if (draft) cancelOrderConfirmation();
      for (const field of [entry, limit, stop, target]) showNumber(field, null);
      notice.textContent = '';
    }
    snapshot = snap;
    locked = accountLocked();
    if (draft && (sim?.readOnly || sim?.suspended || (sim?.exam && sim.exam.status !== 'active'))) cancelOrderConfirmation();
    contract.textContent = symbol || '—';
    mode.setText(accountLabel || '模拟');
    quantity.caption.textContent = snap.futures || snap.exam ? '数量（手）' : '数量';
    if (!draft && document.activeElement !== quantity.input.input) showNumber(quantity, snap.qty);
    const activeOrders = (snap.pendingOrders ?? snap.orders.filter(order => !order.done));
    tabs.setCount('positions', snap.pos ? 1 : 0);
    tabs.setCount('orders', activeOrders.length);
    tabs.setCount('trades', snap.trades.length);
    positionInfo.hidden = !snap.pos;
    positionEmpty.hidden = !!snap.pos;
    if (snap.pos) {
      positionSide.setText(snap.pos.side === 'long' ? '多头' : '空头');
      positionSide.setVariant(snap.pos.side === 'long' ? 'up' : 'down');
      positionEntry.textContent = `${snap.pos.qty} 手 @ ${priceText(snap.pos.entry)}`;
      positionStop.textContent = `SL ${priceText(snap.pos.sl)}`;
      positionTarget.textContent = `TP ${priceText(snap.pos.tp)}`;
    }
    updateFloating(snap);
    orderTable.setRows(activeOrders);
    tradeTable.setRows(snap.trades.slice(-30).map((trade, index) => ({ ...trade, index: Math.max(0, snap.trades.length - 30) + index })).reverse());
    updateFields(); refreshActions();
  }

  updateFields(); refreshActions();
  return { update, updateFloating, refreshState };
}
