// The caller must supply a non-revealing buffer
// peek and a synchronous reveal that returns the exact disclosed bar.
const sameBar = (a, b) => !!a && !!b &&
  ['timestamp', 'open', 'high', 'low', 'close'].every(k => a[k] === b[k]) && (a.volume ?? 0) === (b.volume ?? 0);

export class PropFirmReplayGate {
  constructor({ controller, source, peek, reveal, revealAfterReload = null, validate = () => true }) {
    if (!controller || !source?.nextBars || typeof peek !== 'function' || typeof reveal !== 'function') throw new TypeError('invalid exam replay gate');
    this.controller = controller; this.source = source; this.peek = peek; this.reveal = reveal;
    this.revealAfterReload = revealAfterReload; this.validate = validate;
    this.busy = false;
  }

  async advance(cursor) {
    const controller = this.controller, sim = controller.sim;
    if (this.busy || controller._advancing || !sim || controller._closing || sim.suspended || sim.exam.status !== 'active' || cursor !== sim.exam.cursor) throw new Error('考试当前不能推进');
    this.busy = true;
    const task = this._advance(cursor, sim);
    controller._advancing = task;
    try { return await task; }
    finally { if (controller._advancing === task) controller._advancing = null; this.busy = false; }
  }

  async _advance(cursor, sim) {
    const controller = this.controller;
    try {
      const [candidate] = await this.source.nextBars(cursor, 1);
      if (!candidate || !Number.isFinite(candidate.timestamp) || candidate.timestamp <= cursor) throw new Error('后续行情不可用');
      // Do not retain a mutable object owned by the data source across awaits.
      const next = Object.freeze({ ...candidate });
      if (controller.sim !== sim || controller._closing || sim.suspended || sim.exam.cursor !== cursor || sim.exam.status !== 'active' || !this.validate()) throw new Error('考试状态已变化');
      if (sim.exam.mode === 'range' && next.timestamp >= sim.exam.endTs) {
        if (!sim.expireAtEnd()) throw new Error('无法结算考试区间');
        sim.suspended = true;
        await controller.writer.flush();
        return { expired: true, timestamp: sim.exam.cursor };
      }
      const buffered = await this.peek();
      if (buffered && !sameBar(next, buffered)) throw new Error('图表缓冲行情与数据源不一致');
      if (!buffered && typeof this.revealAfterReload !== 'function') throw new Error('图表缓冲行情与数据源不一致');
      if (controller.sim !== sim || controller._closing || sim.suspended || sim.exam.cursor !== cursor || sim.exam.status !== 'active' || !this.validate()) throw new Error('考试状态已变化');
      await controller.prepareBar(next);
      let shown;
      if (buffered) {
        const stillBuffered = await this.peek();
        if (!sameBar(next, stillBuffered)) throw new Error('保存期间图表缓冲行情发生变化');
        if (controller.sim !== sim || controller._closing || !controller._pendingReveal || !this.validate()) throw new Error('考试状态已变化');
        shown = this.reveal();
        if (shown && typeof shown.then === 'function') throw new Error('行情揭示必须同步确认');
      } else {
        if (controller.sim !== sim || controller._closing || !controller._pendingReveal || !this.validate()) throw new Error('考试状态已变化');
        shown = await this.revealAfterReload(next);
        if (controller.sim !== sim || controller._closing || !controller._pendingReveal || !this.validate()) throw new Error('考试状态已变化');
      }
      await controller.acknowledgeBar(shown);
      return { expired: false, timestamp: next.timestamp, status: sim.exam.status };
    } catch (error) {
      sim.suspended = true;
      sim.suspendReason ||= `考试回放暂停：${error.message}`;
      throw error;
    }
  }
}
