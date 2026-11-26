// A clock the simulation controls.
//
// Two parts of the REAL engine read wall-clock time: `db.now()` stamps every
// row, and `rewards.streakDays()` decides whether two buys happened on
// consecutive days. A simulation that ran in real time could never produce a
// seven-day streak, so the streak cap would be untestable and the reward
// economics unmeasurable.
//
// Rather than reimplement the streak rule in the simulation — which would prove
// only that the simulation agrees with itself — we move time. `Date.now` is
// replaced for the duration of a run and restored afterwards, so the engine
// runs unmodified and simply believes days are passing.

const REAL_NOW = Date.now

export class VirtualClock {
  /** @param {number} startMs wall-clock instant the simulated world begins at */
  constructor(startMs = REAL_NOW()) {
    this.ms = startMs
    this.installed = false
  }

  install() {
    if (this.installed) return this
    Date.now = () => this.ms
    this.installed = true
    return this
  }

  restore() {
    if (!this.installed) return
    Date.now = REAL_NOW
    this.installed = false
  }

  advanceMs(ms) {
    this.ms += ms
    return this.ms
  }

  /** Monero targets one block every two minutes. */
  advanceBlocks(blocks) {
    return this.advanceMs(blocks * 120_000)
  }

  get dayIndex() {
    return Math.floor(this.ms / 86_400_000)
  }
}

export const realNow = REAL_NOW
