// Symbol exclusivity: a live market owns its ticker, so a successful token
// cannot be vamped by a same-symbol copy launched to siphon its momentum.
//
// This reversed an earlier decision, and the tradeoff is priced rather than
// denied: exclusivity creates a squatting market, where a name costs one
// creation fee to hold. Three bounds keep the squat small, and each has a
// test here: the claim dies with the market, an unpaid claim expires after a
// TTL (otherwise holding a name would be FREE — create, never pay, block the
// ticker forever), and lookalikes are covered so the fold cannot be walked
// around with M0NEROCHAN.

import test from 'node:test'
import assert from 'node:assert/strict'
import { blockingClaim, skeleton } from '../server/symbols.js'
import { openDb } from '../server/db.js'

const TTL = 24 * 60 * 60 * 1000

function seedMarket(db, assetId, symbol, createdAt, status = 'active') {
  db.prepare(
    `INSERT INTO markets (asset_id, name, symbol, symbol_skeleton, network, supply, graduate_at,
       base_price, slope, status, created_at)
     VALUES (?, ?, ?, ?, 4, '301000', '250000', '1000000', '10', ?, ?)`,
  ).run(assetId, `Token ${symbol}`, symbol, skeleton(symbol), status, createdAt)
}

test('a live market holds its symbol', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'chan', 'MONEROCHAN', 1_000)
  const h = blockingClaim(db, 'MONEROCHAN', { ttlMs: TTL })
  assert.equal(h.assetId, 'chan')
})

test('the lookalike is blocked too, or the fold would be decorative', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'chan', 'MONEROCHAN', 1_000)
  const h = blockingClaim(db, 'M0NER0CHAN', { ttlMs: TTL })
  assert.equal(h.assetId, 'chan', 'M0NER0CHAN is MONEROCHAN wearing a mask')
})

test('the claim dies with the market', () => {
  // A refunded escrow, an expired creation: the name comes back. Exclusivity
  // protects a token with momentum, not the memory of one.
  const db = openDb(':memory:')
  seedMarket(db, 'dead1', 'MOON', 1_000, 'refunded')
  seedMarket(db, 'dead2', 'MOON', 2_000, 'expired')
  assert.equal(blockingClaim(db, 'MOON', { ttlMs: TTL }), null)
})

test('an unpaid claim holds only while younger than the TTL', () => {
  // The zero-cost squat: create a market, never pay the fee. Within the TTL
  // it holds (an honest creator needs time to send a payment); after it, the
  // name is free even before the sweep flips the status.
  const db = openDb(':memory:')
  const nowMs = 1_000_000_000
  seedMarket(db, 'unpaid', 'MOON', nowMs - TTL + 60_000, 'awaiting_fee')
  assert.ok(blockingClaim(db, 'MOON', { ttlMs: TTL, nowMs }), 'young unpaid claim holds')

  const db2 = openDb(':memory:')
  seedMarket(db2, 'stale', 'MOON', nowMs - TTL - 60_000, 'awaiting_fee')
  assert.equal(
    blockingClaim(db2, 'MOON', { ttlMs: TTL, nowMs }),
    null,
    'a stale unpaid claim does not hold, even before the sweep runs',
  )
})

test('with several live claimants, the oldest is named, deterministically', () => {
  // Possible where exclusivity was off and later turned on: the private chain
  // is already in this state. Nothing re-ranks on a later read.
  const db = openDb(':memory:')
  seedMarket(db, 'younger', 'SWARM', 2_000)
  seedMarket(db, 'older', 'SWARM', 1_000)
  assert.equal(blockingClaim(db, 'SWARM', { ttlMs: TTL }).assetId, 'older')
})

test('createMarket refuses a held symbol and names the holder', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  seedMarket(db, 'chan', 'MONEROCHAN', Date.now())

  await assert.rejects(
    () => book.createMarket({ name: 'Fake Chan', symbol: 'MONEROCHAN' }),
    (err) => {
      assert.equal(err.status, 409)
      assert.match(err.message, /held by a live market/)
      assert.match(err.message, /chan/, 'the refusal names the holder assetId')
      return true
    },
  )

  // And the lookalike path through the real entry point.
  await assert.rejects(
    () => book.createMarket({ name: 'Fake Chan', symbol: 'M0NER0CHAN' }),
    /lookalike MONEROCHAN/,
  )
})

test('createMarket allows the symbol again after the holder dies', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  seedMarket(db, 'gone', 'MOON', 1_000, 'refunded')
  const created = await book.createMarket({ name: 'Moon Two', symbol: 'MOON' })
  assert.equal(created.symbol, 'MOON')
  // Disclosure still tells the story exclusivity no longer needs to block on.
  assert.equal(created.symbolClashes.length, 1)
  assert.equal(created.symbolClashes[0].assetId, 'gone')
})

test('the sweep expires unpaid markets, and payment is checked before expiry', async () => {
  // The order matters enough to pin: a creator who PAID while the book was
  // down must be settled by the same pass that would otherwise expire them.
  // Expiring first would eat a fee that was already on chain — a fund-loss
  // bug wearing housekeeping clothes.
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)

  const made = await book.createMarket({ name: 'Paid Late', symbol: 'LATE' })
  // Age the market past the TTL, as though the book slept through it.
  db.prepare('UPDATE markets SET created_at = ? WHERE asset_id = ?').run(
    Date.now() - TTL - 60_000,
    made.assetId,
  )
  // The money arrived on chain during the outage.
  const { DEPOSIT_CONFIRMATIONS } = await import('../server/config.js')
  const row0 = book.market(made.assetId)
  wallet.pay(row0.feeAddrIndex, BigInt(made.dueAtomic))
  wallet.mine(DEPOSIT_CONFIRMATIONS)

  const settled = await book.settleCreateFees()
  const row = book.market(made.assetId)
  assert.equal(row.status, 'active', 'paid while aged out: settled, never expired')
  assert.ok(settled.some((s) => s.assetId === made.assetId && s.status === 'active'))

  // And the genuinely unpaid one on the same pass does expire.
  const ghost = await book.createMarket({ name: 'Never Paid', symbol: 'GHOST' })
  db.prepare('UPDATE markets SET created_at = ? WHERE asset_id = ?').run(
    Date.now() - TTL - 60_000,
    ghost.assetId,
  )
  await book.settleCreateFees()
  assert.equal(book.market(ghost.assetId).status, 'expired')
  // Which frees the name for the next honest creator.
  const retaken = await book.createMarket({ name: 'Ghost Two', symbol: 'GHOST' })
  assert.equal(retaken.symbol, 'GHOST')
})
