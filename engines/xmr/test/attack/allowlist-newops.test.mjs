// V-AL2 — the team-only allowlist (server/allowlist.js) on the ops added
// after the first attack package: referral claims and creator-role handovers
// move money (or the right to it) and must hold the same line as orders and
// claims. A referral BINDING moves nothing and is deliberately not gated: the
// referred key still has to be listed to trade at all.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Allowlist } from '../../server/allowlist.js'
import { OPCODE, encodeCreatorTransferBody, encodeReferralClaimBody } from '../../shared/ops-codec.js'
import { boot, hex, keypair, makeMarket, signOp, unhex } from './helpers.mjs'

test('V-AL2 unlisted keys or payout addresses cannot claim referral money or take a creator role', async () => {
  const ctx = boot()
  const team = keypair()
  const outsider = keypair()
  const { assetId } = await makeMarket(ctx, { identity: { creator: { pubkey: hex(team.pub) } } })
  ctx.book.safety.allowlist = Allowlist.pinned({ keys: [hex(team.pub)], addresses: ['SIM-team'] })

  const refClaim = (k, payoutTo) =>
    ctx.book.submitReferralClaim(
      signOp(encodeReferralClaimBody({ ownerPk: k.pub, nonce: crypto.randomBytes(32), minProceeds: 1n, notAfterHeight: BigInt(ctx.wallet.blockHeight + 20), payoutTo }), k.priv),
    )
  await assert.rejects(refClaim(outsider, 'SIM-team'), (e) => e.status === 403, 'unlisted referrer key')
  await assert.rejects(refClaim(team, 'SIM-elsewhere'), (e) => e.status === 403, 'unlisted payout address')

  const offer = (from, to) =>
    ctx.book.submitCreatorTransfer(
      signOp(
        encodeCreatorTransferBody(OPCODE.CREATOR_TRANSFER_OFFER, { assetId: unhex(assetId), ownerPk: from.pub, subject: to.pub, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(ctx.wallet.blockHeight + 20) }),
        from.priv,
      ),
    )
  await assert.rejects(offer(team, outsider), (e) => e.status === 403, 'the role cannot be offered to an unlisted key')
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM creator_transfer_events').get().n, 0)
})
