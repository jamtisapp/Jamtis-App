// The ops log: append-only, hash-chained, written in the same statement as
// every change it records, and able to rebuild the book row for row.
//
// The crash tests are the point. A change and its log entry must never be
// able to disagree silently: a throw or a dead process between the row write
// and the log append has to leave both or neither, and a disagreement made
// some other way (a tool writing with the triggers off, a damaged file) has
// to be detected, frozen on, and repaired or refused.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openDb } from '../server/db.js'
import {
  GENESIS_HASH,
  OpLog,
  dropRowTriggers,
  entriesAfter,
  entryHash,
  head,
  liabilityRootOf,
  replayFresh,
  setOplogFault,
  stateDigests,
  verifyChain,
  verifyState,
} from '../server/oplog.js'
import { boot, buy, keypair, signOp, unhex, sell, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS } from './attack/helpers.mjs'
import { encodeOrderBody } from '../shared/ops-codec.js'
import { XMR, bootFile, busyHistory, launch, tempDir } from './recovery-fixture.mjs'
import { NO_PRICE_CAP } from './limits.mjs'

const tracked = (db) => db.prepare('SELECT tbl FROM oplog_tables ORDER BY tbl').all().map((r) => r.tbl)

test('every kind of state change is in the log, the chain verifies, and replay rebuilds the book exactly', async (t) => {
  const ctx = bootFile(tempDir(t))
  await busyHistory(ctx)
  const kinds = new Set(ctx.db.prepare('SELECT DISTINCT kind FROM oplog').all().map((r) => r.kind))
  for (const k of [
    'market.awaiting_fee',
    'market.active',
    'order.awaiting_payment',
    'order.filled',
    'fill.create',
    'note.create',
    'note.spent',
    'exit.pending',
    'exit.paid',
    'payout.queued',
    'payout.sent',
    'lp.add',
    'lp.remove',
    'lp.position.create',
    'flag.halt=on',
    'flag.halt=off',
    'root.create',
    'receipt.create',
  ]) {
    assert.ok(kinds.has(k), `the log has no '${k}' entry`)
  }

  const entries = entriesAfter(ctx.db, 0)
  const chain = verifyChain(entries)
  assert.equal(chain.ok, true, chain.break?.reason)
  assert.equal(chain.head.hash, head(ctx.db).hash)

  // Replayed from genesis into an empty database: same rows, same rowids,
  // same storage classes in every table, so the same liability root.
  const rebuilt = replayFresh(entries)
  const names = tracked(ctx.db)
  assert.deepEqual(stateDigests(rebuilt, names).digests, stateDigests(ctx.db, names).digests)
  assert.deepEqual(liabilityRootOf(rebuilt), liabilityRootOf(ctx.db))
  assert.equal(verifyState(ctx.db).ok, true)
})

test('the log is append-only: UPDATE, DELETE and an INSERT that does not extend the head are refused', async () => {
  const { db } = boot()
  const h = head(db)
  assert.ok(h.seq > 0)
  assert.throws(() => db.prepare("UPDATE oplog SET data = '{}' WHERE seq = 1").run(), /append-only/)
  assert.throws(() => db.prepare('DELETE FROM oplog WHERE seq = 1').run(), /append-only/)
  assert.throws(() => db.prepare('DELETE FROM oplog').run(), /append-only/)
  const forged = { seq: h.seq + 5, ts: 1, tbl: '', op: 'event', rid: null, old_rid: null, kind: 'forged', data: '{}', types: '' }
  assert.throws(
    () =>
      db
        .prepare('INSERT INTO oplog (seq, ts, tbl, op, rid, old_rid, kind, data, types, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(forged.seq, 1, '', 'event', null, null, 'forged', '{}', '', h.hash, entryHash(h.hash, forged)),
    /extend the current head/,
  )
  assert.equal(head(db).seq, h.seq)
})

test('rewriting history with the guards removed is caught by the chain, at the entry that was changed', async () => {
  const ctx = boot()
  const assetId = await launch(ctx)
  await buy({ ...ctx, assetId, atomic: 2n * XMR })
  const target = ctx.db.prepare("SELECT seq FROM oplog WHERE kind = 'note.create' LIMIT 1").get().seq
  // What an attacker with the file would do: drop the guard and edit.
  ctx.db.exec('DROP TRIGGER oplog_append_only_update')
  ctx.db.prepare("UPDATE oplog SET data = replace(data, '\"units\":\"', '\"units\":\"9') WHERE seq = ?").run(target)
  const chain = verifyChain(entriesAfter(ctx.db, 0))
  assert.equal(chain.ok, false)
  assert.equal(chain.break.seq, target)
  assert.match(chain.break.reason, /altered/)
  const r = await ctx.book.recovery.reconcile()
  assert.equal(r.ok, false)
  assert.ok(ctx.book.safety.freezes.has('oplog.chain'))
})

/** Place and pay an order without settling it. */
async function paidOrder(ctx, assetId, atomic = 2n * XMR) {
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), keys.priv)
  const placed = await ctx.book.submitOrder(op)
  ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, atomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  return placed.orderId
}

test('a crash between a row write and its log entry, at EVERY point of a fill, leaves log and state agreeing', async () => {
  // How many entries does a fill write?
  const probe = boot()
  const probeAsset = await launch(probe)
  const probeOrder = await paidOrder(probe, probeAsset)
  const before = head(probe.db).seq
  await probe.book.settleOrders()
  assert.equal(probe.book.orderStatus(probeOrder).status, 'filled')
  const n = head(probe.db).seq - before
  assert.ok(n >= 5, `a fill should write several entries (wrote ${n})`)

  for (let k = 1; k <= n; k++) {
    const ctx = boot()
    const assetId = await launch(ctx)
    const orderId = await paidOrder(ctx, assetId)
    const start = head(ctx.db)
    let calls = 0
    setOplogFault(ctx.db, () => {
      if (++calls === k) throw new Error(`injected crash at entry ${k}`)
    })
    await ctx.book.settleOrders().catch(() => null)
    setOplogFault(ctx.db, null)
    // Whatever survived, the log describes it exactly.
    const v = verifyState(ctx.db)
    assert.equal(v.ok, true, `crash at entry ${k} of ${n}: ${v.reason}`)
    assert.ok(head(ctx.db).seq >= start.seq)
    // And the book finishes the job once the fault is gone, exactly once.
    await ctx.book.settleOrders()
    assert.equal(ctx.book.orderStatus(orderId).status, 'filled', `crash at entry ${k}: the order never filled`)
    const notes = ctx.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE order_id = ?').get(orderId).n
    assert.equal(notes, 1, `crash at entry ${k}: the order was filled ${notes} times`)
    assert.equal(verifyState(ctx.db).ok, true)
  }
})

test('a process killed between a row write and its log entry leaves a file whose log and state agree', async (t) => {
  const dir = tempDir(t)
  const url = (p) => pathToFileURL(join(import.meta.dirname, '..', p)).href
  const script = join(dir, 'die.mjs')
  writeFileSync(
    script,
    `
    import { openDb } from '${url('server/db.js')}'
    import { Book } from '${url('server/book.js')}'
    import { SimWallet } from '${url('server/wallet.js')}'
    import { setOplogFault } from '${url('server/oplog.js')}'
    const [path, k] = process.argv.slice(2)
    const db = openDb(path)
    const wallet = new SimWallet()
    const book = new Book(db, wallet)
    book.recovery.snapshotEveryMs = Infinity
    book.recovery.lastSnapshotAt = Date.now()
    const created = await book.createMarket({ name: 'Doomed', symbol: 'DIE' + k })
    wallet.pay(created.feeAddrIndex, created.dueAtomic)
    wallet.mine(10)
    let n = 0
    setOplogFault(db, () => { if (++n === Number(k)) process.exit(9) })
    await book.tick()
    console.log('ENTRIES', n)
    process.exit(0)
    `,
  )
  // A clean run first, to learn how many entries the tick writes.
  const cwd = join(import.meta.dirname, '..')
  const probe = spawnSync(process.execPath, ['--import', './test/setup.mjs', script, join(dir, 'probe.db'), '0'], { cwd, encoding: 'utf8' })
  const n = Number(/ENTRIES (\d+)/.exec(probe.stdout)?.[1])
  assert.ok(n >= 2, `the activating tick should write entries: ${probe.stdout}${probe.stderr}`)
  for (let k = 1; k <= n; k++) {
    const path = join(dir, `book-${k}.db`)
    const r = spawnSync(process.execPath, ['--import', './test/setup.mjs', script, path, String(k)], { cwd, encoding: 'utf8' })
    assert.equal(r.status, 9, `the child should have died at entry ${k}: ${r.stderr}`)
    const db = openDb(path)
    const log = new OpLog(db)
    assert.equal(log.verifyAll().ok, true, `after a death at entry ${k} the chain is broken`)
    const v = verifyState(db)
    assert.equal(v.ok, true, `after a death at entry ${k}: ${v.reason}`)
    db.close()
  }
})

test('log ahead of state (an entry whose row never landed) is detected, frozen on, and repaired from the log', async () => {
  const ctx = boot()
  const assetId = await launch(ctx)
  await buy({ ...ctx, assetId, atomic: 2n * XMR })
  const before = ctx.db.prepare('SELECT fees_atomic FROM markets WHERE asset_id = ?').get(assetId).fees_atomic
  // The log records a change...
  ctx.db.prepare("UPDATE markets SET fees_atomic = '424242' WHERE asset_id = ?").run(assetId)
  // ...and the row is put back by something the log cannot see.
  dropRowTriggers(ctx.db)
  ctx.db.prepare('UPDATE markets SET fees_atomic = ? WHERE asset_id = ?').run(before, assetId)
  ctx.book.recovery.oplog.install()

  const v = verifyState(ctx.db)
  assert.equal(v.ok, false)
  assert.deepEqual(v.tables, ['markets'])
  const r = await ctx.book.recovery.reconcile({ full: true })
  assert.ok(r.failing.includes('oplog.state'))
  assert.match(ctx.book.safety.moneyInBlocked({ liabilitiesAtomic: 0n }), /bookkeeping/)
  assert.equal(ctx.book.safety.moneyOutBlocked(), null, 'exits stay open')
  await assert.rejects(paidOrder(ctx, assetId), (e) => e.status === 503)

  const fixed = ctx.book.recovery.oplog.repairFromLog({ reason: 'test: the log is right' })
  assert.deepEqual(fixed.repaired, ['markets'])
  assert.equal(ctx.db.prepare('SELECT fees_atomic FROM markets WHERE asset_id = ?').get(assetId).fees_atomic, '424242')
  assert.equal(verifyState(ctx.db).ok, true)
  assert.ok(ctx.db.prepare("SELECT 1 FROM oplog WHERE kind = 'repair.from-log'").get())
  const again = await ctx.book.recovery.reconcile({ full: true })
  assert.equal(again.ok, true)
  assert.equal(ctx.book.safety.freezes.size, 0)
  // And the repaired table is logged again from here on.
  ctx.db.prepare("UPDATE markets SET fees_atomic = '1' WHERE asset_id = ?").run(assetId)
  assert.equal(verifyState(ctx.db).ok, true)
})

test('state ahead of log (a write made with the triggers off) is detected, and is either reverted or accepted on the record', async () => {
  for (const choice of ['revert', 'accept']) {
    const ctx = boot()
    const assetId = await launch(ctx)
    const holder = await buy({ ...ctx, assetId, atomic: 2n * XMR })
    const rootBefore = liabilityRootOf(ctx.db).root
    dropRowTriggers(ctx.db)
    ctx.db.prepare("UPDATE notes SET units = '1' WHERE rho = ?").run(Buffer.from(holder.rho).toString('hex'))
    ctx.book.recovery.oplog.install()
    assert.notEqual(liabilityRootOf(ctx.db).root, rootBefore)

    const v = verifyState(ctx.db)
    assert.deepEqual(v.tables, ['notes'])
    await ctx.book.recovery.reconcile({ full: true })
    assert.ok(ctx.book.safety.freezes.has('oplog.state'))

    if (choice === 'revert') {
      ctx.book.recovery.oplog.repairFromLog({ reason: 'test: nobody may edit notes by hand' })
      assert.equal(liabilityRootOf(ctx.db).root, rootBefore, 'the note is back to what the log says')
    } else {
      assert.throws(() => ctx.book.recovery.oplog.acceptLive(['notes']), /reason/)
      ctx.book.recovery.oplog.acceptLive(['notes'], 'test: the operator corrected a note and says so')
      assert.notEqual(liabilityRootOf(ctx.db).root, rootBefore)
      const ev = ctx.book.recovery.oplog.lastEvent('repair.accept-live')
      assert.deepEqual(ev.payload.tables, ['notes'])
    }
    assert.equal(verifyState(ctx.db).ok, true)
    assert.equal((await ctx.book.recovery.reconcile({ full: true })).ok, true)
    assert.equal(ctx.book.safety.freezes.has('oplog.state'), false)
  }
})

test('a repair is refused when the chain itself is broken', async () => {
  const ctx = boot()
  await launch(ctx)
  ctx.db.exec('DROP TRIGGER oplog_append_only_update')
  ctx.db.prepare("UPDATE oplog SET kind = 'x' WHERE seq = 2").run()
  assert.throws(() => ctx.book.recovery.oplog.repairFromLog(), /repair refused/)
})

test('switching the log off is itself recorded, and what changed while it was off is reported', async () => {
  const ctx = boot()
  const assetId = await launch(ctx)
  const off = new OpLog(ctx.db, { enabled: false })
  assert.ok(off.lastEvent('oplog.disabled'))
  ctx.db.prepare("UPDATE markets SET name = 'renamed while unlogged' WHERE asset_id = ?").run(assetId)
  const on = new OpLog(ctx.db)
  on.install()
  const v = verifyState(ctx.db)
  assert.deepEqual(v.tables, ['markets'])
})

test('exits keep paying while the log is frozen', async () => {
  const ctx = boot()
  const assetId = await launch(ctx)
  const a = await buy({ ...ctx, assetId, atomic: 2n * XMR })
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  ctx.book.safety.freeze('oplog.state', 'test')
  const exit = await sell({ ...ctx, assetId, keys: a.keys, rho: a.rho, units: a.units, value: a.units })
  assert.equal(exit.status, 'paid')
  assert.equal(verifyState(ctx.db).ok, true)
})

test('the genesis hash anchors an empty log', () => {
  const db = openDb(':memory:')
  const log = new OpLog(db)
  assert.deepEqual(log.head(), { seq: 0, hash: GENESIS_HASH })
  assert.equal(verifyChain([]).ok, true)
})
