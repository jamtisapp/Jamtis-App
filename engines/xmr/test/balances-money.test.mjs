// In-app balances: deposits, instant buys, sells, withdrawals, finality and
// double spends (server/balances.js, docs/balances.md). Vectors V-BAL3..V-BAL8.

import test from 'node:test'
import assert from 'node:assert/strict'
import { makeMarket, buy } from './attack/helpers.mjs'
import {
  XMR,
  NO_LIMIT,
  balBoot,
  balanceBuy,
  balanceOf,
  buyOp,
  deposit,
  depositOp,
  hex,
  keypair,
  pkOf,
  rejects,
  sellOp,
  transferOp,
  withdrawOp,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  TRANSFER_KIND,
} from './balances-helpers.mjs'
import { checkInvariants, summarize } from '../audit/invariants.mjs'

test('V-BAL3 a deposit needs no payout address, credits in full at fill depth, and becomes a liability', async () => {
  const env = balBoot()
  const bal = keypair()
  const before = env.book.liabilitiesAtomic()
  const d = await env.book.balances.submitDeposit(depositOp(env, { keys: bal, refundTo: '' }))
  assert.match(d.payTo, /^SIM-/)
  const idx = env.db.prepare('SELECT address_index FROM bal_deposits WHERE id = ?').get(d.depositId).address_index
  env.wallet.pay(idx, 2n * XMR)
  env.wallet.mine(DEPOSIT_CONFIRMATIONS - 2)
  await env.book.tick()
  assert.equal(balanceOf(env, bal), 0n, 'not credited below the fill depth')
  env.wallet.mine(2)
  await env.book.tick()
  assert.equal(balanceOf(env, bal), 2n * XMR, 'credited at the fill depth')
  await env.book.tick()
  assert.equal(balanceOf(env, bal), 2n * XMR, 'credited once, however many ticks')
  assert.equal(env.book.liabilitiesAtomic() - before, 2n * XMR, 'the balance is a liability')

  // Trade/order and operational-liability caps never clip XMR already received
  // at a reusable balance address.
  env.book.safety.maxOrderAtomic = 5n * XMR
  env.book.safety.maxLiabilitiesAtomic = env.book.liabilitiesAtomic() + XMR
  const orderCap = env.book.safety.maxOrderAtomic
  env.wallet.pay(idx, 3n * XMR)
  env.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await env.book.tick()
  assert.equal(balanceOf(env, bal), 5n * XMR)
  assert.equal(env.book.safety.maxOrderAtomic, orderCap, 'balance funding does not change the trade/order cap')
  assert.equal(env.book.liabilitiesAtomic() - before, 5n * XMR, 'every received atomic unit remains owed to the user')
  const credit = env.db.prepare('SELECT credited_atomic, refunded_atomic, residue_atomic FROM bal_credits WHERE deposit_id = ? ORDER BY rowid DESC').get(d.depositId)
  assert.equal(BigInt(credit.credited_atomic), 3n * XMR)
  assert.equal(BigInt(credit.refunded_atomic), 0n)
  assert.equal(BigInt(credit.residue_atomic), 0n)
  assert.equal(env.db.prepare("SELECT count(*) n FROM payout_intents WHERE kind = 'balance-refund'").get().n, 0)
  assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))

  // A halted book takes no new deposit address (assertMoneyIn).
  env.book.safety.setHalt(true, 'test')
  const addressesBefore = env.wallet.addresses.size
  await rejects(env.book.balances.submitDeposit(depositOp(env, { keys: bal })), /halted/)
  assert.equal(env.wallet.addresses.size, addressesBefore, 'halt refuses before creating a deposit address')
})

test('V-BAL4 an instant buy debits the balance and mints the note in one step; the price limit and market modes are enforced', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const bal = keypair()
  await deposit(env, bal, 2n * XMR)
  const r = await balanceBuy(env, { bal, assetId, spend: XMR / 2n })
  assert.ok(r.unitsOut > 0n)
  assert.equal(balanceOf(env, bal), 2n * XMR - r.spentAtomic)
  const note = env.db.prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ?').get(pkOf(r.note), r.rho)
  assert.equal(BigInt(note.units), r.unitsOut)
  assert.match(note.order_id, /^bal:/)
  assert.equal(r.sellableNow, true, 'bought from a final balance: sellable at once')
  assert.ok(r.receipt, 'a buy receipt is issued')

  // Price limit below the price: refused, nothing spent.
  const was = balanceOf(env, bal)
  await rejects(balanceBuy(env, { bal, assetId, spend: XMR / 4n, maxPrice: 1n }), /above the 1 limit/)
  assert.equal(balanceOf(env, bal), was)
  // More than the balance holds.
  await rejects(balanceBuy(env, { bal, assetId, spend: 5n * XMR }), /holds/)
  assert.equal(balanceOf(env, bal), was)
  // Replay of the same signed buy.
  const b = buyOp(env, { bal, assetId, spend: XMR / 10n })
  await env.book.balances.submitBuy(b.op)
  await rejects(env.book.balances.submitBuy(b.op), /already used/)
  // Sealed and undecided escrow markets take per-order payments only.
  const sealed = await makeMarket(env, { modes: { fill: 'sealed' } })
  assert.equal(env.book.market(sealed.assetId).fillMode, 'sealed')
  await rejects(balanceBuy(env, { bal, assetId: sealed.assetId, spend: XMR / 10n }), /sealed/)
  const escrow = await makeMarket(env, { modes: { settlement: 'escrow' } }).catch(() => null)
  if (escrow && env.book.market(escrow.assetId)?.settlementMode === 'escrow' && env.book.market(escrow.assetId).status === 'active') {
    await rejects(balanceBuy(env, { bal, assetId: escrow.assetId, spend: XMR / 10n }), /escrow/)
  }
  assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))
})

test('V-BAL5 double spend: concurrent buys (same market and two markets) can never spend more than the balance', async () => {
  for (const twoMarkets of [false, true]) {
    const env = balBoot()
    const m1 = await makeMarket(env)
    const m2 = twoMarkets ? await makeMarket(env) : m1
    const bal = keypair()
    await deposit(env, bal, XMR)
    const spend = (6n * XMR) / 10n
    const ops = [buyOp(env, { bal, assetId: m1.assetId, spend }), buyOp(env, { bal, assetId: m2.assetId, spend }), buyOp(env, { bal, assetId: m1.assetId, spend })]
    const results = await Promise.allSettled(ops.map((o) => env.book.balances.submitBuy(o.op)))
    const ok = results.filter((r) => r.status === 'fulfilled')
    assert.equal(ok.length, 1, `exactly one buy fills (twoMarkets=${twoMarkets}): ${results.map((r) => r.reason?.message ?? 'ok').join(' | ')}`)
    for (const r of results.filter((x) => x.status === 'rejected')) assert.match(r.reason.message, /holds/)
    assert.equal(balanceOf(env, bal), XMR - ok[0].value.spentAtomic)
    assert.ok(balanceOf(env, bal) >= 0n)
    const notes = env.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE order_id LIKE 'bal:%'").get().n
    assert.equal(notes, 1, 'one note minted')
    assert.deepEqual(checkInvariants(env.db, { book: env.book }), [])
  }
  // Many small concurrent buys: the sum spent never exceeds the deposit.
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const bal = keypair()
  await deposit(env, bal, XMR)
  const ops = Array.from({ length: 12 }, () => buyOp(env, { bal, assetId, spend: XMR / 10n }))
  const results = await Promise.allSettled(ops.map((o) => env.book.balances.submitBuy(o.op)))
  const spent = results.filter((r) => r.status === 'fulfilled').reduce((t, r) => t + r.value.spentAtomic, 0n)
  assert.ok(spent <= XMR, `spent ${spent}`)
  assert.equal(balanceOf(env, bal), XMR - spent)
  assert.deepEqual(checkInvariants(env.db, { book: env.book }), [])
})

test('V-BAL6 finality: a not-yet-final deposit trades at once but cannot leave, and units it bought cannot be sold (or moved into sellability) before the deposit is final', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const bal = keypair()
  const other = keypair()
  await deposit(env, bal, 2n * XMR, { final: false })
  assert.equal(balanceOf(env, bal), 2n * XMR, 'credited at the fill depth')
  // Buying is allowed (an order fills at the same depth).
  const r = await balanceBuy(env, { bal, assetId, spend: XMR / 2n })
  assert.equal(r.sellableNow, false)
  // Nothing leaves before exit finality.
  await rejects(env.book.balances.submitWithdraw(withdrawOp(env, { bal, amount: XMR / 10n })), /not yet at 15 confirmations|can leave this balance now/)
  await rejects(env.book.balances.submitTransfer(transferOp(env, { from: bal, to: other, amount: XMR / 10n })), /can leave this balance now/)
  // The note it bought refuses to sell, exactly like an order's note.
  const units = r.unitsOut
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: r.note, bal, assetId, rho: r.rhoBytes, units })), /becomes sellable once the deposit that paid for it has 15 confirmations/)
  // Moving it to another key keeps the rule: the funding travels with it.
  const moved = keypair()
  const newRho = Buffer.alloc(32, 7)
  await env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NOTE, from: r.note, to: moved, subject: assetId, ref: r.rhoBytes, newRef: newRho, amount: units }))
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: moved, bal, assetId, rho: newRho, units })), /becomes sellable/)
  // Once the deposit is final: withdrawals and the sell go through.
  env.wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  const sold = await env.book.balances.submitSell(sellOp(env, { owner: moved, bal, assetId, rho: newRho, units }))
  assert.ok(sold.creditedAtomic > 0n)
  const w = await env.book.balances.submitWithdraw(withdrawOp(env, { bal, amount: XMR / 10n }))
  assert.equal(w.status, 'paid')
  assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))
})

test('V-BAL7 a sell into a balance spends the note once, pays no network fee and credits the balance', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const seller = keypair()
  const n = await buy({ ...env, assetId, atomic: XMR, keys: seller })
  const bal = keypair()
  const op = sellOp(env, { owner: seller, bal, assetId, rho: n.rho, units: n.units })
  const s = await env.book.balances.submitSell(op)
  assert.equal(balanceOf(env, bal), s.creditedAtomic)
  assert.ok(s.creditedAtomic > 0n && s.creditedAtomic <= s.grossAtomic)
  await rejects(env.book.balances.submitSell(op), /already spent/)
  // An ordinary exit of the same note is refused too: one spend set.
  assert.equal(env.db.prepare('SELECT spent FROM notes WHERE owner_pk = ? AND rho = ?').get(pkOf(seller), hex(n.rho)).spent, 1)
  // A floor above the proceeds is refused before anything moves.
  const n2 = await buy({ ...env, assetId, atomic: XMR, keys: seller })
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: n2.rho, units: n2.units, minProceeds: 10n * XMR })), /below the/)
  assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))
})

test('team allowlist: a sell is gated on the receiving balance, not on the per-note key', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const seller = keypair()
  const n = await buy({ ...env, assetId, atomic: XMR, keys: seller })
  const n2 = await buy({ ...env, assetId, atomic: XMR, keys: seller })
  const team = keypair()
  const outsider = keypair()
  const { Allowlist } = await import('../server/allowlist.js')
  // Only the balance key is listed; the note key is not.
  env.book.safety.allowlist = Allowlist.pinned({ keys: [pkOf(team)] })
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: seller, bal: outsider, assetId, rho: n.rho, units: n.units })), /not on the allowlist/)
  const s = await env.book.balances.submitSell(sellOp(env, { owner: seller, bal: team, assetId, rho: n2.rho, units: n2.units }))
  assert.equal(balanceOf(env, team), s.creditedAtomic)
})

test('V-BAL8 a withdrawal pays the amount less the live network fee, through the outbox, and never more than the final balance', async () => {
  const env = balBoot()
  const bal = keypair()
  await deposit(env, bal, XMR)
  const owedBefore = env.book.liabilitiesAtomic()
  await rejects(env.book.balances.submitWithdraw(withdrawOp(env, { bal, amount: 2n * XMR })), /holds/)
  const op = withdrawOp(env, { bal, amount: XMR / 2n, payoutTo: 'SIM-cake-phone' })
  const w = await env.book.balances.submitWithdraw(op)
  assert.equal(w.status, 'paid')
  assert.equal(w.payoutAtomic + w.exitFeeAtomic, XMR / 2n)
  assert.equal(balanceOf(env, bal), XMR / 2n)
  assert.ok(env.wallet.sent.some((s) => s.address === 'SIM-cake-phone' && s.amount === w.payoutAtomic))
  assert.equal(owedBefore - env.book.liabilitiesAtomic(), XMR / 2n, 'the whole amount left the liabilities once paid')
  await rejects(env.book.balances.submitWithdraw(op), /already used/)
  // A floor the fee would break is refused before anything moves.
  await rejects(env.book.balances.submitWithdraw(withdrawOp(env, { bal, amount: XMR / 10n, minPayout: XMR / 10n })), /below the/)
  assert.equal(balanceOf(env, bal), XMR / 2n)
  assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))
})

test('V-BAL8b a refused withdrawal stays owed and is retried; it is never lost from the liabilities', async () => {
  const env = balBoot()
  const bal = keypair()
  await deposit(env, bal, XMR)
  const owed = env.book.liabilitiesAtomic()
  const realSend = env.wallet.transfer.bind(env.wallet)
  env.wallet.transfer = async () => {
    throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
  }
  const w = await env.book.balances.submitWithdraw(withdrawOp(env, { bal, amount: XMR / 2n }))
  assert.equal(w.status, 'payout_failed')
  assert.equal(env.book.liabilitiesAtomic(), owed - (XMR / 2n - w.payoutAtomic), 'the payout is still owed; only the fee left')
  env.wallet.transfer = realSend
  await env.book.tick()
  assert.equal(env.db.prepare('SELECT status FROM bal_withdrawals WHERE id = ?').get(w.withdrawalId).status, 'paid')
})

test('V-BAL5b NO_LIMIT sanity: the helper limit is far above any curve price', () => {
  assert.ok(NO_LIMIT > 10n ** 12n)
})
