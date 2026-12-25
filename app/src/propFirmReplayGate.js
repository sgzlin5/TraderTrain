import { t as tr } from './i18n.js';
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
    if (this.busy || controller._advancing || !sim || controller._closing || sim.suspended || sim.exam.status !== 'active' || cursor !== sim.exam.cursor) throw new Error(tr('pfCtrl.err.cannotAdvance'));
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
      if (!candidate || !Number.isFinite(candidate.timestamp) || candidate.timestamp <= cursor) throw new Error(tr('pfGate.err.noNext'));
      // Do not retain a mutable object owned by the data source across awaits.
      const next = Object.freeze({ ...candidate });
      if (controller.sim !== sim || controller._closing || sim.suspended || sim.exam.cursor !== cursor || sim.exam.status !== 'active' || !this.validate()) throw new Error(tr('pfGate.err.stateChanged'));
      if (sim.exam.mode === 'range' && next.timestamp >= sim.exam.endTs) {
        if (!sim.expireAtEnd()) throw new Error(tr('pfGate.err.expireFailed'));
        sim.suspended = true;
        await controller.writer.flush();
        return { expired: true, timestamp: sim.exam.cursor };
      }
      const buffered = await this.peek();
      if (buffered && !sameBar(next, buffered)) throw new Error(tr('pfGate.err.bufferMismatch'));
      if (!buffered && typeof this.revealAfterReload !== 'function') throw new Error(tr('pfGate.err.bufferMismatch'));
      if (controller.sim !== sim || controller._closing || sim.suspended || sim.exam.cursor !== cursor || sim.exam.status !== 'active' || !this.validate()) throw new Error(tr('pfGate.err.stateChanged'));
      await controller.prepareBar(next);
      let shown;
      if (buffered) {
        const stillBuffered = await this.peek();
        if (!sameBar(next, stillBuffered)) throw new Error(tr('pfGate.err.bufferChanged'));
        if (controller.sim !== sim || controller._closing || !controller._pendingReveal || !this.validate()) throw new Error(tr('pfGate.err.stateChanged'));
        shown = this.reveal();
        if (shown && typeof shown.then === 'function') throw new Error(tr('pfGate.err.asyncReveal'));
      } else {
        if (controller.sim !== sim || controller._closing || !controller._pendingReveal || !this.validate()) throw new Error(tr('pfGate.err.stateChanged'));
        shown = await this.revealAfterReload(next);
        if (controller.sim !== sim || controller._closing || !controller._pendingReveal || !this.validate()) throw new Error(tr('pfGate.err.stateChanged'));
      }
      await controller.acknowledgeBar(shown);
      return { expired: false, timestamp: next.timestamp, status: sim.exam.status };
    } catch (error) {
      sim.suspended = true;
      sim.suspendReason ||= tr('pfGate.err.paused', { error: error.message });
      throw error;
    }
  }
}
