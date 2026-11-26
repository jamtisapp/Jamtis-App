// V-RS — a restored book must never pay twice what the lost book already paid.
//
// Restore = latest snapshot + exported log tail (server/snapshot.js). The tail
// is exported on a timer (XMRPAD_OPLOG_EXPORT_MS, 60s), so a box that dies
// loses up to one export interval of log. Anything paid inside that window is
// in the wallet's history but not in the restored book. The wallet is the
// same one (the chain did not go anywhere), so the evidence is there; these
// attacks check the restored book looks at it before money moves.
//
//   V-RS1  a payout refused (locked funds) before the export, retried and
//          paid after it: the restored book holds a 'refused' intent and its
//          retry loop sends it again.
//   V-RS2  an exit paid after the export: the restored book still holds the
//          note unspent, and the holder resubmits the same signed EXIT op.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../server/db.js'
import { Book } from '../../server/book.js'
import { Receipts } from '../../server/receipts.js'
import { latestSnapshot, readSegments, restore } from '../../server/snapshot.js'
import { XMR, bootFile, buy, closeLater, launch, tempDir } from '../recovery-fixture.mjs'
import { encodeExitBody } from '../../shared/ops-codec.js'
import { hex, signOp, spendMarkerFor, unhex } from './helpers.mjs'
import { ANY_FLOOR } from '../limits.mjs'

const LOCKED = 'monero-wallet-rpc transfer -> not enough unlocked money (-37)'

/** Make every wallet send refuse as if the funds were still locked. */
function lockWallet(wallet) {
  const real = { transfer: wallet.transfer, transferMany: wallet.transferMany }
  wallet.transfer = async () => {
    throw new Error(LOCKED)
  }
  wallet.transferMany = async () => {
    throw new Error(LOCKED)
  }
  return () => Object.assign(wallet, real)
}

const exitOp = (wallet, assetId, holder, payoutTo) =>
  signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: holder.units,
      ownerPk: holder.keys.pub,
      rho: holder.rho,
      unitsToSell: holder.units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(holder.rho, holder.keys.pub),
      notAfterHeight: BigInt(wallet.blockHeight + 1000),
      payoutTo,
    }),
    holder.keys.priv,
  )

/** Lose the database file, restore it from snapshot + exported tail, and boot a book on it. */
function loseAndRestore(dir, ctx) {
  const pk = ctx.book.receipts.operatorPk
  const key = ctx.book.receipts.key
  ctx.db.close()
  for (const s of ['', '-wal', '-shm']) rmSync(ctx.path + s, { force: true })
  assert.equal(existsSync(ctx.path), false)
  const snap = latestSnapshot({ dir: join(dir, 'snapshots'), operatorPk: pk })
  const tail = readSegments({ dir: join(dir, 'snapshots', 'oplog'), operatorPk: pk, afterSeq: snap.manifest.oplog.seq })
  restore({ snapshot: snap, tail, targetPath: ctx.path, operatorPk: pk })
  const db = openDb(ctx.path)
  closeLater(dir, db)
  const book = new Book(db, ctx.wallet, null, new Receipts(db, key))
  book.recovery.snapshotEveryMs = Infinity
  book.recovery.lastSnapshotAt = Date.now()
  return { db, book }
}

const sendsTo = (wallet, address) => wallet.sent.filter((s) => s.address === address)

test('V-RS1 a payout refused before the export and paid after it is not paid again by the restored book', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  // The export timer never fires on its own: the tail is exactly what the
  // snapshot carried, as if the box died within one export interval.
  ctx.book.recovery.exportEveryMs = Infinity
  const curve = await launch(ctx)
  const holder = await buy({ ...ctx, assetId: curve, atomic: 3n * XMR })
  const payTo = 'SIM-rs1-exit'

  const unlock = lockWallet(ctx.wallet)
  const out = await ctx.book.submitExit(exitOp(ctx.wallet, curve, holder, payTo))
  assert.notEqual(out.status, 'paid', 'the first attempt is refused (locked funds)')
  assert.equal(ctx.book.outbox.retryable().length, 1)
  await ctx.book.recovery.snapshots.take({ height: ctx.wallet.blockHeight, blockHash: 'ab'.repeat(32) })

  // Funds unlock; the retry loop pays it. This part of the log is never exported.
  unlock()
  await ctx.book.tick()
  assert.equal(sendsTo(ctx.wallet, payTo).length, 1, 'the lost book paid the holder once')

  const r = loseAndRestore(dir, ctx)
  for (let i = 0; i < 3; i++) {
    ctx.wallet.mine(1)
    await r.book.tick()
  }
  assert.equal(sendsTo(ctx.wallet, payTo).length, 1, 'the restored book must not resend a payout the wallet already made')
  const intent = r.db.prepare("SELECT status, txid FROM payout_intents WHERE kind = 'exit'").get()
  assert.equal(intent.status, 'sent', 'it recognises the payment from the wallet history')
  assert.equal(intent.txid, sendsTo(ctx.wallet, payTo)[0].txid)
})

test('V-RS2 an exit paid after the export cannot be replayed against the restored book', async (t) => {
  const dir = tempDir(t)
  const ctx = bootFile(dir)
  ctx.book.recovery.exportEveryMs = Infinity
  const curve = await launch(ctx)
  const holder = await buy({ ...ctx, assetId: curve, atomic: 3n * XMR })
  // A second holder, so the reserve could pay a replay.
  await buy({ ...ctx, assetId: curve, atomic: 3n * XMR })
  await ctx.book.recovery.snapshots.take({ height: ctx.wallet.blockHeight, blockHash: 'cd'.repeat(32) })

  const payTo = 'SIM-rs2-exit'
  const op = exitOp(ctx.wallet, curve, holder, payTo)
  const out = await ctx.book.submitExit(op)
  assert.equal(out.status, 'paid')
  assert.equal(sendsTo(ctx.wallet, payTo).length, 1)

  const r = loseAndRestore(dir, ctx)
  // The holder replays the same signed exit, before and after the first tick.
  const tries = []
  tries.push(await r.book.submitExit(op).then((x) => x.status, (e) => `refused ${e.status}`))
  await r.book.tick()
  tries.push(await r.book.submitExit(op).then((x) => x.status, (e) => `refused ${e.status}`))
  assert.equal(sendsTo(ctx.wallet, payTo).length, 1, `the replay must not be paid (attempts: ${tries.join(', ')})`)
  // And the book does not pretend to be fine: the unexplained payment stays
  // on the record and the restore is not verified.
  assert.ok(r.book.safety.freezes.has('restore') || r.book.safety.freezes.has('reconcile.outflow'))
  void hex
})
