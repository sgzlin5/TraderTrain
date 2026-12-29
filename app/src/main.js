// 入口：装配 UI + 数据 + 图表 + 回放 + 绘图 + 交易 + 场次统计 + Pine 指标（M3）
import { PERIODS, periodSpanMs } from './aggregate.js';
import { CrosshairSyncV } from './vela-ws.js';   // [vela P2] 原生外置十字光标
import { fmtPrice } from './instruments.js';
import { loadManifest } from './loader.js';
import { getProfiles, kvGet, kvSet } from './db.js';
import { cancelOrderConfirmation, executionBar, initTradeUI, setTradeUISim, setTradeUIApp } from './trade-ui.js';
import { TOOLS, TOOL_ACTIONS } from './draw.js';
import {
  loadDrawStyles, themeLineColor,
  loadTemplateStore, saveTemplateStore, addTemplate, removeTemplate, setDefaultTemplate,
  defaultTemplateOf, resolveToolStyles
} from './drawStyles.js';
import { Workspace, LAYOUTS } from './workspace.js';
import { hideChartLoading } from './loadingUi.js';
import { isMagnetOn, loadMagnet, toggleMagnet, bindModifierKeys } from './magnet.js';
import { loadConfigSnapshot } from './config.js';
import { TradeSim } from './trade.js';
import { FuturesTrade } from './futuresTrade.js';
import { PF_START_EQUITY, pfContractFor } from './propFirm.js';
import { PropFirmController } from './propFirmController.js';
import { PropFirmReplayGate } from './propFirmReplayGate.js';
import { getExam, getActiveExam, getActiveExamSummary, listExamSummaries } from './propFirmStore.js';
import { preparePfStart } from './propFirmDates.js';
import { pfEasternTime, pfSymbolSupported, pfContractLabel, pfMaxQty, PF_TRADABLE } from './propFirm.js';
import { filterExams, summarizeExams } from './propFirmStats.js';
import {
  SessionStore, captureChart, captureWindowShot
} from './session.js';
import {
  SAMPLE_PINE, parseInputs,
  loadPineMap
} from './pine.js';
import { DEFAULT_LAYOUT, normalize, loadLayout, saveLayout, applyLayout as chartApplyLayout, loadTheme, applyThemeMode } from './theme.js';
import { buildChartTheme } from './chart.js';
import { fmtTs, fmtTsShort, fmtDay, fmtLocalInput } from './fmt.js';
import { registerClose, installEscape } from './escStack.js';
import * as indUi from './indUi.js';   // [7a-2] 指标 UI 族（图例 / 指标库 / 参数设置）
import * as pineUi from './pineUi.js';  // [7b] Pine 指标面板（编辑器 / 指标库 / 应用到图）
import * as btUi from './btUi.js';      // [7c] 策略回测面板（含右键菜单）
import * as liveUi from './liveUi.js';  // [7d] 实时采集面板
import * as archiveUi from './archiveUi.js';  // [7e] 复盘档案面板
import * as sessionUi from './sessionUi.js';  // [7f] 场次面板
import * as tradePanel from './tradePanel.js';  // [7g] 交易面板
import { initDesk } from './desk.js';           // 交易台外壳（复刻原型）
import { uiEnabled, initUiKit, kitifyByIds } from './uiKit.js';
import { kitifySwitches } from './tradeFormKit.js';
import { confirmWithKit } from './confirmKit.js';
import { mountPeriodToggle, syncPeriodToggle } from './periodKit.js';
import { printSessionReport } from './sessionPrint.js';
import { initReport, openReport } from './reportUi.js';     // 会话报告（权益曲线/日历/MAE-MFE）
import { makeChallenge, dayKeyNow, scoreChallenge, loadChallengeHistory, saveChallengeResult, challengeBoundary, challengeTradeGuard } from './challenge.js';
import { CHALLENGE_LAUNCH_ERROR, CHALLENGE_LAUNCH_KEY } from './challengeSetupUi.js';
import { acquireDailyRun, claimDailyAttempt, fetchDailyQuestion, prepareDailyRun, saveDailyRun, validateDailyQuestion } from './dailyChallenge.js';
import { submitDailyScore } from './leaderboard.js';
import { fetchLicenseStatus, isOfflineStatus } from './licenseMode.js';
import { paintHeaderAvatar } from './appHeader.js';
import { watchCloudHealth } from './cloudHealth.js';
import { PF_LAUNCH_ERROR, SESSION_LAUNCH_ERROR, backtestSetupUrl, sessionCursor, sessionProfile } from './sessionLaunch.js';
import { STRATEGY_LAUNCH_ERROR, STRATEGY_LAUNCH_KEY } from './strategyLaunch.js';
import { normalizeReplayCfg, parseHM, fmtHM, addDays, etAt, snapForward, sessionReplayDay } from './replayModes.js';
import { loadEventCalendar, describeEventDay, formatCountdownText, formatEventLine } from './eventCalendar.js';
import * as dataUi from './dataUi.js';  // [7h] 数据管理 + ZIP/CSV 导入
import { dataSections } from './dataMarkup.js';
import { shortcutRows } from './helpContent.js';
import * as prefsUi from './prefsUi.js';  // [7i] 配置存档 + 主题
import * as drawStyleUi from './drawStyleUi.js';  // [7k] 绘图样式面板
import * as transferUi from './transferUi.js';  // [7l] 换机迁移
import * as ctxMenu from './ctxMenu.js';  // [7m] 图表右键菜单
import {
  paneCount, applyPaneLayout,
  loadIndPrefs, IND_CATS, loadFavs, loadCombos
} from './indicators.js';
import { setBtTrades } from './layerBus.js';
import { registerBeforeUpdate, promptUpdateIfAvailable } from './updater.js';
import { initI18n, applyDomI18n, wireLanguageSelect, t as tr } from './i18n.js';

const $ = (id) => document.getElementById(id);
// Stored/user-supplied strings are text even when surrounding UI uses HTML templates.
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]);

/** 通用二次确认：返回 Promise<boolean>。
 *  用自绘弹层而不是 window.confirm —— 原生 confirm 会阻塞渲染进程（且 CDP 自动化会卡死）。 */
function layoutLabel(key) {
  return tr(`main.layout.label.${key}`) || key;
}

function confirmDialog({ title = tr('main.confirmTitle'), desc = '', ok = tr('common.confirm'), cancel = tr('common.cancel') } = {}) {
  if (uiEnabled) {
    const p = confirmWithKit({ title, desc, ok, cancel });
    if (p) return p;
  }
  const box = $('ttModal');
  if (!box) return Promise.resolve(true);        // 没有弹层节点就不拦（降级）
  $('ttModalTitle').textContent = title;
  $('ttModalDesc').textContent = desc;
  $('ttModalOk').textContent = ok;
  $('ttModalCancel').textContent = cancel;
  box.hidden = false;
  return new Promise((resolve) => {
    const onKey = (e) => {
      e.stopPropagation();                        // 别让 Space/→ 之类打到回放快捷键
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); done(true); }
    };
    function done(v) {
      box.hidden = true;
      $('ttModalOk').onclick = null;
      $('ttModalCancel').onclick = null;
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    }
    $('ttModalOk').onclick = () => done(true);
    $('ttModalCancel').onclick = () => done(false);
    document.addEventListener('keydown', onKey, true);
    $('ttModalOk').focus();
  });
}
const MB = (n) => +(n / 1048576).toFixed(1);
// 全站统一时间口径：UTC，显式带时区（审计 P1-B3）

const store = new SessionStore();

const state = {
  manifest: null, profiles: [], profile: null, importing: null, replayCfg: normalizeReplayCfg({}),
  trade: null, marks: [],
  session: null, sessions: [], pineEntry: null, prevPos: null,
  layout: normalize(null), theme: 'dark', indCat: 'vela-all', indQuery: '', layoutPanes: 1,
  tools: null, drawStyles: null, selOverlay: null, drawTemplates: null,
  arq: null, store: null, indPrefs: {},
  workspace: null, wsLayout: '1', wsPeriods: null,
  eventCalendar: [], eventCalendarMeta: null,
  tabs: [], activeTab: null
};
// 活动格子的图表 / 绘图 / Pine 与回放时钟都是 workspace 的视图，不再存副本。
// 副本一旦漏同步就是「看着是 A 图、画到 B 图」那类 bug；现在只有一个真相：state.workspace。
// 只读 —— 换活动格子请改 state.workspace（或 workspace.setActive(i)），不要给这里赋值。
Object.defineProperties(state, {
  app: { get: () => state.workspace?.app ?? null, enumerable: true },
  draw: { get: () => state.workspace?.draw ?? null, enumerable: true },
  pine: { get: () => state.workspace?.pine ?? null, enumerable: true },
  replay: { get: () => state.workspace?.multi ?? null, enumerable: true }
});
window.__APP__ = state;
state.store = store;
state.onTradeInstanceChanged = sim => setTradeUISim(sim);

const DEBUG = new URLSearchParams(location.search).has('debug');

/** 自检用：把会互相污染的运行态清干净（?fresh=1 时每个用例前执行） */
/** 超时兜不住就当它没完成（自检重置不能让页面卡死） */
function hasPendingOrders(sim) {
  if (typeof sim?.pendingOrders === 'function') return sim.pendingOrders().length > 0;
  return !!sim?.orders?.some(o => !o.done);
}

function withTimeout(p, ms, tag) {
  return Promise.race([
    Promise.resolve(p).catch((e) => logErr(tag, e)),
    new Promise((res) => setTimeout(() => { logErr(tag, '超时 ' + ms + 'ms'); res(null); }, ms))
  ]);
}

async function resetForTest() {
  try {
    // 清“会被上一个用例改掉”的状态：绘图样式/模板、Pine 库与映射、回放开关
    // （主题、页签、布局属于用户偏好，不动）
    const keys = ['ui:replay', 'ui:drawStyles', 'ui:drawTemplates', 'pine:lib', 'pine:active', 'pine:map', 'pine:applied'];
    for (const k of keys) { try { await kvSet(k, null); } catch (e) { logErr('reset:kv', e); } }
    // 画在图上/已落盘的绘图（draw:<symbol>:<period>）
    try {
      const dm = state.draw || state.app?.draw;
      if (dm) { dm.items = []; if (dm.persist) await withTimeout(dm.persist(), 1500, 'reset:draw'); }
    } catch (e) { logErr('reset:draw', e); }
    if (state.session) state.session.trades = [];
    if (state.trade) { state.trade.trades = []; state.trade.realized = 0; try { (typeof state.trade.pendingOrders === 'function' ? state.trade.pendingOrders() : state.trade.orders || []).forEach(o => (o.done = true)); } catch {} }
    try { window.__TT_RENDER_ALERTS__?.([], 'selftest'); } catch (e) { logErr('reset:alerts', e); }
    try { state.app?.chart?.getOverlays?.()?.forEach(o => { try { state.app.chart.removeOverlay({ id: o.id }); } catch {} }); } catch {}
    for (const n of ['SMC_FVG', 'SMC_MST', 'SMC_ICT', 'SMC_HTF']) { try { state.app?.chart?.removeIndicator({ name: n }); } catch {} }
    try { window.__TT_RENDER_SESSION__?.(); } catch {}
    if (state.app?.chart) await withTimeout(applyReplayMode(false, { silent: true }), 2000, 'reset:replay');
  } catch (e) { logErr('reset', e); }
}

/** 统一错误出口：默认 warn，?debug=1 时升级成 error（别再让 catch {} 把真 bug 吃掉） */
function logErr(where, e) {
  const text = `[${where}] ${(e && (e.stack || e.message)) || e}`;
  if (DEBUG) console.error(text); else console.warn(text);
  return text;
}

function msg(text, bad = false) {
  const el = $('importMsg');
  el.textContent = text || '';
  el.classList.toggle('bad', !!bad);
}

/* ---------------- 周期 / 状态栏 ---------------- */

/* ---------------- 图表 TAB ---------------- */

const TAB_PERIODS = ['1m', '5m', '15m', '1h'];

function wsOptions(tabId = null) {
  return {
    replayEndTs: state._dayWindow?.endTs ?? state._standalone?.replayEndTs,
    minuteCutoff: () => state.challenge?.active ? state.challenge.endTs : null,
    canLoadOlder: () => !state.pfController && !state._pfTransition && !state._pfSwitching,
    canSeek: (ts, opts = {}) => {
      const day = state._dayWindow;
      if (state._challengeRestoring) return ts === state._challengeReturn?.cursor && opts.skipAccountNavigation === true;
      if (day && (opts.enter === false || ts < day.startTs || ts >= day.endTs)) {
        updateStatus(tr('main.replay.windowOnly'));
        return false;
      }
      if (state.session?.isolatedDrawings && state._backtestReady && opts.enter === false && !state._restoringExam) {
        updateStatus(tr('main.replay.keepReplay'));
        return false;
      }
      if (state.session?.isolatedDrawings && ts < state.session.startTs && !state._restoringExam && !state._challengeStarting) {
        updateStatus(tr('main.replay.beforeStart'));
        return false;
      }
      if (state.session?.isolatedDrawings && state.session.accountTimelineFloor != null && ts <= state.session.accountTimelineFloor && !state._restoringExam && !state._challengeStarting) {
        updateStatus(tr('main.replay.beforeAccountRecord'));
        return false;
      }
      if ((state.challenge?.active || (state._standalone?.kind === 'challenge' && state.challenge?.score)) && !state._restoringExam && !state._challengeStarting) {
        updateStatus(tr('main.replay.challengeLocked'));
        return false;
      }
      const exam = state.trade?.exam;
      if (!exam || !state.pfController || state._restoringExam || state._pfSwitching) return true;
      updateStatus(tr('main.replay.examLocked'));
      return false;
    },
    canAdvance: () => {
      if (tabId && state.activeTab !== tabId) return false;
      if (state._pfTransition || state._pfSwitching || state._challengeStarting || state._challengeRestoring) return false;
      if (state._endingSession || state._settlingDay || (state._dayWindow && state.session?.endedAt != null) ||
          (state._standalone?.kind === 'challenge' && state.challenge?.score)) return false;
      const sim = state.pfController?.sim;
      return !sim || (!sim.suspended && sim.exam.status === 'active');
    },
    controlledReplay: () => !!state.pfController,
    controlledAdvance: replay => {
      const controller = state.pfController;
      if (!controller) return null;
      return (async () => {
        const sim = controller.sim, chart = replay.app.chart, source = replay.source;
        const is1m = replay.spanMs === 60000;
        const validate = () => state.pfController === controller && state.trade === sim &&
          state.replay?.primary === replay && replay.app.chart === chart && replay.source === source &&
          replay.spanMs > 0 && state.workspace?.layoutKey === '1' &&
          !state._pfTransition && !state._pfSwitching && !replay.app._olderBusy;
        const revealGuard = bar => validate() && !controller._closing &&
          controller.sim === sim && sim.suspended && controller._pendingReveal?.bar?.timestamp === bar.timestamp &&
          controller.writer?.record.account.exam.cursor === bar.timestamp;
        try {
          const gate = new PropFirmReplayGate({ controller, source, validate,
            peek: () => {
              if (!is1m) return null;
              const rs = chart.replay.state;
              if (!rs.active || !Number.isFinite(rs.nextTime)) return null;
              return replay.app.feed.barAt(rs.nextTime);
            },
            revealAfterReload: async bar => is1m
              ? replay.revealCommittedByReload(bar, () => revealGuard(bar))
              : replay.revealCommittedHigher(bar, () => revealGuard(bar)),
            reveal: () => {
              replay._lastBarEvent = null;
              if (!chart.replay.step()) throw new Error(tr('main.replay.revealFailed'));
              if (!replay._lastBarEvent || replay.cursor !== replay._lastBarEvent.timestamp) throw new Error(tr('main.replay.cursorDesync'));
              return replay._lastBarEvent;
            }
          });
          const result = await gate.advance(replay.cursor);
          renderPfPreview();
          if (result.expired) { state.replay?.pause(); renderPfPreview(); return false; }
          return true;
        } catch (error) {
          if (sim) { sim.suspended = true; sim.suspendReason ||= error.message; }
          state.replay?.pause(); renderPfPreview();
          updateStatus(tr('main.pf.pausedWithError', { error: error.message }));
          return false;
        }
      })();
    },
    beforeAdvance: async () => {
      if (tabId && state.activeTab !== tabId) return false;
      const sim = state.pfController?.sim;
      const challenge = state.challenge;
      if (challenge?.active) {
        if (challenge.account !== state.trade) {
          state.replay?.pause(); updateStatus(tr('main.challenge.accountChanged')); return false;
        }
        try {
          await challenge.save;
          const ended = await challengeBoundary(state.replay.source, challenge.account.challengeBar?.timestamp ?? state.replay.cursor,
            challenge.endTs, challenge.lastTs);
          if (challenge !== state.challenge || !challenge.active) return false;
          if (ended) { state.replay.pause(); await finishChallenge(true); return false; }
        } catch (error) {
          state.replay?.pause(); updateStatus(tr('main.challenge.pausedWithError', { error: error.message })); return false;
        }
      }
      if (!sim && state._dayWindow && state.replay.primary.revealedThrough >= state._dayWindow.lastTs) {
        await finishDayBacktest(true);
        return false;
      }
      if (!sim || sim.exam.mode !== 'range') return true;
      try {
        const [next] = await state.replay.source.nextBars(sim.exam.cursor, 1);
        if (sim !== state.pfController?.sim || sim.suspended) return false;
        if (!next) throw new Error(tr('main.replay.nextBarUnavailable'));
        if (next.timestamp >= sim.exam.endTs) {
          if (!sim.expireAtEnd()) { state.replay.pause(); renderPfPreview(); }
          return false;
        }
        return true;
      } catch (error) {
        sim.suspended = true; sim.suspendReason = error.message;
        state.replay?.pause(); renderPfPreview();
        updateStatus(tr('main.pf.pausedWithError', { error: error.message }));
        return false;
      }
    },
    onChange: () => renderTools(),
    getStyles: () => resolveToolStyles(state.drawStyles, state.drawTemplates),
    getDrawingSessionId: () => state._standalone?.drawingId ?? (state.session?.isolatedDrawings ? state.session.id : null),
    onCursor: async (cursor, { enter, advanced } = {}) => {
      const ses = state.session, replay = state.replay;
      if (!enter || state.activeTab !== tabId) return;
      if (advanced && state._dayWindow && replay.primary.revealedThrough > cursor) {
        const last = await replay.source.prevBar(replay.primary.revealedThrough + 1);
        if (ses !== state.session || replay !== state.replay) return;
        cursor = last?.timestamp ?? cursor;
      }
      if (state._backtestReady && state.replayMode && tradePanel.isBacktestAccount() && ses && ses.endedAt == null && Number.isFinite(cursor) && cursor !== ses.cursor) {
        saveReplayProgress(ses, cursor, replay?.primary?.app.periodKey);
      }
      if (!advanced) return;
      if (state.challenge?.active) await state.challenge.save;
      if (state.challenge?.active && state.challenge.account.challengeBar?.timestamp >= state.challenge.lastTs) await finishChallenge(true);
      if (state._dayWindow && state.replay.primary.revealedThrough >= state._dayWindow.lastTs) await finishDayBacktest(true);
    },
    onTick: (bar1m) => {
      if (tabId && state.activeTab !== tabId) return;
      const ch = state.challenge;
      if (ch?.active && bar1m.timestamp >= ch.endTs) return;
      if (ch?.active) { ch.advancing = true; ch.account.challengeBar = bar1m; }
      try { state.trade?.onBar(bar1m); }
      finally {
        if (ch?.active) {
          ch.advancing = false;
          void checkpointChallenge(ch, bar1m.timestamp)?.catch(() => {});
        }
      }
      renderPfPreview();
      refreshTradeFloating();          // 持仓中：浮动盈亏跟着每根 1m 走（onBar 只在状态变化时 emit）
      scheduleTick();
      if (++_pushedSincePine >= 120) { _pushedSincePine = 0; schedulePineRefresh(800); }
    },
    onState: (s) => { if (state.activeTab === tabId) { renderReplay(s); updateStatus(); } },
    onPickSymbol: (i) => openCellSymbolPicker(i),
    onCellsChanged: () => { syncTabSymbols(); saveTabs(); refreshLegend?.(); },
    onActive: (cell) => {
      if (!tabId || state.activeTab !== tabId) return;   // 只有当前 TAB 的激活变化才同步全局状态
      bindActiveCell();
      const tab = state.tabs.find(t => t.id === tabId);
      if (tab) { tab.period = cell.app.periodKey; saveTabs(); }
    }
  };
}

/** 分屏时点某格的品种标签 → 选这一格要看的品种 */

/** 换格品种后把全局状态跟上：主图（第 1 格）换品种 = 整个应用换品种。
 *  以前只换了格子里的图表，state.profile / 左上角品种 / 回放器 / 下单面板还指着旧档案，
 *  表现就是「切了没反应，只有新建图表才行」。 */
async function syncGlobalToCell(i, prof) {
  const ws = state.workspace;
  const cell = ws?.cells?.[i];
  if (!cell || !prof) return;
  if (i === 0) {
    state.profile = prof;
    if (ws) ws.profile = prof;
    try { await kvSet('ui:profile', prof.id); } catch (e) { logErr('cellSymbol:kv', e); }
    if ($('symbol')) $('symbol').textContent = prof.symbol;
    try { if (state.pine) state.pine.symbol = prof.symbol; } catch {}
    try { state.replay = cell.replay; } catch {}
    try { state.replay?.setEmitter?.((snap) => { renderReplay(snap); updateStatus(); }); } catch {}
    try { setTradeUIApp(cell.app); } catch (e) { logErr('cellSymbol:trade', e); }
  }
  const tag = cell.el?.querySelector('.cell-tag');
  if (tag) tag.textContent = `${prof.symbol} · ${cell.app.periodKey.toUpperCase()}`;
  syncTabSymbols();
  await saveTabs();
  try { updateAsOf(); } catch {}
  try { detectVolume(); } catch {}
  try { refreshLegend?.(); } catch {}
  bindActiveCell();
  updateStatus(tr('main.symbol.switchedTo', { symbol: prof.symbol }));
}

function openCellSymbolPicker(i) {
  if (state.challenge?.active || state._challengeStarting) { updateStatus(tr('main.challenge.endFirst')); return; }
  if (state.pfController || state._pfTransition) { updateStatus(tr('main.pf.exitFirst')); return; }
  if (i === 0 && (state.trade?.pos || hasPendingOrders(state.trade))) { updateStatus(tr('main.symbol.closeBeforeSwitch')); return; }
  if ((state.workspace?.cells?.length || 0) > 1 && i === 0) {
    updateStatus(tr('main.symbol.mainCellPickerHint'));
    return;
  }
  const menu = $('cellSymMenu') || (() => {
    const el = document.createElement('div');
    el.id = 'cellSymMenu';
    el.className = 'ctx-menu cell-sym';
    el.hidden = true;
    document.body.appendChild(el);
    return el;
  })();

  const cur = state.workspace?.cells?.[i]?.profile?.symbol || '';
  const list = state.profiles || [];
  menu.innerHTML = `<div class="mi-head">${escapeHtml(tr('main.symbol.cellPickerHead', { n: i + 1 }))}</div>` + (list.length
    ? list.map(p => `<button class="mi" data-sym="${escapeHtml(p.id)}" ${p.symbol === cur ? 'data-on="1"' : ''}>
        <span class="nm">${escapeHtml(p.symbol)}</span><span class="sub">${escapeHtml(tr('main.symbol.profileMeta', { bars: p.bars?.toLocaleString?.() ?? p.bars, first: fmtDay(p.first), last: fmtDay(p.last) }))}</span></button>`).join('')
    : `<div class="mi-empty">${escapeHtml(tr('main.symbol.onlyOneProfile'))}</div>`);

  const tag = state.workspace.cells[i].el.querySelector('.cell-tag').getBoundingClientRect();
  menu.style.left = `${Math.round(tag.left)}px`;
  menu.style.top = `${Math.round(tag.bottom + 4)}px`;
  menu.hidden = false;

  menu.querySelectorAll('[data-sym]').forEach(b => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const prof = list.find(p => p.id === b.dataset.sym);
      menu.hidden = true;
      if (!prof) return;
      if (i === 0 && state.session?.isolatedDrawings && prof.id !== state.profile?.id) { updateStatus(tr('main.symbol.backtestLocked')); return; }
      if (i === 0 && (state.trade?.pos || hasPendingOrders(state.trade))) { updateStatus(tr('main.symbol.closeBeforeSwitch')); return; }
      updateStatus(tr('main.symbol.switchingCell', { n: i + 1, symbol: prof.symbol }));
      const ok = await state.workspace.setCellSymbol(i, prof);
      if (ok === false) { updateStatus(tr('main.symbol.switchFailed', { symbol: prof.symbol })); return; }
      await syncGlobalToCell(i, prof);
      Promise.resolve(pineUi.restoreCellPine(state.workspace.cells[i])).then(refreshLegend).catch(e => logErr('pine:恢复', e));
    };
  });
  const close = (e) => {
    if (menu.contains(e.target)) return;
    menu.hidden = true;
    document.removeEventListener('mousedown', close, true);
  };
  document.addEventListener('mousedown', close, true);
}

/** 把每格品种写回当前 TAB（持久化用） */
function syncTabSymbols() {
  const t = state.tabs.find(x => x.id === state.activeTab);
  if (!t || !state.workspace) return;
  t.cellSymbols = state.workspace.cells.map(c => c.profile?.id || null);
}

async function createTab(opts = {}) {
  const id = opts.id || `T${Date.now().toString(36)}${Math.floor(Math.random() * 90 + 10)}`;
  const root = document.createElement('div');
  root.className = 'ws';
  root.dataset.tab = id;
  $('tabPark').appendChild(root);

  const ws = new Workspace(root, state.profile, { ...wsOptions(id), tabId: id, initialReplayAnchor: opts.replayStart });
  const tab = {
    id,
    name: opts.name || tr('main.tab.defaultName', { n: state.tabs.length + 1 }),
    layout: opts.layout || '1',
    periods: Array.isArray(opts.periods) ? opts.periods : null,
    period: opts.period || null,
    cellSymbols: Array.isArray(opts.symbols) ? opts.symbols : null,
    ws, root
  };
  state.tabs.push(tab);
  const restoreProfiles = (tab.cellSymbols || []).map(id => (state.profiles || []).find(p => p.id === id) || null);
  const initialPeriods = tab.period ? [tab.period, ...(tab.periods || []).slice(1)] : tab.periods;
  await ws.applyLayout(tab.layout, { periods: initialPeriods, profiles: restoreProfiles });
  ws.opts.initialReplayAnchor = null;
  tab.period = ws.cells[0].app.periodKey;
  renderTabs();
  return tab;
}

function activateTab(id) {
  if ((state.challenge?.active || state._challengeStarting) && id !== state.activeTab) { updateStatus(tr('main.challenge.endFirst')); return false; }
  if ((state.pfController || state._pfTransition) && id !== state.activeTab) { updateStatus(tr('main.pf.exitFirst')); return false; }
  const tab = state.tabs.find(t => t.id === id);
  if (!tab) return false;
  if (state.activeTab !== id) {
    const previous = state.replay;
    previous?.setEmitter(null);
    previous?.pause();
  }
  state.activeTab = id;

  for (const t of state.tabs) {
    if (t === tab) { t.root.classList.add('active'); $('chart').appendChild(t.root); }
    else { t.root.classList.remove('active'); $('tabPark').appendChild(t.root); }
  }

  state.workspace = tab.ws;
  state.cxSync?.setWorkspace(tab.ws);
  state.wsLayout = tab.layout;
  state.wsPeriods = tab.periods;
  state._tabOfReplay = id;
  if (state.replay) state.replay.setEmitter((s) => { renderReplay(s); updateStatus(); });

  // 活动格子的 app/draw/pine 由 bindActiveCell 单点写入（别再手抄三份副本）
  bindActiveCell();
  applyChartThemeAll();
  applyThemePaneLayout();
  renderTabs();
  renderReplay();
  updateStatus();
  setTimeout(() => { try { tab.ws.resizeAll(); } catch {} }, 60);
  return true;
}

async function closeTab(id) {
  if (state._challengeStarting || state._challengeRestoring) { updateStatus(tr('main.challenge.endFirst')); return false; }
  if (state.pfController || state._pfTransition) { updateStatus(tr('main.pf.exitFirst')); return false; }
  const i = state.tabs.findIndex(t => t.id === id);
  if (i < 0) return false;
  if (state.tabs.length === 1) { updateStatus(tr('main.tab.keepOne')); return false; }
  // 挑战期间可关闭额外新建的图表 TAB，但当前挑战工作区必须保留
  if (state.challenge?.active && id === state.activeTab) { updateStatus(tr('main.challenge.endFirst')); return false; }
  const [tab] = state.tabs.splice(i, 1);
  try { tab.ws.multi?.pause(); } catch {}
  try { tab.ws.dispose(); } catch {}
  tab.root.remove();
  if (state.activeTab === id) activateTab(state.tabs[Math.max(0, i - 1)].id);
  saveTabs();
  renderTabs();
  return true;
}

/** 顶栏标签 ✕：关闭当前图表 TAB；只有一个时关闭工作区回首页；挑战模式退出回挑战页。 */
async function closeActiveChartTab() {
  if (state._pfTransition || state._challengeStarting || state._challengeRestoring || state._homeNavigation || state._endingSession) {
    updateStatus(tr('main.waitCurrentOperation'));
    return false;
  }
  if (state.pfController) { updateStatus(tr('main.pf.exitFirst')); return false; }
  if (state._standalone?.kind === 'challenge') {
    await goHome(setupPageUrl('challenge'));
    return true;
  }
  if (state.challenge?.active) { updateStatus(tr('main.challenge.endFirst')); return false; }
  if (state.tabs.length > 1) return closeTab(state.activeTab);
  if (!state.activeTab) return false;
  await goHome('dashboard.html');
  return true;
}

/** 关闭指标库（✕ / Esc / 再次点按钮都走这里） */
function closeIndicatorPanel() {
  const el = $('indicatorPanel');
  if (!el) return;
  el.hidden = true;
  $('btnIndicator')?.classList.remove('on');
  // 搜索框复位，避免下次打开还是上次的过滤词
  const q = $('indSearch');
  if (q && q.value) { q.value = ''; state.indQuery = ''; }
}

function renderTabs() {
  const box = $('tabList');
  if (!box) return;
  box.innerHTML = state.tabs.map(t => {
    const p = t.period || (t.ws?.active?.app?.periodKey) || '1m';
    return `<div class="tab ${t.id === state.activeTab ? 'on' : ''}" data-tab="${escapeHtml(t.id)}" role="tab"
      tabindex="0" title="${escapeHtml(tr('main.tab.renameHint'))}">
      <span class="tab-name">${escapeHtml(t.name)}</span>
      <span class="tab-sub">${escapeHtml(state.profile?.symbol || '')} · ${escapeHtml(p.toUpperCase())}${t.layout !== '1' ? ` · ${escapeHtml(layoutLabel(t.layout))}` : ''}</span>
      <button class="tab-x" data-close="${escapeHtml(t.id)}" title="${escapeHtml(tr('common.close'))}">✕</button>
    </div>`;
  }).join('');
  box.querySelectorAll('[data-tab]').forEach(el => {
    el.onclick = (e) => {
      if (e.target.closest('[data-close]') || e.target.closest('.tab-in')) return;
      const tab = state.tabs.find(t => t.id === el.dataset.tab);
      // 已激活的 tab：点名字即改名（像资源管理器那样），点其他地方不重复激活
      if (tab && tab.id === state.activeTab && e.target.closest('.tab-name')) {
        startTabRename(el, tab);
        return;
      }
      activateTab(el.dataset.tab);
    };
    // F2 / Enter（键盘聚焦时）改名；Delete 关闭
    el.onkeydown = (e) => {
      const tab = state.tabs.find(t => t.id === el.dataset.tab);
      if (!tab) return;
      if (e.key === 'F2' || (e.key === 'Enter' && !document.querySelector('.tab-in'))) {
        e.preventDefault(); startTabRename(el, tab);
      } else if (e.key === 'Delete' && state.tabs.length > 1) {
        e.preventDefault(); closeTab(tab.id);
      }
    };
    // 右键：重命名 / 关闭
    el.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const tab = state.tabs.find(t => t.id === el.dataset.tab);
      if (tab) openTabMenu(e, el, tab);
    };
    el.ondblclick = (e) => {
      e.stopPropagation();
      const tab = state.tabs.find(t => t.id === el.dataset.tab);
      if (tab) startTabRename(el, tab);
    };
  });
  box.querySelectorAll('[data-close]').forEach(b => {
    // 用 mousedown：改名输入框失焦会重渲染整条 tab，click 就落空了
    let closing = false;
    const doClose = async () => {
      if (closing) return;
      closing = true;
      b.closest('.tab')?.querySelector('.tab-in')?.blur();
      await closeTab(b.dataset.close);
    };
    b.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); doClose(); };
    // 程序化点击（自检/脚本）只有 click 没有 mousedown，用 detail===0 兜住
    b.onclick = (e) => { e.stopPropagation(); if (e.detail === 0) doClose(); };
  });
}

/** tab 右键菜单：重命名 / 关闭 / 新建 */
function openTabMenu(ev, el, tab) {
  const menu = $('tabMenu') || (() => {
    const m = document.createElement('div');
    m.id = 'tabMenu';
    m.className = 'ctx-menu tab-menu';
    m.hidden = true;
    document.body.appendChild(m);
    return m;
  })();
  menu.innerHTML = `
    <button class="mi" data-act="rename">${escapeHtml(tr('main.tab.rename'))}<span class="k">F2</span></button>
    <button class="mi" data-act="close" ${state.tabs.length < 2 ? 'disabled' : ''}>${escapeHtml(tr('main.tab.closeThis'))}</button>
    <button class="mi" data-act="new">${escapeHtml(tr('main.tab.new'))}</button>`;
  menu.style.left = `${Math.round(ev.clientX)}px`;
  menu.style.top = `${Math.round(ev.clientY)}px`;
  menu.hidden = false;

  menu.querySelector('[data-act="rename"]').onclick = () => {
    menu.hidden = true;
    startTabRename(el, tab);
  };
  menu.querySelector('[data-act="close"]').onclick = async () => {
    menu.hidden = true;
    if (state.tabs.length > 1) await closeTab(tab.id);
  };
  menu.querySelector('[data-act="new"]').onclick = async () => {
    menu.hidden = true;
    $('tabNew').click();
  };

  const close = (e) => {
    if (menu.contains(e.target)) return;
    menu.hidden = true;
    document.removeEventListener('mousedown', close, true);
  };
  document.addEventListener('mousedown', close, true);
}

/** 双击 tab → 行内改名（避免原生 prompt 阻塞渲染进程） */
function startTabRename(el, tab) {
  const nameEl = el.querySelector('.tab-name');
  if (!nameEl || el.querySelector('.tab-in')) return;
  const old = tab.name;
  const inp = document.createElement('input');
  inp.className = 'tab-in';
  inp.value = old;
  inp.maxLength = 20;
  inp.spellcheck = false;
  nameEl.style.display = 'none';
  nameEl.replaceWith(inp);
  inp.focus();
  inp.select();

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    const val = (inp.value || '').trim().slice(0, 20);
    if (commit && val && val !== old) {
      tab.name = val;
      saveTabs();
      updateStatus(tr('main.tab.renamed', { name: val }));
    }
    renderTabs();
  };
  inp.onclick = (e) => e.stopPropagation();
  inp.ondblclick = (e) => e.stopPropagation();
  inp.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  inp.onblur = () => finish(true);
}

async function saveTabs() {
  if (state._standalone) return;
  const data = state.tabs.map(t => ({
    id: t.id, name: t.name, layout: t.layout,
    periods: t.ws ? t.ws.cells.map(c => c.app.periodKey) : t.periods,
    symbols: t.ws ? t.ws.cells.map(c => c.profile?.id || null) : t.cellSymbols,
    period: t.ws ? t.ws.cells[0]?.app.periodKey : t.period
  }));
  try { await kvSet('ui:tabs', data); } catch {}
}

function wireTabs() {
  renderTabs();
  $('tabNew').onclick = async () => {
    const used = new Set(state.tabs.map(t => (t.ws?.cells[0]?.app?.periodKey) || t.period));
    const nextPeriod = TAB_PERIODS.find(p => !used.has(p)) || '1m';
    const tab = await createTab({ name: tr('main.tab.defaultName', { n: state.tabs.length + 1 }), layout: '1', period: nextPeriod });
    activateTab(tab.id);
    await saveTabs();
    updateStatus(tr('main.tab.created', { name: tab.name, period: nextPeriod.toUpperCase() }));
  };
}

/* ---------------- 多图工作区辅助 ---------------- */

/** 所有格子的图表都套一遍图表主题 */
function applyChartThemeAll() {
  const st = buildChartTheme(state.theme);
  (state.workspace?.cells || []).forEach(c => { try { c.app.chart.setStyles(st); } catch {} });
}

/** 版面设置（涨跌色/网格/自定义底色）应用到所有格子 */
function applyThemePaneLayout() {
  (state.workspace?.cells || []).forEach(c => {
    try { chartApplyLayout(c.app.chart, state.layout); } catch {}
  });
}

/** 切到某一格：绘图/指标/交易/周期显示都跟着走（app/draw/pine 是 getter，无需重绑） */
function bindActiveCell() {
  const ws = state.workspace;
  if (!ws) return;
  // [P0] 分屏时回放时钟跟随第 1 格；交易也只对第 1 格，对照图只看不交易
  setTradeUIApp(ws.cells[0]?.app);
  hideOvBar();
  renderPeriods();
  renderTools();
  renderPineApplied();
  updateStatus();
  if (ws.cells.length > 1) {
    const cell = ws.active;
    if (cell) cell.el.querySelector('.cell-tag').textContent = `${cell.profile?.symbol || state.profile?.symbol || ''} · ${cell.app.periodKey.toUpperCase()}`;
  }
}

function renderPeriods() {
  const nav = $('periods');
  nav.innerHTML = '';
  for (const p of PERIODS) {
    const b = document.createElement('button');
    b.textContent = p.label;
    b.dataset.key = p.key;
    b.className = p.key === state.app?.periodKey ? 'active' : '';
    b.onclick = async () => {
      if (state._pfTransition || state._pfSwitching) { updateStatus(tr('main.pf.switchingWait')); return; }
      const ws = state.workspace, cell = ws?.active, replay = ws?.multi;
      if (!cell || !replay) return;
      [...nav.children].forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      hideOvBar();
      const t0 = performance.now();
      try {
        await replay.changePeriod(async () => {
          if (ws !== state.workspace || replay !== ws.multi || !ws.cells.includes(cell) ||
              state._pfTransition || state._pfSwitching || cell.app.periodKey === p.key) return;
          if (state.replayMode && replay.cursor != null) {
            const cursor = state._dayWindow ? state.session.cursor ?? replay.cursor : replay.cursor;
            if ((state._dayWindow || state.pfController || state.challenge?.active) && p.spanMs > 60_000 &&
                !await cell.replay.source.prevBar(Math.floor(cursor / p.spanMs) * p.spanMs)) {
              updateStatus(tr('main.period.missingPriorBars'));
              return;
            }
            // The native engine can otherwise execute on unbounded bars as replay stops and restarts.
            await cell.pine.withExecutionPaused(() =>
              cell.replay.setStart(cursor, { skipAccountNavigation: true, period: p.key }));
          } else {
            await cell.app.switchPeriod(p.key);
          }
          if (!ws.cells.includes(cell)) return;
          cell.draw.periodKey = p.key;
          await cell.draw.load();
          try { if (cell === ws.cells[0]) state.tradeUI?.sync?.(); } catch {}
          cell.el.querySelector('.cell-tag').textContent = `${cell.profile.symbol} · ${p.key.toUpperCase()}`;
          if (!state.pfController) {
            const t = state.tabs.find(x => x.ws === ws);
            if (t) {
              t.periods = ws.cells.map(c => c.app.periodKey);
              t.period = t.periods[0];
              await saveTabs();
            }
          }
          renderTabs();
          if (ws !== state.workspace) return;
          if (!state.pfController && cell === ws.cells[0] && state.session && state.session.endedAt == null && state.replayMode && state._backtestReady) {
            saveReplayProgress(state.session, replay.cursor, p.key);
          }
          if (!state.pfController) {
            state.wsPeriods = ws.cells.map(c => c.app.periodKey);
            kvSet('ui:split', { key: state.wsLayout, periods: state.wsPeriods });
          }
          updateStatus(tr('main.period.switched', { label: p.label, ms: Math.round(performance.now() - t0) }));
          markDirty();
          schedulePineRefresh();
        });
      } catch (error) {
        if (ws === state.workspace) updateStatus(tr('main.period.switchFailed', { error: error.message }));
      } finally {
        if (ws === state.workspace) renderPeriods();
      }
    };
    nav.appendChild(b);
  }
  if (uiEnabled) { mountPeriodToggle(); syncPeriodToggle(); }
}

function updateStatus(extra = '') {
  // 空串 = 「沿用上一条消息」：周期内多次刷新状态栏不该把「随机起点 xx ms」这类
  // 操作反馈擦掉（旧实现在这里被定时刷新清空，用户看不到结果）
  if (extra) state.statusMsg = extra;
  extra = extra || state.statusMsg || '';
  const app = state.app;
  if (!app) { $('stPeriod').textContent = '-'; $('stLoaded').textContent = '-'; $('stMsg').textContent = extra; return; }
  let n = app.bars ? app.bars.length : 0;
  if (app.dataError) extra = tr('main.status.dataError', { error: app.dataError.message || app.dataError });
  // 自愈：窗口里有行情但业务取到 0 根 = anchor 落在窗口之外（换品种/恢复视图的各种路径都可能造成）。
  // 直接把锚点拉回窗口最新一根，用户不用手动点「最新」。
  if (n === 0 && (app.feed?.mirror?.length || 0) > 0 && !app._healing && !state.replayMode && !state.pfController && !state._pfTransition && !app._controlledRebuild && !app.chart?.replay?.state?.active) {
    app._healing = true;
    try { Promise.resolve(app.seek(app.feed.mirror[app.feed.mirror.length - 1].time)).catch(() => {}); } catch {}
    setTimeout(() => { app._healing = false; }, 1200);
  }
  $('stPeriod').textContent = tr('main.status.period', { period: app.periodKey });
  $('stLoaded').textContent = tr('main.status.loaded', { n, ms: app.stats.lastMs });
  $('stMsg').textContent = extra;
}

/* ---------------- 回放 ---------------- */

function renderEventCountdown(cursor = null) {
  const el = $('eventCountdown');
  if (!el) return;
  const ts = Number.isFinite(cursor) ? cursor : state.replay?.cursor;
  const events = state.eventCalendar;
  const visible = !!state.replayMode && Number.isFinite(ts) && Array.isArray(events) && events.length > 0;
  if (!visible) {
    el.hidden = true;
    el.textContent = '';
    el.removeAttribute('title');
    delete el.dataset.state;
    return;
  }
  const info = describeEventDay(events, ts);
  if (info.state === 'none') {
    el.hidden = true;
    el.textContent = '';
    el.removeAttribute('title');
    delete el.dataset.state;
    return;
  }
  el.hidden = false;
  el.dataset.state = info.state;
  el.textContent = formatCountdownText(info, ts);
  el.title = info.today.map(event => formatEventLine(event, ts)).join('\n');
}

function renderReplay(s = null) {
  const st = s || (state.replay ? state.replay.state() : null);
  if (!st) return;
  $('cursorInfo').textContent = tr('main.replay.cursorInfo', {
    time: fmtTs(st.cursor), state: st.playing ? tr('main.replay.playing') : tr('main.replay.paused'), speed: st.speed,
  });
  $('play').textContent = st.playing ? tr('main.replay.pause') : tr('main.replay.play');
  renderEventCountdown(st.cursor);
  renderDayProgress();
}

const dayMoney = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'exceptZero' });
const dayClock = ts => fmtHM(pfEasternTime(ts).minutes);

function renderDayProgress() {
  tradePanel.refreshTradeControls();
  const challenge = state.trade === state.challenge?.account ? state.challenge : null;
  const window = challenge || state._dayWindow;
  const root = $('replayDayBar');
  const hidden = !state.replayMode || !window || !!state.pfController;
  if (root.hidden !== hidden) root.hidden = hidden;
  if (hidden) return;
  const done = challenge ? !challenge.active : state.session?.endedAt != null;
  const through = challenge?.account.challengeBar?.timestamp ?? state.replay?.primary?.revealedThrough ?? window.startTs;
  const openTs = window.openTs ?? window.startTs;
  const elapsed = Math.max(0, through - openTs);
  const left = Math.max(0, Math.ceil((window.endTs - through) / 60_000));
  const sim = state.trade;
  const score = challenge ? challenge.score || scoreChallenge(challenge.account.trades, { initial: challenge.startEquity }) : null;
  const pnl = done && score ? score.net : (sim?.balance ?? 0) - (sim?.equity ?? 0);
  $('replayDayMode').textContent = challenge ? (challenge.mode === 'daily' ? tr('main.replayDay.daily') : tr('main.replayDay.random')) :
    (state.replayCfg.kind === 'session' ? tr('main.replayDay.session') : tr('main.replayDay.randomDay'));
  $('replayDayHours').textContent = `${window.day} · ${dayClock(openTs)}–${dayClock(window.endTs)} ET`;
  $('replayDayProgress').value = done ? 1 : Math.min(1, elapsed / (window.endTs - openTs));
  $('replayDayRemaining').textContent = done ? tr('main.replayDay.settled') : tr('main.replayDay.remaining', { h: Math.floor(left / 60), m: left % 60 });
  $('replayDayPnl').textContent = tr('main.replayDay.pnl', {
    label: challenge ? tr('main.replayDay.challengePnl') : tr('main.replayDay.backtestPnl'),
    value: dayMoney.format(pnl),
  });
  $('replayDayPnl').dataset.sign = pnl > 0 ? 'up' : pnl < 0 ? 'down' : '';
  $('replayDayR').hidden = !score;
  $('replayDayR').textContent = score ? `${(score.r ?? 0).toFixed(2)}R` : '';
  $('replayDayFinish').disabled = done || !!state._settlingDay;
}

function renderSessionEnd() {
  tradePanel.refreshTradeControls();
  const button = $('wsEndSession');
  const ended = state.session?.endedAt != null;
  const hidden = !state._backtestReady || !!state._dayWindow || !state.session || !tradePanel.isBacktestAccount();
  const disabled = ended || !!state._endingSession;
  const label = ended ? tr('main.session.archived') : tr('main.session.end');
  if (button.hidden !== hidden) button.hidden = hidden;
  if (button.disabled !== disabled) button.disabled = disabled;
  if (button.textContent !== label) button.textContent = label;
}

async function finishDayBacktest(auto = false) {
  const session = state.session, replay = state.replay, trade = state.trade, window = state._dayWindow;
  if (!window || !session || session.endedAt != null || !trade || state._settlingDay) return;
  state._settlingDay = true;
  replay.pause();
  try {
    const bar = await replay.source.prevBar(Math.min(window.endTs, replay.primary.revealedThrough + 1));
    if (!bar || bar.timestamp < window.startTs) throw new Error(tr('main.session.lastBarUnavailable'));
    if (session !== state.session || trade !== state.trade || replay !== state.replay) return;
    if (trade.pos) trade.closePos(bar.close, bar, auto ? 'session-close' : 'manual');
    trade.cancelOrders();
    trade.readOnly = true;
    if (!await saveReplayProgress(session, bar.timestamp, replay.primary.app.periodKey)) throw new Error(tr('main.session.cleared'));
    await store.end(session);
    if (session.endedAt == null) throw new Error(tr('main.session.cleared'));
    renderTrade(trade.snapshot());
    await renderSession();
    updateStatus(tr('main.session.settledArchived'));
  } catch (error) {
    if (session === state.session && trade === state.trade) trade.readOnly = session.endedAt != null;
    updateStatus(tr('main.session.settleFailed', { error: error.message }));
  } finally {
    state._settlingDay = false;
    renderDayProgress();
  }
}

function wireReplay() {
  $('wsEndSession').onclick = async () => {
    const ending = sessionUi.endSession();
    renderSessionEnd();
    await ending;
    renderTrade(state.trade.snapshot());
    renderSessionEnd();
  };
  renderSessionEnd();
  $('replayStartControls').hidden = !!state._dayWindow || state._standalone?.kind === 'challenge';
  $('replayDayFinish').onclick = async () => {
    state.replay?.pause();
    await state.replay?._currentStep;
    if (state.challenge?.active) await finishChallenge();
    else await finishDayBacktest();
  };
  $('setStart').onclick = async () => {
    if (!state.replay) return;
    if (state._dayWindow) { updateStatus(tr('main.replay.startByQuestion')); return; }
    const v = $('startAt').value;
    if (!v) return;
    const ts = Date.parse(v + ':00Z');
    const ms = await applyStart(ts);
    if (ms != null) updateStatus(tr('main.replay.startSet', { time: fmtTs(ts), ms }));
  };
  /** 在数据范围内随机取一个起点（避开首尾各一天，落点吸到真实存在的 1m bar） */
  async function pickRandomStart() {
    const p = state.profile;
    const rp = state.replay;
    if (!p || !rp) return 0;
    const day = 86400000;
    const lo = p.first + day;
    const hi = p.last - day;
    if (!(hi > lo)) return 0;
    let ts = lo + Math.floor(Math.random() * (hi - lo));
    // 先对齐到当前周期网格：源是 1m，5m/15m 的 bar 开盘时刻不在 1m 的随机落点上，
    // 不对齐就会选出源里存在、当前周期没有的时间戳
    const span = PERIODS.find(x => x.key === (state.app?.periodKey || '1m'))?.spanMs || 60000;
    ts = Math.ceil(ts / span) * span;
    try {
      const nb = await rp.source.nextBars(ts, 1);
      if (nb && nb[0]) ts = nb[0].timestamp;      // 落在休市/缺口里就顺延到下一根真 bar
    } catch {}
    // 源里有、图上的镜像里没有（窗口外/被裁剪）时继续吸附到镜像的真 bar，
    // 否则游标落在空档 → app.lastBar() 与 cursor 不一致
    try {
      const feed = state.app?.feed;
      // 当前镜像可能只含最近 300 根实时 bar；不能把几年前的随机起点吸到镜像首根。
      if (feed?.barAt && feed.mirror?.length && ts >= feed.mirror[0].time && !feed.barAt(ts)) {
        const b = feed.barAtOrAfter?.(ts);
        if (b) ts = b.timestamp;
      }
    } catch {}
    return ts;
  }

  async function applyStart(ts) {
    const t0 = performance.now();
    const replay = state.replay;
    const ok = await replay.setStart(ts);
    if (ok === false || state.replay !== replay) return null;
    $('startAt').value = fmtLocalInput(ts);
    if (state.session && state.session.endedAt == null) {
      const ses = state.session;
      ses.startTs = ts;
      state._tradeSave = (state._tradeSave || Promise.resolve()).then(() => store.updateMeta(ses.id, { startTs: ts })).catch(e => logErr('replay:saveStart', e));
    }
    // 游标必须落在一根真实存在的 bar 上（1m 源 + 5m 周期的组合下，随机时间点常常
    // 不在当前周期的开盘网格上 → app.lastBar() 落后游标，回放窗口与游标口径打架）
    let lb = state.app?.lastBar?.();
    for (let i = 0; i < 12 && !lb; i++) { await new Promise(r => setTimeout(r, 40)); lb = state.app?.lastBar?.(); }
    if (lb && state.replay && state.replay.cursor !== lb.timestamp) {
      state.replay.cursor = lb.timestamp;
      try { state.replay.emit?.(); } catch {}
    }
    if (state.draw) await state.draw.load();
    markDirty();
    schedulePineRefresh();
    return Math.round(performance.now() - t0);
  }

  $('randomStart').onclick = async () => {
    if (!state.replay) return;
    if (state._dayWindow) { updateStatus(tr('main.replay.newBacktestForDay')); return; }
    const ts = await pickRandomStart();
    if (!ts) { updateStatus(tr('main.replay.rangeTooSmall')); return; }
    const ms = await applyStart(ts);
    if (ms != null) updateStatus(tr('main.replay.randomStart', { time: fmtTs(ts), ms }));
  };

  $('fwd').onclick = async () => { if (state.replay) await state.replay.step(1); };
  $('back').onclick = async () => {
    if (!state.replay) return;
    if (await state.replay.back(1) === false) return;
    if (state.draw) await state.draw.load();
    if (state.trade) { state.trade._lastPrice = state.app.lastBar()?.close ?? null; state.trade.emit(); }
    schedulePineRefresh();
  };
  $('play').onclick = () => {
    state.replay?.toggle();
    if (!state.replay?.playing) schedulePineRefresh();
  };
  $('speed').onchange = (e) => state.replay?.setSpeed(Number(e.target.value));
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target;
    if (target?.matches?.('input,select,textarea,button,a,[role="button"],[contenteditable="true"]') || target?.isContentEditable) return;
    if (document.querySelector('dialog[open]')) return;
    if (e.code === 'Space') { e.preventDefault(); state.replay?.toggle(); if (!state.replay?.playing) schedulePineRefresh(); }
    else if (e.code === 'ArrowRight') { e.preventDefault(); state.replay?.step(1); }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); $('back').click(); }
    else if (e.key === 'r' || e.key === 'R') { (e.shiftKey ? $('randomStart') : $('setStart')).click(); }
    else if (e.key === 'Escape') { state.draw?.cancel(); renderTools(); }
  });
}

/** 回放推进时：UI 节流（120ms）；Pine 指标每 120 根或暂停时重算 */
let _tickTimer = null, _pushedSincePine = 0;
function scheduleTick() {
  if (_tickTimer) return;
  _tickTimer = setTimeout(() => {
    _tickTimer = null;
    updateStatus();
    updateFloating();
    renderLegend();
    renderDayProgress();
  }, 120);
}

let _pineTimer = null;
function schedulePineRefresh(delay = 400) {
  if (!state.pine) return;
  if (_pineTimer) clearTimeout(_pineTimer);
  _pineTimer = setTimeout(() => {
    _pineTimer = null;
    refreshPine();
  }, delay);
}

function updateFloating() {
  const t = state.trade;
  if (!t || !t.pos || t._lastPrice == null) return;
  const fl = (t.pos.side === 'long' ? t._lastPrice - t.pos.entry : t.pos.entry - t._lastPrice) * t.pos.qty;
  const b = $('posBox').querySelector('b');
  if (b) { b.textContent = fl.toFixed(2); b.className = fl >= 0 ? 'pos' : 'neg'; }
}

/* ---------------- 绘图 ---------------- */

function renderTools() {
  const box = $('tools');
  if (!box) return;
  if (window.__VELA_BRANCH__) { box.hidden = true; return; }   // [P5] Vela 用官方原生工具栏
  const d = state.draw;
  const active = d?.activeTool;
  const canUndo = !!(d && d.history && d.history.length);
  const canRedo = !!(d && d.future && d.future.length);
  box.innerHTML = `
    <button class="drag" data-act="drag" title="${escapeHtml(tr('main.tools.drag'))}">${'<i></i>'.repeat(6)}</button>
    <button data-act="magnet" class="${isMagnetOn() ? 'active' : ''}" title="${escapeHtml(tr('main.tools.magnetTitle'))}">${TOOL_ACTIONS.magnet}</button>
    <span class="tb-sep"></span>
    ${TOOLS.map((t, i) => `${i === TOOLS.length - 2 ? '<span class="tb-sep"></span>' : ''}<button data-tool="${t.key}" class="${active === t.key ? 'active' : ''}" title="${escapeHtml(ovLabel(t.key) || t.label)}">${t.icon}</button>`).join('')}
    <span class="tb-sep"></span>
    <button data-act="undo" ${canUndo ? '' : 'disabled'} title="${escapeHtml(tr('main.tools.undo'))}">${TOOL_ACTIONS.undo}</button>
    <button data-act="redo" ${canRedo ? '' : 'disabled'} title="${escapeHtml(tr('main.tools.redo'))}">${TOOL_ACTIONS.redo}</button>
    <button data-act="removeLast" title="${escapeHtml(tr('main.tools.removeLast'))}">${TOOL_ACTIONS.removeLast}</button>
    <button data-act="clear" title="${escapeHtml(tr('main.tools.clear'))}">${TOOL_ACTIONS.clear}</button>
    <button data-act="manage" title="${escapeHtml(tr('main.tools.manage'))}">▤</button>
    <button data-act="style" title="${escapeHtml(tr('main.tools.style'))}">${TOOL_ACTIONS.style}</button>
    <span class="tb-sep"></span>
    <button data-act="collapse" title="${escapeHtml(toolsState().mode === 'rail' ? tr('main.tools.toFloat') : tr('main.tools.toRail'))}">${toolsState().mode === 'rail' ? TOOL_ACTIONS.float : TOOL_ACTIONS.collapse}</button>
  `;

  // 图标按钮只有 title：补 aria-label，读屏/键盘才有名字（B1）
  box.querySelectorAll('button').forEach(b => {
    if (!b.getAttribute('aria-label')) {
      const label = b.getAttribute('title') || (b.dataset.tool ? (TOOLS.find(t => t.key === b.dataset.tool)?.label || '') : '');
      if (label) b.setAttribute('aria-label', label);
    }
  });
  box.querySelector('[data-act="manage"]')?.addEventListener('click', () => openDrawMgr());
  box.querySelectorAll('button[data-tool]').forEach(b => {
    const t = TOOLS.find(x => x.key === b.dataset.tool);
    b.onclick = () => {
      if (!state.draw) return;
      hideOvBar();
      state.draw.activate(b.dataset.tool);
      renderTools();
      $('toolHint').textContent = b.dataset.tool === 'polyline'
        ? tr('main.tools.hintPolyline')
        : tr('main.tools.hintDraw', { label: ovLabel(t.key) || t.label });
    };
  });
  box.querySelectorAll('button[data-act]').forEach(b => {
    const act = b.dataset.act;
    if (act === 'drag') return;
    b.onclick = () => {
      const d2 = state.draw;
      if (!d2) return;
      if (act === 'magnet') {
        const now = toggleMagnet();
        state.app?.setMagnet?.(now);   // [vela P3] 原生吸附
        markDirty();
        renderTools();
        updateStatus(now ? tr('main.tools.magnetOn') : tr('main.tools.magnetOff'));
        return;
      }
      if (act === 'undo') { d2.undo(); renderTools(); }
      else if (act === 'redo') { d2.redo(); renderTools(); }
      else if (act === 'removeLast') { d2.removeLast(); renderTools(); }
      else if (act === 'clear') { d2.clear(); renderTools(); }
      else if (act === 'style') {
        if ($('drawStylePanel').hidden) openDrawStylePanel(); else closeDrawStylePanel();
      }
      else if (act === 'collapse') {
        const next = toolsState().mode === 'rail' ? 'float' : 'rail';
        setToolsMode(next);
        updateStatus(next === 'rail' ? tr('main.tools.docked') : tr('main.tools.floating'));
      }
    };
  });
  if (!active) $('toolHint').textContent = '';
}

/* ---------------- 选中绘图：浮动操作条 ---------------- */

const OV_LABEL_KEYS = {
  segment: 'segment', rayLine: 'rayLine', horizontalStraightLine: 'horizontalStraightLine',
  horizontalRayLine: 'horizontalRayLine', priceLine: 'priceLine', fibonacciLine: 'fibonacciLine',
  priceChannelLine: 'priceChannelLine', brush: 'brush', longPosition: 'longPosition',
  shortPosition: 'shortPosition', polyline: 'polyline'
};
function ovLabel(name) {
  const key = OV_LABEL_KEYS[name];
  return key ? tr(`main.ov.${key}`) : '';
}

function chartRect() { return $('chart').getBoundingClientRect(); }

/** 覆盖层点位 → 图表内像素坐标（chart.convertToPixel 用的是图表左上角原点） */
function overlayPixels(o) {
  const chart = state.app?.chart;
  if (!chart || chart.isVela) return [];   // [vela P3] 命中/拖拽由 Vela 原生选择接管

  const pts = (o.points || []).filter(p => p.timestamp != null && Number.isFinite(p.value));
  if (!pts.length) return [];
  try {
    const res = chart.convertToPixel(pts.map(p => ({ timestamp: p.timestamp, value: p.value })), { paneId: o.paneId });
    const arr = Array.isArray(res) ? res : [res];
    return arr.filter(a => a && Number.isFinite(a.x) && Number.isFinite(a.y));
  } catch { return []; }
}

function distToSeg(px, py, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

function hitOverlay(vx, vy) {
  const chart = state.app?.chart;
  if (!chart) return null;
  const r = chartRect();
  const px = vx - r.left, py = vy - r.top;
  let best = null, bestD = 9;
  for (const o of (chart.isVela ? (state.app?.overlayList?.() || []) : (chart.getOverlays?.() || []))) {
    const pts = overlayPixels(o);
    if (!pts.length) continue;
    let d = Math.min(...pts.map(p => Math.hypot(p.x - px, p.y - py)));
    for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, distToSeg(px, py, pts[i], pts[i + 1]));
    if (d < bestD) { bestD = d; best = o; }
  }
  return best;
}

function hideOvBar() {
  $('ovBar').hidden = true;
  $('ovMenu').hidden = true;
  state.selOverlay = null;
}

function showOvBar(o) {
  const chart = state.app?.chart;
  if (!chart || !o) return;
  state.selOverlay = o.id;
  const line = o.styles?.line || {};
  $('ovName').textContent = ovLabel(o.name) || o.name;
  $('ovColor').value = toHexColor(line.color);
  const w = String(line.size ?? 1);
  if (![...$('ovWidth').options].some(op => op.value === w)) {
    const opt = document.createElement('option');
    opt.value = w; opt.textContent = `${w}px`;
    $('ovWidth').appendChild(opt);
  }
  $('ovWidth').value = w;

  const bar = $('ovBar');
  bar.hidden = false;
  const br = bar.getBoundingClientRect();
  const pts = overlayPixels(o);
  const r = chartRect();
  let x = window.innerWidth / 2, y = 130;
  if (pts.length) {
    const top = Math.min(...pts.map(p => p.y));
    const cx = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
    x = r.left + cx - br.width / 2;
    y = r.top + top - br.height - 10;
  }
  x = Math.min(Math.max(8, x), window.innerWidth - br.width - 8);
  y = Math.min(Math.max(8, y), window.innerHeight - br.height - 8);
  bar.style.left = `${Math.round(x)}px`;
  bar.style.top = `${Math.round(y)}px`;
}

/** 当前选中绘图对应的工具 key */
function selOverlayTool() {
  const o = (state.app?.overlayList?.() || []).find(x => x.id === state.selOverlay);
  return o ? o.name : null;
}

/** 渲染 ⋯ 菜单里的线型/模板列表 */
function renderOvMenu() {
  const tool = selOverlayTool();
  const o = (state.app?.overlayList?.() || []).find(x => x.id === state.selOverlay);
  const cur = o?.styles?.line?.style || 'solid';
  $('ovLs').querySelectorAll('.ov-chip').forEach(b => b.classList.toggle('on', b.dataset.ls === cur));
  $('ovTplSaveRow').hidden = true;

  const box = $('ovTplList');
  box.innerHTML = '';
  if (!tool) return;
  const list = state.drawTemplates?.templates?.[tool] || [];
  const defId = state.drawTemplates?.defaults?.[tool];
  if (!list.length) {
    box.innerHTML = `<div class="empty">${escapeHtml(tr('main.tools.noTemplates'))}</div>`;
    return;
  }
  for (const t of list) {
    const row = document.createElement('div');
    row.className = 'tpl';
    row.innerHTML = `<span class="dot" style="background:${escapeHtml(t.line?.color || themeLineColor())}"></span>
      <span class="nm">${escapeHtml(t.name)}</span>
      ${t.id === defId ? `<span class="badge2">${escapeHtml(tr('main.tools.defaultBadge'))}</span>` : ''}
      <button class="del" title="${escapeHtml(tr('main.tools.deleteTemplate'))}">×</button>`;
    row.onclick = (e) => {
      if (e.target.classList.contains('del')) {
        state.drawTemplates = removeTemplate(state.drawTemplates, tool, t.id);
        markDirty();
        saveTemplateStore(state.drawTemplates);
        renderOvMenu();
        return;
      }
      applyTemplate(t, true);
    };
    box.appendChild(row);
  }
}

/** 把模板套到当前选中的绘图上，并可顺带设为该工具默认 */
function applyTemplate(tpl, makeDefault) {
  const id = state.selOverlay;
  const o = (state.app?.overlayList?.() || []).find(x => x.id === id);
  if (!o || !tpl) return;
  const line = { ...tpl.line };
  state.app.chart.overrideOverlay?.({ id, styles: { line } });
  if (o.name === 'fibonacciLine' && Array.isArray(tpl.levels) && tpl.levels.length) {
    state.app.chart.overrideOverlay?.({ id, extendData: { levels: tpl.levels.slice() } });
  }
  state.draw.capture();
  state.draw.persist();
  if (makeDefault) {
    state.drawTemplates = setDefaultTemplate(state.drawTemplates, o.name, tpl.id);
    markDirty();
    saveTemplateStore(state.drawTemplates);
  }
  renderOvMenu();
  refreshOvBar();
  updateStatus(tr('main.tools.templateApplied', { name: tpl.name, suffix: makeDefault ? tr('main.tools.asDefault') : '' }));
}

/** 应用该工具的默认模板（没有模板时回到全局样式） */
function applyDefaultTemplate(overlayId) {
  const o = (state.app?.overlayList?.() || []).find(x => x.id === overlayId);
  if (!o) return;
  const tpl = defaultTemplateOf(state.drawTemplates, o.name);
  if (tpl) { applyTemplate(tpl, false); return; }
  const st = state.draw.styleFor(o.name);
  state.app.chart.overrideOverlay?.({ id: overlayId, styles: st.styles });
  state.draw.capture();
  state.draw.persist();
  refreshOvBar();
  updateStatus(tr('main.tools.builtinRestored'));
}

/** 把当前选中绘图的样式存成模板 */
function saveOverlayAsTemplate() {
  const tool = selOverlayTool();
  const o = (state.app?.overlayList?.() || []).find(x => x.id === state.selOverlay);
  if (!tool || !o) return;
  const nameRaw = $('ovTplName').value.trim();
  const list = state.drawTemplates?.templates?.[tool] || [];
  const name = nameRaw || `${ovLabel(tool) || tool} ${list.length + 1}`;
  const line = o.styles?.line || { color: '', size: 1, style: 'solid' };
  const tpl = {
    name,
    line: { color: line.color, size: line.size, style: line.style, dashedValue: line.dashedValue },
    ...(tool === 'fibonacciLine' && o.extendData?.levels ? { levels: o.extendData.levels.slice() } : {})
  };
  const { store, item } = addTemplate(state.drawTemplates, tool, tpl);
  state.drawTemplates = setDefaultTemplate(store, tool, item.id);
  markDirty();
  saveTemplateStore(state.drawTemplates);
  $('ovTplName').value = '';
  $('ovTplSaveRow').hidden = true;
  renderOvMenu();
  // 内容变了重新夹一下，避免超出视口
  const el = $('ovMenu');
  if (!el.hidden) placeAt(el, parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0);
  updateStatus(tr('main.tools.templateSaved', { name: item.name, tool: ovLabel(tool) || tool }));
}

function renderOvMenuForTest() { renderOvMenu(); }

function refreshOvBar() {
  if (!state.selOverlay) return;
  const o = (state.app?.overlayList?.() || []).find(x => x.id === state.selOverlay);
  if (o) showOvBar(o); else hideOvBar();
}

function wireOverlayBar() {
  $('chart').addEventListener('click', (e) => {
    if (state.draw?.activeTool) return;
    const o = hitOverlay(e.clientX, e.clientY);
    if (o) showOvBar(o); else hideOvBar();
  });

  $('ovColor').oninput = (e) => {
    if (state.selOverlay) state.draw.updateOverlayStyle(state.selOverlay, { color: e.target.value });
  };
  $('ovWidth').onchange = (e) => {
    if (state.selOverlay) state.draw.updateOverlayStyle(state.selOverlay, { size: Number(e.target.value) });
  };
  $('ovDel').onclick = () => {
    const id = state.selOverlay;
    if (!id) return;
    hideOvBar();
    if (state.draw.removeOverlayById(id)) updateStatus(tr('main.tools.overlayDeleted'));
  };
  $('ovTune').onclick = () => openDrawStylePanel();
  $('ovMore').onclick = () => {
    const el = $('ovMenu');
    if (!el.hidden) { el.hidden = true; return; }
    renderOvMenu();
    const r = $('ovMore').getBoundingClientRect();
    placeAt(el, Math.round(r.right - 170), Math.round(r.bottom + 6));
  };
  $('ovMenu').querySelectorAll('.mi').forEach(b => {
    b.onclick = () => {
      const id = state.selOverlay;
      if (!id) return;
      const act = b.dataset.ov;
      if (act === 'save') { $('ovTplSaveRow').hidden = false; $('ovTplName').value = ''; $('ovTplName').focus(); return; }
      if (act === 'apply-default') { applyDefaultTemplate(id); $('ovMenu').hidden = true; refreshOvBar(); return; }
      if (act === 'fib') { openDrawStylePanel(); $('ovMenu').hidden = true; return; }
      if (act === 'reset') {
        const o = (state.app.overlayList?.() || []).find(x => x.id === id);
        if (o) {
          const st = state.draw.styleFor(o.name);
          state.app.chart.overrideOverlay?.({ id, styles: st.styles });
          state.draw.capture();
          state.draw.persist();
        }
        $('ovMenu').hidden = true;
        refreshOvBar();
      }
    };
  });

  // 线型 chips
  $('ovLs').querySelectorAll('.ov-chip').forEach(b => {
    b.onclick = () => {
      const id = state.selOverlay;
      if (!id) return;
      const style = b.dataset.ls;
      state.draw.updateOverlayStyle(id, {
        style,
        dashedValue: style === 'dotted' ? [1, 3] : style === 'dashed' ? [5, 4] : [0, 0]
      });
      renderOvMenu();
      refreshOvBar();
    };
  });

  // 保存模板
  $('ovTplSaveOk').onclick = () => saveOverlayAsTemplate();
  $('ovTplName').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveOverlayAsTemplate(); });

  document.addEventListener('mousedown', (e) => {
    if ($('ovBar').hidden) return;
    const inBar = $('ovBar').contains(e.target) || $('ovMenu').contains(e.target);
    const inChart = $('chart').contains(e.target);
    if (!inBar && !inChart) hideOvBar();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideOvBar(); });
}

/* ---------------- 绘图用色（样式面板 / 浮动条共用） ---------------- */

function toHexColor(v) {
  return /^#[0-9a-f]{6}$/i.test(v || '') ? v : themeLineColor();
}

/* ---------------- 绘图样式面板（实现见 drawStyleUi.js） ---------------- */

const openDrawStylePanel = (...a) => drawStyleUi.openDrawStylePanel(...a);
const closeDrawStylePanel = (...a) => drawStyleUi.closeDrawStylePanel(...a);
const wireDrawStylePanel = (...a) => drawStyleUi.wireDrawStylePanel(...a);

/* ---------------- 悬浮工具栏：拖动 / 收起 ---------------- */

function toolsState() {
  if (window.__VELA_BRANCH__) return { mode: 'rail' };   // [P5]
  if (!state.tools) state.tools = { mode: 'float', x: null, y: null };
  if (!state.tools.mode) state.tools.mode = state.tools.hidden ? 'rail' : 'float';   // 兼容旧字段
  delete state.tools.hidden;
  return state.tools;
}

function saveTools() {
  kvSet('ui:tools', toolsState()).catch?.(() => {});
  markDirty();
}

/** 两种形态：float = 图表上方悬浮条（可拖动）；rail = 贴左侧竖排栏 */
function placeTools() {
  if (window.__VELA_BRANCH__) { const t = $('tools'); if (t) t.hidden = true; return; }   // [P5]
  const box = $('tools');
  if (!box) return;
  const t = toolsState();
  const rail = t.mode === 'rail';
  box.hidden = false;
  box.classList.toggle('rail', rail);
  $('main').classList.toggle('has-rail', rail);
  if (rail) {
    box.classList.remove('dragged');
    box.style.left = '';
    box.style.top = '';
  } else if (t.x == null || t.y == null) {
    box.classList.remove('dragged');
    box.style.left = '';
    box.style.top = '';
  } else {
    box.classList.add('dragged');
    box.style.left = `${t.x}px`;
    box.style.top = `${t.y}px`;
  }
  if (state.app?.chart) { try { state.app.chart.resize(); } catch {} }
}

function setToolsMode(mode) {
  const t = toolsState();
  t.mode = mode === 'rail' ? 'rail' : 'float';
  placeTools();
  renderTools();
  saveTools();
}

function wireTools() {
  const box = $('tools');
  if (!box) return;
  if (window.__VELA_BRANCH__) { box.hidden = true; return; }   // [P5] Vela 用官方原生工具栏
  box.addEventListener('mousedown', (e) => {
    const handle = e.target.closest('.drag');
    if (!handle) return;
    e.preventDefault();
    e.stopPropagation();
    const main = $('main').getBoundingClientRect();
    const r = box.getBoundingClientRect();
    const offX = e.clientX - r.left;
    const offY = e.clientY - r.top;
    box.classList.add('dragging');
    const move = (ev) => {
      const x = Math.min(Math.max(0, ev.clientX - main.left - offX), main.width - r.width);
      const y = Math.min(Math.max(0, ev.clientY - main.top - offY), main.height - r.height);
      box.classList.add('dragged');
      box.style.left = `${Math.round(x)}px`;
      box.style.top = `${Math.round(y)}px`;
      toolsState().x = Math.round(x);
      toolsState().y = Math.round(y);
    };
    const up = () => {
      box.classList.remove('dragging');
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      saveTools();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}

/* ---------------- 交易 ---------------- */
const renderTrade = (...a) => tradePanel.renderTrade(...a);
const refreshTradeFloating = (...a) => tradePanel.refreshTradeFloating(...a);
const detectVolume = (...a) => tradePanel.detectVolume(...a);
const updateAsOf = (...a) => tradePanel.updateAsOf(...a);
const onTradeChange = (...a) => { tradePanel.onTradeChange(...a); renderPfPreview(); renderDayProgress(); };

function bindTradeAccount(trade) {
  state.trade = trade;
  setTradeUISim(trade);
  renderTrade(trade.snapshot());
  if (!$('reportPanel').hidden) {
    try { openReport(); } catch (error) { logErr('account:report', error); }
  }
}

function renderPfPreview() {
  document.body.classList.toggle('pf-exam-active', !!state.pfController);
  renderSessionEnd();
  const box = $('pfPreviewStatus');
  if (!box) return;
  const sim = state.pfController?.sim;
  const showCertificate = state._standalone?.kind === 'pf' && sim?.exam.status === 'passed';
  const leaveLabel = showCertificate ? tr('main.pf.viewCertificate') : tr('main.pf.exitExam');
  const leave = $('pfLeave');
  if (leave.textContent !== leaveLabel) leave.textContent = leaveLabel;
  if (!sim) {
    box.textContent = state.pfAvailable ? tr('main.pf.available') : tr('main.pf.none');
    return;
  }
  const result = sim.result();
  const label = tr(`main.pf.status.${['active', 'passed', 'failed'].includes(sim.exam.status) ? sim.exam.status : 'active'}`);
  const coverage = state.pfController.writer?.record?.coverage;
  const contract = pfContractLabel(sim.exam.symbol, sim.micro);
  box.textContent = tr('main.pf.summary', {
    status: label,
    symbol: sim.exam.symbol,
    size: sim.micro ? 'Micro' : tr('report.size.standard'),
    contract,
    point: sim.contract.pointValue,
    max: pfMaxQty(sim.micro),
    suspended: sim.suspended ? tr('main.pf.suspended', { reason: sim.suspendReason || tr('main.pf.reload') }) : '',
    balance: sim.balance.toFixed(2),
    realized: sim.realized.toFixed(2),
    target: result.target.toFixed(2),
    floor: sim.exam.floor.toFixed(2),
    coverage: coverage ? tr('main.pf.coverageSuffix', { count: coverage.count }) : '',
  });
  syncPfSwitchEnabled();
}

/** 换品种下拉：列已导入的考试品种，有持仓/挂单时禁用 */
function renderPfSwitch() {
  const sel = $('pfSwitchSymbol');
  if (!sel) return;
  const sim = state.pfController?.sim;
  const list = (state.profiles || []).filter(p => pfSymbolSupported(p.symbol));
  const cur = list.find(p => p.symbol === sim?.symbol);
  sel.replaceChildren(...list.map(p => {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = `${p.symbol} · ${p.id}`;
    if (p.id === cur?.id) o.selected = true;
    return o;
  }));
  const pending = !!sim?.pendingOrders().length;
  sel.disabled = !sim || !!sim.pos || pending || !!sim.suspended || sim.exam.status !== 'active';
  sel.title = !sim ? tr('main.pf.switchNoExam') : sim.pos ? tr('main.pf.switchHoldPos')
    : pending ? tr('main.pf.switchPending') : tr('main.pf.switchFree');
}

/** 只改可用状态（每根 1m 都会跑，别重建选项） */
function syncPfSwitchEnabled() {
  const sel = $('pfSwitchSymbol');
  if (!sel) return;
  const sim = state.pfController?.sim;
  const pending = !!sim?.pendingOrders().length;
  sel.disabled = !sim || !!sim.pos || pending || !!sim.suspended || sim.exam.status !== 'active';
  sel.title = !sim ? tr('main.pf.switchNoExam') : sim.pos ? tr('main.pf.switchHoldPos')
    : pending ? tr('main.pf.switchPending') : tr('main.pf.switchFree');
}

/**
 * 换考核品种：同一个考试号，在 ES/NQ/GC 之间切换。
 * 必须空仓无挂单；游标落到新品种“同一时刻或其后第一根”，账本原样延续。
 */
async function pfSwitchSymbol(profileId) {
  const controller = state.pfController;
  const sim = controller?.sim;
  if (!sim) return;
  if (sim.suspended || sim.exam.status !== 'active' || controller._closing || state._pfTransition ||
      state._pfSwitching || state.replay?._stepBusy) {
    $('pfPreviewStatus').textContent = tr('main.pf.switchBusy');
    renderPfSwitch();
    return;
  }
  const target = (state.profiles || []).find(p => p.id === profileId);
  if (!target || target.symbol === sim.symbol) { renderPfSwitch(); return; }
  const pending = !!sim.pendingOrders().length;
  if (sim.pos || pending) {
    $('pfPreviewStatus').textContent = sim.pos ? tr('main.pf.switchHoldPos') : tr('main.pf.switchPending');
    renderPfSwitch();
    return;
  }
  const cursor = state.replay?.cursor;
  if (!Number.isFinite(cursor)) { $('pfPreviewStatus').textContent = tr('main.pf.noCursor'); return; }
  state.replay.pause();
  state._pfSwitching = true;
  const previousProfile = state.profile;
  try {
    const { BarSource } = await import('./source.js');
    const src = new BarSource(target);
    const bar = (await src.nextBars(cursor - 1, 1))[0];
    if (!bar || bar.timestamp !== cursor) throw new Error(tr('main.pf.newSymbolNoBar'));
    const ok = await state.workspace.setCellSymbol(0, target);
    if (ok === false) throw new Error(tr('main.pf.switchChartFailed'));
    setTradeUIApp(state.workspace?.app);
    state.profile = target;
    if (!state._standalone) await kvSet('ui:profile', target.id).catch(() => {});
    if ($('symbol')) $('symbol').textContent = target.symbol;
    const started = await state.replay.setStart(bar.timestamp, { enter: true, skipAccountNavigation: true });
    if (started === false) throw new Error(tr('main.pf.cannotLocateSymbol'));
    for (let i = 0; i < 40 && state.app.lastBar()?.timestamp !== bar.timestamp; i++) await new Promise(r => setTimeout(r, 50));
    if (state.app.lastBar()?.timestamp !== bar.timestamp) throw new Error(tr('main.pf.chartNotAtSwitch'));
    controller.noteProfile(target.id);
    const r = sim.setSymbol(target.symbol, bar);
    if (!r.ok) throw new Error(r.reason);
    renderTrade(sim.snapshot());
    updateStatus(tr('main.pf.switchedTo', { symbol: target.symbol }));
  } catch (error) {
    // 换失败就退回原档案，别让图表和考试记录对不上
    if (state.profile?.id !== previousProfile.id) {
      try { await state.workspace.setCellSymbol(0, previousProfile); } catch {}
      state.profile = previousProfile;
      setTradeUIApp(state.workspace?.app);
      if (!state._standalone) await kvSet('ui:profile', previousProfile.id).catch(() => {});
    }
    $('pfPreviewStatus').textContent = tr('main.pf.switchFailed', { error: error.message });
  } finally {
    state._pfSwitching = false;
    tradePanel.refreshTradeControls();
    await refreshPfList().catch(() => {});
  }
}

function lockPfUi(locked) {
  const ids = ['btnSession', 'btnArchive', 'btnData', 'btnLatest', 'btnReplay', 'btnLayout',
    'date', 'goto', 'tabBar', 'drawer', 'sessionPanel', 'archivePanel', 'layoutMenu',
    'startAt', 'setStart', 'randomStart', 'back'];
  if (locked) {
    state._pfInert = ids.map(id => [$(id), !!$(id)?.inert]).filter(([el]) => el);
    for (const [el] of state._pfInert) el.inert = true;
  } else {
    for (const [el, wasInert] of state._pfInert || []) el.inert = wasInert;
    state._pfInert = null;
  }
}

async function refreshPfList() {
  const [active, history] = await Promise.all([getActiveExamSummary(), listExamSummaries()]);
  state.pfAvailable = !!active;
  state.pfHistory = history;
  renderPfHistory();
  $('pfResume').disabled = !active || !!state.pfController;
  $('pfPreviewCreate').disabled = !!active || !!state.pfController;
  $('pfLeave').hidden = !state.pfController;
  renderPfSwitch();
  renderPfPreview();
}

function renderPfHistory() {
  const history = filterExams(state.pfHistory || [], { status: $('pfFilterStatus').value,
    contract: $('pfFilterContract').value, tag: $('pfFilterTag').value });
  const stats = summarizeExams(history);
  const fmt = n => n == null ? '—' : `$${n.toFixed(2)}`;
  $('pfStats').textContent = tr('main.pf.stats', {
    total: stats.total, active: stats.active, passed: stats.passed, failed: stats.failed,
    passRate: stats.passRate == null ? '—' : (stats.passRate * 100).toFixed(1) + '%',
    booked: fmt(stats.bookedPnl), average: fmt(stats.averagePnl), closed: stats.closedTrades,
  });
  const list = $('pfHistory');
  list.replaceChildren();
  if (!history.length) list.textContent = tr('main.pf.emptyHistory');
  for (const r of history) {
    const e = r.account.exam;
    const label = tr(`main.pf.status.${['active', 'passed', 'failed'].includes(e.status) ? e.status : 'active'}`);
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'pf-history-item';
    button.textContent = tr('main.pf.historyItem', {
      label, symbol: e.symbol || '—', size: r.account.micro ? 'Micro' : tr('report.size.standard'),
      realized: fmt(r.account.realized),
      count: Number.isInteger(r.tradeCount) ? r.tradeCount : r.account.trades?.length || 0,
      tag: r.tag ? ` · ${r.tag}` : '',
    });
    button.onclick = () => renderPfDetails(r);
    list.appendChild(button);
  }
  const selected = history.find(r => r.id === state.pfSelectedId);
  if (selected) renderPfDetails(selected); else { $('pfDetails').hidden = true; state.pfSelectedId = null; }
}

function renderPfDetails(record) {
  state.pfSelectedId = record.id;
  const details = $('pfDetails');
  details.hidden = false;
  if (record.summary) {
    details.textContent = tr('main.pf.loadingDetails');
    return getExam(record.id).then(full => {
      if (!full) throw new Error(tr('main.pf.recordMissing'));
      if (state.pfSelectedId !== record.id) return;
      renderPfDetails(full);
    }).catch(error => {
      if (state.pfSelectedId === record.id) details.textContent = tr('main.pf.detailsFailed', { error: error.message });
    });
  }
  const account = record.account, exam = account.exam;
  const title = document.createElement('strong');
  title.textContent = tr('main.pf.examTitle', { id: record.id });
  const meta = document.createElement('p');
  const reason = ['target', 'drawdown', 'range_expired', 'symbol_retired'].includes(exam.reason)
    ? tr(`main.pf.reason.${exam.reason}`) : tr('main.pf.reason.open');
  meta.textContent = tr('main.pf.meta', {
    symbol: exam.symbol || '—', contract: pfContractLabel(exam.symbol, account.micro), reason,
    start: fmtTs(exam.startTs), current: fmtTs(exam.finishedAt ?? exam.cursor),
    floor: exam.floor.toFixed(2), realized: account.realized.toFixed(2),
  });
  const trades = document.createElement('div');
  if (!account.trades.length) trades.textContent = tr('main.pf.noTrades');
  for (const t of account.trades.slice().reverse()) {
    const row = document.createElement('div');
    row.className = 'pf-trade-row';
    row.textContent = tr('main.pf.tradeRow', {
      side: t.side === 'long' ? tr('trade.side.long') : tr('trade.side.short'),
      qty: t.qty, entry: t.entry, exit: t.exit, pnl: t.pnl.toFixed(2), why: t.why,
      time: t.closeTs == null ? tr('main.pf.timeUnknown') : fmtTs(t.closeTs),
    });
    trades.appendChild(row);
  }
  const coverage = document.createElement('p');
  if (record.coverage) {
    coverage.textContent = tr('main.pf.coverageSummary', { bars: record.coverage.bars, count: record.coverage.count });
    for (const gap of record.coverage.largest) {
      const line = document.createElement('div');
      line.textContent = tr('main.pf.gapLine', {
        from: fmtTs(gap.from), to: fmtTs(gap.to), hours: (gap.durationMs / 3600000).toFixed(1),
      });
      coverage.appendChild(line);
    }
  }
  details.replaceChildren(title, meta, coverage, trades);
}

const PF_SYMBOL_HINT = PF_TRADABLE.join(' / ');

/** 不满足开考条件时返回原因，满足时返回 null */
function pfBlockedReason() {
  if (state._dayWindow) return tr('main.pf.hintFromDashboard');
  const sym = state.profile?.symbol;
  if (!pfSymbolSupported(sym)) return tr('main.pf.hintUnsupported', { symbol: sym || '—', supported: PF_SYMBOL_HINT });
  if (state.workspace?.cells.length !== 1 || state.workspace.activeIndex !== 0) {
    return tr('main.pf.hintSplit');
  }
  if (state.workspace.cells[0]?.profile?.symbol !== sym) return tr('main.pf.hintMismatch');
  if (state.app?.periodKey !== '1m') return tr('main.pf.hintPeriod');
  if (!state.replayMode || !state.replay?.cursor) return tr('main.pf.hintReplay');
  return null;
}

function pfChartReady() { return pfBlockedReason() === null; }

async function openPfPreview() {
  $('pfPreview').hidden = false;
  try { await refreshPfList(); } catch (e) { $('pfPreviewStatus').textContent = e.message; }
}

function wirePfPreview() {
  const panel = $('pfPreview');
  $('pfMode').onchange = () => { $('pfRange').hidden = $('pfMode').value !== 'range'; };
  $('pfSwitchSymbol').onchange = e => { pfSwitchSymbol(e.target.value); };
  for (const id of ['pfFilterStatus', 'pfFilterContract', 'pfFilterTag']) $(id).addEventListener('input', renderPfHistory);
  $('btnPfPreview').onclick = () => {
    if (panel.hidden) return openPfPreview();
    panel.hidden = true;
  };
  $('closePfPreview').onclick = () => { panel.hidden = true; };
  async function enterExam(resume, expectedId) {
    if (state.challenge?.active || state._challengeStarting || state._challengeRestoring) { $('pfPreviewStatus').textContent = tr('main.challenge.endFirst'); return; }
    if (!pfChartReady()) {
      $('pfPreviewStatus').textContent = pfBlockedReason();
      return;
    }
    state.replay.pause();
    state._pfTransition = true;
    lockPfUi(true);
    $('pfPreviewCreate').disabled = true; $('pfResume').disabled = true;
    const controller = new PropFirmController({
      onChange: (snap, { tradeChanged = true } = {}) => {
        renderTrade(snap, { quiet: !tradeChanged });
        try { state.tradeUI?.sync?.(snap); } catch {}
        renderPfPreview();
        if (snap.exam.status !== 'active') {
          state.replay?.pause();
          controller.writer.flush().then(() => refreshPfList()).catch(() => {});
        }
      },
      onError: e => { state.replay?.pause(); renderPfPreview(); updateStatus(tr('main.pf.saveFailed', { error: e.message })); }
    });
    const previousCursor = state.replay.cursor;
    try {
      if (state.app?._olderBusy) throw new Error(tr('main.pf.chartLoadingHistory'));
      await state._tradeSave;
      let sim;
      if (resume) {
        const active = await getActiveExam();
        if (!active) throw new Error(tr('main.pf.noActive'));
        if (expectedId && active.id !== expectedId) throw new Error(tr('main.pf.stateChangedHome'));
        if (active.profileId !== state.profile.id) {
          throw new Error(tr('main.pf.wrongProfile', { symbol: active.account?.exam?.symbol || '—' }));
        }
        const cursor = active.account.exam.cursor;
        const bar = await state.replay.source.prevBar(cursor + 1);
        if (!bar || bar.timestamp !== cursor) throw new Error(tr('main.pf.cursorBarMissing'));
        const restored = await controller.resume(active);
        if (restored.record.id !== active.id || restored.record.profileId !== active.profileId || restored.record.account.exam.cursor !== cursor) throw new Error(tr('main.pf.stateChangedRetry'));
        const ok = await state.replay.setStart(cursor, { enter: true, skipAccountNavigation: true, reuseLoadedWindow: !!expectedId });
        if (ok === false) throw new Error(tr('main.pf.restoreCursorFailed'));
        for (let i = 0; i < 30 && state.app.lastBar()?.timestamp !== cursor; i++) await new Promise(r => setTimeout(r, 50));
        if (state.app.lastBar()?.timestamp !== cursor) throw new Error(tr('main.pf.chartNotRestored'));
        sim = restored.sim;
      } else {
        const selectedMode = $('pfMode').value;
        const { bar, endTs, coverage } = await preparePfStart(state.replay.source, state.profile, {
          mode: selectedMode, startDay: $('pfStartDate').value, endDay: $('pfEndDate').value, cursor: state.replay.cursor,
          onScan: () => { $('pfPreviewStatus').textContent = tr('main.pf.scanningRange'); }
        });
        if (bar.timestamp !== state.replay.cursor) {
          const ok = await state.replay.setStart(bar.timestamp, { enter: true, skipAccountNavigation: true });
          if (ok === false) throw new Error(tr('main.pf.cannotLocateStart'));
          for (let i = 0; i < 30 && state.app.lastBar()?.timestamp !== bar.timestamp; i++) await new Promise(r => setTimeout(r, 50));
          if (state.app.lastBar()?.timestamp !== bar.timestamp) throw new Error(tr('main.pf.chartNotAtStart'));
        }
        sim = await controller.start({ id: `PF-${crypto.randomUUID()}`, startTs: bar.timestamp, startPrice: bar.close,
          micro: $('pfMicro').checked, symbol: state.profile.symbol, tag: $('pfTag').value.trim(), profileId: state.profile.id,
          mode: selectedMode === 'range' ? 'range' : 'random', endTs, coverage });
      }
      state._pfPreviousTrade = state.trade;
      state._pfPreviousCursor = previousCursor;
      state._pfProfileAtEnter = state.profile;
      state.pfController = controller;
      bindTradeAccount(sim);
      await refreshPfList().catch(e => { updateStatus(tr('main.pf.listFailed', { error: e.message })); });
      updateStatus(tr('main.pf.entered'));
      return true;
    } catch (error) {
      try { await controller.close(); } catch {}
      if (state.replay?.cursor !== previousCursor) {
        try { await state.replay.setStart(previousCursor, { enter: true, skipAccountNavigation: true }); } catch {}
      }
      lockPfUi(false);
      await refreshPfList().catch(() => {});
      $('pfPreviewStatus').textContent = tr('main.pf.enterFailed', { error: error.message });
    } finally { state._pfTransition = false; tradePanel.refreshTradeControls(); }
  }
  $('pfPreviewCreate').onclick = () => enterExam(false);
  $('pfResume').onclick = () => enterExam(true);
  $('pfLeave').onclick = async () => {
    const controller = state.pfController;
    if (!controller) return;
    if (state._standalone?.kind === 'pf') {
      const url = setupPageUrl('pf');
      if (controller.sim?.exam.status === 'passed' && controller.writer?.record) {
        url.searchParams.set('certificate', controller.writer.record.id);
      }
      return goHome(url);
    }
    state.replay?.pause();
    $('pfLeave').disabled = true;
    let error = null;
    try { await controller.close(); } catch (e) { error = e; }
    const back = state._pfProfileAtEnter;
    const needReload = back && state.profile?.id !== back.id;   // 考试里换过品种 → 图表切回原档案
    state._restoringExam = true;
    try {
      if (needReload) {
        const ok = await state.workspace?.setCellSymbol(0, back);
        if (ok === false) throw new Error(tr('main.pf.switchBackFailed'));
        state.profile = back;
        try { await kvSet('ui:profile', back.id); } catch {}
        if ($('symbol')) $('symbol').textContent = back.symbol;
        setTradeUIApp(state.workspace?.app);
      }
      if (state._pfPreviousCursor != null) {
        await state.replay.setStart(state._pfPreviousCursor, { enter: true, skipAccountNavigation: true });
        if (state.app?._pfHiddenRestore) {
          for (let i = 0; i < 40 && state.app.lastBar()?.timestamp !== state._pfPreviousCursor; i++) await new Promise(r => setTimeout(r, 50));
          if (state.app.lastBar()?.timestamp !== state._pfPreviousCursor) throw new Error(tr('main.pf.normalReplayNotRestored'));
          state.app._pfHiddenRestore();
        }
      }
    } catch (e) { error ||= e; }
    finally { state._restoringExam = false; }
    const previousTrade = state._pfPreviousTrade;
    state._pfPreviousTrade = null;
    state._pfPreviousCursor = null;
    state._pfProfileAtEnter = null;
    setTradeUIApp(state.workspace?.app);
    state.pfController = null;
    bindTradeAccount(previousTrade);
    lockPfUi(false);
    $('pfLeave').disabled = false;
    await refreshPfList().catch(() => {});
    if (error) $('pfPreviewStatus').textContent = tr('main.pf.saveFailedResume', { error: error.message });
  };
  renderPfPreview();
  return enterExam;
}
const wireTrade = (...a) => tradePanel.wireTrade(...a);
/* ---------------- 场次 ---------------- */
const ensureSession = (...a) => sessionUi.ensureSession(...a);
const renderStats = (...a) => sessionUi.renderStats(...a);
const renderSession = (...a) => sessionUi.renderSession(...a);
const renderShotList = (...a) => sessionUi.renderShotList(...a);
const wireSession = (...a) => sessionUi.wireSession(...a);
const wireModifierNudge = (...a) => sessionUi.wireModifierNudge(...a);
/* ---------------- 配置存档 + 主题（实现见 prefsUi.js） ---------------- */

const markDirty = (...a) => prefsUi.markDirty(...a);
const applyWorkspaceSnapshot = (...a) => prefsUi.applyWorkspaceSnapshot(...a);
const wireSaveButton = (...a) => prefsUi.wireSaveButton(...a);
const updateThemeButton = (...a) => prefsUi.updateThemeButton(...a);
const closeThemeMenu = (...a) => prefsUi.closeThemeMenu(...a);
const wireThemeMenu = (...a) => prefsUi.wireThemeMenu(...a);


/* ---------------- 复盘档案 ---------------- */
const closeArchive = () => archiveUi.closeArchive();
const wireArchive = (...a) => archiveUi.wireArchive(...a);
/* ---------------- 图上图例 + 指标设置 ---------------- */


/* ---------------- 指标 UI 族（图例 / 指标库 / 参数设置） ---------------- */
// 第 7 批 7a-2：这一族整体搬到 app/src/indUi.js，这里只留同名薄壳，
// 好在 main.js 里二十多个既有调用点一行都不用改。
const renderLegend = () => indUi.renderLegend();
const refreshLegend = () => indUi.refreshLegend();
const wireLegendHover = () => indUi.wireLegendHover();
const updateIndBadge = () => indUi.updateIndBadge();
const renderIndicatorPanel = () => indUi.renderIndicatorPanel();
const wireIndicatorPanel = () => indUi.wireIndicatorPanel();
const wireIndSettings = () => indUi.wireIndSettings();
const closeIndSettings = () => indUi.closeIndSettings();

// Esc 收起栈的登记表留在这里：它要引用 main.js 自己的
// closeCtx / closeLayoutMenu / closeThemeMenu / closeArchive。
function wirePanelEscapes() {
  // 按「最上层先关」的次序收起所有可关闭面板。表在 escStack 里（见该模块注释），
  // 这里只负责登记；顺序即注册顺序，别打乱。
  registerClose('orderConfirmation', () => $('ttOrderConfirm')?.hidden === false, cancelOrderConfirmation);
  registerClose('indSet', () => $('indSettingsPanel').hidden === false, () => closeIndSettings());
  registerClose('indicator', () => $('indicatorPanel').hidden === false, () => closeIndicatorPanel());
  registerClose('strat', () => $('stratPanel').hidden === false, () => { $('stratPanel').hidden = true; });
  registerClose('pine', () => $('pinePanel').hidden === false, () => { $('pinePanel').hidden = true; $('btnPine')?.classList.remove('on'); });
  registerClose('copyDraw', () => $('copyDrawPanel')?.hidden === false, () => { $('copyDrawPanel').hidden = true; });
  registerClose('ctx', () => $('ctxMenu')?.hidden === false, () => closeCtx());
  registerClose('layout', () => $('layoutMenu')?.hidden === false, () => closeLayoutMenu());
  registerClose('theme', () => $('themeMenu')?.hidden === false, () => closeThemeMenu());
  registerClose('archive', () => $('archivePanel')?.hidden === false, () => closeArchive());
  // 改名输入框自己吃 Esc；画图进行中 Esc 是「取消当前画」的，都不该被面板吃掉
  installEscape(() => !!document.querySelector('.tab-in') || !!state.draw?.active);
}

/** 迷你示意图：直接用布局自己的 grid 定义画格子，所见即所得 */
function miniLayout(l) {
  const cells = l.areas.map(a => `<i style="grid-area:${a}"></i>`).join('');
  return `<span class="lay-mini" style="grid-template-columns:${l.cols};grid-template-rows:${l.rows}">${cells}</span>`;
}

/** 副图示意图：1 个主格 + n-1 个副格 */
function miniPanes(n) {
  const rows = n === 1 ? '1fr' : `1.5fr ${Array(n - 1).fill('1fr').join(' ')}`;
  const cells = Array.from({ length: n }, () => '<i></i>').join('');
  return `<span class="lay-mini lay-mini-panes" style="grid-template-rows:${rows}">${cells}</span>`;
}

/** 当前窗口的构建号（入口 script 的 ?v=） */
function currentBuild() {
  const src = document.querySelector('script[type="module"]')?.src || '';
  return (src.match(/[?&]v=([0-9a-z]+)/) || [])[1] || '';
}

/**
 * 版本看门狗：磁盘上的 index.html 换了构建号就提示刷新，切走再回来时自动刷新。
 * 解决“我改完了但你的窗口还是旧代码”。
 */
function startBuildWatch() {
  const mine = currentBuild();
  let latest = mine;
  let shown = false;
  const check = async () => {
    try {
      const r = await fetch('/app/index.html', { cache: 'no-store' });
      const html = await r.text();
      const v = (html.match(/src\/main\.js\?v=([0-9a-z]+)/) || [])[1];
      if (!v) return;
      latest = v;
      if (v !== mine && !shown) {
        shown = true;
        const bar = $('buildBar');
        if (bar) {
          bar.hidden = false;
          $('buildReload').onclick = () => {
            const url = new URL(location.href);
            url.searchParams.set('v', v);
            location.replace(url.pathname + url.search + url.hash);
          };
          $('buildLater').onclick = () => { bar.hidden = true; };
        }
      }
    } catch { /* 服务没起来就算了 */ }
  };
  // 切走再回来：若已发现新版本，直接静默刷新
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    const busy = state.pfController || state._pfTransition || state.challenge?.active || state._dayWindow || state._standalone;
    if (latest && latest !== mine && !busy) {
      const url = new URL(location.href);
      url.searchParams.set('v', latest);
      location.replace(url.pathname + url.search + url.hash);
    } else check();
  });
  window.addEventListener('focus', check);
  setInterval(check, 45000);
  setTimeout(check, 4000);
}

async function exportSessionReport(session) {
  if (!session) { updateStatus(tr('main.report.noSession'), true); return null; }
  try {
    updateStatus(tr('main.report.generating', { name: session.name }));
    return await printSessionReport(session, store);
  } catch (error) { updateStatus(tr('main.report.generateFailed', { error: error.message }), true); return null; }
}

/** 绘图管理（D3）：列出当前格当前周期的绘图，支持多选删除 / 清空 */
function renderDrawMgr() {
  const box = $('drawMgrList');
  if (!box) return;
  const ovs = state.app?.chart?.getOverlays?.() || [];
  const meta = $('drawMgrMeta');
  if (meta) {
    meta.textContent = ovs.length
      ? tr('main.drawMgr.metaCount', {
          symbol: state.workspace?.active?.profile?.symbol || state.profile?.symbol || '',
          period: state.app?.periodKey?.toUpperCase() || '', count: ovs.length,
        })
      : tr('main.drawMgr.metaEmpty', {
          symbol: state.workspace?.active?.profile?.symbol || '', period: state.app?.periodKey?.toUpperCase() || '',
        });
  }
  box.innerHTML = ovs.length ? ovs.map((o, i) => {
    const pts = (o.points || []).filter(p => p.timestamp != null);
    const p0 = pts[0];
    return `<label class="d">
      <input type="checkbox" data-oid="${escapeHtml(o.id)}">
      <span class="nm">${escapeHtml(o.name || 'drawing')}</span>
      <span class="pts">${p0 ? fmtTsShort(p0.timestamp) : '—'}${p0?.value != null ? ' @ ' + fmtPrice(p0.value, state.profile?.symbol) : ''}</span>
    </label>`;
  }).join('') : `<div class="empty-card"><b>${escapeHtml(tr('main.drawMgr.emptyTitle'))}</b><p>${escapeHtml(tr('main.drawMgr.emptyHint'))}</p></div>`;
}

function openDrawMgr() {
  $('alertPanel').hidden = true;
  $('stratPanel').hidden = true;
  $('drawMgrPanel').hidden = false;
  renderDrawMgr();
}

/** 脚本 alert() → 提醒面板（D2） */
function renderAlerts(alerts, name = '') {
  const list = Array.isArray(alerts) ? alerts.slice().reverse() : [];
  state.pineAlerts = list;
  const badge = $('alertBadge');
  if (badge) { badge.hidden = !list.length; badge.textContent = String(list.length); }
  const box = $('alertList');
  if (!box) return;
  $('alertMeta').textContent = list.length
    ? tr('main.alerts.metaCount', { name: name || state.profile?.symbol || '', count: list.length })
    : tr('main.alerts.metaEmpty', { name: name || '' });
  box.innerHTML = list.length
    ? list.map(a => `<div class="a ${/warn|error/.test(a.type) ? 'warn' : ''}">
        <span class="t">${a.time ? fmtTsShort(a.time) : (a.bar != null ? 'bar ' + a.bar : '—')}</span>
        <span class="m">${(a.message || a.title || '').replace(/[<>]/g, '')}</span></div>`).join('')
    : `<div class="empty-card"><b>${escapeHtml(tr('main.alerts.emptyTitle'))}</b><p>${escapeHtml(tr('main.alerts.emptyHint'))}</p></div>`;
}

/** 关闭布局浮层（✕ / Esc / 再点按钮 / 点图表外都走这里） */
function closeLayoutMenu() {
  const el = $('layoutMenu');
  if (el) el.hidden = true;
  const b = $('btnLayout');
  if (b) { b.classList.remove('on'); b.setAttribute('aria-expanded', 'false'); }
}

/** 副图数量：1 = 单图，2..4 = 主图 + N-1 个副图 */
function setPaneCount(n) {
  if (!state.app) return;
  applyPaneLayout(state.app.chart, n);
  syncLayoutMenu();
  updateIndBadge();
  if (!$('indicatorPanel').hidden) renderIndicatorPanel();
  markDirty();
}

/** 布局菜单里「分屏排布」与「副图数量」的选中态（切换分屏也在这里绑定） */
function syncLayoutMenu() {
  const rows = $('splitRows');
  if (rows) {
    const cur = state.wsLayout || '1';
    const groups = [1, 2, 3, 4]
      .map(n => ({ n, items: LAYOUTS.filter(l => l.cells === n) }))
      .filter(g => g.items.length);
    rows.innerHTML = groups.map(g => `<div class="lay-row">
        <span class="lay-n">${g.n}</span>
        <div class="lay-grid">${g.items.map(l => `<button class="layout-opt lay-cell ${cur === l.key ? 'on' : ''}"
            data-split="${l.key}" title="${escapeHtml(tr('main.layout.optionTitle', { label: layoutLabel(l.key), cells: l.cells }))}" aria-label="${escapeHtml(layoutLabel(l.key))}">${miniLayout(l)}</button>`).join('')}</div>
      </div>`).join('');
    rows.querySelectorAll('[data-split]').forEach(b => {
      b.onclick = async () => {
        if (state.pfController || state._pfTransition) { updateStatus(tr('main.layout.cannotSwitchInExam')); return; }
        const key = b.dataset.split;
        if (!state.workspace) return;
        const periods = state.workspace.cells.map(c => c.app.periodKey);
        const keepCursor = state.replay?.cursor || null;
        state.wsLayout = key;
        await state.workspace.applyLayout(key, { periods });
        // applyLayout 会重建 MultiReplay：state.replay 是 workspace 的 getter，自动跟着换
        state.cxSync?.refresh();
        if (state.replay) {
          state.replay.setEmitter((s) => { renderReplay(s); updateStatus(); });
          if (keepCursor) await state.replay.setStart(keepCursor, { enter: !!state.replayMode });
        }
        state.wsPeriods = state.workspace.cells.map(c => c.app.periodKey);
        const t = state.tabs.find(x => x.id === state.activeTab);
        if (t) { t.layout = key; t.periods = state.wsPeriods; saveTabs(); }
        kvSet('ui:split', { key, periods: state.wsPeriods });
        bindActiveCell();
        restorePineIndicators().catch((e) => logErr('pine:恢复', e));
        renderTabs();
        syncLayoutMenu();
        markDirty();
        updateStatus(tr('main.layout.splitSet', { label: layoutLabel(key) }));
        closeLayoutMenu();   // 选完就收起浮层
      };
    });
  }
  const n = state.app ? paneCount(state.app.chart) : 1;
  const pane = $('paneRows');
  if (pane) {
    if (!pane.querySelector('[data-panes]')) {
      pane.innerHTML = [1, 2, 3, 4].map(k => `<button class="layout-opt lay-cell" data-panes="${k}"
        title="${escapeHtml(k === 1 ? tr('main.layout.paneSingle') : tr('main.layout.paneCount', { n: k - 1 }))}">${miniPanes(k)}</button>`).join('');
      pane.querySelectorAll('[data-panes]').forEach(b => {
        b.onclick = () => setPaneCount(Number(b.dataset.panes));
      });
    }
    pane.querySelectorAll('[data-panes]').forEach(b => {
      b.classList.toggle('on', Number(b.dataset.panes) === n);
    });
  }
}

function wireLayoutMenu() {
  $('btnLayout').onclick = (e) => {
    e.stopPropagation();
    const el = $('layoutMenu');
    if (!el.hidden) { closeLayoutMenu(); return; }
    syncLayoutMenu();
    const r = $('btnLayout').getBoundingClientRect();
    placeAt(el, Math.round(r.right - 300), Math.round(r.bottom + 8));
    $('btnLayout').classList.add('on');
    $('btnLayout').setAttribute('aria-expanded', 'true');
  };
  $('closeLayout').onclick = (e) => { e.stopPropagation(); closeLayoutMenu(); };
  if ($('cxSync')) {
    $('cxSync').onchange = async (e) => {
      e.stopPropagation();
      const on = $('cxSync').checked;
      state.cxSync?.setEnabled(on);
      try { await kvSet('ui:cxsync', on); } catch {}
      updateStatus(on ? tr('main.cxSync.on') : tr('main.cxSync.off'));
    };
  }
  $('layoutMenu').querySelectorAll('#paneRows .layout-opt').forEach(b => {
    b.onclick = () => {
      const n = Number(b.dataset.panes);
      if (state.app) applyPaneLayout(state.app.chart, n);
      syncLayoutMenu();
      updateIndBadge();
      if (!$('indicatorPanel').hidden) renderIndicatorPanel();
      markDirty();
    };
  });
  document.addEventListener('mousedown', (e) => {
    if ($('layoutMenu').hidden) return;
    if ($('layoutMenu').contains(e.target) || $('btnLayout').contains(e.target)) return;
    closeLayoutMenu();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('layoutMenu').hidden) closeLayoutMenu();
  });
}

/* ---------------- 版面 UI + 浮层定位 ---------------- */

function syncLayoutUI() {
  const l = state.layout || DEFAULT_LAYOUT;
  $('lyBg').value = l.bg;
  $('lyBg').disabled = l.bgMode !== 'custom';
  [...$('bgMode').children].forEach(b => b.classList.toggle('on', b.dataset.mode === l.bgMode));
  $('lyGrid').checked = !!l.grid;
  $('lyGridColor').value = l.gridColor || DEFAULT_LAYOUT.gridColor;
  $('lyGridColor').disabled = !l.grid;
  $('lyUp').value = l.up;
  $('lyDown').value = l.down;
  $('lyBorderAuto').checked = !!l.borderAuto;
  $('lyUpBorder').value = l.upBorder || l.up;
  $('lyDownBorder').value = l.downBorder || l.down;
  $('lyUpBorder').disabled = !!l.borderAuto;
  $('lyDownBorder').disabled = !!l.borderAuto;
}

function commitLayout(patch = {}) {
  state.layout = normalize({ ...state.layout, ...patch });
  applyThemePaneLayout();
  syncLayoutUI();
  saveLayout(state.layout);
}

/** 把浮层夹在视口内 */
function placeAt(el, x, y) {
  el.hidden = false;
  const r = el.getBoundingClientRect();
  const left = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - r.width - 8));
  const top = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - r.height - 8));
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}

/* ---------------- 图表右键菜单（实现见 ctxMenu.js） ---------------- */

const closeSubs = (...a) => ctxMenu.closeSubs(...a);
const closeCtx = (...a) => ctxMenu.closeCtx(...a);
const openCtx = (...a) => ctxMenu.openCtx(...a);
const openSub = (...a) => ctxMenu.openSub(...a);

/** 复位图表：回到最新一根 + 恢复默认柱宽 */
async function resetChartView() {
  const app = state.app;
  if (!app?.chart) return;
  try { await app.seek(app.anchor); } catch (e) { logErr('resetChartView', e); }
  updateStatus(tr('main.status.chartReset'));
}

function saveBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

/** 复制此图表：优先写剪贴板，不行就下载 */
async function copyChartImage() {
  let blob = null;
  try { blob = await captureChart($('chart')); } catch {}
  if (!blob) { updateStatus(tr('main.shot.copyEmpty'), true); return; }
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/jpeg': blob })]);
    updateStatus(tr('main.shot.copied', { mb: MB(blob.size) }));
  } catch {
    saveBlob(`chart-${state.profile?.symbol || 'chart'}-${Date.now()}.jpg`, blob);
    updateStatus(tr('main.shot.clipboardFallback'));
  }
}

/** 截屏当前窗口 → 剪贴板（图表 + 顶部信息条 + 底部状态条） */
async function copyWindowShot() {
  const btn = $('btnShot');
  if (btn) btn.classList.add('busy');
  try {
    const p = state.profile;
    const app = state.app;
    const bars = app?.bars?.allBars?.() || [];
    const last = bars.length ? bars[bars.length - 1].timestamp : null;
    const fmt = (ts) => (ts ? fmtTs(ts) : '—');
    const blob = await captureWindowShot($('chart'), {
      title: 'TraderTrain',
      symbol: p?.symbol || '',
      period: app?.periodKey ? app.periodKey.toUpperCase() : '',
      range: p ? `${fmt(p.first)} → ${fmt(p.last)}` : '',
      status: tr('main.shot.statusBar', { period: app?.periodKey || '-', n: bars.length, msg: $('stMsg')?.textContent || '' }),
      stamp: last ? tr('main.shot.stamp', { time: fmt(state.replay?.cursor || last) }) : ''
    });
    if (!blob) { updateStatus(tr('main.shot.windowEmpty'), true); return; }
    // 剪贴板写入要设超时：窗口没有焦点/权限弹窗挂着时，clipboard.write() 会永不 settle，
    // 表现就是“点了截屏没反应”。超时或失败一律退回下载，并如实报文案。
    const withTimeout = (pr, ms) => Promise.race([
      pr,
      new Promise((_, rej) => setTimeout(() => rej(new Error('clipboard timeout')), ms))
    ]);
    try {
      await withTimeout(navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]), 3000);
      updateStatus(tr('main.shot.windowCopied', { mb: MB(blob.size) }));
    } catch (e) {
      saveBlob(`window-${p?.symbol || 'shot'}-${Date.now()}.png`, blob);
      updateStatus(tr('main.shot.windowFallback', { error: e.message }));
    }
  } catch (e) {
    updateStatus(tr('main.shot.failed', { error: e.message }), true);
  } finally {
    if (btn) btn.classList.remove('busy');
  }
}

/* ---------------- 策略回测（区间 + 进度/取消 + 存档对比） ---------------- */
// 第 7 批 7c：整段（含右键菜单 wireContextMenu）搬到 app/src/btUi.js，
// 这里只留同名薄壳，既有调用点不动；_bt 取的是 btUi 里那个活对象。
const _bt = btUi.btState;
const runPineBacktest = (...a) => btUi.runPineBacktest(...a);
const applyStrategyLaunch = (...a) => btUi.applyStrategyLaunch(...a);
const btCancel = () => btUi.btCancel();
const wireContextMenu = () => btUi.wireContextMenu();
const renderStratPanel = (...a) => btUi.renderStratPanel(...a);

/* ---------------- Pine 指标面板（编辑器 / 指标库 / 应用到图） ---------------- */
// 第 7 批 7b：这一族整体搬到 app/src/pineUi.js，这里只留同名薄壳，
// 好在 main.js 里十几处既有调用点一行都不用改。
const restorePineIndicators = () => pineUi.restorePineIndicators();
const refreshPine = () => pineUi.refreshPine();
const renderPineApplied = () => pineUi.renderPineApplied();
const renderLib = () => pineUi.renderLib();
const renderInputs = (inputs, values) => pineUi.renderInputs(inputs, values);
const checkPine = () => pineUi.checkPine();
const applyPine = () => pineUi.applyPine();

function wirePine() {
  $('closePine').onclick = () => { $('pinePanel').hidden = true; $('btnPine')?.classList.remove('on'); };
  $('pineSample').onclick = () => {
    $('pineSrc').value = SAMPLE_PINE;
    $('pineName').value = $('pineName').value || 'EMA 20/50';
    renderInputs(parseInputs(SAMPLE_PINE), {});
  };
  $('pineCheck').onclick = () => checkPine();
  $('pineApply').onclick = () => applyPine();
  $('pineAlerts').onclick = () => { $('stratPanel').hidden = true; $('pinePanel').hidden = true; $('alertPanel').hidden = false; renderAlerts(state.pineAlerts || []); };
  $('closeAlerts').onclick = () => { $('alertPanel').hidden = true; };
  $('closeDrawMgr').onclick = () => { $('drawMgrPanel').hidden = true; };
  $('drawMgrAll').onclick = () => {
    const boxes = [...$('drawMgrList').querySelectorAll('input[type=checkbox]')];
    const allOn = boxes.every(b => b.checked);
    boxes.forEach(b => { b.checked = !allOn; });
  };
  $('drawMgrDel').onclick = () => {
    const ids = [...$('drawMgrList').querySelectorAll('input[type=checkbox]:checked')].map(b => b.dataset.oid);
    if (!ids.length) { updateStatus(tr('main.drawMgr.selectToDelete'), true); return; }
    ids.forEach(id => { try { state.app.chart.removeOverlay({ id }); } catch {} });
    state.draw?.capture?.(); state.draw?.persist?.(); state.draw?.onChange?.();
    renderDrawMgr();
    updateStatus(tr('main.drawMgr.deletedCount', { n: ids.length }));
  };
  $('drawMgrClear').onclick = () => {
    state.draw?.clear?.();
    renderDrawMgr();
    updateStatus(tr('main.drawMgr.cleared'));
  };
  $('closeStrat').onclick = () => { if (_bt.busy) btCancel(); $('stratPanel').hidden = true; };
  wireBacktest();
}

/* ---------------- 回测面板（实现见 btUi.js） ---------------- */

const wireBacktest = (...a) => btUi.wireBacktest(...a);

/* ---------------- 数据管理 + ZIP/CSV 导入（实现见 dataUi.js） ---------------- */

const renderProfiles = (...a) => dataUi.renderProfiles(...a);
const renderAvail = (...a) => dataUi.renderAvail(...a);
const renderUsage = (...a) => dataUi.renderUsage(...a);
const wireCsvImport = (...a) => dataUi.wireCsvImport(...a);


/* ---------------- 换机迁移（实现见 transferUi.js） ---------------- */

const wireTransfer = () => transferUi.wireTransfer();

/* ---------------- 装配 ---------------- */


/** 换数据源/重新加载前清空所有 TAB：否则旧 workspace 只被部分 dispose，
 *  activateTab(state.tabs[0]) 会激活那个已废弃的 TAB，图表显示 0 根 */
function resetTabs() {
  for (const t of state.tabs || []) {
    try { t.ws?.multi?.pause?.(); } catch {}
    try { t.ws?.dispose?.(); } catch {}
    try { t.root?.remove(); } catch {}
  }
  state.tabs = [];
  state.activeTab = null;
  state.workspace = null;
  state._tabOfReplay = null;
  const list = $('tabList'); if (list) list.innerHTML = '';
  const park = $('tabPark'); if (park) park.innerHTML = '';
}

async function loadProfile(profile, { replayStart, selectedSession = null } = {}) {
  if (!pfSymbolSupported(profile?.symbol)) { updateStatus(tr('main.loadProfile.supported', { supported: PF_SYMBOL_HINT })); return false; }
  if (state.pfController || state._pfTransition) { updateStatus(tr('main.pf.exitFirst')); return; }
  if (state.session?.isolatedDrawings && state.profile?.id !== profile?.id) { updateStatus(tr('main.symbol.backtestLocked')); return false; }
  if (state.profile?.id !== profile?.id && (state.trade?.pos || hasPendingOrders(state.trade))) { updateStatus(tr('main.symbol.closeBeforeSwitch')); return false; }
  const previousProfileId = state.profile?.id;
  try { if (state.live) { await state.live.stop(); state.live = null; paintLive({ state: 'idle' }); } } catch {}
  // 换数据源：回测成交层是上一个品种的，先清掉（开关也复位）
  try { setBtTrades(null); _bt.plotOn = false; $('btPlot')?.classList.remove('on'); $('btPlot')?.setAttribute('aria-pressed', 'false'); } catch {}
  window.__BOOT_STAGE__ = 'loadProfile:start';
  // 自检/外部脚本的等待点：loadProfile 全部装完才 resolve
  window.__APP_READY__ = new Promise((res) => { state._appReady = res; });
  resetTabs();                                   // 先拆干净，再按新数据源重建（workspace=null，app/draw/pine 随之归 null）
  state.profile = profile;
  const standalone = state._standalone;
  const selectedPeriod = PERIODS.find(p => p.key === selectedSession?.period)?.key;
  if (!standalone) await kvSet('ui:profile', profile.id).catch(() => {});
  if (state.pine) state.pine.symbol = profile.symbol;
  // ---- 多图工作区（分屏）：默认按上次的分屏布局，格子周期可各自不同 ----
  const split = (!standalone && await kvGet('ui:split')) || { key: '1', periods: null };
  state.wsLayout = split.key || '1';
  state.wsPeriods = Array.isArray(split.periods) ? split.periods : null;

  // ---- 图表 TAB：每个 TAB 一套独立的工作区（分屏 + 周期 + 游标） ----
  const tabsSaved = standalone ? null : await kvGet('ui:tabs');
  if (Array.isArray(tabsSaved) && tabsSaved.length) {
    const uniq = [...new Map(tabsSaved.map(t => [t.id, t])).values()];   // 去掉历史重复
    // 换品种时，存档里的格子品种属于「上一个档案」：照搬会把新档案又盖回旧品种，
    // 表现就是标题变了、图还是旧品种（实测：点加载 NQ，标签 NQ、K 线仍是黄金）。
    for (const [i, t] of uniq.entries()) {
      const syms = Array.isArray(t.symbols) ? t.symbols : null;
      const switchingProfile = Number.isFinite(replayStart) || (previousProfileId && previousProfileId !== profile.id);
      const period = i === 0 ? selectedPeriod || t.period : t.period;
      await createTab({ ...t, ...(switchingProfile && syms ? { symbols: syms.map((id, i) => i === 0 ? profile.id : id) } : {}), period, replayStart, restore: true });
    }
  } else {
    const name = standalone?.kind === 'pf' ? tr('main.workspace.pfExam') : standalone ? tr('main.workspace.dailyChallenge') : tr('main.workspace.chart1');
    await createTab({ name, id: standalone ? `${standalone.kind}-workspace` : undefined,
      layout: state.wsLayout, periods: state.wsPeriods, period: selectedPeriod, replayStart });
    await saveTabs();
  }
  activateTab(state.tabs[0].id);
  window.__BOOT_STAGE__ = 'mounted';
  await state.app.waitLoaded();
  state.app.applyPrecisionFromData();
  // 换品种时 tab 会恢复上次的可见区间，那是上一个品种的时间轴：落在新数据范围外就一根 K 线都画不出来
  // （症状：右侧价格轴还停在旧品种的价位、主图空白）。这里把窗口夹回新档案的数据范围。
  if ($('symbol')) $('symbol').textContent = profile.symbol;    // 只在真正装好后改标题
  try { state.app.stopOlderWatch?.(); } catch (e) { logErr('loadProfile:stopOlder', e); }
  try {
    const last = profile.last ?? profile.chunks?.at(-1)?.last;
    // 换档案一律回最新一根：旧档案恢复的缩放/可见区间落到新数据上会变成「1 根宽」的窗口，
    // 主图看着就是空白（实测换品种后右侧还挂着上一个品种的价格轴）。
    if (!Number.isFinite(replayStart) && last && state.app.anchor !== last) await state.app.seek(last);
  } catch (e) { logErr('loadProfile:anchorClamp', e); }
  setTimeout(() => { try { state.app.startOlderWatch?.(); } catch (e) { logErr('loadProfile:startOlder', e); } }, 1500);
  updateAsOf();
  detectVolume();
  window.__BOOT_STAGE__ = 'loaded';

  // 十字光标跨图同步（默认开，开关在布局菜单里）
  try {
    const on = (await kvGet('ui:cxsync')) !== false;
    const box = $('cxSync');
    if (box) box.checked = on;
    state.cxSync?.destroy?.();
    state.cxSync = new CrosshairSyncV(state.workspace, { enabled: on });
    state.cxSync.refresh();
  } catch {}

  state.layout = await loadLayout();
  applyThemePaneLayout();
  syncLayoutUI();

  state.pineEntry = null;
  state.replay.cursor = state.app.anchor;

  hideOvBar();

  state.trade = new TradeSim({ onChange: onTradeChange });
  if (!standalone) await ensureSession(profile.symbol, selectedSession);
  state.indPrefs = await loadIndPrefs();       // 指标参数/颜色偏好
  try { const lg = await kvGet('ui:legend'); state.legendOpen = lg ? lg.open !== false : true; } catch { state.legendOpen = true; }
  renderTrade(state.trade.snapshot());
  await renderLib();

  $('date').value = new Date(profile.last).toISOString().slice(0, 10);
  $('startAt').value = fmtLocalInput(Math.max(profile.first, profile.last - 86400000));
  renderPeriods();
  await loadMagnet();
  state.app?.setMagnet?.(isMagnetOn());   // [vela P3] 恢复吸附态
  // 有存档就按存档恢复（主题/版面/吸附/绘图样式/模板/工具栏/周期）
  const _snap = standalone ? null : await loadConfigSnapshot();
  if (_snap) await applyWorkspaceSnapshot(selectedPeriod ? { ..._snap, period: selectedPeriod } : _snap);
  renderTools();
  renderReplay();
  renderPineApplied();
  updateIndBadge();
  syncLayoutMenu();
  placeTools();
  window.__BOOT_STAGE__ = 'periods';
  updateStatus(tr('main.loadProfile.loaded', { symbol: profile.symbol, first: fmtDay(profile.first), last: fmtDay(profile.last) }));
  await renderProfiles();
  try { void btUi.syncTickAvailability?.(); } catch {}
  window.__BOOT_STAGE__ = 'profiles';
  // 回放开关：默认关（只留一个入口，打开才出回放控件）
  let replayPref = false;
  try { replayPref = (await kvGet('ui:replay')) === true; } catch {}

  // 实时采集与自动补缺口都已停用（没有稳定数据源）：启动不再联网，只读本地 data/bin。
  // 代码里保留状态位，避免历史存档里带 live 标记时读不出来。

  // 启动自动补缺口会联网（Dukascopy），已随在线下载一起停用。

  // 图表/回放对象就绪后再落实回放开关状态（这时 seek 才有意义）
  try { await applyReplayMode(Number.isFinite(replayStart) || replayPref, { silent: true }); } catch (e) { logErr('replay:恢复', e); }
  const pineRestore = standalone ? pineUi.restoreCellPine(state.workspace.active) : restorePineIndicators();
  Promise.resolve(pineRestore).catch(e => logErr('pine:恢复', e));
  window.__BOOT_STAGE__ = 'replay';

  try { window.__A_wireSmc?.(state.app); } catch (e) { logErr('smc:wire', e); }   // [R14] SMC 层触发接线
  try { const m = await import('./vela-ind.js'); m.updateSmcLayers?.(state.app); } catch {}
  try {
    const fm = await import('./vela-float-ui.js');
    let migrated = false;
    for (const cell of state.workspace?.cells || []) {
      // 逐格隔离：某格图表异常不能连坐其它格的收藏/模板恢复（Ctrl+R 丢失就是这条链断了）
      try {
        fm.wireDrawingFloatingUI(cell.app);
        if (!migrated) { await fm.migrateLegacyTemplates(cell.app.chart); migrated = true; }   // [P5] 旧样式模板一次性迁入
        await fm.restoreToolTemplates(cell.app.chart);
        await fm.restoreToolDefaults(cell.app.chart);
        await fm.restoreFavorites(cell.app.chart);
      } catch (e) { logErr('float-ui:cell', e); }
    }
  } catch (e) { logErr('float-ui', e); }   // [P5] 收藏工具条 + 收藏/模板持久化恢复
  try {
    state.tradeUI = initTradeUI({ app: state.workspace?.cells[0]?.app, sim: state.trade, toast: updateStatus });
    state.tradeUI?.setVisible?.(state.replayMode === true);   // [P6] 模拟账户面板：回放时常驻左上角
  } catch (e) { logErr('trade-ui', e); }
  window.__BOOT_STAGE__ = 'ready';
  state._appReady?.(true);
}

/* ---------------- 每日挑战 ---------------- */
async function startChallenge(mode = 'daily', prepared = null) {
  const refuse = message => { $('chStatus').textContent = message; updateStatus(message); return false; };
  let sid = null;
  if (mode === 'daily') {
    const lic = await fetchLicenseStatus({ force: true }).catch(() => null);
    if (isOfflineStatus(lic)) return refuse(tr('main.challenge.dailyOffline'));
    sid = lic?.user?.sid;
    if (!sid) return refuse(tr('main.challenge.loginFirst'));
  }
  if (state.pfController || state._pfTransition) return refuse(tr('main.challenge.exitExamFirst'));
  if (state._dayWindow) return refuse(tr('main.challenge.fromDashboard'));
  if (state._standalone?.kind === 'challenge' && state.challenge?.score) return refuse(tr('main.challenge.returnToChallenge'));
  if (state.challenge?.active || state._challengeStarting || state._challengeRestoring) return refuse(tr('main.challenge.inProgress'));
  if (!state.replayMode || state.app?.periodKey !== '1m' || state.workspace?.cells?.length !== 1) return refuse(tr('main.challenge.singleReplay'));
  if (state.trade?.readOnly || state.trade?.pos || hasPendingOrders(state.trade)) return refuse(tr('main.challenge.flatAccount'));
  const profile = state.profile, replay = state.replay, trade = state.trade;
  const previousReplayEndTs = replay?.primary?.app?.replayEndTs;
  if (!pfSymbolSupported(profile?.symbol)) return refuse(tr('main.challenge.symbolsSupported'));
  const today = dayKeyNow();
  const issueDay = prepared?.issueDay || today;
  state._challengeStarting = true;
  lockPfUi(true);
  replay.pause();
  let previousCursor, release, run;
  try {
    await replay._currentStep;
    await state._tradeSave;
    previousCursor = replay.cursor;
    let ch = prepared;
    if (!ch && mode === 'daily') {
      const question = await fetchDailyQuestion();
      if (question.issueDay !== today) throw new Error(tr('main.challenge.serverDateMismatch'));
      const manifest = state.manifest || await loadManifest();
      const checked = await validateDailyQuestion(question, { manifest, profiles: state.profiles, issueDay: today });
      if (checked.profile.id !== profile.id) throw new Error(tr('main.challenge.todaySymbol', { symbol: question.symbol }));
      ch = checked.challenge;
    }
    if (!ch) {
      ch = await makeChallenge({ profile, source: replay?.source, day: issueDay, mode });
    }
    if (!ch || ch.symbol !== profile.symbol) return refuse(tr('main.challenge.noData'));
    const closeBar = await replay.source.prevBar(ch.endTs);
    if (!closeBar || closeBar.timestamp < ch.startTs) return refuse(tr('main.challenge.noSettlementData'));
    if (mode === 'daily') {
      if (ch.issueDay !== today) throw new Error(tr('main.challenge.dateChanged'));
      release = await acquireDailyRun(sid, ch.issueDay);
      run = await prepareDailyRun(sid, ch);
      if (run.result) throw new Error(tr('main.challenge.alreadySettled'));
    }
    if (state.pfController || state._pfTransition || state.profile !== profile || state.replay !== replay || state.trade !== trade ||
        trade?.pos || hasPendingOrders(trade)) return refuse(tr('main.challenge.stateChanged'));
    // 落位时才放行挑战自己的 seek。
    const cursor = run?.cursor ?? ch.startTs;
    replay.primary.app.replayEndTs = ch.endTs;
    const ok = await replay.setStart(cursor, { enter: true, skipAccountNavigation: true, reuseLoadedWindow: !!prepared });
    if (ok === false || state.app.lastBar()?.timestamp !== cursor) throw new Error(tr('main.challenge.cannotLocateReplay'));
    const contract = pfContractFor(ch.symbol, false);
    const account = new FuturesTrade({ symbol: ch.symbol, micro: false, fee: contract.fee,
      equity: PF_START_EQUITY });
    if (run?.account) account.restoreAccount(run.account);
    account.challengeBar = state.app.lastBar();
    if (run) {
      const claim = await claimDailyAttempt(run);
      if (claim.issueDay !== ch.issueDay || claim.questionVersion !== ch.questionVersion) throw new Error(tr('main.challenge.questionChanged'));
    }
    account.tradeGuard = challengeTradeGuard;
    state._challengeReturn = state._standalone ? null : { trade, cursor: previousCursor, date: $('date').value, replayEndTs: previousReplayEndTs };
    const challenge = state.challenge = { ...ch, openTs: etAt(ch.day, ch.openMin), lastTs: closeBar.timestamp,
      issueDay: ch.issueDay || issueDay, mode, active: true, account, startEquity: account.equity, sid, run, release };
    account.onChange = snap => {
      onTradeChange(snap);
      if (challenge.active && !challenge.advancing && !state._challengeRestoring) {
        void checkpointChallenge(challenge, replay.cursor)?.catch(() => {});
      }
    };
    $('date').value = ch.day;
    bindTradeAccount(account);
    updateStatus(tr('main.challenge.started', { day: ch.day, symbol: ch.symbol }));
    renderChallenge();
    if (cursor >= challenge.lastTs) await finishChallenge(true);
    return true;
  }
  catch (error) {
    if (!state.challenge?.active && !state._standalone && replay?.primary) replay.primary.app.replayEndTs = previousReplayEndTs;
    if (!state.challenge?.active && !state._standalone && Number.isFinite(previousCursor) && replay.cursor !== previousCursor) {
      try { await replay.setStart(previousCursor, { enter: true, skipAccountNavigation: true }); } catch (restoreError) { logErr('challenge:restore', restoreError); }
    }
    return refuse(tr('main.challenge.startFailed', { error: error.message }));
  }
  finally {
    state._challengeStarting = false;
    tradePanel.refreshTradeControls();
    if (!state.challenge?.active) { await release?.(); lockPfUi(false); }
  }
}

function checkpointChallenge(ch, cursor) {
  if (!ch.run) return;
  const next = { ...ch.run, cursor, account: ch.account.accountSnapshot() };
  ch.run = next;
  ch.save = Promise.resolve(ch.save).catch(() => {}).then(() => saveDailyRun(ch.sid, next));
  void ch.save.catch(error => {
    state.replay?.pause();
    updateStatus(tr('main.challenge.saveFailed', { error: error.message }));
  });
  return ch.save;
}

async function finishChallenge(auto = false) {
  const ch = state.challenge;
  if (!ch?.active || state._challengeRestoring) return;
  state._challengeRestoring = true;
  state.replay?.pause();
  const sim = ch.account;
  const previous = state._challengeReturn;
  try {
    let bar = executionBar(state.app, sim);
    if (auto && bar?.timestamp !== ch.lastTs) {
      const finalBar = await state.replay.source.prevBar(ch.endTs);
      if (!finalBar || bar?.timestamp !== finalBar.timestamp || bar.close !== finalBar.close) {
        throw new Error(tr('main.challenge.autoSettleBarPending'));
      }
      bar = finalBar;
    }
    const settledAt = bar?.timestamp ?? state.replay.cursor;
    if (sim.pos) {
      if (!Number.isFinite(bar?.close) || !Number.isFinite(bar.timestamp) ||
          !sim.closePos(bar.close, bar, auto ? 'challenge-close' : 'manual')) throw new Error(tr('main.challenge.autoCloseFailed'));
    }
    sim.cancelOrders();
    sim.tradeGuard = null;
    sim.readOnly = true;
    let score = scoreChallenge(sim.trades, { initial: ch.startEquity });
    let result = { day: ch.day, issueDay: ch.issueDay, questionVersion: ch.questionVersion ?? 1, symbol: ch.symbol,
      mode: ch.mode, net: score.net, r: score.r, count: score.count, riskSum: score.riskSum,
      rankable: score.rankable, uploaded: false, submitError: null, at: Date.now() };
    if (ch.run) {
      ch.run = { ...ch.run, result };
      await checkpointChallenge(ch, settledAt);
    }
    ch.active = false;
    ch.score = score;
    ch.uploaded = false;
    let submitNote = tr('main.challenge.note.randomPractice');
    ch.submitNote = ch.run ? tr('main.challenge.note.submitting') : submitNote;
    renderChallenge();
    updateStatus(tr('main.challenge.settled', { note: ch.submitNote }));
    await saveChallengeResult(kvGet, kvSet, result);
    if (ch.run) {
      try {
        const res = await submitDailyScore({ ...result, attemptId: ch.run.attemptId, trades: sim.trades });
        score = { ...score, ...res.score };
        result = { ...result, ...res.score, at: result.at, uploaded: !!score.rankable };
        ch.run = { ...ch.run, result, submitted: true };
        await checkpointChallenge(ch, settledAt);
        submitNote = result.uploaded ? tr('main.challenge.note.uploaded') : tr('main.challenge.note.notRanked');
      } catch (error) {
        submitNote = tr('main.challenge.note.submitPending', { error: error.message });
        result.submitError = submitNote;
      }
      await saveChallengeResult(kvGet, kvSet, result);
      globalThis.sessionStorage.removeItem(CHALLENGE_LAUNCH_KEY);
    }
    ch.score = score;
    ch.uploaded = result.uploaded;
    ch.submitNote = submitNote;
    if (previous) {
      state.replay.primary.app.replayEndTs = previous.replayEndTs;
      const restored = await state.replay.setStart(previous.cursor, { enter: true, skipAccountNavigation: true });
      if (!restored || state.replay.cursor !== previous.cursor) throw new Error(tr('main.challenge.restoreReplayFailed'));
      $('date').value = previous.date;
      bindTradeAccount(previous.trade);
    }
    updateStatus(tr('main.challenge.finished', {
      net: `${score.net >= 0 ? '+' : ''}${score.net.toFixed(2)}`,
      r: score.r ?? '—',
      note: submitNote,
    }));
  } catch (error) {
    updateStatus(error.message);
  } finally {
    if (!ch.active) {
      await ch.release?.();
      state._challengeReturn = null;
    }
    state._challengeRestoring = false;
    lockPfUi(false);
    renderChallenge();
    await renderChallengeHistory();
  }
}

function syncChallengeChrome() {
  const on = state._standalone?.kind === 'challenge' || !!state.challenge?.active;
  document.body.classList.toggle('challenge-mode', on);
  renderSessionEnd();
  if (on) { const pop = $('jumpPop'); if (pop) pop.hidden = true; }
}

function renderChallenge() {
  syncChallengeChrome();
  const ch = state.challenge;
  const btnStart = $('chStart'), btnFinish = $('chFinish'), status = $('chStatus'), scoreBox = $('chScore');
  renderDayProgress();
  if (btnFinish) btnFinish.hidden = !ch?.active;
  if (btnStart) btnStart.disabled = $('chRandom').disabled = !!ch?.active || (state._standalone?.kind === 'challenge' && !!ch?.score);
  if (!status) return;
  if (ch?.active) {
    const live = scoreChallenge(ch.account.trades, { initial: ch.startEquity });
    status.textContent = tr('main.challenge.status.active', { day: ch.day, symbol: ch.symbol });
    scoreBox.innerHTML = [
      [tr('main.challenge.field.net'), `${live.net >= 0 ? '+' : ''}${live.net.toFixed(2)}`],
      ['R', live.r == null ? '—' : `${live.r}`],
      [tr('main.challenge.field.risk'), live.riskSum.toFixed(2)],
      [tr('main.challenge.field.count'), String(live.count)],
      [tr('main.challenge.field.valid'), live.valid ? tr('main.challenge.yes') : live.problems[0] || tr('main.challenge.no')]
    ].map(([k, v]) => `<div class="cell"><div class="k">${escapeHtml(k)}</div><div class="v">${escapeHtml(v)}</div></div>`).join('');
    return;
  }
  if (ch?.score) {
    const s = ch.score;
    status.textContent = tr('main.challenge.status.ended', { day: ch.day, symbol: ch.symbol });
    scoreBox.innerHTML = [
      [tr('main.challenge.field.net'), `${s.net >= 0 ? '+' : ''}${s.net.toFixed(2)}`],
      ['R', s.r == null ? '—' : `${s.r}`],
      [tr('main.challenge.field.risk'), s.riskSum.toFixed(2)],
      [tr('main.challenge.field.count'), String(s.count)],
      [tr('main.challenge.field.ranked'), ch.mode === 'daily' && s.rankable && ch.uploaded ? tr('main.challenge.yes') : tr('main.challenge.no')]
    ].map(([k, v]) => `<div class="cell"><div class="k">${escapeHtml(k)}</div><div class="v">${escapeHtml(v)}</div></div>`).join('');
    return;
  }
  status.textContent = tr('main.challenge.status.notStarted');
  scoreBox.innerHTML = '';
}

async function renderChallengeHistory() {
  const box = $('chHistory');
  if (!box) return;
  const list = await loadChallengeHistory(kvGet);
  box.innerHTML = list.length
    ? `<div class="row head"><span>${escapeHtml(tr('main.challenge.history.date'))}</span><span>${escapeHtml(tr('main.challenge.history.symbol'))}</span><span>${escapeHtml(tr('main.challenge.history.net'))}</span><span>R</span><span>${escapeHtml(tr('main.challenge.history.count'))}</span></div>`
      + list.map(x => {
        const net = Number(x.net) || 0, count = Number(x.count) || 0, r = x.r == null ? null : Number(x.r);
        return `<div class="row"><span>${escapeHtml(x.day)}</span><span>${escapeHtml(x.symbol)}</span>
          <span class="${net >= 0 ? 'up' : 'down'}">${net >= 0 ? '+' : ''}${net.toFixed(2)}</span>
          <span>${r == null || !Number.isFinite(r) ? '—' : r}</span><span>${count}</span></div>`;
      }).join('')
    : `<p class="muted">${escapeHtml(tr('main.challenge.emptyHistory'))}</p>`;
}

function wireChallenge() {
  const open = () => { $('challengePanel').hidden = false; renderChallenge(); renderChallengeHistory(); };
  $('wsChallenge')?.addEventListener('click', open);
  $('closeChallenge')?.addEventListener('click', () => { $('challengePanel').hidden = true; });
  $('chStart')?.addEventListener('click', () => startChallenge('daily'));
  $('chRandom')?.addEventListener('click', () => startChallenge('random'));
  $('chFinish')?.addEventListener('click', () => $('replayDayFinish').click());
  // 挑战期间开仓必须有止损（trade-ui 的下单入口会查这里）
  window.__TT_CHALLENGE_GUARD__ = ({ sim, side, price, sl, qty } = {}) => {
    if (state._challengeStarting) return tr('main.challenge.guard.starting');
    if (!state.challenge?.active) return null;
    const hasSl = Number.isFinite(sl) && sl > 0;
    if (!hasSl) return tr('main.challenge.guard.needStop');
    if (!Number.isFinite(price) || price <= 0 || !['long', 'short'].includes(side)) return tr('main.challenge.guard.invalidOrder');
    if (side === 'long' ? sl >= price : sl <= price) return tr('main.challenge.guard.stopWrongSide');
    const orderQty = qty ?? sim?.sizeFor?.(price) ?? sim?.qty ?? 1;
    return challengeTradeGuard({ action: 'entry', sim, side, price, qty: orderQty, sl });
  };
  // 便于自检/脚本触发（UI 之外没有别的入口）
  window.__TT_FINISH_CHALLENGE__ = (auto = false) => finishChallenge(auto);
  window.__TT_CHALLENGE__ = () => state.challenge || null;
  renderChallenge();
  renderChallengeHistory();
}

/* ---------------- 回放方式（连续 / 固定时段 / 随机日） ---------------- */
function wireReplayModes() {
  const mode = $('rpMode');
  if (!mode) return;
  mode.value = state.replayCfg.kind;
  mode.onchange = () => {
    const kind = mode.value;
    mode.value = state.replayCfg.kind;
    if (kind === mode.value || state.pfController || state.challenge?.active) return;
    goHome(backtestSetupUrl(kind, state.profile?.id));
  };
}

/* ---------------- 跳转时刻（纽约时间，最近 3 个） ---------------- */
const JUMP_RECENT_KEY = 'ui:jumpRecent';

function jumpBlockedReason() {
  const sim = state.trade;
  if (state.pfController) return tr('main.jump.examLocked');
  if (sim?.pos) return tr('main.jump.holdPosition');
  if (sim?.pendingOrders().length) return tr('main.jump.pendingOrders');
  return null;
}

async function jumpToClock(hhmm) {
  const minutes = parseHM(hhmm);
  if (minutes == null) { updateStatus(tr('main.jump.badTime')); return false; }
  const blocked = jumpBlockedReason();
  if (blocked) { updateStatus(blocked); return false; }
  const first = state.profile?.first, last = state.profile?.last;
  const cursor = state.replay?.cursor ?? last;
  if (!Number.isFinite(cursor) || !Number.isFinite(last)) { updateStatus(tr('main.jump.noMarketData')); return false; }
  let day = pfEasternTime(cursor).day;
  let ts = etAt(day, minutes);
  if (!Number.isFinite(ts) || ts > last) { day = addDays(day, -1); ts = etAt(day, minutes); }
  if (!Number.isFinite(ts) || ts < first) { updateStatus(tr('main.jump.noBarAtTime')); return false; }
  const hit = await snapForward(state.replay.source, ts);
  if (!hit) { updateStatus(tr('main.jump.noBarAtTime')); return false; }
  if (await state.replay.setStart(hit, { enter: true }) === false) return false;
  updateStatus(tr('main.jump.jumped', { time: hhmm }));
  const list = [hhmm, ...((state._jumpRecent || []).filter(t => t !== hhmm))].slice(0, 3);
  state._jumpRecent = list;
  try { await kvSet(JUMP_RECENT_KEY, list); } catch {}
  renderJumpRecent();
  return true;
}

function renderJumpRecent() {
  const box = $('jpRecent');
  if (!box) return;
  const list = state._jumpRecent || [];
  box.innerHTML = list.length ? '' : `<span class="muted" style="font-size:10px">${escapeHtml(tr('main.jump.recentHint'))}</span>`;
  for (const t of list) {
    const b = document.createElement('button');
    b.textContent = t;
    b.onclick = () => jumpToClock(t);
    box.appendChild(b);
  }
}

function wireJumpPop() {
  const pop = $('jumpPop'), btn = $('wsJump');
  if (!pop || !btn) return;
  const place = () => {
    const r = btn.getBoundingClientRect();
    pop.style.left = `${Math.round(Math.min(r.left, window.innerWidth - 250))}px`;
    pop.style.top = `${Math.round(r.bottom + 6)}px`;
  };
  btn.onclick = (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
    if (!pop.hidden) { place(); renderJumpRecent(); }
  };
  document.addEventListener('mousedown', (e) => {
    if (!pop.hidden && !pop.contains(e.target) && e.target !== btn) pop.hidden = true;
  });
  $('jpGo').onclick = async () => {
    if (await jumpToClock($('jpTime').value)) pop.hidden = true;
  };
  (async () => {
    try { const saved = await kvGet(JUMP_RECENT_KEY); if (Array.isArray(saved)) state._jumpRecent = saved.slice(0, 3); } catch {}
    renderJumpRecent();
  })();
}

/** 外壳（品种 tab / 搜索框）用的切品种入口：单图走 loadProfile，多图只换第 1 格 */
window.__TT_PICK_PROFILE__ = async (profileId) => {
  const prof = (state.profiles || []).find(p => p.id === profileId);
  if (!prof) return false;
  if (state.challenge?.active || state._challengeStarting) { updateStatus(tr('main.challenge.endFirst')); return false; }
  if (state.pfController || state._pfTransition) { updateStatus(tr('main.pf.exitFirst')); return false; }
  if (state.session?.isolatedDrawings && prof.id !== state.profile?.id) { updateStatus(tr('main.symbol.backtestLocked')); return false; }
  if (state.trade?.pos || hasPendingOrders(state.trade)) { updateStatus(tr('main.symbol.closeBeforeSwitch')); return false; }
  const cells = state.workspace?.cells?.length || 1;
  if (cells > 1) {
    const ok = await state.workspace.setCellSymbol(0, prof);
    if (ok === false) return false;
    await syncGlobalToCell(0, prof);
  } else {
    await loadProfile(prof);
  }
  return true;
};

async function refresh() {
  state.profiles = (await getProfiles()).filter(p => pfSymbolSupported(p.symbol));
  await renderProfiles();
  try { void btUi.syncTickAvailability?.(); } catch {}
  await renderUsage();
}

async function offerPackagedImport() {
  try {
    const pack = (state.manifest?.profiles || []).filter(p => pfSymbolSupported(p.symbol) && p.bytes <= 1024 * 1024 * 1024);
    if (state.profiles.length || !pack.length) return;
    const totalMB = MB(pack.reduce((sum, p) => sum + (p.bytes || 0), 0));
    const names = pack.map(p => p.symbol).join(' / ');
    const ok = await confirmDialog({
      title: tr('main.pack.title'),
      desc: tr('main.pack.desc', { count: pack.length, names, mb: totalMB }),
      ok: tr('main.pack.ok'),
      cancel: tr('main.pack.cancel')
    });
    if (!ok) return;
    const { importProfile } = await import('./loader.js');
    let done = 0;
    for (const p of pack) {
      try {
        await importProfile(p, {
          onProgress: ({ doneBytes, totalBytes }) => {
            const pct = totalBytes ? Math.round(doneBytes / totalBytes * 100) : 0;
            updateStatus(tr('main.pack.importing', { symbol: p.symbol, index: done + 1, total: pack.length, pct }));
          }
        });
        done += 1;
      } catch (e) {
        logErr('autopack:import', e);
        updateStatus(tr('main.pack.importFailed', { symbol: p.symbol, error: e?.message || e }));
      }
    }
    await refresh();
    updateStatus(tr('main.pack.importDone', { done, total: pack.length }));
    if (done) {
      const first = state.profiles[0];
      if (first) await loadProfile(first);
    }
  } catch (e) { logErr('autopack', e); }
}

function showBootError(err) {
  const msg = String((err && (err.stack || err.message)) || err);
  window.__BOOT_ERR__ = msg;
  console.error('[boot]', err);
  try { hideChartLoading(); } catch {}
  try {
    let box = document.getElementById('bootErr');
    if (!box) {
      box = document.createElement('div');
      box.id = 'bootErr';
      box.style.cssText = 'position:fixed;left:16px;right:16px;bottom:64px;z-index:9999;padding:12px 14px;'
        + 'border:1px solid rgba(255,111,133,.5);border-radius:6px;background:rgba(40,10,16,.96);'
        + 'color:#ffd9de;font:12px/1.6 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;max-height:40vh;overflow:auto';
      document.body.appendChild(box);
    }
    box.textContent = tr('main.boot.failed', { error: msg });
  } catch {}
  try { const sb = document.getElementById('stMsg'); if (sb) sb.textContent = tr('main.boot.failedShort', { error: msg.slice(0, 120) }); } catch {}
}

/* ---------------- 实时采集（biquote → live store） ---------------- */
// 第 7 批 7d：整段搬到 app/src/liveUi.js，这里只留同名薄壳。
const paintLive = (...a) => liveUi.paintLive(...a);
const startLiveFeed = (...a) => liveUi.startLiveFeed(...a);
const applyReplayMode = (...a) => liveUi.applyReplayMode(...a);
const wireLive = (...a) => liveUi.wireLive(...a);

function setupPageUrl(kind) {
  const url = new URL(kind === 'pf' ? 'propfirm.html' : 'challenge.html', location.href);
  const ui = new URLSearchParams(location.search).get('ui');
  if (ui) url.searchParams.set('ui', ui);
  return url;
}

function returnToSetup(kind, errorKey, message) {
  globalThis.sessionStorage.setItem(errorKey, message);
  location.replace(setupPageUrl(kind));
}

async function goHome(url) {
  if (state._pfTransition || state._challengeStarting || state._challengeRestoring || state._homeNavigation || state._endingSession) { updateStatus(tr('main.waitCurrentOperation')); return; }
  cancelOrderConfirmation();
  state._homeNavigation = true;
  $('wsHome').setAttribute('aria-disabled', 'true');
  try {
    state.replay?.pause();
    await state.replay?._currentStep;
    if (state.pfController) {
      if (!state.pfController.writer) throw new Error(tr('main.home.examStateUnavailable'));
      await state.pfController.writer.flush();
      await state.pfController.close();
    }
    await state._tradeSave;
    if (state.challenge?.active) await checkpointChallenge(state.challenge, state.replay.cursor);
    const session = state.session;
    if (tradePanel.isBacktestAccount() && state.replayMode && session && session.endedAt == null) {
      const cursor = state._dayWindow ? session.cursor : state.replay?.cursor;
      await saveReplayProgress(session, cursor, state.replay?.primary?.app.periodKey);
    }
    location.assign(url);
  } catch (error) {
    updateStatus(tr('main.home.failed', { error: error.message || error }));
    // close() may release a failed writer. A second click cannot treat it as saved.
    if (!state.pfController || state.pfController.writer) {
      state._homeNavigation = false;
      $('wsHome').removeAttribute('aria-disabled');
    }
  }
}

function saveReplayProgress(session, cursor, period) {
  const patch = { lastReviewedAt: Date.now() };
  if (Number.isFinite(cursor)) patch.cursor = cursor;
  if (period) patch.period = period;
  Object.assign(session, patch);
  const saved = (state._tradeSave || Promise.resolve()).then(() => store.updateMeta(session.id, patch));
  state._tradeSave = saved.catch(e => logErr('replay:saveProgress', e));
  return saved;
}

/** 应用内更新重启前：暂停回放并等待所有待写记录落盘。 */
async function prepareForUpdate() {
  updateStatus(tr('main.update.preparing'));
  try { state.replay?.pause(); } catch { /* 无回放 */ }
  try { await state.replay?._currentStep; } catch { /* 无进行中的单步 */ }
  if (state.pfController?.writer) {
    await state.pfController.writer.flush();
    await state.pfController.close();
  }
  if (state._tradeSave) await state._tradeSave;
  if (state.challenge?.active) await checkpointChallenge(state.challenge, state.replay?.cursor);
  const session = state.session;
  if (tradePanel.isBacktestAccount() && state.replayMode && session && session.endedAt == null) {
    const cursor = state._dayWindow ? session.cursor : state.replay?.cursor;
    await saveReplayProgress(session, cursor, state.replay?.primary?.app.periodKey);
  }
  try { state.draw?.capture?.(); await state.draw?.persist?.(); } catch (e) { logErr('update:draw', e); }
  try { if (state.live) { await state.live.stop(); state.live = null; } } catch (e) { logErr('update:live', e); }
}
registerBeforeUpdate(prepareForUpdate);

function initWorkspaceHeaderMeta() {
  const mode = $('wsMode');
  const health = $('wsCloudHealth');
  const build = $('wsBuild');
  const avatar = $('wsAvatar');
  if (mode) mode.textContent = tr('common.localMode');
  if (health) watchCloudHealth(health);
  fetch('BUILD', { cache: 'no-store' })
    .then(res => res.ok ? res.text() : '')
    .then(text => {
      const stamp = text.trim().split('+')[1] || '';
      if (stamp && build) { build.textContent = stamp; build.hidden = false; }
    })
    .catch(() => {});
  const refresh = async () => {
    const status = await fetchLicenseStatus({ force: true }).catch(() => null);
    if (mode) mode.textContent = tr(isOfflineStatus(status) ? 'common.offlineMode' : 'common.localMode');
    paintHeaderAvatar(avatar, status, true);
    return status;
  };
  void refresh();
  window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
}

async function boot() {
  window.__BOOT_STAGE__ = 'boot:start';
  await initI18n();
  applyDomI18n(document);
  wireLanguageSelect($('langSelect'));
  initWorkspaceHeaderMeta();
  const query = new URLSearchParams(location.search);
  const examId = query.get('exam');
  const launchChallenge = !examId && query.get('launch') === 'challenge';
  const launchKind = examId ? 'pf' : launchChallenge ? 'challenge' : null;
  if (launchKind) $('chart').style.visibility = 'hidden';
  const strategyLaunchRequested = !launchKind && query.has('strategyLaunch');
  let strategyLaunch = null;
  let strategyProfile = null;
  const rejectStrategy = message => {
    try { globalThis.sessionStorage.setItem(STRATEGY_LAUNCH_ERROR, message); } catch {}
    const url = new URL('strategy.html', location.href);
    const ui = query.get('ui');
    if (ui) url.searchParams.set('ui', ui);
    location.replace(url);
  };
  $('drawer').insertAdjacentHTML('beforeend', dataSections);
  applyDomI18n($('drawer'));
  $('chartShortcuts').innerHTML = shortcutRows();
  $('wsHome').addEventListener('click', event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    goHome($('wsHome').href);
  });
  // 宿主注入必须最早：下面 loadProfile() 就会调到 renderPineApplied / updateIndBadge。
  // Pine 面板先注入 —— 指标 UI 族拿的是它的 renderPineApplied。
  prefsUi.initPrefsUi({ state, $, updateStatus, renderReplay, applyChartThemeAll, applyThemePaneLayout, syncLayoutUI, toolsState, placeTools, placeAt });
  pineUi.initPineUi({ state, $, renderAlerts });
  ctxMenu.initCtxMenu({ $, placeAt });
  btUi.initBtUi({
    state, $, updateStatus, renderAlerts, logErr, confirmDialog, renderTools,
    applyThemePaneLayout, syncLayoutUI, commitLayout, resetChartView, copyChartImage,
    closeSubs, closeCtx, openCtx, openSub,
  });
  drawStyleUi.initDrawStyleUi({ state, $, updateStatus, placeAt, toHexColor });
  liveUi.initLiveUi({ state, $, updateStatus, logErr, confirmDialog, resetForTest, updateAsOf, refreshTradeFloating });
  tradePanel.initTradePanel({ state, $, updateStatus, logErr, store, renderSession, renderShotList });
  archiveUi.initArchiveUi({ state, $, updateStatus, store, renderStats, renderPeriods, renderTrade, renderSession, exportSessionReport, goHome, ensureSession });
  sessionUi.initSessionUi({ state, $, store, MB, applyReplayMode, goHome, finishDayBacktest });
  indUi.initIndUi({
    state, $, updateStatus, renderAlerts, renderPineApplied, renderInputs, copyWindowShot, closeIndicatorPanel,
  });
  transferUi.initTransferUi({ $ });
  dataUi.initDataUi({ state, $, MB, msg, store, refresh, loadProfile });
  dataUi.wireDataSources(async manifest => {
    if (manifest) state.manifest = manifest;
    await renderAvail();
    await refresh();
  });
  // Vela UI host + 顶栏入口必须在异步加载行情之前生效，否则回测启动时会先闪旧深蓝皮肤。
  state.theme = await loadTheme();
  applyThemeMode(state.theme);
  updateThemeButton();
  initUiKit(document.body);
  try {
    if (uiEnabled) {
      const missed = kitifyByIds(['wsReport', 'wsChallenge', 'wsJump', 'wsHelp', 'btnSession', 'btnArchive', 'btnData'], { variant: 'outline', size: 'sm' });
      if (missed.length) console.warn('[ui:kitify]', missed);
    }
  } catch (e) { logErr('ui:kit', e); }
  // 看门狗：20 秒还没 ready 就把当前阶段报出来，避免"白屏转圈、点啥都没反应"
  setTimeout(() => {
    if (!window.__UI_READY__) showBootError(tr('main.boot.timeout', { stage: window.__BOOT_STAGE__ || 'boot:start' }));
  }, 20000);
  state.tools = (await kvGet('ui:tools')) || { mode: 'float', x: null, y: null };
  state.drawStyles = await loadDrawStyles();
  state.drawTemplates = await loadTemplateStore();
  state.app?.setMagnet?.(isMagnetOn());   // [vela P3] 磁吸 → 原生吸附
  window.__VELA_BRANCH__ = true;   // [P5] vela 分支标记：官方原生绘图工具栏
  try {
    window.__A_wireSmc = null;
    const { registerNativeVelaIndicators, registerSmcVelaIndicators, registerSmcLayers, registerTradeMarksLayer, registerBtTradesLayer, repaintBtTrades, wireSmcLayerTriggers } = await import('./vela-ind.js');
    registerNativeVelaIndicators();
    registerSmcVelaIndicators();
    registerSmcLayers();        // [R14 Tier-1] SMC 自绘层（id=native type，pushData 路由）
    registerTradeMarksLayer();  // [P5] 交易标记层（入场/SL/TP 线 + 方向 chip）
    registerBtTradesLayer();    // 回测成交层（入场三角 + 出场方块 + 盈亏连线）
    window.__TT_BT_REPAINT__ = repaintBtTrades;
    // 收藏/模板持久化已并入 vela-float-ui.wirePrefsPersistence（逐图表挂事件），这里不再单独调用
    import('./vela-float-ui.js').then((m) => { window.__TT_FLOAT_UI = m; }).catch(() => {});   // [P5] 收藏工具条模块（每格 mount 后接线）
    window.__A_wireSmc = wireSmcLayerTriggers;
  } catch (e) { logErr('vela-ind:注册', e); }   // [vela P4] 纯 calc + SMC/flow 指标 → native
  state.pineMap = await loadPineMap();
  state.indFavs = await loadFavs();
  state.indCombos = await loadCombos();
  state.indCat = IND_CATS.some(c => c.key === state.indCat) ? state.indCat : 'vela-all';
  bindModifierKeys();
  wireModifierNudge();
  try { state.manifest = await loadManifest(); }
  catch (err) { msg(tr('main.manifestFailed', { error: err.message }), true); }
  await renderAvail();
  await refresh();
  if (strategyLaunchRequested) {
    try { strategyLaunch = JSON.parse(globalThis.sessionStorage.getItem(STRATEGY_LAUNCH_KEY) || 'null'); }
    catch { strategyLaunch = null; }
    if (!strategyLaunch || typeof strategyLaunch !== 'object') {
      try { globalThis.sessionStorage.removeItem(STRATEGY_LAUNCH_KEY); } catch {}
      rejectStrategy(tr('main.strategy.chooseFirst'));
      return;
    }
    strategyProfile = state.profiles.find(profile => profile.id === strategyLaunch.profileId);
    if (!strategyProfile) {
      rejectStrategy(state.profiles.length ? tr('main.strategy.profileMissing') : tr('main.strategy.localDataEmpty'));
      return;
    }
    if (!Number.isFinite(strategyLaunch.startTs) || !Number.isFinite(strategyLaunch.endTs) ||
        strategyLaunch.startTs >= strategyLaunch.endTs) {
      rejectStrategy(tr('main.strategy.invalidRange'));
      return;
    }
  }
  // exe 随包带了 data/bin，但档案只存在 IndexedDB 里 → 首次启动档案为空。
  // 这里主动问一次「要不要把内置档案导入本地」，否则新用户永远停在空状态。
  if (!launchKind) await offerPackagedImport();
  // 没有任何行情 → 图表区给一句人话（exe 首次启动、换了数据空间都会遇到）
  const ce = $('chartEmpty');
  if (ce) {
    ce.hidden = state.profiles.length > 0;
    if (!state.profiles.length) hideChartLoading();
    $('ceGoData') && ($('ceGoData').onclick = () => { ce.hidden = true; $('btnData')?.click(); });
  }

  let challengePlan = null;
  if (launchKind) {
    const failLaunch = message => returnToSetup(launchKind, examId ? PF_LAUNCH_ERROR : CHALLENGE_LAUNCH_ERROR, message);
    try {
      let profileId, replayStart;
      if (examId) {
        const exam = await getActiveExamSummary();
        if (exam?.id !== examId) throw new Error(tr('main.launch.examGone'));
        profileId = exam.profileId;
        if (query.has('pfProfile') && query.get('pfProfile') !== profileId) throw new Error(tr('main.launch.examSymbolChanged'));
        replayStart = exam.account.exam.cursor;
      } else {
        const saved = globalThis.sessionStorage.getItem(CHALLENGE_LAUNCH_KEY);
        challengePlan = JSON.parse(saved);
        if (!['daily', 'random'].includes(challengePlan?.mode) || !Number.isFinite(challengePlan.challenge?.startTs) ||
            !(challengePlan.challenge.endTs > challengePlan.challenge.startTs)) throw new Error(tr('main.launch.reselectChallenge'));
        if (challengePlan.mode === 'random') globalThis.sessionStorage.removeItem(CHALLENGE_LAUNCH_KEY);
        profileId = challengePlan.profileId;
        replayStart = challengePlan.challenge.startTs;
      }
      const profile = state.profiles.find(p => p.id === profileId);
      if (!profile || (challengePlan && challengePlan.challenge.symbol !== profile.symbol)) throw new Error(tr('main.launch.missingProfile'));
      state._standalone = { kind: launchKind, drawingId: examId || 'daily-challenge', replayEndTs: challengePlan?.challenge.endTs };
      const loaded = await loadProfile(profile, { replayStart });
      if (loaded === false || !state.app || state.app.dataError) throw new Error(tr('main.launch.loadFailed'));
    } catch (error) { failLaunch(error.message); return; }
  }

  const requestedSession = launchKind ? null : query.get('session');
  const launchId = launchKind || strategyLaunchRequested ? null : requestedSession || globalThis.sessionStorage.getItem('tt:new-backtest');
  const launchSession = launchId ? await store.get(launchId) : null;
  const rejectSession = message => {
    globalThis.sessionStorage.setItem(SESSION_LAUNCH_ERROR, message);
    const url = new URL('dashboard.html', location.href);
    const ui = query.get('ui');
    if (ui) url.searchParams.set('ui', ui);
    location.replace(url);
  };
  if (requestedSession && (!launchSession || launchSession.endedAt != null || launchSession.account?.exam)) {
    rejectSession(tr('main.launch.sessionEnded'));
    return;
  }
  if (launchId && !launchSession) globalThis.sessionStorage.removeItem('tt:new-backtest');
  const activeSession = launchKind ? null : (launchSession || await store.get(await store.activeId()));
  const backtestSession = (requestedSession || (!strategyLaunchRequested && activeSession?.isolatedDrawings)) ? activeSession : null;
  const selectedProfile = backtestSession && sessionProfile(backtestSession, state.profiles);
  const replayStart = backtestSession && selectedProfile ? sessionCursor(backtestSession) ?? selectedProfile.last : null;
  state._dayWindow = selectedProfile ? sessionReplayDay(backtestSession) : null;
  if (requestedSession && (!selectedProfile || !Number.isFinite(replayStart) || replayStart < selectedProfile.first || replayStart > selectedProfile.last)) {
    rejectSession(tr('main.launch.sessionMissingCursor'));
    return;
  }
  if (backtestSession && selectedProfile) $('chart').style.visibility = 'hidden';
  if (!launchKind && state.profiles.length) {
    const lastId = await kvGet('ui:profile').catch(() => null);
    const pick = strategyProfile || selectedProfile || state.profiles.find(p => p.id === lastId) || state.profiles.at(-1);
    try { await loadProfile(pick, { replayStart, selectedSession: selectedProfile ? backtestSession : null }); }
    catch (error) {
      if (!requestedSession) throw error;
      rejectSession(tr('main.launch.restoreBacktestFailed', { error: error.message }));
      return;
    }
  }

  if (backtestSession && selectedProfile) {
    try {
      if (state.profile?.id !== selectedProfile.id || state.session?.id !== backtestSession.id) throw new Error(tr('main.launch.sessionNotFound'));
      if ((await state.replay.source.prevBar(replayStart + 1))?.timestamp !== replayStart) throw new Error(tr('main.launch.savedCursorMissingBar'));
      if (state._dayWindow) {
        const closeBar = await state.replay.source.prevBar(state._dayWindow.endTs);
        if (!closeBar || closeBar.timestamp < replayStart) throw new Error(tr('main.launch.closeBarUnavailable'));
        state._dayWindow = { ...state._dayWindow, lastTs: closeBar.timestamp };
        $('date').value = state._dayWindow.day;
      }
      if (!state.replayMode) await applyReplayMode(true, { silent: true });
      // Vela always retains the first candle when starting playback. Use 1m
      // if the first aggregate candle would expose minutes past this cursor.
      for (const cell of state.workspace.cells.slice(0, state.replay.list.length)) {
        const span = periodSpanMs(cell.app.periodKey);
        const first = cell.app.feed?.mirror[0]?.time;
        if (span <= 60_000 || first !== Math.floor(replayStart / span) * span) continue;
        await cell.app.switchPeriod('1m');
        cell.draw.periodKey = '1m';
        await cell.draw.load();
        cell.el.querySelector('.cell-tag').textContent = `${cell.profile.symbol} · 1M`;
      }
      const ok = await state.replay.setStart(replayStart, { enter: true, skipAccountNavigation: true, reuseLoadedWindow: true });
      const primary = state.replay.primary.app;
      const span = periodSpanMs(primary.periodKey);
      if (!ok || state.replay.cursor !== replayStart || primary.lastBar()?.timestamp !== Math.floor(replayStart / span) * span) throw new Error(tr('main.launch.cursorRestoreFailed'));
      if (await store.setActive(backtestSession.id) === false) throw new Error(tr('main.launch.sessionCleared'));
      if (backtestSession.endedAt == null) await saveReplayProgress(backtestSession, replayStart, primary.periodKey);
      state.replayCfg = normalizeReplayCfg(backtestSession.replayCfg);
      if (state._dayWindow && !backtestSession.replayWindow && backtestSession.endedAt == null) {
        backtestSession.replayWindow = state._dayWindow;
        await store.updateMeta(backtestSession.id, { replayWindow: state._dayWindow });
      }
      state._backtestReady = true;
      $('chart').style.visibility = '';
      renderPeriods();
      if (!requestedSession) globalThis.sessionStorage.removeItem('tt:new-backtest');
    } catch (error) {
      if (requestedSession) { rejectSession(tr('main.launch.restoreBacktestFailed', { error: error.message })); return; }
      updateStatus(tr('main.launch.restoreBacktestFailed', { error: error.message }));
      $('chart').style.visibility = '';
    }
  }

  window.__BOOT_STAGE__ = 'ui:bind';
  wireTabs();
  wireReplay();
  wireTrade();
  wireSession();
  const enterPfExam = wirePfPreview();
  wirePine();
  wireContextMenu();
  wireIndicatorPanel();
  wireIndSettings();
  wireLegendHover();
  wirePanelEscapes();
  wireLayoutMenu();
  wireTools();
  wireDrawStylePanel();
  window.__renderOvMenu__ = () => { renderOvMenu(); };
  window.__TT_RENDER_STRAT__ = (sum, name) => renderStratPanel(sum, name);
  window.__TT_RENDER_ALERTS__ = (list, name) => renderAlerts(list, name);
  window.__TT_RENDER_EVENT_COUNTDOWN__ = (ts) => renderEventCountdown(ts);
  window.__TT_EXPORT_REPORT__ = (sess) => exportSessionReport(sess);
  window.__TT_RENDER_DRAWMGR__ = () => renderDrawMgr();
  window.__TT_RENDER_SESSION__ = () => { try { renderTrade(state.trade.snapshot()); } catch {} };
  wireOverlayBar();
  wireThemeMenu();
  wireSaveButton();
  wireArchive();
  wireCsvImport();
  import('./download.js').then(m => m.wireDownload()).catch(() => {});
  // 下载完成后走跟 ZIP 导入一样的收尾
  window.__TT_AFTER_IMPORT__ = async (saved) => { await refresh(); await loadProfile(saved); };
  window.__TT_LOAD_PROFILE__ = (p) => loadProfile(p);   // 自检可切换档案
  window.__TT_RENDER_IND__ = () => renderIndicatorPanel();   // 调试/自检用
  startBuildWatch();
  try { initDesk({ state, $, logErr, closeActiveTab: closeActiveChartTab }); } catch (e) { logErr('desk:init', e); }
  try { wireReplayModes(); } catch (e) { logErr('replayModes:init', e); }
  try {
    loadEventCalendar()
      .then(({ events, meta }) => {
        state.eventCalendar = events;
        state.eventCalendarMeta = meta;
        renderEventCountdown();
      })
      .catch(error => logErr('eventCalendar:load', error));
  } catch (e) { logErr('eventCalendar:init', e); }
  try { wireJumpPop(); } catch (e) { logErr('jump:init', e); }
  try { initReport({ state, $, logErr, openPfPreview }); } catch (e) { logErr('report:init', e); }
  try { wireChallenge(); } catch (e) { logErr('challenge:init', e); }
  window.__UI_READY__ = true;          // 全部事件已绑好（自检要等这个，不是 __APP_READY__）
  // 交易台内也检查在线升级；用户确认后 prepareForUpdate 会先暂停回放并等待待写记录保存。
  if (!(Number(query.get('selftest') || 0) > 0)) {
    void promptUpdateIfAvailable({ interactive: false }).catch(() => {});
  }
  $('btnData').onclick = () => {
    $('drawer').hidden = !$('drawer').hidden;
    $('btnData').classList.toggle('active', !$('drawer').hidden);
  };
  $('closeDrawer').onclick = () => { $('drawer').hidden = true; $('btnData').classList.remove('active'); };
  wireTransfer();
  // 快捷键帮助：? 开关、Esc 关闭
  const helpEl = $('helpPanel');
  $('helpClose') && ($('helpClose').onclick = () => { helpEl.hidden = true; });
  window.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
    if (e.key === '?') { e.preventDefault(); helpEl.hidden = !helpEl.hidden; }
    else if (e.key === 'Escape' && !helpEl.hidden) { helpEl.hidden = true; }
  });
  wireLive();
  $('goto').onclick = async () => {
    if (!state.app) return;
    const v = $('date').value;
    if (!v) return;
    const ts = Date.parse(v + 'T23:59:59Z');
    const t0 = performance.now();
    if (state.replay) {
      if (await state.replay.setStart(ts, { enter: !!state.replayMode }) === false) return;
    } else await state.app.goto(ts);
    $('startAt').value = fmtLocalInput(ts);
    if (state.draw) await state.draw.load();
    updateStatus(tr('main.goto.located', { date: v, ms: Math.round(performance.now() - t0) }));
    schedulePineRefresh();
  };
  // vela-ui：把顶栏入口换成 kit 按钮（原按钮留在 DOM 里只做转发，行为不变）
  try {
    if (uiEnabled) {
      applyThemePaneLayout();
      const missedSwitch = kitifySwitches(['pfMicro', 'dlAutoGap', 'cxSync', 'indSetVisible', 'lyGrid', 'lyBorderAuto']);
      if (missedSwitch.length) console.warn('[ui:kitifySwitch]', missedSwitch);
    }
  } catch (e) { logErr('ui:kit', e); }
  window.__BOOT_STAGE__ = 'ready';
  if (examId) {
    const entered = await enterPfExam(true, examId);
    if (!entered) {
      returnToSetup('pf', PF_LAUNCH_ERROR, $('pfPreviewStatus').textContent || tr('main.pf.cannotEnter'));
      return;
    }
    $('chart').style.visibility = '';
  }
  if (challengePlan) {
    if (!await startChallenge(challengePlan.mode, challengePlan.challenge)) {
      returnToSetup('challenge', CHALLENGE_LAUNCH_ERROR, $('chStatus').textContent);
      return;
    }
    $('chart').style.visibility = '';
    if (challengePlan.mode === 'daily') {
      window.addEventListener('pagehide', () => { if (state.challenge?.active) void state.challenge.release?.(); });
      window.addEventListener('pageshow', event => { if (event.persisted && state.challenge?.active) location.reload(); });
    }
  }
  // 图表面板的旧直达链接仍可使用。
  const panel = query.get('panel');
  const PANEL_BTN = { challenge: 'wsChallenge', help: 'wsHelp', data: 'btnData', pf: 'btnPfPreview' };
  if (panel === 'strat') {
    $('indicatorPanel').hidden = true;
    $('btnIndicator')?.classList.remove('on');
    $('pinePanel').hidden = true;
    $('stratPanel').hidden = false;
    if (strategyLaunch && strategyProfile && state.profile?.id === strategyProfile.id) {
      const launch = strategyLaunch;
      strategyLaunch = null;
      try { globalThis.sessionStorage.removeItem(STRATEGY_LAUNCH_KEY); } catch {}
      const clean = new URL(location.href);
      clean.searchParams.delete('strategyLaunch');
      globalThis.history.replaceState(null, '', `${clean.pathname}${clean.search}${clean.hash}`);
      try {
        await applyStrategyLaunch(launch);
      } catch (e) {
        logErr('strategy:launch', e);
        updateStatus(tr('main.strategy.startFailed', { error: e?.message || e }), true);
      }
    } else {
      $('stratSrc')?.focus();
      updateStatus(tr('main.strategy.hint'));
    }
  } else if (panel === 'pine') {
    $('indicatorPanel').hidden = true;
    $('btnIndicator')?.classList.remove('on');
    $('stratPanel').hidden = true;
    $('pinePanel').hidden = false;
    renderInputs(parseInputs($('pineSrc').value), {});
    $('pineSrc')?.focus();
    updateStatus(tr('main.indicator.hint'));
  } else if (panel && PANEL_BTN[panel]) {
    try { $(PANEL_BTN[panel])?.click(); } catch (e) { logErr('panel:deeplink', e); }
  }
}

boot().catch(showBootError);

// 启动阶段的异步异常（例如 IndexedDB 被另一个窗口占用）也要看得见，而不是白屏转圈
window.addEventListener('beforeunload', () => { try { state.live?.stop(); } catch {} });
window.addEventListener('unhandledrejection', (e) => { if (!window.__UI_READY__) showBootError(e.reason); });
window.addEventListener('error', (e) => { if (!window.__UI_READY__) showBootError(e.message); });

const params = new URLSearchParams(location.search);
const ST = Number(params.get('selftest') || 0);
if (ST > 0) {
  (async () => {
    // ?fresh=1：跑之前先清掉会互相污染的运行态（成交/提醒/绘图/SMC/回放开关）
    if (params.get('fresh') === '1') {
      try { await window.__APP_READY__; } catch (e) { logErr('selftest:ready', e); }
      try { await resetForTest(); } catch (e) { logErr('selftest:reset', e); }
    }
    // 1 号用例的文件名是 selftest.js（历史原因），其余是 selftestN.js
    const mod = await import(ST === 1 ? './selftest.js' : `./selftest${ST}.js`);
    await mod.run(state);
  })().catch((e) => { console.error('[selftest] 启动失败', e); });
}
