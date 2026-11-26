// The book's one-time-proof ledger (prot_proofs) is per account. A TOTP code
// is six digits, so two accounts will type the same code sooner or later; a
// ledger keyed on the proof alone refused the second account's valid code as
// "already used for a different request" (found building
// tools/accounts-rehearsal.mjs). With N codes recorded book-wide, a fresh code
// collided with probability N / 10^6: every TOTP payout on a busy book.

import test from 'node:test'
import assert from 'node:assert/strict'
import { protBoot, sec, enable2fa, keypair, hex } from './protections-helpers.mjs'

test('V-PROT2c the same TOTP digits on two accounts: each account may use them once', async () => {
  const env = protBoot()
  const x = keypair()
  const y = keypair()
  for (const k of [x, y]) assert.equal((await enable2fa(env.book, k)).state.secondFactor, true)
  const code = '123456'
  env.sf.loose.add(`${hex(x.pub)}:${code}`)
  env.sf.loose.add(`${hex(y.pub)}:${code}`)

  const a = await sec(env.book, x, 'limit-set', { atomic: '1000' }, { proof: code })
  assert.equal(a.state.limit.atomic, '1000')
  // Account Y's own, valid code with the same digits: accepted.
  const b = await sec(env.book, y, 'limit-set', { atomic: '2000' }, { proof: code })
  assert.equal(b.state.limit.atomic, '2000')
  // Within one account the ledger still binds a code to its first request.
  await assert.rejects(sec(env.book, x, 'limit-set', { atomic: '500' }, { proof: code }), /already used for a different request/)
  await assert.rejects(sec(env.book, y, 'freeze', {}, { proof: code }).then(() => sec(env.book, y, 'limit-set', { atomic: '10' }, { proof: code })), /already used for a different request/)
})
