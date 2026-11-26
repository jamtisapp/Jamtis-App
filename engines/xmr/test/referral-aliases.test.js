import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, keypair, hex } from './attack/helpers.mjs'
import { aliasMessage } from '../shared/referral-alias.js'
import { NETWORK } from '../server/config.js'
import { createServer } from '../server/index.js'
import { RateLimiter, classify } from '../server/ratelimit.js'
import { ReferralAliases } from '../server/referral-aliases.js'
import { Rewards } from '../server/rewards.js'
import { entriesAfter, replayFresh, verifyState } from '../server/oplog.js'

function signed(env, keys, alias = 'quiet-miner', extra = {}, signer = keys) {
  const body = { network: NETWORK, ownerPk: hex(keys.pub), alias, nonce: crypto.randomBytes(32).toString('hex'), notAfterHeight: String(env.wallet.blockHeight + 100), ...extra }
  const digest = crypto.createHash('sha256').update(aliasMessage(body)).digest()
  return { ...body, signature: crypto.sign(null, digest, signer.priv).toString('hex') }
}
const withEnv = t => { const e = boot(); t.after(() => e.db.close()); return e }
const create = (e, body) => e.book.rewards.aliases.create(body, { height: e.wallet.blockHeight })

test('custom referral alias is permanent, canonical, and preserves generated links and owner binding', async t => {
  const e = withEnv(t), k = keypair(), pk = hex(k.pub), generated = e.book.rewards.codeFor(pk)
  const result = create(e, signed(e, k, '  Quiet-Miner  '))
  assert.equal(result.alias, 'quiet-miner')
  for (const code of [generated, generated.toUpperCase(), 'quiet-miner', 'QUIET-MINER']) assert.equal(e.book.rewards.ownerOfCode(code), pk)
  const d = await e.book.referralDashboard(pk)
  assert.equal(d.code, 'quiet-miner'); assert.equal(d.generatedCode, generated); assert.equal(d.customAlias, 'quiet-miner')
  assert.throws(() => create(e, signed(e, k, 'other-miner')), /unavailable/i)
  assert.equal(e.book.rewards.codeFor(pk), generated)
  assert.throws(() => e.db.prepare('DELETE FROM referral_codes WHERE name = ?').run('quiet-miner'), /permanent/i)
  assert.throws(() => e.db.prepare('UPDATE referral_codes SET owner_pk = ? WHERE name = ?').run(hex(keypair().pub), 'quiet-miner'), /permanent/i)
  assert.throws(() => e.db.prepare('DELETE FROM referrals WHERE code = ?').run(generated), /permanent/i)
})

test('alias owner signature, all signed fields, domain, network, expiry and replay are enforced', t => {
  const e = withEnv(t), k = keypair(), attacker = keypair(), body = signed(e, k)
  assert.throws(() => create(e, signed(e, k, 'quiet-miner', {}, attacker)), /signature/i)
  for (const patch of [{ alias: 'moon-guide' }, { ownerPk: hex(attacker.pub) }, { nonce: '11'.repeat(32) }, { notAfterHeight: String(e.wallet.blockHeight + 99) }]) assert.throws(() => create(e, { ...body, ...patch }), /signature/i)
  assert.throws(() => create(e, signed(e, k, 'quiet-miner', { network: NETWORK === 'mainnet' ? 'stagenet' : 'mainnet' })), /network/i)
  for (const height of [e.wallet.blockHeight - 1, e.wallet.blockHeight + 501]) assert.throws(() => create(e, signed(e, k, 'quiet-miner', { notAfterHeight: String(height) })), /expir|height|blocks/i)
  const wrongDomain = { ...body, signature: crypto.sign(null, crypto.createHash('sha256').update(aliasMessage(body).replace('XPAD-REFERRAL-ALIAS-V1', 'XPAD-OTHER-V1')).digest(), k.priv).toString('hex') }
  assert.throws(() => create(e, wrongDomain), /signature/i)
  create(e, body)
  assert.throws(() => create(e, body), /unavailable/i)
})

test('aliases reject hostile, reserved, address-shaped and confusable names without creating reservations', t => {
  const e = withEnv(t)
  const rejected = ['ab', 'x'.repeat(25), 'a b', '../miner', 'x<script>', "a'OR'1", 'evil/path', '\u202eminer', 'm\u200biner', 'mіner', 'Key', 'xn--miner', 'admin', 'a_d_m_i_n', 'supp0rt', 'staff-team', 'official', 'xmrpad', 'owner', '0wner', 'verified', 'dev', 'dev123', 'm0d123', 'developer', 'help', 'nazi', 'n4zi', '12345', 'abcdef1234', '0x123abc', '48abcdEFghijkmno']
  for (const alias of rejected) {
    const k = keypair()
    assert.equal(e.book.rewards.aliases.available(alias), false, alias)
    // Raw malformed names cannot be signed by the canonical helper; the server still refuses them.
    const body = /^[A-Za-z0-9_-]{3,24}$/.test(alias) ? signed(e, k, alias) : { ...signed(e, k), alias }
    assert.throws(() => create(e, body), undefined, alias)
  }
  assert.equal(e.db.prepare("SELECT COUNT(*) AS n FROM referral_codes WHERE kind = 'alias'").get().n, 0)
})

test('one canonical or lookalike alias wins a race; one owner cannot race two names', async t => {
  const e = withEnv(t), a = keypair(), b = keypair()
  const results = await Promise.allSettled([signed(e, a, 'moon-miner'), signed(e, b, 'm00n_miner')].map(body => Promise.resolve().then(() => create(e, body))))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(e.book.rewards.aliases.available('MOON-MINER'), false)
  const c = keypair(), sameOwner = await Promise.allSettled(['quiet-guide', 'fresh-trader'].map(alias => Promise.resolve().then(() => create(e, signed(e, c, alias)))))
  assert.equal(sameOwner.filter(r => r.status === 'fulfilled').length, 1)
})

test('legacy generated codes are reserved against alias impersonation and remain immutable', t => {
  const e = withEnv(t), k = keypair(), pk = hex(k.pub)
  // Existing generated codes use the same skeleton registry, not a second normalizer.
  const generated = e.book.rewards.codeFor(pk)
  assert.equal(e.db.prepare('SELECT kind FROM referral_codes WHERE name = ?').get(generated).kind, 'generated')
  assert.equal(e.book.rewards.aliases.available(generated), false)
  e.db.prepare('INSERT INTO referrals (code, owner_pk, created_at) VALUES (?, ?, ?)').run('ba5eba11ed', hex(keypair().pub), 1)
  const migrated = new ReferralAliases(e.db)
  assert.equal(migrated.available('basebaiieo'), false, 'legacy generated skeleton is reserved too')
  assert.throws(() => create(e, signed(e, keypair(), 'basebaiieo')), /unavailable/i)
})

test('alias and fallback survive append-only log replay and a fresh rewards service', t => {
  const e = withEnv(t), k = keypair(), pk = hex(k.pub)
  const created = create(e, signed(e, k, 'quiet-miner'))
  assert.equal(verifyState(e.db).ok, true)
  const restored = replayFresh(entriesAfter(e.db, 0))
  t.after(() => restored.close())
  const rewards = new Rewards(restored)
  assert.equal(rewards.aliases.aliasFor(pk), 'quiet-miner')
  assert.equal(rewards.codeFor(pk), created.generatedCode)
  assert.equal(rewards.ownerOfCode('quiet-miner'), pk)
  assert.equal(rewards.ownerOfCode(created.generatedCode), pk)
  assert.throws(() => rewards.aliases.create(signed(e, k, 'fresh-trader'), { height: e.wallet.blockHeight }), /unavailable/i)
  assert.throws(() => restored.prepare('DELETE FROM referral_codes').run(), /permanent/i)
})

test('case variants, separator variants and malformed signed-field types cannot bypass the namespace', t => {
  const e = withEnv(t), k = keypair(), body = signed(e, k)
  for (const patch of [{ nonce: [body.nonce] }, { ownerPk: [body.ownerPk] }, { signature: [body.signature] }, { network: [body.network] }, { notAfterHeight: [body.notAfterHeight] }, { extraAuthority: true }]) assert.throws(() => create(e, { ...body, ...patch }))
  create(e, body)
  for (const alias of ['QUIET-MINER', 'quiet_miner', 'quietminer']) assert.throws(() => create(e, signed(e, keypair(), alias)), /unavailable/i)
})

test('alias HTTP attempts share a tight limiter, including invalid checks and forged writes', async t => {
  const e = withEnv(t)
  const limiter = new RateLimiter({ limits: { 'referral-alias': { burst: 3, perMinute: 0.01 }, read: { burst: 100, perMinute: 100 }, write: { burst: 100, perMinute: 100 } }, loopbackExempt: false })
  const server = createServer({ ...e, limiter }); await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r) }))
  const origin = `http://127.0.0.1:${server.address().port}`
  assert.equal(classify('/api/referral/alias/availability', 'GET'), 'referral-alias')
  const check = await fetch(origin + '/api/referral/alias/availability?alias=admin')
  assert.equal(check.status, 200); assert.equal((await check.json()).data.available, false)
  const k = keypair(), body = signed(e, k)
  const post = data => fetch(origin + '/api/referral/alias', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
  assert.equal((await post({ ...body, signature: '00'.repeat(64) })).status, 403)
  assert.equal((await post(body)).status, 200)
  const limited = await post(body)
  assert.equal(limited.status, 429)
  assert.ok(limited.headers.get('retry-after'))
})

test('reserved names, taken aliases and permanent second changes return one generic conflict', async t => {
  const e = withEnv(t), a = keypair(), b = keypair()
  create(e, signed(e, a, 'quiet-guide'))
  const errors = [signed(e, b, 'quiet-guide'), signed(e, b, 'admin'), signed(e, a, 'fresh-trader')].map(body => {
    try { create(e, body) } catch (error) { return { status: error.status, message: error.message } }
  })
  assert.deepEqual(errors, Array(3).fill({ status: 409, message: 'That referral code is unavailable. Choose another, or keep your current permanent code.' }))
})
