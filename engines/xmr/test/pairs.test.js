// Coin-coin pools ("tribes"): server/pairs.js, docs/pairs.md.
//
// Maths first (fees, swaps, fee conversion, shares), then the wire format,
// then the flag and the mainnet guard, then a whole book: three graduated
// coins, two pairs, liquidity, a 3-hop route, a route that must refund, a
// unit-in swap, a withdrawal, and the books (conservation per coin, the
// liability root, the recovery manifest, solvency) after every step.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  PAIR_LOCKED_SHARES,
  feeUnitsToXmr,
  pairAdd,
  pairFeeParts,
  pairFirstDeposit,
  pairIdFor,
  pairRemove,
  pairSwapFill,
} from '../server/pairs.js'
import { pairPoolsEnabled } from '../server/config.js'
import {
  OPCODE,
  decodeOp,
  encodePairLpAddBody,
  encodePairLpRemoveBody,
  encodePairSwapBody,
  encodeRouteOrderBody,
} from '../shared/ops-codec.js'
import { boot, keypair, signOp } from './attack/helpers.mjs'
import { XMR, bootPairs, coin, makePair, noteOf, pairLpAdd, pairLpRemove, route, unitSwap, unitsAccounted, hex } from './attack/pair-helpers.mjs'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { buildManifest, publicManifest } from '../server/guardians.js'
import { rulesFrom, BOOT_CONFIG } from '../server/rules.js'

const r32 = () => crypto.randomBytes(32)

// ---------------------------------------------------------------- maths

test('pair fee: rounded up, never above the 5% ceiling, platform first', () => {
  // 1% + 1% on 1000 units: exactly 20, 10 each.
  assert.deepEqual(
    (({ totalUnits, platformUnits, creatorUnits }) => ({ totalUnits, platformUnits, creatorUnits }))(pairFeeParts(1000n, { platformBps: 100n, creatorBps: 100n })),
    { totalUnits: 20n, platformUnits: 10n, creatorUnits: 10n },
  )
  // 1% + 1% on 150 units: 3 exactly; on 149 units 2.98 rounds UP to 3.
  assert.equal(pairFeeParts(149n, { platformBps: 100n, creatorBps: 100n }).totalUnits, 3n)
  // Rounded up but never above 5% floored: 21 units at 5% = 1.05 -> 1.
  assert.equal(pairFeeParts(21n, { platformBps: 100n, creatorBps: 400n }).totalUnits, 1n)
  // Too small to pay a unit within 5%: refused, never free.
  assert.throws(() => pairFeeParts(19n, { platformBps: 100n, creatorBps: 100n }), /too small to pay its fee/)
  // No fee at all on a 0% coin (owner launch, no creator part).
  assert.equal(pairFeeParts(5n, { platformBps: 0n, creatorBps: 0n }).totalUnits, 0n)
  // A creator part that would break the ceiling is clamped, not honoured.
  const clamp = pairFeeParts(10_000n, { platformBps: 100n, creatorBps: 900n })
  assert.equal(clamp.totalUnits, 500n)
  for (let u = 20n; u < 3000n; u += 7n) {
    const f = pairFeeParts(u, { platformBps: 100n, creatorBps: 400n })
    assert.ok(f.totalUnits * 10_000n <= u * 500n, `fee above 5% at ${u}`)
    assert.ok(f.totalUnits >= 1n)
    assert.equal(f.platformUnits + f.creatorUnits, f.totalUnits)
  }
})

test('pair swap: x*y never falls, output floored, fee leaves the pool', () => {
  for (const [x, y, u] of [
    [100_000n, 50_000n, 1_000n],
    [7n ** 9n, 3n ** 11n, 12_345n],
    [1_000n, 1_000_000n, 20n],
  ]) {
    const f = pairSwapFill({ reserveIn: x, reserveOut: y, unitsIn: u, platformBps: 100n, creatorBps: 100n })
    assert.equal(f.effectiveIn + f.feeUnits, u)
    assert.equal(f.nextReserveIn, x + f.effectiveIn, 'the fee must not stay in the pair')
    assert.ok(f.nextReserveIn * f.nextReserveOut >= x * y, 'k fell')
  }
  assert.throws(() => pairSwapFill({ reserveIn: 0n, reserveOut: 5n, unitsIn: 100n, platformBps: 100n }), /no liquidity/)
})

test('fee conversion: exact split of the XMR the fee units fetch', () => {
  const c = feeUnitsToXmr({ reserveAtomic: 5n * XMR, poolUnits: 80_000n, platformFeeUnits: 33n, creatorFeeUnits: 67n })
  assert.equal(c.platformAtomic + c.creatorAtomic, c.grossAtomic)
  assert.equal(c.nextReserveAtomic + c.grossAtomic, 5n * XMR)
  assert.equal(c.nextPoolUnits, 80_100n)
  assert.ok(c.nextReserveAtomic * c.nextPoolUnits >= 5n * XMR * 80_000n)
  assert.equal(feeUnitsToXmr({ reserveAtomic: 1n, poolUnits: 1n }).grossAtomic, 0n)
})

test('pair shares: first deposit locks the minimum, later ones at the ratio, removal floors', () => {
  const first = pairFirstDeposit({ unitsA: 10_000n, unitsB: 40_000n })
  assert.equal(first.nextTotalShares, 20_000n * 1000n)
  assert.equal(first.lockedShares, PAIR_LOCKED_SHARES)
  const add = pairAdd({ reserveA: 10_000n, reserveB: 40_000n, totalShares: first.nextTotalShares, unitsA: 1_000n, unitsB: 9_000n })
  assert.equal(add.usedB, 4_000n)
  assert.equal(add.changeB, 5_000n)
  const out = pairRemove({ reserveA: add.nextReserveA, reserveB: add.nextReserveB, totalShares: add.nextTotalShares, shares: add.shares })
  assert.ok(out.outA <= 1_000n && out.outB <= 4_000n, 'a round trip returned more than went in')
  assert.throws(() => pairRemove({ reserveA: 5n, reserveB: 5n, totalShares: 10n, shares: 10n }), /locked depth/)
  assert.equal(pairIdFor('a'.repeat(64), 'b'.repeat(64)), pairIdFor('b'.repeat(64), 'a'.repeat(64)))
  assert.throws(() => pairIdFor('a'.repeat(64), 'a'.repeat(64)), /itself/)
})

// ---------------------------------------------------------------- wire format

test('pair ops round-trip through the codec and refuse malformed shapes', () => {
  const k = keypair()
  const A = r32()
  const B = r32()
  const C = r32()
  const route = decodeOp(signOp(encodeRouteOrderBody({ buyerPk: k.pub, rho: r32(), assets: [A, B, C], minUnitsOut: 77n, notAfterHeight: 9n, refundTo: 'SIM-x' }), k.priv))
  assert.equal(route.opcode, OPCODE.ROUTE_ORDER)
  assert.deepEqual(route.fields.assets.map(hex), [A, B, C].map(hex))
  assert.equal(route.fields.minUnitsOut, 77n)
  assert.throws(() => encodeRouteOrderBody({ buyerPk: k.pub, rho: r32(), assets: [A, B, C, r32()], minUnitsOut: 1n, notAfterHeight: 9n, refundTo: 'x' }), /between 1 and 3/)
  assert.throws(() => encodeRouteOrderBody({ buyerPk: k.pub, rho: r32(), assets: [A], minUnitsOut: 1n, notAfterHeight: 9n, refundTo: '' }), /refund address/)
  assert.throws(() => encodeRouteOrderBody({ buyerPk: k.pub, rho: r32(), assets: [A, A], minUnitsOut: 1n, notAfterHeight: 9n, refundTo: 'x' }), /twice/)
  assert.throws(() => encodeRouteOrderBody({ buyerPk: k.pub, rho: r32(), assets: [A], minUnitsOut: 1n, notAfterHeight: 0n, refundTo: 'x' }), /expiry/)

  const swap = decodeOp(signOp(encodePairSwapBody({ ownerPk: k.pub, noteRho: r32(), noteValue: 5n, spendMarker: r32(), newRho: r32(), minUnitsOut: 1n, notAfterHeight: 9n, assets: [A, B] }), k.priv))
  assert.equal(swap.opcode, OPCODE.PAIR_SWAP)
  assert.equal(swap.fields.noteValue, 5n)
  assert.throws(() => encodePairSwapBody({ ownerPk: k.pub, noteRho: r32(), noteValue: 5n, spendMarker: r32(), newRho: r32(), minUnitsOut: 1n, notAfterHeight: 9n, assets: [A] }), /between 2 and 4/)

  const add = decodeOp(signOp(encodePairLpAddBody({ ownerPk: k.pub, pairId: r32(), lpRho: r32(), noteRhoA: r32(), noteValueA: 3n, spendMarkerA: r32(), noteRhoB: r32(), noteValueB: 4n, spendMarkerB: r32(), minShares: 2n, notAfterHeight: 9n }), k.priv))
  assert.equal(add.fields.noteValueB, 4n)
  assert.equal(add.fields.minShares, 2n)
  const same = r32()
  assert.throws(() => encodePairLpRemoveBody({ ownerPk: k.pub, pairId: r32(), lpRho: r32(), shares: 1n, newRhoA: same, newRhoB: same, notAfterHeight: 9n }), /must differ/)
  const rem = decodeOp(signOp(encodePairLpRemoveBody({ ownerPk: k.pub, pairId: r32(), lpRho: r32(), shares: 3n, newRhoA: r32(), newRhoB: r32(), minUnitsA: 1n, minUnitsB: 2n, notAfterHeight: 9n }), k.priv))
  assert.equal(rem.fields.minUnitsB, 2n)
  // Truncation and trailing bytes are refused, never reinterpreted.
  const raw = signOp(encodePairLpAddBody({ ownerPk: k.pub, pairId: r32(), lpRho: r32(), noteRhoA: r32(), noteValueA: 3n, spendMarkerA: r32(), noteRhoB: r32(), noteValueB: 4n, spendMarkerB: r32(), notAfterHeight: 9n }), k.priv)
  const longer = new Uint8Array(raw.length + 1)
  longer.set(raw)
  assert.throws(() => decodeOp(longer), /wrong length/)
})

// ---------------------------------------------------------------- the flag

test('flag off: no pair tables, no pairs in the rules, every pair route refused', async () => {
  const { db, book } = boot()
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pairs'").get(), undefined)
  assert.equal(book.rules.active().rules.pairs, undefined)
  await assert.rejects(book.pairs.requestPair({ assetA: 'a'.repeat(64), assetB: 'b'.repeat(64), refundTo: 'SIM-x' }), (e) => e.status === 404)
  assert.throws(() => book.pairs.quoteRoute({ assets: ['a'.repeat(64)], atomic: 1n }), (e) => e.status === 404)
  const k = keypair()
  await assert.rejects(
    book.pairs.submitSwap(signOp(encodePairSwapBody({ ownerPk: k.pub, noteRho: r32(), noteValue: 5n, spendMarker: r32(), newRho: r32(), minUnitsOut: 1n, notAfterHeight: 9n, assets: [r32(), r32()] }), k.priv)),
    (e) => e.status === 404,
  )
  assert.deepEqual(book.pairs.list(), [])
  // The rules document of a flag-off book is byte-for-byte what it was.
  assert.equal(JSON.stringify(rulesFrom(BOOT_CONFIG)).includes('pairs'), false)
})

test('mainnet guard: XMRPAD_PAIR_POOLS=on refuses mainnet without the acknowledgement', () => {
  assert.equal(pairPoolsEnabled({ flag: 'off', network: 'mainnet', ack: '' }), false)
  assert.equal(pairPoolsEnabled({ flag: 'on', network: 'stagenet', ack: '' }), true)
  assert.throws(() => pairPoolsEnabled({ flag: 'on', network: 'mainnet', ack: '' }), /XMRPAD_PAIR_POOLS_MAINNET=i-understand/)
  assert.throws(() => pairPoolsEnabled({ flag: 'on', network: 'mainnet', ack: 'yes' }), /i-understand/)
  assert.equal(pairPoolsEnabled({ flag: 'on', network: 'mainnet', ack: 'i-understand' }), true)
  assert.throws(() => pairPoolsEnabled({ flag: 'maybe', network: 'stagenet', ack: '' }), /on or off/)
  // And the real process: config.js refuses to load.
  const run = (env) =>
    spawnSync(process.execPath, ['-e', "import('./server/config.js').then(()=>process.exit(0),e=>{console.error(e.message);process.exit(3)})"], {
      env: { ...process.env, XMRPAD_PAIR_POOLS: '', XMRPAD_PAIR_POOLS_MAINNET: '', XMRPAD_TEST_PAIR_FEE_ATOMIC: '', ...env },
      encoding: 'utf8',
    })
  const refused = run({ XMRPAD_NETWORK: 'mainnet', XMRPAD_PAIR_POOLS: 'on' })
  assert.equal(refused.status, 3, refused.stderr)
  assert.match(refused.stderr, /i-understand/)
  const fee = run({ XMRPAD_NETWORK: 'mainnet', XMRPAD_TEST_PAIR_FEE_ATOMIC: '1' })
  assert.equal(fee.status, 3)
  assert.match(fee.stderr, /XMRPAD_TEST_PAIR_FEE_ATOMIC is a test-network override/)
  assert.equal(run({ XMRPAD_NETWORK: 'stagenet', XMRPAD_PAIR_POOLS: 'on', XMRPAD_TEST_PAIR_FEE_ATOMIC: '1000' }).status, 0)
})

test('flag on: the rules carry the pair section, and a book that adds it later waits out the notice', async () => {
  const { book } = bootPairs()
  const pairs = book.rules.active().rules.pairs
  assert.equal(pairs.mode, 'on')
  assert.equal(pairs.createFeeAtomic, '50000000000')
  assert.equal(pairs.maxRouteSwaps, '3')
  assert.equal(pairs.feeRule, 'sold-coin')
  assert.ok(book.pairs.enabled)

  // A live book that turns pairs on later: the new section is a risky change,
  // published as pending, and nothing pair-related works until it is in force.
  const { Book } = await import('../server/book.js')
  const plain = boot()
  const later = new Book(plain.db, plain.wallet, null, null, { pairPools: true })
  assert.equal(later.rules.active().rules.pairs, undefined)
  assert.equal(later.rules.pending()?.rules?.pairs?.mode, 'on')
  assert.equal(later.pairs.enabled, false)
  await assert.rejects(later.pairs.requestPair({ assetA: 'a'.repeat(64), assetB: 'b'.repeat(64), refundTo: 'SIM-x' }), /not yet in force\. They take effect at/)
})

// ---------------------------------------------------------------- the whole book

async function threeCoins() {
  const ctx = bootPairs()
  const A = await coin(ctx, { creatorBps: 100n })
  const B = await coin(ctx, { creatorBps: 300n })
  const C = await coin(ctx)
  return { ctx, A: A.assetId, B: B.assetId, C: C.assetId, creators: { A: A.creator, B: B.creator } }
}

const conserved = (ctx, ids) => Object.fromEntries(ids.map((id) => [id, unitsAccounted(ctx.db, id).total]))
const noViolations = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}

test('pairs end to end: create, add, 3-hop route, refund, unit swap, withdraw, recovery', async () => {
  const { ctx, A, B, C } = await threeCoins()
  const { book, db } = ctx
  const before = conserved(ctx, [A, B, C])

  // Creation: not before both are graduated; one pair per unordered pair.
  const ab = await makePair(ctx, A, B)
  const bc = await makePair(ctx, C, B)
  assert.ok(book.pairs.get(ab.pairId), 'A-B opened')
  assert.ok(book.pairs.get(bc.pairId), 'B-C opened')
  await assert.rejects(book.pairs.requestPair({ assetA: B, assetB: A, refundTo: 'SIM-x' }), /already exists/)
  const reqRow = book.pairs.pairRequest(ab.requestId)
  assert.equal(reqRow.status, 'active')
  assert.equal(reqRow.feePaid, 50_000_000_000n)
  // Terms locked: each side is that coin's own locked terms.
  const abPair = book.pairs.get(ab.pairId)
  const sideA = A < B ? abPair.terms.a : abPair.terms.b
  assert.equal(sideA.platformBps, '100')
  assert.equal(sideA.creatorBps, '100')

  // Liquidity, from real notes.
  const lp = keypair()
  const nA = await noteOf(ctx, A, 2n * XMR, lp)
  const nB1 = await noteOf(ctx, B, 2n * XMR, lp)
  const [first, second] = A < B ? [nA, nB1] : [nB1, nA]
  const addAB = await pairLpAdd(ctx, { pairId: ab.pairId, keys: lp, noteA: first, noteB: second })
  assert.ok(addAB.shares > 0n)
  assert.match(addAB.warning, /impermanent loss/)
  const nB2 = await noteOf(ctx, B, 2n * XMR, lp)
  const nC = await noteOf(ctx, C, 2n * XMR, lp)
  const [f2, s2] = B < C ? [nB2, nC] : [nC, nB2]
  const addBC = await pairLpAdd(ctx, { pairId: bc.pairId, keys: lp, noteA: f2, noteB: s2 })
  assert.ok(addBC.shares > 0n)
  noViolations(ctx)
  assert.deepEqual(conserved(ctx, [A, B, C]), before, 'liquidity moved units between notes and pairs, never made or lost any')

  // A 3-hop route, XMR -> A -> B -> C, priced first.
  const quote = book.pairs.quoteRoute({ assets: [A, B, C], atomic: XMR / 2n })
  assert.equal(quote.steps.length, 3)
  assert.equal(quote.steps[1].assetIn, A)
  assert.equal(quote.steps[2].assetIn, B)
  const feesBefore = { A: book.market(A).feesAtomic, B: book.market(B).feesAtomic }
  const creatorBBefore = book.creatorFees.owedAtomic(B)
  const r = await route(ctx, { assets: [A, B, C], atomic: XMR / 2n, minUnitsOut: (quote.unitsOut * 99n) / 100n })
  assert.equal(r.result.status, 'filled', `${r.result.status}: ${r.result.reason ?? r.order.reason}`)
  assert.equal(r.result.assetOut, C)
  assert.equal(r.result.unitsOut, quote.unitsOut, 'nothing moved between quote and fill, so they agree to the unit')
  const cNote = db.prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ?').get(hex(r.keys.pub), hex(r.rho))
  assert.equal(cNote.asset_id, C)
  assert.equal(BigInt(cNote.units), quote.unitsOut)
  // Each hop paid its SOLD coin: A's platform fee grew by the XMR buy and the
  // A->B hop, B's by the B->C hop; B's creator balance by its share.
  const feesAfter = { A: book.market(A).feesAtomic, B: book.market(B).feesAtomic }
  assert.equal(feesAfter.A - feesBefore.A, quote.steps[0].platformFeeAtomic + quote.steps[1].platformFeeAtomic)
  assert.equal(feesAfter.B - feesBefore.B, quote.steps[2].platformFeeAtomic)
  assert.equal(book.creatorFees.owedAtomic(B) - creatorBBefore, quote.steps[2].creatorParts.creator)
  assert.ok(quote.steps[2].feeUnits > 0n)
  noViolations(ctx)

  // A route whose limit cannot be met is refunded, less only the network fee.
  const greedy = await route(ctx, { assets: [A, B, C], atomic: XMR / 2n, minUnitsOut: 10n ** 15n })
  assert.match(greedy.result.status, /refund/)
  const refund = db.prepare("SELECT amount_atomic FROM payout_intents WHERE kind = 'refund' AND ref = ?").get(greedy.placed.orderId)
  assert.equal(BigInt(refund.amount_atomic), XMR / 2n - book.exitFeeQuote().atomic)
  assert.equal(db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(hex(greedy.keys.pub), hex(greedy.rho)), undefined)

  // Unit-in: the C note back to A through both pairs.
  const back = await unitSwap(ctx, { keys: r.keys, note: { assetId: C, rho: r.rho, units: quote.unitsOut }, assets: [C, B, A] })
  assert.equal(back.assetOut, A)
  assert.ok(back.unitsOut > 0n)
  // Replay: the same signed op again is refused (note spent / new id taken).
  await assert.rejects(book.pairs.submitSwap(back.op), (e) => e.status === 409)
  noViolations(ctx)

  // Withdraw half of A-B.
  const out = await pairLpRemove(ctx, { pairId: ab.pairId, keys: lp, lpRho: addAB.lpRho, shares: addAB.shares / 2n })
  assert.ok(out.unitsA > 0n && out.unitsB > 0n)
  await assert.rejects(book.pairs.submitLpRemove(out.op), (e) => e.status === 409, 'replayed withdrawal')
  noViolations(ctx)

  // Conservation per coin, exactly, across everything above.
  assert.deepEqual(conserved(ctx, [A, B, C]), before)

  // Solvency counts pair units as claims; still solvent.
  for (const id of [A, B, C]) {
    const s = book.solvency(id)
    assert.equal(s.solvent, true)
    assert.ok(s.pairPoolUnits > 0n)
  }

  // Liability root and recovery manifest carry the pair positions, per coin,
  // in units, and the public copy hashes their addresses like every row.
  const notes = book.receipts.outstandingNotes()
  const lpHex = hex(addBC.lpRho)
  const pairLeaves = notes.filter((n) => n.rho === `pair:${lpHex}`)
  assert.deepEqual(pairLeaves.map((n) => n.assetId).sort(), [B, C].sort())
  const root = book.receipts.publishRoot(1)
  const proof = book.pairs.proof(hex(lp.pub), lpHex)
  assert.equal(proof.leaves.length, 2)
  assert.ok(proof.leaves.every((l) => l.root === root.root))
  const addresses = new Map([[`${hex(lp.pub)}:pair:${lpHex}`, 'SIM-lp-recovery-address']])
  const manifest = buildManifest({ network: 'stagenet', operatorPk: book.receipts.operatorPk, markets: book.markets(), notes, addresses })
  for (const asset of manifest.assets) {
    assert.ok(BigInt(asset.distributedAtomic) <= BigInt(asset.reserveAtomic), 'a recovery pays out more than a coin holds')
  }
  const rowsFor = (m) => m.assets.flatMap((a) => a.payouts.filter((p) => p.rho === `pair:${lpHex}`))
  assert.equal(rowsFor(manifest).length, 2)
  assert.ok(rowsFor(manifest).every((p) => p.payoutAddress === 'SIM-lp-recovery-address'))
  const pub = publicManifest(manifest)
  assert.ok(rowsFor(pub).every((p) => p.payoutAddressHash && p.payoutAddress === undefined))
  assert.equal(JSON.stringify(pub).includes('SIM-lp-recovery-address'), false)
})

test('HTTP: pair routes answer on a pairs book, 404 on a plain one, and leak no addresses', async () => {
  const { createServer } = await import('../server/index.js')
  const serve = async (ctx) => {
    const server = createServer({ db: ctx.db, wallet: ctx.wallet, book: ctx.book })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    const api = async (method, path, body) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, text: await res.text() }
    }
    return { api, close: () => new Promise((r) => server.close(r)) }
  }
  const plain = await serve(boot())
  try {
    assert.equal((await plain.api('GET', '/api/pairs')).status, 404)
    assert.equal((await plain.api('POST', '/api/pair/create', { assetA: 'a'.repeat(64), assetB: 'b'.repeat(64), refundTo: 'SIM-x' })).status, 404)
  } finally {
    await plain.close()
  }
  const ctx = bootPairs()
  const A = (await coin(ctx)).assetId
  const B = (await coin(ctx)).assetId
  const s = await serve(ctx)
  try {
    const list = await s.api('GET', '/api/pairs')
    assert.equal(list.status, 200)
    assert.match(list.text, /"enabled":true/)
    const created = await s.api('POST', '/api/pair/create', { assetA: A, assetB: B, refundTo: 'SIM-secret-refund' })
    assert.equal(created.status, 200, created.text)
    const { data } = JSON.parse(created.text)
    const status = await s.api('GET', `/api/pair/request/${data.requestId}`)
    assert.equal(status.status, 200)
    assert.equal(status.text.includes('SIM-secret-refund'), false, 'the refund address leaked')
    assert.equal(status.text.includes(data.payTo), false, 'the fee subaddress leaked')
    assert.equal((await s.api('GET', `/api/pair/quote?assets=${A},${B}&atomic=1000000000000`)).status, 404, 'no pair yet')
    assert.equal((await s.api('GET', `/api/pair?a=${A}&b=zz`)).status, 400)
    // The pairs page and its script are served through the static allow-list.
    for (const page of ['/pairs.html', '/js/pairs.js']) assert.equal((await s.api('GET', page)).status, 200, page)
  } finally {
    await s.close()
  }
})

test('pair creation: a second paid request for the same pair is refunded; frozen and curve coins refused', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx)).assetId
  const B = (await coin(ctx)).assetId
  const r1 = await makePair(ctx, A, B, { pay: false })
  const r2 = await makePair(ctx, B, A, { pay: false, refundTo: 'SIM-loser' })
  ctx.wallet.pay(r1.feeAddrIndex, r1.feeAtomic)
  ctx.wallet.pay(r2.feeAddrIndex, r2.feeAtomic)
  ctx.wallet.mine(10)
  await ctx.book.tick()
  const s1 = ctx.book.pairs.pairRequest(r1.requestId).status
  const s2 = ctx.book.pairs.pairRequest(r2.requestId).status
  assert.deepEqual([s1, s2].sort(), ['active', 'refunded'])
  const loser = s1 === 'refunded' ? r1 : r2
  const intent = ctx.db.prepare('SELECT amount_atomic FROM payout_intents WHERE ref = ?').get(`pair:${loser.requestId}`)
  assert.equal(BigInt(intent.amount_atomic), loser.feeAtomic - ctx.book.exitFeeQuote().atomic)

  // A part-paid request cannot be held open for ever: it expires after the
  // create-fee time limit and what arrived goes back less the network fee.
  const C = (await coin(ctx)).assetId
  const part = await makePair(ctx, A, C, { pay: false, refundTo: 'SIM-part' })
  ctx.wallet.pay(part.feeAddrIndex, part.feeAtomic / 2n)
  ctx.wallet.mine(10)
  await ctx.book.tick()
  assert.equal(ctx.book.pairs.pairRequest(part.requestId).status, 'awaiting_fee')
  ctx.db.prepare('UPDATE pair_requests SET created_at = ? WHERE id = ?').run(Date.now() - 2 * 86_400_000, part.requestId)
  await ctx.book.tick()
  assert.equal(ctx.book.pairs.pairRequest(part.requestId).status, 'expired')
  const back = ctx.db.prepare('SELECT amount_atomic FROM payout_intents WHERE ref = ?').get(`pair:${part.requestId}`)
  assert.equal(BigInt(back.amount_atomic), part.feeAtomic / 2n - ctx.book.exitFeeQuote().atomic)
  assert.equal(ctx.book.pairs.get(part.pairId), null)

  // A coin still on its curve cannot be paired.
  const { makeMarket } = await import('./attack/helpers.mjs')
  const { assetId: D } = await makeMarket(ctx)
  await assert.rejects(ctx.book.pairs.requestPair({ assetA: A, assetB: D, refundTo: 'SIM-x' }), /graduated/)
  // A frozen coin cannot be paired.
  const E = (await coin(ctx)).assetId
  ctx.book.applyOpsAction({ action: 'freeze', assetId: E, reason: 'test' })
  await assert.rejects(ctx.book.pairs.requestPair({ assetA: A, assetB: E, refundTo: 'SIM-x' }), /frozen/)
  // No refund address, no request.
  ctx.book.applyOpsAction({ action: 'unfreeze', assetId: E, reason: 'test' })
  await assert.rejects(ctx.book.pairs.requestPair({ assetA: A, assetB: E }), /refund address/)
  noViolations(ctx)
})
