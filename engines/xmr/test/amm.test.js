// Liquidity providers on the post-graduation pool: the maths on its own, then
// the whole deposit -> shares -> withdrawal loop against the simulated wallet.
// Written as "what must never happen": dilution, double withdrawal, taking the
// locked depth, paying out before a deposit is final, and money appearing or
// vanishing.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book, lpChangeRho } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { addTwoSided, addZap, initialShares, isqrt, removeShares, LOCKED_OWNER } from '../server/amm.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { verifyProof } from '../server/receipts.js'
import {
  decodeOp,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor, lpSpendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

// ---------------------------------------------------------------- maths

test('isqrt is exact on squares, neighbours and huge values', () => {
  for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 99n, 100n, 101n]) {
    const r = isqrt(n)
    assert.ok(r * r <= n && (r + 1n) * (r + 1n) > n, `isqrt(${n}) = ${r}`)
  }
  const big = 123_456_789_012_345_678_901_234_567_890n
  const r = isqrt(big)
  assert.ok(r * r <= big && (r + 1n) * (r + 1n) > big)
})

test('a two-sided deposit never dilutes existing shares', () => {
  const x = 10n * XMR
  const y = 50_000n
  const S = initialShares({ reserveAtomic: x, poolUnits: y })
  for (const [a, u] of [
    [XMR, 5_000n],
    [XMR, 1n],
    [1n, 5_000n],
    [3n * XMR + 7n, 13_331n],
  ]) {
    let q
    try {
      q = addTwoSided({ reserveAtomic: x, poolUnits: y, totalShares: S, atomicIn: a, unitsIn: u })
    } catch {
      continue
    }
    // Value per share, both sides, must not fall: (x'/S' >= x/S) and (y'/S' >= y/S).
    assert.ok(q.nextReserveAtomic * S >= x * q.nextTotalShares, 'XMR per share fell')
    assert.ok(q.nextPoolUnits * S >= y * q.nextTotalShares, 'units per share fell')
    assert.equal(q.usedAtomic + q.refundAtomic, a)
    assert.equal(q.usedUnits + q.changeUnits, u)
    assert.ok(q.usedAtomic <= a && q.usedUnits <= u)
  }
})

test('an XMR-only deposit swaps the right share and leaves only rounding behind', () => {
  const x = 10n * XMR
  const y = 50_000n
  const S = initialShares({ reserveAtomic: x, poolUnits: y })
  const a = XMR
  const q = addZap({ reserveAtomic: x, poolUnits: y, totalShares: S, atomicIn: a })
  assert.ok(q.swap.unitsOut > 0n)
  assert.ok(q.shares > 0n)
  // Everything in is accounted for: swap spend + pool side + refund.
  assert.equal(q.swap.spentAtomic + q.usedAtomic + q.refundAtomic, a)
  // Leftovers are rounding, not a meaningful slice of the deposit: under one
  // unit's worth of XMR, and at most one unit of change.
  const unitPrice = q.nextReserveAtomic / q.nextPoolUnits
  assert.ok(q.refundAtomic <= unitPrice * 2n, `refund ${q.refundAtomic} vs unit ${unitPrice}`)
  assert.ok(q.changeUnits <= 1n, `change ${q.changeUnits}`)
})

test('the locked depth can never be withdrawn', () => {
  const S = 1_000n
  assert.throws(() => removeShares({ reserveAtomic: XMR, poolUnits: 10n, totalShares: S, shares: S }), /locked depth/)
})

// ---------------------------------------------------------------- codec

test('LP ops round-trip, and refuse missing expiry or a zero withdrawal', () => {
  const k = keypair()
  const add = signOp(
    encodeLpAddBody({
      assetId: crypto.randomBytes(32),
      ownerPk: k.pub,
      lpRho: crypto.randomBytes(32),
      minShares: 7n,
      notAfterHeight: 99n,
      refundTo: 'SIM-x',
    }),
    k.priv,
  )
  const d = decodeOp(add, NETWORK_BYTE)
  assert.equal(d.fields.minShares, 7n)
  assert.equal(d.fields.noteValue, 0n)
  assert.equal(d.fields.refundTo, 'SIM-x')
  assert.throws(() => encodeLpAddBody({ minShares: ANY_FLOOR, assetId: new Uint8Array(32), ownerPk: k.pub, lpRho: new Uint8Array(32), refundTo: '' }), /expiry/)

  const rm = signOp(
    encodeLpRemoveBody({
      minUnits: ANY_FLOOR,
      minAtomic: ANY_FLOOR,
      assetId: crypto.randomBytes(32),
      ownerPk: k.pub,
      lpRho: crypto.randomBytes(32),
      shares: 5n,
      newRho: crypto.randomBytes(32),
      zapOut: true,
      notAfterHeight: 1n,
      payoutTo: 'SIM-y',
    }),
    k.priv,
  )
  const r = decodeOp(rm, NETWORK_BYTE)
  assert.equal(r.fields.shares, 5n)
  assert.equal(r.fields.zapOut, true)
  assert.equal(r.fields.payoutTo, 'SIM-y')
  assert.throws(
    () =>
      encodeLpRemoveBody({ minUnits: ANY_FLOOR, minAtomic: ANY_FLOOR, assetId: new Uint8Array(32), ownerPk: k.pub, lpRho: new Uint8Array(32), shares: 0n, newRho: new Uint8Array(32), notAfterHeight: 1n, payoutTo: 'a' }),
    /at least one share/,
  )
})

// ---------------------------------------------------------------- the book

async function poolMarket() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const seed = 2n * XMR
  const created = await book.createMarket({ name: 'Pooled', symbol: 'POOL', modes: { venue: 'pool' }, seedAtomic: seed })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  const market = book.market(created.assetId)
  assert.equal(market.status, 'active', 'the pool launch must activate')
  assert.equal(market.graduated, true)
  return { db, wallet, book, assetId: created.assetId }
}

async function buy({ book, wallet, assetId, atomic, keys = keypair() }) {
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-buyer-refund' }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const note = book.notesOf(hex(keys.pub)).find((n) => n.rho === hex(rho))
  return { keys, rho, note }
}

async function deposit({ book, wallet, assetId, keys = keypair(), atomic, note = null, noteRho = null, minShares = ANY_FLOOR }) {
  const lpRho = crypto.randomBytes(32)
  const height = await wallet.height()
  const op = signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      lpRho,
      noteRho,
      noteValue: note ? note.units : 0n,
      spendMarker: note ? spendMarkerFor(noteRho, keys.pub) : null,
      minShares,
      notAfterHeight: BigInt(height + 100),
      refundTo: 'SIM-lp-refund',
    }),
    keys.priv,
  )
  const placed = await book.submitLpAdd(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const touched = await book.settleOrders()
  const result = touched.find((t) => t.orderId === placed.orderId)
  return { keys, lpRho, placed, result }
}

function withdrawOp({ assetId, keys, lpRho, shares, zapOut = false, height, newRho = crypto.randomBytes(32), minAtomic = ANY_FLOOR }) {
  return {
    newRho,
    op: signOp(
      encodeLpRemoveBody({
        minUnits: ANY_FLOOR,
        assetId: unhex(assetId),
        ownerPk: keys.pub,
        lpRho,
        shares,
        newRho,
        minAtomic,
        zapOut,
        notAfterHeight: BigInt(height + 100),
        payoutTo: 'SIM-lp-payout',
      }),
      keys.priv,
    ),
  }
}

/** Every atomic unit the wallet holds is the pool's, the operator's, or owed. */
async function assertConserved(book, wallet, assetId, label, { networkFeesHeld = 0n } = {}) {
  const info = await wallet.info()
  const m = book.market(assetId)
  const owed = book.liabilitiesAtomic() - m.reserveAtomic
  // `networkFeesHeld`: a refund deducts the live exit fee to pay the network
  // (red team H1). The simulated wallet's network fee is 0, so that deduction
  // stays in the wallet unrecorded; on a real chain it leaves as the tx fee.
  const accounted = m.reserveAtomic + m.feesAtomic + m.residueAtomic + m.escrowAtomic + owed + networkFeesHeld
  assert.equal(info.balanceAtomic, accounted, `${label}: wallet ${info.balanceAtomic} vs ledger ${accounted}`)
}

test('the pool reports its locked depth before any provider exists', async () => {
  const { book, assetId } = await poolMarket()
  const pool = book.pool(assetId)
  assert.equal(pool.open, true)
  assert.equal(pool.acceptingLiquidity, true)
  assert.ok(pool.totalShares > 0n)
  assert.equal(pool.lockedShares, pool.totalShares)
  assert.equal(pool.providers, 0)
})

test('XMR-only deposit mints shares, moves the pool, and withdraws both sides', async () => {
  const { book, wallet, assetId } = await poolMarket()
  await assertConserved(book, wallet, assetId, 'start')
  const before = book.market(assetId)

  const { keys, lpRho, result } = await deposit({ book, wallet, assetId, atomic: XMR / 2n })
  assert.equal(result.status, 'filled')
  assert.ok(result.shares > 0n)
  await assertConserved(book, wallet, assetId, 'after zap deposit')

  const after = book.market(assetId)
  assert.ok(after.reserveAtomic > before.reserveAtomic)
  assert.ok(after.lpShares > 0n)
  const [pos] = book.lpPositionsOf(hex(keys.pub))
  assert.equal(pos.shares, result.shares)
  assert.ok(pos.shareOfPoolBps > 0n)
  assert.equal(book.pool(assetId).providers, 1)

  // The position is owed money, so it is a leaf of the liability root and
  // appears in a recovery manifest; the locked depth is not.
  const leaves = book.receipts.outstandingNotes()
  const leaf = leaves.find((n) => n.rho === `lp:${hex(lpRho)}`)
  assert.ok(leaf && BigInt(leaf.units) > 0n, 'the LP position has a liability leaf')
  assert.ok(!leaves.some((n) => n.ownerPk === LOCKED_OWNER))

  // Not withdrawable until the deposit is final.
  const early = withdrawOp({ assetId, keys, lpRho, shares: result.shares, height: await wallet.height() })
  await assert.rejects(() => book.submitLpRemove(early.op), /confirmations/)

  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const w = withdrawOp({ assetId, keys, lpRho, shares: result.shares, height: await wallet.height() })
  const out = await book.submitLpRemove(w.op)
  assert.equal(out.status, 'paid')
  assert.ok(out.payoutAtomic > 0n)
  assert.ok(out.noteUnits > 0n, 'the unit side comes back as a note')
  const minted = book.notesOf(hex(keys.pub)).find((n) => n.rho === hex(w.newRho))
  assert.equal(minted.units, out.noteUnits)
  assert.equal(book.lpPositionsOf(hex(keys.pub)).length, 0)
  await assertConserved(book, wallet, assetId, 'after withdrawal')

  // Replay of the same signed withdrawal is worthless.
  await assert.rejects(() => book.submitLpRemove(w.op), /already|holds 0/)

  // And the minted note sells like any other.
  const m = book.market(assetId)
  assert.ok(m.lpShares > 0n && m.reserveAtomic > 0n)
})

test('a provider earns the liquidity fee from trades made against their shares', async () => {
  const { book, wallet, assetId } = await poolMarket()
  const { keys, lpRho, result } = await deposit({ book, wallet, assetId, atomic: 2n * XMR })
  const m0 = book.market(assetId)
  const value0 = (result.shares * m0.reserveAtomic) / m0.lpShares
  const units0 = (result.shares * m0.poolUnits) / m0.lpShares
  // k per share, the quantity fees grow and swaps alone cannot shrink.
  const k0 = m0.reserveAtomic * m0.poolUnits

  // Round trips by traders: buy then sell back.
  for (let i = 0; i < 3; i++) {
    const b = await buy({ book, wallet, assetId, atomic: XMR / 4n })
    const height = await wallet.height()
    const { encodeExitBody } = await import('../shared/ops-codec.js')
    const exit = signOp(
      encodeExitBody({
        assetId: unhex(assetId),
        value: b.note.units,
        ownerPk: b.keys.pub,
        rho: b.rho,
        unitsToSell: b.note.units,
        minProceeds: ANY_FLOOR,
        spendMarker: spendMarkerFor(b.rho, b.keys.pub),
        notAfterHeight: BigInt(height + 50),
        payoutTo: 'SIM-trader',
      }),
      b.keys.priv,
    )
    await book.submitExit(exit)
  }
  const m1 = book.market(assetId)
  assert.ok(m1.reserveAtomic * m1.poolUnits > k0, 'the pool must be deeper after fee-paying round trips')
  assert.equal(m1.lpShares, m0.lpShares, 'trades mint no shares')
  const value1 = (result.shares * m1.reserveAtomic) / m1.lpShares
  const units1 = (result.shares * m1.poolUnits) / m1.lpShares
  // Price is back near where it started, so both legs should be at least as large.
  assert.ok(value1 * units1 > value0 * units0, 'the position must be worth more after fees')
  await assertConserved(book, wallet, assetId, 'after trades')

  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const w = withdrawOp({ assetId, keys, lpRho, shares: result.shares, zapOut: true, height: await wallet.height() })
  const out = await book.submitLpRemove(w.op)
  assert.equal(out.status, 'paid')
  assert.equal(out.noteUnits, 0n, 'zap-out pays everything in XMR')
  await assertConserved(book, wallet, assetId, 'after zap-out')
})

test('a two-sided deposit spends the note and returns whatever the ratio did not need', async () => {
  const { book, wallet, assetId } = await poolMarket()
  const keys = keypair()
  const held = await buy({ book, wallet, assetId, atomic: XMR / 2n, keys })
  assert.ok(held.note.units > 0n)

  // Send twice the XMR the note pairs with, so XMR is the excess side.
  const m = book.market(assetId)
  const pair = (held.note.units * m.reserveAtomic) / m.poolUnits
  const { result, lpRho } = await deposit({
    book,
    wallet,
    assetId,
    keys,
    atomic: pair * 2n,
    note: held.note,
    noteRho: held.rho,
  })
  assert.equal(result.status, 'filled', result.reason ?? '')
  const spent = book.notesOf(hex(keys.pub)).find((n) => n.rho === hex(held.rho))
  assert.equal(spent.spent, true, 'the deposited note is spent')
  assert.ok(result.usedAtomic < pair * 2n, 'the XMR side is not fully consumed')
  assert.ok(wallet.sent.some((s) => s.address === 'SIM-lp-refund'), 'the XMR excess is returned')
  await assertConserved(book, wallet, assetId, 'after two-sided deposit')

  // A deposit naming the same spent note again is refused at submission.
  await assert.rejects(
    () => deposit({ book, wallet, assetId, keys, atomic: pair, note: held.note, noteRho: held.rho }),
    /already spent/,
  )
  // Change note, if any, carries the derived identifier the browser expects.
  const change = book.notesOf(hex(keys.pub)).find((n) => n.rho === lpChangeRho(hex(lpRho)))
  if (change) assert.ok(change.units > 0n)
})

test('a deposit below its share floor is refunded, not filled', async () => {
  const { book, wallet, assetId } = await poolMarket()
  const { result } = await deposit({ book, wallet, assetId, atomic: XMR / 10n, minShares: 10n ** 18n })
  assert.equal(result.status, 'refunded')
  assert.equal(book.market(assetId).lpShares, 0n, 'nothing was minted, not even the locked ledger')
  await assertConserved(book, wallet, assetId, 'after refund', { networkFeesHeld: book.exitFeeQuote().atomic })
})

test('nobody can withdraw more shares than a position holds, or someone else’s', async () => {
  const { book, wallet, assetId } = await poolMarket()
  const { keys, lpRho, result } = await deposit({ book, wallet, assetId, atomic: XMR / 2n })
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const height = await wallet.height()
  await assert.rejects(
    () => book.submitLpRemove(withdrawOp({ assetId, keys, lpRho, shares: result.shares + 1n, height }).op),
    /holds/,
  )
  const thief = keypair()
  await assert.rejects(
    () => book.submitLpRemove(withdrawOp({ assetId, keys: thief, lpRho, shares: 1n, height }).op),
    /no liquidity position/,
  )
  // The locked owner is not a key and cannot be named.
  assert.equal(book.lpPositionsOf(LOCKED_OWNER).length, 1)
})

test('a recovery manifest pays providers too, and still fits inside the reserve', async () => {
  const { book, wallet, assetId } = await poolMarket()
  const { keys, lpRho, result } = await deposit({ book, wallet, assetId, atomic: XMR / 2n })
  const m = book.market(assetId)
  const manifest = buildManifest({
    network: 'stagenet',
    operatorPk: book.receipts.operatorPk,
    markets: [book.decorate(m)],
    notes: book.receipts.outstandingNotes(),
    addresses: new Map([[`${hex(keys.pub)}:${hex(lpRho)}`, 'SIM-lp-refund']]),
    height: await wallet.height(),
  })
  const asset = manifest.assets[0]
  assert.equal(asset.providers.length, 1, 'the provider is listed')
  const p = asset.providers[0]
  assert.equal(p.lpRho, hex(lpRho))
  // Its slice of the pool's XMR, plus its slice of the pool's units paid
  // pro-rata from the rest like any note (docs/recovery.md).
  assert.equal(BigInt(p.poolAtomic), (BigInt(p.units) * m.reserveAtomic) / (2n * m.poolUnits))
  assert.equal(BigInt(p.atomicOut), BigInt(p.poolAtomic) + BigInt(p.heldShareAtomic))
  assert.equal(p.payoutAddress, 'SIM-lp-refund')
  const signed = signManifest(manifest, book.receipts.key)
  const check = verifyManifest(signed)
  assert.deepEqual(check.problems, [], 'a signed manifest with providers verifies')
  const paid = BigInt(asset.distributedAtomic) + BigInt(asset.providersAtomic)
  assert.ok(paid <= m.reserveAtomic, `payouts ${paid} must fit in reserve ${m.reserveAtomic}`)
  assert.equal(BigInt(asset.undistributedAtomic), m.reserveAtomic - paid)

  // The position's proof verifies against the published root, so a holder can
  // show a guardian what they are owed without trusting this server.
  const proof = book.lpProof(assetId, hex(keys.pub), hex(lpRho))
  assert.ok(proof && proof.units > 0n)
  assert.equal(verifyProof({ leaf: proof.leaf, path: proof.proof, root: proof.root }), true)
  assert.equal(proof.withdrawals, 0)
  assert.equal(book.lpProof(assetId, hex(keypair().pub), hex(lpRho)), null, "another key's proof is not served")
})

test('the served guardian manifest names the provider address (it used to be looked up under the wrong key)', async (t) => {
  const { createServer } = await import('../server/index.js')
  const { book, wallet, assetId } = await poolMarket()
  const { keys, lpRho } = await deposit({ book, wallet, assetId, atomic: XMR / 2n })
  const server = createServer({ db: book.db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const before = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = 'amm-test-token'
  t.after(() => {
    if (before === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = before
    return new Promise((r) => { server.closeAllConnections?.(); server.close(r) })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const g = (await (await fetch(`${base}/api/recovery-manifest/guardian?asset=${assetId}`, { headers: { 'x-operator-token': 'amm-test-token' } })).json()).data
  const p = g.manifest.assets[0].providers.find((x) => x.lpRho === hex(lpRho) && x.ownerPk === hex(keys.pub))
  assert.equal(p.payoutAddress, 'SIM-lp-refund')
  assert.deepEqual(g.check.problems, [])
  const pub = (await (await fetch(`${base}/api/recovery-manifest?asset=${assetId}`)).json()).data
  assert.ok(!JSON.stringify(pub).includes('SIM-lp-refund'))
  assert.match(pub.manifest.assets[0].providers.find((x) => x.lpRho === hex(lpRho)).payoutAddressHash, /^[0-9a-f]{64}$/)
})

test('a withdrawal is recorded as a spend of the position, and dust is refused', async () => {
  const { book, wallet, assetId } = await poolMarket()
  const { keys, lpRho, result } = await deposit({ book, wallet, assetId, atomic: XMR / 2n })
  const marker = hex(lpSpendMarkerFor(unhex(hex(lpRho)), keys.pub))
  assert.equal(book.spendMarkers().some((m) => m.marker === marker), false, 'not spent yet')
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const w = withdrawOp({ assetId, keys, lpRho, shares: result.shares, height: await wallet.height() })
  await book.submitLpRemove(w.op)
  assert.ok(book.spendMarkers().some((m) => m.marker === marker), 'the withdrawal left a spend marker')
  assert.equal(book.lpProof(assetId, hex(keys.pub), hex(lpRho)), null, 'a closed position is no longer owed')

  // Dust: a deposit worth less than two network fees is refused before a
  // subaddress exists when that floor is above the minimum buy, and refunded at
  // settlement when it is below. Either way it never becomes a position.
  const floor = book.exitFeeQuote().atomic * 2n
  const dust = floor > 0n ? floor - 1n : 1n
  let refused = false
  try {
    const d = await deposit({ book, wallet, assetId, atomic: dust })
    refused = d.result?.status === 'refunded' || d.result?.status === 'error'
  } catch (err) {
    refused = /network fee|minimum/i.test(err.message)
  }
  assert.ok(refused, `a dust deposit of ${dust} must not become a position`)
  assert.equal(book.pool(assetId).providers, 0, 'no position was created')
})

test('a curve market takes no liquidity until it graduates', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Curvy', symbol: 'CURV' })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  await assert.rejects(
    () => deposit({ book, wallet, assetId: created.assetId, atomic: XMR }),
    /bonding curve/,
  )
})
