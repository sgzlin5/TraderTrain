// 数据管理（行情档案列表 / 可用包 / 占用估算）+ 从 ZIP / CSV 直接导入
// —— 第 7 批 7h 从 main.js 整段搬出，正文一行未改。
// 只做「宿主依赖注入」：这些名字在 main.js 里是模块级函数/对象，搬过来由 initDataUi() 传入。

import { deleteProfile, getProfiles, storageEstimate, MAX_IMPORT_BYTES } from './db.js';
import { importProfile } from './loader.js';
import { fmtDay } from './fmt.js';
import { pfSymbolSupported } from './propFirm.js';
import { escapeHtml } from './html.js';
import { importTickFile, tickArchives, removeTickArchive } from './tickStore.js';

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
  if (!profiles.length) { ul.innerHTML = '<li class="muted">（空）先导入数据</li>'; return; }
  for (const p of profiles) {
    const li = document.createElement('li');
    li.innerHTML = `<span><strong></strong> <span class="tag">1m</span>
      <div class="meta">${escapeHtml(p.bars?.toLocaleString?.() ?? p.bars)} 根 · ${escapeHtml(MB(p.importedBytes || p.bytes))} MB · ${escapeHtml(fmtDay(p.first))} → ${escapeHtml(fmtDay(p.last))}</div></span>`;
    li.querySelector('strong').textContent = p.symbol;
    const box = document.createElement('span');
    if (loadProfile && pfSymbolSupported(p.symbol)) {
      const use = document.createElement('button');
      use.textContent = state.profile?.id === p.id ? '加载中' : '加载';
      use.className = 'btn db-btn db-btn-outline db-btn-sm';
      use.onclick = () => loadProfile(p);
      box.append(use);
    }
    const del = document.createElement('button');
    del.textContent = '删除';
    del.className = 'btn ghost db-btn db-btn-ghost db-btn-sm db-btn-danger';
    let armed = false, timer = null;
    del.onclick = async () => {
      if (!armed) {
        armed = true; del.textContent = '再点一次';
        timer = setTimeout(() => { armed = false; del.textContent = '删除'; }, 3000);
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
  if (!profiles.length) { ul.innerHTML = '<li class="muted">没有随程序提供的行情，可导入本地文件。</li>'; return; }
  for (const p of profiles) {
    const li = document.createElement('li');
    const tooBig = p.bytes > MAX_IMPORT_BYTES;
    li.innerHTML = `<span><strong></strong> <span class="tag">1m</span>
      <div class="meta">${escapeHtml(p.bars?.toLocaleString?.() ?? p.bars)} 根 · ${escapeHtml(MB(p.bytes))} MB · ${escapeHtml(fmtDay(p.first))} → ${escapeHtml(fmtDay(p.last))}
      ${p.zeroVolume ? ' · volume 全 0' : ''}</div></span>`;
    li.querySelector('strong').textContent = p.symbol;
    const btn = document.createElement('button');
    btn.textContent = tooBig ? '超 1 GB' : '导入';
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
    ? `行情 ${MB(local)} MB · Tick ${MB(tickBytes)} MB · 截图 ${MB(shots)} MB · 浏览器已用 ${est.usageMB} MB / 配额 ${est.quotaMB} MB`
    : `行情 ${MB(local)} MB · Tick ${MB(tickBytes)} MB · 截图 ${MB(shots)} MB`;
}

async function doImport(profile) {
  if (state.importing) return;
  const ac = new AbortController();
  state.importing = ac;
  $('progWrap').hidden = false;
  $('cancel').onclick = () => ac.abort();
  msg(`准备导入 ${profile.symbol} …`);
  const t0 = performance.now();
  try {
    const saved = await importProfile(profile, {
      signal: ac.signal,
      onProgress: ({ phase, file, fileIndex, fileCount, doneBytes, totalBytes }) => {
        $('prog').value = totalBytes ? (doneBytes / totalBytes * 100) : 0;
        $('progText').textContent = `${phase === 'fetch' ? '读取' : '写入'} ${file} (${fileIndex + 1}/${fileCount}) · ${MB(doneBytes)}/${MB(totalBytes)} MB`;
      }
    });
    msg(`导入完成：${saved.bars.toLocaleString()} 根 · ${MB(saved.importedBytes)} MB · 用时 ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    await refresh();
    await loadProfile?.(saved);
  } catch (err) {
    if (err.name === 'AbortError') msg('已取消导入，本次写入的分片已回滚');
    else msg(`导入失败：${err.message}（本次写入已回滚）`, true);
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
      if (!entries.length) throw new Error(`${f.name} 里没有 csv/txt`);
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
  $('csvText').textContent = '准备中…';
  $('csvCancel').onclick = () => ac.abort();
  csvMsg('');
  const t0 = performance.now();

  try {
    const sources = await collectCsvSources(files);
    csvMsg(`解析 ${sources.length} 个文件…`);
    const { importCsvSources, inferSymbol } = await import('./ingest.js');
    const symbol = ($('csvSymbol').value.trim() || inferSymbol(sources.map(source => source.name))).toUpperCase();
    if (!pfSymbolSupported(symbol)) throw new Error('请选择或填写 ES、NQ、GC 中的一个品种');
    const saved = await importCsvSources(sources, {
      symbol,
      signal: ac.signal,
      onProgress: ({ phase, file, fileIndex, fileCount, rows }) => {
        if (phase === 'parse') {
          $('csvProg').value = fileCount ? (fileIndex / fileCount) * 45 : 0;
          $('csvText').textContent = `解析 ${file || ''} (${fileIndex + 1}/${fileCount}) · ${(rows || 0).toLocaleString()} 行`;
        } else if (phase === 'sort') {
          $('csvProg').value = 50;
          $('csvText').textContent = `排序 ${(rows || 0).toLocaleString()} 行…`;
        } else if (phase === 'write') {
          $('csvProg').value = 55 + (fileCount ? ((fileIndex + 1) / fileCount) * 45 : 0);
          $('csvText').textContent = `写入分片 ${file} (${fileIndex + 1}/${fileCount})`;
        }
      }
    });
    $('csvProg').value = 100;
    $('csvText').textContent = '完成';
    csvMsg(`导入完成：${saved.symbol} · ${saved.bars.toLocaleString()} 根 · ${MB(saved.bytes)} MB · ${fmtDay(saved.first)} → ${fmtDay(saved.last)} · 用时 ${((performance.now() - t0) / 1000).toFixed(1)} s`
      + (saved.dupeTimestamps ? ` · 去重 ${saved.dupeTimestamps} 行` : '')
      + (saved.skipped ? ` · 跳过 ${saved.skipped} 行` : ''));
    await refresh();
    await loadProfile?.(saved);
  } catch (err) {
    if (err.name === 'AbortError') csvMsg('已取消，本次写入的分片已回滚');
    else csvMsg(`导入失败：${err.message}`, true);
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
      ? `${pending.map(f => f.name).join('、').slice(0, 60)}（${pending.length} 个文件）`
      : '把 .zip（内含多个 csv）或 .csv 拖到这里';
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
    if (!files.length) { csvMsg('先选一个 .zip 或 .csv', true); return; }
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
    fileName.textContent = file ? file.name : '未选择文件';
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
        const item = document.createElement('li'); item.className = 'muted'; item.textContent = '尚未导入 Tick 行情';
        list.append(item);
      }
      for (const archive of archives) {
        const li = document.createElement('li'), desc = document.createElement('span');
        desc.textContent = `${archive.name || 'Tick'} · ${archive.count.toLocaleString()} 笔 · ${fmtDay(archive.first)} → ${fmtDay(archive.last)}`;
        const del = document.createElement('button'); del.className = 'btn ghost db-btn db-btn-ghost db-btn-sm db-btn-danger'; del.textContent = '删除';
        del.onclick = async () => {
          if (del.textContent !== '确认删除') { del.textContent = '确认删除'; return; }
          try {
            const removed = await removeTickArchive(requestedSymbol, archive.id);
            if (!removed) status('删除失败：Tick 档案不存在', true);
            else status(`已删除 Tick 档案：${archive.name || archive.id}`);
            await render(); await renderUsage();
          } catch (e) { status(`删除失败：${e.message}`, true); }
        };
        li.append(desc, del); list.append(li);
      }
    } catch (e) {
      if (seq === renderSeq && symbol.value === requestedSymbol) status(`读取 Tick 档案失败：${e.message}`, true);
    }
  };
  symbol.onchange = render;
  button.onclick = async () => {
    if (!input.files?.[0]) { status('请选择 Tick CSV 文件', true); return; }
    button.disabled = symbol.disabled = input.disabled = true;
    try {
      const r = await importTickFile(symbol.value, input.files[0], n => status(`已解析 ${n.toLocaleString()} 笔 Tick`));
      input.value = '';
      syncFile();
      status(`已导入 ${r.count.toLocaleString()} 笔真实 Tick`);
      await render(); await renderUsage();
    } catch (e) { status(`导入失败：${e.message}`, true); }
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
  if (!res.ok || !data.ok) throw new Error(data.message || `请求失败（HTTP ${res.status}）`);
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
  const paint = (data) => {
    list.replaceChildren();
    const dirs = Array.isArray(data.dirs) ? data.dirs : [];
    if (!dirs.length) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = '尚未保存额外数据目录';
      list.append(li);
    }
    for (const dir of dirs) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = dir;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn ghost db-btn db-btn-ghost db-btn-sm db-btn-danger';
      del.textContent = '移除';
      del.onclick = async () => {
        del.disabled = true;
        try {
          const next = await dataSourcesRequest('POST', { action: 'remove', path: dir });
          paint(next);
          setMsg('已移除数据目录并刷新清单');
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
      if (data.activeBin) setMsg(`当前生效行情目录：${data.activeBin}`);
    } catch (e) {
      // 源码直接运行且未启用桌面更新接口时保持静默
      if (e.message && !/HTTP 404/.test(e.message)) setMsg(e.message, true);
    }
  };
  add.onclick = async () => {
    const path = input.value.trim();
    if (!path) { setMsg('请填写数据目录路径', true); return; }
    add.disabled = true;
    try {
      const data = await dataSourcesRequest('POST', { action: 'add', path });
      input.value = '';
      paint(data);
      setMsg(data.activeBin ? `已保存，当前生效：${data.activeBin}` : '已保存目录，但未在其中找到 data/bin 行情');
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
