// 历史数据下载：Dukascopy → 本地服务的 /api/duka/* → 走同一套 CSV 导入管线
// 服务端负责 LZMA 解压、按天缓存、重试退避；浏览器只负责进度与导入
import { startJob, pollJob, fetchJobCsv, cancelJob, jobUnitOf } from './dlJob.js';
import { t as tr } from './i18n.js';
import { escapeHtml } from './html.js';

const DL = {
  instruments: null,
  apiOk: null,
  appendMode: false,
  picked: null,
  jobId: null,
  timer: null,
  abort: null,
  notify: null,           // 自动补缺口时把进度镜像到状态栏（手动模式下为 null）
  cancelled: false,       // 用户点了取消（补洞流程要据此停下，而不是跳下一段）
  failed: null,           // 最近一次任务的失败原因（补洞流程据此中止剩余段）
  jobPrice: null,         // 本次任务实际用的价格类型（BID/ASK），跟档案走
  jobFrom: null,          // 本次任务实际区间（补洞时 UI 日期框可能不是它）
  jobTo: null
};

function dlMsg(text, isErr = false) {
  const el = document.getElementById('dlMsg');
  if (el) { el.textContent = text || ''; el.classList.toggle('err', !!isErr); }
  try { DL.notify?.(text || '', isErr); } catch {}
}

async function dlInstruments() {
  // 搜索用前端内置清单（不依赖服务）；服务端列表只用于补全说明
  if (!DL.instruments) {
    const { INSTRUMENTS } = await import('./instruments.js');
    DL.instruments = INSTRUMENTS;
  }
  return DL.instruments;
}

/** 探测下载接口是否可用（服务是不是 tools/serve.py） */
async function dlApiReady() {
  if (DL.apiOk != null) return DL.apiOk;
  try {
    const res = await fetch('/api/instruments', { cache: 'no-store' });
    DL.apiOk = res.ok;
  } catch { DL.apiOk = false; }
  return DL.apiOk;
}

function dlRenderResults(list) {
  const box = document.getElementById('dlResults');
  if (!box) return;
  if (!list.length) { box.innerHTML = `<div class="dl-empty">${escapeHtml(tr('down.noMatch'))}</div>`; box.hidden = false; return; }
  box.innerHTML = list.map(s => `<button class="dl-opt" data-code="${s.code}">
      <b>${s.code}</b><span>${s.name}</span><em>${s.category} · ${s.source === 'binance' ? 'BINANCE' : 'DUKA'}</em>
    </button>`).join('');
  box.hidden = false;
  box.querySelectorAll('.dl-opt').forEach(b => {
    b.onclick = () => {
      const s = DL.instruments.find(x => x.code === b.dataset.code);
      DL.picked = s;
      document.getElementById('dlSymbol').textContent = s.code;
      document.getElementById('dlName').textContent =
        tr('down.selectedInfo', { name: s.name, category: s.category, source: s.source === 'binance' ? tr('down.binanceArchive') : 'Dukascopy' });
      const priceSel = document.getElementById('dlPrice');
      priceSel.disabled = s.source === 'binance';
      priceSel.title = s.source === 'binance' ? tr('down.binanceOnlyTradePrice') : '';
      box.hidden = true;
      document.getElementById('dlSearch').value = s.code;
      dlMsg('');
      dlSyncAppendBtn();                       // 选中后刷新「补到昨天」状态
    };
  });
}

let _dlSeq = 0;
async function dlSearch(term) {
  const seq = ++_dlSeq;                        // focus 与 input 会并发触发，只认最后一次
  try {
    const mod = await import('./instruments.js');
    DL.instruments = mod.INSTRUMENTS;          // 结果点击时要按 code 回查
    if (seq !== _dlSeq) return;
    dlRenderResults(mod.searchInstruments(term));
    const ok = await dlApiReady();
    if (!ok) dlMsg(tr('down.serviceRequired'), true);
    else dlMsg('');
  } catch (err) {
    dlMsg(tr('down.searchFailed', { error: err.message }), true);
  }
}

function utcDay(d) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); }
function isoDay(d) { return d.toISOString().slice(0, 10); }
function yesterdayUTC() { const d = new Date(); d.setUTCDate(d.getUTCDate() - 1); return utcDay(d); }

/** 7×24 品种判定（与服务端 serve.py 的 CRYPTO_HINTS 保持一致）：周末不套休市规则 */
const CRYPTO_HINTS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'DOT', 'TRX', 'TON', 'SUI', 'APT', 'ARB', 'OP', 'NEAR', 'INJ'];
export function isCryptoCode(code) {
  const s = String(code || '').toUpperCase();
  return s.endsWith('USDT') || CRYPTO_HINTS.some(h => s.startsWith(h));
}

/** 某标的该用哪个源：以内置清单为准（档案里也可能记着 source），加密走 Binance */
async function dlSourceOf(code) {
  const sym = String(code || '').toUpperCase();
  try {
    const { getProfile } = await import('./db.js');
    const p = await getProfile(`${sym}-1m`);
    if (p?.source === 'binance' || p?.source === 'dukascopy') return p.source;
  } catch {}
  try {
    const { INSTRUMENTS } = await import('./instruments.js');
    const hit = INSTRUMENTS.find(x => x.code === sym);
    if (hit?.source) return hit.source;
  } catch {}
  return isCryptoCode(sym) ? 'binance' : 'dukascopy';
}

/** 「补到昨天」按钮的可用性：要有档案，且最后一天早于昨天 */
async function dlSyncAppendBtn() {
  const btn = document.getElementById('dlAppend');
  if (!btn) return;
  const code = DL.picked?.code;
  if (!code) { btn.disabled = true; btn.title = tr('down.pickSymbolFirst'); return; }
  const { getProfile } = await import('./db.js');
  const prev = await getProfile(`${code}-1m`);
  if (!prev) { btn.disabled = true; btn.title = tr('down.noProfileYet', { code }); return; }
  const lastDay = utcDay(new Date(prev.last));
  const y = yesterdayUTC();
  btn.disabled = lastDay >= y;
  btn.title = lastDay >= y
    ? tr('down.upToDateDay', { day: isoDay(lastDay) })
    : tr('down.appendRangeTitle', { from: isoDay(lastDay), to: isoDay(y), bars: prev.bars.toLocaleString() });
}

async function dlAppend(opts = {}) {
  if (DL.jobId) return;
  const code = DL.picked?.code;
  if (!code) { dlMsg(tr('down.searchPickFirst'), true); return; }
  const { getProfile } = await import('./db.js');
  const prev = await getProfile(`${code}-1m`);
  if (!prev) { dlMsg(tr('down.noProfileYet', { code }), true); return; }
  if (!(await dlApiReady())) {
    dlMsg(tr('down.apiUnavailable'), true);
    return;
  }
  const fromDay = opts.from ? utcDay(new Date(opts.from)) : utcDay(new Date(prev.last));  // 含最后一天（边界 K 线可能不完整）
  const toDay = opts.to ? utcDay(new Date(opts.to)) : yesterdayUTC();
  // 用 > 而不是 >=：单日缺口（缺口首尾落在同一天）必须能补；服务端也只拒 d1<d0
  if (fromDay > toDay) { dlMsg(tr('down.upToDateDay', { day: isoDay(fromDay) }), false); return; }

  DL.appendMode = true;
  DL.prevBars = prev.bars;
  DL.cancelled = false;
  DL.failed = null;
  DL.jobPrice = prev.price || document.getElementById('dlPrice')?.value || 'BID';   // 价格类型跟档案走，别把 ASK 混进 BID 历史
  DL.jobFrom = isoDay(fromDay); DL.jobTo = isoDay(toDay);
  dlMsg('');
  dlSetProgress(0, tr('down.appendProgress', { from: isoDay(fromDay), to: isoDay(toDay) }));
  document.getElementById('dlCancel').hidden = false;
  try {
    const source = DL.picked.source || await dlSourceOf(code);
    const data = await startJob({
      symbol: code, source, tf: 'M1',
      from: isoDay(fromDay), to: isoDay(toDay), price: DL.jobPrice
    });
    DL.jobId = data.id;
    DL.unit = jobUnitOf(data.source);
    dlPoll(data.total);
  } catch (err) {
    DL.appendMode = false;
    DL.failed = err.message || String(err);
    dlMsg(tr('down.appendFailed', { error: err.message }), true);
    dlStop();
    document.getElementById('dlProgWrap').hidden = true;
  }
}

function dlSetProgress(pct, text) {
  const wrap = document.getElementById('dlProgWrap');
  const bar = document.getElementById('dlProg');
  const t = document.getElementById('dlText');
  if (!wrap) return;
  wrap.hidden = false;
  if (bar) bar.value = Math.max(0, Math.min(100, pct));
  if (t) t.textContent = text || '';
}

function dlStop() {
  if (DL.timer) { clearInterval(DL.timer); DL.timer = null; }
  const c = document.getElementById('dlCancel');
  if (c) c.hidden = true;
}

async function dlStart() {
  if (DL.jobId) return;
  if (!DL.picked) { dlMsg(tr('down.searchPickFirst'), true); return; }
  const from = document.getElementById('dlFrom').value;
  const to = document.getElementById('dlTo').value;
  if (!from || !to) { dlMsg(tr('down.pickDates'), true); return; }
  const price = document.getElementById('dlPrice').value || 'BID';
  const tf = document.getElementById('dlTf').value || 'M1';

  if (!(await dlApiReady())) {
    dlMsg(tr('down.apiUnavailable'), true);
    return;
  }
  dlMsg('');
  DL.appendMode = false;
  DL.cancelled = false;
  DL.failed = null;
  DL.jobPrice = price;
  DL.jobFrom = from; DL.jobTo = to;
  dlSetProgress(0, tr('down.creatingJob'));
  document.getElementById('dlCancel').hidden = false;
  try {
    const source = DL.picked.source || await dlSourceOf(DL.picked.code);
    const data = await startJob({ symbol: DL.picked.code, source, tf, from, to, price });
    DL.jobId = data.id;
    DL.unit = jobUnitOf(data.source);
    dlPoll(data.total);
  } catch (err) {
    dlMsg(tr('down.downloadFailedWith', { error: err.message }), true);
    dlStop();
    document.getElementById('dlProgWrap').hidden = true;
  }
}

function dlPoll(total) {
  if (DL.timer) { clearInterval(DL.timer); DL.timer = null; }
  DL.timer = setInterval(async () => {
    if (DL._polling || DL._finishing || !DL.jobId) return;
    const jobId = DL.jobId;
    DL._polling = true;
    try {
      const j = await pollJob(jobId);
      if (DL.jobId !== jobId) return;
      const pct = j.total ? (j.done / j.total) * 100 : 0;
      dlSetProgress(pct * 0.85, tr('down.progressDetail', { done: j.done, total: j.total, unit: DL.unit || tr('down.unitDays'), bars: j.bars.toLocaleString() }));
      // 旧服务可能把部分日期失败标为 done；防御性地拒绝导入任何不完整任务。
      if (j.state === 'done' && (j.failedDays > 0 || j.done < j.total)) {
        DL.failed = tr('down.incomplete', { n: j.failedDays || j.total - j.done, unit: DL.unit || tr('down.unitDays') });
        DL.jobId = null;
        DL.appendMode = false;
        document.getElementById('dlProgWrap').hidden = true;
        dlStop();
        dlMsg(DL.failed, true);
        dlSyncAppendBtn();
      } else if (j.state === 'done') {
        clearInterval(DL.timer); DL.timer = null;
        await dlFinish(j, jobId);
      } else if (j.state === 'error' || j.state === 'cancelled') {
        // 失败/取消必须把 jobId 释放掉，否则 dlStart/dlAppend 会被永久挡住，补洞流程也会死等
        const failed = j.state === 'error';
        DL.failed = failed ? (j.error || tr('down.downloadFailed') + (j.failedDays ? tr('down.failedDaysSuffix', { n: j.failedDays, unit: DL.unit || tr('down.unitDays') }) : '')) : null;
        DL.jobId = null;
        DL.appendMode = false;
        document.getElementById('dlProgWrap').hidden = true;
        dlStop();
        dlMsg(failed ? tr('down.downloadFailedWith', { error: DL.failed }) : tr('down.cancelled'), failed);
        DL.notify = null;
        dlSyncAppendBtn();
      }
    } catch (err) {
      if (DL.jobId !== jobId) return;
      DL.failed = tr('down.progressFetchFailed', { error: err.message });
      DL.jobId = null;
      DL.appendMode = false;
      document.getElementById('dlProgWrap').hidden = true;
      dlStop();
      dlMsg(DL.failed, true);
      DL.notify = null;
      dlSyncAppendBtn();
    } finally {
      DL._polling = false;
    }
  }, 1200);
}

async function dlFinish(job, jobId = DL.jobId) {
  DL._finishing = true;
  const sym = DL.picked.code;
  const appendMode = DL.appendMode;
  // 区间以任务实际参数为准（补洞时 UI 日期框可能还是别的区间）
  const from = DL.jobFrom || document.getElementById('dlFrom').value;
  const to = DL.jobTo || document.getElementById('dlTo').value;
  dlSetProgress(88, tr('down.readingCsv'));
  try {
    const text = await fetchJobCsv(jobId);
    dlSetProgress(92, appendMode ? tr('down.mergingStore') : tr('down.parsingStore'));
    const ing = await import('./ingest.js');
    const src = [{ name: `${sym}_${from}_${to}.csv`, getText: async () => text }];
    const opt = { symbol: sym, source: DL.picked?.source || null, price: DL.jobPrice || null };   // 记进档案，下次补洞沿用同一数据源/价格类型
    const saved = appendMode
      ? await ing.appendCsvSources(src, opt)
      : await ing.importCsvSources(src, opt);
    dlSetProgress(100, tr('down.done'));
    if (appendMode) {
      const delta = saved.bars - (DL.prevBars || 0);
      dlMsg(tr('down.appendImported', { symbol: saved.symbol, delta: delta.toLocaleString(), downloaded: (job.bars || 0).toLocaleString(), total: saved.bars.toLocaleString(), last: isoDay(new Date(saved.last)) }));
    } else {
      dlMsg(tr('down.imported', { symbol: saved.symbol, bars: saved.bars.toLocaleString(), mb: (saved.bytes / 1048576).toFixed(1), skipped: job.skipped ? tr('down.skippedDays', { n: job.skipped }) : '', from, to }));
    }
    await window.__TT_AFTER_IMPORT__?.(saved);
  } catch (err) {
    DL.failed = tr('down.importFailed', { error: err.message });
    dlMsg(DL.failed, true);
  } finally {
    await cancelJob(jobId);
    DL.jobId = null;
    DL.appendMode = false;
    DL.notify = null;
    DL._finishing = false;
    dlStop();
    dlSyncAppendBtn();
  }
}

/* ---------------- 中间缺口扫描与补齐（2026-11-05） ----------------
   全档扫描 1m 时间戳的异常空洞，排除两类良性缺口：
   · 每日维护（洞起点 05:5x UTC、≤2h —— Dukascopy 每天 06:00 整点缺失）
   · 周末（起点周五/周六/周日傍晚、≤3.6 天 —— XAUUSD 周末休市）
   其余列为候选：可按段补齐（ingest 按 timestamp 去重，已有根不覆盖）。 */

export async function scanInteriorGaps(code) {
  const { getProfile, getChunk } = await import('./db.js');
  const { countOf, tsAt, asDataView } = await import('./record.js');
  const prev = await getProfile(`${code}-1m`);
  if (!prev?.chunks?.length) return { gaps: [], bars: 0 };
  const crypto = isCryptoCode(code) || prev.source === 'binance';   // 7×24：周末本就不休市，别把真断档当休市
  let prevTs = null;
  const gaps = [];
  let bars = 0;
  const MIN = 60000;
  for (const ch of [...prev.chunks].sort((a, b) => a.year - b.year)) {
    const buf = await getChunk(ch.key);
    if (!buf) continue;
    const dv = asDataView(buf);
    const total = countOf(buf);
    bars += total;
    for (let i = 0; i < total; i++) {
      const ts = tsAt(dv, i);
      if (prevTs != null) {
        const dt = ts - prevTs;
        if (dt > MIN) {
          const d = new Date(prevTs);
          const dow = d.getUTCDay(), hour = d.getUTCHours(), days = dt / 86400000;
          const nbars = Math.max(1, Math.round(dt / MIN) - 1);
          let kind = 'gap';
          if (days <= 0.09 && hour === 5 && d.getUTCMinutes() >= 50) kind = 'maint';                 // Dukascopy 每日 06:00 UTC
          else if (!crypto && days <= 3.6 && (dow === 5 || dow === 6 || (dow === 0 && hour >= 12))) kind = 'weekend';
          // ~1h 的洞先别急着当维护：要等全档扫完，看同一钟点是不是天天都缺（见下方 maintHours）
          else if (nbars >= 55 && nbars <= 65) kind = 'maint?';
          gaps.push({
            startDay: isoDay(new Date(prevTs + MIN)), endDay: isoDay(new Date(ts - MIN)),
            bars: nbars, kind, startHour: hour
          });
        }
      }
      prevTs = ts;
    }
  }
  // 「~1h 且每天同一钟点」才算每日维护；一次性 1h 断档（例如盘中停摆一小时）是真缺口
  const hoursByDay = new Map();
  for (const g of gaps) {
    if (g.kind !== 'maint?') continue;
    const s = hoursByDay.get(g.startHour) || new Set();
    s.add(g.startDay); hoursByDay.set(g.startHour, s);
  }
  const maintHours = new Set([...hoursByDay].filter(([, s]) => s.size >= 3).map(([h]) => h));
  const out = [];
  for (const g of gaps) {
    if (g.kind === 'maint?' && !maintHours.has(g.startHour)) out.push({ ...g, kind: 'gap' });
    else if (g.kind === 'gap') out.push(g);
  }
  return { gaps: out, bars };
}

/** 顺序补齐候选缺口：每段走一次「补到昨天」同款管线（下载 → 去重合并入库 → 刷新）。 */
export async function fillGaps(code, gaps, onStatus = () => {}) {
  if (DL.jobId) { onStatus(tr('down.queueBusy'), true); return false; }
  DL.picked = { code, source: await dlSourceOf(code) };     // 加密走 Binance，别一律按 Dukascopy 拉
  DL.cancelled = false;
  DL.failed = null;
  const { getProfile } = await import('./db.js');
  const WAIT_MS = 20 * 60 * 1000;                          // 单段兜底超时，别让界面永远转圈
  let done = 0;
  for (let i = 0; i < gaps.length; i++) {
    if (DL.cancelled) { onStatus(tr('down.cancelledDone', { done, total: gaps.length })); return false; }
    if (DL.failed) { onStatus(tr('down.failedAbort', { error: DL.failed, n: gaps.length - done }), true); return false; }
    const g = gaps[i];
    onStatus(tr('down.fillProgress', { index: i + 1, total: gaps.length, from: g.startDay, to: g.endDay }));
    const before = (await getProfile(`${code}-1m`))?.bars ?? 0;
    await dlAppend({ from: g.startDay, to: g.endDay });
    if (DL.failed) { onStatus(tr('down.failedAbort', { error: DL.failed, n: gaps.length - i }), true); return false; }
    if (!DL.jobId) { onStatus(tr('down.skipGap', { day: g.startDay })); continue; }
    // 等 dlPoll 完成（成功/失败/取消都会清 jobId），带超时
    const t0 = Date.now();
    while (DL.jobId && !DL.cancelled && !DL.failed && Date.now() - t0 < WAIT_MS) {
      await new Promise(r => setTimeout(r, 500));
    }
    if (DL.cancelled) { onStatus(tr('down.cancelledDone', { done, total: gaps.length })); return false; }
    if (DL.failed) { onStatus(tr('down.failedAbort', { error: DL.failed, n: gaps.length - i }), true); return false; }
    if (DL.jobId) {                                            // 超时：清掉任务，别把队列卡死
      await cancelJob(DL.jobId);
      DL.jobId = null;
      onStatus(tr('down.waitTimeout', { index: i + 1, total: gaps.length, from: g.startDay, to: g.endDay }), true);
      dlStop();
      return false;
    }
    await new Promise(r => setTimeout(r, 300));
    const after = (await getProfile(`${code}-1m`))?.bars ?? 0;
    done++;
    onStatus(tr('down.gapResult', { index: i + 1, total: gaps.length, from: g.startDay, to: g.endDay, n: (after - before).toLocaleString(), note: after - before === 0 ? tr('down.maybeHoliday') : '' }));
  }
  onStatus(tr('down.fillDone', { done }));
  return true;
}

/** 启动时自动补缺口：历史尾部 → UTC 昨天。返回 {started, reason, from, to} */
export async function autoGapFill(code, opts = {}) {
  if (DL.jobId) return { started: false, reason: 'busy' };
  if (!code) return { started: false, reason: 'no-symbol' };
  const { getProfile } = await import('./db.js');
  const prev = await getProfile(`${code}-1m`);
  if (!prev) return { started: false, reason: 'no-profile' };
  if (!(await dlApiReady())) return { started: false, reason: 'no-api' };
  const fromDay = opts.from ? utcDay(new Date(opts.from)) : utcDay(new Date(prev.last));
  const toDay = opts.to ? utcDay(new Date(opts.to)) : yesterdayUTC();
  // 已经是「补到昨天」的状态就别再下一遍：`prev.last` 落在目标日当天或之后即视为已补齐。
  // 原来写成 `fromDay > toDay`，于是 prev.last 恰好在昨天时每次启动都会把昨天整天
  // 重下一遍（下载 1,231 根、新增 0 根），既费流量又让「有没有缺口」永远问不出 up-to-date。
  if (fromDay >= toDay) return { started: false, reason: 'up-to-date' };

  DL.picked = { code, source: await dlSourceOf(code) };
  DL.notify = (t, err) => { try { opts.onStatus?.(t, err); } catch {} };
  const f = document.getElementById('dlFrom'), t = document.getElementById('dlTo');
  if (f) f.value = isoDay(fromDay);
  if (t) t.value = isoDay(toDay);
  if (f) f.dataset.auto = '1';
  await dlAppend({ from: fromDay, to: toDay });
  return { started: !!DL.jobId, from: isoDay(fromDay), to: isoDay(toDay) };
}

export function wireDownload() {
  const search = document.getElementById('dlSearch');
  if (!search) return;
  const to = document.getElementById('dlTo');
  const from = document.getElementById('dlFrom');
  if (to && !to.value) to.value = new Date().toISOString().slice(0, 10);
  if (from && !from.value) {
    const d = new Date(); d.setFullYear(d.getFullYear() - 1);
    from.value = d.toISOString().slice(0, 10);
  }

  search.oninput = () => dlSearch(search.value);
  search.onfocus = () => dlSearch(search.value);
  document.addEventListener('mousedown', (e) => {
    const box = document.getElementById('dlResults');
    if (!box || box.hidden) return;
    if (box.contains(e.target) || e.target === search) return;
    box.hidden = true;
  }, true);

  const autoGap = document.getElementById('dlAutoGap');
  if (autoGap) {
    // 事件先同步挂上（读取初始值可以慢，但不能让用户点了没反应）
    autoGap.onchange = () => {
      import('./db.js').then(({ kvSet }) => kvSet('ui:autogap', !!autoGap.checked)).catch(() => {});
    };
    import('./db.js')
      .then(async ({ kvGet }) => { autoGap.checked = (await kvGet('ui:autogap')) !== false; })   // 默认开，用户手动取消才是关
      .catch(() => {});
  }
  document.getElementById('dlStart').onclick = () => dlStart();
  document.getElementById('dlAppend').onclick = () => dlAppend();
  // 中间缺口扫描（vela 分支新增）
  const gapScanBtn = document.getElementById('gapScanBtn');
  if (gapScanBtn) {
    gapScanBtn.onclick = async () => {
      const code = window.__APP__?.profile?.id?.replace(/-1m$/, '');
      const info = document.getElementById('gapScanInfo');
      const list = document.getElementById('gapList');
      if (!code) { if (info) info.textContent = tr('down.importProfileFirst'); return; }
      gapScanBtn.disabled = true;
      if (info) { info.hidden = false; info.textContent = tr('down.scanning'); }
      try {
        const { scanInteriorGaps } = await import('./download.js');
        const { gaps, bars } = await scanInteriorGaps(code);
        if (list) {
          list.hidden = false;
          if (!gaps.length) {
            list.innerHTML = `<div class="gap-row">${escapeHtml(tr('down.scanNoGaps', { bars: bars.toLocaleString() }))}</div>`;
          } else {
            // 分级：大缺口（≥10 根）逐条列出；零星（<10 根）计数 + 按天合并补齐
            const big = gaps.filter(g => g.bars >= 10);
            const tiny = gaps.filter(g => g.bars < 10);
            const tinyBars = tiny.reduce((s2, g) => s2 + g.bars, 0);
            let html = `<div class="gap-row">${escapeHtml(tr('down.scanResult', { bars: bars.toLocaleString(), n: gaps.length }))}
              <button id="gapFillAll" class="btn">${escapeHtml(tr('down.fillAll'))}</button></div>`;
            html += big.map((g) => `<div class="gap-row">▸ ${g.startDay} → ${g.endDay} · ${escapeHtml(tr('down.missingBars', { n: g.bars.toLocaleString() }))}
              <button class="btn ghost" data-gap-i="${gaps.indexOf(g)}">${escapeHtml(tr('down.fill'))}</button></div>`).join('');
            if (tiny.length) {
              html += `<div class="gap-row">▸ ${escapeHtml(tr('down.tinyGaps', { n: tiny.length, bars: tinyBars.toLocaleString() }))}
                <button id="gapFillTiny" class="btn ghost">${escapeHtml(tr('down.fillTiny'))}</button></div>
                <div class="gap-row muted">${escapeHtml(tr('down.tinyNote'))}</div>`;
            }
            if (!big.length && !tiny.length) html += `<div class="gap-row">${escapeHtml(tr('down.noCandidateGaps'))}</div>`;
            list.innerHTML = html;
            list.querySelectorAll('[data-gap-i]').forEach(b => {
              b.onclick = () => runGapFill(code, [gaps[Number(b.dataset.gapI)]]);
            });
            const all = list.querySelector('#gapFillAll');
            if (all) all.onclick = () => runGapFill(code, big.length ? big : gaps);
            const ft = list.querySelector('#gapFillTiny');
            if (ft) ft.onclick = () => {
              const ranges = gapsToDayRanges(tiny);
              // 上限按「天」算：段数≤2 天间隔合并后段数远小于天数，只判段数会放过超大区间
              const days = ranges.reduce((s2, r) => s2 + Math.round((new Date(r.endDay) - new Date(r.startDay)) / 86400000) + 1, 0);
              if (days > 60 || ranges.length > 60) {
                if (info) info.textContent = tr('down.tinyTooWide', { n: ranges.length, days });
                return;
              }
              runGapFill(code, ranges.map(r => ({ startDay: r.startDay, endDay: r.endDay, bars: 0 })));
            };
          }
        }
      } catch (e) {
        if (info) { info.hidden = false; info.textContent = tr('down.scanFailed', { error: e.message }); }
      } finally { gapScanBtn.disabled = false; }
    };
  }
  dlSyncAppendBtn();
  document.getElementById('dlCancel').onclick = async () => {
    DL.cancelled = true;                       // 补洞流程看到这个标记就整轮停下，而不是跳下一段
    if (!DL.jobId || DL._finishing) return;
    const jobId = DL.jobId;
    await cancelJob(jobId);
    if (DL._finishing || DL.jobId !== jobId) return;
    dlStop();
    DL.jobId = null;
    DL.appendMode = false;
    dlMsg(tr('down.cancelled'));
  };
}


function gapsToDayRanges(gaps) {
  const days = [...new Set(gaps.flatMap(g => {
    const out = [];
    const d0 = new Date(g.startDay + 'T00:00:00Z'), d1 = new Date(g.endDay + 'T00:00:00Z');
    for (let d = d0.getTime(); d <= d1.getTime(); d += 86400000) out.push(new Date(d).toISOString().slice(0, 10));
    return out;
  }))].sort();
  const ranges = [];
  for (const day of days) {
    const last = ranges[ranges.length - 1];
    if (last && new Date(day) - new Date(last.endDay) <= 2 * 86400000) last.endDay = day;
    else ranges.push({ startDay: day, endDay: day });
  }
  return ranges;
}

async function runGapFill(code, gaps) {
  const info = document.getElementById('gapScanInfo');
  const list = document.getElementById('gapList');
  const onStatus = (t) => { if (info) info.textContent = t; };
  await fillGaps(code, gaps, onStatus);
  // 完成后重扫刷新列表
  try {
    const { scanInteriorGaps } = await import('./download.js');
    const r = await scanInteriorGaps(code);
    if (list) {
      list.innerHTML = r.gaps.length
        ? `<div class="gap-row">${escapeHtml(tr('down.remainingSegments', { n: r.gaps.length }))}</div>` + r.gaps.map((g, i) => `<div class="gap-row">${g.startDay} → ${g.endDay} · ${escapeHtml(tr('down.missingBars', { n: g.bars.toLocaleString() }))} <button class="btn ghost" data-gap-i="${i}">${escapeHtml(tr('down.fill'))}</button></div>`).join('')
        : `<div class="gap-row">${escapeHtml(tr('down.scanDoneNoGaps'))}</div>`;
      list.querySelectorAll('[data-gap-i]').forEach(b => {
        b.onclick = () => runGapFill(code, [r.gaps[Number(b.dataset.gapI)]]);
      });
    }
  } catch {}
}
