// Spec item: rate limits per account and per network address, progressive
// delay, lockout; bucket keys are salted hashes, memory only, expiring within
// hours, never written to disk or logs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { A, boot, clock, verifierOf } from './accounts-helpers.mjs'

test('V-ACC26: progressive delay doubles to its ceiling, then the bucket locks for the policy period', () => {
  const c = clock()
  const th = new A.Throttle({ now: c.now })
  const p = A.POLICIES['login-acct']
  const waits = []
  for (let i = 1; i <= p.lockAt; i++) {
    const locked = th.fail('login-acct', 'acct')
    const st = th.check('login-acct', 'acct')
    waits.push(st.locked ? 'L' : st.retryAfterSec)
    if (i < p.lockAt) assert.equal(locked, false)
    else assert.equal(locked, true)
  }
  assert.deepEqual(waits, [0, 0, 1, 2, 4, 8, 16, 32, 60, 'L'])
  assert.ok(th.check('login-acct', 'acct').retryAfterSec >= p.lockMs / 1000 - 1)
  c.advance(p.lockMs + 1)
  assert.equal(th.check('login-acct', 'acct').locked, false)
})

test('V-ACC27: buckets are keyed by an HMAC under a per-process key and expire within hours', () => {
  const c = clock()
  const a = new A.Throttle({ now: c.now })
  const b = new A.Throttle({ now: c.now })
  a.fail('login-net', 'pseudonym-of-203.0.113.9')
  b.fail('login-net', 'pseudonym-of-203.0.113.9')
  const [ka] = a.map.keys()
  const [kb] = b.map.keys()
  assert.notEqual(ka, kb, 'salted per process')
  assert.ok(!ka.includes('203.0.113.9') && !ka.includes('pseudonym'))
  assert.match(ka, /^login-net:[A-Za-z0-9_-]{43}$/)
  c.advance(A.DEFAULTS.throttleTtlMs + 1)
  assert.equal(a.check('login-net', 'pseudonym-of-203.0.113.9').delayed, false)
  for (let i = 0; i < 1001; i++) a.fail('key-net', `x${i}`)
  c.advance(A.DEFAULTS.throttleTtlMs + 1)
  a.check('key-net', 'y')
  assert.equal(a.map.size, 0, 'swept after the TTL')
  assert.ok(A.DEFAULTS.throttleTtlMs <= 12 * 3600_000)
})

test('V-ACC28: no network address or email reaches the database, the logs or the throttle keys', async (t) => {
  const s = await boot()
  t.after(s.close)
  const logged = []
  const orig = { log: console.log, error: console.error, warn: console.warn }
  for (const k of Object.keys(orig)) console[k] = (...a) => logged.push(a.map(String).join(' '))
  try {
    const c = s.client()
    for (let i = 0; i < 30; i++) {
      await c.post('/api/account/login/password', { email: `probe${i}@example.org`, verifier: verifierOf('x'), totp: '123456' })
      await c.post('/api/account/recover/request', { email: `probe${i}@example.org` })
    }
    await s.accounts.idle()
  } finally {
    Object.assign(console, orig)
  }
  const tables = ['accounts', 'account_passkeys', 'account_recovery_codes', 'account_sessions', 'account_tokens', 'account_alerts']
  const dump = JSON.stringify(tables.flatMap((tbl) => s.adb.prepare(`SELECT * FROM ${tbl}`).all()))
  const keys = [...s.accounts.throttle.map.keys()].join('\n')
  for (const text of [dump, logged.join('\n'), keys]) {
    assert.ok(!/127\.0\.0\.1|::1|::ffff/.test(text), 'address leaked')
    assert.ok(!/probe\d+@example\.org/.test(text), 'email leaked')
  }
  assert.ok(s.accounts.throttle.map.size > 0, 'something was counted')
  // The network bucket did engage for this one address.
  assert.ok([...s.accounts.throttle.map.keys()].some((k) => k.startsWith('login-net:')))
})
