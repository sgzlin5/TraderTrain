/**
 * Pine 指标面板 —— 第 7 批 7b
 *
 * 编辑器那一套：恢复上次上图、重算、已上图列表、指标库列表、参数表单、
 * 检查、应用。搬移时正文一行没改，宿主依赖走模块级注入（名字与 main.js 一致）。
 */

import {
  parseInputs, libList, libSave, libRemove,
  loadPineMap, loadPineApplied, savePineApplied, migratePineApplied, scanCompat,
} from './pine.js';
import { updateIndBadge, refreshLegend } from './indUi.js';
import { escapeHtml } from './html.js';
import { t as tr } from './i18n.js';

/* ---- 宿主注入（名字与 main.js 一致，正文因此零改动） ---- */
let state = null;
let $ = (id) => document.getElementById(id);
let renderAlerts = () => {};

export function initPineUi(deps) {
  state = deps.state;
  if (deps.$) $ = deps.$;
  if (deps.renderAlerts) renderAlerts = deps.renderAlerts;
}

function pineMsg(text, bad = false) {
  const el = $('pineMsg');
  el.textContent = text || '';
  el.classList.toggle('bad', !!bad);
}

/* ---------------- Pine 指标 ---------------- */

/** 按标签页和分屏位置恢复完整脚本。旧全局快照只迁入第一个主图。 */
async function restorePineIndicators() {
  const tabs = state.tabs.slice();
  const primary = tabs[0]?.ws.cells[0]?.pine;
  if (primary?.storageKey) await migratePineApplied(primary.storageKey);
  let restored = 0;
  for (const tab of tabs) {
    for (const cell of tab.ws.cells) {
      if (!state.tabs.includes(tab)) break;
      restored += await restoreCellPine(cell);
    }
  }
  state.pineMap = await loadPineMap();
  renderPineApplied();
  updateIndBadge();
  refreshLegend();
  return restored;
}

function restoreCellPine({ pine, app }) {
  if (!pine?.storageKey || !app.bars.length) return 0;
  pine.restoration ??= (async () => {
    const applied = await loadPineApplied([], pine.storageKey);
    let restored = 0;
    for (const record of applied) {
      if (!app.chart) break;
      if (!record?.src || pine.list().some(item => item.id === record.id)) continue;
      if ((await pine.apply(record))?.ok) restored++;
    }
    return restored;
  })();
  return pine.restoration;
}

/** 把「已上图」的完整记录（带源码）落库，供刷新恢复；返回记录数 */
async function persistApplied(pine = state.pine) {
  if (!pine) return 0;
  const recs = pine?.appliedRecords() || [];
  await savePineApplied(recs, pine.storageKey);
  return recs.length;
}

async function removeAppliedPine(id, pine = state.pine) {
  if (!pine || !await pine.remove(id)) return false;
  await persistApplied(pine);
  return true;
}

/**
 * 数据变了之后只刷 Pine 相关 UI，**不再重新上图**（性能）。
 *
 * 内核自己盯着 chart 的 bar 集合：切周期 / 进回放 / 追加新 bar 都会让已挂的脚本
 * 重跑一遍（实测 engine.execute 次数 +1，作图对象按新窗口重建：5m 全量 500 条线 →
 * 回放 200 根时 110 条）。这里再 apply 一遍 = 重新编译 + 重建全部作图对象，
 * LuxAlgo Dashboard 这类脚本约 600 ms 主线程；回放播放时每 120 根触发一次，
 * 会把页面压死。所以只刷新列表/角标。
 */
async function refreshPine() {
  if (!state.pine || !state.app) return;
  if (!state.app.bars.allBars().length) return;
  renderPineApplied();
  updateIndBadge();
}

function renderPineApplied() {
  const box = $('pineApplied');
  const list = state.pine ? state.pine.list() : [];
  box.innerHTML = list.length
    ? list.map(it => `<div class="t"><span>${escapeHtml(it.name)} <span class="muted">${escapeHtml((it.names || []).join('/') || tr('pine.drawingObjects'))} · ${it.overlay ? tr('ind.overlay') : tr('ind.subpane')}</span></span>
        <button class="ghost" data-rm="${escapeHtml(it.id)}">${tr('ind.remove')}</button></div>`).join('')
    : `<div class="muted">${escapeHtml(tr('pine.noApplied'))}</div>`;
  box.querySelectorAll('button[data-rm]').forEach(b => {
    b.onclick = async () => {
      await removeAppliedPine(b.dataset.rm);
      renderPineApplied();
      updateIndBadge();
      refreshLegend();
    };
  });
}

async function renderLib() {
  const list = await libList();
  const ul = $('libList');
  ul.innerHTML = list.length ? '' : `<li class="muted">${escapeHtml(tr('pine.libEmpty'))}</li>`;
  for (const e of list) {
    const li = document.createElement('li');
    li.innerHTML = `<span>${escapeHtml(e.name)}<div class="meta">${e.overlay ? tr('ind.overlay') : tr('ind.subpane')} · ${tr('ind.charsCount', { n: (e.src || '').length })}</div></span>`;
    const box = document.createElement('span');
    const use = document.createElement('button');
    use.textContent = tr('pine.load');
    use.onclick = () => {
      state.pineEntry = { ...e };
      $('pineName').value = e.name;
      $('pineSrc').value = e.src;
      renderInputs(parseInputs(e.src), e.inputs || {});
      pineMsg(tr('pine.loaded', { name: e.name }));
    };
    const apply = document.createElement('button');
    apply.textContent = tr('pine.applyChart');
    apply.onclick = async () => {
      const pine = state.pine;
      if (!pine) return;
      const r = await pine.apply({ ...e });
      pineMsg(r.ok ? tr('pine.applied', { names: r.names.join(', ') }) : tr('pine.failed', { error: r.error }), !r.ok);
      if (r.ok) await persistApplied(pine);
      renderPineApplied();
    };
    const del = document.createElement('button');
    del.className = 'ghost'; del.textContent = tr('common.delete');
    del.onclick = async () => {
      const pine = state.pine;
      await libRemove(e.id);
      await removeAppliedPine(e.id, pine);
      renderPineApplied();
      await renderLib();
    };
    box.append(use, apply, del);
    li.appendChild(box);
    ul.appendChild(li);
  }
}

/** 读编辑器里的参数（#pineInputs） */
function readEditorInputs() {
  const out = {};
  const box = $('pineInputs');
  if (!box) return out;
  for (const el of box.querySelectorAll('[data-piname]')) {
    const k = el.dataset.piname, t = el.dataset.pitype;
    if (t === 'bool') out[k] = el.checked;
    else if (t === 'int') { const n = parseInt(el.value, 10); if (Number.isFinite(n)) out[k] = n; }
    else if (t === 'float') { const n = parseFloat(el.value); if (Number.isFinite(n)) out[k] = n; }
    else if (t === 'time') { const n = Number(el.value); if (Number.isFinite(n)) out[k] = n; }
    else if (el.value !== '') {
      const raw = String(el.value).trim();
      if (t === 'any' && /^-?(?:\d+\.?\d*|\.\d+)$/.test(raw)) out[k] = Number(raw);
      else if (t === 'any' && /^(?:true|false)$/i.test(raw)) out[k] = raw.toLowerCase() === 'true';
      else out[k] = el.value;
    }
  }
  return out;
}

function renderInputs(inputs, values = {}) {
  const wrap = $('pineInputsWrap');
  const box = $('pineInputs');
  if (!inputs.length) { wrap.hidden = true; box.innerHTML = ''; return; }
  wrap.hidden = false;
  box.innerHTML = '';
  for (const p of inputs) {
    const label = document.createElement('span');
    label.textContent = `${p.title} (${p.type})`;
    const inp = document.createElement('input');
    const textInput = p.type === 'string' || p.type === 'source' || p.type === 'any' ||
      p.type === 'time' || p.type === 'color' || p.type === 'symbol' || p.type === 'timeframe' || p.type === 'session';
    inp.type = p.type === 'bool' ? 'checkbox' : (textInput ? 'text' : 'number');
    inp.dataset.piname = p.title;
    inp.dataset.pitype = p.type;
    if (p.type === 'bool') inp.checked = values[p.title] ?? values[p.name] ?? p.def;
    else inp.value = values[p.title] ?? values[p.name] ?? p.def;
    inp.onchange = async () => {
      const entry = state.pineEntry;
      if (!entry) return;
      const v = p.type === 'bool' ? inp.checked : (p.type === 'string' ? inp.value : Number(inp.value));
      entry.inputs = { ...(entry.inputs || {}), [p.title]: v };
      const bars = state.app.bars.allBars();
      const r = await state.pine.apply(entry, bars);
      pineMsg(r.ok ? tr('pine.paramsApplied', { key: p.title, value: v }) : tr('pine.applyFailed', { error: r.error }), !r.ok);
      renderPineApplied();
    };
    box.append(label, inp);
  }
}

async function checkPine() {
  const src = $('pineSrc').value.trim();
  if (!src) { pineMsg(tr('pine.sourceEmpty'), true); return null; }
  if (!state.app) { pineMsg(tr('pine.importFirst'), true); return null; }
  pineMsg(tr('pine.checking'));
  // 编辑器里的源码即当前编辑对象，参数改动要作用在这份源码上
  state.pineEntry = { ...(state.pineEntry || {}), src, name: $('pineName').value.trim() || tr('pine.defaultName') };
  const inputs = state.pineEntry.inputs || null;

  const compat = scanCompat(src);
  const isVela = !!state.app?.chart?.isVela;
  const notes = [];
  if (!isVela) {
    if (compat.versionNote) notes.push(compat.versionNote);
    for (const h of compat.hits) notes.push((h.level === 'bad' ? '✕ ' : '! ') + h.msg);
  }
  if (!compat.hasPlot && !compat.hasDrawings) notes.push(tr('pine.noOutputsNote'));

  // 与「应用」同一条路：内核 PineEngine 真跑一遍再摘掉。
  // 所以检查通过 = 应用能起，不再有 PineTS 说能跑、内核说不能的第二份口径。
  const r = await state.pine.check({
    src, name: state.pineEntry.name, inputs, overlay: state.pineEntry.overlay
  });
  if (!r.ok) {
    pineMsg([tr(r.line ? 'pine.checkFailedLine' : 'pine.checkFailed', { line: r.line, error: r.error }), ...notes].join('\n'), true);
    return null;
  }
  const head = tr('pine.checkPassed', { n: r.names.length, names: r.names.length ? tr('pine.namesParen', { names: r.names.join(', ') }) : '', pane: r.overlay ? tr('ind.overlay') : tr('ind.subpane') });
  if (!r.names.length && compat.hasDrawings) notes.unshift(tr('pine.drawingScriptNote'));
  pineMsg([head, ...notes].join('\n'), (!isVela && compat.worst === 'bad') || (!r.names.length && !compat.hasDrawings));
  renderInputs(parseInputs(src), state.pineEntry?.inputs || {});
  return r;
}

async function applyPine() {
  const pine = state.pine;
  const src = $('pineSrc').value.trim();
  const name = $('pineName').value.trim() || tr('pine.defaultName');
  if (!src) { pineMsg(tr('pine.sourceEmpty'), true); return; }
  if (!pine) { pineMsg(tr('pine.importFirst'), true); return; }
  const entry = {
    // 源码没变才算「重算同一个指标」；改过源码算新指标，别覆盖掉上一个指标的库记录
    id: (state.pineEntry && state.pineEntry.src === src ? state.pineEntry.id : '') || `P${Date.now().toString(36)}`,
    name, src,
    inputs: state.pineEntry?.inputs || {},
    savedAt: Date.now()
  };
  const compat = scanCompat(src);
  const isVela = !!state.app?.chart?.isVela;
  const r = await pine.apply(entry);
  if (!r.ok) {
    const notes = isVela ? [] : [compat.versionNote, ...compat.hits.map(h => (h.level === 'bad' ? '✕ ' : '! ') + h.msg)].filter(Boolean);
    pineMsg([tr(r.line ? 'pine.compileFailedLine' : 'pine.compileFailed', { line: r.line, error: r.error }), ...notes].join('\n'), true);
    return;
  }
  entry.overlay = r.overlay;
  state.pineEntry = entry;
  await libSave(entry);
  await persistApplied(pine);
  await renderLib();
  renderPineApplied();
  updateIndBadge();
  renderInputs(parseInputs(src), entry.inputs);
  renderAlerts(r.alerts || [], entry.name);
  const warn = isVela ? [] : [compat.versionNote, ...compat.hits.filter(h => h.level === 'bad').map(h => '✕ ' + h.msg)].filter(Boolean);
  const alertNote = (r.alerts || []).length ? tr('pine.alertsSuffix', { n: r.alerts.length }) : '';
  const visual = !!compat.hasDrawings;
  pineMsg([tr('pine.savedApplied', { names: r.names.join(', ') || (visual ? tr('pine.drawingObjects') : tr('pine.noOutput')) }) + alertNote, ...warn].join('\n'), !r.names.length && !visual);
}

/* ---- 对外接口：main.js 只留同名薄壳 ---- */
export {
  restorePineIndicators, restoreCellPine, refreshPine, renderPineApplied, renderLib, persistApplied, removeAppliedPine,
  readEditorInputs, renderInputs, checkPine, applyPine,
};
