/**
 * 交易台外壳（复刻原型 dashboard）
 * 只管外壳行为：区间条、时钟、品种入口、快捷键入口。
 * 布局本身在 styles.css 的 `body.desk` 段，去掉 body 上的 desk 类即可回到旧界面。
 */

import { escapeHtml } from './html.js';
import { t as tr } from './i18n.js';

export function initDesk({ state, $, logErr = () => {}, closeActiveTab = null }) {
  // 品牌区：＋ 新增图表、? 快捷键
  $('wsPlus')?.addEventListener('click', () => $('tabNew')?.click());
  $('wsHelp')?.addEventListener('click', () => {
    const help = $('helpPanel');
    if (help) help.hidden = !help.hidden;
  });

  // 品种：点 tab / 搜索框 → 弹出标的菜单（本地已导入的档案），菜单底部还有「导入/管理数据」
  const openPicker = (anchor) => {
    let menu = $('wsSymMenu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'wsSymMenu';
      menu.className = 'ctx-menu cell-sym';
      menu.hidden = true;
      document.body.appendChild(menu);
    }
    const list = state.profiles || [];
    const curId = state.profile?.id || state.workspace?.cells?.[0]?.profile?.id || '';
    menu.innerHTML = `<div class="mi-head">${escapeHtml(tr('desk.chooseSymbol'))}</div>` + (list.length
      ? list.map(p => `<button class="mi" data-prof="${escapeHtml(p.id)}" ${p.id === curId ? 'data-on="1"' : ''}>
          <span class="nm">${escapeHtml(p.symbol)}</span><span class="sub">${escapeHtml(p.id)} · ${escapeHtml(tr('desk.bars', { n: p.bars?.toLocaleString?.() ?? p.bars }))}</span></button>`).join('')
      : `<div class="mi-empty">${escapeHtml(tr('desk.noProfiles'))}</div>`)
      + `<button class="mi" data-act="data"><span class="nm">${escapeHtml(tr('desk.importManage'))}</span></button>`;
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.round(r.left)}px`;
    menu.style.top = `${Math.round(r.bottom + 4)}px`;
    menu.hidden = false;
    menu.querySelectorAll('[data-prof]').forEach(b => {
      b.onclick = async (e) => {
        e.stopPropagation();
        menu.hidden = true;
        await window.__TT_PICK_PROFILE__?.(b.dataset.prof);
      };
    });
    menu.querySelector('[data-act="data"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.hidden = true;
      $('btnData')?.click();
    });
    const close = (e) => {
      if (menu.contains(e.target)) return;
      menu.hidden = true;
      document.removeEventListener('mousedown', close, true);
    };
    setTimeout(() => document.addEventListener('mousedown', close, true), 0);
  };
  for (const id of ['wsTab', 'wsSearch']) {
    $(id)?.addEventListener('click', (e) => { e.stopPropagation(); openPicker($(id)); });
  }
  // 顶栏标签的 ✕ 是关闭当前图表（最后一个图表则返回首页），不是切换品种
  $('wsTabX')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (typeof closeActiveTab === 'function') await closeActiveTab();
  });

  // 品种名跟随当前档案
  const name = $('wsSearchName');
  if (name) {
    let last = state.profile?.symbol || '';
    if (last) name.textContent = last;
    setInterval(() => {
      const sym = state.profile?.symbol;
      if (sym && sym !== last) { last = sym; name.textContent = sym; }
    }, 600);
  }

  // 显示区间：1D/7D/1M/3M/6M/1Y/5Y/全部
  const ranges = $('wsRanges');
  ranges?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-days]');
    if (!btn) return;
    [...ranges.children].forEach(b => b.classList.toggle('on', b === btn));
    const chart = state.app?.chart;
    if (!chart?.setVisibleRange) return;
    const days = Number(btn.dataset.days) || 0;
    try {
      const cur = chart.getVisibleRange?.() || {};
      const lastBar = state.app?.lastBar?.()?.timestamp ?? null;
      const to = cur.to ?? cur.toTimestamp ?? lastBar;
      if (!Number.isFinite(to)) return;
      const from = days ? to - days * 86400000 : (state.profile?.first ?? to - 365 * 86400000);
      chart.setVisibleRange({ ...cur, from, to });
    } catch (error) {
      logErr('desk:range', error);
    }
  });

  // 只有一张图时不占一行：多图（TAB）才显示 tab 条
  const tabBar = $('tabBar'), tabList = $('tabList');
  if (tabBar && tabList) {
    const sync = () => { tabBar.hidden = tabList.children.length <= 1; };
    sync();
    new MutationObserver(sync).observe(tabList, { childList: true });
  }

  // 时钟：UTC+8
  const clock = $('wsClock');
  if (clock) {
    const tick = () => {
      const d = new Date(Date.now() + 8 * 3600e3);
      clock.textContent = d.toISOString().slice(11, 19);
    };
    tick();
    setInterval(tick, 1000);
  }
}
