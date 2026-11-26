// Guardrails for a mainnet-like dry run on stagenet: a per-market cap on what
// one market holds, a team-only allowlist of keys and addresses, and a
// confirmation floor that refuses to start on mainnet.
//
// Everything runs against the simulated wallet; the mainnet floor is checked
// in a child process because config.js validates once, at import.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { createServer } from '../server/index.js'
import { SimWallet } from '../server/wallet.js'
import { Safety } from '../server/safety.js'
import { Allowlist, parseAllowlist } from '../server/allowlist.js'
import {
  encodeClaimBody,
  encodeCreatorClaimBody,
  encodeExitBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function launch({ options = {}, safety = null } = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  book.refreshFeeEstimate = async () => null
  if (safety) book.safety = new Safety(db, { secondary: null, ...safety })
  const created = await book.createMarket({
    name: 'Guardrails',
    symbol: `GR${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ...options,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, assetId: created.assetId }
}

function orderOp(assetId, { keys = keypair(), refundTo = 'SIM-refund', maxPricePerUnit = NO_PRICE_CAP } = {}) {
  const rho = crypto.randomBytes(32)
  return {
    keys,
    rho,
    op: signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo }), keys.priv),
  }
}

async function pay(book, wallet, placed, atomic) {
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const touched = await book.settleOrders()
  return touched.find((t) => t.orderId === placed.orderId)
}

async function buy(book, wallet, assetId, atomic, opts = {}) {
  const o = orderOp(assetId, opts)
  const placed = await book.submitOrder(o.op)
  const result = await pay(book, wallet, placed, atomic)
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  return { ...o, placed, result }
}

function exitOp(assetId, bought, payoutTo) {
  const units = bought.result.unitsOut
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: units,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 0n,
      payoutTo,
    }),
    bought.keys.priv,
  )
}

async function lpAddOp(wallet, assetId, { keys = keypair(), refundTo = 'SIM-lp-refund' } = {}) {
  const height = await wallet.height()
  return signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      lpRho: crypto.randomBytes(32),
      noteRho: null,
      noteValue: 0n,
      spendMarker: null,
      minShares: ANY_FLOOR,
      notAfterHeight: BigInt(height + 100),
      refundTo,
    }),
    keys.priv,
  )
}

const lpRemoveOp = (assetId, keys, payoutTo) =>
  signOp(
    encodeLpRemoveBody({
      minUnits: ANY_FLOOR,
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      lpRho: crypto.randomBytes(32),
      shares: 1n,
      newRho: crypto.randomBytes(32),
      minAtomic: ANY_FLOOR,
      zapOut: false,
      notAfterHeight: 1_000_000n,
      payoutTo,
    }),
    keys.priv,
  )

const claimLike = (encode) => (assetId, keys, payoutTo) =>
  signOp(
    encode({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      nonce: crypto.randomBytes(32),
      minProceeds: 0n,
      notAfterHeight: 1_000_000n,
      payoutTo,
    }),
    keys.priv,
  )
const claimOp = claimLike(encodeClaimBody)
const creatorClaimOp = claimLike(encodeCreatorClaimBody)

async function serve(book) {
  const server = createServer({ db: book.db, wallet: book.wallet, book, directory: null })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    get: async (p) => {
      const res = await fetch(base + p)
      return { status: res.status, text: await res.text() }
    },
    close: () => new Promise((r) => server.close(r)),
  }
}

const is403 = (err) => err.status === 403 && /team-only dry run/.test(err.message)
const not403 = (err) => err.status !== 403

// ================================================================ per-market cap

test('market cap: a market holding its cap refuses new orders; exits stay open', async () => {
  const { book, wallet, assetId, db } = await launch()
  const bought = await buy(book, wallet, assetId, 20_000_000_000n)
  assert.equal(bought.result.status, 'filled')
  const held = Safety.marketHeld(book.market(assetId))
  book.safety = new Safety(db, { maxMarketAtomic: held, secondary: null })

  await assert.rejects(book.submitOrder(orderOp(assetId).op), (err) => err.status === 503 && /market has reached its cap/.test(err.message))

  const exit = await book.submitExit(exitOp(assetId, bought, 'SIM-exit'))
  assert.equal(exit.status, 'paid', 'a cap never traps a holder')

  // Below the cap again, orders reopen.
  assert.ok(Safety.marketHeld(book.market(assetId)) < held)
  assert.ok((await book.submitOrder(orderOp(assetId).op)).orderId)
})

test('market cap: a buy arriving near the cap fills up to the headroom and the rest is returned', async () => {
  const { book, wallet, assetId, db } = await launch()
  await buy(book, wallet, assetId, 20_000_000_000n)
  const before = Safety.marketHeld(book.market(assetId))
  const headroom = 5_000_000_000n
  book.safety = new Safety(db, { maxMarketAtomic: before + headroom, secondary: null })

  const paid = 25_000_000_000n
  const b = await buy(book, wallet, assetId, paid, { refundTo: 'SIM-market-capped' })
  assert.equal(b.result.status, 'filled')
  assert.ok(b.result.spentAtomic <= headroom, 'no more than the headroom bought anything')
  assert.ok(Safety.marketHeld(book.market(assetId)) <= before + headroom, 'the market stays within its cap')
  const change = wallet.sent.find((s) => s.address === 'SIM-market-capped')
  assert.ok(change, 'the remainder was returned')
  assert.equal(change.amount, paid - b.result.spentAtomic)
})

test('market cap: an order placed before the cap filled up is refunded whole when it arrives', async () => {
  const { book, wallet, assetId, db } = await launch()
  const late = orderOp(assetId, { refundTo: 'SIM-late' })
  const placed = await book.submitOrder(late.op)
  await buy(book, wallet, assetId, 20_000_000_000n)
  book.safety = new Safety(db, { maxMarketAtomic: Safety.marketHeld(book.market(assetId)), secondary: null })

  const r = await pay(book, wallet, placed, 10_000_000_000n)
  assert.equal(r.status, 'refunded')
  assert.match(r.reason, /reached its cap/)
  assert.ok(wallet.sent.find((s) => s.address === 'SIM-late'))
})

test('market cap: a sealed bid that would cross the cap, counting bids already locked, is refunded whole', async () => {
  const cap = 5_000_000_000n
  const { book, wallet, assetId } = await launch({
    options: { modes: { fill: 'sealed' } },
    safety: { maxMarketAtomic: cap },
  })
  const limit = 10n ** 12n
  const first = await pay(book, wallet, await book.submitOrder(orderOp(assetId, { maxPricePerUnit: limit }).op), 2_000_000_000n)
  assert.equal(first.status, 'bid_locked')

  const second = await pay(
    book,
    wallet,
    await book.submitOrder(orderOp(assetId, { maxPricePerUnit: limit, refundTo: 'SIM-sealed-over' }).op),
    4_000_000_000n,
  )
  assert.equal(second.status, 'refunded', '2 locked + 4 arriving > 5 cap')
  assert.match(second.reason, /past its cap/)
})

test('market cap: a liquidity deposit that would cross the cap is refunded whole; at the cap deposits are refused', async () => {
  const { book, wallet, assetId, db } = await launch({ options: { modes: { venue: 'pool' }, seedAtomic: 2n * XMR } })
  assert.equal(book.market(assetId).graduated, true)
  const held = Safety.marketHeld(book.market(assetId))
  book.safety = new Safety(db, { maxMarketAtomic: held + XMR / 10n, secondary: null })

  const placed = await book.submitLpAdd(await lpAddOp(wallet, assetId, { refundTo: 'SIM-lp-over' }))
  const r = await pay(book, wallet, placed, XMR)
  assert.equal(r.status, 'refunded')
  assert.match(r.reason, /past its cap/)
  assert.equal(Safety.marketHeld(book.market(assetId)), held, 'nothing was added')

  book.safety = new Safety(db, { maxMarketAtomic: held, secondary: null })
  await assert.rejects(book.submitLpAdd(await lpAddOp(wallet, assetId)), (err) => err.status === 503 && /cap/.test(err.message))
})

// ================================================================ allowlist

function listFile(t, doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-allow-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'allow.json')
  fs.writeFileSync(file, JSON.stringify(doc))
  return file
}

test('allowlist: parsing refuses malformed files, and a bad file refuses to boot', (t) => {
  assert.throws(() => parseAllowlist('{'), /not valid JSON/)
  assert.throws(() => parseAllowlist('[]'), /must be an object/)
  assert.throws(() => parseAllowlist('{"keys":["nothex"]}'), /64 hex/)
  assert.throws(() => parseAllowlist('{"addresses":[""]}'), /non-empty/)
  const ok = parseAllowlist(JSON.stringify({ keys: ['AB'.repeat(32)], addresses: [' SIM-x '] }))
  assert.ok(ok.keys.has('ab'.repeat(32)), 'keys are case-folded')
  assert.ok(ok.addresses.has('SIM-x'))

  assert.throws(() => new Allowlist(path.join(os.tmpdir(), `missing-${crypto.randomUUID()}.json`)), /refusing to start/)
  const bad = listFile(t, {})
  fs.writeFileSync(bad, '{not json')
  const r = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "const {openDb}=await import('./server/db.js'); const {Book}=await import('./server/book.js'); const {SimWallet}=await import('./server/wallet.js'); new Book(openDb(':memory:'), new SimWallet()); console.log('started')",
    ],
    { env: { ...process.env, XMRPAD_NETWORK: 'stagenet', XMRPAD_ALLOWLIST_FILE: bad }, encoding: 'utf8' },
  )
  assert.notEqual(r.status, 0, 'a malformed allowlist must stop the book from starting')
  assert.match(r.stderr, /refusing to start/)
})

test('allowlist unset: nothing is restricted', async () => {
  const { book, wallet, assetId } = await launch()
  assert.equal(book.safety.allowlist.enabled, false)
  const bought = await buy(book, wallet, assetId, 20_000_000_000n, { refundTo: 'SIM-anyone' })
  assert.equal(bought.result.status, 'filled')
  assert.equal((await book.submitExit(exitOp(assetId, bought, 'SIM-anywhere'))).status, 'paid')
  assert.deepEqual(book.safety.status({ liabilitiesAtomic: 0n }).allowlist.enabled, false)
})

test('allowlist: orders need a listed key and a listed refund address', async (t) => {
  const { book, wallet, assetId } = await launch()
  const team = keypair()
  book.safety.allowlist = new Allowlist(listFile(t, { keys: [hex(team.pub)], addresses: ['SIM-team'] }))

  await assert.rejects(book.submitOrder(orderOp(assetId, { refundTo: 'SIM-team' }).op), is403)
  await assert.rejects(book.submitOrder(orderOp(assetId, { keys: team, refundTo: 'SIM-stranger' }).op), (err) => is403(err) && /refund address/.test(err.message))
  const ok = await buy(book, wallet, assetId, 20_000_000_000n, { keys: team, refundTo: 'SIM-team' })
  assert.equal(ok.result.status, 'filled')
  assert.ok((await book.submitOrder(orderOp(assetId, { keys: team, refundTo: '' }).op)).orderId, 'no refund address names nothing to check')
})

test('allowlist: exits by the note owner are never refused for the key, only for an unlisted payout address', async (t) => {
  const { book, wallet, assetId } = await launch()
  // Bought before the list existed, by a key that will never be on it.
  const outsider = await buy(book, wallet, assetId, 20_000_000_000n)
  book.safety.allowlist = new Allowlist(listFile(t, { keys: [], addresses: ['SIM-team'] }))

  await assert.rejects(book.submitExit(exitOp(assetId, outsider, 'SIM-elsewhere')), (err) => is403(err) && /payout address/.test(err.message))
  const exit = await book.submitExit(exitOp(assetId, outsider, 'SIM-team'))
  assert.equal(exit.status, 'paid')
})

test('allowlist: liquidity deposits need a listed key and refund address; withdrawals only a listed payout address', async (t) => {
  const { book, wallet, assetId } = await launch({ options: { modes: { venue: 'pool' }, seedAtomic: 2n * XMR } })
  const team = keypair()
  book.safety.allowlist = new Allowlist(listFile(t, { keys: [hex(team.pub)], addresses: ['SIM-team'] }))

  await assert.rejects(book.submitLpAdd(await lpAddOp(wallet, assetId, { refundTo: 'SIM-team' })), is403)
  await assert.rejects(book.submitLpAdd(await lpAddOp(wallet, assetId, { keys: team, refundTo: 'SIM-other' })), is403)
  assert.ok((await book.submitLpAdd(await lpAddOp(wallet, assetId, { keys: team, refundTo: 'SIM-team' }))).orderId)

  const stranger = keypair()
  await assert.rejects(book.submitLpRemove(lpRemoveOp(assetId, stranger, 'SIM-other')), is403)
  // A listed payout gets past the allowlist whatever the key; it then fails
  // for its own reason (no such position), not for the list.
  await assert.rejects(book.submitLpRemove(lpRemoveOp(assetId, stranger, 'SIM-team')), not403)
})

test('allowlist: dividend and creator claims need a listed key and a listed payout address', async (t) => {
  const { book, assetId } = await launch()
  const team = keypair()
  book.safety.allowlist = new Allowlist(listFile(t, { keys: [hex(team.pub)], addresses: ['SIM-team'] }))
  for (const [name, make, submit] of [
    ['claim', claimOp, (op) => book.submitClaim(op)],
    ['creator claim', creatorClaimOp, (op) => book.submitCreatorClaim(op)],
  ]) {
    await assert.rejects(submit(make(assetId, keypair(), 'SIM-team')), is403, `${name}: unlisted key`)
    await assert.rejects(submit(make(assetId, team, 'SIM-other')), is403, `${name}: unlisted payout`)
    await assert.rejects(submit(make(assetId, team, 'SIM-team')), not403, `${name}: listed passes the list`)
  }
})

test('allowlist: market creation needs a listed creator key in the identity', async (t) => {
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  book.refreshFeeEstimate = async () => null
  const team = keypair()
  book.safety.allowlist = new Allowlist(listFile(t, { keys: [hex(team.pub)], addresses: [] }))

  await assert.rejects(book.createMarket({ name: 'No key', symbol: 'NOKEY' }), (err) => is403(err) && /identity\.creator\.pubkey/.test(err.message))
  await assert.rejects(
    book.createMarket({ name: 'Stranger', symbol: 'STRNG', identity: { creator: { pubkey: hex(keypair().pub) } } }),
    is403,
  )
  const ok = await book.createMarket({ name: 'Team', symbol: 'TEAM', identity: { creator: { pubkey: hex(team.pub) } } })
  assert.equal(ok.status, 'awaiting_fee')
})

test('allowlist: an edited file is picked up; a broken edit keeps the last good list', async (t) => {
  const { book, assetId } = await launch()
  const team = keypair()
  const late = keypair()
  const file = listFile(t, { keys: [hex(team.pub)], addresses: ['SIM-team'] })
  book.safety.allowlist = new Allowlist(file)
  await assert.rejects(book.submitOrder(orderOp(assetId, { keys: late, refundTo: 'SIM-team' }).op), is403)

  const bump = (s) => fs.utimesSync(file, new Date(Date.now() + s * 1000), new Date(Date.now() + s * 1000))
  fs.writeFileSync(file, JSON.stringify({ keys: [hex(team.pub), hex(late.pub)], addresses: ['SIM-team'] }))
  bump(10)
  assert.ok((await book.submitOrder(orderOp(assetId, { keys: late, refundTo: 'SIM-team' }).op)).orderId)

  fs.writeFileSync(file, '{broken')
  bump(20)
  assert.ok((await book.submitOrder(orderOp(assetId, { keys: late, refundTo: 'SIM-team' }).op)).orderId, 'last good list kept')
  assert.match(book.safety.allowlist.status().reloadError, /not valid JSON/)
})

// ================================================================ health

test('health surfaces the per-market cap and the allowlist state, never its entries', async (t) => {
  const { book, wallet, assetId, db } = await launch()
  await buy(book, wallet, assetId, 20_000_000_000n)
  const team = keypair()
  const held = Safety.marketHeld(book.market(assetId))
  book.safety = new Safety(db, {
    maxMarketAtomic: held,
    secondary: null,
    allowlist: new Allowlist(listFile(t, { keys: [hex(team.pub)], addresses: ['SIM-secret-team-address'] })),
  })

  const http = await serve(book)
  t.after(http.close)
  const res = await http.get('/api/health')
  assert.equal(res.status, 200)
  const safety = JSON.parse(res.text).data.safety
  assert.equal(String(safety.caps.maxMarketLiabilitiesAtomic), String(held))
  assert.equal(safety.caps.marketsAtCap, 1)
  assert.equal(safety.allowlist.enabled, true)
  assert.equal(safety.allowlist.keys, 1)
  assert.equal(safety.allowlist.addresses, 1)
  assert.ok(!res.text.includes(hex(team.pub)), 'no key in health')
  assert.ok(!res.text.includes('SIM-secret-team-address'), 'no address in health')

  book.safety = new Safety(db, { secondary: null })
  const open = JSON.parse((await http.get('/api/health')).text).data.safety
  assert.equal(open.caps.maxMarketLiabilitiesAtomic, null)
  assert.equal(open.allowlist.enabled, false)
})

// ================================================================ mainnet floor

const probe = (env) =>
  spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server/config.js'); console.log('ok')"], {
    env: {
      ...process.env,
      XMRPAD_TEST_CREATE_FEE_ATOMIC: '',
      XMRPAD_TEST_MIN_BUY_ATOMIC: '',
      XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '',
      XMRPAD_CONFIRMATIONS: '',
      XMRPAD_EXIT_FINALITY: '',
      ...env,
    },
    encoding: 'utf8',
  })

test('mainnet refuses to start below 10 deposit confirmations or 15 exit finality, with no override', () => {
  assert.equal(probe({ XMRPAD_NETWORK: 'mainnet' }).status, 0, 'defaults start')
  assert.equal(probe({ XMRPAD_NETWORK: 'mainnet', XMRPAD_CONFIRMATIONS: '10', XMRPAD_EXIT_FINALITY: '15' }).status, 0)
  for (const env of [
    { XMRPAD_CONFIRMATIONS: '9' },
    { XMRPAD_EXIT_FINALITY: '14' },
    { XMRPAD_CONFIRMATIONS: '10', XMRPAD_EXIT_FINALITY: '12' },
  ]) {
    const r = probe({ XMRPAD_NETWORK: 'mainnet', ...env })
    assert.notEqual(r.status, 0, `${JSON.stringify(env)} must be refused on mainnet`)
    assert.match(r.stderr, /refusing to start on mainnet/)
  }
  // A test network may run lower for a quick drill.
  assert.equal(probe({ XMRPAD_NETWORK: 'stagenet', XMRPAD_CONFIRMATIONS: '3', XMRPAD_EXIT_FINALITY: '12' }).status, 0)
})
