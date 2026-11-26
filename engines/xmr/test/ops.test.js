import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  OPCODE,
  encodeExitBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
} from '../shared/ops-codec.js'
import {
  privateKeyFromSeed,
  rawPublicKey,
  signOp,
  spendMarkerFor,
  verifyOp,
} from '../server/ops.js'
import { NETWORK_BYTE } from '../server/config.js'

setNetworkByte(NETWORK_BYTE)

function keypair() {
  const seed = crypto.randomBytes(32)
  const priv = privateKeyFromSeed(seed)
  const pub = rawPublicKey(crypto.createPublicKey(priv))
  return { priv, pub }
}

const order = (over = {}) => {
  const { priv, pub } = over.keys ?? keypair()
  const encoded = encodeOrderBody({
    assetId: over.assetId ?? crypto.randomBytes(32),
    buyerPk: over.buyerPk ?? pub,
    rho: over.rho ?? crypto.randomBytes(32),
    maxPricePerUnit: over.maxPricePerUnit ?? 0n,
    refundTo: over.refundTo ?? '',
  })
  return { op: signOp(encoded, priv), priv, pub }
}

test('a signed order round trips through encode, verify and decode', () => {
  const assetId = crypto.randomBytes(32)
  const rho = crypto.randomBytes(32)
  const { op, pub } = order({ assetId, rho, maxPricePerUnit: 123_456n, refundTo: 'SIM-stagenet-refund' })
  const parsed = verifyOp(op, NETWORK_BYTE)
  assert.equal(parsed.opcode, OPCODE.ORDER)
  assert.equal(hex(parsed.fields.assetId), hex(assetId))
  assert.equal(hex(parsed.fields.rho), hex(rho))
  assert.equal(hex(parsed.fields.buyerPk), hex(pub))
  assert.equal(parsed.fields.maxPricePerUnit, 123_456n)
  assert.equal(parsed.fields.refundTo, 'SIM-stagenet-refund')
})

test('a flipped byte anywhere in the signed region is rejected', () => {
  const { op } = order()
  for (const i of [0, 5, 6, 10, 60, 100]) {
    const tampered = Uint8Array.from(op)
    tampered[i] ^= 0x01
    assert.throws(() => verifyOp(tampered, NETWORK_BYTE), /signature|XPAD|network|opcode|version/i)
  }
})

test('a signature from the wrong key is rejected', () => {
  const victim = keypair()
  const attacker = keypair()
  const encoded = encodeOrderBody({
    assetId: crypto.randomBytes(32),
    buyerPk: victim.pub, // claims to be the victim
    rho: crypto.randomBytes(32),
    maxPricePerUnit: 0n,
    refundTo: '',
  })
  signOp(encoded, attacker.priv) // but signs with the attacker's key
  assert.throws(() => verifyOp(encoded.op, NETWORK_BYTE), /signature does not match/)
})

test('an op for another network cannot be replayed here', () => {
  const other = NETWORK_BYTE === 1 ? 2 : 1
  setNetworkByte(other)
  const { op } = order()
  setNetworkByte(NETWORK_BYTE)
  assert.throws(() => verifyOp(op, NETWORK_BYTE), /network/)
})

test('a truncated op is rejected rather than half parsed', () => {
  const { op } = order()
  assert.throws(() => verifyOp(op.subarray(0, op.length - 1), NETWORK_BYTE), /truncated|length/)
  assert.throws(() => verifyOp(new Uint8Array(4), NETWORK_BYTE), /too short/)
})

test('exit ops carry the derived spend marker and cannot oversell the note', () => {
  const { priv, pub } = keypair()
  const rho = crypto.randomBytes(32)
  const assetId = crypto.randomBytes(32)
  const marker = spendMarkerFor(rho, pub)
  const encoded = encodeExitBody({
    assetId,
    value: 500n,
    ownerPk: pub,
    rho,
    unitsToSell: 500n,
    minProceeds: 7n,
    spendMarker: marker,
    notAfterHeight: 3_000_100n,
    payoutTo: 'SIM-stagenet-payout',
  })
  const parsed = verifyOp(signOp(encoded, priv), NETWORK_BYTE)
  assert.equal(parsed.opcode, OPCODE.EXIT)
  assert.equal(parsed.fields.value, 500n)
  assert.equal(parsed.fields.unitsToSell, 500n)
  assert.equal(parsed.fields.minProceeds, 7n)
  assert.equal(parsed.fields.notAfterHeight, 3_000_100n)
  assert.equal(parsed.fields.payoutTo, 'SIM-stagenet-payout')
  assert.equal(hex(parsed.fields.spendMarker), hex(marker))

  assert.throws(
    () =>
      encodeExitBody({
        assetId,
        value: 100n,
        ownerPk: pub,
        rho,
        unitsToSell: 101n,
        minProceeds: 0n,
        spendMarker: marker,
        notAfterHeight: 0n,
        payoutTo: 'SIM-x',
      }),
    /cannot sell more than the note holds/,
  )
})

test('an exit must name a payout destination', () => {
  const { pub } = keypair()
  assert.throws(
    () =>
      encodeExitBody({
        assetId: crypto.randomBytes(32),
        value: 1n,
        ownerPk: pub,
        rho: crypto.randomBytes(32),
        unitsToSell: 1n,
        minProceeds: 0n,
        spendMarker: crypto.randomBytes(32),
        notAfterHeight: 0n,
        payoutTo: '',
      }),
    /must name where the Monero goes/,
  )
})

test('the spend marker is a pure function of the note, not a free choice', () => {
  const rho = crypto.randomBytes(32)
  const { pub } = keypair()
  const other = keypair()
  assert.equal(hex(spendMarkerFor(rho, pub)), hex(spendMarkerFor(rho, pub)))
  assert.notEqual(hex(spendMarkerFor(rho, pub)), hex(spendMarkerFor(rho, other.pub)))
  assert.notEqual(hex(spendMarkerFor(crypto.randomBytes(32), pub)), hex(spendMarkerFor(rho, pub)))
})

test('fixed-size fields refuse the wrong length instead of padding', () => {
  const { pub } = keypair()
  assert.throws(
    () =>
      encodeOrderBody({
        assetId: crypto.randomBytes(31),
        buyerPk: pub,
        rho: crypto.randomBytes(32),
        maxPricePerUnit: 0n,
        refundTo: '',
      }),
    /assetId must be exactly 32 bytes/,
  )
})
