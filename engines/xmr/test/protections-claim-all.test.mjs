// Claim all under account protections (server/positions.js submitClaimBatch,
// server/protections.js guardBatch, docs/positions.md section 3). One
// second-factor proof covers a whole batch of claim ops: it is bound to the
// batch digest, recorded in the proof ledger against it, and refused for any
// single op or any other batch. Every op is still checked as if alone.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { decodeOp } from '../shared/ops-codec.js'
import { createServer } from '../server/index.js'
import { batchDigest } from '../server/positions.js'
import { opDigest } from '../server/ops.js'
import { signLink } from '../server/protections.js'
import { NETWORK_BYTE } from './attack/helpers.mjs'
import { address, boundProof, enable2fa, keypair, listActive, sec } from './protections-helpers.mjs'
import { bootWorld, claimOpFor, hex, keysOf, opHex, seedWorld } from './positions-helpers.mjs'

const intents = (env) => env.db.prepare('SELECT COUNT(*) AS n FROM payout_intents').get().n
const digestOf = (op) => {
  const p = decodeOp(op, NETWORK_BYTE)
  return hex(opDigest(p.raw, p.bodyLen))
}

async function protectedWorld({ link = (role) => true } = {}) {
  const env = bootWorld({ protections: true })
  const world = await seedWorld(env)
  const account = keypair()
  const p = env.book.protections
  for (const [role, k] of Object.entries(world.user)) {
    if (!link(role)) continue
    p.link(signLink({ network: p.network, accountPk: hex(account.pub), key: hex(k.pub), nonce: crypto.randomBytes(16).toString('hex') }, account.priv, k.priv))
  }
  await enable2fa(env.book, account)
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (ops, proof) => {
    const res = await fetch(`${base}/api/claims/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(proof ? { 'x-xmrpad-second-factor': proof } : {}) },
      body: JSON.stringify({ ops: ops.map(opHex) }),
    })
    return { status: res.status, body: await res.json() }
  }
  return { env, world, account, accountPk: hex(account.pub), post, close: () => new Promise((r) => server.close(r)) }
}

/** Every claimable the read says can go now, as signed ops. */
async function claimAll(ctx, opts = {}) {
  const { positionsFor } = await import('../server/positions.js')
  const read = await positionsFor(ctx.env.book, keysOf(ctx.world.user))
  const rows = read.claimables.filter((c) => c.claimableNow && (opts.filter ? opts.filter(c) : true))
  return { rows, ops: rows.map((c) => claimOpFor(ctx.env, ctx.world.user, c, opts)) }
}

test('CA1 linked keys of one account: one proof bound to the batch digest pays every claim; no proof, or a single op\'s proof, is refused', async () => {
  const ctx = await protectedWorld()
  try {
    const { rows, ops } = await claimAll(ctx)
    assert.ok(rows.length >= 4, `claims from the holder, creator, referrer and NFT keys: ${rows.map((r) => r.kind)}`)
    assert.ok(new Set(rows.map((r) => r.key)).size >= 3, 'mixed keys of one account')
    const digest = batchDigest(ops.map(digestOf), ctx.env.book.protections.network)
    const n0 = intents(ctx.env)

    const none = await ctx.post(ops)
    assert.equal(none.status, 403)
    assert.match(none.body.error, new RegExp(`second factor required.*digest ${digest}`))
    const single = await ctx.post(ops, boundProof(ctx.accountPk, digestOf(ops[0])))
    assert.equal(single.status, 403)
    assert.equal(intents(ctx.env), n0, 'nothing paid')

    const calls = ctx.env.sf.calls.length
    const ok = await ctx.post(ops, boundProof(ctx.accountPk, digest))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.ok(ok.body.data.results.every((r) => r.status === 'paid' || r.status === 'queued'), JSON.stringify(ok.body.data.results))
    assert.equal(intents(ctx.env) - n0, ops.length)
    const used = ctx.env.sf.calls.slice(calls)
    assert.equal(used.length, 1, 'the factor is asked once for the whole batch')
    assert.deepEqual(used[0], { accountPk: ctx.accountPk, proof: boundProof(ctx.accountPk, digest), digest })
  } finally {
    await ctx.close()
  }
})

test('CA2 replay and retry: the same batch again pays nothing; without its proof or with another one it is refused, with its proof it answers the recorded result', async () => {
  const ctx = await protectedWorld()
  try {
    const { ops } = await claimAll(ctx)
    const digest = batchDigest(ops.map(digestOf), ctx.env.book.protections.network)
    const proof = boundProof(ctx.accountPk, digest)
    const first = await ctx.post(ops, proof)
    assert.equal(first.status, 200)
    const n1 = intents(ctx.env)
    assert.equal((await ctx.post(ops)).status, 403)
    assert.equal((await ctx.post(ops, boundProof(ctx.accountPk, 'ab'.repeat(32)))).status, 403)
    const again = await ctx.post(ops, proof)
    assert.equal(again.status, 200)
    assert.equal(again.body.data.replayed, true)
    assert.deepEqual(again.body.data.results.map((r) => [r.opDigest, r.status, r.amountAtomic]), first.body.data.results.map((r) => [r.opDigest, r.status, String(r.amountAtomic)]))
    assert.equal(intents(ctx.env), n1, 'never paid twice')
    // Each op alone on its own route is spent as well.
    const ref = ops.find((o) => decodeOp(o, NETWORK_BYTE).opcode === 12)
    await assert.rejects(ctx.env.book.submitReferralClaim(ref, { secondFactor: boundProof(ctx.accountPk, digestOf(ref)) }), /already been submitted/)
  } finally {
    await ctx.close()
  }
})

test('CA3 a one-time code spent on a batch is refused for a single op and for another batch, and one spent on a single op is refused for a batch', async () => {
  const ctx = await protectedWorld()
  try {
    ctx.env.sf.loose.add(`${ctx.accountPk}:111111`)
    ctx.env.sf.loose.add(`${ctx.accountPk}:222222`)
    const { rows, ops } = await claimAll(ctx, { filter: (c) => c.kind !== 'referral' })
    assert.ok(ops.length >= 3)
    assert.equal((await ctx.post(ops, '111111')).status, 200)

    const ref = (await claimAll(ctx, { filter: (c) => c.kind === 'referral' })).ops[0]
    assert.ok(ref, 'the referral claim was left out of the batch')
    await assert.rejects(ctx.env.book.submitReferralClaim(ref, { secondFactor: '111111' }), /already used for a different request/)
    // Another batch (here: the same claims signed again, nothing left to pay) with the same code.
    const other = rows.map((c) => claimOpFor(ctx.env, ctx.world.user, c))
    const r2 = await ctx.post(other, '111111')
    assert.equal(r2.status, 403)
    assert.match(r2.body.error, /already used for a different request/)

    // The other way round: a code spent on a single op, then offered for a batch.
    const paid = await ctx.env.book.submitReferralClaim(ref, { secondFactor: '222222' })
    assert.equal(paid.status, 'paid')
    const r3 = await ctx.post(other, '222222')
    assert.equal(r3.status, 403)
    assert.match(r3.body.error, /already used for a different request/)
  } finally {
    await ctx.close()
  }
})

test('CA4 a frozen account: the batch is refused whole, even with the right proof, and nothing is paid', async () => {
  const ctx = await protectedWorld()
  try {
    const { ops } = await claimAll(ctx)
    await sec(ctx.env.book, ctx.account, 'freeze', {}, { proof: null })
    const n0 = intents(ctx.env)
    const r = await ctx.post(ops, boundProof(ctx.accountPk, batchDigest(ops.map(digestOf), ctx.env.book.protections.network)))
    assert.equal(r.status, 403)
    assert.match(r.body.error, /frozen/)
    assert.equal(intents(ctx.env), n0)
  } finally {
    await ctx.close()
  }
})

test('CA5 the daily limit counts the batch total: every claim fits alone, the batch does not, nothing is paid', async () => {
  const ctx = await protectedWorld()
  try {
    const { rows, ops } = await claimAll(ctx)
    const amounts = rows.map((c) => BigInt(c.amountAtomic))
    const largest = amounts.reduce((m, a) => (a > m ? a : m), 0n)
    const total = amounts.reduce((t, a) => t + a, 0n)
    const limit = largest + (total - largest) / 2n
    assert.ok(limit < total && limit >= largest)
    await sec(ctx.env.book, ctx.account, 'limit-set', { atomic: String(limit) })
    const n0 = intents(ctx.env)
    const r = await ctx.post(ops, boundProof(ctx.accountPk, batchDigest(ops.map(digestOf), ctx.env.book.protections.network)))
    assert.equal(r.status, 403)
    assert.match(r.body.error, /daily withdrawal limit: \d+ of \d+ atomic left in the last 24 h, this payout is \d+/)
    assert.equal(intents(ctx.env), n0, 'all or nothing')
  } finally {
    await ctx.close()
  }
})

test('CA6 allowlist: a batch naming an unlisted address is refused whole; to the listed default it pays', async () => {
  const ctx = await protectedWorld()
  try {
    const listed = address()
    await listActive(ctx.env, ctx.account, listed)
    const bad = await claimAll(ctx, { payoutTo: address() })
    const n0 = intents(ctx.env)
    const r = await ctx.post(bad.ops, boundProof(ctx.accountPk, batchDigest(bad.ops.map(digestOf), ctx.env.book.protections.network)))
    assert.equal(r.status, 403)
    assert.match(r.body.error, /allowlist/)
    assert.equal(intents(ctx.env), n0)
    const good = await claimAll(ctx, { payoutTo: listed })
    const ok = await ctx.post(good.ops, boundProof(ctx.accountPk, batchDigest(good.ops.map(digestOf), ctx.env.book.protections.network)))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(intents(ctx.env) - n0, good.ops.length)
  } finally {
    await ctx.close()
  }
})

test('CA7 keys of two protected accounts in one batch are refused; an unprotected key beside one protected account rides on its proof', async () => {
  const ctx = await protectedWorld({ link: (role) => role !== 'creator' })
  try {
    const second = keypair()
    const p = ctx.env.book.protections
    p.link(signLink({ network: p.network, accountPk: hex(second.pub), key: hex(ctx.world.user.creator.pub), nonce: crypto.randomBytes(16).toString('hex') }, second.priv, ctx.world.user.creator.priv))
    await enable2fa(ctx.env.book, second)
    const { ops } = await claimAll(ctx)
    const digest = batchDigest(ops.map(digestOf), p.network)
    const r = await ctx.post(ops, boundProof(ctx.accountPk, digest))
    assert.equal(r.status, 400)
    assert.match(r.body.error, /one protected account/)
  } finally {
    await ctx.close()
  }
  const solo = await protectedWorld({ link: (role) => role !== 'creator' })
  try {
    const { rows, ops } = await claimAll(solo)
    assert.ok(rows.some((c) => c.key === hex(solo.world.user.creator.pub)), 'an unlinked, unprotected key is in the batch')
    const ok = await solo.post(ops, boundProof(solo.accountPk, batchDigest(ops.map(digestOf), solo.env.book.protections.network)))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.ok(ok.body.data.results.every((x) => x.status === 'paid' || x.status === 'queued'))
  } finally {
    await solo.close()
  }
})

test('CA8 the in-process batch token covers only its own ops; it cannot be sent over HTTP', async () => {
  const ctx = await protectedWorld()
  try {
    const { ops } = await claimAll(ctx)
    const [a, b] = ops
    const p = ctx.env.book.protections
    const token = await p.guardBatch([{ parsed: decodeOp(a, NETWORK_BYTE), amountAtomic: 0n }], boundProof(ctx.accountPk, 'cd'.repeat(32)), 'cd'.repeat(32))
    const parsedB = decodeOp(b, NETWORK_BYTE)
    await assert.rejects(p.guardOp(parsedB, token), /does not cover this op/)
    // A look-alike object is not a token.
    await assert.rejects(p.guardOp(parsedB, { ...token }), /second factor required/)
    assert.equal((await p.guardOp(decodeOp(a, NETWORK_BYTE), token)).verified, true)
  } finally {
    await ctx.close()
  }
})
