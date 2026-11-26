// Account protections against the money-out paths (server/protections.js).
//
// Step 0 inventory: every opcode is classified (OP_CLASS). Every op that pays
// out (payout) or moves value the book holds for a key (spend) is listed in
// MONEY_ROUTES below with its HTTP route; the first test fails if an opcode is
// unclassified or a payout/spend opcode has no route here, so a new op cannot
// ship without the hook being exercised. Vectors V-PROT1..V-PROT5, V-PROT15.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  AUTOCOMPOUND_TARGET,
  OPCODE,
  decodeOp,
  encodeAutocompoundSetBody,
  encodeCharCreatorClaimBody,
  encodeCharListBody,
  encodeCharRewardClaimBody,
  encodeClaimBody,
  encodeCreatorClaimBody,
  encodeCreatorTransferOfferBody,
  encodeExitBody,
  encodeLinksUpdateBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodePairLpAddBody,
  encodePairLpRemoveBody,
  encodePairSwapBody,
  encodeReferralClaimBody,
  encodeBalanceBuyBody,
  encodeBalanceLaunchBody,
  encodeBalanceSellBody,
  encodeBalanceWithdrawBody,
  encodeTransferBody,
  setTransferCosig,
  COSIGN_ROLE,
  TRANSFER_KIND,
  unhex,
} from '../shared/ops-codec.js'
import { signOp, spendMarkerFor } from '../server/ops.js'
import { signTransferCosig } from '../server/balances.js'
import { OP_CLASS } from '../server/protections.js'
import { createServer } from '../server/index.js'
import { NETWORK_BYTE, buy, makeMarket } from './attack/helpers.mjs'
import {
  HOUR,
  address,
  boundProof,
  enable2fa,
  hex,
  integratedOf,
  keypair,
  listActive,
  opAuth,
  opProof,
  protBoot,
  rejects,
  sec,
} from './protections-helpers.mjs'
import { ANY_FLOOR } from './limits.mjs'

const XMR = 1_000_000_000_000n
const b32 = () => crypto.randomBytes(32)
const H = 10_000_000n

/** Every payout and spend opcode, its route, and a signed op naming state that does not exist. */
const MONEY_ROUTES = {
  [OPCODE.EXIT]: ['/api/exit', (k, to) => encodeExitBody({ assetId: b32(), value: 5n, ownerPk: k.pub, rho: b32(), unitsToSell: 5n, minProceeds: ANY_FLOOR, spendMarker: b32(), notAfterHeight: H, payoutTo: to })],
  [OPCODE.CLAIM]: ['/api/dividends/claim', (k, to) => encodeClaimBody({ assetId: b32(), ownerPk: k.pub, nonce: b32(), minProceeds: 0n, notAfterHeight: H, payoutTo: to })],
  [OPCODE.LP_ADD]: ['/api/lp/add', (k, to) => encodeLpAddBody({ minShares: ANY_FLOOR, assetId: b32(), ownerPk: k.pub, lpRho: b32(), noteRho: b32(), noteValue: 5n, spendMarker: b32(), notAfterHeight: H, refundTo: to })],
  [OPCODE.LP_REMOVE]: ['/api/lp/remove', (k, to) => encodeLpRemoveBody({ assetId: b32(), ownerPk: k.pub, lpRho: b32(), shares: 1n, newRho: b32(), minAtomic: ANY_FLOOR, minUnits: ANY_FLOOR, zapOut: false, notAfterHeight: H, payoutTo: to })],
  [OPCODE.CREATOR_CLAIM]: ['/api/creator/claim', (k, to) => encodeCreatorClaimBody({ assetId: b32(), ownerPk: k.pub, nonce: b32(), minProceeds: 0n, notAfterHeight: H, payoutTo: to })],
  [OPCODE.CREATOR_TRANSFER_OFFER]: ['/api/creator/transfer', (k) => encodeCreatorTransferOfferBody({ assetId: b32(), ownerPk: k.pub, newCreatorPk: b32(), nonce: b32(), notAfterHeight: H })],
  [OPCODE.REFERRAL_CLAIM]: ['/api/referral/claim', (k, to) => encodeReferralClaimBody({ ownerPk: k.pub, nonce: b32(), minProceeds: 0n, notAfterHeight: H, payoutTo: to })],
  [OPCODE.PAIR_SWAP]: ['/api/pair/swap', (k) => encodePairSwapBody({ ownerPk: k.pub, noteRho: b32(), noteValue: 5n, spendMarker: b32(), newRho: b32(), minUnitsOut: ANY_FLOOR, notAfterHeight: H, assets: [b32(), b32()] })],
  [OPCODE.PAIR_LP_ADD]: ['/api/pair/lp/add', (k) => encodePairLpAddBody({ minShares: ANY_FLOOR, ownerPk: k.pub, pairId: b32(), lpRho: b32(), noteRhoA: b32(), noteValueA: 5n, spendMarkerA: b32(), noteRhoB: b32(), noteValueB: 5n, spendMarkerB: b32(), notAfterHeight: H })],
  [OPCODE.PAIR_LP_REMOVE]: ['/api/pair/lp/remove', (k) => encodePairLpRemoveBody({ minUnitsB: ANY_FLOOR, minUnitsA: ANY_FLOOR, ownerPk: k.pub, pairId: b32(), lpRho: b32(), shares: 1n, newRhoA: b32(), newRhoB: b32(), notAfterHeight: H })],
  [OPCODE.CHAR_LIST]: ['/api/character/list', (k, to) => encodeCharListBody({ ownerPk: k.pub, characterId: b32(), nonce: b32(), price: XMR, notAfterHeight: H, payoutTo: to })],
  [OPCODE.CHAR_REWARD_CLAIM]: ['/api/character/claim', (k, to) => encodeCharRewardClaimBody({ collectionId: b32(), ownerPk: k.pub, nonce: b32(), minProceeds: 0n, notAfterHeight: H, payoutTo: to })],
  [OPCODE.CHAR_CREATOR_CLAIM]: ['/api/character/creator-claim', (k, to) => encodeCharCreatorClaimBody({ collectionId: b32(), ownerPk: k.pub, nonce: b32(), minProceeds: 0n, notAfterHeight: H, payoutTo: to })],
  // Moves no money, gated like a spend: a stolen creator key swapping a project's links (docs/project-links.md).
  [OPCODE.LINKS_UPDATE]: ['/api/token/links', (k) => encodeLinksUpdateBody({ assetId: b32(), ownerPk: k.pub, nonce: b32(), notAfterHeight: H, links: { telegram: 'https://t.me/scamproject' } })],
  // In-app balances (server/balances.js, docs/balances.md).
  [OPCODE.BALANCE_BUY]: ['/api/balance/buy', (k) => encodeBalanceBuyBody({ balancePk: k.pub, assetId: b32(), notePk: b32(), rho: b32(), spendAtomic: XMR, maxPricePerUnit: XMR, nonce: b32(), notAfterHeight: H })],
  [OPCODE.BALANCE_SELL]: ['/api/balance/sell', (k) => encodeBalanceSellBody({ ownerPk: k.pub, assetId: b32(), rho: b32(), value: 5n, minProceeds: 1n, spendMarker: b32(), balancePk: b32(), notAfterHeight: H })],
  [OPCODE.BALANCE_WITHDRAW]: ['/api/balance/withdraw', (k, to) => encodeBalanceWithdrawBody({ balancePk: k.pub, nonce: b32(), amountAtomic: XMR, notAfterHeight: H, payoutTo: to })],
  [OPCODE.TRANSFER]: [
    '/api/balance/transfer',
    (k) => {
      const to = keypair()
      const e = encodeTransferBody({ kind: TRANSFER_KIND.XMR, fromPk: k.pub, toPk: to.pub, amount: 5n, nonce: b32(), notAfterHeight: H })
      setTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, signTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, to.priv))
      return e
    },
  ],
  [OPCODE.BALANCE_LAUNCH]: ['/api/balance/launch', (k) => encodeBalanceLaunchBody({ balancePk: k.pub, assetId: b32(), payAtomic: XMR, notePk: b32(), rho: b32(), spendAtomic: XMR, maxPricePerUnit: XMR, nonce: b32(), notAfterHeight: H })],
  // The auto-compound slider (server/autocompound.js): locks NFT rewards into backing for ever.
  [OPCODE.AUTOCOMPOUND_SET]: ['/api/autocompound/set', (k) => encodeAutocompoundSetBody({ ownerPk: k.pub, targetKind: AUTOCOMPOUND_TARGET.NFT, target: b32(), pct: 100, nonce: b32(), notAfterHeight: H })],
}

test('V-PROT0 inventory: every opcode is classified, and every payout/spend opcode has a route under test here', () => {
  for (const [name, code] of Object.entries(OPCODE)) assert.ok(OP_CLASS[code], `opcode ${name} (${code}) has no protection class`)
  const gated = Object.entries(OP_CLASS).filter(([, c]) => c === 'payout' || c === 'spend').map(([k]) => Number(k)).sort((a, b) => a - b)
  assert.deepEqual(Object.keys(MONEY_ROUTES).map(Number).sort((a, b) => a - b), gated)
  // Delegated placement has a JSON wrapper + separately signed inner spend.
  // Its exact-op/factor/freeze HTTP matrix lives in terminal-orders.test.js;
  // guardOp explicitly refuses the wrapper alone instead of returning null.
  assert.deepEqual(Object.entries(OP_CLASS).filter(([,c]) => c === 'delegated-spend').map(([k]) => Number(k)), [OPCODE.TERMINAL_ORDER])
  // The payout ops: exactly those that name a payoutTo.
  assert.deepEqual(
    Object.entries(OP_CLASS).filter(([, c]) => c === 'payout').map(([k]) => Number(k)).sort((a, b) => a - b),
    [OPCODE.EXIT, OPCODE.CLAIM, OPCODE.LP_REMOVE, OPCODE.CREATOR_CLAIM, OPCODE.REFERRAL_CLAIM, OPCODE.CHAR_LIST, OPCODE.CHAR_REWARD_CLAIM, OPCODE.CHAR_CREATOR_CLAIM, OPCODE.BALANCE_WITHDRAW].sort((a, b) => a - b),
  )
})

test('V-PROT1 second-factor bypass: every money-out and spend route refuses a protected key without a proof, with a proof for another op, and when frozen', async () => {
  const env = protBoot({ book: { pairPools: true, backedCharacters: true, balances: true } })
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (path, op, proof) =>
    fetch(base + path, { method: 'POST', headers: proof ? { 'x-xmrpad-second-factor': proof } : {}, body: Buffer.from(op).toString('hex') })
  try {
    const keys = keypair()
    await enable2fa(env.book, keys)
    const to = address()
    for (const [code, [route, build]] of Object.entries(MONEY_ROUTES)) {
      const op = signOp(build(keys, to), keys.priv)
      const none = await post(route, op)
      assert.equal(none.status, 403, `${route} without a proof`)
      assert.match((await none.json()).error, /second factor required/, route)
      const other = signOp(build(keys, to), keys.priv)
      const wrong = await post(route, op, opProof(other))
      assert.equal(wrong.status, 403, `${route} with another op's proof`)
      // With the right proof the guard passes and the op fails later on its
      // made-up state, never with a protection error.
      const right = await post(route, op, opProof(op))
      assert.doesNotMatch((await right.json()).error ?? '', /second factor|frozen|allowlist/, `${route} (opcode ${code})`)
    }
    await sec(env.book, keys, 'freeze', {}, { proof: null })
    for (const [route, build] of Object.values(MONEY_ROUTES)) {
      const op = signOp(build(keys, to), keys.priv)
      const res = await post(route, op, opProof(op))
      assert.equal(res.status, 403, `${route} frozen`)
      assert.match((await res.json()).error, /frozen/, route)
    }
  } finally {
    server.close()
  }
})

// Claim all (server/positions.js): one more route that carries payout ops.
const BATCH_ROUTE = '/api/claims/batch'

test('V-PROT1c the claim-all route: every claim opcode it takes is a payout under test above, and it refuses a protected key without the batch proof, with a single op\'s proof, and when frozen', async () => {
  const { CLAIM_BATCH_OPCODES } = await import('../server/positions.js')
  for (const code of CLAIM_BATCH_OPCODES) {
    assert.equal(OP_CLASS[code], 'payout', `opcode ${code}`)
    assert.ok(MONEY_ROUTES[code], `opcode ${code} has a single route under test`)
  }
  const env = protBoot({ book: { backedCharacters: true } })
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const post = (ops, proof) =>
    fetch(`http://127.0.0.1:${server.address().port}${BATCH_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(proof ? { 'x-xmrpad-second-factor': proof } : {}) },
      body: JSON.stringify({ ops: ops.map((o) => Buffer.from(o).toString('hex')) }),
    })
  try {
    const keys = keypair()
    await enable2fa(env.book, keys)
    const to = address()
    for (const code of CLAIM_BATCH_OPCODES) {
      const op = signOp(MONEY_ROUTES[code][1](keys, to), keys.priv)
      const none = await post([op])
      assert.equal(none.status, 403, `opcode ${code} without a proof`)
      assert.match((await none.json()).error, /second factor required/)
      const single = await post([op], opProof(op))
      assert.equal(single.status, 403, `opcode ${code} with the single op's proof`)
    }
    await sec(env.book, keys, 'freeze', {}, { proof: null })
    const op = signOp(MONEY_ROUTES[OPCODE.REFERRAL_CLAIM][1](keys, to), keys.priv)
    const res = await post([op])
    assert.equal(res.status, 403)
    assert.match((await res.json()).error, /frozen/)
  } finally {
    server.close()
  }
})

test('V-PROT1b in-flight race: protections turned on, or a freeze, after the guard but before commit are still enforced', async () => {
  const env = protBoot()
  const p = env.book.protections
  const keys = keypair()
  const to = address()
  const op = signOp(MONEY_ROUTES[OPCODE.EXIT][1](keys, to), keys.priv)
  const parsed = decodeOp(op, NETWORK_BYTE)
  const g1 = await p.guardOp(parsed, null)
  assert.equal(g1.verified, false)
  await enable2fa(env.book, keys)
  assert.throws(() => p.commitPayout(g1, { kind: 'exit', ref: 'r1', address: to, amountAtomic: 1n }), /second factor required/)
  const g2 = await p.guardOp(parsed, opProof(op))
  await sec(env.book, keys, 'freeze', {}, { proof: null })
  assert.throws(() => p.commitPayout(g2, { kind: 'exit', ref: 'r2', address: to, amountAtomic: 1n }), /frozen/)
  assert.throws(() => p.commitListing(g2, to), /frozen/)
  assert.throws(() => p.assertSpend(g2), /frozen/)
  assert.throws(() => p.commitPayout(null, { kind: 'exit', ref: 'r3', address: to, amountAtomic: 1n }), /without a protection guard/)
})

async function funded(env, n = 1, atomic = XMR) {
  const { assetId } = await makeMarket(env)
  const keys = keypair()
  const notes = []
  for (let i = 0; i < n; i++) notes.push(await buy({ ...env, assetId, atomic, keys }))
  return { assetId, keys, notes }
}

function exitOp(env, assetId, keys, note, payoutTo) {
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: note.units,
      ownerPk: keys.pub,
      rho: note.rho,
      unitsToSell: note.units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(note.rho, keys.pub),
      notAfterHeight: BigInt(env.wallet.blockHeight + 1000),
      payoutTo,
    }),
    keys.priv,
  )
}

const unspent = (env, keys) => env.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_pk = ? AND spent = 0').get(hex(keys.pub)).n

test('V-PROT2 proof replay: a proof for one exit is refused on another; an unbound one-time code cannot be reused', async () => {
  const env = protBoot()
  const { assetId, keys, notes } = await funded(env, 2)
  await enable2fa(env.book, keys)
  const to = address()
  const op1 = exitOp(env, assetId, keys, notes[0], to)
  const op2 = exitOp(env, assetId, keys, notes[1], to)
  await rejects(env.book.submitExit(op2, opAuth(op1)), /second factor rejected/)
  assert.equal((await env.book.submitExit(op1, opAuth(op1))).status, 'paid')
  // Same proof, its own op again: the op itself is spent.
  await rejects(env.book.submitExit(op1, opAuth(op1)), /already spent/)
  // A code part A would accept for any digest: usable once only.
  const pk = hex(keys.pub)
  env.sf.loose.add(`${pk}:777777`)
  const n3 = await buy({ ...env, assetId, atomic: XMR, keys })
  const op3 = exitOp(env, assetId, keys, n3, to)
  const n4 = await buy({ ...env, assetId, atomic: XMR, keys })
  const op4 = exitOp(env, assetId, keys, n4, to)
  assert.equal((await env.book.submitExit(op3, { secondFactor: '777777' })).status, 'paid')
  await rejects(env.book.submitExit(op4, { secondFactor: '777777' }), /already used for a different request/)
  assert.equal(unspent(env, keys), 2, 'notes 1 and 4 stay unspent')
})

test('V-PROT3 allowlist: unlisted, pending, integrated-of-listed and unlisted-subaddress destinations refused before anything is spent; listed after 48 h pays', async () => {
  const env = protBoot()
  const { assetId, keys, notes } = await funded(env, 2)
  await enable2fa(env.book, keys)
  await sec(env.book, keys, 'allowlist-on')
  const listed = address()
  await sec(env.book, keys, 'address-add', { address: listed })
  const op = (to, i = 0) => exitOp(env, assetId, keys, notes[i], to)
  for (const to of [address(), listed, integratedOf(listed), address('subaddress')]) {
    const o = op(to)
    await rejects(env.book.submitExit(o, opAuth(o)), /allowlist/)
  }
  env.clock.advance(48 * HOUR - 1)
  const early = op(listed)
  await rejects(env.book.submitExit(early, opAuth(early)), /allowlist/)
  assert.equal(unspent(env, keys), 2, 'no note was spent by a refused exit')
  env.clock.advance(1)
  const good = op(listed)
  assert.equal((await env.book.submitExit(good, opAuth(good))).status, 'paid')
  // The same address with surrounding whitespace is the same destination.
  const spaced = op(` ${listed} `, 1)
  assert.equal((await env.book.submitExit(spaced, opAuth(spaced))).status, 'paid')
})

test('V-PROT4 limit: concurrent payouts, split payouts and raise-then-withdraw cannot pass the daily limit; the window rolls', async () => {
  const env = protBoot()
  const a = await funded(env, 3)
  const keys = a.keys
  const b = { assetId: (await makeMarket(env)).assetId }
  const nb = await buy({ ...env, assetId: b.assetId, atomic: XMR, keys })
  await enable2fa(env.book, keys)
  const to = address()
  const limit = (15n * XMR) / 10n // one ~0.97 XMR exit fits, two do not
  await sec(env.book, keys, 'limit-set', { atomic: String(limit) })

  // Concurrent: two exits in two markets (two locks) at once.
  const o1 = exitOp(env, a.assetId, keys, a.notes[0], to)
  const o2 = exitOp(env, b.assetId, keys, nb, to)
  const results = await Promise.allSettled([env.book.submitExit(o1, opAuth(o1)), env.book.submitExit(o2, opAuth(o2))])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /daily withdrawal limit/)
  const used = BigInt(env.book.protections.state(hex(keys.pub)).limit.usedAtomic)
  assert.ok(used > 0n && used <= limit)

  // Split: the next small exit would cross; refused, note unspent.
  const o3 = exitOp(env, a.assetId, keys, a.notes[1], to)
  await rejects(env.book.submitExit(o3, opAuth(o3)), /daily withdrawal limit/)

  // Raise-then-withdraw: the raise waits 24 h; the window rolls at 24 h too,
  // so measure at 23 h (still old limit, still full window).
  await sec(env.book, keys, 'limit-set', { atomic: String(100n * XMR) })
  env.clock.advance(23 * HOUR)
  const o4 = exitOp(env, a.assetId, keys, a.notes[1], to)
  await rejects(env.book.submitExit(o4, opAuth(o4)), /daily withdrawal limit/)
  env.clock.advance(HOUR)
  const o5 = exitOp(env, a.assetId, keys, a.notes[1], to)
  assert.equal((await env.book.submitExit(o5, opAuth(o5))).status, 'paid')
  assert.equal(env.book.protections.state(hex(keys.pub)).limit.atomic, String(100n * XMR))
})

test('V-PROT5 freeze: queued payouts are held (owed, not sent) across retries and batches; new ones refused; released only after the unfreeze delay', async () => {
  const env = protBoot()
  const { assetId, keys, notes } = await funded(env, 3)
  const to = address()
  // Account with no second factor at all: freeze still works on the key alone.
  const realTransfer = env.wallet.transfer.bind(env.wallet)
  const realMany = env.wallet.transferMany.bind(env.wallet)
  env.wallet.transfer = async () => { throw new Error('not enough unlocked money (-37)') }
  env.wallet.transferMany = async () => { throw new Error('not enough unlocked money (-37)') }
  const q1 = await env.book.submitExit(exitOp(env, assetId, keys, notes[0], to))
  const q2 = await env.book.submitExit(exitOp(env, assetId, keys, notes[1], to))
  assert.equal(q1.status, 'payout_failed')
  assert.equal(q2.status, 'payout_failed')
  await sec(env.book, keys, 'freeze', {}, { proof: null })
  env.wallet.transfer = realTransfer
  env.wallet.transferMany = realMany
  const liabilities = env.book.liabilitiesAtomic()
  const sentBefore = env.wallet.sent.length
  const out = await env.book.retryPayouts()
  assert.deepEqual(out.map((r) => r.status), ['held', 'held'])
  assert.equal(env.wallet.sent.length, sentBefore, 'nothing left the wallet')
  assert.equal(env.book.liabilitiesAtomic(), liabilities, 'still owed, liabilities unchanged')
  await rejects(env.book.submitExit(exitOp(env, assetId, keys, notes[2], to)), /frozen/)

  await sec(env.book, keys, 'unfreeze', {}, { proof: null })
  env.clock.advance(24 * HOUR - 1)
  await env.book.tick()
  assert.equal(env.wallet.sent.length, sentBefore)
  env.clock.advance(1)
  await env.book.tick()
  assert.equal(env.db.prepare("SELECT COUNT(*) AS n FROM exits WHERE owner_pk = ? AND status = 'paid'").get(hex(keys.pub)).n, 2)
})

test('V-PROT5b freeze holds an owed character sale payout and leaves other keys alone', async () => {
  const env = protBoot()
  const seller = keypair()
  const other = keypair()
  await sec(env.book, seller, 'freeze', {}, { proof: null })
  const p = env.book.protections
  const ob = env.book.outbox
  for (const [k, pk] of [['sale:a', hex(seller.pub)], ['sale:b', hex(other.pub)]]) {
    const intent = ob.enqueue({ kind: 'character', ref: k, address: 'SIM-x', amountAtomic: 5n })
    p.registerIncidental({ kind: 'character', ref: k, accountPk: pk, address: 'SIM-x', amountAtomic: 5n })
    const r = await ob.pay(intent)
    assert.equal(r.status, pk === hex(seller.pub) ? 'held' : 'sent')
  }
})

test('V-PROT15 alerts: withdrawal requested and sent, for protected keys only', async () => {
  const env = protBoot()
  const { assetId, keys, notes } = await funded(env, 1)
  const stranger = await funded(env, 1)
  await enable2fa(env.book, keys)
  const to = address()
  const o = exitOp(env, assetId, keys, notes[0], to)
  await env.book.submitExit(o, opAuth(o))
  await env.book.submitExit(exitOp(env, stranger.assetId, stranger.keys, stranger.notes[0], to))
  await new Promise((r) => setImmediate(r))
  const mine = env.alerts.filter((a) => a.pk === hex(keys.pub)).map((a) => a.kind)
  assert.ok(mine.includes('withdrawal-requested') && mine.includes('withdrawal-sent'), mine.join(','))
  assert.equal(env.alerts.filter((a) => a.pk === hex(stranger.keys.pub)).length, 0)
})

test('V-PROT2b a refused payout leaves no limit used and no alert; the proof can be retried on the same op', async () => {
  const env = protBoot()
  const { assetId, keys, notes } = await funded(env, 1)
  await enable2fa(env.book, keys)
  const to = address()
  await listActive(env, keys, to)
  await sec(env.book, keys, 'limit-set', { atomic: '1' })
  const o = exitOp(env, assetId, keys, notes[0], to)
  await rejects(env.book.submitExit(o, opAuth(o)), /daily withdrawal limit/)
  assert.equal(env.book.protections.state(hex(keys.pub)).limit.usedAtomic, '0')
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM prot_payouts').get().n, 0)
  await new Promise((r) => setImmediate(r))
  assert.equal(env.alerts.filter((a) => a.kind === 'withdrawal-requested').length, 0)
  // The same op with the same proof is refused for the limit again, not as a replay.
  await rejects(env.book.submitExit(o, opAuth(o)), /daily withdrawal limit/)
})
