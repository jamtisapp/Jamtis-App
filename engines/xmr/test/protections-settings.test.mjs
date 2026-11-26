// Account protections: the settings themselves (server/protections.js).
// Signed requests, second factor, allowlist delay, limit, freeze, weakening
// delays, cancellation, alerts; email change is part A's alone. Vectors
// V-PROT6..V-PROT14 in audit/vectors.md.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  HOUR,
  address,
  boundProof,
  enable2fa,
  hex,
  integratedOf,
  keypair,
  protBoot,
  rejects,
  sec,
  signedRequest,
} from './protections-helpers.mjs'
import { ACTIONS, accountsEnabled, normalizeAddress } from '../server/protections.js'
import { NETWORK } from '../server/config.js'

test('flag parsing: on/off only, off by default', () => {
  assert.equal(accountsEnabled(undefined), false)
  assert.equal(accountsEnabled('off'), false)
  assert.equal(accountsEnabled('on'), true)
  assert.throws(() => accountsEnabled('yes'), /on or off/)
})

test('V-PROT6 signed requests: bad signature, other key, replayed nonce, unknown fields and params are refused', async () => {
  const { book } = protBoot()
  const keys = keypair()
  const other = keypair()
  const { body } = signedRequest(book, keys, 'freeze')
  await rejects(book.protections.handle({ ...body, signature: '00'.repeat(64) }), /signature/)
  await rejects(book.protections.handle({ ...body, accountPk: hex(other.pub) }), /signature/)
  await book.protections.handle(body)
  await rejects(book.protections.handle(body), /already used/)
  const fresh = signedRequest(book, keys, 'state')
  await rejects(book.protections.handle({ ...fresh.body, effectiveAt: 0 }), /unknown field/)
  // A request-supplied time is never read: a param naming one is refused.
  const timed = signedRequest(book, keys, 'limit-set', { atomic: '5', effectiveAt: '0' })
  await rejects(book.protections.handle(timed.body), /takes no parameter effectiveAt/)
  // Signed for another network: the digest differs, so the signature fails.
  const net = signedRequest(book, keys, 'freeze')
  book.protections.network = NETWORK === 'mainnet' ? 'stagenet' : 'mainnet'
  await rejects(book.protections.handle(net.body), /signature/)
})

test('every action is classified with its factor rule', () => {
  for (const [k, v] of Object.entries(ACTIONS)) assert.ok(['always', 'if-enabled', 'none'].includes(v.factor), k)
  // The brakes never need the second factor; everything that weakens does once it is on.
  assert.deepEqual(
    Object.entries(ACTIONS).filter(([, v]) => v.factor === 'none').map(([k]) => k).sort(),
    ['address-remove', 'cancel-change', 'freeze', 'state'],
  )
  for (const [k, v] of Object.entries(ACTIONS)) if (v.weakens) assert.equal(v.factor, 'if-enabled', k)
})

test('V-PROT7 enabling the second factor needs a proof bound to that request; a proof for one request is useless for another', async () => {
  const { book, sf } = protBoot()
  const keys = keypair()
  const pk = hex(keys.pub)
  await rejects(sec(book, keys, 'enable-2fa', {}, { proof: null }), /second factor required/)
  const a = signedRequest(book, keys, 'enable-2fa')
  const b = signedRequest(book, keys, 'enable-2fa')
  // Proof bound to request a, presented with request b.
  await rejects(book.protections.handle(b.body, boundProof(pk, a.digest)), /second factor rejected/)
  await book.protections.handle(a.body, boundProof(pk, a.digest))
  assert.equal(book.protections.state(pk).secondFactor, true)
  // An unbound (TOTP-like) proof part A would accept for any digest: the
  // book's own ledger refuses it the second time, for a different request.
  sf.loose.add(`${pk}:123456`)
  await sec(book, keys, 'limit-set', { atomic: '1000' }, { proof: '123456' })
  await rejects(sec(book, keys, 'limit-set', { atomic: '900' }, { proof: '123456' }), /already used for a different request/)
})

test('V-PROT8 address normalisation: one canonical entry per destination; other forms refused; integrated and subaddresses distinct', () => {
  const net = { network: NETWORK }
  const a = address()
  assert.equal(normalizeAddress(`  ${a}\n`, net).address, a)
  assert.equal(normalizeAddress(a + '\u200b', net).ok, false, 'zero-width suffix')
  assert.equal(normalizeAddress(a.slice(0, 50) + '\u0430' + a.slice(51), net).ok, false, 'cyrillic look-alike')
  assert.equal(normalizeAddress(a.slice(0, -1) + (a.endsWith('1') ? '2' : '1'), net).ok, false, 'checksum')
  assert.equal(normalizeAddress(`monero:${a}`, net).ok, false, 'URI form')
  const wrong = NETWORK === 'stagenet' ? 'mainnet' : 'stagenet'
  assert.equal(normalizeAddress(a, { network: wrong }).ok, false, 'other network')
  const integ = integratedOf(a)
  assert.equal(normalizeAddress(integ, net).kind, 'integrated')
  assert.notEqual(normalizeAddress(integ, net).address, a)
  assert.equal(normalizeAddress(address('subaddress'), net).kind, 'subaddress')
  assert.equal(normalizeAddress('SIM-x', net).ok, false, 'simulated only when the wallet is simulated')
  assert.equal(normalizeAddress('SIM-x', { ...net, allowSimulated: true }).ok, true)
})

test('V-PROT9 allowlist delay: 48 h countdown, re-add keeps the countdown, cancel-and-re-add restarts it, other encodings land on the same entry, races make one entry', async () => {
  const { book, clock } = protBoot()
  const keys = keypair()
  const pk = hex(keys.pub)
  const p = book.protections
  await enable2fa(book, keys)
  const a = address()
  const first = await sec(book, keys, 'address-add', { address: a })
  assert.equal(first.activeAt, clock.t + 48 * HOUR)
  let st = p.state(pk)
  assert.equal(st.allowlist.entries[0].status, 'pending')
  assert.equal(st.allowlist.entries[0].remainingMs, 48 * HOUR)
  assert.ok(!st.allowlist.entries[0].address.includes(a.slice(10, 80)), 'state never echoes a whole address')

  clock.advance(47 * HOUR)
  // Re-adding, plain or with whitespace: same entry, same activeAt.
  const again = await sec(book, keys, 'address-add', { address: a })
  assert.equal(again.addressId, first.addressId)
  assert.equal(again.activeAt, first.activeAt)
  st = p.state(pk)
  assert.equal(st.allowlist.entries.length, 1)
  assert.equal(st.allowlist.entries[0].remainingMs, HOUR)

  // Cancel (instant, key only) and re-add: a full 48 h again.
  await sec(book, keys, 'address-remove', { id: first.addressId }, { proof: null })
  const readd = await sec(book, keys, 'address-add', { address: a })
  assert.equal(readd.activeAt, clock.t + 48 * HOUR)
  clock.advance(HOUR + 1)
  assert.equal(p.state(pk).allowlist.entries[0].status, 'pending', 'the old activeAt is gone with the old entry')

  // Racing adds of one address in parallel: one live entry.
  const b = address()
  await Promise.allSettled([1, 2, 3, 4].map(() => sec(book, keys, 'address-add', { address: b })))
  assert.equal(p.state(pk).allowlist.entries.filter((e) => e.addedAt === clock.t).length, 1)

  clock.advance(48 * HOUR)
  assert.deepEqual(p.state(pk).allowlist.entries.map((e) => e.status), ['active', 'active'])
})

test('V-PROT10 limit: lowering instant, raising waits 24 h and is cancelable, lowering drops a waiting raise; a change is not in force a millisecond early', async () => {
  const { book, clock } = protBoot()
  const keys = keypair()
  const pk = hex(keys.pub)
  const p = book.protections
  await enable2fa(book, keys)
  assert.deepEqual(await sec(book, keys, 'limit-set', { atomic: '1000' }).then((r) => r.limitAtomic), '1000')
  assert.equal((await sec(book, keys, 'limit-set', { atomic: '500' })).applied, true)
  const raise = await sec(book, keys, 'limit-set', { atomic: '5000' })
  assert.equal(raise.pending, true)
  assert.equal(raise.effectiveAt, clock.t + 24 * HOUR)
  clock.advance(24 * HOUR - 1)
  assert.equal(p.state(pk).limit.atomic, '500')
  clock.advance(1)
  assert.equal(p.state(pk).limit.atomic, '5000')

  // Raise, then lower before it applies: the raise is cancelled.
  await sec(book, keys, 'limit-set', { atomic: '9000' })
  await sec(book, keys, 'limit-set', { atomic: '100' })
  clock.advance(25 * HOUR)
  assert.equal(p.state(pk).limit.atomic, '100')

  // Re-requesting a raise never shortens the wait: the newest one supersedes.
  await sec(book, keys, 'limit-set', { atomic: '200' })
  clock.advance(20 * HOUR)
  const re = await sec(book, keys, 'limit-set', { atomic: '300' })
  assert.equal(re.effectiveAt, clock.t + 24 * HOUR)
  clock.advance(5 * HOUR)
  assert.equal(p.state(pk).limit.atomic, '100')
  assert.equal(p.state(pk).pending.length, 1)
  await sec(book, keys, 'cancel-change', { id: re.changeId }, { proof: null })
  clock.advance(48 * HOUR)
  assert.equal(p.state(pk).limit.atomic, '100')

  // Clearing is a raise to unlimited: delayed.
  const clear = await sec(book, keys, 'limit-clear')
  assert.equal(clear.pending, true)
  clock.advance(24 * HOUR)
  assert.equal(p.state(pk).limit.atomic, null)
})

test('V-PROT11 freeze: key signature only, instant; unfreeze needs the second factor and 24 h; freezing again cancels a waiting unfreeze', async () => {
  const { book, clock } = protBoot()
  const keys = keypair()
  const pk = hex(keys.pub)
  const p = book.protections
  await enable2fa(book, keys)
  await sec(book, keys, 'freeze', {}, { proof: null })
  assert.equal(p.state(pk).frozen, true)
  await rejects(sec(book, keys, 'unfreeze', {}, { proof: null }), /second factor required/)
  const un = await sec(book, keys, 'unfreeze')
  assert.equal(un.effectiveAt, clock.t + 24 * HOUR)
  clock.advance(23 * HOUR)
  await sec(book, keys, 'freeze', {}, { proof: null })
  clock.advance(2 * HOUR)
  assert.equal(p.state(pk).frozen, true, 'the waiting unfreeze was cancelled by freezing again')
  await sec(book, keys, 'unfreeze')
  clock.advance(24 * HOUR)
  assert.equal(p.state(pk).frozen, false)

  // An account that never turned the second factor on can still freeze;
  // its unfreeze waits the same 24 h.
  const plain = keypair()
  await sec(book, plain, 'freeze', {}, { proof: null })
  await sec(book, plain, 'unfreeze', {}, { proof: null })
  clock.advance(24 * HOUR - 1)
  assert.equal(p.state(hex(plain.pub)).frozen, true)
  clock.advance(1)
  assert.equal(p.state(hex(plain.pub)).frozen, false)
})

test('V-PROT12 weakening without the second factor is refused; with it, it waits and can be cancelled; strengthening is instant', async () => {
  const { book, clock } = protBoot()
  const keys = keypair()
  const pk = hex(keys.pub)
  const p = book.protections
  await enable2fa(book, keys)
  await sec(book, keys, 'allowlist-on')
  await sec(book, keys, 'limit-set', { atomic: '10' })
  for (const [action, params] of [
    ['disable-2fa', {}],
    ['allowlist-off', {}],
    ['limit-set', { atomic: '1000' }],
    ['limit-clear', {}],
    ['address-add', { address: address() }],
    ['allowlist-on', {}],
  ]) {
    await rejects(sec(book, keys, action, params, { proof: null }), /second factor required/)
  }
  const off = await sec(book, keys, 'allowlist-off')
  const dis = await sec(book, keys, 'disable-2fa')
  assert.deepEqual(p.state(pk).pending.map((c) => c.action).sort(), ['allowlist-off', 'disable-2fa'])
  clock.advance(12 * HOUR)
  await sec(book, keys, 'cancel-change', { id: dis.changeId }, { proof: null })
  // Turning the allowlist on again cancels its own waiting "off".
  await sec(book, keys, 'allowlist-on')
  clock.advance(24 * HOUR)
  const st = p.state(pk)
  assert.equal(st.secondFactor, true)
  assert.equal(st.allowlist.enabled, true)
  assert.equal(st.pending.length, 0)
  assert.ok(off.changeId)
})

test('V-PROT13 every change raises an alert, through part A and in-app', async () => {
  const { book, alerts } = protBoot()
  const keys = keypair()
  const pk = hex(keys.pub)
  await enable2fa(book, keys)
  await sec(book, keys, 'address-add', { address: address() })
  await sec(book, keys, 'limit-set', { atomic: '10' })
  await sec(book, keys, 'limit-set', { atomic: '20' })
  await sec(book, keys, 'freeze', {}, { proof: null })
  const kinds = alerts.filter((a) => a.pk === pk).map((a) => a.kind)
  assert.deepEqual(kinds, ['security-change', 'address-added', 'security-change', 'change-requested', 'security-change'])
  assert.equal(book.protections.state(pk).events.length, kinds.length)
  // A throwing alert sink never breaks a change.
  book.protections.attach({ alert: () => { throw new Error('mail server down') } })
  await sec(book, keys, 'limit-set', { atomic: '5' })
})

test('V-PROT14 email change is part A only: protections expose no second, unwired scheduling path', () => {
  // Part A runs the email change itself (second factor, 24 h, warning to the
  // old address, cancel link: V-ACC14 in test/accounts-password.test.mjs).
  // The earlier scheduleExternal/onExternalDue hook here was never wired and
  // was removed, so there is exactly one path to audit.
  const { book } = protBoot()
  assert.equal(book.protections.scheduleExternal, undefined)
  assert.equal(book.protections.onExternalDue, undefined)
  assert.ok(!Object.hasOwn(ACTIONS, 'email-change'))
})

test('HTTP: /api/security/* signed requests, header-borne proof, 404 when the flag is off', async () => {
  const { createServer } = await import('../server/index.js')
  const { boot } = await import('./attack/helpers.mjs')
  const allow = { take: () => ({ ok: true }) }
  const env = protBoot()
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: allow })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (path, body, headers = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  try {
    const keys = keypair()
    const pk = hex(keys.pub)
    assert.equal((await (await fetch(base + '/api/security/policy')).json()).data.delays.addressDelayMs, 48 * HOUR)
    const en = signedRequest(env.book, keys, 'enable-2fa')
    assert.equal((await post('/api/security/change', en.body)).status, 403)
    const en2 = signedRequest(env.book, keys, 'enable-2fa')
    const ok = await post('/api/security/change', en2.body, { 'x-xmrpad-second-factor': boundProof(pk, en2.digest) })
    assert.equal(ok.status, 200)
    assert.equal((await ok.json()).data.state.secondFactor, true)
    // Request-supplied times (headers) change nothing.
    const lim = signedRequest(env.book, keys, 'limit-set', { atomic: '1' })
    await post('/api/security/change', lim.body, { 'x-xmrpad-second-factor': boundProof(pk, lim.digest) })
    const raise = signedRequest(env.book, keys, 'limit-set', { atomic: '99' })
    await post('/api/security/change', raise.body, { 'x-xmrpad-second-factor': boundProof(pk, raise.digest), date: 'Fri, 01 Jan 2100 00:00:00 GMT', 'x-xmrpad-now': '9999999999999' })
    const st = signedRequest(env.book, keys, 'state')
    const state = (await (await post('/api/security/state', st.body, { date: 'Fri, 01 Jan 2100 00:00:00 GMT' })).json()).data.state
    assert.equal(state.limit.atomic, '1')
    assert.equal(state.pending[0].remainingMs, 24 * HOUR)
  } finally {
    server.close()
  }
  const off = boot()
  const s2 = createServer({ db: off.db, wallet: off.wallet, book: off.book, directory: null, limiter: allow })
  await new Promise((r) => s2.listen(0, '127.0.0.1', r))
  try {
    assert.equal((await fetch(`http://127.0.0.1:${s2.address().port}/api/security/policy`)).status, 404)
  } finally {
    s2.close()
  }
})
