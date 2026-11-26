// tools/restore-drill.mjs, run the way an operator runs it: as a process,
// judged by its exit code.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dropRowTriggers } from '../server/oplog.js'
import { XMR, bootFile, busyHistory, buy, tempDir } from './recovery-fixture.mjs'

const ROOT = join(import.meta.dirname, '..')
const drill = (...args) => {
  const r = spawnSync(process.execPath, ['--import', './test/setup.mjs', 'tools/restore-drill.mjs', ...args], { cwd: ROOT, encoding: 'utf8' })
  let report = null
  try {
    report = JSON.parse(r.stdout)
  } catch {
    // no report: the drill could not run
  }
  return { status: r.status, report, stderr: r.stderr }
}

test('the drill wipes a copy, restores it from snapshot + log, and proves it identical (exit 0)', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  const { curve } = await busyHistory(ctx)
  await ctx.book.recovery.snapshots.take({ height: ctx.wallet.blockHeight, blockHash: 'ab'.repeat(32) })
  await buy({ ...ctx, assetId: curve, atomic: 2n * XMR }) // a tail after the snapshot
  const keyPath = join(dir, 'operator.key')
  // The book's own operator key, as a seed file, so the drill holds the real
  // snapshot to the key that signed it.
  const seed = Buffer.from(ctx.book.receipts.key.privateKey.export({ format: 'jwk' }).d, 'base64url')
  writeFileSync(keyPath, seed.toString('hex'))

  const sizeBefore = readFileSync(ctx.path).length
  const r = drill('--db', ctx.path, '--operator-key', keyPath)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.report.ok, true)
  assert.equal(r.report.genesisReplay.ok, true)
  assert.equal(r.report.runs.length, 2, 'the real snapshot and the synthetic midpoint')
  for (const run of r.report.runs) {
    assert.equal(run.wiped, true)
    assert.equal(run.identical, true, `${run.label}: ${run.differences.join('; ')}`)
    assert.ok(run.restore.replayed > 0, `${run.label} replayed no tail`)
  }
  assert.match(r.report.runs[0].label, /snap-/)
  // The source was only read, and the scratch directory is gone.
  assert.equal(readFileSync(ctx.path).length, sizeBefore)
  assert.equal(existsSync(r.report.work), false)
})

test('the drill fails (exit 1) when the book does not match its own log', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  await busyHistory(ctx)
  dropRowTriggers(ctx.db)
  ctx.db.prepare("UPDATE markets SET reserve_atomic = '1'").run()
  ctx.db.exec('PRAGMA wal_checkpoint(FULL)')
  const r = drill('--db', ctx.path)
  assert.equal(r.status, 1, r.stderr)
  assert.equal(r.report.ok, false)
  assert.equal(r.report.genesisReplay.ok, false)
  assert.deepEqual(r.report.genesisReplay.tables, ['markets'])
})

test('tools/recovery.mjs verifies a book and restores it from snapshot + exported log into a new file', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  const { curve } = await busyHistory(ctx)
  await ctx.book.recovery.snapshots.take({ height: ctx.wallet.blockHeight })
  await buy({ ...ctx, assetId: curve, atomic: 2n * XMR })
  ctx.book.recovery.snapshots.exportLog()
  const keyPath = join(dir, 'operator.key')
  writeFileSync(keyPath, Buffer.from(ctx.book.receipts.key.privateKey.export({ format: 'jwk' }).d, 'base64url').toString('hex'))
  const run = (...args) => spawnSync(process.execPath, ['tools/recovery.mjs', ...args, '--operator-key', keyPath], { cwd: ROOT, encoding: 'utf8' })

  const v = run('verify', '--db', ctx.path)
  assert.equal(v.status, 0, v.stderr)
  const to = join(dir, 'restored.db')
  const r = run('restore', '--to', to, '--snapshots', join(dir, 'snapshots'))
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.ok(out.replayed > 0)
  assert.equal(out.stateDigest, JSON.parse(run('verify', '--db', ctx.path).stdout).state.stateDigest)
  assert.equal(run('verify', '--db', to).status, 0)
})

test('a partial state with no notes table yet has an empty liability root, not an error', async () => {
  // A book that ran before the ops log existed is adopted table by table, so a
  // replay that stops partway through the adoption (the drill's synthetic
  // midpoint) can hold markets but no notes table at all. Found on the first
  // drill against a real stagenet book.
  const { DatabaseSync } = await import('node:sqlite')
  const { liabilityRootOf } = await import('../server/oplog.js')
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE markets (asset_id TEXT PRIMARY KEY)')
  const r = liabilityRootOf(db)
  assert.equal(r.leafCount, 0)
  assert.equal(r.totalUnits, '0')
  assert.match(r.root, /^[0-9a-f]{64}$/)
  db.close()
})

test('the drill cannot run (exit 2) without a book or without a log', async (t) => {
  const dir = tempDir(t)
  assert.equal(drill('--db', join(dir, 'missing.db')).status, 2)
  assert.equal(drill().status, 2)
})
