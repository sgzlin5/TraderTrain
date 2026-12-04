// M24 验收：SMC / ICT 指标（FVG·IFVG / 聪明钱概念 / ICT 杀区 / 波段与中期结构）
import { SMC_INDS, bucket, HOUR } from './smc.js';

export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  try {
    for (let i = 0; i < 80 && !window.__UI_READY__; i++) await wait(100);
    const chart = state.app?.chart;
    if (!chart) throw new Error('应用未就绪');

    // 干净起点
    for (const i of chart.getIndicators() || []) { try { chart.removeIndicator({ name: i.name }); } catch {} }
    await wait(300);

    const names = ['SMC_FVG', 'SMC_MST', 'SMC_ICT', 'SMC_HTF'];
    log('registered', names.filter(n => (chart.getSupportedIndicators() || []).includes(n)));

    // 指标库 SMC 分类
    if (document.getElementById('indicatorPanel').hidden) document.getElementById('btnIndicator').click();
    await wait(700);
    document.querySelector('#indCats [data-cat="smc"]').click();
    await wait(600);
    const rows = [...document.querySelectorAll('#indList .ind-item')].map(r => ({
      name: r.querySelector('[data-add]')?.dataset.add,
      title: r.querySelector('.nm b')?.textContent,
      desc: r.querySelector('.nm small')?.textContent
    }));
    log('rows', rows);

    // 逐个添加
    for (const n of names) {
      const b = document.querySelector(`#indList [data-add="${n}"]`);
      if (b) b.click();
      await wait(900);
    }
    const onChart = (chart.getIndicators() || []).map(i => i.name);
    log('onChart', onChart);

    // calc 真的算出了东西 —— SMC 现在由 native 实例直接 emit 原语，判据看 inspect 的框/线/标签数
    // （旧口径读 ind.result.__smc，只在 host 自绘层方案下成立）
    const primsOf = (type) => {
      let n = 0;
      try {
        for (const ind of chart.inspect?.()?.indicators || []) {
          if (ind.nativeType !== type) continue;
          n += Number(ind.boxes || 0) + Number(ind.lines || 0) + Number(ind.labels || 0);
        }
      } catch {}
      return n;
    };
    const prims = {};
    for (const n of names) prims[n] = primsOf('TT_' + n);
    log('prims', prims);
    // HTF 默认按 1H 聚合、左右各 3 根确认摆动点。短窗口（不足 7 个小时桶）
    // 必然没有结构原语；不要把「无信号」误报为渲染失败。用图表实际 feed 镜像核算。
    const htfBars = (state.app.feed?.mirror || []).map(b => ({ ...b, timestamp: b.time }));
    const htfPayload = SMC_INDS.find(i => i.name === 'SMC_HTF').calc(htfBars, { calcParams: [1] }).__smc;
    const htfExpected = (htfPayload.swings?.length || 0) + (htfPayload.events?.length || 0);
    log('htfData', { bars: htfBars.length, hours: bucket(htfBars, HOUR).length, expectedSignals: htfExpected });

    // 图例：中文名 + 不能出现占位 figure 的 n/a
    document.getElementById('closeIndicator').click();
    await wait(600);
    const legend = [...document.querySelectorAll('#chartLegend .lg-item')].map(e => e.textContent.replace(/\s+/g, ' ').trim());
    log('legend', legend);

    // 移除一个（HTF 要先重采样 1 小时结构，摘除是异步的，给足时间）
    try { chart.removeIndicator({ name: 'SMC_HTF' }); } catch {}
    for (let i = 0; i < 25 && (chart.getIndicators() || []).some(x => x.name === 'SMC_HTF'); i++) await wait(120);
    log('afterRemove', (chart.getIndicators() || []).map(i => i.name));

    // 收尾：清空，别把用户图弄脏
    for (const i of chart.getIndicators() || []) { try { chart.removeIndicator({ name: i.name }); } catch {} }

    const titles = rows.map(r => r.title || '');
    const has = (frag) => titles.some(t => t.includes(frag));
    // 四个层指标（FVG/MST/ICT/HTF）是验收面；SMC_DASH 已从 vela 版本删除（#28 守下线）
    const CORE = ['SMC_FVG', 'SMC_MST', 'SMC_ICT', 'SMC_HTF'];
    R.pass = (
      CORE.every(n => R.checks.registered.includes(n))
      && CORE.every(n => onChart.includes(n))
      && has('FVG / IFVG') && has('聪明钱概念')
      && has('ICT 杀区工具箱') && has('波段 & 中期结构')
      && rows.length === onChart.length
      && legend.length === onChart.length
      && legend.every(t => !t.includes('n/a') && !t.startsWith('SMC_'))
      && CORE.filter(n => n !== 'SMC_HTF').every(n => prims[n] > 0)
      && htfBars.length > 0
      && (htfExpected > 0 ? prims.SMC_HTF > 0 : prims.SMC_HTF === 0)
      && !R.checks.afterRemove.includes('SMC_HTF')
      && R.checks.afterRemove.length === onChart.length - 1
    );
  } catch (err) {
    R.errors.push(String((err && err.stack) || err));
    R.pass = false;
  } finally {
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
