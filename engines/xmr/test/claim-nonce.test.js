// A claim op is single-use and short-lived (red team M3).
//
// A CLAIM names no note, so there was nothing for the book to spend: one
// signature paid that key's entitlement to the address inside it for ever,
// and became valid again after any restore. A claim now carries a nonce the
// book records, and an expiry that is mandatory and bounded.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { OPCODE, RETIRED_OPCODE, encodeClaimBody, hex, setNetworkByte } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, verifyOp } from '../server/ops.js'
import { NETWORK_BYTE } from '../server/config.js'
import { CLAIM_MAX_EXPIRY_BLOCKS, DividendError, Dividends } from '../server/dividends.js'
import { openDb } from '../server/db.js'

setNetworkByte(NETWORK_BYTE)

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

const fields = (pub, over = {}) => ({
  assetId: crypto.randomBytes(32),
  ownerPk: pub,
  nonce: crypto.randomBytes(32),
  minProceeds: 0n,
  notAfterHeight: 1_000n,
  payoutTo: 'SIM-dividend',
  ...over,
})

test('a claim op carries its nonce and expiry through sign, verify and decode', () => {
  const { priv, pub } = keypair()
  const f = fields(pub, { minProceeds: 42n, notAfterHeight: 1_234n })
  const parsed = verifyOp(signOp(encodeClaimBody(f), priv), NETWORK_BYTE)
  assert.equal(parsed.opcode, OPCODE.CLAIM)
  assert.equal(hex(parsed.fields.nonce), hex(f.nonce))
  assert.equal(parsed.fields.notAfterHeight, 1_234n)
  assert.equal(parsed.fields.minProceeds, 42n)
  assert.equal(parsed.fields.payoutTo, 'SIM-dividend')
})

test('a claim with no expiry cannot be encoded', () => {
  const { pub } = keypair()
  assert.throws(() => encodeClaimBody(fields(pub, { notAfterHeight: 0n })), /expiry/)
  assert.throws(() => encodeClaimBody(fields(pub, { notAfterHeight: undefined })), /expiry/)
  assert.throws(() => encodeClaimBody(fields(pub, { nonce: undefined })), /nonce/)
})

test('a hand-built claim with expiry 0 is refused at decode, signature or not', () => {
  const { priv, pub } = keypair()
  const encoded = encodeClaimBody(fields(pub))
  encoded.op.fill(0, 7 + 104, 7 + 112) // zero notAfterHeight inside the signed body
  assert.throws(() => verifyOp(signOp(encoded, priv), NETWORK_BYTE), /expiry/)
})

test('the old nonce-less claim format is refused, not reinterpreted', () => {
  const { priv, pub } = keypair()
  const encoded = encodeClaimBody(fields(pub))
  encoded.op[6] = RETIRED_OPCODE.CLAIM_V1
  assert.throws(() => verifyOp(signOp(encoded, priv), NETWORK_BYTE), /retired/)
})

test('the dividend side admits a nonce once, and only inside the expiry window', () => {
  const d = new Dividends(openDb(':memory:'))
  const nonce = hex(crypto.randomBytes(32))
  const base = { assetId: 'a1', ownerPk: 'pk1', nonce, height: 100 }
  const status409 = (re) => (err) => err instanceof DividendError && err.status === 409 && re.test(err.message)

  assert.throws(() => d.admitClaim({ ...base, notAfterHeight: 0n }), status409(/expiry/))
  assert.throws(() => d.admitClaim({ ...base, notAfterHeight: 99n }), status409(/expired/))
  assert.throws(
    () => d.admitClaim({ ...base, notAfterHeight: BigInt(100 + CLAIM_MAX_EXPIRY_BLOCKS + 1) }),
    status409(/at most/),
  )
  assert.throws(
    () => d.admitClaim({ ...base, notAfterHeight: 0xffffffffffffffffn }),
    status409(/at most/),
    'u64-max expiry is not a loophole',
  )

  d.admitClaim({ ...base, notAfterHeight: 150n })
  assert.throws(() => d.admitClaim({ ...base, notAfterHeight: 150n }), status409(/already been submitted/))
  // Another key may use the same nonce bytes: nonces are per key.
  d.admitClaim({ ...base, ownerPk: 'pk2', notAfterHeight: 150n })

  // A refusal before sending releases it, so the same signed op can be retried.
  assert.equal(d.releaseClaimNonce({ ownerPk: 'pk1', nonce }), true)
  d.admitClaim({ ...base, notAfterHeight: 150n })
})

test('used nonces are pruned once their claim has expired', () => {
  const db = openDb(':memory:')
  const d = new Dividends(db)
  d.admitClaim({ assetId: 'a1', ownerPk: 'pk', nonce: 'aa'.repeat(32), notAfterHeight: 110n, height: 100 })
  d.admitClaim({ assetId: 'a1', ownerPk: 'pk', nonce: 'bb'.repeat(32), notAfterHeight: 500n, height: 200 })
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM dividend_claim_nonces').get().n
  assert.equal(count(), 1, 'the expired one went; the live one stays')
})
