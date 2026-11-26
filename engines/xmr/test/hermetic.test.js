// Hermeticity guard. The unit suite must not read fees from whatever monerod
// happens to be listening on this machine: a live stagenet node on 38081 lifted
// the minimum buy to ~0.82 XMR and turned small-buy fixtures into refunds, so
// test results depended on whether a container was up. Every Book built here
// must see "no live fee estimate" unless a test injects one on purpose.

import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { MIN_BUY_ATOMIC } from '../server/config.js'

test('the unit suite never takes its minimum buy from a live daemon', async () => {
  const book = new Book(openDb(':memory:'), new SimWallet())
  // Give a reachable daemon every chance to answer and populate the cache.
  await book.daemon.feePerByteAtomic().catch(() => null)
  const q = book.minBuyQuote()
  assert.equal(q.basis, 'floor', `minimum buy came from a live fee estimate (${q.atomic} atomic)`)
  assert.equal(q.atomic, MIN_BUY_ATOMIC)
})
