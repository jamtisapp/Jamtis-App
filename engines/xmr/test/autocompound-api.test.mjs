// The auto-compound routes and the Positions read (server/index.js,
// server/positions.js, docs/auto-compound.md): POST /api/autocompound/set,
// GET /api/autocompound?owner=, and the slider value plus what was added
// back so far on every pair and Liquid NFT row of /api/positions.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from '../server/index.js'
import { bootWorld, keysOf, seedWorld } from './positions-helpers.mjs'
import { hex, setOp } from './autocompound-helpers.mjs'

test('HTTP: set the slider on a pair position and an NFT, read it back on /api/positions and /api/autocompound', async () => {
  const env = bootWorld()
  const s = await seedWorld(env)
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (op) => fetch(`${base}/api/autocompound/set`, { method: 'POST', body: Buffer.from(op).toString('hex') }).then(async (r) => ({ status: r.status, body: await r.json() }))
  try {
    const before = (await (await fetch(`${base}/api/positions?keys=${keysOf(s.user).join(',')}`)).json()).data
    const pairRow = before.pairPools.find((p) => p.lpRho === hex(s.pairLp.lpRho))
    assert.equal(pairRow.autoCompound.pct, 100)
    assert.equal(pairRow.autoCompound.isDefault, true)
    const nftRow = before.liquidNfts.find((n) => n.characterId === s.mine.characterId)
    assert.equal(nftRow.autoCompound.pct, 0)
    assert.match(nftRow.autoCompound.note, /locked forever/)
    for (const row of before.launchpadPools) assert.equal(row.autoCompound, undefined, 'no slider on launchpad pools')
    assert.doesNotMatch(JSON.stringify(before), /APR|APY|yield/i)

    const a = await post(setOp(env, { keys: s.user.pair, kind: 'pair', target: hex(s.pairLp.lpRho), pct: 25 }))
    assert.equal(a.status, 200, JSON.stringify(a.body))
    assert.equal(a.body.data.pct, 25)
    const b = await post(setOp(env, { keys: s.user.nft, kind: 'nft', target: s.mine.characterId, pct: 60 }))
    assert.equal(b.status, 200, JSON.stringify(b.body))
    // Someone else's NFT: refused.
    const c = await post(setOp(env, { keys: s.user.pair, kind: 'nft', target: s.mine.characterId, pct: 60 }))
    assert.equal(c.status, 403)

    const after = (await (await fetch(`${base}/api/positions?keys=${keysOf(s.user).join(',')}`)).json()).data
    assert.equal(after.pairPools.find((p) => p.lpRho === hex(s.pairLp.lpRho)).autoCompound.pct, 25)
    assert.equal(after.liquidNfts.find((n) => n.characterId === s.mine.characterId).autoCompound.pct, 60)
    const hist = (await (await fetch(`${base}/api/autocompound?owner=${hex(s.user.nft.pub)}`)).json()).data
    assert.deepEqual(hist.settings.map((x) => [x.kind, Number(x.pct)]), [['nft', 60]])
  } finally {
    server.close()
  }
})
