// A lying daemon must not be able to erase or fake the book's memory of the chain.
//
// Red team H3c: one `get_block_count` of 1e15 pruned a 12-checkpoint trail to
// 1, and the honest daemon's next answer read as a reorg 1e15 blocks deep.
// Red team H3d: a constant hash for every height fabricated an incident on
// every tick. Both are replayed here against the real ReorgWatch.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { ReorgWatch, TIP_ADVANCE_SLACK } from '../server/reorg.js'
import { openDb } from '../server/db.js'

const hashOf = (h) => crypto.createHash('sha256').update(`block-${h}`).digest('hex')

/** An honest chain that can be made to lie for one answer at a time. */
class Chain {
  constructor(tip) {
    this.tip = tip
    this.lieTip = null
    this.lieHash = null
  }
  async tipHeight() {
    return this.lieTip ?? this.tip
  }
  async blockHashAt(h) {
    return this.lieHash ?? hashOf(h)
  }
}

function clock(start = 1_700_000_000_000) {
  const c = { t: start, now: () => c.t }
  return c
}

async function trail(watch, chain, blocks) {
  for (let i = 0; i < blocks; i++) {
    chain.tip++
    assert.equal(await watch.check(), null)
  }
}

test('H3c: one absurd tip is refused and does not prune the trail', async () => {
  const db = openDb(':memory:')
  const chain = new Chain(3_000_028)
  const c = clock()
  const watch = new ReorgWatch(db, chain, { now: c.now })
  await trail(watch, chain, 12)
  const before = watch.status()
  assert.equal(before.checkpoints, 12)

  chain.lieTip = 999_999_999_999_999
  assert.equal(await watch.check(), null, 'a lie is a blind spot, not a reorg')
  const during = watch.status()
  assert.equal(during.checkpoints, 12, 'the trail survives the lie')
  assert.equal(during.tipRecorded, before.tipRecorded)
  assert.match(during.lastRefusal.reason, /beyond reach/)

  // The honest daemon returns: no phantom incident, and the trail keeps growing.
  chain.lieTip = null
  assert.equal(await watch.check(), null)
  await trail(watch, chain, 3)
  assert.equal(watch.status().checkpoints, 15)
})

test('H3c: a tip a plausible-looking 10,000 blocks ahead is refused too', async () => {
  const db = openDb(':memory:')
  const chain = new Chain(3_000_000)
  const c = clock()
  const watch = new ReorgWatch(db, chain, { now: c.now })
  await trail(watch, chain, 5)
  chain.lieTip = chain.tip + 10_000
  assert.equal(await watch.check(), null)
  assert.equal(watch.status().checkpoints, 5)
})

test('a tip implausibly far BELOW the trail is refused, not read as a day-deep reorg', async () => {
  const db = openDb(':memory:')
  const chain = new Chain(3_000_000)
  const watch = new ReorgWatch(db, chain, { now: clock().now })
  await trail(watch, chain, 5)
  chain.lieTip = 1
  assert.equal(await watch.check(), null)
  assert.equal(watch.status().checkpoints, 5)
})

test('a book that was down for a week accepts the week of blocks it missed', async () => {
  const db = openDb(':memory:')
  const chain = new Chain(3_000_000)
  const c = clock()
  const watch = new ReorgWatch(db, chain, { now: c.now })
  await trail(watch, chain, 5)
  c.t += 7 * 24 * 3_600_000 // a week: 5040 blocks at the two-minute target
  chain.tip += 5_040
  assert.equal(await watch.check(), null)
  assert.equal(watch.status().tipRecorded, chain.tip, 'the real tip is recorded')
  assert.equal(watch.status().lastRefusal, null)
})

test('a burst of mining inside the slack is accepted at once', async () => {
  const db = openDb(':memory:')
  const chain = new Chain(100)
  const watch = new ReorgWatch(db, chain, { now: clock().now })
  await trail(watch, chain, 3)
  chain.tip += TIP_ADVANCE_SLACK
  assert.equal(await watch.check(), null)
  assert.equal(watch.status().tipRecorded, chain.tip)
})

test('H3d: a constant hash for every height is refused, not reported as a reorg', async () => {
  const db = openDb(':memory:')
  const chain = new Chain(3_000_000)
  const watch = new ReorgWatch(db, chain, { now: clock().now })
  await trail(watch, chain, 10)

  chain.lieHash = 'ab'.repeat(32) // a well-formed 64-hex hash, the same everywhere
  assert.equal(await watch.check(), null, 'no fabricated incident')
  assert.match(watch.status().lastRefusal.reason, /one hash for two heights/)
  assert.equal(watch.status().checkpoints, 10, 'and the trail is untouched')

  chain.lieHash = null
  assert.equal(await watch.check(), null, 'honest again: nothing to report')
})

test('a genuine reorg is still detected with the guards in place', async () => {
  const db = openDb(':memory:')
  const chain = new Chain(3_000_000)
  const watch = new ReorgWatch(db, chain, { now: clock().now })
  await trail(watch, chain, 20) // 3_000_001 .. 3_000_020
  const honest = chain.blockHashAt.bind(chain)
  chain.blockHashAt = async (h) => (h >= 3_000_016 ? hashOf(`fork-${h}`) : honest(h))
  chain.tip = 3_000_021
  const incident = await watch.check()
  assert.ok(incident)
  assert.equal(incident.divergedAt, 3_000_016)
  assert.equal(incident.depth, 5)
})
