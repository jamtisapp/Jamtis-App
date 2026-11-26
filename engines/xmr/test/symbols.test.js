// Symbol clashes: impersonation handled by disclosure, not by refusal.
//
// The private chain demonstrates the attack against ourselves: four markets
// there share two symbols, and nothing told a buyer the other one existed.
//
// Refusing duplicates was rejected because it creates a squatting market — the
// first comer owns every ticker forever, for the price of one creation fee.
// Badging the first comer as "original" was rejected because being first
// proves nothing. So the book never refuses and never ranks; it disclosed the
// clash at every surface where money moves, and the assetId is the identity.

import test from 'node:test'
import assert from 'node:assert/strict'
import { skeleton, clashesFor, clashWarning } from '../server/symbols.js'
import { openDb } from '../server/db.js'

function seedMarket(db, assetId, symbol, createdAt, status = 'active') {
  db.prepare(
    `INSERT INTO markets (asset_id, name, symbol, symbol_skeleton, network, supply, graduate_at,
       base_price, slope, status, created_at)
     VALUES (?, ?, ?, ?, 4, '301000', '250000', '1000000', '10', ?, ?)`,
  ).run(assetId, `Token ${symbol}`, symbol, skeleton(symbol), status, createdAt)
}

test('identical symbols land in the same bucket', () => {
  assert.equal(skeleton('MOON'), skeleton('moon'))
  assert.equal(skeleton(' MOON '), skeleton('MOON'))
})

test('the cheap lookalikes land in the same bucket as their target', () => {
  // The whole point: M0ON is not a new ticker, it is MOON wearing a mask.
  assert.equal(skeleton('M0ON'), skeleton('MOON'))
  assert.equal(skeleton('MO0N'), skeleton('MOON'))
  assert.equal(skeleton('XMR1'), skeleton('XMRI'))
  assert.equal(skeleton('5EAL'), skeleton('SEAL'))
  assert.equal(skeleton('Z00M'), skeleton('2OOM'))
  assert.equal(skeleton('8ESC'), skeleton('BESC'))
})

test('genuinely different symbols stay apart', () => {
  assert.notEqual(skeleton('MOON'), skeleton('MOOND'))
  assert.notEqual(skeleton('XMR'), skeleton('BTC'))
  // 3 and E render differently in every font the terminal uses; folding them
  // would put unrelated tickers in one bucket, which is its own kind of lie.
  assert.notEqual(skeleton('W3B'), skeleton('WEB'))
})

test('clashes come back oldest first, which is presentation order, not a ranking', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'young', 'MOON', 3_000)
  seedMarket(db, 'old', 'M0ON', 1_000)
  seedMarket(db, 'middle', 'MOON', 2_000)
  const c = clashesFor(db, 'MOON')
  assert.deepEqual(
    c.map((x) => x.assetId),
    ['old', 'middle', 'young'],
  )
})

test('a market is not its own clash', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'only', 'SOLO', 1_000)
  assert.deepEqual(clashesFor(db, 'SOLO', { excludeAssetId: 'only' }), [])
})

test('dead markets still count, because a scam that failed is still context', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'dead', 'ESCP', 1_000, 'failed')
  seedMarket(db, 'live', 'ESCP', 2_000)
  const c = clashesFor(db, 'ESCP', { excludeAssetId: 'live' })
  assert.equal(c.length, 1)
  assert.equal(c[0].status, 'failed')
})

test('the warning names the count and points at the assetId', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'a', 'MOON', 1_000)
  seedMarket(db, 'b', 'MOON', 2_000)
  seedMarket(db, 'c', 'M0ON', 3_000)
  const w = clashWarning('MOON', clashesFor(db, 'MOON', { excludeAssetId: 'a' }))
  assert.match(w, /2 other markets/)
  assert.match(w, /lookalike/)
  assert.match(w, /assetId/)
})

test('no clash, no warning: silence must stay meaningful', () => {
  assert.equal(clashWarning('SOLO', []), null)
})

test('a token read carries its clashes, which is how the private chain problem surfaces', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  seedMarket(db, 'first', 'SEAL', 1_000)
  seedMarket(db, 'second', 'SEAL', 2_000)

  const decorated = book.decorate(book.market('second'))
  assert.equal(decorated.symbolClashes.length, 1)
  assert.equal(decorated.symbolClashes[0].assetId, 'first')
  assert.match(decorated.symbolWarning, /1 other market uses/)

  const solo = book.decorate(book.market('first'))
  assert.equal(solo.symbolClashes[0].assetId, 'second')
})

test('the migration backfills skeletons for markets that predate the column', () => {
  const db = openDb(':memory:')
  // Simulate a pre-migration row: skeleton forced back to empty.
  seedMarket(db, 'legacy', 'M0ON', 1_000)
  db.prepare("UPDATE markets SET symbol_skeleton = '' WHERE asset_id = 'legacy'").run()
  // Re-running the migration path is what openDb does on boot; emulate it.
  const missing = db
    .prepare("SELECT asset_id, symbol FROM markets WHERE symbol_skeleton = ''")
    .all()
  for (const m of missing) {
    db.prepare('UPDATE markets SET symbol_skeleton = ? WHERE asset_id = ?').run(
      skeleton(m.symbol),
      m.asset_id,
    )
  }
  seedMarket(db, 'modern', 'MOON', 2_000)
  const c = clashesFor(db, 'MOON', { excludeAssetId: 'modern' })
  assert.equal(c.length, 1, 'the legacy lookalike is found after backfill')
  assert.equal(c[0].assetId, 'legacy')
})
