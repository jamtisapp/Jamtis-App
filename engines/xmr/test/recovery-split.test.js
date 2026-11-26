// How a recovery divides a graduated market's reserve between note holders
// and the providers on its XMR pool (server/guardians.js, docs/recovery.md,
// "The recovery manifest").
//
// The rule, in one line: every provider is paid its slice of the pool's XMR
// (what a withdrawal would hand it right now), and what is left is divided
// pro-rata by units between every note, every pair position and every
// provider's slice of the pool's units. The locked depth's XMR stays to back
// those units; the locked depth's units are nobody's and claim nothing.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { addTwoSided, initialShares } from '../server/amm.js'
import { buildManifest, manifestBytes, matchesPublic, publicManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { encodeLpAddBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
const pk = () => crypto.randomBytes(32).toString('hex')
const KEY = (() => {
  const privateKey = crypto.generateKeyPairSync('ed25519').privateKey
  return { privateKey, publicKey: rawPublicKey(crypto.createPublicKey(privateKey)) }
})()
const OPERATOR = Buffer.from(KEY.publicKey).toString('hex')

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

/** Everything a market's reserve pays: note rows plus provider rows. */
function reservePaid(asset) {
  const notes = asset.payouts.reduce((t, p) => t + BigInt(p.shareAtomic), 0n)
  const providers = (asset.providers ?? []).reduce((t, p) => t + BigInt(p.atomicOut), 0n)
  return notes + providers
}

function assertSound(manifest, label) {
  for (const a of manifest.assets) {
    const paid = reservePaid(a)
    assert.ok(paid <= BigInt(a.reserveAtomic), `${label} ${a.symbol}: pays ${paid} from a reserve of ${a.reserveAtomic}`)
    assert.ok(BigInt(a.undistributedAtomic) >= 0n, `${label} ${a.symbol}: undistributed ${a.undistributedAtomic}`)
    assert.equal(BigInt(a.undistributedAtomic), BigInt(a.reserveAtomic) - paid, `${label} ${a.symbol}: undistributed is what is left`)
  }
  const signed = signManifest(manifest, KEY)
  assert.deepEqual(verifyManifest(signed).problems, [], `${label}: the guardian copy verifies`)
  const pub = signManifest(publicManifest(manifest), KEY)
  assert.deepEqual(verifyManifest(pub).problems, [], `${label}: the public copy verifies`)
  assert.equal(matchesPublic(signed, pub), true, `${label}: both copies are one plan`)
  return signed
}

// ---------------------------------------------------------------- a real book

async function poolMarket() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Pooled', symbol: 'POOL', modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.market(created.assetId).graduated, true)
  return { book, wallet, assetId: created.assetId }
}

async function buy({ book, wallet, assetId, atomic, keys = keypair() }) {
  const rho = crypto.randomBytes(32)
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-buyer-refund' }), keys.priv)
  const placed = await book.submitOrder(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  return { keys, rho }
}

async function deposit({ book, wallet, assetId, atomic, keys = keypair() }) {
  const lpRho = crypto.randomBytes(32)
  const height = await wallet.height()
  const op = signOp(
    encodeLpAddBody({ assetId: unhex(assetId), ownerPk: keys.pub, lpRho, noteRho: null, noteValue: 0n, spendMarker: null, minShares: ANY_FLOOR, notAfterHeight: BigInt(height + 100), refundTo: 'SIM-lp-refund' }),
    keys.priv,
  )
  const placed = await book.submitLpAdd(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const touched = await book.settleOrders()
  const result = touched.find((t) => t.orderId === placed.orderId)
  assert.equal(result.status, 'filled')
  return { keys, lpRho, result }
}

test('repro: holders and a provider on one graduated market never draw more than its reserve', async () => {
  const { book, wallet, assetId } = await poolMarket()
  const holder = await buy({ book, wallet, assetId, atomic: XMR })
  const lp = await deposit({ book, wallet, assetId, atomic: XMR / 2n })
  const m = book.market(assetId)
  const manifest = buildManifest({
    network: 'stagenet',
    operatorPk: OPERATOR,
    markets: [book.decorate(m)],
    notes: book.receipts.outstandingNotes(),
    addresses: new Map([
      [`${hex(holder.keys.pub)}:${hex(holder.rho)}`, 'SIM-holder'],
      [`${hex(lp.keys.pub)}:${hex(lp.lpRho)}`, 'SIM-lp'],
    ]),
  })
  const a = manifest.assets[0]
  assert.equal(a.payouts.length, 1)
  assert.equal(a.providers.length, 1)
  assertSound(manifest, 'real book')

  // The provider gets exactly its slice of the pool's XMR plus its slice of
  // the pool's units paid like anybody's units; the holder gets the rest.
  const p = a.providers[0]
  const x = m.reserveAtomic
  const y = m.poolUnits
  assert.equal(BigInt(p.poolAtomic), (BigInt(p.units) * x) / (2n * y))
  assert.equal(BigInt(p.heldUnits), BigInt(p.units) / 2n)
  const pos = book.lpPositionsOf(hex(lp.keys.pub))[0]
  assert.ok(BigInt(p.poolAtomic) <= (pos.shares * x) / m.lpShares, 'never more XMR than a withdrawal would give')
  // Everything but integer rounding is paid out.
  assert.ok(BigInt(a.undistributedAtomic) < 3n, `left over ${a.undistributedAtomic}`)
})

// ---------------------------------------------------------------- synthetic

/** A graduated pool with the locked depth and optional providers on top. */
function pool({ x = 10n * XMR, y = 50_000n, deposits = [] } = {}) {
  let S = initialShares({ reserveAtomic: x, poolUnits: y })
  const locked = S
  const positions = []
  for (const k of deposits) {
    const q = addTwoSided({ reserveAtomic: x, poolUnits: y, totalShares: S, atomicIn: (x * k) / 100n, unitsIn: (y * k) / 100n + 1n })
    positions.push({ ownerPk: pk(), lpRho: pk(), shares: q.shares })
    x = q.nextReserveAtomic
    y = q.nextPoolUnits
    S = q.nextTotalShares
  }
  return { x, y, S, locked, positions }
}

/** The leaves the book would publish for that pool (server/receipts.js). */
function lpLeaves(assetId, { y, S, positions }) {
  return positions.map((p) => ({ assetId, ownerPk: p.ownerPk, rho: `lp:${p.lpRho}`, units: String((2n * p.shares * y) / S) }))
}

function build({ assetId = pk(), p, holders = [], creators, referrers, extraMarkets = [], extraNotes = [] }) {
  const notes = [...holders.map((units) => ({ assetId, ownerPk: pk(), rho: pk(), units })), ...lpLeaves(assetId, p), ...extraNotes]
  const addresses = new Map(notes.map((n) => [`${n.ownerPk}:${n.rho.replace(/^lp:/, '')}`, `SIM-${n.rho.slice(0, 8)}`]))
  const markets = [{ assetId, symbol: 'AAA', name: 'A', reserveAtomic: p.x, escrowAtomic: 0n, poolUnits: p.y }, ...extraMarkets]
  return { manifest: buildManifest({ network: 'stagenet', operatorPk: OPERATOR, markets, notes, addresses, creators, referrers, height: 7 }), notes, assetId }
}

test('providers only: each takes its withdrawal; the locked depth stays, backing nobody', () => {
  const p = pool({ deposits: [20n, 5n] })
  const { manifest } = build({ p })
  assertSound(manifest, 'providers only')
  const a = manifest.assets[0]
  for (const row of a.providers) {
    const s = p.positions.find((q) => q.lpRho === row.lpRho).shares
    // A provider alone on the market: its XMR side, plus the whole residual
    // shared between the providers' unit sides (nobody else holds units).
    assert.ok(BigInt(row.poolAtomic) <= (s * p.x) / p.S)
    assert.ok((s * p.x) / p.S - BigInt(row.poolAtomic) <= p.x / p.y + 1n, 'rounding only')
  }
  // With no notes, the providers' units are the only claim on the residual.
  assert.equal(BigInt(a.totalUnits), 0n)
  assert.equal(BigInt(a.claimUnits), a.providers.reduce((t, r) => t + BigInt(r.heldUnits), 0n))
})

test('holders only: identical to the plain pro-rata rule, the whole reserve to units', () => {
  const p = pool()
  const { manifest } = build({ p, holders: [100n, 300n, 7n] })
  assertSound(manifest, 'holders only')
  const a = manifest.assets[0]
  assert.equal(a.providers.length, 0)
  for (const row of a.payouts) assert.equal(BigInt(row.shareAtomic), (p.x * BigInt(row.units)) / 407n)
  assert.ok(BigInt(a.undistributedAtomic) < 3n)
})

test('mixed with creator and referral balances: those stay on top, the reserve still fits', () => {
  const p = pool({ deposits: [30n, 12n, 1n] })
  const assetId = pk()
  const creators = new Map([[assetId, [{ ownerPk: pk(), owedAtomic: 5n * XMR, payoutAddress: 'SIM-c1' }, { ownerPk: pk(), owedAtomic: 7n, payoutAddress: 'SIM-c2' }]]])
  const referrers = [{ referrerPk: pk(), owedAtomic: 99n, payoutAddress: 'SIM-r' }]
  const { manifest } = build({ assetId, p, holders: [40_000n, 1n, 12_345n], creators, referrers })
  const signed = assertSound(manifest, 'mixed')
  const a = manifest.assets[0]
  const creatorAtomic = 5n * XMR + 7n
  assert.equal(BigInt(signed.totals.owedAtomic), reservePaid(a) + creatorAtomic + 99n)
  // Every unit is worth the same: a holder's unit and a provider's unit fetch
  // the same slice of the residual.
  const perUnit = (atomic, units) => Number(atomic) / Number(units)
  const hRate = perUnit(BigInt(a.payouts[0].shareAtomic), BigInt(a.payouts[0].units))
  for (const r of a.providers) assert.ok(Math.abs(perUnit(BigInt(r.heldShareAtomic), BigInt(r.heldUnits)) - hRate) / hRate < 1e-6)
})

test('a two-sided deposit changes nobody else’s payout beyond rounding', () => {
  // The depositor's units were a note before the deposit and are a slice of
  // the pool's units after it; the XMR it adds comes back as its pool slice.
  const before = pool({ deposits: [10n] })
  const after = pool({ deposits: [10n, 25n] })
  const q = addTwoSided({ reserveAtomic: before.x, poolUnits: before.y, totalShares: before.S, atomicIn: (before.x * 25n) / 100n, unitsIn: (before.y * 25n) / 100n + 1n })
  const holders = [9_000n, 11_000n]
  const m0 = build({ p: before, holders: [...holders, q.usedUnits] }).manifest.assets[0]
  const m1 = build({ p: after, holders }).manifest.assets[0]
  const tol = before.x / before.y + 2n
  const near = (d, what) => assert.ok(d <= tol && d >= -tol, `${what} moved by ${d}`)
  const byUnits = (rows, u) => BigInt(rows.find((r) => BigInt(r.units) === u).shareAtomic)
  for (const u of holders) near(byUnits(m1.payouts, u) - byUnits(m0.payouts, u), `holder ${u}`)
  // The first provider is untouched too.
  const first = before.positions[0].shares
  const row = (a) => a.providers.find((r) => BigInt(r.units) === (2n * first * (a === m0 ? before.y : after.y)) / (a === m0 ? before.S : after.S))
  near(BigInt(row(m1).atomicOut) - BigInt(row(m0).atomicOut), 'first provider')
  // And the depositor gets back its note's worth plus the XMR it put in.
  const newcomer = m1.providers.find((r) => r !== row(m1))
  near(BigInt(newcomer.atomicOut) - (byUnits(m0.payouts, q.usedUnits) + q.usedAtomic), 'depositor')
})

test('pair positions and XMR-pool providers on one coin are each counted once', () => {
  const p = pool({ deposits: [15n] })
  const assetId = pk()
  const pairOwner = pk()
  const pairRho = pk()
  const pairLeaf = { assetId, ownerPk: pairOwner, rho: `pair:${pairRho}`, units: 6_000n }
  const { manifest } = build({ assetId, p, holders: [10_000n], extraNotes: [pairLeaf] })
  assertSound(manifest, 'pair + provider')
  const a = manifest.assets[0]
  const pairRows = a.payouts.filter((r) => r.rho.startsWith('pair:'))
  assert.equal(pairRows.length, 1, 'the pair leaf is one units row, paid like a note')
  assert.equal(a.providers.length, 1, 'the XMR-pool position is one provider row')
  const claim = 10_000n + 6_000n + BigInt(a.providers[0].heldUnits)
  assert.equal(BigInt(a.claimUnits), claim)
  const residual = p.x - BigInt(a.providers[0].poolAtomic)
  assert.equal(BigInt(pairRows[0].shareAtomic), (residual * 6_000n) / claim)
})

test('every reserve is conserved across many random books', () => {
  for (let i = 0; i < 60; i++) {
    const r = (n) => BigInt(crypto.randomInt(1, n))
    const deps = Array.from({ length: Number(r(5)) - 1 }, () => r(80))
    const p = pool({ x: r(1_000) * XMR + r(1_000_000), y: r(1_000_000) + 10n, deposits: deps })
    const holders = Array.from({ length: Number(r(6)) - 1 }, () => r(1_000_000))
    const { manifest } = build({ p, holders })
    assertSound(manifest, `book ${i}`)
  }
})

test('determinism: the same book always builds the same signed figures', () => {
  const p = pool({ deposits: [20n, 3n] })
  const { manifest, notes, assetId } = build({ p, holders: [5n, 50n, 500n] })
  const shuffled = [...notes].reverse()
  const again = buildManifest({
    network: 'stagenet',
    operatorPk: OPERATOR,
    markets: [{ assetId, symbol: 'AAA', name: 'A', reserveAtomic: p.x, escrowAtomic: 0n, poolUnits: p.y }],
    notes: shuffled,
    addresses: new Map(notes.map((n) => [`${n.ownerPk}:${n.rho.replace(/^lp:/, '')}`, `SIM-${n.rho.slice(0, 8)}`])),
    height: 7,
  })
  again.generatedAt = manifest.generatedAt
  assert.ok(manifestBytes(again).equals(manifestBytes(manifest)))
})

test('the verifier recomputes the split: shifting XMR from a holder to a provider is caught', () => {
  const p = pool({ deposits: [20n] })
  const { manifest } = build({ p, holders: [1_000n, 2_000n] })
  const forged = structuredClone(manifest)
  const a = forged.assets[0]
  const moved = 1_000n
  a.payouts[0].shareAtomic = String(BigInt(a.payouts[0].shareAtomic) - moved)
  a.distributedAtomic = String(BigInt(a.distributedAtomic) - moved)
  a.remainderAtomic = String(BigInt(a.remainderAtomic) + moved)
  a.providers[0].heldShareAtomic = String(BigInt(a.providers[0].heldShareAtomic) + moved)
  a.providers[0].atomicOut = String(BigInt(a.providers[0].atomicOut) + moved)
  a.providersAtomic = String(BigInt(a.providersAtomic) + moved)
  const problems = verifyManifest(signManifest(forged, KEY)).problems.join('\n')
  assert.match(problems, /not its pro-rata share|split/)
})

test('a manifest that promises more than the reserve is refused, whatever it says about itself', () => {
  const p = pool({ deposits: [20n] })
  const { manifest } = build({ p, holders: [1_000n] })
  const forged = structuredClone(manifest)
  const a = forged.assets[0]
  // The old rule: the whole reserve to holders AND the provider on top.
  delete forged.recoveryRule
  a.payouts[0].shareAtomic = String(p.x)
  a.distributedAtomic = String(p.x)
  a.remainderAtomic = '0'
  a.providers[0].atomicOut = String((BigInt(a.providers[0].units) * p.x) / p.y)
  a.providersAtomic = a.providers[0].atomicOut
  a.undistributedAtomic = String(-BigInt(a.providersAtomic))
  assert.match(verifyManifest(signManifest(forged, KEY)).problems.join('\n'), /run out of money/)
})
