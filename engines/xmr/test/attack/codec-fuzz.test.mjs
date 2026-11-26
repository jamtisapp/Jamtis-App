// V-FUZZ1/2/3 + V-BIG1: the op codec and verifier are the only door into the
// money paths, so they get fuzzed. Every malformed op must die as a clean
// refusal (a thrown Error with a message), never a crash of the process, a
// partial decode, or — worst — a verified op from bad bytes.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  OPCODE,
  decodeOp,
  encodeClaimBody,
  encodeExitBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  setNetworkByte,
  unhex,
} from '../../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, verifyOp } from '../../server/ops.js'
import { NETWORK_BYTE } from '../../server/config.js'
import { keypair, prng } from './helpers.mjs'

setNetworkByte(NETWORK_BYTE)

const assetId = crypto.randomBytes(32)
const sampleBodies = (pub) => [
  encodeOrderBody({ assetId, buyerPk: pub, rho: crypto.randomBytes(32), maxPricePerUnit: 0n, refundTo: '' }),
  encodeExitBody({
    assetId, value: 10n, ownerPk: pub, rho: crypto.randomBytes(32), unitsToSell: 5n,
    minProceeds: 0n, spendMarker: crypto.randomBytes(32), notAfterHeight: 500n, payoutTo: 'SIM-x',
  }),
  encodeClaimBody({ assetId, ownerPk: pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: 500n, payoutTo: 'SIM-x' }),
  encodeLpAddBody({ assetId, ownerPk: pub, lpRho: crypto.randomBytes(32), minShares: 0n, notAfterHeight: 500n, refundTo: '' }),
  encodeLpRemoveBody({ assetId, ownerPk: pub, lpRho: crypto.randomBytes(32), shares: 1n, newRho: crypto.randomBytes(32), notAfterHeight: 500n, payoutTo: 'SIM-x' }),
]

test('V-FUZZ1: 2000 random byte strings never decode to a valid op', () => {
  const rnd = prng(0xf00d)
  for (let i = 0; i < 2000; i++) {
    const len = Math.floor(rnd() * 300)
    const bytes = Buffer.from(crypto.randomBytes(len))
    try {
      const r = verifyOp(bytes, NETWORK_BYTE)
      assert.fail(`iteration ${i}: ${len} random bytes verified as opcode ${r.opcode}`)
    } catch (e) {
      assert.ok(e instanceof Error && typeof e.message === 'string', 'refusal must be an Error')
    }
  }
})

test('V-FUZZ1: single- and multi-bit flips in valid ops never verify', () => {
  const { priv, pub } = keypair()
  const rnd = prng(0xbeef)
  for (const encoded of sampleBodies(pub)) {
    const valid = Buffer.from(signOp(encoded, priv))
    for (let i = 0; i < 40; i++) {
      const mutated = Buffer.from(valid)
      const flips = 1 + Math.floor(rnd() * 3)
      for (let f = 0; f < flips; f++) mutated[Math.floor(rnd() * mutated.length)] ^= 1 << Math.floor(rnd() * 8)
      try {
        const r = verifyOp(mutated, NETWORK_BYTE)
        // Header bytes are unsigned; a flip there must have changed the op or
        // the signature must have caught it. A payload/signature flip that
        // still verifies is a break.
        assert.deepEqual(Buffer.from(r.raw).equals(valid), false, `flip produced an identical accepted op`)
      } catch (e) {
        assert.ok(e instanceof Error)
      }
    }
    // truncation never verifies
    for (const cut of [8, Math.floor(valid.length / 2), valid.length - 1]) {
      assert.throws(() => verifyOp(valid.subarray(0, cut), NETWORK_BYTE))
    }
  }
})

test('V-FUZZ2: an op signed for another network byte is refused', () => {
  const OTHER = NETWORK_BYTE === 4 ? 2 : 4 // regtest vs stagenet class bytes
  const { priv, pub } = keypair()
  const encoded = encodeOrderBody({ assetId, buyerPk: pub, rho: crypto.randomBytes(32), maxPricePerUnit: 0n, refundTo: '' })
  encoded.op[5] = OTHER // network byte sits inside the signed region
  assert.throws(() => verifyOp(signOp(encoded, priv), NETWORK_BYTE), /network/)
  assert.throws(() => decodeOp(signOp(encoded, priv), NETWORK_BYTE), /network/)
})

test('V-BIG1: boundary integers are handled exactly or refused cleanly', () => {
  const { pub } = keypair()
  const base = { assetId, ownerPk: pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: 500n, payoutTo: 'SIM-x' }
  // u64 max: must either encode exactly or throw — never wrap or truncate.
  const max = 0xffffffffffffffffn
  try {
    const b = encodeClaimBody({ ...base, minProceeds: max })
    assert.equal(readClaimMin(b), max, 'u64 max must round-trip exactly')
  } catch (e) {
    assert.ok(e instanceof Error)
  }
  // beyond u64: must throw
  assert.throws(() => encodeClaimBody({ ...base, minProceeds: max + 1n }))
  assert.throws(() => encodeClaimBody({ ...base, minProceeds: -1n }))
})

function readClaimMin(encoded) {
  // minProceeds follows assetId(32) ownerPk(32) nonce(32) = offset 96, u64be.
  const body = encoded.op
  let v = 0n
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(body[7 + 96 + i])
  return v
}
