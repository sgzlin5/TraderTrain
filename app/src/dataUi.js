// 数据管理（行情档案列表 / 可用包 / 占用估算）+ 从 ZIP / CSV 直接导入
// —— 第 7 批 7h 从 main.js 整段搬出，正文一行未改。
// 只做「宿主依赖注入」：这些名字在 main.js 里是模块级函数/对象，搬过来由 initDataUi() 传入。

import { deleteProfile, getProfiles, storageEstimate, MAX_IMPORT_BYTES } from './db.js';
import { importProfile } from './loader.js';
import { fmtDay } from './fmt.js';
import { pfSymbolSupported } from './propFirm.js';
import { escapeHtml } from './html.js';
import { importTickFile, tickArchives, removeTickArchive } from './tickStore.js';
import { t, applyDomI18n } from './i18n.js';

let state = null;
let $ = null;
let MB = null;
let msg = null;
let store = null;
let refresh = null;
let loadProfile = null;

export function initDataUi(deps) {
  ({ state, $, MB, msg, store, refresh, loadProfile } = deps);
}

/* ---------------- 数据管理 ---------------- */

async function renderProfiles() {
  const ul = $('profileList');
  const profiles = await getProfiles();
  ul.innerHTML = '';
  if (!profiles.length) { ul.innerHTML = `<li class="muted">${escapeHtml(t('data.empty'))}</li>`; return; }
  for (const p of profiles) {
    const li = document.createElement('li');
    li.innerHTML = `<span><strong></strong> <span class="tag">1m</span>
      <div class="meta">${escapeHtml(t('dataUi.profileMeta', { bars: p.bars?.toLocaleString?.() ?? p.bars, mb: MB(p.importedBytes || p.bytes), first: fmtDay(p.first), last: fmtDay(p.last) }))}</div></span>`;
    li.querySelector('strong').textContent = p.symbol;
    const box = document.createElement('span');
    if (loadProfile && pfSymbolSupported(p.symbol)) {
      const use = document.createElement('button');
      use.textContent = state.profile?.id === p.id ? t('dataUi.loading') : t('dataUi.load');
      use.className = 'btn db-btn db-btn-outline db-btn-sm';
      use.onclick = () => loadProfile(p);
      box.append(use);
    }
    const del = document.createElement('button');
    del.textContent = t('common.delete');
    del.className = 'btn ghost db-btn db-btn-ghost db-btn-sm db-btn-danger';
    let armed = false, timer = null;
    del.onclick = async () => {
      if (!armed) {
        armed = true; del.textContent = t('archive.confirmDelete');
        timer = setTimeout(() => { armed = false; del.textContent = t('common.delete'); }, 3000);
        return;
      }
      clearTimeout(timer);
      await deleteProfile(p.id);
      if (state.profile?.id === p.id) { state.profile = null; state.workspace?.dispose(); state.workspace = null; }
      await refresh();
    };
    box.append(del);
    li.appendChild(box);
    ul.appendChild(li);
  }
}

async function renderAvail() {
  const ul = $('availList');
  ul.innerHTML = '';
  const profiles = (state.manifest?.profiles || []).filter(p => pfSymbolSupported(p.symbol));
  if (!profiles.length) { ul.innerHTML = `<li class="muted">${escapeHtml(t('data.noProvided'))}</li>`; return; }
  for (const p of profiles) {
    const li = document.createElement('li');
    const tooBig = p.bytes > MAX_IMPORT_BYTES;
    li.innerHTML = `<span><strong></strong> <span class="tag">1m</span>
      <div class="meta">${escapeHtml(t('dataUi.profileMeta', { bars: p.bars?.toLocaleString?.() ?? p.bars, mb: MB(p.bytes), first: fmtDay(p.first), last: fmtDay(p.last) }))}${p.zeroVolume ? ` · ${escapeHtml(t('dataUi.zeroVolume'))}` : ''}</div></span>`;
    li.querySelector('strong').textContent = p.symbol;
    const btn = document.createElement('button');
    btn.textContent = tooBig ? t('data.over1gb') : t('data.import');
    btn.className = 'btn db-btn db-btn-primary db-btn-sm';
    btn.disabled = tooBig;
    btn.onclick = () => doImport(p);
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

async function renderUsage() {
  const est = await storageEstimate();
  const local = state.profiles.reduce((s, p) => s + (p.importedBytes || p.bytes), 0);
  const shots = await store.shotBytes();
  const tickBytes = (await Promise.all(['ES', 'NQ', 'GC'].map(s => tickArchives(s).catch(() => []))))
    .flat().reduce((n, archive) => n + archive.count * 16, 0);
  $('usage').textContent = est
    ? t('dataUi.usageWithQuota', { local: MB(local), tick: MB(tickBytes), shots: MB(shots), usage: est.usageMB, quota: est.quotaMB })
    : t('dataUi.usage', { local: MB(local), tick: MB(tickBytes), shots: MB(shots) });
}

async function doImport(profile) {
  if (state.importing) return;
  const ac = new AbortController();
  state.importing = ac;
  $('progWrap').hidden = false;
  $('cancel').onclick = () => ac.abort();
  msg(t('data.importing', { symbol: profile.symbol }));
  const t0 = performance.now();
  try {
    const saved = await importProfile(profile, {
      signal: ac.signal,
      onProgress: ({ phase, file, fileIndex, fileCount, doneBytes, totalBytes }) => {
        $('prog').value = totalBytes ? (doneBytes / totalBytes * 100) : 0;
        $('progText').textContent = t('dataUi.importProgress', { phase: phase === 'fetch' ? t('dataUi.phaseRead') : t('dataUi.phaseWrite'), file, index: fileIndex + 1, count: fileCount, done: MB(doneBytes), total: MB(totalBytes) });
      }
    });
    msg(t('data.importDone', { bars: saved.bars.toLocaleString(), mb: MB(saved.importedBytes), seconds: ((performance.now() - t0) / 1000).toFixed(1) }));
    await refresh();
    await loadProfile?.(saved);
  } catch (err) {
    if (err.name === 'AbortError') msg(t('data.importCancelled'));
    else msg(t('data.importFailed', { message: err.message }), true);
  } finally {
    state.importing = null;
    $('progWrap').hidden = true;
  }
}


/* ---------------- 从 ZIP / CSV 直接导入 ---------------- */

function csvMsg(text, isErr = false) {
  const el = $('csvMsg');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('err', !!isErr);
}

/** 把选中的 File 列表摊平成 [{name, getText}]，zip 里的每个 csv 算一个源 */
async function collectCsvSources(files) {
  const { listZipEntries, csvEntries, readZipEntry } = await import('./zip.js');
  const { decodeText } = await import('./csvparse.js');
  const sources = [];
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      const entries = csvEntries(await listZipEntries(f));
      if (!entries.length) throw new Error(t('dataUi.zipNoCsv', { name: f.name }));
      for (const e of entries) {
        sources.push({
          name: `${f.name}/${e.name}`,
          getText: async () => decodeText(await readZipEntry(f, e))
        });
      }
    } else if (/\.(csv|txt|tsv)$/i.test(f.name)) {
      sources.push({ name: f.name, getText: async () => decodeText(new Uint8Array(await f.arrayBuffer())) });
    }
  }
  return sources;
}

async function doCsvImport(fileList) {
  if (state.csvImporting) return;
  const files = [...fileList];
  if (!files.length) return;
  const ac = new AbortController();
  state.csvImporting = ac;
  $('csvProgWrap').hidden = false;
  $('csvProg').value = 0;
  $('csvText').textContent = t('xfer.preparing');
  $('csvCancel').onclick = () => ac.abort();
  csvMsg('');
  const t0 = performance.now();

  try {
    const sources = await collectCsvSources(files);
    csvMsg(t('dataUi.parsingFiles', { n: sources.length }));
    const { importCsvSources, inferSymbol } = await import('./ingest.js');
    const symbol = ($('csvSymbol').value.trim() || inferSymbol(sources.map(source => source.name))).toUpperCase();
    if (!pfSymbolSupported(symbol)) throw new Error(t('dataUi.symbolRequired'));
    const saved = await importCsvSources(sources, {
      symbol,
      signal: ac.signal,
      onProgress: ({ phase, file, fileIndex, fileCount, rows }) => {
        if (phase === 'parse') {
          $('csvProg').value = fileCount ? (fileIndex / fileCount) * 45 : 0;
          $('csvText').textContent = t('dataUi.csvParseProgress', { file: file || '', index: fileIndex + 1, count: fileCount, rows: (rows || 0).toLocaleString() });
        } else if (phase === 'sort') {
          $('csvProg').value = 50;
          $('csvText').textContent = t('dataUi.csvSorting', { rows: (rows || 0).toLocaleString() });
        } else if (phase === 'write') {
          $('csvProg').value = 55 + (fileCount ? ((fileIndex + 1) / fileCount) * 45 : 0);
          $('csvText').textContent = t('dataUi.csvWriting', { file, index: fileIndex + 1, count: fileCount });
        }
      }
    });
    $('csvProg').value = 100;
    $('csvText').textContent = t('dataUi.done');
    csvMsg(t('data.csvImporting', { symbol: saved.symbol, bars: saved.bars.toLocaleString(), mb: MB(saved.bytes), first: fmtDay(saved.first), last: fmtDay(saved.last), seconds: ((performance.now() - t0) / 1000).toFixed(1) }));
    await refresh();
    await loadProfile?.(saved);
  } catch (err) {
    if (err.name === 'AbortError') csvMsg(t('data.csvCancel'));
    else csvMsg(t('data.csvFailed', { message: err.message }), true);
  } finally {
    state.csvImporting = null;
    setTimeout(() => { $('csvProgWrap').hidden = true; }, 1200);
  }
}

function wireCsvImport() {
  wireTickImport();
  const drop = $('csvDrop');
  const input = $('csvFile');
  if (!drop || !input) return;
  let pending = null;                       // 选完文件先不导，等用户点「导入」

  const setPending = (files) => {
    pending = [...files];
    drop.querySelector('.dz-main').textContent = pending.length
      ? t('dataUi.pendingFiles', { names: pending.map(f => f.name).join(t('ind.listSep')).slice(0, 60), n: pending.length })
      : t('dataUi.dropHint');
  };

  $('csvPick').onclick = () => input.click();
  input.onchange = () => { setPending(input.files); };

  for (const ev of ['dragenter', 'dragover']) {
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('on'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('on'); });
  }
  drop.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) setPending(files);
  });

  $('csvGo').onclick = () => {
    const files = pending && pending.length ? pending : [...input.files];
    if (!files.length) { csvMsg(t('data.csvPickFirst'), true); return; }
    doCsvImport(files).then(() => setPending([]));
  };
}

function wireTickImport() {
  const input = $('tickFile'), symbol = $('tickSymbol'), list = $('tickList'), button = $('tickImport');
  const pick = $('tickPick'), fileName = $('tickFileName');
  if (!input || !symbol || !list || !button) return;
  const syncFile = () => {
    if (!fileName) return;
    const file = input.files?.[0];
    fileName.textContent = file ? file.name : t('dataUi.noFile');
  };
  if (pick) pick.onclick = () => input.click?.();
  input.addEventListener?.('change', syncFile);
  syncFile();
  const status = (text, error = false) => {
    $('tickMsg').textContent = text;
    $('tickMsg').classList.toggle('warn', error);
  };
  let renderSeq = 0;
  const render = async () => {
    const requestedSymbol = symbol.value;
    const seq = ++renderSeq;
    try {
      const archives = await tickArchives(requestedSymbol);
      if (seq !== renderSeq || symbol.value !== requestedSymbol) return;
      list.replaceChildren();
      if (!archives.length) {
        const item = document.createElement('li'); item.className = 'muted'; item.textContent = t('dataUi.tickNone');
        list.append(item);
      }
      for (const archive of archives) {
        const li = document.createElement('li'), desc = document.createElement('span');
        desc.textContent = t('dataUi.tickMeta', { name: archive.name || 'Tick', count: archive.count.toLocaleString(), first: fmtDay(archive.first), last: fmtDay(archive.last) });
        const del = document.createElement('button'); del.className = 'btn ghost db-btn db-btn-ghost db-btn-sm db-btn-danger'; del.textContent = t('common.delete');
        del.onclick = async () => {
          if (del.textContent !== t('dataUi.confirmDelete')) { del.textContent = t('dataUi.confirmDelete'); return; }
          try {
            const removed = await removeTickArchive(requestedSymbol, archive.id);
            if (!removed) status(t('dataUi.tickDeleteMissing'), true);
            else status(t('dataUi.tickDeleted', { name: archive.name || archive.id }));
            await render(); await renderUsage();
          } catch (e) { status(t('dataUi.deleteFailed', { error: e.message }), true); }
        };
        li.append(desc, del); list.append(li);
      }
    } catch (e) {
      if (seq === renderSeq && symbol.value === requestedSymbol) status(t('dataUi.tickReadFailed', { error: e.message }), true);
    }
  };
  symbol.onchange = render;
  button.onclick = async () => {
    if (!input.files?.[0]) { status(t('dataUi.tickPickFile'), true); return; }
    button.disabled = symbol.disabled = input.disabled = true;
    try {
      const r = await importTickFile(symbol.value, input.files[0], n => status(t('dataUi.tickParsing', { n: n.toLocaleString() })));
      input.value = '';
      syncFile();
      status(t('dataUi.tickImported', { n: r.count.toLocaleString() }));
      await render(); await renderUsage();
    } catch (e) { status(t('dataUi.importFailed', { error: e.message }), true); }
    finally { button.disabled = symbol.disabled = input.disabled = false; }
  };
  render();
}


async function dataSourcesRequest(method, body) {
  const res = await fetch('/api/data-sources', {
    method,
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.message || t('common.requestFailed', { status: res.status }));
  return data;
}

function wireDataSources(onManifest) {
  const input = $('dataDirInput');
  const add = $('dataDirAdd');
  const list = $('dataDirList');
  const status = $('dataDirMsg');
  if (!input || !add || !list) return;
  const setMsg = (text, error = false) => {
    if (!status) return;
    status.textContent = text || '';
    status.classList.toggle('bad', !!error);
  };
  applyDomI18n(list.parentElement || list);
  const paint = (data) => {
    list.replaceChildren();
    const dirs = Array.isArray(data.dirs) ? data.dirs : [];
    if (!dirs.length) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = t('data.dataDirNone');
      list.append(li);
    }
    for (const dir of dirs) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = dir;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn ghost db-btn db-btn-ghost db-btn-sm db-btn-danger';
      del.textContent = t('data.dataDirRemove');
      del.onclick = async () => {
        del.disabled = true;
        try {
          const next = await dataSourcesRequest('POST', { action: 'remove', path: dir });
          paint(next);
          setMsg(t('data.dataDirRemoved'));
          await onManifest?.(next.manifest);
        } catch (e) {
          setMsg(e.message || String(e), true);
          del.disabled = false;
        }
      };
      li.append(span, del);
      list.append(li);
    }
  };
  const load = async () => {
    try {
      const data = await dataSourcesRequest('GET');
      paint(data);
      if (data.activeBin) setMsg(t('data.dataDirActive', { path: data.activeBin }));
    } catch (e) {
      // 源码直接运行且未启用桌面更新接口时保持静默
      if (e.message && !/HTTP 404/.test(e.message)) setMsg(e.message, true);
    }
  };
  add.onclick = async () => {
    const path = input.value.trim();
    if (!path) { setMsg(t('data.dataDirRequired'), true); return; }
    add.disabled = true;
    try {
      const data = await dataSourcesRequest('POST', { action: 'add', path });
      input.value = '';
      paint(data);
      setMsg(data.activeBin ? t('data.dataDirSaved', { path: data.activeBin }) : t('data.dataDirSavedNoBin'));
      await onManifest?.(data.manifest);
    } catch (e) {
      setMsg(e.message || String(e), true);
    } finally {
      add.disabled = false;
    }
  };
  void load();
}

export { renderProfiles, renderAvail, renderUsage, wireCsvImport, wireDataSources };
