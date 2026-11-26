// A1, the reorg double-spend (tasks/reorg-doublespend.md).
//
// The attack: deposit, let it fill at a few confirmations, exit at once and be
// paid from OLDER unlocked funds, then reorganise the deposit away. The
// attacker keeps both; honest holders are short. Monero mainnet saw 6- and
// 9-block reorgs in August 2025. The defence: a note may be SOLD only once the
// deposit that minted it is EXIT_FINALITY_CONFIRMATIONS deep, read live from
// the wallet at exit time.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { VERIFY_WINDOW } from '../server/reorg.js'
import { encodeClaimBody, encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import {
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  MAINNET_MIN_CONFIRMATIONS,
  NETWORK_BYTE,
  validateConfirmations,
} from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function launch(options = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({
    name: 'Final',
    symbol: `F${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ...options,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, assetId: created.assetId }
}

async function placeAndPay(book, wallet, assetId, atomic, keys = keypair(), maxPricePerUnit = NO_PRICE_CAP) {
  const rho = crypto.randomBytes(32)
  const placed = await book.submitOrder(
    signOp(
      encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo: 'SIM-refund' }),
      keys.priv,
    ),
  )
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, atomic)
  return { keys, rho, placed, order }
}

function exitOp(assetId, keys, rho, units) {
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: units,
      ownerPk: keys.pub,
      rho,
      unitsToSell: units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(rho, keys.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-attacker',
    }),
    keys.priv,
  )
}

const paidTo = (wallet, address) => wallet.sent.filter((s) => s.address === address).length

test('defaults: fill at 10 confirmations, sell at 15, both beyond the 9-block reorgs of 2025', () => {
  assert.ok(DEPOSIT_CONFIRMATIONS >= 10, `deposit confirmations ${DEPOSIT_CONFIRMATIONS}`)
  assert.ok(EXIT_FINALITY_CONFIRMATIONS >= 15, `exit finality ${EXIT_FINALITY_CONFIRMATIONS}`)
  assert.ok(VERIFY_WINDOW >= EXIT_FINALITY_CONFIRMATIONS, 'the reorg watch looks at least as deep as the hold')
})

test('the order quote says when the note becomes sellable', async () => {
  const { book, wallet, assetId } = await launch()
  const { placed } = await placeAndPay(book, wallet, assetId, 20_000_000_000n)
  assert.equal(placed.sellableAfterConfirmations, EXIT_FINALITY_CONFIRMATIONS)
})

test('an exit is refused below finality and allowed at it, with the wait stated', async () => {
  const { book, wallet, assetId } = await launch()
  const b = await placeAndPay(book, wallet, assetId, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()
  assert.equal(filled.status, 'filled')

  // The attack window: filled, sellable on the old rules, not yet final.
  const op = exitOp(assetId, b.keys, b.rho, filled.unitsOut)
  await assert.rejects(book.submitExit(op), (err) => {
    assert.equal(err.status, 409)
    assert.match(err.message, new RegExp(`${EXIT_FINALITY_CONFIRMATIONS} confirmations`))
    assert.match(err.message, /more block/)
    return true
  })
  assert.equal(paidTo(wallet, 'SIM-attacker'), 0, 'nothing paid')
  assert.equal(book.notesOf(hex(b.keys.pub))[0].spent, false, 'and the note is untouched')

  // One block short is still refused...
  const [deposit] = await wallet.incomingFor(b.order.addressIndex)
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - deposit.confirmations - 1)
  await assert.rejects(book.submitExit(op), /1 more block/)
  // ...and at finality it sells normally.
  wallet.mine(1)
  const exit = await book.submitExit(op)
  assert.equal(exit.status, 'paid')
  assert.equal(paidTo(wallet, 'SIM-attacker'), 1)
})

test('a deposit that vanished (reorganised away) can never be sold, however long you wait', async () => {
  const { book, wallet, assetId } = await launch()
  const b = await placeAndPay(book, wallet, assetId, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()
  // The reorg: the deposit is no longer in the wallet's view of the chain.
  wallet.incoming.delete(b.order.addressIndex)
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS * 2)
  await assert.rejects(book.submitExit(exitOp(assetId, b.keys, b.rho, filled.unitsOut)), /no longer on chain/)
  assert.equal(paidTo(wallet, 'SIM-attacker'), 0)
})

test('the hold reads confirmations live from the wallet, not from the stored order', async () => {
  const { book, wallet, assetId, db } = await launch()
  const b = await placeAndPay(book, wallet, assetId, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()
  // A stored record claiming plenty of confirmations changes nothing.
  db.prepare('UPDATE orders SET confirmations = 999 WHERE id = ?').run(b.placed.orderId)
  await assert.rejects(book.submitExit(exitOp(assetId, b.keys, b.rho, filled.unitsOut)), /becomes sellable/)
})

test('a sealed-bid note is held the same way', async () => {
  // The A8 floor: a sealed window is at least SEALED_MIN_WINDOW_BLOCKS, and a
  // sealed bid must carry a price limit (here a generous one).
  const { book, wallet, assetId } = await launch({ modes: { fill: 'sealed' }, sealed: { windowBlocks: 5 } })
  const b = await placeAndPay(book, wallet, assetId, 20_000_000_000n, keypair(), 10n ** 15n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick() // locks the bid
  await book.tick() // window closed: clears
  const note = book.notesOf(hex(b.keys.pub))[0]
  assert.ok(note, 'the bid cleared into a note')
  await assert.rejects(book.submitExit(exitOp(assetId, b.keys, b.rho, note.units)), /becomes sellable/)
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const exit = await book.submitExit(exitOp(assetId, b.keys, b.rho, note.units))
  assert.equal(exit.status, 'paid')
})

test('an escrow note that succeeded is held the same way', async () => {
  const { book, wallet, assetId } = await launch({
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: 7_000n, deadlineBlocks: 500 }, // above the M8 floor of five minimum buys (6,150 units at the 10 XMR defaults), below what 0.02 XMR buys
  })
  const b = await placeAndPay(book, wallet, assetId, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick() // fills
  await book.tick() // goal reached: escrow released
  assert.equal(book.market(assetId).outcome, 'succeeded')
  const note = book.notesOf(hex(b.keys.pub))[0]
  await assert.rejects(book.submitExit(exitOp(assetId, b.keys, b.rho, note.units)), /becomes sellable/)
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  assert.equal((await book.submitExit(exitOp(assetId, b.keys, b.rho, note.units))).status, 'paid')
})

test('dividends from deposits that are not yet final are held back from every claim', async () => {
  const { book, wallet, assetId } = await launch({
    fees: { totalBuyBps: 500, splits: { creator: 5000, rewards: 5000 } },
    identity: { creator: { pubkey: 'c1'.repeat(32) } },
  })
  const holder = await placeAndPay(book, wallet, assetId, 300_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  // Holder rewards from a buy go to the holders before it, so the holder's
  // own buy pays it nothing; a second buyer's fee is what it earns first.
  await placeAndPay(book, wallet, assetId, 300_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS) // both earlier buys, and their fees, are final
  const ownerPk = hex(holder.keys.pub)
  const finalShare = book.dividends.claimable(assetId, ownerPk)

  // The attack: a fresh big deposit generates a fee, the holder claims their
  // share of it at once, then the deposit is reorganised away.
  await placeAndPay(book, wallet, assetId, 3_000_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  const withFresh = book.dividends.claimable(assetId, ownerPk)
  assert.ok(withFresh > finalShare, 'the fresh fee did accrue to the holder')

  const claim = () =>
    signOp(
      encodeClaimBody({ assetId: unhex(assetId), ownerPk: holder.keys.pub, nonce: crypto.randomBytes(32), minProceeds: 1n, notAfterHeight: BigInt(wallet.blockHeight + 500), payoutTo: 'SIM-div' }),
      holder.keys.priv,
    )
  const paid = await book.submitClaim(claim())
  assert.ok(paid.amountAtomic <= finalShare, `paid ${paid.amountAtomic}, at most the final ${finalShare}`)
  assert.ok(paid.amountAtomic > 0n, 'and the final part is NOT starved by the fresh deposit')
  assert.ok(book.dividends.claimable(assetId, ownerPk) >= withFresh - finalShare, 'the rest is held, not forfeited')

  // Once the fresh deposit is final, the held part is claimable.
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const later = await book.submitClaim(claim())
  assert.ok(later.amountAtomic > 0n)
  assert.equal(paid.amountAtomic + later.amountAtomic, withFresh)
})

// Found by tools/reorg-attack.mjs on chain: the reorg was detected, but the
// wallet had not yet refreshed, still showed the vanished deposit, and the
// market was declared intact. The handler must refresh before it verifies.
function scripted(book, incident) {
  let fired = false
  const seen = {}
  book.reorgWatch = {
    check: async () => (fired ? null : ((fired = true), incident)),
    record: (_i, verdict) => (seen.verdict = verdict),
    status: () => ({}),
  }
  return seen
}

test('after a reorg the wallet is refreshed BEFORE deposits are re-verified', async () => {
  const { book, wallet, assetId } = await launch()
  const b = await placeAndPay(book, wallet, assetId, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  const tip = await wallet.height()
  // A stale wallet: the deposit only disappears once it refreshes.
  wallet.refresh = async () => wallet.incoming.delete(b.order.addressIndex)
  const seen = scripted(book, { divergedAt: tip - 2, oldTip: tip, newTip: tip + 1, depth: 3 })
  await book.tick()
  assert.equal(seen.verdict, 'deposits-voided')
  assert.equal(book.market(assetId).frozen, true)
})

test('if the wallet cannot refresh after a reorg, the market stays frozen', async () => {
  const { book, wallet, assetId } = await launch()
  await placeAndPay(book, wallet, assetId, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  const tip = await wallet.height()
  wallet.refresh = async () => {
    throw new Error('wallet unreachable')
  }
  scripted(book, { divergedAt: tip - 2, oldTip: tip, newTip: tip + 1, depth: 3 })
  await book.tick()
  const m = book.market(assetId)
  assert.equal(m.frozen, true, 'unverified is not intact')
  assert.match(m.frozenReason, /could not be refreshed/)
})

test('config: mainnet refuses to start below 10 confirmations', () => {
  assert.throws(
    () => validateConfirmations({ network: 'mainnet', deposit: 3, exitFinality: 15 }),
    /refusing to start on mainnet/,
  )
  assert.throws(
    () => validateConfirmations({ network: 'mainnet', deposit: 10, exitFinality: 9 }),
    /refusing to start on mainnet|at least/,
  )
  assert.throws(() => validateConfirmations({ network: 'regtest', deposit: 10, exitFinality: 5 }), /at least/)
  assert.throws(() => validateConfirmations({ network: 'regtest', deposit: Number.NaN, exitFinality: 15 }), /whole number/)
  validateConfirmations({ network: 'mainnet', deposit: MAINNET_MIN_CONFIRMATIONS, exitFinality: 15 })
  validateConfirmations({ network: 'regtest', deposit: 3, exitFinality: 15 }) // a private chain may go lower
})

test('config: the process really does refuse to load on mainnet with 3 confirmations', () => {
  const run = (env) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server/config.js')"], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    })
  const bad = run({ XMRPAD_NETWORK: 'mainnet', XMRPAD_CONFIRMATIONS: '3' })
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /refusing to start on mainnet/)
  const good = run({ XMRPAD_NETWORK: 'mainnet', XMRPAD_CONFIRMATIONS: '10' })
  assert.equal(good.status, 0, good.stderr)
})
