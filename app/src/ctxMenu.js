// 图表右键菜单（一级 + 二级）—— 第 7 批 7m 从 main.js 搬出，正文一行未改。
// 只搬「菜单本身」：开合、二级贴边展开、交易行价格与置灰。
// 菜单里的每一条动作仍由 main.js / btUi.js 的既有接线负责；
// placeAt 是到处在用的浮层夹边工具，留在 main.js 注入。

import { priceUnderPointer, tradeMenuState } from './trade-ui.js';

let $ = (id) => document.getElementById(id);
let placeAt = (el) => el;

export function initCtxMenu(deps) {
  if (deps.$) $ = deps.$;
  if (deps.placeAt) placeAt = deps.placeAt;
}

function closeSubs() {
  $('layoutPanel').hidden = true;
  $('copyDrawPanel').hidden = true;
  document.querySelectorAll('#ctxMenu .mi.on').forEach(el => el.classList.remove('on'));
}

function closeCtx() {
  $('ctxMenu').hidden = true;
  closeSubs();
}

function openCtx(x, y) {
  closeSubs();
  refreshCtxTrade(x, y);
  placeAt($('ctxMenu'), x, y);
}

/** 菜单里的交易行：价格跟随右键落点，无持仓/挂单时相应项置灰 */
function refreshCtxTrade() {
  const menu = $('ctxMenu');
  if (!menu) return;
  try {
    const p = priceUnderPointer();
    const st = tradeMenuState();
    const txt = p == null ? '' : ' @ ' + p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    menu.querySelectorAll('[data-px]').forEach((el) => { el.textContent = txt; });
    menu.dataset.price = p == null ? '' : String(p);
    const setDis = (act, dis) => { const b = menu.querySelector(`[data-act="${act}"]`); if (b) b.disabled = !!dis; };
    setDis('limit-buy', !st.hasSim || p == null);
    setDis('limit-sell', !st.hasSim || p == null);
    setDis('set-sl', !st.hasTrade || p == null);
    setDis('set-tp', !st.hasTrade || p == null);
    setDis('flat', !st.hasPos);
    setDis('cancel-orders', !st.pending);
  } catch (e) { console.warn('[ctx:trade]', e?.message); }
}

/** 二级菜单贴着对应的一级条目展开（右侧优先，放不下翻到左侧） */
function openSub(id, itemEl) {
  closeSubs();
  itemEl.classList.add('on');
  const el = $(id);
  el.hidden = false;
  const ir = itemEl.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  const menuR = $('ctxMenu').getBoundingClientRect();
  // 贴着「菜单」外沿展开，而不是贴着条目内沿（否则会压住一级菜单）
  let left = menuR.right + 2;
  if (left + er.width > window.innerWidth - 8) left = menuR.left - er.width - 2;
  const top = Math.min(Math.max(8, ir.top - 6), Math.max(8, window.innerHeight - er.height - 8));
  el.style.left = Math.max(8, left) + 'px';
  el.style.top = top + 'px';
}

export { closeSubs, closeCtx, openCtx, refreshCtxTrade, openSub };
