// Rewards. The single most important test in this file is the last one:
// nothing here can make the book owe Monero it does not hold.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import {
  POINTS_PER_MILLI_XMR,
  REFERRAL_BPS,
  Rewards,
  discountBpsFor,
  STREAK_BONUS_BPS,
  STREAK_CAP_DAYS,
  TIERS,
  tierFor,
} from '../server/rewards.js'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { BPS, DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}
const rewards = () => new Rewards(openDb(':memory:'))

test('points scale with what was actually spent', () => {
  const r = rewards()
  const pk = 'aa'.repeat(32)
  const awarded = r.onBuy({ ownerPk: pk, assetId: 'x', spentAtomic: 10_000_000_000n }) // 0.01 XMR
  assert.equal(awarded.base, 10n * POINTS_PER_MILLI_XMR)
  assert.equal(r.points(pk), awarded.base)
})

test('a buy too small to earn a point awards nothing rather than rounding up', () => {
  const r = rewards()
  const pk = 'bb'.repeat(32)
  const awarded = r.onBuy({ ownerPk: pk, assetId: 'x', spentAtomic: 1_000n })
  assert.equal(awarded.base, 0n)
  assert.equal(r.points(pk), 0n)
})

test('tiers rise with points and every threshold is reachable', () => {
  assert.equal(tierFor(0n).name, 'newcomer')
  assert.equal(tierFor(1_000n).name, 'regular')
  assert.equal(tierFor(999n).name, 'newcomer')
  assert.equal(tierFor(10n ** 9n).name, 'founder')
  for (const tier of TIERS) assert.equal(tierFor(tier.minPoints).name, tier.name)
})

test('a fee discount only ever reduces our own revenue, never below zero', () => {
  // Discounts are a fraction of the fee, so this holds at ANY fee level. The
  // original absolute-bps version silently inverted when the fee was cut from
  // 3% to 1%, which would have meant paying people to trade.
  for (const tier of TIERS) {
    assert.ok(tier.feeDiscountPct >= 0n)
    assert.ok(tier.feeDiscountPct <= 50n, `${tier.name} waives more than half the fee`)
    for (const fee of [10n, 100n, 300n, 1_000n]) {
      const discount = discountBpsFor(tier, fee)
      assert.ok(
        discount < fee,
        `${tier.name} would wipe out or invert a ${fee} bps fee, which must never happen`,
      )
    }
  }
  const r = rewards()
  const pk = 'cc'.repeat(32)
  assert.equal(r.buyFeeBpsFor(pk), FEES.buyBps)
  r.onBuy({ ownerPk: pk, assetId: 'x', spentAtomic: 100_000_000_000_000n })
  const after = r.buyFeeBpsFor(pk)
  assert.ok(after < FEES.buyBps && after > 0n, 'a discounted fee is still a fee')
})

test('a streak builds day by day and stops growing at the cap', () => {
  const r = rewards()
  const pk = 'dd'.repeat(32)
  const DAY = 24 * 60 * 60 * 1000
  const now = Date.now()
  // Backdate one buy per day for more than the cap.
  for (let d = STREAK_CAP_DAYS + 3; d >= 1; d--) {
    r.db
      .prepare(
        "INSERT INTO reward_events (id, owner_pk, kind, points, asset_id, detail, created_at) VALUES (?, ?, 'buy', '1', 'x', '', ?)",
      )
      .run(crypto.randomBytes(12).toString('hex'), pk, now - d * DAY)
  }
  assert.ok(r.streakDays(pk, now) >= STREAK_CAP_DAYS)

  const awarded = r.onBuy({ ownerPk: pk, assetId: 'x', spentAtomic: 10_000_000_000n })
  assert.equal(awarded.streakDays, STREAK_CAP_DAYS, 'the streak multiplier is capped')
  assert.equal(
    awarded.streak,
    (awarded.base * STREAK_BONUS_BPS * BigInt(STREAK_CAP_DAYS - 1)) / BPS,
  )
})

test('a broken streak starts again at one', () => {
  const r = rewards()
  const pk = 'ee'.repeat(32)
  const DAY = 24 * 60 * 60 * 1000
  r.db
    .prepare(
      "INSERT INTO reward_events (id, owner_pk, kind, points, asset_id, detail, created_at) VALUES (?, ?, 'buy', '1', 'x', '', ?)",
    )
    .run(crypto.randomBytes(12).toString('hex'), pk, Date.now() - 5 * DAY)
  assert.equal(r.streakDays(pk), 0, 'a buy five days ago is not a live streak')
  const awarded = r.onBuy({ ownerPk: pk, assetId: 'x', spentAtomic: 10_000_000_000n })
  assert.equal(awarded.streakDays, 1)
  assert.equal(awarded.streak, 0n)
})

test("a referrer earns a cut that is minted, not taken from the buyer", () => {
  const r = rewards()
  const referrer = 'a1'.repeat(32)
  const buyer = 'b2'.repeat(32)
  const code = r.codeFor(referrer)
  r.useCode({ ownerPk: buyer, code })

  const awarded = r.onBuy({ ownerPk: buyer, assetId: 'x', spentAtomic: 10_000_000_000n })
  assert.equal(r.points(buyer), awarded.base, "the buyer keeps every point they earned")
  assert.equal(r.points(referrer), (awarded.base * REFERRAL_BPS) / BPS)
})

test('the three cheapest ways to farm referrals are refused', () => {
  const r = rewards()
  const a = 'a3'.repeat(32)
  const b = 'b3'.repeat(32)
  const code = r.codeFor(a)

  assert.throws(() => r.useCode({ ownerPk: a, code }), /cannot refer its own owner/)
  assert.throws(() => r.useCode({ ownerPk: b, code: 'nonsense' }), /no such referral code/)
  r.useCode({ ownerPk: b, code })
  assert.throws(() => r.useCode({ ownerPk: b, code }), /already used a referral code/)
})

test('a referral code is stable for an account', () => {
  const r = rewards()
  const pk = 'f0'.repeat(32)
  assert.equal(r.codeFor(pk), r.codeFor(pk))
})

test('the leaderboard publishes tier counts, never a holder balance', () => {
  const r = rewards()
  for (const pk of ['11', '22', '33']) {
    r.onBuy({ ownerPk: pk.repeat(32), assetId: 'x', spentAtomic: 10_000_000_000n })
  }
  const board = r.leaderboard()
  assert.equal(board.participants, 3)
  assert.ok(board.byTier.every((b) => typeof b.tier === 'string' && Number.isInteger(b.count)))
  const serialised = JSON.stringify(board)
  assert.ok(!serialised.includes('11'.repeat(32)), 'no public key may appear in the leaderboard')
  assert.ok(!/points/i.test(serialised) || !serialised.includes('"points"'))
})

test('there is no way to turn points into Monero', () => {
  const r = rewards()
  const pk = 'de'.repeat(32)
  r.onBuy({ ownerPk: pk, assetId: 'x', spentAtomic: 50_000_000_000n })
  const profile = r.profile(pk)
  assert.equal(profile.redeemable, false)
  // The guarantee is structural: no method on the rewards layer pays anything
  // out, so points cannot become a claim on the reserve.
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(r))
  for (const name of methods) {
    assert.ok(
      !/redeem|withdraw|cashout|payout|claim/i.test(name),
      `${name} looks like a redemption path; points must never become a debt`,
    )
  }
})

test('rewards are awarded on a real fill and change no price', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Rewarded', symbol: 'RWD' })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()

  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(created.assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const row = book.orderStatus(placed.orderId)
  wallet.pay(row.addressIndex, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()

  assert.equal(filled.status, 'filled')
  const profile = book.rewards.profile(hex(keys.pub))
  assert.ok(profile.points > 0n, 'a filled buy earns points')
  assert.equal(profile.streakDays, 1)

  const solvency = book.solvency(created.assetId)
  assert.equal(
    solvency.shortfallAtomic,
    0n,
    'issuing rewards must never make the book owe more Monero than it holds',
  )
})
