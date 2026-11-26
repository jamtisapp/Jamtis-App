// Rebuild from the chain: the database is gone; the signed log and the
// wallet's own transfer history are what is left. Every disagreement between
// them is reported, graded, and never papered over.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { SimWallet, RpcWallet } from '../server/wallet.js'
import { describe, latestSnapshot, readSegments } from '../server/snapshot.js'
import { rebuildFromChain, writeRebuilt } from '../server/rebuild.js'
import { XMR, bootFile, busyHistory, buy, sell, tempDir } from './recovery-fixture.mjs'

async function scenario(t, { exportTail = true } = {}) {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  const { curve, holder } = await busyHistory(ctx)
  await ctx.book.recovery.snapshots.take({ height: ctx.wallet.blockHeight, blockHash: 'ee'.repeat(32) })
  const late = await buy({ ...ctx, assetId: curve, atomic: 4n * XMR })
  const exit = await sell({ ...ctx, assetId: curve, keys: holder.keys, rho: holder.rho, units: holder.units, value: holder.units })
  if (exportTail) ctx.book.recovery.snapshots.exportLog()
  const before = describe(ctx.db)
  ctx.db.close()
  for (const s of ['', '-wal', '-shm']) rmSync(ctx.path + s, { force: true })
  const pk = ctx.book.receipts.operatorPk
  const snapshot = latestSnapshot({ dir: join(dir, 'snapshots'), operatorPk: pk })
  const entries = readSegments({ dir: join(dir, 'snapshots', 'oplog'), operatorPk: pk })
  return { dir, ctx, before, snapshot, entries, pk, late, exit }
}

test('with the whole log, the rebuilt book matches the lost one and the chain agrees with it', async (t) => {
  const s = await scenario(t)
  const r = await rebuildFromChain({ wallet: s.ctx.wallet, snapshot: s.snapshot, entries: s.entries, operatorPk: s.pk })
  try {
    assert.equal(r.ok, true, JSON.stringify(r.differences.filter((d) => d.severity === 'critical'), null, 1))
    assert.equal(r.summary.stateDigest, s.before.stateDigest)
    assert.equal(r.summary.liabilityRoot.root, s.before.liabilityRoot.root)
    assert.equal(r.coverage.snapshotSeq, s.snapshot.manifest.oplog.seq)
    // Against the snapshot it started from: what changed since, and the roots.
    assert.ok(r.snapshotDiff.changedTables.includes('notes'))
    assert.ok(r.snapshotDiff.changedTables.includes('payout_intents'))
    assert.notEqual(r.snapshotDiff.liabilityRoot.snapshot, r.snapshotDiff.liabilityRoot.rebuilt)
    // The rebuilt book can be written out with the backup API.
    const out = join(s.dir, 'rebuilt.db')
    await writeRebuilt(r.state, out)
  } finally {
    r.state.close()
  }
})

test('with the log tail missing, money the rebuilt book does not know about is reported as critical', async (t) => {
  const s = await scenario(t, { exportTail: false })
  const r = await rebuildFromChain({ wallet: s.ctx.wallet, snapshot: s.snapshot, entries: s.entries, operatorPk: s.pk })
  try {
    assert.equal(r.ok, false)
    const kinds = r.differences.map((d) => d.kind)
    // The sell was paid on-chain after the last exported entry.
    const unknownPay = r.differences.find((d) => d.kind === 'payout.unknown' && d.txid === s.exit.txid)
    assert.ok(unknownPay, `no critical payout difference: ${kinds.join(', ')}`)
    assert.equal(unknownPay.severity, 'critical')
    // The late buy's deposit landed on a subaddress the rebuilt book never issued.
    assert.ok(r.differences.some((d) => d.kind === 'deposit.unknown'), kinds.join(', '))
    assert.ok(r.summary.oplog.seq < s.before.oplog.seq)
  } finally {
    r.state.close()
  }
})

test('a book that claims money the chain never saw is reported as critical', async (t) => {
  const s = await scenario(t)
  // The wrong wallet: the chain has none of this book's history.
  const r = await rebuildFromChain({ wallet: new SimWallet(), snapshot: s.snapshot, entries: s.entries, operatorPk: s.pk })
  try {
    assert.equal(r.ok, false)
    assert.ok(r.differences.some((d) => d.kind === 'deposit.missing' && d.severity === 'critical'))
    assert.ok(r.differences.some((d) => d.kind === 'payout.missing' && d.severity === 'critical'))
  } finally {
    r.state.close()
  }
})

test('a rebuild from genesis needs no snapshot, and refuses a snapshot signed by somebody else', async (t) => {
  const s = await scenario(t)
  const r = await rebuildFromChain({ wallet: s.ctx.wallet, entries: s.entries })
  try {
    assert.equal(r.ok, true)
    assert.equal(r.summary.stateDigest, s.before.stateDigest)
  } finally {
    r.state.close()
  }
  await assert.rejects(rebuildFromChain({ wallet: s.ctx.wallet, snapshot: s.snapshot, entries: s.entries, operatorPk: 'aa'.repeat(32) }), /rebuild refused/)
})

test('RpcWallet reads incoming and outgoing history exactly, above 2^53 atomic', async (t) => {
  const huge = '18446744073709551615'
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const p = JSON.parse(body).params
      const result = p.in
        ? { in: [{ txid: 'in1', amount: 0, subaddr_index: { major: 0, minor: 7 }, height: 100, confirmations: 3, type: 'in' }], pool: [{ txid: 'in2', amount: 5, subaddr_index: { major: 0, minor: 8 }, type: 'pool' }] }
        : { out: [{ txid: 'out1', amount: 0, fee: 30, height: 101, timestamp: 1700000000, type: 'out', destinations: [{ address: 'A', amount: 0 }] }] }
      // Raw JSON so the literal is not rounded on the way out.
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: '0', result }).replaceAll('"amount":0', `"amount":${huge}`))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const w = new RpcWallet({ url: `http://127.0.0.1:${server.address().port}/json_rpc` })
  const inc = await w.incomingTransfers()
  assert.deepEqual(inc[0], { addressIndex: 7, amount: BigInt(huge), txid: 'in1', height: 100, confirmations: 3, pending: false })
  assert.equal(inc[1].pending, true)
  const out = await w.outgoingTransfers()
  assert.equal(out[0].amount, BigInt(huge))
  assert.equal(out[0].destinations[0].amount, BigInt(huge))
  assert.equal(out[0].feeAtomic, 30n)
})
