// Account protections on the new balance ops (server/balances.js,
// server/protections.js, docs/balances.md section 6). BALANCE_WITHDRAW is a
// payout: second factor, 48 h allowlist, daily limit and freeze, over the
// book and over HTTP. Linked payout wallets: labels and a default.
// Vectors V-BAL13, V-BAL14.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { OPCODE } from '../shared/ops-codec.js'
import { OP_CLASS, signLink } from '../server/protections.js'
import { createServer } from '../server/index.js'
import { address, enable2fa, listActive, opAuth, opProof, protBoot, sec, HOUR } from './protections-helpers.mjs'
import { b32, balanceOf, buyOp, deposit, keypair, pkOf, rejects, sellOp, transferOp, withdrawOp, XMR } from './balances-helpers.mjs'

test('V-BAL13a the inventory: every balance opcode is classified, and the withdrawal is a payout', () => {
  assert.equal(OP_CLASS[OPCODE.BALANCE_DEPOSIT], 'inflow')
  assert.equal(OP_CLASS[OPCODE.BALANCE_BUY], 'spend')
  assert.equal(OP_CLASS[OPCODE.BALANCE_SELL], 'spend')
  assert.equal(OP_CLASS[OPCODE.BALANCE_WITHDRAW], 'payout')
  assert.equal(OP_CLASS[OPCODE.TRANSFER], 'spend')
})

test('V-BAL13b over HTTP: every new spend and payout route refuses a protected key without a proof, with another op\'s proof, and when frozen', async () => {
  const env = protBoot({ book: { balances: true } })
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (path, op, proof) => fetch(base + path, { method: 'POST', headers: proof ? { 'x-xmrpad-second-factor': proof } : {}, body: Buffer.from(op).toString('hex') })
  try {
    const keys = keypair()
    await enable2fa(env.book, keys)
    const routes = {
      '/api/balance/buy': () => buyOp(env, { bal: keys, assetId: crypto.randomBytes(32).toString('hex'), spend: XMR }).op,
      '/api/balance/sell': () => sellOp(env, { owner: keys, bal: keys, assetId: crypto.randomBytes(32).toString('hex'), rho: b32(), units: 5n }),
      '/api/balance/withdraw': () => withdrawOp(env, { bal: keys, amount: XMR, payoutTo: address() }),
      '/api/balance/transfer': () => transferOp(env, { from: keys, to: keypair(), amount: 5n }),
    }
    for (const [route, build] of Object.entries(routes)) {
      const op = build()
      const none = await post(route, op)
      assert.equal(none.status, 403, `${route} without a proof`)
      assert.match((await none.json()).error, /second factor required/, route)
      const wrong = await post(route, op, opProof(build()))
      assert.equal(wrong.status, 403, `${route} with another op's proof`)
      const right = await post(route, op, opProof(op))
      assert.doesNotMatch((await right.json()).error ?? '', /second factor|frozen|allowlist/, route)
    }
    await sec(env.book, keys, 'freeze', {}, { proof: null })
    for (const [route, build] of Object.entries(routes)) {
      const op = build()
      const res = await post(route, op, opProof(op))
      assert.equal(res.status, 403, `${route} frozen`)
      assert.match((await res.json()).error, /frozen/, route)
    }
    // The flag-off book answers 404 on every balance route (V-BAL15 covers the rest).
    assert.equal((await fetch(`${base}/api/balance/policy`)).status, 200)
  } finally {
    server.close()
  }
})

test('V-BAL13c withdrawals: proof bound to the op, allowlist 48 h, daily limit, freeze holds a queued payout', async () => {
  const env = protBoot({ book: { balances: true } })
  const bal = keypair()
  await deposit(env, bal, 3n * XMR)
  await enable2fa(env.book, bal)
  const listed = address()
  await listActive(env, bal, listed)
  // Proof replay across ops.
  const a = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: listed })
  const b = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: listed })
  await rejects(env.book.balances.submitWithdraw(b, opAuth(a)), /second factor rejected/)
  // Unlisted and still-pending addresses.
  const u = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: address() })
  await rejects(env.book.balances.submitWithdraw(u, opAuth(u)), /allowlist/)
  const pending = address()
  await sec(env.book, bal, 'address-add', { address: pending })
  const p = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: pending })
  await rejects(env.book.balances.submitWithdraw(p, opAuth(p)), /allowlist/)
  assert.equal(balanceOf(env, bal), 3n * XMR, 'nothing left on a refusal')
  // Listed and active: pays.
  const ok = await env.book.balances.submitWithdraw(a, opAuth(a))
  assert.equal(ok.status, 'paid')
  // Daily limit: lower it, then a withdrawal over the room is refused.
  await sec(env.book, bal, 'limit-set', { atomic: String(XMR / 5n) })
  const over = withdrawOp(env, { bal, amount: XMR / 5n, payoutTo: listed })
  await rejects(env.book.balances.submitWithdraw(over, opAuth(over)), /daily withdrawal limit/)
  // Concurrent withdrawals cannot both use the same room.
  const c1 = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: listed })
  const c2 = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: listed })
  const both = await Promise.allSettled([env.book.balances.submitWithdraw(c1, opAuth(c1)), env.book.balances.submitWithdraw(c2, opAuth(c2))])
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1, 'only one fits the remaining room')
  // Freeze: refused at once; a payout queued before the freeze is held.
  env.clock.advance(25 * HOUR)
  const queued = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: listed })
  const real = env.wallet.transfer.bind(env.wallet)
  env.wallet.transfer = async () => {
    throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
  }
  const q = await env.book.balances.submitWithdraw(queued, opAuth(queued))
  assert.equal(q.status, 'payout_failed')
  env.wallet.transfer = real
  await sec(env.book, bal, 'freeze', {}, { proof: null })
  await env.book.tick()
  assert.notEqual(env.db.prepare('SELECT status FROM bal_withdrawals WHERE id = ?').get(q.withdrawalId).status, 'paid', 'held while frozen')
  const f = withdrawOp(env, { bal, amount: XMR / 10n, payoutTo: listed })
  await rejects(env.book.balances.submitWithdraw(f, opAuth(f)), /frozen/)
})

test('V-BAL14 linked payout wallets: labels (with spaces) and one default, never shortening the 48 h wait; the default is where a recovery pays balances', async () => {
  const env = protBoot({ book: { balances: true } })
  const account = keypair()
  const bal = keypair()
  env.book.protections.link(signLink({ network: env.book.protections.network, accountPk: pkOf(account), key: pkOf(bal), nonce: crypto.randomBytes(16).toString('hex') }, account.priv, bal.priv))
  await deposit(env, bal, XMR)
  await sec(env.book, account, 'allowlist-on')
  const cake = address()
  const added = await sec(env.book, account, 'address-add', { address: cake })
  const id = added.addressId
  await sec(env.book, account, 'address-label', { id, label: 'Cake phone' })
  // A pending address cannot be the default.
  await rejects(sec(env.book, account, 'address-default', { id }), /wait/)
  env.clock.advance(env.book.protections.delays.addressDelayMs)
  await sec(env.book, account, 'address-default', { id })
  const st = env.book.protections.state(pkOf(account))
  const entry = st.allowlist.entries.find((e) => e.id === id)
  assert.equal(entry.label, 'Cake phone')
  assert.equal(entry.isDefault, true)
  assert.ok(!JSON.stringify(st).includes(cake), 'state never echoes a whole address')
  // A second address becomes the default: only one at a time; adding never removes another.
  const feather = address()
  const id2 = (await sec(env.book, account, 'address-add', { address: feather })).addressId
  env.clock.advance(env.book.protections.delays.addressDelayMs)
  await sec(env.book, account, 'address-default', { id: id2 })
  const st2 = env.book.protections.state(pkOf(account)).allowlist.entries
  assert.deepEqual(st2.filter((e) => e.isDefault).map((e) => e.id), [id2])
  assert.equal(st2.length, 2)
  assert.equal(env.book.protections.defaultPayoutAddress(pkOf(bal)), feather, 'a linked key resolves to its account default')
  // Labels refuse control characters and over-long text.
  await rejects(sec(env.book, account, 'address-label', { id, label: 'a\nb' }), /printable/)
  await rejects(sec(env.book, account, 'address-label', { id, label: 'x'.repeat(41) }), /printable/)
  // The recovery manifest lists the balance under the default address.
  const notes = env.book.receipts.outstandingNotes()
  const leaf = notes.find((n) => n.rho === `bal:${pkOf(bal)}`)
  assert.equal(env.book.balances.manifestAddress(leaf).address, feather)
})
