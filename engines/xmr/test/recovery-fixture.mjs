// Shared fixture for the bookkeeping tests (oplog, snapshot, reconcile,
// rebuild, restore drill): a book on a real file, with a history that touches
// every kind of state change the ops log has to carry. Simulated wallet only.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { DEPOSIT_CONFIRMATIONS, buy, hex, lpAdd, lpRemove, sell } from './attack/helpers.mjs'

export { buy, sell, hex }
export const XMR = 1_000_000_000_000n

const openIn = new Map()

/** A scratch directory, removed after the test along with every book opened
 *  in it through bootFile (Windows will not delete an open database). */
export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-recovery-'))
  openIn.set(dir, [])
  t.after(() => {
    for (const db of openIn.get(dir) ?? []) {
      try {
        db.close()
      } catch {
        // already closed by the test
      }
    }
    openIn.delete(dir)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return dir
}

/** Close `db` when the test that owns `dir` ends. */
export const closeLater = (dir, db) => openIn.get(dir)?.push(db)

/** A book on `dir/book.db`. Snapshots go to `dir/snapshots` (the default);
 *  the timer is off so a test takes them when it means to. */
export function bootFile(dir, { wallet = new SimWallet() } = {}) {
  const db = openDb(join(dir, 'book.db'))
  closeLater(dir, db)
  const book = new Book(db, wallet)
  book.recovery.snapshotEveryMs = Infinity
  book.recovery.lastSnapshotAt = Date.now()
  return { db, wallet, book, path: join(dir, 'book.db') }
}

export async function launch({ book, wallet }, over = {}) {
  const n = Math.floor(Math.random() * 1e6)
  const created = await book.createMarket({ name: `Recovery ${n}`, symbol: `RC${n}`, ...over })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return created.assetId
}

/**
 * Markets created and activated (a curve and a pool), fills, a sell paid out,
 * an underpaid order refunded, liquidity added and half withdrawn, a halt and
 * a resume, and the liability root republished.
 */
export async function busyHistory(ctx) {
  const curve = await launch(ctx)
  const pool = await launch(ctx, { modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
  const a = await buy({ ...ctx, assetId: curve, atomic: 2n * XMR })
  const holder = await buy({ ...ctx, assetId: curve, atomic: 3n * XMR })
  await buy({ ...ctx, assetId: pool, atomic: 1n * XMR })
  const exit = await sell({ ...ctx, assetId: curve, keys: a.keys, rho: a.rho, units: a.units, value: a.units })
  await buy({ ...ctx, assetId: curve, atomic: 1000n, refundTo: 'SIM-refund' })
  const lp = await lpAdd({ ...ctx, assetId: pool, atomic: 1n * XMR })
  const shares = BigInt(ctx.db.prepare('SELECT shares FROM lp_positions WHERE lp_rho = ?').get(hex(lp.lpRho)).shares)
  await lpRemove({ ...ctx, assetId: pool, keys: lp.keys, lpRho: lp.lpRho, shares: shares / 2n })
  ctx.book.safety.setHalt(true, 'drill')
  ctx.book.safety.setHalt(false, 'drill over')
  ctx.book.receipts.publishRoot(ctx.wallet.blockHeight)
  ctx.wallet.mine(2)
  await ctx.book.tick()
  return { curve, pool, holder, exit }
}
