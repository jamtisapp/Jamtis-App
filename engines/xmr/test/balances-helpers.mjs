// Shared harness for test/balances-*.test.mjs (server/balances.js,
// docs/balances.md): a book with in-app balances on, against the simulated
// wallet, and signed-op builders for every balance op.

import crypto from 'node:crypto'
import { boot, keypair, signOp, hex, unhex, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, NETWORK_BYTE } from './attack/helpers.mjs'
import {
  COSIGN_ROLE,
  TRANSFER_KIND,
  encodeBalanceBuyBody,
  encodeBalanceDepositBody,
  encodeBalanceSellBody,
  encodeBalanceWithdrawBody,
  encodeTransferBody,
  setTransferCosig,
} from '../shared/ops-codec.js'
import { spendMarkerFor } from '../server/ops.js'
import { signTransferCosig } from '../server/balances.js'

export { keypair, hex, unhex, signOp, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, NETWORK_BYTE, TRANSFER_KIND }

export const XMR = 1_000_000_000_000n
export const NO_LIMIT = 10n ** 15n
export const b32 = () => crypto.randomBytes(32)
export const pkOf = (k) => hex(k.pub)

export function balBoot(options = {}) {
  return boot({ balances: true, ...options })
}

export const expiry = (env, n = 500) => BigInt(env.wallet.blockHeight + n)

export function depositOp(env, { keys, refundTo = 'SIM-bal-refund', nonce = b32(), notAfterHeight }) {
  return signOp(encodeBalanceDepositBody({ balancePk: keys.pub, nonce, notAfterHeight: notAfterHeight ?? expiry(env), refundTo }), keys.priv)
}

/**
 * Open a deposit address for `keys`, pay `atomic` into it and tick it to the
 * fill depth (credited). `final`: mine on to exit finality too.
 */
export async function deposit(env, keys, atomic, { final = true, refundTo } = {}) {
  const d = await env.book.balances.submitDeposit(depositOp(env, { keys, refundTo }))
  const row = env.db.prepare('SELECT address_index FROM bal_deposits WHERE id = ?').get(d.depositId)
  env.wallet.pay(row.address_index, atomic)
  env.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await env.book.tick()
  if (final) env.wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  return { ...d, addressIndex: row.address_index }
}

export function buyOp(env, { bal, note = keypair(), assetId, spend, maxPrice = NO_LIMIT, rho = b32(), nonce = b32(), notAfterHeight }) {
  const op = signOp(
    encodeBalanceBuyBody({ balancePk: bal.pub, assetId: unhex(assetId), notePk: note.pub, rho, spendAtomic: spend, maxPricePerUnit: maxPrice, nonce, notAfterHeight: notAfterHeight ?? expiry(env) }),
    bal.priv,
  )
  return { op, note, rho }
}

export async function balanceBuy(env, args) {
  const b = buyOp(env, args)
  const r = await env.book.balances.submitBuy(b.op, args.auth ?? {})
  return { ...r, note: b.note, rhoBytes: b.rho }
}

export function sellOp(env, { owner, bal, assetId, rho, units, minProceeds = 1n, notAfterHeight }) {
  return signOp(
    encodeBalanceSellBody({ ownerPk: owner.pub, assetId: unhex(assetId), rho, value: units, minProceeds, spendMarker: spendMarkerFor(rho, owner.pub), balancePk: bal.pub, notAfterHeight: notAfterHeight ?? expiry(env) }),
    owner.priv,
  )
}

export function withdrawOp(env, { bal, amount, payoutTo = 'SIM-bal-out', minPayout = 0n, nonce = b32(), notAfterHeight }) {
  return signOp(encodeBalanceWithdrawBody({ balancePk: bal.pub, nonce, amountAtomic: amount, minPayout, notAfterHeight: notAfterHeight ?? expiry(env), payoutTo }), bal.priv)
}

/** A TRANSFER signed by `from`, cosigned by `to` (and `payer`). `cosignAs` overrides the cosigning key (forgery tests). */
export function transferOp(env, { kind = TRANSFER_KIND.XMR, from, to, payer = null, subject, ref, newRef, amount = 0n, toOther = false, recoveryTo = '', nonce = b32(), notAfterHeight, cosignAs = null, payerCosignAs = null }) {
  const e = encodeTransferBody({
    kind,
    toOther,
    fromPk: from.pub,
    toPk: to.pub,
    subject: subject ? (typeof subject === 'string' ? unhex(subject) : subject) : undefined,
    ref: ref ? (typeof ref === 'string' ? unhex(ref) : ref) : undefined,
    newRef: newRef ? (typeof newRef === 'string' ? unhex(newRef) : newRef) : undefined,
    amount,
    nonce,
    notAfterHeight: notAfterHeight ?? expiry(env),
    payerPk: payer?.pub,
    recoveryTo,
  })
  setTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, signTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, (cosignAs ?? to).priv))
  if (payer) setTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.PAYER, signTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.PAYER, (payerCosignAs ?? payer).priv))
  return signOp(e, from.priv)
}

export const balanceOf = (env, k) => {
  const r = env.db.prepare('SELECT atomic FROM bal_accounts WHERE balance_pk = ?').get(pkOf(k))
  return r ? BigInt(r.atomic) : 0n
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
