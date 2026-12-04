// M11 验收：回放随机起点
import { getProfiles } from './db.js';

export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const previous = state.profile;
  const previousCellId = state.app?.profile?.id;
  let switched = false;

  try {
    for (let i = 0; i < 80 && !window.__UI_READY__; i++) await wait(150);
    if (!window.__UI_READY__ || !window.__TT_LOAD_PROFILE__) throw new Error('图表加载入口未就绪');
    if (window.__APP_READY__) await window.__APP_READY__;
    // 每个页面重新 boot；不要依赖上一个用例导入后留下的内存 profiles 列表。
    state.profiles = await getProfiles();
    const fixture = state.profiles.find(p => p.id === 'XAUUSD-1m');
    if (!fixture) throw new Error('缺少 XAUUSD-1m 完整数据档案（先运行 #1 导入）');
    if (!(fixture.last - fixture.first > 2 * 86400000)) throw new Error('随机测试档案区间不足两天');
    if (state.profile?.id !== fixture.id || state.app?.profile?.id !== fixture.id) {
      await window.__TT_LOAD_PROFILE__(fixture);
      switched = true;
      if (window.__APP_READY__) await window.__APP_READY__;
    }
    // 保存的多图布局可以覆盖全局 profile；随机按钮看全局区间，图表必须是同一档案。
    if (state.app?.profile?.id !== fixture.id) {
      await state.workspace.setCellSymbol(state.workspace.activeIndex, fixture);
      switched = true;
    }
    const app = state.app;
    if (state.profile?.id !== fixture.id || app?.profile?.id !== fixture.id)
      throw new Error('随机测试未挂载完整档案');
    await app.waitLoaded();
    const rp = state.replay;
    const prof = app.profile;
    const btn = document.getElementById('randomStart');
    const input = document.getElementById('startAt');

    // 等启动收尾（快照恢复可能还在跑 setStart，抢第一下会白点）
    await wait(1200);
    const hiBound = Math.max(prof.last, state.profile?.live?.last || 0);   // 有实时段时上界要跟着延长
    const picks = [];
    for (let i = 0; i < 4; i++) {
      btn.click();
      await wait(900);
      const cursor = rp.cursor;
      const lb = app.lastBar();   // [vela] 回放中封顶在游标
      picks.push({
        cursor,
        inRange: cursor >= prof.first && cursor <= hiBound,
        windowEnd: lb ? lb.timestamp : null,
        bars: app.bars.length,
        input: input.value,
        cursorInfo: document.getElementById('cursorInfo').textContent
      });
    }

    const distinct = new Set(picks.map(p => p.cursor)).size;
    // 游标是「时间」，末根本是「对齐后的开盘时间」：末根必须 ≤ 游标，且落后不到一根。
    // 原来写成 `windowEnd === cursor`，只要游标落在两根之间（04:16 这种）就一定假红。
    const { periodSpanMs } = await import('./aggregate.js');
    const span = periodSpanMs(app.periodKey || '5m');
    const allEndOk = picks.every(p => p.windowEnd != null && p.windowEnd <= p.cursor && p.cursor - p.windowEnd < span);
    const allInRange = picks.every(p => p.inRange);
    const allBars = picks.every(p => p.bars > 100);
    const allInput = picks.every(p => p.input && p.input.length >= 16);
    const statusText = document.getElementById('status').textContent;

    log('randomStart', { picks, distinct, allEndOk, allInRange, allBars, allInput });
    log('status', statusText.slice(0, 120));

    R.pass = distinct >= 3 && allEndOk && allInRange && allBars && allInput
      && /随机起点/.test(statusText);
  } catch (err) {
    R.errors.push(String(err && err.message || err));
    R.pass = false;
  } finally {
    if (switched && previous) {
      try {
        const saved = state.profiles.find(p => p.id === previous.id);
        if (!saved) throw new Error(`无法恢复档案 ${previous.id}`);
        if (state.profile?.id !== saved.id) await window.__TT_LOAD_PROFILE__(saved);
        if (previousCellId && state.app?.profile?.id !== previousCellId) {
          const cellProfile = state.profiles.find(p => p.id === previousCellId);
          if (!cellProfile) throw new Error(`无法恢复图表档案 ${previousCellId}`);
          await state.workspace.setCellSymbol(state.workspace.activeIndex, cellProfile);
        }
        if (state.profile?.id !== previous.id || (previousCellId && state.app?.profile?.id !== previousCellId))
          throw new Error('档案恢复后身份不匹配');
      } catch (e) { R.errors.push(`恢复原档案失败: ${e.message}`); R.pass = false; }
    }
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
