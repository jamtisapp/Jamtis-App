// Reorg detection and the freeze that follows.
//
// A fill issues bearer notes after three confirmations, and notes cannot be
// clawed back. A reorg deeper than three blocks is therefore the one event
// that can make the book owe real tokens against money that no longer exists.
// Detection is a persisted checkpoint trail; the response is a freeze plus
// re-verification, never a reversal — rewriting our ledger to match a
// rewritten chain would make the book as revisionist as the reorg.

import test from 'node:test'
import assert from 'node:assert/strict'
import { ReorgWatch } from '../server/reorg.js'
import { openDb } from '../server/db.js'

/**
 * A chain we can reorganise on purpose. Heights map to hashes; a reorg
 * replaces hashes from a height upward, exactly like the real thing.
 */
class FakeChain {
  constructor(tip = 100) {
    this.tip = tip
    this.era = 0 // bumped per reorg, so rewritten heights get new hashes
    this.rewrittenFrom = Infinity
  }
  async tipHeight() {
    return this.tip
  }
  async blockHashAt(height) {
    const era = height >= this.rewrittenFrom ? this.era : 0
    return `hash-${height}-era${era}`
  }
  reorg({ from, newTip }) {
    this.era++
    this.rewrittenFrom = Math.min(this.rewrittenFrom, from)
    this.tip = newTip
  }
}

class BlindChain {
  async tipHeight() {
    return null
  }
  async blockHashAt() {
    return null
  }
}

async function grow(watch, chain, blocks) {
  for (let i = 0; i < blocks; i++) {
    chain.tip++
    const incident = await watch.check()
    if (incident) return incident
  }
  return null
}

test('a quiet chain never reports an incident', async () => {
  const db = openDb(':memory:')
  const chain = new FakeChain(100)
  const watch = new ReorgWatch(db, chain)
  assert.equal(await watch.check(), null)
  assert.equal(await grow(watch, chain, 40), null)
  assert.equal(watch.status().checkpoints > 0, true)
})

test('a reorg is detected at its true depth', async () => {
  const db = openDb(':memory:')
  const chain = new FakeChain(100)
  const watch = new ReorgWatch(db, chain)
  await grow(watch, chain, 20) // trail covers 101..120

  // Five blocks are rewritten: deeper than DEPOSIT_CONFIRMATIONS=3, which is
  // exactly the attack the confirmation rule cannot stop.
  chain.reorg({ from: 116, newTip: 121 })
  const incident = await watch.check()
  assert.ok(incident, 'the divergence must be seen on the next pass')
  assert.equal(incident.divergedAt, 116)
  assert.equal(incident.depth, 120 - 116 + 1)
})

test('a shrinking chain is a reorg too, not a curiosity', async () => {
  const db = openDb(':memory:')
  const chain = new FakeChain(100)
  const watch = new ReorgWatch(db, chain)
  await grow(watch, chain, 10) // tip 110
  chain.reorg({ from: 105, newTip: 106 }) // the new chain is SHORTER
  const incident = await watch.check()
  assert.ok(incident)
  assert.equal(incident.divergedAt, 105)
})

test('detection survives a restart, which is when a reorg is easiest to miss', async () => {
  const db = openDb(':memory:') // one handle, two watches: same persisted trail
  const chain = new FakeChain(100)
  const first = new ReorgWatch(db, chain)
  await grow(first, chain, 10)

  // The book goes down; the chain reorganises while nobody watches.
  chain.reorg({ from: 108, newTip: 115 })

  const second = new ReorgWatch(db, chain) // the restarted book
  const incident = await second.check()
  assert.ok(incident, 'the first tick after restart must catch it')
  assert.equal(incident.divergedAt, 108)
})

test('after an incident is handled, the trail heals and does not re-report', async () => {
  const db = openDb(':memory:')
  const chain = new FakeChain(100)
  const watch = new ReorgWatch(db, chain)
  await grow(watch, chain, 10)
  chain.reorg({ from: 105, newTip: 112 })
  assert.ok(await watch.check())
  assert.equal(await watch.check(), null, 'the same reorg must not fire twice')
  assert.equal(await grow(watch, chain, 5), null, 'and the new chain is trusted again')
})

test('a blind daemon is a blind spot, not a reorg', async () => {
  const db = openDb(':memory:')
  const watch = new ReorgWatch(db, new BlindChain())
  assert.equal(await watch.check(), null, 'freezing on daemon restart would train operators to ignore freezes')
})

test('incidents are recorded for the health endpoint', async () => {
  const db = openDb(':memory:')
  const chain = new FakeChain(100)
  const watch = new ReorgWatch(db, chain)
  await grow(watch, chain, 10)
  chain.reorg({ from: 107, newTip: 112 })
  const incident = await watch.check()
  watch.record(incident, 'verified-intact')
  const s = watch.status()
  assert.equal(s.lastIncident.divergedAt, 107)
  assert.equal(s.lastIncident.verdict, 'verified-intact')
})

// ---------- the book's response ----------
//
// The handler is private, so it is driven the way production drives it:
// through tick(), with a reorg watch injected to report a scripted incident.

import crypto from 'node:crypto'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeExitBody, encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function fixture(symbol) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: `T ${symbol}`, symbol })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleCreateFees()
  return { db, wallet, book, assetId: created.assetId }
}

async function buy({ book, wallet, assetId, atomic }) {
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [result] = await book.settleOrders()
  return { ...result, keys, rho }
}

function scriptedIncident(book, incident) {
  const reported = { verdict: null, detail: null }
  let fired = false
  book.reorgWatch = {
    check: async () => (fired ? null : ((fired = true), incident)),
    record: (_i, verdict, detail) => {
      reported.verdict = verdict
      reported.detail = detail
    },
    status: () => ({}),
  }
  return reported
}

test('a reorg that voided a deposit freezes the market; intact neighbours keep running', async () => {
  const { db, wallet, book, assetId } = await fixture('RGT')
  const buyAtomic = 20_000_000_000n
  const bought = await buy({ book, wallet, assetId, atomic: buyAtomic })
  assert.equal(bought.status, 'filled')

  const heightNow = await wallet.height()

  // Void the buyer's deposit the way a reorg does: afterwards, the wallet
  // simply no longer contains the transaction. SimWallet stores payments in
  // an array per subaddress; strike the order's deposit from the record.
  const order = book.orderStatus(bought.orderId)
  const struck = wallet.void?.(order.addressIndex)
  if (!struck) {
    // No helper on SimWallet: point the order at a subaddress that never
    // received anything, which is indistinguishable from a vanished tx.
    const empty = await wallet.createSubaddress('never-funded')
    db.prepare('UPDATE orders SET address_index = ? WHERE id = ?').run(
      empty.addressIndex,
      bought.orderId,
    )
  }

  const reported = scriptedIncident(book, {
    divergedAt: heightNow - DEPOSIT_CONFIRMATIONS - 1,
    oldTip: heightNow + 2,
    newTip: heightNow,
    depth: DEPOSIT_CONFIRMATIONS + 2, // deeper than the confirmation rule
  })
  await book.tick()

  const market = book.market(assetId)
  assert.equal(market.frozen, true, 'the market with the voided deposit is frozen')
  assert.match(market.frozenReason, /voided 1 deposit/)
  assert.equal(reported.verdict, 'deposits-voided')
  assert.match(reported.detail, new RegExp(assetId))
  assert.equal(
    book.decorate(market).frozen,
    true,
    'and it says so on its own token read, not only in health',
  )
})

test('a shallow reorg that kept every deposit unfreezes automatically — no crying wolf', async () => {
  const { wallet, book, assetId } = await fixture('CALM')
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  assert.equal(bought.status, 'filled')
  const heightNow = await wallet.height()

  const reported = scriptedIncident(book, {
    divergedAt: heightNow - 2,
    oldTip: heightNow + 1,
    newTip: heightNow,
    depth: 3,
  })
  await book.tick()

  assert.equal(book.market(assetId).frozen, false, 'deposits verified: trading continues')
  assert.equal(reported.verdict, 'verified-intact')
})

test('a frozen market refuses exits, which is the guard that protects the reserve', async () => {
  const { db, wallet, book, assetId } = await fixture('FRZ')
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  db.prepare("UPDATE markets SET frozen = 1, frozen_reason = 'reorg drill' WHERE asset_id = ?").run(assetId)

  const exitOp = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: bought.unitsOut,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: bought.unitsOut,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-payout',
    }),
    bought.keys.priv,
  )
  await assert.rejects(() => book.submitExit(exitOp), /frozen: reorg drill/)

  // Thaw, and the same note exits normally: freezing never burned it.
  db.prepare("UPDATE markets SET frozen = 0, frozen_reason = '' WHERE asset_id = ?").run(assetId)
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS) // and the deposit is final
  const exit = await book.submitExit(exitOp)
  assert.equal(exit.status, 'paid', 'the freeze delayed the exit, never confiscated it')
})

test('a frozen market refuses new buys', async () => {
  const { db, book, assetId } = await fixture('NOBUY')
  db.prepare("UPDATE markets SET frozen = 1, frozen_reason = 'reorg drill' WHERE asset_id = ?").run(assetId)
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    keys.priv,
  )
  await assert.rejects(() => book.submitOrder(op), /frozen: reorg drill/)
})
