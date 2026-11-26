// Ordering, for the places where JavaScript's single thread is not enough.
//
// Nothing here runs in parallel, but everything here interleaves. A handler
// that reads a row, awaits anything at all, and then writes a value derived
// from what it read is a lost update waiting to happen: a second request runs
// in the gap, reads the same row, and the two writes overwrite each other.
//
// That is not theoretical. A hundred-buyer drill on a private chain showed ten
// concurrent exits paying out 1.7x the reserve they were drawing on, because
// each one computed the next reserve from a figure that was already stale by
// the time it was written.
//
// Two tools fix it:
//
//   withLock   run a critical section to completion before the next caller
//              with the same key starts. Keyed, so two different markets never
//              wait on each other.
//   Semaphore  let a bounded number of things happen at once. Used in front of
//              monero-wallet-rpc, which refuses connections past roughly two
//              dozen and cannot be configured out of it.

const chains = new Map()

/**
 * Serialise `fn` against every other call sharing `key`.
 *
 * Keep the section as small as the invariant allows: it should cover the read,
 * the decision and the write, and nothing slow that does not affect them.
 */
export function withLock(key, fn) {
  const previous = chains.get(key) ?? Promise.resolve()
  // The chain must not break on failure, or one rejected section would release
  // every later caller at once.
  const next = previous.then(fn, fn)
  // The tail is a separate, always-settled promise. The caller owns `next` and
  // its rejection; attaching anything else to it would turn a handled failure
  // into an unhandled one.
  const tail = next.then(
    () => {},
    () => {},
  )
  chains.set(key, tail)
  // Forget the key once nothing is queued behind it, so a long-lived process
  // does not keep one promise per market forever.
  tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key)
  })
  return next
}

/** How many locks are currently held. Exposed for tests and diagnostics. */
export const lockCount = () => chains.size

export class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, Number(limit) || 1)
    this.active = 0
    this.queue = []
    /** High-water mark of waiters, so backpressure is visible rather than silent. */
    this.maxQueued = 0
  }

  async run(fn) {
    if (this.active >= this.limit) {
      await new Promise((resolve) => {
        this.queue.push(resolve)
        this.maxQueued = Math.max(this.maxQueued, this.queue.length)
      })
    }
    this.active++
    try {
      return await fn()
    } finally {
      this.active--
      const next = this.queue.shift()
      if (next) next()
    }
  }
}
