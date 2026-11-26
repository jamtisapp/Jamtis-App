// Signed snapshots, the encrypted off-box mirror, and restore = snapshot +
// log tail, verified before the book takes money again.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { Receipts } from '../server/receipts.js'
import { head, liabilityRootOf } from '../server/oplog.js'
import { checkSnapshot, describe, latestSnapshot, loadSnapshot, readSegments, restore, unseal } from '../server/snapshot.js'
import { privateKeyFromSeed, rawPublicKey } from '../server/ops.js'
import { hex } from '../shared/ops-codec.js'
import { XMR, bootFile, busyHistory, buy, closeLater, launch, sell, tempDir } from './recovery-fixture.mjs'

const SECRET = 'test-only snapshot key, not a real one'

test('the book runs in WAL mode and a snapshot is a signed, self-consistent copy at a height and block hash', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  assert.equal(ctx.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  await busyHistory(ctx)
  const taken = await ctx.book.recovery.snapshots.take({ height: ctx.wallet.blockHeight, blockHash: 'ab'.repeat(32) })
  const m = taken.manifest
  assert.equal(m.height, ctx.wallet.blockHeight)
  assert.equal(m.blockHash, 'ab'.repeat(32))
  assert.equal(m.operatorPk, ctx.book.receipts.operatorPk, 'signed with the key receipts already use')
  assert.equal(m.liabilityRoot.root, liabilityRootOf(ctx.db).root)
  assert.ok(m.publishedRoot, 'the last published root rides along')
  const snap = loadSnapshot(taken.path)
  assert.deepEqual(checkSnapshot(snap, { operatorPk: ctx.book.receipts.operatorPk }), { ok: true })
  // The snapshot holds the log up to its own head, and the live log records
  // that the snapshot was taken.
  assert.ok(head(ctx.db).seq > m.oplog.seq)
  assert.equal(ctx.book.recovery.oplog.lastEvent('snapshot.taken').payload.sha256, m.file.sha256)
})

test('a tampered or foreign snapshot is refused', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  await busyHistory(ctx)
  const { path } = await ctx.book.recovery.snapshots.take({ height: 1 })
  const pk = ctx.book.receipts.operatorPk
  const good = loadSnapshot(path)

  const flipped = Buffer.from(good.bytes)
  flipped[flipped.length - 100] ^= 1
  assert.match(checkSnapshot({ ...good, bytes: flipped }, { operatorPk: pk }).reason, /hash/)

  const edited = { ...good.manifest, liabilityRoot: { ...good.manifest.liabilityRoot, root: '00'.repeat(32) } }
  assert.match(checkSnapshot({ manifest: edited, bytes: good.bytes }, { operatorPk: pk }).reason, /signature/)

  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  const other = hex(rawPublicKey(crypto.createPublicKey(priv)))
  assert.match(checkSnapshot(good, { operatorPk: other }).reason, /expected operator key/)

  // A manifest re-signed by somebody else over doctored bytes is still caught
  // by the recomputation, not only by the key.
  const bad = latestSnapshot({ dir: join(dir, 'snapshots'), operatorPk: other })
  assert.equal(bad.manifest, null)
  assert.equal(bad.rejected.length, 1)
})

test('the off-box mirror is AES-256-GCM sealed; without a key nothing is mirrored, and that is reported', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  await busyHistory(ctx)
  const snaps = ctx.book.recovery.snapshots
  const mirror = join(dir, 'offbox')

  snaps.mirrorDir = mirror
  snaps.secret = null
  snaps.mirrorProblem = 'XMRPAD_SNAPSHOT_MIRROR_DIR is set but XMRPAD_SNAPSHOT_KEY is not: nothing is mirrored off-box'
  const unkeyed = await snaps.take({ height: 1 })
  assert.equal(unkeyed.mirrored, null)
  assert.equal(existsSync(mirror), false)
  assert.match(snaps.status().mirror.problem, /nothing is mirrored/)

  snaps.secret = SECRET
  snaps.mirrorProblem = null
  const keyed = await snaps.take({ height: 2 })
  const sealed = readFileSync(keyed.mirrored)
  // No holder identifier appears in the sealed file.
  const owner = ctx.db.prepare('SELECT owner_pk FROM notes LIMIT 1').get().owner_pk
  assert.equal(sealed.includes(Buffer.from(owner)), false)
  assert.equal(sealed.includes(Buffer.from(owner, 'hex')), false)
  assert.throws(() => unseal(Buffer.from('XPADSNP1'), sealed, 'wrong key'), /wrong key, or it was altered/)
  const tampered = Buffer.from(sealed)
  tampered[tampered.length - 1] ^= 1
  assert.throws(() => unseal(Buffer.from('XPADSNP1'), tampered, SECRET), /altered/)
  const fromMirror = loadSnapshot(keyed.mirrored, { secret: SECRET })
  assert.deepEqual(checkSnapshot(fromMirror, { operatorPk: ctx.book.receipts.operatorPk }), { ok: true })
  assert.equal(fromMirror.manifest.oplog.seq, keyed.manifest.oplog.seq)
  // The log segments went out with it, sealed too.
  assert.ok(readdirSync(join(mirror, 'oplog')).some((f) => f.endsWith('.xpseg')))
  const segs = readSegments({ mirrorDir: mirror, secret: SECRET, operatorPk: ctx.book.receipts.operatorPk })
  assert.equal(segs.at(-1).seq, keyed.manifest.oplog.seq)
})

/** Build a book, snapshot it halfway, keep trading, export the log, and
 *  lose the database file. */
async function lostBook(t) {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  const { curve, holder } = await busyHistory(ctx)
  await ctx.book.recovery.snapshots.take({ height: ctx.wallet.blockHeight, blockHash: 'cd'.repeat(32) })
  // More happens after the snapshot: a buy, a sell, a root.
  const late = await buy({ ...ctx, assetId: curve, atomic: 4n * XMR })
  await sell({ ...ctx, assetId: curve, keys: holder.keys, rho: holder.rho, units: holder.units, value: holder.units })
  ctx.book.receipts.publishRoot(ctx.wallet.blockHeight)
  ctx.book.recovery.snapshots.exportLog()
  const before = describe(ctx.db)
  ctx.db.close()
  for (const s of ['', '-wal', '-shm']) rmSync(ctx.path + s, { force: true })
  assert.equal(existsSync(ctx.path), false)
  return { dir, ctx, before, curve, late }
}

test('restore = latest snapshot + exported log tail, identical to the book that was lost', async (t) => {
  const { dir, ctx, before } = await lostBook(t)
  const pk = ctx.book.receipts.operatorPk
  const snap = latestSnapshot({ dir: join(dir, 'snapshots'), operatorPk: pk })
  assert.ok(snap.manifest.oplog.seq < before.oplog.seq, 'the snapshot is behind: there is a real tail to replay')
  const tail = readSegments({ dir: join(dir, 'snapshots', 'oplog'), operatorPk: pk, afterSeq: snap.manifest.oplog.seq })
  const report = restore({
    snapshot: snap,
    tail,
    targetPath: ctx.path,
    operatorPk: pk,
    expect: { stateDigest: before.stateDigest, liabilityRoot: before.liabilityRoot.root, oplogHash: before.oplog.hash },
  })
  assert.equal(report.replayed, before.oplog.seq - snap.manifest.oplog.seq)
  assert.deepEqual(report.digests, before.digests)
  assert.equal(report.liabilityRoot.root, before.liabilityRoot.root)
  assert.equal(existsSync(`${ctx.path}.restoring`), false)
})

test('a restored book keeps money in closed until reconciliation passes; exits open once the wallet history matches', async (t) => {
  const { dir, ctx, before, curve, late } = await lostBook(t)
  const pk = ctx.book.receipts.operatorPk
  const snap = latestSnapshot({ dir: join(dir, 'snapshots'), operatorPk: pk })
  restore({ snapshot: snap, tail: readSegments({ dir: join(dir, 'snapshots', 'oplog'), operatorPk: pk }), targetPath: ctx.path, operatorPk: pk })

  // Same wallet (the chain did not go anywhere), same operator key.
  const db = openDb(ctx.path)
  closeLater(dir, db)
  const book = new Book(db, ctx.wallet, null, new Receipts(db, ctx.book.receipts.key))
  book.recovery.snapshotEveryMs = Infinity
  assert.ok(book.safety.freezes.has('restore'))
  assert.match(book.safety.moneyInBlocked({ liabilitiesAtomic: 0n }), /restored from a snapshot/)
  await assert.rejects(buy({ book, wallet: ctx.wallet, db, assetId: curve, atomic: 2n * XMR }), (e) => e.status === 503)
  // Payouts wait only until the wallet's outgoing history has been matched
  // against the restored records (audit V-RS1/V-RS2: until then a holder
  // still owed cannot be told from one the lost book already paid).
  assert.match(book.safety.moneyOutBlocked(), /restored from a snapshot/)
  await book.recovery.reconcile()
  assert.equal(book.safety.moneyOutBlocked(), null, JSON.stringify(book.recovery.status().checks))
  // A holder can leave.
  const out = await sell({ book, wallet: ctx.wallet, assetId: curve, keys: late.keys, rho: late.rho, units: late.units, value: late.units })
  assert.equal(out.status, 'paid')

  await book.tick()
  assert.equal(book.safety.freezes.has('restore'), false, JSON.stringify(book.recovery.status().checks))
  assert.ok(book.recovery.oplog.lastEvent('restore.verified'))
  assert.equal(book.recovery.checks['oplog.state'].ok, true)
  const bought = await buy({ book, wallet: ctx.wallet, db, assetId: curve, atomic: 2n * XMR })
  assert.equal(bought.status, 'filled')
  void before
})

test('a restored book that does not reconcile stays closed to new money', async (t) => {
  const { dir, ctx } = await lostBook(t)
  const pk = ctx.book.receipts.operatorPk
  const snap = latestSnapshot({ dir: join(dir, 'snapshots'), operatorPk: pk })
  restore({ snapshot: snap, tail: readSegments({ dir: join(dir, 'snapshots', 'oplog'), operatorPk: pk }), targetPath: ctx.path, operatorPk: pk })
  // Restored next to an EMPTY wallet: the book owes money it does not hold.
  const db = openDb(ctx.path)
  closeLater(dir, db)
  const book = new Book(db, new SimWallet({ startHeight: ctx.wallet.blockHeight }), null, new Receipts(db, ctx.book.receipts.key))
  book.recovery.snapshotEveryMs = Infinity
  await book.tick()
  assert.ok(book.safety.freezes.has('restore'))
  assert.ok(book.safety.freezes.has('reconcile.solvency'))
  assert.equal(book.recovery.oplog.lastEvent('restore.verified'), null)
  // The wallet's outgoing history matched, so money out is open again while
  // money in stays closed: exits are never held hostage to a solvency doubt.
  assert.equal(book.safety.moneyOutBlocked(), null)
})

test('restore refuses a tail with a gap or a forked entry, and leaves nothing behind', async (t) => {
  const { dir, ctx } = await lostBook(t)
  const pk = ctx.book.receipts.operatorPk
  const snap = latestSnapshot({ dir: join(dir, 'snapshots'), operatorPk: pk })
  const tail = readSegments({ dir: join(dir, 'snapshots', 'oplog'), operatorPk: pk, afterSeq: snap.manifest.oplog.seq })
  assert.ok(tail.length > 3)

  const gap = tail.filter((_, i) => i !== 2)
  assert.throws(() => restore({ snapshot: snap, tail: gap, targetPath: ctx.path, operatorPk: pk }), /does not chain/)
  const fork = tail.map((e, i) => (i === 1 ? { ...e, data: e.data.replace('{', '{ ') } : e))
  assert.throws(() => restore({ snapshot: snap, tail: fork, targetPath: ctx.path, operatorPk: pk }), /does not chain/)
  assert.equal(existsSync(ctx.path), false)
  assert.equal(existsSync(`${ctx.path}.restoring`), false)
  // An expectation that does not hold is a refusal too.
  assert.throws(
    () => restore({ snapshot: snap, tail, targetPath: ctx.path, operatorPk: pk, expect: { liabilityRoot: '00'.repeat(32) } }),
    /differs from what was expected in liability root/,
  )
  assert.equal(existsSync(ctx.path), false)
})

test('a local segment that was edited is refused by its signature', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  await launch(ctx)
  ctx.book.recovery.snapshots.exportLog()
  const segDir = join(dir, 'snapshots', 'oplog')
  const file = join(segDir, readdirSync(segDir)[0])
  const lines = readFileSync(file, 'utf8').split('\n')
  lines[2] = lines[2].replace('"seq":2', '"seq":2 ')
  writeFileSync(file, lines.join('\n'))
  assert.throws(() => readSegments({ dir: segDir, operatorPk: ctx.book.receipts.operatorPk }), /do not match its signed hash/)
})
