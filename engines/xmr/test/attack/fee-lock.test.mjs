// V-FL — fees are locked per market at creation (markets.platform_bps,
// referral_bps, referral_create_bps, fee_schedule_json). These attacks flip
// the operator's configuration back and forth across reboots, the only lever
// an operator (or a compromised config file) has, and check that:
//
//   V-FL1  no flip ever changes what an EXISTING market charges or how it
//          splits, its referral shares included
//   V-FL2  a raise that was cancelled and re-published never takes effect on
//          the first notice's clock (no early apply via flip-flop)
//   V-FL3  receipts of every fill carry the market's locked terms, signed

import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../server/db.js'
import { Book } from '../../server/book.js'
import { SimWallet } from '../../server/wallet.js'
import { BOOT_CONFIG, rulesFrom } from '../../server/rules.js'
import { verifyReceipt } from '../../server/receipts.js'
import { FEES, buy, makeMarket } from './helpers.mjs'
import { checkFeeLock, feeTerms } from '../../audit/invariants.mjs'

const XMR = 1_000_000_000_000n
const HOUR = 3_600_000

function harness() {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const boot = (over = {}) =>
    new Book(db, wallet, null, null, { rulesOptions: { now: () => clock.t, notify: null, config: rulesFrom({ ...BOOT_CONFIG, ...over }) } })
  return { clock, db, wallet, boot }
}

const receiptOf = (db, orderId) => JSON.parse(db.prepare('SELECT body FROM receipts WHERE order_id = ?').get(orderId).body)

async function fillOn(h, book, assetId) {
  const r = await buy({ book, wallet: h.wallet, assetId, atomic: 2n * XMR })
  assert.equal(r.status ?? book.orderStatus(r.orderId).status, 'filled')
  const rc = receiptOf(h.db, r.orderId)
  assert.equal(verifyReceipt(rc).ok, true)
  return rc
}

test('V-FL1/V-FL2 config flip-flops across reboots never touch an existing market and never apply a raise early', async (t) => {
  const bps = FEES.buyBps
  t.after(() => (FEES.buyBps = bps))
  const h = harness()
  const base = BigInt(BOOT_CONFIG.platformBps)
  const raised = base + 50n
  const shareBase = BigInt(BOOT_CONFIG.referralPlatformShareBps)

  // v1: genesis, the shipped fee. Market M locks it.
  let book = h.boot()
  const M = await makeMarket({ book, wallet: h.wallet })
  const locked = feeTerms(h.db)
  assert.equal(BigInt((await fillOn(h, book, M.assetId)).platformBps), base)

  // Raise the platform fee AND the referral share: pending, notice starts.
  book = h.boot({ platformBps: raised, referralPlatformShareBps: shareBase + 1000n })
  const firstNotice = book.rules.pending().effectiveAt
  assert.equal(FEES.buyBps, base, 'pending: not enforced yet')
  assert.equal(BigInt((await fillOn(h, book, M.assetId)).platformBps), base)

  // Just before it takes effect, flip back (cancel), then forward again.
  h.clock.t = firstNotice - HOUR
  book = h.boot()
  // The raise is superseded. (Raising the platform fee lowered the creator
  // maximum, which applied at once as protective; undoing THAT waits its own
  // notice, so a pending version remains, carrying the old platform fee.)
  assert.equal(BigInt(book.rules.pending()?.rules.fees.platformBps ?? base), base, 'the revert cancelled the raise')
  book = h.boot({ platformBps: raised, referralPlatformShareBps: shareBase + 1000n })
  const secondNotice = book.rules.pending().effectiveAt
  assert.ok(secondNotice > firstNotice, 'the re-published raise starts a fresh notice')

  // Past the FIRST notice: the raise must not be in force.
  h.clock.t = firstNotice + HOUR
  book = h.boot({ platformBps: raised, referralPlatformShareBps: shareBase + 1000n })
  await book.tick()
  assert.equal(FEES.buyBps, base, 'no early apply through a cancel/re-publish cycle')
  const P = await makeMarket({ book, wallet: h.wallet })
  assert.equal(book.market(P.assetId).platformBps, base)

  // Past the second notice: new markets get the raise; old ones never do.
  h.clock.t = secondNotice + HOUR
  book = h.boot({ platformBps: raised, referralPlatformShareBps: shareBase + 1000n })
  await book.tick()
  assert.equal(FEES.buyBps, raised)
  const Q = await makeMarket({ book, wallet: h.wallet })
  assert.equal(book.market(Q.assetId).platformBps, raised)
  assert.equal(BigInt((await fillOn(h, book, M.assetId)).platformBps), base, 'M keeps its fee')
  assert.equal(BigInt((await fillOn(h, book, P.assetId)).platformBps), base, 'P keeps its fee')
  assert.equal(BigInt((await fillOn(h, book, Q.assetId)).platformBps), raised)

  // Then flip down hard (protective, immediate) and up again: still nothing
  // moves for M, P or Q.
  book = h.boot({ platformBps: 0n })
  await book.tick()
  book = h.boot({ platformBps: raised, referralPlatformShareBps: shareBase + 1000n })
  await book.tick()
  for (const id of [M.assetId, P.assetId, Q.assetId]) await fillOn(h, book, id)

  const after = feeTerms(h.db)
  const v = checkFeeLock(h.db, locked)
  assert.deepEqual(v, [], JSON.stringify(v))
  assert.equal(after.get(M.assetId).referral_bps, locked.get(M.assetId).referral_bps, 'referral share locked too')
})

test('V-FL3 a fill under a newer rules version still signs the market\'s locked terms; tampering the terms breaks the receipt', async (t) => {
  const bps = FEES.buyBps
  t.after(() => (FEES.buyBps = bps))
  const h = harness()
  let book = h.boot()
  const M = await makeMarket({ book, wallet: h.wallet })
  book = h.boot({ platformBps: 0n }) // protective: immediate
  await book.tick()
  const rc = await fillOn(h, book, M.assetId)
  assert.equal(BigInt(rc.platformBps), BigInt(BOOT_CONFIG.platformBps))
  assert.ok(Number(rc.rulesVersion) >= 2, 'executed under the newer rules version')
  for (const forged of [{ platformBps: '0' }, { platformFeeAtomic: '0' }, { referralBps: '0' }, { creatorBps: '999' }]) {
    assert.equal(verifyReceipt({ ...rc, ...forged }).ok, false, `forged ${Object.keys(forged)[0]}`)
  }
})
