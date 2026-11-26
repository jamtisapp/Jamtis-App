// Positions dashboard and Claim all, on a book without account protections
// (server/positions.js, docs/positions.md). The protected cases are in
// test/protections-claim-all.test.mjs.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from '../server/index.js'
import { batchDigest, MAX_KEYS } from '../server/positions.js'
import { XMR, bootWorld, claimOpFor, hex, keysOf, opHex, seedWorld } from './positions-helpers.mjs'

async function serve(env) {
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (path) => {
    const res = await fetch(base + path)
    return { status: res.status, text: await res.clone().text(), body: await res.json() }
  }
  const post = async (path, body, headers = {}) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  return { get, post, close: () => new Promise((r) => server.close(r)) }
}

const big = (v) => BigInt(v)
const intents = (env) => env.db.prepare('SELECT COUNT(*) AS n FROM payout_intents').get().n

// Seeding takes a while; one world for the read tests.
const env = bootWorld()
const world = await seedWorld(env)
const http = await serve(env)
test.after(() => http.close())

const read = async () => {
  const r = await http.get(`/api/positions?keys=${keysOf(world.user).join(',')}`)
  assert.equal(r.status, 200, r.text)
  return r
}

test('POS1 one read shows every pool, NFT and claim of the keys, with the live floor', async () => {
  const { body, text } = await read()
  const d = body.data
  assert.equal(big(d.claimFloorAtomic), env.book.exitFeeQuote().atomic)

  const holding = d.tokenHoldings.find((p) => p.assetId === world.A)
  assert.ok(holding, 'the project-token holding')
  assert.equal(holding.name, env.book.market(world.A).name)
  assert.equal(holding.symbol, env.book.market(world.A).symbol)
  assert.equal(holding.noteCount, 2, 'multiple unspent notes are aggregated by project')
  assert.equal(big(holding.units), world.held.units + world.heldAgain.units)
  assert.equal(holding.stage, 'pool')
  assert.equal(holding.finality.status, 'final')
  assert.equal(holding.sellability.status, 'sellable')
  assert.ok(big(holding.estimatedSell.payoutAtomic) > 0n, 'a supported live quote is returned')
  assert.equal(holding.estimatedSell.noteCount, 2, 'estimate includes each note fee')
  assert.equal(holding.estimatedSell.venue, 'terminal')
  assert.ok(big(holding.shareOfCirculatingBps) > 0n)
  for (const privateField of ['key', 'ownerPk', 'rho', 'orderId', 'address']) assert.equal(privateField in holding, false)

  const lp = d.launchpadPools.find((p) => p.key === hex(world.user.lp.pub))
  assert.ok(lp, 'the launchpad pool position')
  assert.equal(lp.assetId, world.A)
  assert.equal(lp.feeShare, 'none')
  assert.match(lp.note, /no fee share/i)
  assert.ok(big(lp.valueAtomic) > 0n && big(lp.depositedAtomic) > 0n && big(lp.shareOfPoolBps) > 0n)
  assert.ok(big(lp.depositedAtomic) <= XMR)

  const pp = d.pairPools.find((p) => p.key === hex(world.user.pair.pub))
  assert.ok(pp, 'the pair pool position')
  assert.equal(pp.pairId, world.pairId)
  assert.ok(big(pp.depositedA) > 0n && big(pp.depositedB) > 0n)
  assert.ok(big(pp.feesEarnedA) + big(pp.feesEarnedB) > 0n, 'the swap left LP fees on the position')

  const nft = d.liquidNfts.find((n) => n.characterId === world.mine.characterId)
  assert.ok(nft)
  assert.equal(nft.lock, 'locked-forever')
  assert.ok(big(nft.backingAtomic) > 0n)

  const kinds = new Set(d.claimables.map((c) => c.kind))
  for (const k of ['holder-rewards', 'creator-earnings', 'referral', 'collector-rewards', 'nft-creator']) assert.ok(kinds.has(k), `claimable ${k}: ${text}`)
  for (const c of d.claimables) {
    assert.equal(big(c.floorAtomic), big(d.claimFloorAtomic))
    assert.equal(c.claimableNow, big(c.amountAtomic) >= big(c.floorAtomic) && !c.reason, JSON.stringify(c))
  }
  const under = d.claimables.find((c) => c.kind === 'collector-rewards' && c.collectionId === world.small.collectionId)
  assert.ok(under && !under.claimableNow && big(under.amountAtomic) > 0n, 'the small collection stays under the floor')
  assert.match(under.reason, /network fee/)
  const now = d.claimables.filter((c) => c.claimableNow)
  assert.equal(d.totals.claimableNowCount, now.length)
  assert.equal(big(d.totals.claimableNowAtomic), now.reduce((t, c) => t + big(c.amountAtomic), 0n))
})

test('POS2 the read never exposes an address, account identifier, link or token note identifier', async () => {
  const { text, body } = await read()
  assert.doesNotMatch(text, /SIM-/)
  const forbidden = new Set(['address', 'payoutTo', 'refundTo', 'accountPk', 'ownerPk', 'rho', 'orderId', 'links'])
  const walk = (value) => {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      assert.equal(forbidden.has(key), false, `sensitive field ${key}`)
      walk(child)
    }
  }
  walk(body.data.tokenHoldings)
})

test('POS2b a holding with a non-final note has no sell estimate', async () => {
  env.db.prepare('UPDATE orders SET confirmations = ? WHERE id = ?').run(env.book.exitFinality - 1, world.held.orderId)
  try {
    const holding = (await read()).body.data.tokenHoldings.find((p) => p.assetId === world.A)
    assert.equal(holding.finality.status, 'waiting')
    assert.equal(holding.sellability.status, 'waiting')
    assert.equal('estimatedSell' in holding, false)
  } finally {
    env.db.prepare('UPDATE orders SET confirmations = ? WHERE id = ?').run(env.book.exitFinality, world.held.orderId)
  }
})

test('POS3 wording: nothing served, shown or documented forecasts earnings (no APR, APY, yield, returns, invest, raise, dividends)', async () => {
  const FORBIDDEN = /\b(rais(e|es|ed|ing)|dividends?|yields?|returns|invest\w*|APR|APY|projected|projection)\b/i
  const seen = [(await read()).text]
  for (const f of ['../web/positions.html', '../web/js/positions.js', '../docs/positions.md', '../web/js/fee-panel.js', '../web/fee-panel.css']) seen.push(readFileSync(new URL(f, import.meta.url), 'utf8'))
  for (const text of seen) {
    const m = FORBIDDEN.exec(text)
    assert.equal(m, null, `uses "${m?.[0]}": ${text.slice(Math.max(0, (m?.index ?? 0) - 80), (m?.index ?? 0) + 80)}`)
  }
})

test('POS4 bad requests: no keys, a bad key, too many keys', async () => {
  assert.equal((await http.get('/api/positions')).status, 400)
  assert.equal((await http.get('/api/positions?keys=abc')).status, 400)
  const many = Array.from({ length: MAX_KEYS + 1 }, (_, i) => i.toString(16).padStart(64, '0')).join(',')
  assert.equal((await http.get(`/api/positions?keys=${many}`)).status, 400)
  const unknown = 'ab'.repeat(32)
  const r = await http.get(`/api/positions?keys=${unknown}`)
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.data.claimables, [])
})

test('POS5 Claim all: one request pays every claim above the floor, skips the one under it, and a replay pays nothing again', async () => {
  const before = (await read()).body.data
  const rows = before.claimables
  const ops = rows.map((c) => claimOpFor(env, world.user, c))
  const n0 = intents(env)
  const r = await http.post('/api/claims/batch', { ops: ops.map(opHex) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const res = r.body.data.results
  assert.equal(res.length, rows.length)
  for (const [i, c] of rows.entries()) {
    const out = res.find((x) => x.index === i)
    if (c.claimableNow) assert.ok(out.status === 'paid' || out.status === 'queued', `${c.kind}: ${JSON.stringify(out)}`)
    else {
      assert.equal(out.status, 'skipped', `${c.kind}: ${JSON.stringify(out)}`)
      assert.ok(out.reason)
    }
  }
  const paid = res.filter((x) => x.status === 'paid' || x.status === 'queued')
  assert.equal(paid.length, before.totals.claimableNowCount)
  assert.equal(intents(env) - n0, paid.length, 'one payout per paid claim')
  // Each paid at least what the read said (more may have accrued, never less).
  for (const p of paid) assert.ok(big(p.amountAtomic) >= big(rows[p.index].amountAtomic))
  assert.equal(r.body.data.batchDigest, batchDigest(res.map((x) => x.opDigest)))
  assert.doesNotMatch(JSON.stringify(r.body), /SIM-/, 'results never echo the address')

  const after = (await read()).body.data
  assert.equal(after.totals.claimableNowCount, 0)

  // The same batch again: answered from the record, nothing paid twice.
  const again = await http.post('/api/claims/batch', { ops: ops.map(opHex) })
  assert.equal(again.status, 200)
  assert.equal(again.body.data.replayed, true)
  assert.equal(intents(env) - n0, paid.length)
  // One of its ops alone on its single route is spent too.
  const ref = rows.findIndex((c) => c.kind === 'referral' && c.claimableNow)
  if (ref >= 0) await assert.rejects(env.book.submitReferralClaim(ops[ref]), /already been submitted/)
})

test('POS6 a batch refuses anything that is not a claim, a repeated op, two claims of one balance and an oversize batch', async () => {
  const { body } = await read()
  const c = body.data.claimables[0] ?? { kind: 'referral', key: hex(world.user.referrer.pub) }
  const op = opHex(claimOpFor(env, world.user, c))
  assert.equal((await http.post('/api/claims/batch', { ops: [op, op] })).status, 400)
  const op2 = opHex(claimOpFor(env, world.user, c))
  assert.match((await http.post('/api/claims/batch', { ops: [op, op2] })).body.error, /same balance/)
  assert.equal((await http.post('/api/claims/batch', { ops: ['zz'] })).status, 400)
  assert.equal((await http.post('/api/claims/batch', { ops: [] })).status, 400)
  assert.equal((await http.post('/api/claims/batch', { ops: [op], extra: 1 })).status, 400)
  assert.equal((await http.post('/api/claims/batch', { ops: Array(33).fill(op) })).status, 400)
  // An exit op (a payout, but not a claim) is refused.
  const { encodeExitBody } = await import('../shared/ops-codec.js')
  const { signOp } = await import('./attack/helpers.mjs')
  const k = world.user.holder
  const exit = signOp(
    encodeExitBody({ assetId: Buffer.from(world.A, 'hex'), value: 1n, ownerPk: k.pub, rho: Buffer.alloc(32, 1), unitsToSell: 1n, minProceeds: 1n, spendMarker: Buffer.alloc(32, 2), notAfterHeight: 10_000_000n, payoutTo: 'SIM-x' }),
    k.priv,
  )
  assert.match((await http.post('/api/claims/batch', { ops: [opHex(exit)] })).body.error, /not a claim/)
})

test('POS7 portfolio UI exposes positions from the terminal and has bounded loading, empty, error and pagination states', () => {
  const terminal = readFileSync(new URL('../web/terminal.html', import.meta.url), 'utf8')
  const page = readFileSync(new URL('../web/positions.html', import.meta.url), 'utf8')
  const script = readFileSync(new URL('../web/js/positions.js', import.meta.url), 'utf8')
  assert.equal((terminal.match(/href="\/positions\.html"/g) ?? []).length, 2, 'desktop and mobile terminal navigation')
  assert.match(page, /id="tokens"[\s\S]*Loading…/)
  assert.match(script, /No coins yet\./)
  assert.match(script, /Could not load coin/)
  assert.match(script, /tokenVisible: 12/)
  assert.match(script, /Show \$\{Math\.min\(12,/)
  assert.match(page, /Claims go to your jamtis balance/)
  assert.doesNotMatch(page, /Send claims to this Monero address/)
  assert.match(script, /await depositAddress\(\)/)
  assert.match(script, /goes to your jamtis balance/)
  assert.doesNotMatch(script, /p\.(ownerPk|rho|orderId)/)
})
