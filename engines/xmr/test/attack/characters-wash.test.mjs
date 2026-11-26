// V-CHR8, V-CHR9: self-trade and wash trading. A key cannot buy its own
// character, and character trades earn no points (XP) and no referral share,
// so there is nothing to farm by trading between one's own keys.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { encodeReferralBindBody } from '../../shared/ops-codec.js'
import {
  assertLedger,
  bootChars,
  buyOp,
  keypair,
  list,
  makeCollection,
  mint,
  resell,
  signOp,
  DEPOSIT_CONFIRMATIONS,
} from './characters-helpers.mjs'

const count = (db, sql) => db.prepare(sql).get().n

test('V-CHR8 a key cannot buy its own listing: refused at submission and again at settlement', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx)
  const h = await mint(ctx, { collectionId: col.collectionId })
  const listed = await list(ctx, { keys: h.keys, characterId: h.characterId, price: 2_000_000_000n })
  await assert.rejects(ctx.book.characters.submitBuy(buyOp(ctx, { keys: h.keys, listingId: listed.listingId, maxPrice: 2_000_000_000n })), /cannot buy its own/)
  // Forge the race: a buy placed by another key is fine; the owner check at
  // settlement compares the current holder too.
  const b = keypair()
  const placed = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: b, listingId: listed.listingId, maxPrice: 2_000_000_000n }))
  ctx.db.prepare('UPDATE char_orders SET buyer_pk = ? WHERE id = ?').run(Buffer.from(h.keys.pub).toString('hex'), placed.orderId)
  ctx.wallet.pay(ctx.book.characters.orderStatus(placed.orderId).addressIndex, 2_000_000_000n)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  const o = ctx.book.characters.orderStatus(placed.orderId)
  assert.equal(o.status, 'refunded')
  assert.match(o.reason, /own character/)
  await assertLedger(ctx, assert)
})

test('V-CHR9 character mints and trades award no points and no referral share, even between referral-bound keys', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { royaltyBps: 100n, collectorBps: 100n })
  const referrer = keypair()
  const referred = keypair()
  // Bind referred -> referrer before its first trade.
  const bind = signOp(
    encodeReferralBindBody({ referredPk: referred.pub, referrerPk: referrer.pub, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(ctx.wallet.blockHeight + 100) }),
    referred.priv,
  )
  await ctx.book.submitReferralBind(bind)
  const xpBefore = count(ctx.db, 'SELECT COUNT(*) AS n FROM reward_events')
  const refBefore = count(ctx.db, 'SELECT COUNT(*) AS n FROM referral_inflows')
  const a = await mint(ctx, { collectionId: col.collectionId, keys: referrer })
  let holder = referrer
  // Wash the character back and forth between the two bound keys.
  for (let i = 0; i < 4; i++) {
    const next = holder === referrer ? referred : referrer
    const r = await resell(ctx, { seller: holder, characterId: a.characterId, price: 2_000_000_000n + BigInt(i) * 100_000_000n, buyer: next })
    assert.equal(r.order.status, 'filled', r.order.reason)
    holder = next
  }
  assert.equal(count(ctx.db, 'SELECT COUNT(*) AS n FROM reward_events'), xpBefore, 'no points for character trades')
  assert.equal(ctx.book.rewards.points(Buffer.from(referrer.pub).toString('hex')), ctx.book.rewards.points(Buffer.from(keypair().pub).toString('hex')), 'the referrer has the points of a fresh key')
  assert.equal(count(ctx.db, 'SELECT COUNT(*) AS n FROM referral_inflows'), refBefore, 'no referral share from character trades')
  // Every wash trade still paid the platform and the royalty.
  const sales = ctx.db.prepare('SELECT * FROM char_sales').all()
  assert.equal(sales.length, 4)
  for (const s of sales) assert.ok(BigInt(s.platform_atomic) > 0n && BigInt(s.royalty_atomic) > 0n)
  await assertLedger(ctx, assert)
})
