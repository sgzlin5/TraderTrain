/**
 * 实时采集面板 —— 第 7 批 7d
 *
 * biquote → live store：状态条、启停、回补缺口、跳到最新、丢弃当天/更早、清理。
 * 整段 302 行从 main.js 搬出来，正文一行没改；宿主依赖走模块级注入。
 */

import { kvGet, kvSet } from './db.js';
import { decideCatchUp } from './replayPolicy.js';
import { fmtTs } from './fmt.js';

/* ---- 宿主注入（名字与 main.js 一致，正文因此零改动） ---- */
let state = null;
let $ = (id) => document.getElementById(id);
let updateStatus = () => {};
let logErr = (tag, e) => console.warn(tag, e);
let confirmDialog = async () => false;
let resetForTest = async () => {};
let updateAsOf = () => {};
let refreshTradeFloating = () => {};
let LiveFeedClass = null;

export function initLiveUi(deps) {
  state = deps.state;
  LiveFeedClass = deps.LiveFeedClass || null;
  if (deps.$) $ = deps.$;
  if (deps.updateStatus) updateStatus = deps.updateStatus;
  if (deps.logErr) logErr = deps.logErr;
  if (deps.confirmDialog) confirmDialog = deps.confirmDialog;
  if (deps.resetForTest) resetForTest = deps.resetForTest;
  if (deps.updateAsOf) updateAsOf = deps.updateAsOf;
  if (deps.refreshTradeFloating) refreshTradeFloating = deps.refreshTradeFloating;
}

/* ---------------- 实时采集（biquote → live store） ---------------- */
// 2026-12：在线实时数据下线（没有能长期稳定用的源）。置 true 即彻底停用，
// 保留模块是因为回放模式（applyReplayMode / jumpToLatest）仍在这里。
const LIVE_DISABLED = true;
const LIVE_DISABLED_MSG = '在线实时数据已停用（暂无稳定数据源）；行情请用 data\\bin 或导入本地 CSV';
function liveBtn() { return $('btnLive'); }

function paintLive(s = {}) {
  const b = liveBtn(); if (!b) return;
  const on = s.state === 'live';
  b.classList.toggle('on', on);
  b.classList.toggle('err', !!s.err);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  const t = b.querySelector('.live-txt');
  if (t) t.textContent = on ? '实时中' : '实时';
  const bits = [];
  if (s.symbol) bits.push(s.symbol);
  if (s.last) bits.push(`最近 ${new Date(s.last).toISOString().slice(11, 16)}Z`);
  if (s.lagSec != null) bits.push(`延迟 ${s.lagSec}s`);
  if (s.pending) bits.push(`待写 ${s.pending}`);
  if (s.written) bits.push(`已入库 ${s.written} 根`);
  if (s.backfilled) bits.push(`回补 ${s.backfilled} 根`);
  if (s.err) bits.push(`错误 ${String(s.err).slice(0, 60)}`);
  b.title = on ? `实时采集中：${bits.join(' · ')}` : '实时采集（biquote）：每 3 s 拉一次，收盘那根自动入库';
  // 状态栏只在“状态/错误”变化时写一行；每轮轮询都写会把用户的提示（随机起点/截屏…）冲掉
  const sig = `${on}|${s.err ? 1 : 0}`;
  if (sig !== state._liveSig) {
    state._liveSig = sig;
    if (on || s.err) updateStatus(`实时 · ${bits.join(' · ')}`);
  }
  try { updateAsOf(); } catch {}
}

/** 窗口末根离实时多远还算“贴着实时”（超过就当用户停在历史，不自动拽） */
const NEAR_LIVE_MS = 10 * 60_000;

/**
 * 把一根已收盘的 1m 根喂给图表，返回真正落到镜像上的时间戳（5m/1h 周期会折进当前桶）。
 * 上游只会给 1m；`followLive` 必须用返回值，用入参的 M1 时间会让 5m 图的窗口右端落在桶中间。
 */
function pushLiveBar(ch, bar) {
  try {
    return ch?.feed?.pushLiveBar?.({ timestamp: bar.timestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: 0 }) ?? null;
  } catch { return null; }
}

async function startLiveFeed({ jump = false } = {}) {
  // 在线实时数据已下线：统一从这里挡住，UI/看门狗/脚本入口都进不来
  if (LIVE_DISABLED) { updateStatus(LIVE_DISABLED_MSG); return { disabled: true }; }
  const p = state.profile;
  if (!p) { updateStatus('实时：还没有行情数据'); return; }
  // 单实例：同一品种已经在采就不要再起一个（两个 feed 会互相覆盖 live 分片）
  if (state.live && state.live.running && state.live.profile?.id === p.id) {
    paintLive(state.live.status());
    return;
  }
  if (state.live) await state.live.stop();
  const LiveFeed = LiveFeedClass || (await import('./live.js')).LiveFeed;
  state.live = new LiveFeed({
    profile: p,
    onForming: (bar) => {
      // 贴边就原地更新；落后超过 2 分钟说明窗口已经掉队（休眠/断线/我方的假 bar 等），
      // 直接整窗重载到最新——否则原来的「距离 ≤2 根」判断会让它永远追不上，表现就是“图表不动但数据在写”
      const ch = state.app;
      if (!ch || state.replayMode) return;
      // 实时看盘下的模拟撮合：forming bar 只更新浮动盈亏，不在半根上撮合（避免同根重复判定）
      try { if (state.trade?.pos) { state.trade._lastPrice = bar.close; refreshTradeFloating(); } } catch {}
      const last = ch?.lastTs?.();
      const behind = last ? bar.timestamp - last : Infinity;
      if (behind <= 2 * 60_000) {
        if (bar.timestamp >= (last || 0)) {
          const at = pushLiveBar(ch, bar);
          if (at) { try { ch.followLive?.(at); } catch {} }   // 窗口右端跟着走，否则 lastTs 永远停在旧锚点
        }
      } else if (behind <= NEAR_LIVE_MS) {
        catchUpLive(bar.timestamp);          // 窗口还贴着实时（≤10 分钟），补齐掉队的几根
      }
      // 更远说明用户主动停/跳到历史，等「最新」或回放开关把他带回来，别去拽窗口
    },
    onClosed: async (bars) => {
      const ch = state.app;
      if (!ch) return;
      const had = await ch.refreshLive();
      const last = bars[bars.length - 1];
      const tail = ch.lastTs?.();
      try { updateAsOf(); } catch {}
      if (!had || !last || state.replayMode) return;
      const behind = tail ? last.timestamp - tail : Infinity;
      // The collector may be writing recent bars while the user studies an old chart.
      // Keep the account at the displayed time; never settle it on unseen future bars.
      if (behind >= 0 && behind <= NEAR_LIVE_MS) {
        try { if (state.trade) { for (const b of bars) state.trade.onBar(b); } } catch (e) { console.warn('[trade:live]', e?.message); }
      }
      if (behind <= 2 * 60_000) {
        if (last.timestamp > (tail || 0)) {
          const at = pushLiveBar(ch, last);
          if (at) { try { ch.followLive?.(at); } catch {} }
        }
      } else if (behind <= NEAR_LIVE_MS) {
        catchUpLive(last.timestamp);
      }
    },
    onStatus: (s) => paintLive(s)
  });
  await state.live.start();
  await kvSet('ui:live', true).catch(() => {});
  paintLive(state.live.status());

  // 用户明确点了「实时」：窗口若还停在历史（数据止于几天/几周前很常见），直接把图表贴到实时尾巴。
  // 否则 onForming/onClosed 的「≤2 分钟 / ≤10 分钟」门槛会让图一根都不动，看着就是"实时卡住"。
  if (jump) {
    try {
      const s = state.live.status();
      const tail = state.app?.lastTs?.();
      if (s?.last && tail && s.last - tail > NEAR_LIVE_MS) {
        await catchUpLive(s.last);
        updateStatus(`实时已开 · 图表已贴到实时（${fmtTs(s.last)}）`);
      }
    } catch (e) { logErr('live:贴实时', e); }
  }

  // 历史与实时之间的空洞要明说（不自欺：图上那一大段空白不是渲染问题）
  try {
    const LS = await import('./liveStore.js');
    const meta = await LS.getLiveMeta(p.id);
    const firstLive = meta.days?.[0]?.first;
    if (p.last && firstLive && firstLive - p.last > 86400000) {
      const days = Math.round((firstLive - p.last) / 86400000);
      updateStatus(`实时已开 · 历史止于 ${fmtTs(p.last)}，与实时之间缺 ${days} 天 · 用「补到昨天」补齐`, true);
    }
  } catch {}
}

async function stopLiveFeed() {
  if (state.live) { await state.live.stop(); state.live = null; }
  await kvSet('ui:live', false).catch(() => {});
  paintLive({ state: 'idle' });
  updateStatus('实时已停止');
}

/** 源探活：能取到 1 根已收盘 bar 就算“源可用”（3 s 超时） */
async function liveSourceReady(symbol, { timeout = 8000, tries = 2 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      const res = await fetch('/api/live', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal: ctl.signal,
        body: JSON.stringify({ symbol, limit: 2 })
      });
      clearTimeout(timer);
      if (res.ok) {
        const j = await res.json();
        if (Array.isArray(j.bars) && j.bars.length > 0) return true;
      }
    } catch (e) { /* 冷启动上游慢，再来一次 */ }
    if (i + 1 < tries) await new Promise(r => setTimeout(r, 800));
  }
  return false;
}

/** 回放模式开关：关着的时候回放相关控件全部不出现 */
async function applyReplayMode(on, opts = {}) {
  if (!on && state.session?.isolatedDrawings && state._backtestReady) { updateStatus('当前回测会话需要保持回放模式'); return false; }
  if (!on && state.trade?.exam?.status === 'active' && !state._restoringExam) {
    updateStatus('考试进行中，请先完成考试');
    return false;
  }
  state.replayMode = !!on;
  const bar = $('replayBar');
  if (bar) bar.dataset.on = on ? '1' : '0';
  const btn = $('btnReplay');
  if (btn) {
    btn.classList.toggle('on', !!on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? '回放模式：开（点一下收起回放控件）' : '回放模式：打开后显示起点 / 播放 / 步进 / 速度';
  }
  document.body.classList.toggle('replay-on', !!on);
  try { state.tradeUI?.setVisible?.(!!on); } catch {}   // 模拟账户面板只在回放时常驻
  // 打开回放时把游标贴到当前最右一根，免得“播放”从几分钟前跳回去
  if (on) {
    try {
      const t = state.app?.lastTs?.();
      if (t && state.replay) { state.replay.cursor = t; state.replay.emit?.(); }
    } catch {}
  }
  if (!on) {
    try { state.replay?.pause?.(); } catch {}
    if (opts.noSeek) { if (!opts.silent) await kvSet('ui:replay', false).catch(() => {}); return; }
    // 收起回放后回到最新一根（历史与实时取更晚者），避免画面停在半路
    try {
      const p = state.profile;
      const newest = Math.max(p?.last || 0, p?.live?.last || 0);
      if (state.replay && newest) await state.replay.setStart(newest, { enter: false });   // 退出回放：只锚窗口，不再进回放态
    } catch {}
  }
  if (!opts.silent) await kvSet('ui:replay', !!on).catch(() => {});
}

/**
 * 实时窗口掉队时追赶：优先「把缺的 bar 一根根补进去」（增量，可靠），
 * 落后太多才退化成整窗重载。何时该追 / 追多少由 replayPolicy 的纯函数决定，
 * 这里只负责副作用（取数、推 bar、跟窗口右端）。
 */
async function catchUpLive(newestTs) {
  const now = Date.now();
  const ch = state.app;
  const tail = ch?.lastTs?.() ?? null;
  const d = decideCatchUp({
    newestTs, tailTs: tail, now,
    lastAt: state._catchupAt, replaying: !!state.replayMode, hasChart: !!ch
  });
  if (d.action === 'skip') {
    if (d.reason !== 'throttled') state._catchupAt = now;   // 与旧实现一致：非节流的跳过也吃掉这一轮
    return;
  }
  state._catchupAt = now;
  try {
    if (d.action === 'full') {
      await state.replay?.setStart(d.at, { enter: false });
      console.info('[live] 落后太多，整窗重载到', new Date(d.at).toISOString());
      return;
    }
    const bars = await ch.source.frame((newestTs || now), 60_000, d.need);
    let pushed = 0;
    let lastPushed = 0;
    for (const b of bars) {
      if (b.timestamp <= tail) continue;
      const at = pushLiveBar(ch, b);
      if (!at) continue;
      lastPushed = at;
      pushed++;
    }
    // 窗口右端必须跟着推：否则 lastTs() 停在旧锚点，下一轮又判定"落后 N 根"、重复推同一批根
    // （实测症状：日志每 5 s 刷一次"已增量补齐 8 根"，图表纹丝不动）
    if (lastPushed) { try { ch.followLive?.(lastPushed); } catch {} }
    if (pushed) console.info('[live] 窗口落后 %d 根，已增量补齐 %d 根', d.behindBars, pushed);
  } catch (e) { logErr('live:追赶', e); }
}

/** 跳到最新 K 线：退出回放、回到实时边缘，并把实时采集拉起来 */
async function jumpToLatest(opts = {}) {
  if (state.session?.isolatedDrawings && state._backtestReady) { updateStatus('当前回测会话需要保持回放模式'); return null; }
  if (state.pfController || state._pfTransition) { updateStatus('请先退出考试画面'); return null; }
  const p = state.profile;
  if (!p) { updateStatus('还没有行情数据', true); return null; }
  try {
    // 回放开着就先关掉（内部会 pause + 把游标/窗口送回最新）
    if (state.replayMode) await applyReplayMode(false, { silent: !!opts.silent });
  } catch {}
  // 兜底再定位一次（已经在最新时这一步几乎零成本）
  let at = null;
  try {
    const newest = Math.max(p.last || 0, p.live?.last || 0);
    if (newest) {
      at = Math.min(Date.now(), newest + 60_000);
      await state.replay?.setStart(at, { enter: false });
      // 游标对齐到真实的那根 bar（否则会落在分钟中间，回放/步进的起点不干净）
      const t = state.app?.lastTs?.();
      if (t && state.replay) { state.replay.cursor = t; state.replay.emit?.(); at = t; }
    }
  } catch (e) { logErr('latest:定位', e); }
  // 切回实时：源能取到数据就把采集拉起来
  try {
    if (!state.live && (await liveSourceReady(p.symbol))) await startLiveFeed();
  } catch (e) { logErr('latest:实时', e); }
  if (!opts.silent) {
    updateStatus(state.live
      ? `已跳到最新 K 线 · 实时中${at ? ' · ' + fmtTs(at) : ''}`
      : `已跳到最新 K 线${at ? ' · ' + fmtTs(at) : ''}（实时源不可用）`);
  }
  return { at, live: !!state.live, replayMode: !!state.replayMode };
}

function wireLive() {
  liveBtn()?.addEventListener('click', async () => {
    if (state.live) await stopLiveFeed();
    else await startLiveFeed({ jump: true });
  });
  $('btnLatest')?.addEventListener('click', async () => { await jumpToLatest(); });
  $('btnReplay')?.addEventListener('click', async () => {
    if (!state.replayMode) {
      const ok = await confirmDialog({
        title: '进入回放模式',
        desc: '进入后右侧「未来」K 线会被隐藏，从当前起点逐根揭示。\n起点可用「设为起点 / 随机时间」指定，随时可点「回放」退出。',
        ok: '进入回放'
      });
      if (!ok) return;
      await applyReplayMode(true);
      updateStatus('回放模式：开（起点/播放/步进/速度已就位）');
    } else {
      const ok = await confirmDialog({
        title: '退出回放模式',
        desc: '将结束当前回放并回到最新一根 K 线（含实时）。\n未保存的临时游标会丢失，场次/档案里的记录不受影响。',
        ok: '退出回放',
        cancel: '继续回放'
      });
      if (!ok) return;
      if (await applyReplayMode(false) !== false) updateStatus('回放模式：关（回到实时视图）');
    }
  });
  window.__TT_JUMP_LATEST__ = (o) => jumpToLatest(o);
  window.__TT_RESET__ = () => resetForTest();
  window.__TT_REPLAY_MODE__ = {
    on: () => applyReplayMode(true),
    off: () => applyReplayMode(false),
    state: () => !!state.replayMode
  };
  // 看门狗：原本在“设置=开但 feed 停了”时自动重启；实时下线后只在未停用时才跑
  if (!LIVE_DISABLED) setInterval(async () => {
    try {
      if (!state.profile) return;
      const pref = await kvGet('ui:live');
      if (pref === false) return;
      const f = state.live;
      const stalled = !f || !f.running || !f.stats?.lastPollAt || (Date.now() - f.stats.lastPollAt > 60_000);
      if (stalled) {
        console.warn('[live] 看门狗重启：', f ? (f.running ? '轮询停滞' : 'feed 已停') : '无 feed');
        if (state.live) { try { await state.live.stop(); } catch {} state.live = null; }
        await startLiveFeed();
      }
    } catch (e) { logErr('live:看门狗', e); }
  }, 30_000);

  window.__TT_LIVE__ = {
    start: () => startLiveFeed(),
    stop: () => stopLiveFeed(),
    status: () => state.live?.status() || { state: 'idle' },
    feed: () => state.live
  };
}

/* ---- 对外接口：main.js 只留同名薄壳 ---- */
export {
  liveBtn, paintLive, startLiveFeed, stopLiveFeed, liveSourceReady,
  applyReplayMode, catchUpLive, jumpToLatest, wireLive,
};
