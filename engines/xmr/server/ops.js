// Signature verification for XPAD ops.
//
// Ed25519 is done with Node's own crypto, never a hand-rolled implementation.
// Node wants an SPKI key object, and clients hand us a raw 32-byte public key,
// so we wrap it in the fixed SPKI prefix for Ed25519 (RFC 8410) and let Node
// do every piece of arithmetic that matters.

import crypto from 'node:crypto'
import {
  HEADER_LEN,
  SIG_DOMAIN,
  SPEND_DOMAIN,
  SIG_LEN,
  concat,
  decodeOp,
  hex,
} from '../shared/ops-codec.js'

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export const sha256 = (...parts) =>
  new Uint8Array(crypto.createHash('sha256').update(Buffer.concat(parts.map(Buffer.from))).digest())

export function publicKeyFromRaw(raw) {
  if (raw.length !== 32) throw new Error('an ed25519 public key is 32 bytes')
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(raw)]),
    format: 'der',
    type: 'spki',
  })
}

export function privateKeyFromSeed(seed) {
  if (seed.length !== 32) throw new Error('an ed25519 seed is 32 bytes')
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed)]),
    format: 'der',
    type: 'pkcs8',
  })
}

export const rawPublicKey = (keyObject) =>
  new Uint8Array(keyObject.export({ format: 'der', type: 'spki' }).subarray(12))

/** The 32 bytes an op's key signs. */
export const opDigest = (op, bodyLen) =>
  sha256(Buffer.from(SIG_DOMAIN, 'utf8'), Buffer.from(op.subarray(0, HEADER_LEN + bodyLen)))

/** Write a signature into an already-encoded op. */
export function signOp({ op, bodyLen }, privateKey) {
  const digest = opDigest(op, bodyLen)
  const sig = crypto.sign(null, Buffer.from(digest), privateKey)
  if (sig.length !== SIG_LEN) throw new Error('unexpected ed25519 signature length')
  op.set(sig, HEADER_LEN + bodyLen)
  return op
}

/**
 * Decode an op and reject it unless its signature is valid for the key the op
 * itself names. Throws with a reason the UI can show verbatim.
 */
export function verifyOp(bytes, expectedNetwork) {
  const parsed = decodeOp(bytes, expectedNetwork)
  const digest = opDigest(parsed.raw, parsed.bodyLen)
  let ok = false
  try {
    ok = crypto.verify(
      null,
      Buffer.from(digest),
      publicKeyFromRaw(parsed.signerPk),
      Buffer.from(parsed.signature),
    )
  } catch (err) {
    throw new Error(`the op's public key is not a valid ed25519 key: ${err.message}`)
  }
  if (!ok) throw new Error('signature does not match the public key named in the op')
  return parsed
}

/**
 * A note's spend marker. Derived, never chosen: the book recomputes it and
 * refuses any exit whose marker does not match, so a seller cannot dodge the
 * double-spend set by inventing a marker.
 */
export const spendMarkerFor = (rho, ownerPk) =>
  sha256(Buffer.from(SPEND_DOMAIN, 'utf8'), Buffer.from(rho), Buffer.from(ownerPk))

/**
 * A liquidity position's spend marker. A separate domain from a note's, so a
 * withdrawal and a sell can never produce the same marker: withdrawing shares
 * is not selling the token side, and the two must be told apart on chain if a
 * guardian ever audits them.
 */
export const LP_SPEND_DOMAIN = 'XPAD-LP-SPEND-V1'

export const lpSpendMarkerFor = (lpRho, ownerPk) =>
  sha256(Buffer.from(LP_SPEND_DOMAIN, 'utf8'), Buffer.from(lpRho), Buffer.from(ownerPk))

export const markersEqual = (a, b) =>
  a.length === b.length && a.every((v, i) => v === b[i])

export { hex, concat }
