// V-RCV — receipt version downgrade. Receipts carry receiptVersion and older
// versions keep verifying over their own fields (receipts.js). A holder
// presenting a newer receipt AS an older version, with fields stripped or
// re-labelled, must not verify: that would let the referral or fee parts a
// trade signed be denied, or other ones claimed.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { encodeReferralBindBody } from '../../shared/ops-codec.js'
import { verifyReceipt } from '../../server/receipts.js'
import { boot, buy, hex, keypair, makeMarket, signOp, unhex } from './helpers.mjs'

test('V-RCV1 a current receipt relabelled as any older version, or stripped of its newer fields, does not verify', async () => {
  const ctx = boot()
  const creator = keypair()
  const { assetId } = await makeMarket(ctx, { fees: { totalBuyBps: 300, splits: { creator: 5_000, rewards: 5_000 } }, identity: { creator: { pubkey: hex(creator.pub) } } })
  const referrer = keypair()
  const k = keypair()
  await ctx.book.submitReferralBind(
    signOp(encodeReferralBindBody({ referredPk: k.pub, referrerPk: referrer.pub, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(ctx.wallet.blockHeight + 50) }), k.priv),
  )
  const r = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n, keys: k })
  const rc = JSON.parse(ctx.db.prepare('SELECT body FROM receipts WHERE order_id = ?').get(r.orderId).body)
  assert.equal(verifyReceipt(rc).ok, true)
  assert.equal(Number(rc.receiptVersion), 6)
  assert.equal(rc.referrerPk, hex(referrer.pub))
  void unhex

  const strip = (o, keys) => Object.fromEntries(Object.entries(o).filter(([key]) => !keys.includes(key)))
  const forgeries = {
    'as v5': { ...rc, receiptVersion: 5 },
    'as v5, terminal fields gone': strip({ ...rc, receiptVersion: 5 }, ['orderVenue', 'terminalBps', 'terminalFeeAtomic', 'terminalReferrerAtomic']),
    'relabelled terminal': { ...rc, orderVenue: 'terminal' },
    'terminal fee invented': { ...rc, terminalFeeAtomic: '1' },
    'as v4': { ...rc, receiptVersion: 4 },
    'as v4, LP fields gone': strip({ ...rc, receiptVersion: 4 }, ['lpBps', 'lpFeeAtomic']),
    'LP cut changed': { ...rc, lpFeeAtomic: String(BigInt(rc.lpFeeAtomic) + 1n) },
    'LP rate changed': { ...rc, lpBps: rc.lpBps === '25' ? '0' : '25' },
    'as v3': { ...rc, receiptVersion: 3 },
    'as v2': { ...rc, receiptVersion: 2 },
    'as v1 (no version)': strip(rc, ['receiptVersion']),
    'as v1, every fee field gone': strip(rc, ['receiptVersion', 'platformBps', 'creatorBps', 'splits', 'platformFeeAtomic', 'creatorFeeAtomic', 'creatorShareAtomic', 'holderRewardsAtomic', 'referralBps', 'referrerPk', 'referrerAtomic']),
    'version spelled 6.0': { ...rc, receiptVersion: '6.0' },
    'version 7': { ...rc, receiptVersion: 7 },
    'referrer removed': { ...rc, referrerPk: '' },
    'referrer moved': { ...rc, referrerPk: hex(keypair().pub) },
    'referral amount zeroed': { ...rc, referrerAtomic: '0' },
    'rules version dropped': strip(rc, ['rulesVersion']),
    'rules version older': { ...rc, rulesVersion: 0 },
  }
  for (const [name, f] of Object.entries(forgeries)) assert.equal(verifyReceipt(f).ok, false, name)
})
