// The signed rules manifest and its change delay (server/rules.js).
//
// What is pinned here: a change that raises what users pay or risk is queued
// with notice and NOT enforced early; protective changes apply at once; a
// mixed change is split; a revert cancels; the history is signed and
// hash-linked and the offline verifier catches tampering; every receipt names
// the rules version it executed under; exits run under the old rules during
// the notice period.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { createServer } from '../server/index.js'
import { verifyReceipt, signReceipt, loadOperatorKey } from '../server/receipts.js'
import {
  BOOT_CONFIG,
  Rules,
  activeAt,
  classifyChange,
  diffRules,
  rulesFrom,
  signRules,
  telegramNotifier,
  verifyRulesHistory,
  waiverMessage,
} from '../server/rules.js'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { FEES, NETWORK_BYTE, validateRulesNotice } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
// The configured default create fee, and a raise of it (a risky change).
const CREATE_FEE = BOOT_CONFIG.createFeeAtomic
const RAISED_CREATE_FEE = CREATE_FEE * 2n
const HOUR = 3_600_000
const run = promisify(execFile)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

const cfg = (over = {}) => rulesFrom({ ...BOOT_CONFIG, ...over })

/** A controllable clock shared by every book booted on one database. */
function harness() {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const boot = (over = null, extra = {}) =>
    new Book(db, wallet, null, null, {
      rulesOptions: { now: () => clock.t, notify: null, ...(over ? { config: cfg(over) } : {}), ...extra },
    })
  return { clock, db, wallet, boot }
}

/** Keep the shared FEES object as the rest of this process expects it. */
const restoreFees = (t) => {
  const bps = FEES.buyBps
  t.after(() => {
    FEES.buyBps = bps
  })
}

async function activeMarket(book, wallet, over = {}) {
  const created = await book.createMarket({ name: 'Rules Coin', symbol: `RC${crypto.randomBytes(2).toString('hex').toUpperCase()}`, ...over })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(book.depositConfirmations)
  await book.tick()
  assert.equal(book.market(created.assetId).status, 'active')
  return created
}

async function fill(book, wallet, assetId, atomic = 2n * XMR) {
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const placed = await book.submitOrder(
    signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-r' }), keys.priv),
  )
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(book.depositConfirmations)
  await book.settleOrders()
  const order = book.orderStatus(placed.orderId)
  assert.equal(order.status, 'filled', order.reason)
  return { keys, rho, order }
}

const exitOp = (assetId, { keys, rho, order }) =>
  signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: order.unitsFilled,
      ownerPk: keys.pub,
      rho,
      unitsToSell: order.unitsFilled,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(rho, keys.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-seller',
    }),
    keys.priv,
  )

// ---------------------------------------------------------------- classify

test('raise-vs-protect classification, field by field', () => {
  const pk = 'ab'.repeat(32)
  const rows = [
    ['fees.platformBps', '100', '150', 'risk'],
    ['fees.platformBps', '100', '50', 'protect'],
    ['fees.maxTotalBps', '600', '800', 'risk'],
    ['fees.maxTotalBps', '600', '500', 'protect'],
    ['fees.creatorMaxBps', '500', '700', 'risk'],
    ['fees.creatorMaxBps', '500', '400', 'protect'],
    ['fees.defaultCreatorBps', '100', '200', 'risk'],
    ['fees.defaultCreatorBps', '100', '0', 'protect'],
    ['fees.createFeeAtomic', '10000000000', '20000000000', 'risk'],
    ['fees.createFeeAtomic', '10000000000', '5000000000', 'protect'],
    ['fees.createFeeWaivers', '', pk, 'risk'],
    ['fees.createFeeWaivers', pk, '', 'risk'],
    ['exitFee.method', 'tiered', 'flat', 'risk'],
    ['exitFee.floorAtomic', '20000000', '40000000', 'risk'],
    ['exitFee.floorAtomic', '20000000', '10000000', 'protect'],
    ['exitFee.fallbackAtomic', '500000000', '600000000', 'risk'],
    ['exitFee.ceilingAtomic', '20000000000', '10000000000', 'protect'],
    ['exitFee.marginBps', '2000', '3000', 'risk'],
    ['exitFee.payoutTxBytes', '2000', '2500', 'risk'],
    ['confirmations.fill', '10', '8', 'risk'],
    ['confirmations.fill', '10', '12', 'protect'],
    ['confirmations.sell', '15', '12', 'risk'],
    ['confirmations.sell', '15', '20', 'protect'],
    ['caps.maxOrderAtomic', '0', '5', 'protect'],
    ['caps.maxOrderAtomic', '5', '0', 'risk'],
    ['caps.maxOrderAtomic', '5', '10', 'risk'],
    ['caps.maxOrderAtomic', '10', '5', 'protect'],
    ['caps.maxMarketLiabilitiesAtomic', '0', '7', 'protect'],
    ['caps.maxMarketLiabilitiesAtomic', '7', '0', 'risk'],
    ['caps.maxBookLiabilitiesAtomic', '9', '8', 'protect'],
    ['caps.maxBookLiabilitiesAtomic', '9', '90', 'risk'],
    ['custody.vault', 'off', 'on', 'risk'],
    ['custody.vault', 'on', 'off', 'risk'],
    ['custody.vaultAddress', '5abc', '5def', 'risk'],
    ['custody.floatBps', '1500', '1000', 'risk'],
    ['custody.floatMinAtomic', '500000000000', '900000000000', 'risk'],
    ['allowlist.mode', 'off', 'on', 'protect'],
    ['allowlist.mode', 'on', 'off', 'risk'],
    ['notice.hours', '72', '48', 'risk'],
    ['notice.hours', '72', '96', 'protect'],
    ['network', 'stagenet', 'mainnet', 'risk'],
    ['some.future.field', 'a', 'b', 'risk'],
  ]
  for (const [field, from, to, want] of rows) {
    assert.equal(classifyChange(field, from, to), want, `${field}: ${from} -> ${to}`)
  }
  assert.equal(classifyChange('fees.platformBps', '100', '100'), null)
  // A field that appears or disappears is a risk.
  assert.equal(classifyChange('fees.platformBps', undefined, '100'), 'risk')
})

test('the derived creator maximum moves with the platform fee and is classified on its own', () => {
  const changes = diffRules(cfg(), cfg({ platformBps: 50n }))
  const byField = Object.fromEntries(changes.map((c) => [c.field, c.class]))
  assert.equal(byField['fees.platformBps'], 'protect')
  assert.equal(byField['fees.creatorMaxBps'], 'risk', 'a lower platform fee under the same ceiling lets creators charge more')
})

// ---------------------------------------------------------------- notice floor

test('mainnet refuses a notice period under 48 hours', () => {
  assert.throws(() => validateRulesNotice({ network: 'mainnet', hours: 24 }), /XMRPAD_RULES_NOTICE_HOURS=24/)
  assert.equal(validateRulesNotice({ network: 'mainnet', hours: 48 }), 48)
  assert.equal(validateRulesNotice({ network: 'stagenet', hours: 1 }), 1)
  const probe = (hours) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server/config.js'); console.log('started')"], {
      env: { ...process.env, XMRPAD_NETWORK: 'mainnet', XMRPAD_RULES_NOTICE_HOURS: hours, XMRPAD_TEST_CREATE_FEE_ATOMIC: '', XMRPAD_TEST_MIN_BUY_ATOMIC: '', XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '' },
      encoding: 'utf8',
    })
  const low = probe('47')
  assert.notEqual(low.status, 0)
  assert.match(low.stderr, /refusing to start on mainnet with XMRPAD_RULES_NOTICE_HOURS=47/)
  const ok = probe('48')
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stdout.trim(), 'started')
})

// ---------------------------------------------------------------- versions

test('first boot publishes a signed genesis version; an unchanged reboot publishes nothing', () => {
  const h = harness()
  const book = h.boot()
  const g = book.rules.active()
  assert.equal(g.version, 1)
  assert.equal(g.kind, 'genesis')
  assert.equal(g.prevHash, '')
  assert.equal(g.rules.fees.platformBps, '100')
  assert.equal(g.rules.fees.maxTotalBps, '500')
  assert.equal(g.rules.fees.creatorMaxBps, '400')
  assert.equal(g.rules.confirmations.fill, '10')
  assert.equal(g.rules.confirmations.sell, '15')
  assert.deepEqual(g.rules.fees.createFeeWaivers, [])
  assert.equal(g.rules.allowlist.mode, 'off')
  assert.equal(verifyRulesHistory(book.rules.history()).ok, true)
  h.boot()
  assert.equal(book.rules.history().length, 1)
})

test('a protective-only change applies immediately', (t) => {
  restoreFees(t)
  const h = harness()
  h.boot()
  h.clock.t += 1000
  // 450 - 50 keeps the creator maximum at 400, so every field here protects.
  const book = h.boot({ platformBps: 50n, maxTotalBps: 450n, maxOrderAtomic: 3n * XMR, fillConfirmations: 12n, sellConfirmations: 20n })
  const a = book.rules.active()
  assert.equal(a.version, 2)
  assert.equal(a.kind, 'immediate')
  assert.equal(a.effectiveAt, h.clock.t)
  assert.equal(book.rules.pending(), null)
  assert.equal(FEES.buyBps, 50n)
  assert.equal(book.safety.maxOrderAtomic, 3n * XMR)
  assert.equal(book.depositConfirmations, 12)
  assert.equal(book.exitFinality, 20)
})

test('the 2026-10-29 cut: a book that signed the 6% ceiling moves to 5% / 4% at once, with no notice', (t) => {
  restoreFees(t)
  const h = harness()
  const old = h.boot({ maxTotalBps: 600n })
  assert.equal(old.rules.active().rules.fees.maxTotalBps, '600')
  assert.equal(old.rules.active().rules.fees.creatorMaxBps, '500')
  assert.equal(old.rules.active().rules.fees.poolCreatorMaxBps, '500')
  h.clock.t += 1000
  const book = h.boot()
  const a = book.rules.active()
  assert.equal(a.kind, 'immediate', 'every change lowers what a trade can cost')
  assert.equal(a.effectiveAt, h.clock.t)
  assert.equal(book.rules.pending(), null)
  assert.deepEqual(a.changes.map((c) => [c.field, c.class]).sort(), [['fees.creatorMaxBps', 'protect'], ['fees.maxTotalBps', 'protect'], ['fees.poolCreatorMaxBps', 'protect']])
  assert.equal(a.rules.fees.maxTotalBps, '500')
  assert.equal(a.rules.fees.creatorMaxBps, '400')
  assert.equal(a.rules.fees.poolCreatorMaxBps, '400')
  assert.equal(book.maxTotalBps, 500n)
  assert.equal(book.creatorMaxBps, 400n)
  // Undoing it is a raise: it would wait out the notice.
  h.clock.t += 1000
  const back = h.boot({ maxTotalBps: 600n })
  assert.equal(back.rules.pending()?.kind, 'pending')
  assert.equal(back.maxTotalBps, 500n, 'the raise is not enforced early')
})

test('a risky change is queued with notice and is NOT enforced early', (t) => {
  restoreFees(t)
  const h = harness()
  const first = h.boot({ maxOrderAtomic: 1n * XMR })
  assert.equal(first.safety.maxOrderAtomic, XMR)
  h.clock.t += 1000
  const published = h.clock.t
  const book = h.boot({ platformBps: 150n, maxTotalBps: 650n, maxOrderAtomic: 0n, createFeeAtomic: RAISED_CREATE_FEE, fillConfirmations: 10n, sellConfirmations: 12n })
  const p = book.rules.pending()
  assert.equal(p.kind, 'pending')
  assert.equal(p.effectiveAt, published + 72 * HOUR)
  assert.equal(book.rules.active().version, 1)
  // Enforcement reads the active rules: every raised value is still the old one.
  assert.equal(FEES.buyBps, 100n)
  assert.equal(book.safety.maxOrderAtomic, XMR)
  assert.equal(book.createFeeAtomic, CREATE_FEE)
  assert.equal(book.exitFinality, 15)
  assert.equal(book.maxTotalBps, 500n)
  // An hour before effectiveAt, a tick still refuses it.
  h.clock.t = p.effectiveAt - 1
  book.rules.tick()
  assert.equal(FEES.buyBps, 100n)
  assert.equal(book.safety.maxOrderAtomic, XMR)
  const view = book.rules.pendingView()
  assert.equal(view.secondsLeft, 1)
  assert.ok(view.changes.some((c) => c.field === 'caps.maxOrderAtomic' && c.class === 'risk'))
})

test('pending becomes effective at effectiveAt, on the tick, and the notifier hears both', async (t) => {
  restoreFees(t)
  const sent = []
  const fakeFetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) })
    return { ok: true, status: 200 }
  }
  const notify = telegramNotifier({ botToken: 'TOKEN', chatId: '42', fetchImpl: fakeFetch })
  const h = harness()
  h.boot(null, { notify })
  h.clock.t += 1000
  const book = h.boot({ platformBps: 150n, maxTotalBps: 650n }, { notify })
  await book.rules.lastNotice
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, 'https://api.telegram.org/botTOKEN/sendMessage')
  assert.equal(sent[0].body.chat_id, '42')
  assert.match(sent[0].body.text, /queued/)
  assert.match(sent[0].body.text, /platform fee/)
  const pending = book.rules.pending()

  h.clock.t = pending.effectiveAt
  await book.tick()
  assert.equal(book.rules.active().version, pending.version)
  assert.equal(book.rules.pending(), null)
  assert.equal(FEES.buyBps, 150n)
  assert.equal(book.maxTotalBps, 650n)
  await book.rules.lastNotice
  assert.equal(sent.length, 2)
  assert.match(sent[1].body.text, /now in effect/)

  // A restart after the change took effect does not notify again.
  h.boot({ platformBps: 150n, maxTotalBps: 650n }, { notify })
  assert.equal(sent.length, 2)
})

test('the notifier never blocks and never throws into the book', async (t) => {
  restoreFees(t)
  const h = harness()
  h.boot()
  h.clock.t += 1000
  const hang = telegramNotifier({ botToken: 'x', chatId: 'y', fetchImpl: () => new Promise(() => {}) })
  const book = h.boot({ maxOrderAtomic: 0n, platformBps: 150n }, { notify: hang })
  assert.ok(book.rules.pending(), 'the boot finished while the send hangs')
  const h2 = harness()
  h2.boot()
  h2.clock.t += 1000
  const boom = telegramNotifier({ botToken: 'x', chatId: 'y', fetchImpl: async () => { throw new Error('offline') } })
  const b2 = h2.boot({ platformBps: 150n }, { notify: boom })
  await b2.rules.lastNotice // resolves: the failure is logged, not thrown
  assert.ok(b2.rules.pending())
})

test('a config that reverts a pending change cancels it', (t) => {
  restoreFees(t)
  const h = harness()
  h.boot()
  h.clock.t += 1000
  const queued = h.boot({ createFeeAtomic: RAISED_CREATE_FEE }).rules.pending()
  h.clock.t += 1000
  const book = h.boot()
  const cancel = book.rules.latest()
  assert.equal(cancel.kind, 'cancel')
  assert.equal(cancel.supersedes, queued.version)
  assert.equal(book.rules.pending(), null)
  assert.equal(book.rules.active().version, cancel.version)
  // Past the cancelled change's effectiveAt it still never applies.
  h.clock.t = queued.effectiveAt + 1
  book.rules.tick()
  assert.equal(book.rules.active().version, cancel.version)
  assert.equal(book.createFeeAtomic, CREATE_FEE)
  assert.equal(verifyRulesHistory(book.rules.history()).ok, true)
})

test('reverting after a split cancels the pending part; undoing the applied protective part waits like any raise', (t) => {
  restoreFees(t)
  const h = harness()
  h.boot()
  h.clock.t += 1000
  // 150 bps under the same 5% ceiling: the platform raise waits, the creator
  // maximum it lowers (400 -> 350) applies at once.
  const split = h.boot({ platformBps: 150n })
  const [part, queued] = split.rules.history().slice(-2)
  assert.equal(part.kind, 'immediate-part')
  assert.equal(part.rules.fees.creatorMaxBps, '350')
  h.clock.t += 1000
  const book = h.boot()
  const latest = book.rules.latest()
  assert.equal(latest.kind, 'pending', 'raising the creator maximum back to 400 is a raise')
  assert.equal(latest.supersedes, queued.version)
  // The pool creator maximum (5% - platform - LP cut) moves with it.
  assert.deepEqual(latest.changes.map((c) => c.field), ['fees.creatorMaxBps', 'fees.poolCreatorMaxBps'])
  assert.equal(book.creatorMaxBps, 350n)
  assert.equal(FEES.buyBps, 100n)
})

test('a mixed change is split: protective parts now, risky parts after notice', (t) => {
  restoreFees(t)
  const h = harness()
  h.boot({ maxMarketLiabilitiesAtomic: 50n * XMR })
  h.clock.t += 1000
  // Platform fee down (protect), per-market cap removed (risk), order cap added (protect).
  const book = h.boot({ platformBps: 80n, maxMarketLiabilitiesAtomic: 0n, maxOrderAtomic: 2n * XMR })
  const [part, pending] = book.rules.history().slice(-2)
  assert.equal(part.kind, 'immediate-part')
  assert.equal(part.effectiveAt, h.clock.t)
  assert.equal(pending.kind, 'pending')
  assert.equal(book.rules.active().version, part.version)
  assert.equal(FEES.buyBps, 80n)
  assert.equal(book.safety.maxOrderAtomic, 2n * XMR)
  assert.equal(book.safety.maxMarketAtomic, 50n * XMR, 'the cap removal waits')
  // The creator maximum that a lower platform fee would raise waits too.
  assert.equal(part.rules.fees.creatorMaxBps, '400')
  assert.deepEqual(
    pending.changes.map((c) => [c.field, c.class]).sort(),
    [['caps.maxMarketLiabilitiesAtomic', 'risk'], ['fees.creatorMaxBps', 'risk'], ['fees.poolCreatorMaxBps', 'risk']],
  )
  h.clock.t = pending.effectiveAt
  book.rules.tick()
  assert.equal(book.safety.maxMarketAtomic, 0n)
})

test('lowering the notice period cannot shorten its own notice', (t) => {
  restoreFees(t)
  const h = harness()
  h.boot()
  h.clock.t += 1000
  const book = h.boot({ noticeHours: 1, platformBps: 150n })
  assert.equal(book.rules.pending().effectiveAt, h.clock.t + 72 * HOUR)
})

test('a new risky change supersedes an older pending one and restarts the notice', (t) => {
  restoreFees(t)
  const h = harness()
  h.boot()
  h.clock.t += 1000
  const first = h.boot({ platformBps: 150n }).rules.pending()
  h.clock.t += 10 * HOUR
  const book = h.boot({ platformBps: 150n, createFeeAtomic: RAISED_CREATE_FEE })
  const second = book.rules.pending()
  assert.notEqual(second.version, first.version)
  assert.equal(second.supersedes, first.version)
  // At the first one's effectiveAt nothing changes: it was superseded.
  h.clock.t = first.effectiveAt
  book.rules.tick()
  assert.equal(FEES.buyBps, 100n)
  h.clock.t = second.effectiveAt
  book.rules.tick()
  assert.equal(FEES.buyBps, 150n)
  assert.equal(book.createFeeAtomic, RAISED_CREATE_FEE)
  assert.equal(verifyRulesHistory(book.rules.history()).ok, true)
})

// ---------------------------------------------------------------- enforcement

test('exits run under the OLD rules during the notice period', async (t) => {
  restoreFees(t)
  const h = harness()
  const before = h.boot()
  const market = await activeMarket(before, h.wallet)
  h.clock.t += 1000
  // Lower the sell finality 15 -> 11: a risk, so it waits.
  const book = h.boot({ sellConfirmations: 11n })
  assert.equal(book.exitFinality, 15)
  const bought = await fill(book, h.wallet, market.assetId)
  h.wallet.mine(2) // 12 confirmations: enough under the new rule, not the old
  await assert.rejects(book.submitExit(exitOp(market.assetId, bought)), (err) => err.status === 409 && /15/.test(err.message))
  h.clock.t = book.rules.pending().effectiveAt
  await book.tick()
  assert.equal(book.exitFinality, 11)
  const exit = await book.submitExit(exitOp(market.assetId, bought))
  assert.ok(exit, 'the exit goes through once the new rule is in effect')
})

test('every receipt carries the rules version it executed under', async (t) => {
  restoreFees(t)
  const h = harness()
  const book = h.boot()
  const market = await activeMarket(book, h.wallet)
  const a = await fill(book, h.wallet, market.assetId)
  const r1 = book.receipts.forNote(hex(a.keys.pub), hex(a.rho))
  assert.equal(r1.rulesVersion, '1')
  assert.equal(verifyReceipt(r1).ok, true)
  // Stripping or changing the version breaks the signature.
  const { rulesVersion, ...stripped } = r1
  assert.equal(verifyReceipt(stripped).ok, false)
  assert.equal(verifyReceipt({ ...r1, rulesVersion: '2' }).ok, false)

  h.clock.t += 1000
  const after = h.boot({ maxOrderAtomic: 100n * XMR }) // protective: version 2 now
  const b = await fill(after, h.wallet, market.assetId)
  assert.equal(after.receipts.forNote(hex(b.keys.pub), hex(b.rho)).rulesVersion, '2')

  // A receipt from before rules versions still verifies.
  const old = signReceipt(
    { assetId: 'a'.repeat(64), symbol: 'OLD', ownerPk: 'b'.repeat(64), rho: 'c'.repeat(64), units: '5', pricePerUnitAtomic: '1', paidAtomic: '5', paidTxid: '', height: 1, issuedAt: 1, venue: 'curve', settlementMode: 'instant', metadataHash: '' },
    loadOperatorKey(),
  )
  assert.equal(verifyReceipt(old).ok, true)

  // And the standalone verifier agrees.
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-rules-'))
  writeFileSync(join(dir, 'r.json'), JSON.stringify(r1))
  const ok = spawnSync(process.execPath, ['tools/verify-receipt.mjs', join(dir, 'r.json')], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /rules\s+: version 1/)
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ ...r1, rulesVersion: '7' }))
  const bad = spawnSync(process.execPath, ['tools/verify-receipt.mjs', join(dir, 'bad.json')], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
})

test('create fee waiver: a listed creator who signs pays no create fee', async () => {
  const creator = keypair()
  const pk = hex(creator.pub)
  const h = harness()
  const book = h.boot({ createFeeWaivers: [pk] })
  assert.deepEqual(book.rules.active().rules.fees.createFeeWaivers, [pk])
  const sign = (symbol, name, key = creator.priv) =>
    crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol, name }), key).toString('hex')

  const free = await book.createMarket({ name: 'Free One', symbol: 'FREE1', identity: { creator: { pubkey: pk } }, feeWaiverSig: sign('FREE1', 'Free One') })
  assert.equal(free.feeAtomic, 0n)
  assert.equal(free.feeWaived, true)
  assert.equal(free.dueAtomic, 0n)
  await book.tick()
  assert.equal(book.market(free.assetId).status, 'active', 'nothing is due, so it opens on the next tick')

  // No signature: the normal fee.
  const paid = await book.createMarket({ name: 'Paid One', symbol: 'PAID1', identity: { creator: { pubkey: pk } } })
  assert.equal(paid.feeAtomic, FEES.createAtomic)
  // A signature for another symbol, or by another key, is refused.
  await assert.rejects(
    book.createMarket({ name: 'Free Two', symbol: 'FREE2', identity: { creator: { pubkey: pk } }, feeWaiverSig: sign('OTHER', 'Free Two') }),
    (err) => err.status === 400,
  )
  const stranger = keypair()
  await assert.rejects(
    book.createMarket({ name: 'Free Three', symbol: 'FREE3', identity: { creator: { pubkey: hex(stranger.pub) } }, feeWaiverSig: sign('FREE3', 'Free Three', stranger.priv) }),
    (err) => err.status === 400 && /waiver list/.test(err.message),
  )
})

test('a waiver list change waits out the notice: the new waiver is refused early', async () => {
  const creator = keypair()
  const pk = hex(creator.pub)
  const h = harness()
  h.boot()
  h.clock.t += 1000
  const book = h.boot({ createFeeWaivers: [pk] })
  assert.ok(book.rules.pending())
  const sig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol: 'EARLY', name: 'Early' }), creator.priv).toString('hex')
  await assert.rejects(
    book.createMarket({ name: 'Early', symbol: 'EARLY', identity: { creator: { pubkey: pk } }, feeWaiverSig: sig }),
    (err) => err.status === 400,
  )
  h.clock.t = book.rules.pending().effectiveAt
  book.rules.tick()
  const ok = await book.createMarket({ name: 'Early', symbol: 'EARLY', identity: { creator: { pubkey: pk } }, feeWaiverSig: sig })
  assert.equal(ok.feeAtomic, 0n)
})

test('opening a team-only book (allowlist off) applies at once; after that, risky changes wait', async () => {
  const team = keypair()
  const h = harness()
  const first = h.boot()
  const market = await activeMarket(first, h.wallet)
  first.rules.saveAllowlist([hex(team.pub)], ['SIM-r'])
  h.clock.t += 1000
  const on = h.boot({ allowlistEnabled: true })
  assert.equal(on.rules.active().kind, 'immediate', 'turning the list on protects users, so it applies at once')
  h.clock.t += 1000
  // Team-only: no public user holds anything under the old rules, so there is
  // nobody the notice period would protect. Opening the book (with bigger
  // caps) applies at once.
  const book = h.boot({ allowlistEnabled: false, maxOrderAtomic: 9n * XMR })
  assert.equal(book.rules.pending(), null)
  assert.equal(book.rules.active().rules.allowlist.mode, 'off')
  assert.equal(book.safety.allowlist.enabled, false)
  const stranger = keypair()
  await book.submitOrder(signOp(encodeOrderBody({ assetId: unhex(market.assetId), buyerPk: stranger.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-r' }), stranger.priv))
  // Now public: raising a cap again waits out the notice.
  h.clock.t += 1000
  const later = h.boot({ allowlistEnabled: false, maxOrderAtomic: 10n * XMR })
  assert.ok(later.rules.pending(), 'a public book gives notice')
  assert.ok(verifyRulesHistory(later.rules.history()).ok, 'the history verifies with the team-only exemption')
})

test('a declared public test phase changes rules at once; leaving it is immediate; entering it from live waits', () => {
  const h = harness()
  h.boot({ allowlistEnabled: false })
  h.clock.t += 1000
  // live -> test adds risk for people holding under live rules: it waits.
  const entering = h.boot({ allowlistEnabled: false, phase: 'test' })
  assert.ok(entering.rules.pending(), 'entering the test phase from a live public book gives notice')
  h.clock.t = entering.rules.pending().effectiveAt
  entering.rules.tick()
  assert.equal(entering.rules.active().rules.phase.mode, 'test')
  h.clock.t += 1000
  const raised = h.boot({ allowlistEnabled: false, phase: 'test', maxOrderAtomic: 50n * XMR })
  assert.equal(raised.rules.pending(), null, 'in the test phase a raised cap applies at once')
  assert.equal(raised.rules.active().rules.caps.maxOrderAtomic, String(50n * XMR))
  h.clock.t += 1000
  const left = h.boot({ allowlistEnabled: false, maxOrderAtomic: 50n * XMR })
  assert.equal(left.rules.pending(), null, 'leaving the test phase is immediate')
  assert.equal(left.rules.active().rules.phase, undefined)
  h.clock.t += 1000
  const after = h.boot({ allowlistEnabled: false, maxOrderAtomic: 60n * XMR })
  assert.ok(after.rules.pending(), 'back on a live book, a raise waits again')
  assert.ok(verifyRulesHistory(after.rules.history()).ok, verifyRulesHistory(after.rules.history()).problems.join('; '))
})

// ---------------------------------------------------------------- verification

function historyWithChanges() {
  const h = harness()
  h.boot()
  h.clock.t += 1000
  h.boot({ maxOrderAtomic: 5n * XMR })
  h.clock.t += 1000
  const book = h.boot({ maxOrderAtomic: 5n * XMR, platformBps: 50n, maxTotalBps: 600n, createFeeAtomic: RAISED_CREATE_FEE })
  FEES.buyBps = 100n
  return book
}

test('the hash chain verifies, and tampering of any kind is caught', (t) => {
  restoreFees(t)
  const book = historyWithChanges()
  const history = book.rules.history()
  assert.ok(history.length >= 4)
  assert.deepEqual(verifyRulesHistory(history), { ok: true, count: history.length, problems: [] })

  const edited = structuredClone(history)
  edited[1].rules.caps.maxOrderAtomic = '0'
  assert.match(verifyRulesHistory(edited).problems.join('\n'), /version 2: hash does not match/)

  const dropped = history.filter((r) => r.version !== 2)
  assert.match(verifyRulesHistory(dropped).problems.join('\n'), /expected version 2/)

  const relinked = structuredClone(history)
  relinked[2].prevHash = relinked[0].hash
  assert.equal(verifyRulesHistory(relinked).ok, false)

  // Re-signed by the real key but with the notice shortened: the signature is
  // valid, the promise is not.
  const key = loadOperatorKey()
  const pending = history.findLast((r) => r.kind === 'pending')
  const { hash, signature, operatorPk, changes, ...unsigned } = pending
  const rushed = signRules({ ...unsigned, effectiveAt: pending.publishedAt + HOUR }, key)
  const forged = history.map((r) => (r.version === pending.version ? rushed : r))
  assert.match(verifyRulesHistory(forged).problems.join('\n'), /less than 72h notice/)

  // A different signer.
  const other = { privateKey: crypto.generateKeyPairSync('ed25519').privateKey }
  other.publicKey = rawPublicKey(crypto.createPublicKey(other.privateKey))
  const foreign = history.map((r, i) => (i === 0 ? signRules((({ hash, signature, operatorPk, changes, ...u }) => u)(r), other) : r))
  assert.equal(verifyRulesHistory(foreign).ok, false)
  // activeAt agrees with the book.
  assert.equal(activeAt(history, Date.now() + 1e12).version, history.at(-1).version)
})

test('tools/verify-rules.mjs checks a saved history offline and exits non-zero on tampering', (t) => {
  restoreFees(t)
  const book = historyWithChanges()
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-rules-'))
  const doc = book.rules.document()
  const good = join(dir, 'rules.json')
  writeFileSync(good, JSON.stringify(doc))
  const ok = spawnSync(process.execPath, ['tools/verify-rules.mjs', good], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /VALID/)
  assert.match(ok.stdout, /PENDING/)

  const pinnedWrong = spawnSync(process.execPath, ['tools/verify-rules.mjs', good, '--key', 'ab'.repeat(32)], { encoding: 'utf8' })
  assert.equal(pinnedWrong.status, 1)

  const tampered = structuredClone(doc)
  tampered.history[0].rules.fees.platformBps = '1'
  writeFileSync(join(dir, 'bad.json'), JSON.stringify(tampered))
  const bad = spawnSync(process.execPath, ['tools/verify-rules.mjs', join(dir, 'bad.json')], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /FAILED/)

  const one = join(dir, 'one.json')
  writeFileSync(one, JSON.stringify(book.rules.version(2)))
  const single = spawnSync(process.execPath, ['tools/verify-rules.mjs', one], { encoding: 'utf8' })
  assert.equal(single.status, 0, single.stdout)
})

test('HTTP: /rules.json, ?version=N, /api/rules, history, pending, the /rules page, and the verifier by URL', async (t) => {
  restoreFees(t)
  const h = harness()
  h.clock.t = Date.now() - 5000
  h.boot()
  h.clock.t += 1000
  const book = h.boot({ createFeeAtomic: RAISED_CREATE_FEE })
  const server = createServer({ db: h.db, wallet: h.wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (p) => {
    const res = await fetch(base + p)
    return { status: res.status, type: res.headers.get('content-type'), body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() }
  }
  const doc = await get('/rules.json')
  assert.equal(doc.status, 200)
  assert.equal(doc.body.domain, 'XPAD-RULES-V1')
  assert.equal(doc.body.active.version, 1)
  assert.equal(doc.body.pending.version, 2)
  assert.equal(doc.body.history.length, 2)
  assert.equal(doc.body.live.allowlist.enabled, false)
  assert.equal((await get('/rules.json?version=2')).body.kind, 'pending')
  assert.equal((await get('/rules.json?version=9')).status, 404)
  assert.equal((await get('/api/rules')).body.data.active.version, 1)
  assert.equal((await get('/api/rules/history')).body.data.history.length, 2)
  const pending = (await get('/api/rules/pending')).body.data
  assert.equal(pending.pending.version, 2)
  assert.ok(pending.pending.secondsLeft > 71 * 3600)
  const page = await get('/rules')
  assert.equal(page.status, 200)
  assert.match(page.type, /text\/html/)
  const health = (await get('/api/health')).body.data
  assert.equal(health.rules.version, 1)
  assert.equal(health.rules.pending.version, 2)

  const { stdout } = await run(process.execPath, ['tools/verify-rules.mjs', base])
  assert.match(stdout, /VALID/)
})
