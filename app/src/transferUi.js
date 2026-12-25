// 换机迁移面板：配置包 / 行情包的导出导入 —— 第 7 批 7l 从 main.js 搬出，正文一行未改。
// transfer.js 走动态 import（只有点按钮才加载），宿主只需要 $ 与 initTransferUi()。

import { t as tr } from './i18n.js';

let $ = (id) => document.getElementById(id);

export function initTransferUi(deps) {
  if (deps.$) $ = deps.$;
}

function wireTransfer() {
  const msg = $('xferMsg');
  const wrap = $('xferProgWrap');
  const prog = $('xferProg');
  const text = $('xferText');
  const say = (t, kind = '') => { if (msg) { msg.textContent = t; msg.dataset.kind = kind; } };

  const busy = (on) => {
    for (const id of ['xferCfgExport', 'xferCfgImport', 'xferDataExport', 'xferDataImport']) {
      const b = $(id); if (b) b.disabled = on;
    }
  };
  const showProg = (on) => { if (wrap) wrap.hidden = !on; if (on && prog) prog.value = 0; };
  const onProg = (p) => {
    if (!prog) return;
    prog.value = p.pct || 0;
    if (text) text.textContent = p.total
      ? tr('xfer.progress', { pct: p.pct, done: (p.done / 1048576).toFixed(1), total: (p.total / 1048576).toFixed(1), chunk: p.chunk || 0, chunks: p.chunks || 0 })
      : tr('xfer.preparing');
  };

  $('xferCfgExport')?.addEventListener('click', async () => {
    busy(true); say(tr('xfer.packingCfg'));
    try {
      const T = await import('./transfer.js');
      const r = await T.exportConfig();
      T.downloadBlob(r.blob, r.name);
      say(tr('xfer.cfgExported', { keys: r.keys, bytes: T.fmtBytes(r.bytes), name: r.name }), 'ok');
    } catch (e) { say(tr('xfer.cfgExportFailed', { error: e.message }), 'err'); }
    finally { busy(false); }
  });

  $('xferCfgImport')?.addEventListener('click', () => $('xferCfgFile')?.click());
  $('xferCfgFile')?.addEventListener('change', async (ev) => {
    const f = ev.target.files?.[0]; ev.target.value = '';
    if (!f) return;
    busy(true); say(tr('xfer.importingCfg', { name: f.name }));
    try {
      const T = await import('./transfer.js');
      const r = await T.importConfig(f);
      const skipped = Array.isArray(r.skipped) && r.skipped.length ? tr('xfer.skippedSuffix', { n: r.skipped.length }) : '';
      say(tr('xfer.cfgImported', { keys: r.keys, skipped }), 'ok');
      setTimeout(() => location.reload(), 900);
    } catch (e) { say(tr('xfer.cfgImportFailed', { error: e.message }), 'err'); busy(false); }
  });

  $('xferDataExport')?.addEventListener('click', async () => {
    busy(true); showProg(true); say(tr('xfer.packingData'));
    try {
      const T = await import('./transfer.js');
      const r = await T.exportData(onProg);
      if (!r.chunks) { say(tr('xfer.noData'), 'warn'); showProg(false); busy(false); return; }
      T.downloadBlob(r.blob, r.name);
      say(tr('xfer.dataExported', { profiles: r.profiles, chunks: r.chunks, bytes: T.fmtBytes(r.bytes), name: r.name }), 'ok');
    } catch (e) { say(tr('xfer.dataExportFailed', { error: e.message }), 'err'); }
    finally { showProg(false); busy(false); }
  });

  $('xferDataImport')?.addEventListener('click', () => $('xferDataFile')?.click());
  $('xferDataFile')?.addEventListener('change', async (ev) => {
    const f = ev.target.files?.[0]; ev.target.value = '';
    if (!f) return;
    busy(true); showProg(true); say(tr('xfer.readingFile', { name: f.name }));
    try {
      const T = await import('./transfer.js');
      const peek = await T.peekData(f);
      say(tr('xfer.packageInfo', { profiles: peek.header.profiles?.length || 0, chunks: peek.header.chunks?.length || 0 }));
      const r = await T.importData(f, onProg);
      say(tr('xfer.dataImported', { profiles: r.profiles, symbols: (r.symbols || []).join(' / ') || '—', chunks: r.chunks, bytes: T.fmtBytes(r.bytes) }), 'ok');
      setTimeout(() => location.reload(), 1200);
    } catch (e) { say(tr('xfer.dataImportFailed', { error: e.message }), 'err'); busy(false); showProg(false); }
  });

  window.__TT_TRANSFER__ = { exportConfig: async () => (await import('./transfer.js')).exportConfig(),
    importConfig: (f) => import('./transfer.js').then(m => m.importConfig(f)),
    exportData: (cb) => import('./transfer.js').then(m => m.exportData(cb)),
    importData: (f, cb) => import('./transfer.js').then(m => m.importData(f, cb)),
    peekData: (f) => import('./transfer.js').then(m => m.peekData(f)) };
}
export { wireTransfer };
