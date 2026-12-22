/**
 * 指标 UI 族 —— 第 7 批 7a-2
 *
 * 从 main.js 搬出来的三块界面：图例（右侧价格轴旁）、指标库面板、指标参数设置面板，
 * 外加它们的 wiring、参数读写与 Pine 参数回读。
 *
 * 搬移时正文一行都没改：下面这些模块级 let 由 initIndUi() 注入，名字与 main.js 里
 * 完全一致，所以搬过来的七百行不需要改任何标识符。能从模块直接 import 的就不注入。
 */

import { kvSet } from './db.js';
import { indicatorPalette } from './chart.js';
import {
  builtinList, activeNames, toggleBuiltin, toggleNativeIndicator, IND_CATS, LABELS as IND_LABELS,
  nativeMeta, isNativeIndicator,
  CUSTOM_META, saveIndPrefs, saveFavs,
  loadCombos, saveComboFromChart, applyCombo, removeCombo, OVERLAY_INDS,
} from './indicators.js';
import { libList, libSave, parseInputs, SAMPLE_PINE } from './pine.js';
import { SMC_PRESET_BY_ID, loadSmcPreset } from './smcPreset.js';
import { fmtDay } from './fmt.js';

/* ---- 宿主注入（名字与 main.js 一致，正文因此零改动） ---- */
let state = null;
let $ = (id) => document.getElementById(id);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[ch]);
let updateStatus = () => {};
let renderAlerts = () => {};
let renderPineApplied = () => {};
let renderInputs = () => {};
let copyWindowShot = () => {};
let closeIndicatorPanel = () => {};

export function initIndUi(deps) {
  state = deps.state;
  if (deps.$) $ = deps.$;
  if (deps.updateStatus) updateStatus = deps.updateStatus;
  if (deps.renderAlerts) renderAlerts = deps.renderAlerts;
  if (deps.renderPineApplied) renderPineApplied = deps.renderPineApplied;
  if (deps.renderInputs) renderInputs = deps.renderInputs;
  if (deps.copyWindowShot) copyWindowShot = deps.copyWindowShot;
  if (deps.closeIndicatorPanel) closeIndicatorPanel = deps.closeIndicatorPanel;
}

let _indSetName = null;
let _indSetPineId = null;

function indEntry(name) {
  return (state.app?.chart?.getIndicators() || []).find(i => i.name === name || i.nativeType === name);
}

function indParams(name) {
  const ind = indEntry(name);
  return (ind?.calcParams || []).join(',');
}


/** 图例跟随十字光标取值（移出图表则回到最后一根） */
function wireLegendHover() {
  const host = document.getElementById('chart');
  if (!host) return;
  let timer = null;
  host.addEventListener('mousemove', (e) => {
    const chart = state.app?.chart;
    if (!chart) return;
    const r = host.getBoundingClientRect();
    let pt = null;
    try {
      if (chart.isVela || !chart.convertFromPixel) {
        const last = state.cxSync?.last;
        if (last?.cell.app.chart === chart) pt = { timestamp: last.time };
      } else {
        const raw = chart.convertFromPixel([{ x: e.clientX - r.left, y: e.clientY - r.top }], { paneId: 'candle_pane' });
        pt = Array.isArray(raw) ? raw[0] : raw;
      }
    } catch {}
    _legendIndexTs = Number.isFinite(pt?.timestamp) ? pt.timestamp : null;
    if (timer) return;
    timer = setTimeout(() => { timer = null; renderLegend(); }, 70);
  }, true);
  host.addEventListener('mouseleave', () => { _legendIndexTs = null; renderLegend(); }, true);
}

/** 图上左上角的指标图例：一行显示 名称(参数) + 每条线的值 + 显隐/设置/移除 */
let _legendIndexTs = null;   // 图例取值用的 bar（十字光标优先，否则最后一根）

function legendValueIndex() {
  const bars = state.app?.bars;
  if (!bars || !bars.length) return -1;
  if (_legendIndexTs == null) return bars.length - 1;
  return bars.indexAtOrAfter(_legendIndexTs);
}

function fmtLegendValue(v, precision = 2) {
  if (v == null || !Number.isFinite(Number(v))) return 'n/a';
  return Number(v).toFixed(precision);
}

let _legendTimer = null;
/** 指标变了：立刻刷一次 + 250ms 后再刷一次（内核是异步算值的） */
function refreshLegend() {
  try { renderLegend(); } catch {}
  clearTimeout(_legendTimer);
  _legendTimer = setTimeout(() => { try { renderLegend(); } catch {} }, 280);
}

function renderLegend() {
  const box = $('chartLegend');
  if (!box) return;
  const chart = state.app?.chart;
  // [vela] 句柄本身就是完整对象（含 name/visible），旧版这里会把隐藏项压成 {visible:false} 占位，
  // 结果隐藏后图例行没了名字 → 眼睛按钮 data-eye="undefined"，再点就点不到
  const list = (chart?.getIndicators?.() || chart?.indicators?.() || []);
  if (!list.length) { box.innerHTML = ''; box.hidden = true; return; }
  box.hidden = false;

  const palette = indicatorPalette();
  const idx = chart?.isVela ? -1 : legendValueIndex();
  const open = state.legendOpen !== false;

  const rows = list.map((ind, i) => {
    const off = ind.visible === false;
    const cp = ind.calcParams?.length ? `(${ind.calcParams.join(',')})` : '';
    const res = _legendIndexTs == null ? ind.lastValues ?? (idx >= 0 ? ind.result?.[idx] : null)
      : typeof ind.valueAt === 'function' ? ind.valueAt(_legendIndexTs) : (idx >= 0 ? ind.result?.[idx] : null);
    const given = ind.styles?.lines || [];
    // 自建指标可能没有 figures（自己 draw 线），退化成展示 result 里的前几个数值
    // 用 {f, k} 保留原始下标：下面是“按值过滤”，颜色仍要按原始序号取，否则线色会串位
    const figsAll = (ind.figures || []).length
      ? (ind.figures || [])
          .filter(f => f.type === 'line' || f.type === 'bar' || f.type === 'circle')
          .filter(f => (f.title || '').trim())          // 纯占位 figure（SMC 这类自己 draw 的不带数据）不进图例
          .map((f, k) => ({ f, k }))
      : Object.keys(res || {}).filter(k => typeof res[k] === 'number').slice(0, 3)
          .map((key, k) => ({ f: { key, title: `${key.toUpperCase()}: `, type: 'line' }, k }));
    const rawOf = (f) => (res && Object.prototype.hasOwnProperty.call(res, f.key) ? res[f.key] : null);
    // 只有一部分线有值时，把恒为 null 的线隐掉（ZLEMA 只设 1 个周期时不该出现 “ZLEMA2: n/a”）
    const hasVal = figsAll.some(({ f }) => rawOf(f) != null);
    const shown = (hasVal ? figsAll.filter(({ f }) => rawOf(f) != null) : figsAll).slice(0, 8);
    const vals = shown
      .map(({ f, k }) => {
        const color = given[k]?.color || palette[k % palette.length];
        const raw = rawOf(f);
        const title = (f.title || f.key || '').trim() || f.key;
        return `<span class="lg-val" style="color:${transparentColor(color) ? 'var(--dimmer)' : escapeHtml(color)}">${escapeHtml(title)} ${fmtLegendValue(raw, ind.precision ?? 2)}</span>`;
      }).join('');
    const safeName = escapeHtml(ind.name);
    return `<div class="lg-item ${off ? 'off' : ''}" data-ind="${safeName}">
      <span class="lg-name">${escapeHtml(indLabel(ind.name))}${cp}</span>
      ${vals}
      <span class="lg-act">
        <button class="lg-btn" data-eye="${safeName}" title="${off ? '显示' : '隐藏'}">${off ? '◌' : '◉'}</button>
        <button class="lg-btn" data-cfg="${safeName}" title="参数与颜色">⚙</button>
        <button class="lg-btn" data-rm="${safeName}" title="移除">✕</button>
      </span>
    </div>`;
  }).join('');

  box.innerHTML = `<button class="lg-head" title="展开/收起指标列表">${open ? '⌄' : '›'} 指标 <b>${list.length}</b></button>
    <div class="lg-body" ${open ? '' : 'hidden'}>${rows}</div>`;

  box.querySelector('.lg-head').onclick = (e) => {
    e.stopPropagation();
    state.legendOpen = !(state.legendOpen !== false);
    kvSet('ui:legend', { open: state.legendOpen });
    renderLegend();
  };

  box.querySelectorAll('[data-eye]').forEach(b => {
    b.onclick = (e) => {
      e.stopPropagation();
      const ind = indEntry(b.dataset.eye);
      if (!ind) return;
      try { chart.overrideIndicator({ name: ind.name, visible: ind.visible === false }); } catch {}
      refreshLegend();
      updateIndBadge();
      if (!$('indicatorPanel').hidden) renderIndicatorPanel();
    };
  });
  box.querySelectorAll('[data-cfg]').forEach(b => {
    b.onclick = (e) => { e.stopPropagation(); openIndSettings(b.dataset.cfg); };
  });
  box.querySelectorAll('[data-rm]').forEach(b => {
    b.onclick = async (e) => {
      e.stopPropagation();
      await removeChartIndicator(chart, b.dataset.rm);
      refreshLegend(); updateIndBadge();
      if (!$('indicatorPanel').hidden) renderIndicatorPanel();
    };
  });
}

const transparentColor = (c) => !c || /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)|transparent/i.test(String(c));

function toHex(c) {
  if (!c) return '#8adeff';
  if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(c)) return c.slice(0, 7);
  const m = /rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(c);
  if (!m) return '#8adeff';
  return '#' + [1, 2, 3].map(i => Number(m[i]).toString(16).padStart(2, '0')).join('');
}

/** 原生 Vela 指标：按 descriptor 的 inputsSchema 渲染参数表单 */
function renderNativeSettings(entry, ind) {
  const raw = ind?.raw;
  let cur = {};
  try { cur = typeof raw?.inputValues === 'function' ? (raw.inputValues() || {}) : (raw?.values || {}); } catch {}
  const vals = { ...(entry.defaultInputs || {}), ...cur };
  const schema = Array.isArray(entry.inputsSchema) ? entry.inputsSchema : [];
  const box = $('indSetInputs');
  if (!schema.length) {
    box.innerHTML = '<p class="ind-set-hint">这个 Vela 原生指标没有可调参数。</p>';
  } else {
    box.innerHTML = schema.map((d, i) => {
      const key = d.id || d.key || `p${i}`;
      const def = d.default ?? (entry.defaultInputs || {})[key];
      const v = vals[key] ?? def ?? '';
      const id = `ni_${i}`;
      const type = String(d.type || 'string').toLowerCase();
      const safeKey = escapeHtml(key);
      let ctl = '';
      if (type === 'bool' || type === 'boolean') {
        ctl = `<input type="checkbox" data-piname="${safeKey}" data-pitype="bool" id="${id}" ${v ? 'checked' : ''}>`;
      } else if (type === 'int' || type === 'int64') {
        ctl = `<input type="number" step="1" data-piname="${safeKey}" data-pitype="int" id="${id}" value="${escapeHtml(v)}" placeholder="${escapeHtml(def ?? '')}">`;
      } else if (type === 'float' || type === 'number' || type === 'double') {
        ctl = `<input type="number" step="any" data-piname="${safeKey}" data-pitype="float" id="${id}" value="${escapeHtml(v)}" placeholder="${escapeHtml(def ?? '')}">`;
      } else if (type === 'color') {
        const orig = String(v || def || '#8adeff');
        const alpha = /^#[0-9a-f]{8}$/i.test(orig) ? orig.slice(7) : '';
        ctl = `<input type="color" data-piname="${safeKey}" data-pitype="color" id="${id}" ${alpha ? `data-alpha="${alpha}"` : ''} value="${toHex(orig)}">`;
      } else {
        ctl = `<input type="text" data-piname="${safeKey}" data-pitype="string" id="${id}" value="${escapeHtml(v)}" placeholder="${escapeHtml(def ?? '')}">`;
      }
      const title = escapeHtml(d.title || key);
      return `<div class="ind-set-in"><span title="${title}">${title}</span>${ctl}</div>`;
    }).join('');
  }
  $('indSetLines').innerHTML = '<p class="ind-set-hint">Vela 原生指标的线条与显示由指标自带样式控制。</p>';
}

async function applyNativeSettings(name) {
  const chart = state.app?.chart;
  if (!chart || !isNativeIndicator(name)) return false;
  const before = indEntry(name);
  let base = {};
  try { base = typeof before?.raw?.inputValues === 'function' ? (before.raw.inputValues() || {}) : {}; } catch {}
  const inputs = { ...base, ...readPineInputs() };
  const visible = $('indSetVisible').checked;
  try { chart.overrideIndicator({ name, inputs, visible }); } catch (e) {
    updateStatus(`指标 ${name} 更新失败：${e?.message || e}`, true);
    return false;
  }
  await new Promise(resolve => setTimeout(resolve, 80));
  const after = indEntry(name);
  if (!after) { updateStatus(`指标 ${name} 更新失败`, true); return false; }
  let actual = {};
  try { actual = typeof after.raw?.inputValues === 'function' ? (after.raw.inputValues() || {}) : {}; } catch {}
  const bad = Object.entries(inputs).filter(([k, v]) => {
    if (!(k in actual)) return false;
    const av = actual[k];
    if (typeof v === 'number') return Math.abs(Number(av) - v) > 1e-9;
    return String(av) !== String(v);
  });
  if (bad.length) {
    updateStatus(`指标 ${name} 参数未生效：${bad.map(([k]) => k).join(', ')}`, true);
    return false;
  }
  state.indPrefs = { ...(state.indPrefs || {}), [name]: { inputs, visible } };
  await saveIndPrefs(state.indPrefs);
  updateStatus(`指标 ${indLabel(name)} 已更新 · ${Object.keys(inputs).length} 个参数`);
  refreshLegend();
  renderIndicatorPanel();
  closeIndSettings();
  return true;
}

async function openIndSettings(name) {
  const ind = indEntry(name);
  if (!ind) return;
  _indSetName = name;

  $('indSetHead').textContent = `${indLabel(name)} · ${name}`;
  const params = Array.isArray(ind.calcParams) ? ind.calcParams : [];
  $('indSetParams').value = params.join(', ');
  $('indSetVisible').checked = ind.visible !== false;

  // Vela 原生指标：走 inputsSchema 表单，不显示旧的 calcParams 行
  const native = nativeMeta(name);
  if (native) {
    _indSetPineId = null;
    if ($('indSetInputsTitle')) $('indSetInputsTitle').textContent = '原生参数';
    if ($('indSetInputsHint')) $('indSetInputsHint').textContent = '来自 Vela 原生指标自带的 inputsSchema；改完点「应用」重算。';
    $('indSetPineSrc').textContent = `(${native.title || native.name})`;
    $('indSetPineBox').hidden = false;
    $('indSetParamsRow').hidden = true;
    $('indSetParamsHint').hidden = true;
    renderNativeSettings(native, ind);
    $('indSettingsPanel').hidden = false;
    $('btnIndicator')?.classList.remove('on');
    if (!$('indicatorPanel').hidden) { $('indicatorPanel').hidden = true; }
    return;
  }

  // Pine 自编指标：参数来自脚本 input.*，线条来自 plot 序列，走专门的面板
  let pineRec = /^PINE_/.test(name) ? state.pine?.findByIndName?.(name) : null;
  if (!pineRec && /^PINE_/.test(name)) {
    const m = state.pineMap?.[name];
    const figs = (ind.figures || []).map(f => f.key);
    if (m || figs.length) {
      pineRec = {
        id: m?.id || null,
        name: m?.name || 'Pine 指标',
        indName: name,
        names: figs,
        lineStyles: (ind.styles?.lines || []).map(l => ({ color: l.color, size: l.size, style: l.style }))
      };
    }
  }
  $('indSetPineBox').hidden = !pineRec;
  $('indSetParamsRow').hidden = !!pineRec;
  $('indSetParamsHint').hidden = !!pineRec;
  _indSetPineId = pineRec?.id || null;
  if (pineRec) {
    await openPineSettings(pineRec, ind);
    $('indSettingsPanel').hidden = false;
    $('btnIndicator')?.classList.remove('on');
    if (!$('indicatorPanel').hidden) { $('indicatorPanel').hidden = true; }
    return;
  }

  const given = ind.styles?.lines || [];
  const palette = indicatorPalette();
  const prefs = state.indPrefs?.[name];
  const lines = params.map((_, i) => ({
    color: toHex(given[i]?.color || prefs?.lines?.[i]?.color || palette[i % palette.length]),
    size: given[i]?.size ?? prefs?.lines?.[i]?.size ?? 1,
    style: given[i]?.style || prefs?.lines?.[i]?.style || 'solid',
    hidden: (typeof given[i]?.color === 'string' && given[i].color
      ? transparentColor(given[i].color)
      : false) || !!prefs?.lines?.[i]?.hidden
  }));
  renderIndSetLines(lines, params);

  $('indSetParams').oninput = () => {
    const ps = readParams();
    const cur = readLines();
    const next = ps.map((_, i) => cur[i] || { color: palette[i % palette.length], size: 1, style: 'solid', hidden: false });
    renderIndSetLines(next, ps);
  };

  $('indSettingsPanel').hidden = false;
  $('btnIndicator')?.classList.remove('on');
  if (!$('indicatorPanel').hidden) { $('indicatorPanel').hidden = true; }
  $('indSetParams').focus();
}

/** Pine 指标设置：脚本 input.* 全量参数 + 每条 plot 的线条样式 */
async function openPineSettings(rec, ind) {
  const entry = rec.src ? rec : (rec.id ? (await libList()).find(e => e.id === rec.id) : null);
  const src = entry?.src || '';
  const declared = parseInputs(src);
  const cur = entry?.inputs || {};
  const colorConstants = Object.fromEntries([...src.matchAll(/^\s*([A-Za-z_]\w*)\s*=\s*(#[0-9a-fA-F]{6})\b/gm)]
    .map(([, key, hex]) => [key, hex]));
  if ($('indSetInputsTitle')) $('indSetInputsTitle').textContent = '脚本参数';
  if ($('indSetInputsHint')) $('indSetInputsHint').innerHTML = '来自脚本里的 <code>input.*</code> 声明；改完点「应用」重算。留空表示用脚本默认值。';
  $('indSetPineSrc').textContent = entry ? `(${entry.name})` : '';

  const SOURCES = ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4'];
  const box = $('indSetInputs');
  if (!entry) {
    box.innerHTML = '<p class="ind-set-hint">找不到对应的脚本条目（可能已从脚本库删除），无法改参数。</p>';
  } else if (!declared.length) {
    box.innerHTML = '<p class="ind-set-hint">这个脚本没有 input.* 声明，参数写死在源码里。</p>';
  } else {
    box.innerHTML = declared.map((d, i) => {
      const v = cur[d.name] ?? d.def;
      const id = `pi_${i}`;
      let ctl = '';
      const nameAttr = escapeHtml(d.name), typeAttr = escapeHtml(d.type);
      if (Array.isArray(d.options) && d.options.length) {
        // Pine 的 input.string(..., options=[...]) 用下拉
        const cur = String(v ?? d.def ?? '');
        const list = d.options.includes(cur) ? d.options : [cur, ...d.options];
        ctl = `<select data-piname="${nameAttr}" data-pitype="string" id="${id}">${list
          .map(o => `<option value="${escapeHtml(o)}" ${o === cur ? 'selected' : ''}>${escapeHtml(o)}</option>`)
          .join('')}</select>`;
      } else if (d.type === 'bool') {
        ctl = `<input type="checkbox" data-piname="${nameAttr}" data-pitype="bool" id="${id}" ${v ? 'checked' : ''}>`;
      } else if (d.type === 'int' || d.type === 'float') {
        const min = d.min != null ? `min="${escapeHtml(d.min)}"` : '';
        const max = d.max != null ? `max="${escapeHtml(d.max)}"` : '';
        const step = d.step != null ? `step="${escapeHtml(d.step)}"` : (d.type === 'int' ? 'step="1"' : 'step="any"');
        ctl = `<input type="number" ${min} ${max} ${step} data-piname="${nameAttr}" data-pitype="${typeAttr}" id="${id}" value="${escapeHtml(v ?? '')}" placeholder="${escapeHtml(d.def ?? '')}">`;
      } else if (d.type === 'source') {
        const opts = SOURCES.includes(String(v)) ? SOURCES : [String(v), ...SOURCES];
        ctl = `<select data-piname="${nameAttr}" data-pitype="source" id="${id}">${[...new Set(opts)]
          .map(o => `<option ${o === v ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select>`;
      } else if (d.type === 'timeframe') {
        ctl = `<input type="text" data-piname="${nameAttr}" data-pitype="timeframe" id="${id}" value="${escapeHtml(v ?? '')}" placeholder="如 5 / 15 / 60 / 240 / D（留空=当前周期）">`;
      } else if (d.type === 'color') {
        ctl = `<input type="color" data-piname="${nameAttr}" data-pitype="color" id="${id}" value="${escapeHtml(toHex(colorConstants[String(v)] || String(v || '#aceaff')))}">`;
      } else {
        ctl = `<input type="text" data-piname="${nameAttr}" data-pitype="string" id="${id}" value="${escapeHtml(v ?? '')}" placeholder="${escapeHtml(d.def ?? '')}">`;
      }
      let range = '';
      if (d.min != null && d.max != null) range = ` <span class="t">${escapeHtml(d.min)}~${escapeHtml(d.max)}</span>`;
      else if (d.min != null) range = ` <span class="t">≥${escapeHtml(d.min)}</span>`;
      else if (d.max != null) range = ` <span class="t">≤${escapeHtml(d.max)}</span>`;
      return `<div class="ind-set-in"><span title="${escapeHtml(d.tooltip || d.title)}">${escapeHtml(d.title)}</span>${ctl}${range}</div>`;
    }).join('');
  }

  // 线条：来自 plot 名
  const names = rec.names || [];
  const saved = rec.lineStyles || [];
  const palette = indicatorPalette();
  const lines = names.map((n, i) => ({
    name: n,
    color: toHex(saved[i]?.color && saved[i].color !== 'rgba(0,0,0,0)' ? saved[i].color : palette[i % palette.length]),
    size: saved[i]?.size ?? 1,
    style: saved[i]?.style || 'solid',
    hidden: transparentColor(saved[i]?.color)
  }));
  if (!names.length) {
    $('indSetLines').innerHTML = '<p class="ind-set-hint">这个脚本没有 plot()：内容都是绘图对象（表格/线/标签），直接画在图上，没有可调配的数值线。</p>';
  } else {
    renderIndSetLines(lines, names);
  }
}

/** 读 Pine 面板里的 input 值（按声明类型转） */
function readPineInputs() {
  const out = {};
  for (const el of $('indSetInputs').querySelectorAll('[data-piname]')) {
    const name = el.dataset.piname, type = el.dataset.pitype;
    if (type === 'bool') out[name] = el.checked;
    else if (type === 'int') { const n = parseInt(el.value, 10); if (Number.isFinite(n)) out[name] = n; }
    else if (type === 'float') { const n = parseFloat(el.value); if (Number.isFinite(n)) out[name] = n; }
    else if (type === 'timeframe') { out[name] = String(el.value || '').trim(); }
    else if (type === 'color') {
      let v = String(el.value || '');
      if (el.dataset.alpha && /^#[0-9a-f]{6}$/i.test(v)) v += el.dataset.alpha;
      out[name] = v;
    }
    else if (el.value !== '') out[name] = el.value;
  }
  return out;
}

async function applyPineSettings() {
  const pine = state.pine;
  const name = _indSetName;
  if (!pine) return false;
  const current = pine.findByIndName(name);
  const entryId = current?.id || _indSetPineId;
  const inputs = readPineInputs();
  const lineStyles = readLines();
  const stored = entryId ? (await libList()).find(e => e.id === entryId) : null;
  const entry = current?.src ? { ...stored, id: current.id, name: current.name, src: current.src, overlay: current.overlay } : stored;
  if (!entry) { updateStatus('找不到这个 Pine 脚本（可能已被删除）', true); return false; }

  entry.inputs = inputs;
  entry.lineStyles = lineStyles;

  const r = await pine.apply(entry);
  if (!r.ok) { updateStatus(`Pine 重算失败：${r.error}`, true); return false; }
  if (stored) await libSave({ ...stored, inputs, lineStyles });
  await (await import('./pineUi.js')).persistApplied(pine);
  updateIndBadge();
  refreshLegend();
  renderIndicatorPanel();
  renderAlerts(r.alerts || [], entry.name);
  updateStatus(`Pine「${entry.name}」已更新 · ${Object.keys(inputs).length} 个参数`);
  closeIndSettings();
  return true;
}

function renderIndSetLines(lines, params) {
  const box = $('indSetLines');
  if (!lines.length) { box.innerHTML = '<p class="ind-set-hint">这个指标没有可调线条样式。</p>'; return; }
  const styles = [['solid', '实线'], ['dashed', '虚线'], ['dotted', '点线']];
  box.innerHTML = lines.map((l, i) => `
    <div class="ind-set-line" data-i="${i}">
      <button class="eye ${l.hidden ? 'off' : ''}" title="显示/隐藏这条线">${l.hidden ? '◌' : '◉'}</button>
      <input type="color" value="${toHex(l.color)}">
      <input type="number" min="0.5" max="6" step="0.5" value="${l.size ?? 1}">
      <select>${styles.map(([v, t]) => `<option value="${v}" ${l.style === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <span class="sep">${escapeHtml(typeof params[i] === 'string' ? params[i] : (params[i] != null ? `(${params[i]})` : ''))}</span>
    </div>`).join('');
  box.querySelectorAll('.eye').forEach(b => {
    b.onclick = () => {
      b.classList.toggle('off');
      const on = b.classList.contains('off');
      b.textContent = on ? '◌' : '◉';
    };
  });
}

function readParams() {
  return ($('indSetParams').value || '').split(/[,，\s]+/).map(Number).filter(n => Number.isFinite(n) && n > 0);
}

function readLines() {
  return [...$('indSetLines').querySelectorAll('.ind-set-line')].map(r => ({
    color: r.querySelector('input[type=color]').value,
    size: Number(r.querySelector('input[type=number]').value) || 1,
    style: r.querySelector('select').value,
    hidden: r.querySelector('.eye').classList.contains('off')
  }));
}

async function applyIndSettings() {
  const chart = state.app?.chart;
  const name = _indSetName;
  if (!chart || !name) return false;
  if (isNativeIndicator(name)) return applyNativeSettings(name);
  if (/^PINE_/.test(name) && state.pine?.findByIndName?.(name)) return applyPineSettings();
  const calcParams = readParams();
  const lines = readLines();
  const visible = $('indSetVisible').checked;

  const patch = { name, paneId: indEntry(name)?.paneId, visible };
  if (calcParams.length) patch.calcParams = calcParams;
  if (lines.length) {
    patch.styles = { lines: lines.map(l => ({ color: l.hidden ? 'rgba(0,0,0,0)' : l.color, size: l.size, style: l.style })) };
  }
  try { chart.overrideIndicator(patch); } catch {}

  const after = indEntry(name);
  const ok = !!after && (!patch.calcParams || patch.calcParams.join(',') === (after.calcParams || []).join(','));
  if (!ok) { updateStatus(`指标 ${name} 更新失败（参数不合法？）`, true); return false; }

  state.indPrefs = { ...(state.indPrefs || {}), [name]: { calcParams, lines, visible } };
  await saveIndPrefs(state.indPrefs);
  updateStatus(`指标 ${name} 已更新 · ${calcParams.join(',') || '-'}${visible ? '' : ' · 已隐藏'}`);
  refreshLegend();
  renderIndicatorPanel();
  closeIndSettings();
  return true;
}

function closeIndSettings() {
  $('indSettingsPanel').hidden = true;
  _indSetName = null;
}

function wireIndSettings() {
  $('indSetApply').onclick = () => applyIndSettings();
  $('indSetCancel').onclick = closeIndSettings;
  $('indSetClose').onclick = closeIndSettings;
  $('indSetParams').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyIndSettings(); });
  $('indSetInputs').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyIndSettings(); });
  $('indSetReset').onclick = async () => {
    const name = _indSetName;
    const pine = state.pine;
    if (!name) return;
    if (isNativeIndicator(name)) {
      if (state.indPrefs) { delete state.indPrefs[name]; await saveIndPrefs(state.indPrefs); }
      const chart = state.app?.chart;
      try { chart.removeIndicator({ name }); } catch {}
      toggleNativeIndicator(chart, name, null);
      updateIndBadge(); renderIndicatorPanel(); refreshLegend(); closeIndSettings();
      updateStatus(`指标 ${indLabel(name)} 已恢复默认`);
      return;
    }
    // Pine：恢复 = 清掉保存的 inputs / 线条，回到脚本默认值
    let pineRec = /^PINE_/.test(name) ? pine?.findByIndName?.(name) : null;
    if (!pineRec && /^PINE_/.test(name)) {
      const ind = indEntry(name);                 // 之前漏了这行：ind 未定义 → 点「恢复」直接 ReferenceError
      const m = state.pineMap?.[name];
      const figs = (ind?.figures || []).map(f => f.key);
      if (m || figs.length) {
        pineRec = {
          id: m?.id || null,
          name: m?.name || 'Pine 指标',
          indName: name,
          names: figs,
          lineStyles: (ind?.styles?.lines || []).map(l => ({ color: l.color, size: l.size, style: l.style }))
        };
      }
    }
    if (pineRec && pine) {
      const stored = (await libList()).find(e => e.id === pineRec.id);
      const entry = pineRec.src ? { ...stored, id: pineRec.id, name: pineRec.name, src: pineRec.src, overlay: pineRec.overlay } : stored;
      if (!entry) { updateStatus('找不到这个 Pine 脚本', true); return; }
      const reset = { inputs: {}, lineStyles: [] };
      const r = await pine.apply({ ...entry, ...reset });
      if (!r.ok) { updateStatus(`Pine 重算失败：${r.error}`, true); return; }
      if (stored) await libSave({ ...stored, ...reset });
      await (await import('./pineUi.js')).persistApplied(pine);
      updateIndBadge(); refreshLegend(); renderIndicatorPanel(); closeIndSettings();
      updateStatus('Pine 指标已恢复脚本默认值');
      return;
    }
    if (state.indPrefs) { delete state.indPrefs[name]; await saveIndPrefs(state.indPrefs); }
    const chart = state.app?.chart;
    try { chart.removeIndicator({ name }); } catch {}
    toggleBuiltin(chart, name, OVERLAY_INDS.has(name), null);
    renderIndicatorPanel();
    refreshLegend();
    updateStatus(`指标 ${name} 已恢复默认`);
    closeIndSettings();
  };
}
/* ---------------- 指标库 ---------------- */

function indLabel(name) {
  if (IND_LABELS[name]) return IND_LABELS[name];
  const metaLabel = CUSTOM_META?.[name]?.label;
  if (metaLabel) return metaLabel;
  const native = nativeMeta(name);
  if (native) return native.label;
  if (/^PINE_/.test(name)) {
    const rec = state.pine?.findByIndName?.(name);
    if (rec?.name) return rec.name;
    const m = state.pineMap?.[name];
    return m?.name || 'Pine 指标';
  }
  return name;
}

async function removeChartIndicator(chart, name) {
  const pine = state.pine;
  const script = pine?.findByIndName(name);
  if (script) {
    const { removeAppliedPine } = await import('./pineUi.js');
    await removeAppliedPine(script.id, pine);
    renderPineApplied();
  } else {
    try { chart.removeIndicator({ name }); } catch {}
  }
}

async function toggleSmcPreset(preset, button) {
  const pine = state.pine;
  if (!state.app || !pine) { updateStatus('先加载行情数据'); return; }
  if (!preset) { updateStatus('未知的 SMC 指标', true); return; }
  button.disabled = true;
  try {
    const { persistApplied, removeAppliedPine } = await import('./pineUi.js');
    const mounted = pine.list().some(item => item.id === preset.id);
    if (mounted) {
      if (!await removeAppliedPine(preset.id, pine)) throw new Error('指标移除失败');
      updateStatus(`已移除 ${preset.label}`);
    } else {
      button.textContent = '加载中…';
      updateStatus(`正在加载 ${preset.label}（首次可能较慢）`);
      // Paint the busy state before the Pine engine starts heavy synchronous work.
      await new Promise(resolve => requestAnimationFrame(resolve));
      const entry = await loadSmcPreset(preset.id);
      const result = await pine.apply(entry);
      if (!result.ok) throw new Error(result.error || '脚本执行失败');
      await persistApplied(pine);
      state.app?.flashIndicatorLoading?.(320);
      updateStatus(`已添加 ${preset.label}`);
    }
    renderPineApplied();
    updateIndBadge();
    refreshLegend();
  } catch (err) {
    updateStatus(`${preset.label} 失败：${err?.message || err}`, true);
  } finally {
    button.disabled = false;
    renderIndicatorPanel();
  }
}

function updateIndBadge() {
  const n = state.app ? (state.app.chart.getIndicators?.() || []).length : 0;   // [vela] P4 接 chart.indicators()
  const b = $('indBadge');
  b.textContent = String(n);
  b.hidden = n === 0;
}

const IND_CAT_ICONS = {
  fav: '★', combos: '▤', pine: '{ }', 'vela-all': '◈', 'vela-trend': '↗', 'vela-momentum': '∿',
  'vela-volatility': '≈', 'vela-volume': '▮', 'vela-structure': '⌗', key: '◎', flow: '≡',
  smc: '◆', ma: '〰', general: '⚙'
};

async function renderIndicatorPanel() {
  const chart = state.app?.chart;
  if (!chart) return;
  const active = activeNames(chart);

  // 已上图
  $('indCount').textContent = active.length ? `${active.length} 个` : '空';
  $('indActive').innerHTML = active.length
    ? active.map(name => {
      const key = escapeHtml(name);
      return `<div class="t"><span>${escapeHtml(indLabel(name))} <span class="muted">${key}</span></span>
        <span class="act"><button class="ghost" data-cfg="${key}" title="参数与颜色">⚙</button><button class="ghost" data-rm="${key}">移除</button></span></div>`;
    }).join('')
    : '<div class="muted">还没有指标</div>';
  $('indActive').querySelectorAll('button[data-rm]').forEach(b => {
    b.onclick = async () => {
      await removeChartIndicator(chart, b.dataset.rm);
      updateIndBadge();
      renderIndicatorPanel();
    };
  });
  $('indActive').querySelectorAll('button[data-cfg]').forEach(b => {
    b.onclick = (e) => { e.stopPropagation(); openIndSettings(b.dataset.cfg); };
  });
  refreshLegend();

  const q = (state.indQuery || '').trim();
  const ql = q.toLowerCase();
  const allItems = builtinList();
  const nativeItems = allItems.filter(i => i.native);
  if (!state.indCat || !IND_CATS.some(c => c.key === state.indCat)) state.indCat = 'vela-all';
  const cat = state.indCat || 'vela-all';

  // 分类计数（侧栏胶囊）
  let pineLen = 0;
  try { pineLen = (await libList()).length; } catch {}
  const counts = {};
  for (const c of IND_CATS) counts[c.key] = 0;
  counts.fav = allItems.filter(i => (state.indFavs || []).includes(i.name)).length;
  counts.combos = (state.indCombos || []).length;
  counts.pine = pineLen;
  counts['vela-all'] = nativeItems.length;
  for (const it of allItems) { if (Object.prototype.hasOwnProperty.call(counts, it.cat)) counts[it.cat]++; }

  const groups = [];
  for (const c of IND_CATS) {
    let g = groups.find(x => x.name === c.group);
    if (!g) { g = { name: c.group || '', list: [] }; groups.push(g); }
    g.list.push(c);
  }
  $('indCats').innerHTML = groups.map(g => `
    <div class="ind-cat-group">
      ${g.name ? `<div class="ind-cat-h">${escapeHtml(g.name)}</div>` : ''}
      ${g.list.map(c => `<button type="button" class="ind-cat ${(!q && cat === c.key) ? 'on' : ''}" data-cat="${c.key}" title="${escapeHtml(c.label)}">
        <span class="ind-cat-ico">${IND_CAT_ICONS[c.key] || '•'}</span>
        <span class="ind-cat-label">${escapeHtml(c.label)}</span>
        <b class="n">${counts[c.key] ?? 0}</b>
      </button>`).join('')}
    </div>`).join('');
  $('indCats').querySelectorAll('.ind-cat').forEach(b => {
    b.onclick = () => { state.indCat = b.dataset.cat; renderIndicatorPanel(); };
  });
  $('indPeriod').textContent = state.app?.periodKey || '1m';
  const info = $('indInfoText');
  if (info) {
    const p = state.profile;
    info.textContent = p
      ? `${p.symbol} 当前窗口读取 ${p.first ? fmtDay(p.first) : '—'} → ${p.last ? fmtDay(p.last) : '—'} 的 1 分钟历史，支持切换周期分析与复盘。`
      : '导入数据后可以在这里管理 Pine 脚本。';
  }

  const box = $('indList');
  box.innerHTML = '';
  $('indNewPine').hidden = cat !== 'pine' || !!q;
  $('indPineFoot').hidden = cat !== 'pine' || !!q;
  $('indSaveCombo').hidden = cat === 'pine';
  if (cat === 'pine') $('indSearch').placeholder = '搜索名称或账号';
  else if (String(cat).startsWith('vela')) $('indSearch').placeholder = '搜索 Vela 指标，如 RSI、均线、VWAP';
  else $('indSearch').placeholder = '搜索全部指标，如 EMA、均线、VWAP';

  const setMeta = (label, n, unit = '个指标') => {
    $('indTotal2').textContent = label;
    $('indTotal')?.remove?.();
    const meta = document.querySelector('.ind-meta-txt');
    if (meta) meta.innerHTML = `${escapeHtml(label)} · <b id="indTotal">${escapeHtml(n)}</b> ${escapeHtml(unit)}`;
  };

  // Pine / 自编
  if (!q && cat === 'pine') {
    const lib = await libList();
    $('indNewPine').hidden = false;
    $('indPineFoot').hidden = false;
    $('indSaveCombo').hidden = true;
    $('indSearch').placeholder = '搜索名称或账号';
    setMeta('我的指标', lib.length, '个');
    if (!lib.length) {
      box.innerHTML = `<div class="ind-empty-card">
        <b>编译一次，随时取用</b>
        <p>Pine 编译成功后自动保存到本机指标库，下次打开直接添加，不用重新粘贴。</p>
      </div>`;
      return;
    }
    for (const e of lib) {
      const on = state.pine?.list().some(x => x.id === e.id);
      const row = document.createElement('div');
      row.className = 'ind-item ind-pine-row' + (on ? ' on' : '');
      row.innerHTML = `<div class="ind-card-head"><span class="ind-ico">${IND_CAT_ICONS.pine}</span><span class="ind-tag">PINE</span><span class="rate">★★★★<span class="off">☆</span></span></div>
        <span class="nm"><b>${escapeHtml(e.name)}</b><small>${e.overlay ? '主图' : '子图'} · ${(e.src || '').length} 字符${e.savedAt ? ' · ' + new Date(e.savedAt).toLocaleDateString('zh-CN') : ''}</small></span>
        <span class="act">
          <button class="star" data-edit="${escapeHtml(e.id)}" title="在编辑器里打开">✎</button>
          <button class="add ${on ? 'on' : ''}" data-add="${escapeHtml(e.id)}">${on ? '已添加' : '+ 添加'}</button>
        </span>`;
      row.querySelector('[data-add]').onclick = async () => {
        const pine = state.pine;
        if (!pine) return;
        const { persistApplied, removeAppliedPine } = await import('./pineUi.js');
        if (on) await removeAppliedPine(e.id, pine);
        else {
          const r = await pine.apply({ ...e });
          if (!r.ok) updateStatus(`Pine 失败：${r.error}`);
          else await persistApplied(pine);
        }
        renderPineApplied();
        updateIndBadge();
        renderIndicatorPanel();
      };
      row.querySelector('[data-edit]').onclick = () => {
        state.pineEntry = { ...e };
        $('pineName').value = e.name;
        $('pineSrc').value = e.src || '';
        $('stratPanel').hidden = true;
        $('pinePanel').hidden = false;
        $('indicatorPanel').hidden = true;
        $('btnIndicator').classList.remove('on');
        renderInputs(parseInputs(e.src || ''), e.inputs || {});
      };
      box.appendChild(row);
    }
    return;
  }

  // 组合模板分类
  if (!q && cat === 'combos') {
    const combos = state.indCombos || [];
    setMeta('组合模板', combos.length);
    if (!combos.length) {
      box.innerHTML = '<div class="ind-empty-card"><b>还没有组合</b><p>调好一套指标后点上面「保存当前组合」，以后可以一键应用。</p></div>';
      return;
    }
    for (const c of combos) {
      const row = document.createElement('div');
      row.className = 'ind-item combo-row';
      row.innerHTML = `<div class="ind-card-head"><span class="ind-ico">▤</span><span class="ind-tag">COMBO</span><span class="rate">★★★★<span class="off">☆</span></span></div>
        <span class="nm"><b>${escapeHtml(c.name)}</b><small>${escapeHtml((c.items || []).map(indLabel).join(' · '))}</small></span>
        <span class="act"><button class="add" data-use="${escapeHtml(c.id)}">应用</button>
        <button class="add" data-del="${escapeHtml(c.id)}">删除</button></span>`;
      row.querySelector('[data-use]').onclick = () => applyIndicatorCombo(chart, c);
      let armed = false;
      row.querySelector('[data-del]').onclick = async (e) => {
        if (!armed) { armed = true; e.target.textContent = '再点一次'; setTimeout(() => { armed = false; e.target.textContent = '删除'; }, 3000); return; }
        state.indCombos = await removeCombo(c.id);
        renderIndicatorPanel();
      };
      box.appendChild(row);
    }
    return;
  }

  // 指标列表（搜索时跨全部分类）
  let items;
  if (q) items = allItems.filter(i => i.label.toLowerCase().includes(ql) || i.name.toLowerCase().includes(ql) || (i.desc || '').toLowerCase().includes(ql) || (i.title || '').toLowerCase().includes(ql));
  else if (cat === 'fav') items = allItems.filter(i => (state.indFavs || []).includes(i.name));
  else if (cat === 'vela-all') items = nativeItems;
  else items = allItems.filter(i => i.cat === cat);

  const catLabel = IND_CATS.find(c => c.key === cat)?.label || '当前分类';
  setMeta(q ? `搜索「${q}」` : catLabel, items.length);

  if (!items.length) {
    const emptyText = q ? '没有匹配的指标'
      : cat === 'fav' ? '还没有收藏，点指标卡片上的 ☆ 收藏。'
      : cat === 'flow' ? '订单流指标需要逐笔/成交量数据；当前数据源 volume 为 0，暂不可用。'
      : '这一分类还没有指标';
    box.innerHTML = `<div class="ind-empty">${escapeHtml(emptyText)}</div>`;
    return;
  }

  for (const it of items) {
    const on = it.pine
      ? !!state.pine?.list().some(item => item.id === it.name)
      : (active.includes(it.name) || active.includes('TT_' + it.name));
    const fav = (state.indFavs || []).includes(it.name);
    const full = Math.floor(it.rate ?? 3.5);
    const tag = it.native ? 'VELA 原生' : it.pine ? 'LUXALGO' : it.custom ? '本地' : '内置';
    const icon = it.native ? (IND_CAT_ICONS[it.cat] || '◈') : it.pine ? (IND_CAT_ICONS.smc || '◆') : (IND_CAT_ICONS[it.cat] || '•');
    const row = document.createElement('div');
    row.className = 'ind-item' + (on ? ' on' : '') + (it.native ? ' ind-native' : '');
    row.innerHTML = `<div class="ind-card-head"><span class="ind-ico">${escapeHtml(icon)}</span><span class="ind-tag">${escapeHtml(tag)}</span><span class="rate">${'★'.repeat(full)}<span class="off">${'☆'.repeat(5 - full)}</span></span></div>
      <span class="nm"><b>${escapeHtml(it.label)}</b><small>${escapeHtml(it.desc || it.name)}</small></span>
      <span class="act">
        <button class="star ${fav ? 'on' : ''}" data-fav="${escapeHtml(it.name)}" title="${fav ? '取消收藏' : '收藏'}">${fav ? '★' : '☆'}</button>
        <button class="add ${on ? 'on' : ''}" data-add="${escapeHtml(it.name)}" title="${on ? '点击移除' : '添加到图上'}">${on ? '已添加' : '+ 添加'}</button>
      </span>`;
    row.querySelector('[data-fav]').onclick = async (e) => {
      e.stopPropagation();
      const set = new Set(state.indFavs || []);
      set.has(it.name) ? set.delete(it.name) : set.add(it.name);
      state.indFavs = [...set];
      await saveFavs(state.indFavs);
      renderIndicatorPanel();
    };
    row.querySelector('[data-add]').onclick = () => {
      if (it.pine) { toggleSmcPreset(SMC_PRESET_BY_ID[it.name], row.querySelector('[data-add]')); return; }
      let added = false;
      if (it.native) {
        added = toggleNativeIndicator(chart, it.name, state.indPrefs?.[it.name]);
        refreshLegend();
      } else {
        added = toggleBuiltin(chart, it.name, it.overlay, state.indPrefs?.[it.name]);
      }
      if (added) state.app?.flashIndicatorLoading?.(260);
      updateIndBadge();
      renderIndicatorPanel();
    };
    box.appendChild(row);
  }
}

let applyingCombo = false;
async function applyIndicatorCombo(chart, combo) {
  if (applyingCombo) return;
  const pine = state.pine;
  applyingCombo = true;
  try {
    const { persistApplied } = await import('./pineUi.js');
    const { applied, failed } = await applyCombo(chart, combo, pine);
    await persistApplied(pine);
    const missing = failed.length ? ` · 未恢复 ${failed.map(indLabel).join('、')}` : '';
    updateStatus(`已应用组合「${combo.name}」· ${applied} 个指标${missing}`, !!failed.length);
    renderPineApplied(); updateIndBadge(); refreshLegend(); renderIndicatorPanel();
  } catch (error) {
    updateStatus(`应用组合失败：${error.message}`, true);
  } finally {
    applyingCombo = false;
  }
}

function wireIndicatorPanel() {
  $('btnIndicator').onclick = async () => {
    const el = $('indicatorPanel');
    el.hidden = !el.hidden;
    $('btnIndicator').classList.toggle('on', !el.hidden);
    if (!el.hidden) {
      $('stratPanel').hidden = true;
      $('pinePanel').hidden = true;
      await renderIndicatorPanel();
      updateIndBadge();
    }
  };
  $('closeIndicator').onclick = () => closeIndicatorPanel();

  $('indSearch').oninput = () => {
    state.indQuery = $('indSearch').value;
    renderIndicatorPanel();
  };
  $('btnShot') ? ($('btnShot').onclick = copyWindowShot) : null;
  $('indRefresh').onclick = async () => {
    state.manifest = null;
    await renderIndicatorPanel();
    updateStatus('指标库已刷新');
  };
  $('indNewPine').onclick = async () => {
    state.indCat = 'pine';
    // Pine 编辑器和指标库都贴右边，开一个要关另一个，否则编辑器被盖住（看起来像"点了没反应"）
    $('indicatorPanel').hidden = true;
    $('btnIndicator')?.classList.remove('on');
    $('stratPanel').hidden = true;
    $('pinePanel').hidden = false;
    $('pineSrc').value = $('pineSrc').value || SAMPLE_PINE;
    renderInputs(parseInputs($('pineSrc').value), {});
  };

  // 保存当前组合
  $('indSaveCombo').onclick = () => {
    const form = $('indComboForm');
    form.hidden = !form.hidden;
    if (!form.hidden) { $('indComboName').value = ''; $('indComboName').focus(); }
  };
  $('indComboCancel').onclick = () => { $('indComboForm').hidden = true; };
  const doSaveCombo = async () => {
    const chart = state.app?.chart;
    if (!chart) return;
    try {
      const c = await saveComboFromChart(chart, $('indComboName').value, state.indPrefs, state.pine);
      state.indCombos = await loadCombos();
      $('indComboForm').hidden = true;
      state.indCat = 'combos';
      renderIndicatorPanel();
      updateStatus(`已保存组合「${c.name}」· ${c.items.length} 个指标`);
    } catch (e) { updateStatus(`保存组合失败：${e.message}`, true); }
  };
  $('indComboOk').onclick = doSaveCombo;
  $('indComboName').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSaveCombo(); });

  // 旧版静态 chips 若还存在，兼容绑定
  $('indCats').querySelectorAll('.ind-cat').forEach(b => {
    b.onclick = () => { state.indCat = b.dataset.cat; renderIndicatorPanel(); };
  });
}

/* ---- 对外接口：main.js 只留同名薄壳，既有调用点不动 ---- */
export {
  renderLegend, refreshLegend, wireLegendHover, updateIndBadge,
  renderIndicatorPanel, wireIndicatorPanel, wireIndSettings, closeIndSettings,
};
