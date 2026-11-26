// Spec item: flag off = no change; health discloses only public account capabilities.
import test from 'node:test'
import assert from 'node:assert/strict'
import { A, ORIGIN, boot, keyLogin } from './accounts-helpers.mjs'

const PATHS = Object.keys(A.ROUTES).map((r) => r.split(' '))

test('V-ACC0: XMRPAD_ACCOUNTS off: every /api/account/* path is the plain 404 of an unknown route', async (t) => {
  const s = await boot({ accountsOn: false })
  t.after(s.close)
  const c = s.client()
  const unknown = await c.post('/api/nothing-here', {})
  assert.equal(unknown.status, 404)
  for (const [method, path] of [...PATHS, ['GET', '/api/account'], ['POST', '/api/account/whatever']]) {
    const r = await c.request(method, path, { body: method === 'POST' ? {} : undefined })
    assert.equal(r.status, 404, `${method} ${path}`)
    assert.deepEqual(r.json, { success: false, error: `no route for ${method} ${path}` }, `${method} ${path}`)
    assert.equal(r.headers['set-cookie'], undefined)
  }
  const h = (await c.get('/api/health')).data
  assert.deepEqual(h.accounts, { enabled: false, mailEnabled: false })
})

test('V-ACC0: accountsFromEnv is null unless the flag is exactly on, and fails closed without a secret or an https origin on mainnet', () => {
  const orig = console.error
  console.error = () => {}
  try {
    assert.equal(A.accountsFromEnv({}), null)
    assert.equal(A.accountsFromEnv({ XMRPAD_ACCOUNTS: 'off' }), null)
    assert.equal(A.accountsFromEnv({ XMRPAD_ACCOUNTS: 'true', XMRPAD_ACCOUNT_SECRET: 'a'.repeat(64) }), null)
    assert.equal(A.accountsFromEnv({ XMRPAD_ACCOUNTS: 'on' }), null, 'no secret')
    assert.equal(A.accountsFromEnv({ XMRPAD_ACCOUNTS: 'on', XMRPAD_ACCOUNT_SECRET: 'abcd' }), null, 'short secret')
    assert.equal(
      A.accountsFromEnv({ XMRPAD_ACCOUNTS: 'on', XMRPAD_ACCOUNT_SECRET: 'a'.repeat(64), XMRPAD_PUBLIC_ORIGIN: 'http://x.example', XMRPAD_ACCOUNTS_DB: ':memory:' }, { network: 'mainnet', port: 1 }),
      null,
      'mainnet over http',
    )
    const on = A.accountsFromEnv({ XMRPAD_ACCOUNTS: 'on', XMRPAD_ACCOUNT_SECRET: 'a'.repeat(64), XMRPAD_ACCOUNTS_DB: ':memory:', XMRPAD_MAIL: 'off' }, { network: 'stagenet', port: 5190 })
    assert.ok(on)
    assert.equal(on.origin, 'http://localhost:5190')
    assert.equal(on.rpId, 'localhost')
  } finally {
    console.error = orig
  }
})

test('V-ACC0: public health exposes account and mail capability booleans without transport details', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  await keyLogin(c)
  const res = await c.get('/api/health')
  assert.deepEqual(res.data.accounts, { enabled: true, mailEnabled: true })
  assert.ok(!/account_pk|accountPk|session|totp|passkey|sendmail|spool|transport/i.test(res.text.replace('"accounts":{"enabled":true,"mailEnabled":true}', '')))
  assert.equal(ORIGIN.startsWith('https://'), true)
})

test('V-ACC0: public health reports mail unavailable as a boolean only', async (t) => {
  const s = await boot({ mailer: A.makeMailer({ mode: 'off' }) })
  t.after(s.close)
  const res = await s.client().get('/api/health')
  assert.deepEqual(res.data.accounts, { enabled: true, mailEnabled: false })
  assert.ok(!/sendmail|spool|transport|XMRPAD_MAIL/i.test(res.text))
})
