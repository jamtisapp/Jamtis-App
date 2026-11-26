// Ticker lookalikes beyond the five digits (red team M4).
//
// Against MO174CHAN the old fold blocked only M0174CHAN. Every other entry in
// the list below registered with no warning, the real market reported no
// clashes, and the order confirmation said nothing. MO174CHA is the one a
// hurried buyer actually types.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { blockingClaim, clashesFor, skeleton, withinOneEdit } from '../server/symbols.js'
import { openDb } from '../server/db.js'

const TTL = 24 * 3_600_000

function seedMarket(db, assetId, symbol, createdAt = 1_000, status = 'active', skel = skeleton(symbol)) {
  db.prepare(
    `INSERT INTO markets (asset_id, name, symbol, symbol_skeleton, network, supply, graduate_at,
       base_price, slope, status, created_at)
     VALUES (?, ?, ?, ?, 4, '301000', '250000', '1000000', '10', ?, ?)`,
  ).run(assetId, `Token ${symbol}`, symbol, skel, status, createdAt)
}

const RED_TEAM_ACCEPTED = [
  'MU174CHAN',
  'MQ174CHAN',
  'MD174CHAN',
  'MO174GHAN',
  'MO174CKAN',
  'MO174CHAM',
  'MO174CHA',
  'MO174CHAN1',
  '1MO174CHAN',
]

test('every lookalike the red team registered now discloses the real market', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'real', 'MO174CHAN')
  for (const s of RED_TEAM_ACCEPTED) {
    const c = clashesFor(db, s)
    assert.deepEqual(c.map((x) => x.assetId), ['real'], `${s} must clash with MO174CHAN`)
  }
})

test('and the real market discloses each of them back', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'real', 'MO174CHAN', 1_000)
  RED_TEAM_ACCEPTED.forEach((s, i) => seedMarket(db, `fake${i}`, s, 2_000 + i))
  const c = clashesFor(db, 'MO174CHAN', { excludeAssetId: 'real' })
  assert.equal(c.length, RED_TEAM_ACCEPTED.length)
})

test('the render-alike pairs share a skeleton, so exclusivity blocks them too', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'real', 'MO174CHAN')
  // MU174CHAN is not here: U folds with V and Y, not with O, so it is caught
  // by the one-edit disclosure above rather than by the skeleton.
  for (const s of ['MQ174CHAN', 'MD174CHAN', 'MO174GHAN', 'MO174CKAN', 'MO174CHAM', 'M0174CHAN']) {
    assert.equal(skeleton(s), skeleton('MO174CHAN'), s)
    assert.equal(blockingClaim(db, s, { ttlMs: TTL })?.assetId, 'real', `${s} is blocked`)
  }
  assert.equal(skeleton('VUY5S'), skeleton('YVUSS'))
})

test('short tickers one letter apart stay distinct: BTC is not ETC', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'btc', 'BTC')
  assert.deepEqual(clashesFor(db, 'ETC'), [])
  assert.deepEqual(clashesFor(db, 'BTCX'), [], 'the edit rule needs both sides at four characters')
})

test('two edits apart is not a clash', () => {
  const db = openDb(':memory:')
  seedMarket(db, 'real', 'MO174CHAN')
  assert.deepEqual(clashesFor(db, 'MO174CH'), [])
  assert.deepEqual(clashesFor(db, 'XO174CHAP'), [])
})

test('withinOneEdit is exact', () => {
  assert.equal(withinOneEdit('ABCD', 'ABCD'), true)
  assert.equal(withinOneEdit('ABCD', 'ABXD'), true)
  assert.equal(withinOneEdit('ABCD', 'ABD'), true)
  assert.equal(withinOneEdit('ABCD', 'XABCD'), true)
  assert.equal(withinOneEdit('ABCD', 'BACD'), false, 'a transposition is two edits')
  assert.equal(withinOneEdit('ABCD', 'AB'), false)
})

test('opening a database recomputes skeletons stored under the old fold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-skel-'))
  const file = path.join(dir, 'book.db')
  const first = openDb(file)
  // What the five-digit fold stored for MD174CHAN: D was not folded.
  seedMarket(first, 'old', 'MD174CHAN', 1_000, 'active', 'MD174CHAN')
  first.close()

  const db = openDb(file)
  const row = db.prepare("SELECT symbol_skeleton FROM markets WHERE asset_id = 'old'").get()
  assert.equal(row.symbol_skeleton, skeleton('MD174CHAN'))
  assert.equal(blockingClaim(db, 'MO174CHAN', { ttlMs: TTL })?.assetId, 'old', 'and it blocks again')
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
