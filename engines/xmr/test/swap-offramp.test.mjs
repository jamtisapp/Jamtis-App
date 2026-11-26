// Cash-out off-ramp (server/swap.js, docs/onramp.md): a signed money-out op
// pays the provider's per-swap XMR deposit address through the normal path
// and every account protection; the 48 h allowlist applies to the Solana
// destination the user typed (`sol:<address>`). Vectors V-SWAP11..V-SWAP17.

import test from 'node:test'
import assert from 'node:assert/strict'
import { DEPOSIT_CONFIRMATIONS, refOf, rejects, solAddr, step, swapBoot, tickAll } from './swap-helpers.mjs'
import { balanceOf, deposit, hex, keypair, withdrawOp, XMR } from './balances-helpers.mjs'
import { enable2fa, listActive, opAuth, sec } from './protections-helpers.mjs'
import { buy, makeMarket, signOp, spendMarkerFor, unhex } from './attack/helpers.mjs'
import { encodeExitBody } from '../shared/ops-codec.js'
import { normalizeAddress } from '../server/protections.js'
import { sellFloor } from './limits.mjs'

const AMOUNT = XMR / 10n

async function setup(over = {}) {
  const env = swapBoot(over)
  const bal = keypair()
  await deposit(env, bal, XMR)
  return { env, bal }
}

async function cashOut(env, bal, { dest = solAddr(), amount = AMOUNT, auth = null, to = 'SOL' } = {}) {
  const q = await env.desk.withdrawQuote({ to, xmrAtomic: String(amount), destAddress: dest })
  const op = withdrawOp(env, { bal, amount, payoutTo: q.depositAddress })
  const r = await env.desk.withdraw({ quoteId: q.quoteId, op: hex(op) }, auth === 'proof' ? opAuth(op) : auth ?? {})
  return { q, op, r, dest }
}

test('V-SWAP11 cash-out: the op pays the provider deposit address, the balance is debited, the swap runs to arrived', async () => {
  const { env, bal } = await setup()
  const dest = solAddr()
  const q = await env.desk.withdrawQuote({ to: 'SOL', xmrAtomic: String(AMOUNT), destAddress: dest })
  assert.equal(q.xmrAtomic, String(AMOUNT))
  assert.equal(BigInt(q.sendAtomic) + BigInt(q.exitFeeAtomic), AMOUNT, 'the provider gets the amount less the network fee')
  assert.equal(q.allowlistEntry, `sol:${dest}`)
  assert.equal(env.provider.lastMinKyc, 'A', 'off-ramp asks for KYC rating A by default')
  const trade = env.provider.trade(env.db.prepare('SELECT provider_ref FROM ramp_quotes WHERE id = ?').get(q.quoteId).provider_ref)
  assert.equal(trade.payoutAddress, dest)
  assert.match(trade.refundAddress, /swap-refund/, 'the refund goes to a subaddress of ours')
  const before = balanceOf(env, bal)
  const op = withdrawOp(env, { bal, amount: AMOUNT, payoutTo: q.depositAddress })
  const r = await env.desk.withdraw({ quoteId: q.quoteId, op: hex(op) })
  assert.equal(r.payoutStatus, 'paid')
  assert.equal(r.xmrAtomic, q.sendAtomic)
  assert.equal(balanceOf(env, bal), before - AMOUNT)
  await env.desk.tick()
  assert.equal(env.desk.status(r.swapId).state, 'confirming')
  assert.equal((await step(env, r.swapId, 2)).state, 'exchanging')
  assert.equal((await step(env, r.swapId)).state, 'sending')
  const done = await step(env, r.swapId)
  assert.equal(done.state, 'arrived')
  assert.match(done.note, /its word/)
  assert.equal(done.etaMinutes, 0)
})

test('V-SWAP12 the op must match the quote, and a quote pays exactly one op', async () => {
  const { env, bal } = await setup()
  const q = await env.desk.withdrawQuote({ to: 'USDC-SOL', xmrAtomic: String(AMOUNT), destAddress: solAddr() })
  await rejects(env.desk.withdraw({ quoteId: q.quoteId, op: hex(withdrawOp(env, { bal, amount: AMOUNT, payoutTo: 'SIM-elsewhere' })) }), /depositAddress/, 400)
  await rejects(env.desk.withdraw({ quoteId: q.quoteId, op: hex(withdrawOp(env, { bal, amount: AMOUNT + 1n, payoutTo: q.depositAddress })) }), /exactly the quoted/, 400)
  await rejects(env.desk.withdraw({ quoteId: q.quoteId, op: 'zz' }), /hex/, 400)
  const ok = await env.desk.withdraw({ quoteId: q.quoteId, op: hex(withdrawOp(env, { bal, amount: AMOUNT, payoutTo: q.depositAddress })) })
  assert.ok(ok.swapId)
  const before = balanceOf(env, bal)
  await rejects(env.desk.withdraw({ quoteId: q.quoteId, op: hex(withdrawOp(env, { bal, amount: AMOUNT, payoutTo: q.depositAddress })) }), /already used/, 409)
  assert.equal(balanceOf(env, bal), before, 'a second op on the same quote moves nothing')
  const late = await env.desk.withdrawQuote({ to: 'SOL', xmrAtomic: String(AMOUNT), destAddress: solAddr() })
  env.clock.advance(11 * 60 * 1000)
  await rejects(env.desk.withdraw({ quoteId: late.quoteId, op: hex(withdrawOp(env, { bal, amount: AMOUNT, payoutTo: late.depositAddress })) }), /expired/, 409)
  await rejects(env.desk.withdrawQuote({ to: 'SOL', xmrAtomic: '0', destAddress: solAddr() }), /positive/, 400)
  await rejects(env.desk.withdrawQuote({ to: 'SOL', xmrAtomic: String(AMOUNT), destAddress: 'bad' }), /Solana/, 400)
  await rejects(env.desk.withdrawQuote({ to: 'SOL', xmrAtomic: '1', destAddress: solAddr() }), /network fee/, 409)
})

test('V-SWAP13 protections: second factor, 48 h allowlist on the Solana destination, freeze and the daily limit all hold', async () => {
  const { env, bal } = await setup()
  await enable2fa(env.book, bal)
  await rejects(cashOut(env, bal), /second factor required/, 403)
  const ok = await cashOut(env, bal, { auth: 'proof' })
  assert.equal(ok.r.payoutStatus, 'paid', 'with the proof bound to the op it pays')

  // Allowlist on: the destination must be listed as sol:<address> and past its wait.
  const listed = solAddr()
  await listActive(env, bal, `sol:${listed}`)
  await rejects(cashOut(env, bal, { auth: 'proof' }), /allowlist/, 403)
  const pending = solAddr()
  await sec(env.book, bal, 'address-add', { address: `sol:${pending}` })
  await rejects(cashOut(env, bal, { dest: pending, auth: 'proof' }), /allowlist/, 403)
  const before = balanceOf(env, bal)
  const good = await cashOut(env, bal, { dest: listed, auth: 'proof' })
  assert.equal(good.r.payoutStatus, 'paid')
  assert.equal(balanceOf(env, bal), before - AMOUNT)

  // Once the quote is used its deposit address is an ordinary unlisted address:
  // paying it again through the balance route is refused by the allowlist.
  const again = withdrawOp(env, { bal, amount: AMOUNT, payoutTo: good.q.depositAddress })
  await rejects(env.book.balances.submitWithdraw(again, opAuth(again)), /allowlist/)

  // Daily limit.
  await sec(env.book, bal, 'limit-set', { atomic: String(AMOUNT / 2n) })
  await rejects(cashOut(env, bal, { dest: listed, auth: 'proof' }), /daily withdrawal limit/, 403)
  // Freeze.
  await sec(env.book, bal, 'freeze', {}, { proof: null })
  await rejects(cashOut(env, bal, { dest: listed, auth: 'proof' }), /frozen/, 403)
  // A refused op hands the quote back: nothing was committed.
  assert.equal(env.db.prepare("SELECT COUNT(*) AS n FROM ramp_quotes WHERE status = 'submitting'").get().n, 0)
})

test('V-SWAP14 a provider refund lands on our per-swap subaddress and re-credits the balance', async () => {
  const { env, bal } = await setup()
  const { r } = await cashOut(env, bal)
  const after = balanceOf(env, bal)
  const row = refOf(env, r.swapId)
  env.provider.set(row.provider_ref, 'refunded')
  await env.desk.tick()
  assert.equal(env.desk.status(r.swapId).state, 'held', 'the provider saying "refunded" is not the refund')
  const back = BigInt(row.deposit_base) - 1_000_000n
  env.wallet.pay(row.refund_index, back)
  env.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await tickAll(env)
  const s = env.desk.status(r.swapId)
  assert.equal(s.state, 'refunded')
  assert.equal(s.xmrAtomic, String(back))
  assert.equal(balanceOf(env, bal), after + back)
})

test('V-SWAP15 held, failed and expired after we paid: visible, never re-sent; in flight in the operator view', async () => {
  const { env, bal } = await setup()
  const a = (await cashOut(env, bal)).r.swapId
  const b = (await cashOut(env, bal)).r.swapId
  env.provider.set(refOf(env, a).provider_ref, 'held')
  env.provider.set(refOf(env, b).provider_ref, 'expired')
  const sent = env.wallet.outgoingTransfers ? (await env.wallet.outgoingTransfers()).length : 0
  await env.desk.tick()
  await env.desk.tick()
  assert.equal(env.desk.status(a).state, 'held')
  assert.ok(env.desk.status(a).supportUrl)
  assert.equal(env.desk.status(b).state, 'held')
  assert.match(env.desk.status(b).note, /refund/)
  assert.equal((await env.wallet.outgoingTransfers()).length, sent, 'reconciliation sends nothing')
  const view = env.desk.operatorView()
  assert.equal(BigInt(view.inFlightOutAtomic), BigInt(refOf(env, a).deposit_base) + BigInt(refOf(env, b).deposit_base))
  env.provider.set(refOf(env, a).provider_ref, 'failed')
  await env.desk.tick()
  assert.equal(env.desk.status(a).state, 'failed')
})

test('V-SWAP16 a deposit address paid outside the swap route is adopted and tracked', async () => {
  const { env, bal } = await setup()
  const q = await env.desk.withdrawQuote({ to: 'SOL', xmrAtomic: String(AMOUNT), destAddress: solAddr() })
  const op = withdrawOp(env, { bal, amount: AMOUNT, payoutTo: q.depositAddress })
  await env.book.balances.submitWithdraw(op, {})
  await env.desk.tick()
  const row = env.db.prepare('SELECT * FROM ramp_swaps WHERE quote_id = ?').get(q.quoteId)
  assert.ok(row, 'adopted')
  assert.equal(row.payout_kind, 'balance')
  assert.ok(row.refund_deposit_id, 'its refund address re-credits the balance')
  assert.equal(env.db.prepare('SELECT status FROM ramp_quotes WHERE id = ?').get(q.quoteId).status, 'used')
})

test('V-SWAP17 sol: allowlist entries are canonical, never a default Monero payout, and an EXIT op can cash out', async () => {
  assert.equal(normalizeAddress(`sol:${'1'.repeat(44)}`).ok, false)
  assert.equal(normalizeAddress('sol:0xdead').ok, false)
  const good = solAddr()
  assert.deepEqual(normalizeAddress(`sol:${good}`), { ok: true, address: `sol:${good}`, kind: 'swap-dest' })
  const { env, bal } = await setup()
  await listActive(env, bal, `sol:${good}`)
  const id = env.db.prepare("SELECT id FROM prot_addresses WHERE address = ?").get(`sol:${good}`).id
  await rejects(sec(env.book, bal, 'address-default', { id }), /cannot be the default/)

  // EXIT: a position sold straight to the provider; a refund re-credits the note key's balance.
  const { assetId } = await makeMarket(env)
  const keys = keypair()
  const b = await buy({ book: env.book, wallet: env.wallet, assetId, atomic: XMR, keys })
  const q = await env.desk.withdrawQuote({ to: 'SOL', xmrAtomic: String(AMOUNT), destAddress: solAddr() })
  const op = signOp(
    encodeExitBody({ assetId: unhex(assetId), value: b.units, ownerPk: keys.pub, rho: b.rho, unitsToSell: b.units, minProceeds: sellFloor(env.book, assetId, b.units), spendMarker: spendMarkerFor(b.rho, keys.pub), notAfterHeight: BigInt(env.wallet.blockHeight + 500), payoutTo: q.depositAddress }),
    keys.priv,
  )
  const r = await env.desk.withdraw({ quoteId: q.quoteId, op: hex(op) })
  const row = refOf(env, r.swapId)
  assert.equal(row.payout_kind, 'exit')
  assert.equal(row.balance_pk, hex(keys.pub))
  assert.equal(env.db.prepare('SELECT balance_pk FROM bal_deposits WHERE id = ?').get(row.refund_deposit_id).balance_pk, hex(keys.pub))
})
