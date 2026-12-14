// M27 验收：Pine 指标用“保存的脚本名”当指标名；刷新后仍能认出并打开参数
export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const NAME = 'Candle 2 Closure [LuxAlgo]';
  const SRC = [
    '//@version=5',
    `indicator("${NAME}", overlay=true)`,
    'len = input.int(14, title="周期", minval=1, maxval=200)',
    'show = input.bool(true, title="显示")',
    'src = input.source(close, title="价格源")',
    'basis = ta.sma(src, len)',
    'plot(basis, "basis")',
    'plot(basis * 1.001, "upper")'
  ].join('\n');

  try {
    for (let i = 0; i < 80 && !window.__UI_READY__; i++) await wait(100);
    const chart = state.app?.chart;
    if (!chart) throw new Error('应用未就绪');
    const cell = state.workspace.active;
    const { pine } = cell;
    const { libSave, libRemove, loadPineApplied } = await import('./pine.js');
    const { persistApplied, restoreCellPine, refreshPine } = await import('./pineUi.js');
    await pine.restoration;
    await pine.clear();
    const entry = { id: 'T27' + Date.now().toString(36), name: NAME, src: SRC, inputs: {}, lineStyles: [] };
    await libSave(entry);
    const r = await pine.apply(entry);
    await persistApplied(pine);
    log('applied', { ok: r.ok, names: r.names });
    await wait(900);

    const ind = chart.getIndicators().find(i => /^PINE_/.test(i.name));
    log('shortName', ind?.shortName);
    log('stored', (await loadPineApplied([], pine.storageKey)).find(item => item.id === entry.id));

    // 图例显示脚本名
    document.getElementById('btnIndicator').click();
    await wait(700);
    document.getElementById('closeIndicator').click();
    await wait(600);
    log('legend', [...document.querySelectorAll('#chartLegend .lg-item')].map(e => e.textContent.replace(/\s+/g, ' ').trim()));

    // 清掉运行时实例，再从此格的存档恢复。
    await pine.clear();
    pine.restoration = null;
    await restoreCellPine(cell);
    await refreshPine();
    document.getElementById('btnIndicator').click();
    document.getElementById('closeIndicator').click();
    document.querySelector(`#chartLegend [data-cfg="${ind.name}"]`).click();
    await wait(1300);
    log('afterSimulatedReload', {
      head: document.getElementById('indSetHead').textContent,
      pineBox: !document.getElementById('indSetPineBox').hidden
        && getComputedStyle(document.getElementById('indSetPineBox')).display !== 'none',
      inputs: [...document.querySelectorAll('#indSetInputs [data-piname]')].map(el => el.dataset.piname),
      lines: [...document.querySelectorAll('#indSetLines .ind-set-line')].map(x => x.querySelector('.sep')?.textContent)
    });
    document.getElementById('indSetCancel').click();
    await wait(300);

    // 收尾
    await pine.remove(entry.id);
    await persistApplied(pine);
    await libRemove(entry.id);

    R.pass = (
      r.ok === true && r.names.length === 2
      && R.checks.shortName === NAME.slice(0, 20)
      && R.checks.stored?.name === NAME
      && R.checks.legend[0]?.startsWith(NAME)
      && R.checks.afterSimulatedReload.head.startsWith(NAME)
      && R.checks.afterSimulatedReload.pineBox === true
      && R.checks.afterSimulatedReload.inputs.join(',') === 'len,show,src'
      && R.checks.afterSimulatedReload.lines.join(',') === 'basis,upper'
    );
  } catch (err) {
    R.errors.push(String((err && err.stack) || err));
    R.pass = false;
  } finally {
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
