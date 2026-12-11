/**
 * 交易台外壳（复刻原型 dashboard）
 * 只管外壳行为：区间条、时钟、品种入口、快捷键入口。
 * 布局本身在 styles.css 的 `body.desk` 段，去掉 body 上的 desk 类即可回到旧界面。
 */

export function initDesk({ state, $, logErr = () => {} }) {
  // 品牌区：＋ 新增图表、? 快捷键
  $('wsPlus')?.addEventListener('click', () => $('tabNew')?.click());
  $('wsHelp')?.addEventListener('click', () => {
    const help = $('helpPanel');
    if (help) help.hidden = !help.hidden;
  });

  // 品种：点 tab 或搜索框都打开数据面板（品种/档案都在这）
  for (const id of ['wsTabX', 'wsSearch']) {
    $(id)?.addEventListener('click', () => $('btnData')?.click());
  }

  // 品种名跟随当前档案
  const name = $('wsSearchName');
  if (name) {
    let last = '';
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
