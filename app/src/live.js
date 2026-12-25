import { t as tr } from './i18n.js';
// 实时采集（方案 A′ 的写入端）
//   · 每 20 s 轮询本地服务 /api/live?symbol=…&limit=3（服务端代理 biquote，绕开 CORS）
//   · 正在走的那根（open=true）只喂给图表，不落库
//   · 已收盘的攒到内存，30 s 或 ≥20 根 flush 一次写 live store（一次事务）
//   · 启动时回补：把比库里 last 更新的已收盘 bar 补进来（biquote 至少给 5 小时）
import { appendLiveBars, getLiveMeta, liveLastTs } from './liveStore.js';

const MIN = 60_000;
// biquote 限流 15,000 次/分钟/IP，3 s 一轮（20 次/分钟）完全吃得下；实测单次 0.8–1.3 s
const POLL_MS = 1_000;
const POLL_MS_SAFE = 5_000;      // SSE 健康时的轮询兜底间隔
const FLUSH_MS = 5_000;
const FLUSH_BARS = 20;
const BACKFILL_LIMIT = 1000;      // biquote 的 1m 上限（约 5 小时）
const POLL_LIMIT = 15;            // 每轮多取 15 根：短暂断线能自愈
const GAP_MIN = 2;                // 落后超过 N 分钟就触发补洞
const GAP_FETCH_LIMIT = 1000;     // 补洞按缺口长度取（上限 = biquote 单次 1m 上限，约 16h）；写死 120 会让 >2h 的停摆永久留洞
const FETCH_TIMEOUT_MS = 8_000;   // 单次 /api/live 超时：上游偶发 5–6 s，超过 8 s 就当本轮失败，别让轮询链卡死

export class LiveFeed {
  /**
   * @param {object} o
   * @param {object} o.profile       当前 profile（需含 id/symbol）
   * @param {(bar:object)=>void} [o.onForming]  未收盘那根（画面上更新）
   * @param {(bars:object[])=>void} [o.onClosed] 已收盘写库成功后回调（通常用来推图/刷新）
   * @param {(s:object)=>void} [o.onStatus]     状态：{state,last,pending,err}
   */
  constructor({ profile, onForming, onClosed, onStatus }) {
    this.profile = profile;
    this.onForming = onForming || (() => {});
    this.onClosed = onClosed || (() => {});
    this.onStatus = onStatus || (() => {});
    this.running = false;
    this.timer = null;
    this.flushTimer = null;
    this.buffer = [];
    this.lastTs = null;
    this.pendingFlush = false;
    this.stats = { polls: 0, written: 0, errors: 0, lastErr: null, lastPollAt: 0 };
  }

  status(extra = {}) {
    const lagSec = this.lastTs ? Math.max(0, Math.round((Date.now() - this.lastTs - MIN) / 1000)) : null;
    return {
      state: this.running ? 'live' : 'idle',
      symbol: this.profile?.symbol,
      last: this.lastTs,
      lagSec,
      pending: this.buffer.length,
      ...this.stats,
      ...extra
    };
  }

  async start() {
    if (this.running) return this.status();
    this.running = true;
    this.onStatus(this.status());

    // 0) 先开 SSE：回补/轮询都可能被上游拖慢（biquote 单次 1.3–6 s），先把快路径架起来
    this._openStream();

    // 1) 回补：库里 last 与实际最新之间可能有缺口
    try {
      const back = await this._fetch(BACKFILL_LIMIT);
      const knownLast = (await liveLastTs(this.profile.id)) ?? this._histLast();
      const fresh = back.filter(b => !b.forming && (knownLast == null || b.timestamp > knownLast));  // 注意：字段是 forming，不是 open（open 是开盘价）
      if (fresh.length) {
        this.buffer.push(...fresh);
        const w = await this._flush();          // 走同一条写入路径（批量、单事务）
        if (w) this.onStatus(this.status({ backfilled: fresh.length }));
      }
    } catch (e) {
      this.stats.backfillErr = String((e && e.message) || e);
      this.stats.lastErr = this.stats.backfillErr;
      console.error('[live] 回补失败', e);
      this.onStatus(this.status({ err: this.stats.lastErr }));
    }

    // 2) 轮询
    const tick = async () => {
      if (!this.running) return;
      const t0 = Date.now();
      await this._poll();
      // 固定节拍：扣掉本次请求耗时，否则真实周期 = POLL_MS + 请求耗时（实测 1 s 变成 ~1.9 s）
      // SSE 健康时轮询降频到 5 s 兜底；否则保持 1 s
      const streamOk = this.es && Date.now() - (this.stats.lastStreamAt || 0) < 5000;
      const target = streamOk ? POLL_MS_SAFE : POLL_MS;
      const wait = Math.max(150, target - (Date.now() - t0));
      if (this.running) this.timer = setTimeout(tick, wait);
    };
    this.timer = setTimeout(tick, 300);
    this.flushTimer = setInterval(() => { this._flush().catch(() => {}); }, FLUSH_MS);
    return this.status();
  }

  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    clearInterval(this.flushTimer);
    this._closeStream();
    this.timer = null; this.flushTimer = null;
    try { await this._flush(); } catch {}
    this.onStatus(this.status());
    return this.status();
  }

  _histLast() {
    const p = this.profile;
    return p?.last ?? null;
  }

  async _fetch(limit) {
    // 上游 biquote 实测 1.3–6 s；不带超时的话一次卡住的请求会把整条轮询链拖死（表现为"实时卡住"）
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS) : null;
    let r;
    try {
      r = await fetch('/api/live', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal: ctl?.signal,
        body: JSON.stringify({ symbol: this.profile.symbol, limit })
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error || tr('live.err.apiFailed', { status: r.status }));
    return (j.bars || []).map(b => ({
      timestamp: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v, forming: !!b.open
    }));
  }

  /** SSE 推来的 bar 与轮询走同一条入库/绘制路径 */
  _ingest(bars) {
    const forming = bars.filter(b => b.forming);
    const closed = bars.filter(b => !b.forming);
    if (forming.length && this.onForming) this.onForming(forming[forming.length - 1]);
    if (!closed.length) return;
    // SSE 1 s 一条，而一次入库可能要等 IDB 或补洞请求（上游 1.3–6 s）：
    // 不加在飞行锁的话 1 s 会叠一条并发链，每条都拿旧 known 去补洞 → 请求风暴 → 越补越卡
    if (this._inflight) { this._again = true; return; }
    this._inflight = true;
    const run = async () => {
      let known = this.lastTs ?? (await liveLastTs(this.profile.id)) ?? this._histLast();
      const newest = closed[closed.length - 1].timestamp;
      let all = bars;
      if (known != null && newest - known > GAP_MIN * MIN) {
        try {
          // 缺口多大就取多大（上限 BACKFILL_LIMIT）：固定小 limit 只能补最近一截，更早那截会被永久跳过
          const need = Math.min(BACKFILL_LIMIT, Math.ceil((newest - known) / MIN) + 2);
          all = await this._fetch(need);
          this.stats.healed = (this.stats.healed || 0) + 1;
        } catch (e) { /* 补洞失败不影响本轮 */ }
      }
      const fresh = all.filter(b => !b.forming).filter(b => known == null || b.timestamp > known);
      if (fresh.length) {
        this.buffer.push(...fresh);
        // 立即推进 lastTs：否则 next 一轮拿旧 known 去过滤，同一根会反复入 buffer（写入端虽去重，撮合器仍被重复喂）
        this.lastTs = Math.max(this.lastTs || 0, fresh[fresh.length - 1].timestamp);
        this.pendingFlush = this.buffer.length >= FLUSH_BARS;
        this.onStatus(this.status());
        if (this.pendingFlush) await this._flush();
      }
    };
    return run()
      .catch((e) => { this.stats.lastErr = String(e.message || e); this.onStatus(this.status({ err: this.stats.lastErr })); })
      .then(() => {
        this._inflight = false;
        if (this._again) { this._again = false; return this._ingest(bars); }
      });
  }

  /** SSE 快路径：服务端单例订阅 biquote，1 s 推一次；失败自动退回轮询 */
  _openStream() {
    if (typeof EventSource === 'undefined' || !this.profile || this._openingStream) return;
    const opening = (async () => {
      try { this._closeStream(); } catch {}
      let token = '';
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok) token = String((await res.json())?.token || '');
      } catch {}
      if (!this.running) return;
      try {
        const qs = new URLSearchParams({ symbol: this.profile.symbol });
        if (token) qs.set('token', token);
        const es = new EventSource(`/api/live/stream?${qs}`);
        this.es = es;
        es.onmessage = (ev) => {
          try {
            const j = JSON.parse(ev.data);
            const bars = (j.bars || []).map(b => ({
              timestamp: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v, forming: !!b.open
            }));
            if (!bars.length) return;
            this.stats.streamTicks = (this.stats.streamTicks || 0) + 1;
            this.stats.lastStreamAt = Date.now();
            this._ingest(bars);
          } catch (e) { /* 单条坏包忽略 */ }
        };
        es.onerror = () => {
          this.stats.streamErr = (this.stats.streamErr || 0) + 1;
          // 连续失败就把 ES 关掉，回到轮询；下一轮 poll 成功后会重试打开
          if (this.stats.streamErr >= 3) { try { es.close(); } catch {} this.es = null; }
        };
      } catch (e) { this.es = null; }
    })();
    this._openingStream = opening;
    opening.finally(() => { if (this._openingStream === opening) this._openingStream = null; });
  }

  _closeStream() {
    try { this.es?.close(); } catch {}
    this.es = null;
  }

  async _poll() {
    if (this._polling) return;                        // 上一轮还在等上游，别叠请求
    this._polling = true;
    this.stats.polls++;
    this.stats.lastPollAt = Date.now();
    try {
      let bars = await this._fetch(POLL_LIMIT);
      await this._ingest(bars);
      // 流断了就顺手重开（服务端重启 / 网络切换后能自愈）
      if (!this.es && (this.stats.streamErr || 0) < 100) this._openStream();
      this.onStatus(this.status({ ok: true }));
    } catch (e) {
      this.stats.errors++;
      this.stats.lastErr = String(e.message || e);
      this.onStatus(this.status({ err: this.stats.lastErr }));
    } finally {
      this._polling = false;
    }
  }

  async _flush() {
    if (this._flushing) return this._flushing.then(() => this._flush());
    if (!this.buffer.length) return null;
    const bars = this.buffer.splice(0, this.buffer.length);
    this._flushing = (async () => {
      try {
        const w = await appendLiveBars(this.profile.id, bars, { source: 'biquote', volumeKind: 'tickCount' });
        this.lastTs = w.last;
        this.stats.written += bars.length;
        this.stats.lastErr = null;
        this.onClosed(bars);
        this.onStatus(this.status());
        return w;
      } catch (e) {
        this.buffer.unshift(...bars);          // 写失败放回去，下轮再试
        this.stats.lastErr = String(e.message || e);
        if (this.buffer.length > 500) this.buffer = this.buffer.slice(-500);
        this.onStatus(this.status({ err: this.stats.lastErr }));
        return null;
      } finally {
        this._flushing = null;
      }
    })();
    return this._flushing;
  }
}

/** 便捷：给某个 profile 起一个 feed，返回控制器 */
export function startLive(profile, handlers = {}) {
  const feed = new LiveFeed({ profile, ...handlers });
  feed.start();
  return feed;
}

export const LIVE_CONFIG = { POLL_MS, FLUSH_MS, FLUSH_BARS, BACKFILL_LIMIT, POLL_LIMIT, GAP_MIN, GAP_FETCH_LIMIT, MIN };
