// Shared harness for test/protections-*.test.mjs: a book with account
// protections on, a controllable clock, a second-factor test double standing
// in for part A (server/accounts.js), and an alert spy.

import crypto from 'node:crypto'
import { boot, keypair, hex, NETWORK_BYTE } from './attack/helpers.mjs'
import { NETWORK } from '../server/config.js'
import { decodeOp } from '../shared/ops-codec.js'
import { opDigest } from '../server/ops.js'
import { ADDRESS_PREFIXES, base58Encode, decodeAddress, encodeAddress, keccak256 } from '../server/moneroaddr.js'
import { securityDigest, signSecurityRequest } from '../server/protections.js'

export { keypair, hex }

export const HOUR = 60 * 60 * 1000

/**
 * The part-A double. A proof is valid when it names the account and the exact
 * digest it is bound to, the way a WebAuthn assertion's challenge is. `loose`
 * proofs verify for ANY digest (a TOTP code is not bound to anything by
 * itself), so the book's own replay ledger is what must stop their reuse.
 */
export function secondFactorDouble() {
  const loose = new Set()
  const calls = []
  const fn = async (accountPk, proof, digest) => {
    calls.push({ accountPk, proof, digest })
    return proof === boundProof(accountPk, digest) || loose.has(`${accountPk}:${proof}`)
  }
  return { fn, loose, calls }
}

export const boundProof = (accountPk, digest) => `proof:${accountPk}:${digest}`

export function clock(start = 1_800_000_000_000) {
  const c = { t: start, now: () => c.t, advance: (ms) => (c.t += ms) }
  return c
}

export function protBoot(options = {}) {
  const c = options.clock ?? clock()
  const sf = secondFactorDouble()
  const alerts = []
  const env = boot({
    accounts: true,
    ...options.book,
    protections: {
      now: c.now,
      verifySecondFactor: sf.fn,
      alert: (pk, kind, details) => alerts.push({ pk, kind, details }),
    },
  })
  return { ...env, clock: c, sf, alerts }
}

/** One signed security request. `proof`: 'auto' (bound to this request), null, or a string. */
export async function sec(book, keys, action, params = {}, { proof = 'auto', nonce = crypto.randomBytes(16).toString('hex') } = {}) {
  const accountPk = hex(keys.pub)
  const network = book.protections.network
  const body = signSecurityRequest({ network, accountPk, action, nonce, params }, keys.priv)
  const digest = securityDigest({ network, accountPk, action, nonce, params })
  const factor = proof === 'auto' ? boundProof(accountPk, digest) : proof
  return book.protections.handle(body, factor)
}

export function signedRequest(book, keys, action, params = {}, nonce = crypto.randomBytes(16).toString('hex')) {
  const accountPk = hex(keys.pub)
  const network = book.protections.network
  return {
    body: signSecurityRequest({ network, accountPk, action, nonce, params }, keys.priv),
    digest: securityDigest({ network, accountPk, action, nonce, params }),
  }
}

/** The proof part A would issue for this exact op. */
export function opProof(opBytes) {
  const parsed = decodeOp(opBytes, NETWORK_BYTE)
  return boundProof(hex(parsed.signerPk), hex(opDigest(parsed.raw, parsed.bodyLen)))
}

export const opAuth = (opBytes) => ({ secondFactor: opProof(opBytes) })

/** A real, checksummed address on this book's network. */
export function address(kind = 'standard') {
  const network = NETWORK === 'regtest' ? 'mainnet' : NETWORK
  const spend = crypto.randomBytes(32).toString('hex')
  const view = crypto.randomBytes(32).toString('hex')
  if (kind !== 'integrated') return encodeAddress({ network, kind, spendPublicKey: spend, viewPublicKey: view })
  return integratedOf(encodeAddress({ network, kind: 'standard', spendPublicKey: spend, viewPublicKey: view }))
}

/** The integrated address over the same keys as a standard one. */
export function integratedOf(standard, paymentId = crypto.randomBytes(8)) {
  const network = NETWORK === 'regtest' ? 'mainnet' : NETWORK
  const { spendPublicKey, viewPublicKey } = decodeAddress(standard)
  const body = new Uint8Array(1 + 64 + 8)
  body[0] = ADDRESS_PREFIXES[network].integrated
  body.set(Buffer.from(spendPublicKey, 'hex'), 1)
  body.set(Buffer.from(viewPublicKey, 'hex'), 33)
  body.set(paymentId, 65)
  const all = new Uint8Array(body.length + 4)
  all.set(body)
  all.set(keccak256(body).subarray(0, 4), body.length)
  return base58Encode(all)
}

export async function enable2fa(book, keys) {
  return sec(book, keys, 'enable-2fa')
}

/** List an address and wait its delay out. */
export async function listActive(env, keys, addr) {
  await sec(env.book, keys, 'allowlist-on')
  const r = await sec(env.book, keys, 'address-add', { address: addr })
  env.clock.advance(env.book.protections.delays.addressDelayMs)
  return r
}

export async function rejects(promise, re) {
  try {
    await promise
  } catch (err) {
    if (re && !re.test(String(err.message))) throw new Error(`rejected with "${err.message}", expected ${re}`)
    return err
  }
  throw new Error(`expected a rejection matching ${re}`)
}
