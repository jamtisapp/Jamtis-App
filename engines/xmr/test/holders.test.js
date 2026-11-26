import assert from 'node:assert/strict'
import test from 'node:test'
import { openDb } from '../server/db.js'
import { projectHolders } from '../server/holders.js'
import { createServer } from '../server/index.js'

const ASSET_A = '11'.repeat(32)
const ASSET_B = '22'.repeat(32)
const OWNER_A = 'aa'.repeat(32)
const OWNER_B = 'bb'.repeat(32)
const OWNER_C = 'cc'.repeat(32)
const RAW_ADDRESS = `4${'A'.repeat(94)}`
const RECOVERY_KEY = 'recovery-secret-that-must-never-leak'

function addMarket(db, assetId, supply = 1000n) {
  db.prepare(`INSERT INTO markets (asset_id, name, symbol, network, supply, graduate_at, base_price, slope, created_at)
    VALUES (?, 'Privacy project', 'PRIV', 0, ?, '500', '1', '1', 1)`).run(assetId, String(supply))
}

function addNote(db, { id, assetId, ownerPk, rho, units, spent = 0 }) {
  db.prepare(`INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, 1)`).run(id, assetId, ownerPk, rho, String(units), spent)
}

test('holder view conserves live ledger units, aggregates owners and paginates', () => {
  const db = openDb(':memory:')
  addMarket(db, ASSET_A)
  addNote(db, { id: 'a1', assetId: ASSET_A, ownerPk: OWNER_A, rho: 'rho-a1', units: 200n })
  addNote(db, { id: 'a2', assetId: ASSET_A, ownerPk: OWNER_A, rho: 'rho-a2', units: 100n })
  addNote(db, { id: 'b1', assetId: ASSET_A, ownerPk: OWNER_B, rho: 'rho-b1', units: 150n })
  addNote(db, { id: 'c1', assetId: ASSET_A, ownerPk: OWNER_C, rho: 'rho-c1', units: 50n })
  addNote(db, { id: 'spent', assetId: ASSET_A, ownerPk: OWNER_C, rho: 'rho-spent', units: 900n, spent: 1 })

  const market = { assetId: ASSET_A, supply: 1000n }
  const first = projectHolders(db, market, { limit: 2 })
  const second = projectHolders(db, market, { limit: 2, offset: first.page.nextOffset })

  assert.equal(first.holderCount, 3)
  assert.equal(first.ledgerUnits, '500')
  assert.equal(first.supplyDifferenceUnits, '500')
  assert.equal(first.concentration.topHolder.units, '300')
  assert.equal(first.concentration.topHolder.supplyPercent, '30.0000')
  assert.deepEqual(first.holders.map((h) => h.units), ['300', '150'])
  assert.equal(first.page.nextOffset, 2)
  assert.equal(second.page.nextOffset, null)
  assert.equal(
    [...first.holders, ...second.holders].reduce((sum, h) => sum + BigInt(h.units), 0n),
    BigInt(first.ledgerUnits),
  )
})

test('aliases are stable per project, differ across projects, and expose no raw identifiers', () => {
  const db = openDb(':memory:')
  addMarket(db, ASSET_A)
  addMarket(db, ASSET_B)
  addNote(db, { id: 'a', assetId: ASSET_A, ownerPk: OWNER_A, rho: RAW_ADDRESS, units: 10n })
  addNote(db, { id: 'b', assetId: ASSET_B, ownerPk: OWNER_A, rho: RECOVERY_KEY, units: 10n })

  const a1 = projectHolders(db, { assetId: ASSET_A, supply: 100n })
  const a2 = projectHolders(db, { assetId: ASSET_A, supply: 100n })
  const b = projectHolders(db, { assetId: ASSET_B, supply: 100n })
  assert.equal(a1.holders[0].label, a2.holders[0].label)
  assert.notEqual(a1.holders[0].label, b.holders[0].label)

  const serialized = JSON.stringify([a1, b])
  const scopeKeys = db.prepare('SELECT scope_key FROM holder_alias_scopes').all().map((row) => row.scope_key)
  for (const secret of [OWNER_A, RAW_ADDRESS, RECOVERY_KEY, ...scopeKeys, 'owner_pk', 'rho', 'scope_key']) {
    assert.equal(serialized.includes(secret), false, `public result leaked ${secret}`)
  }
})

test('public handle requires authenticated explicit opt-in; empty state is explicit', () => {
  const db = openDb(':memory:')
  addMarket(db, ASSET_A)
  let empty = projectHolders(db, { assetId: ASSET_A, supply: 100n })
  assert.equal(empty.empty, true)
  assert.equal(empty.emptyMessage, 'No holders yet.')
  assert.equal(empty.holderCount, 0)
  assert.deepEqual(empty.holders, [])
  assert.equal(empty.concentration.topHolder, null)

  addNote(db, { id: 'a', assetId: ASSET_A, ownerPk: OWNER_A, rho: 'rho-a', units: 10n })
  const denied = projectHolders(db, { assetId: ASSET_A, supply: 100n }, {
    resolvePublicIdentity: () => ({ handle: '@alice', authenticated: true, optedIn: false }),
  })
  assert.equal(denied.holders[0].identityType, 'pseudonym')
  assert.notEqual(denied.holders[0].label, '@alice')

  const allowed = projectHolders(db, { assetId: ASSET_A, supply: 100n }, {
    resolvePublicIdentity: () => ({ handle: '@alice', authenticated: true, optedIn: true }),
  })
  assert.deepEqual(allowed.holders[0], {
    label: '@alice', identityType: 'public-handle', units: '10', supplyPercent: '10.0000',
  })
})

test('public endpoint clamps pagination and never returns ledger identifiers', async (t) => {
  const db = openDb(':memory:')
  addMarket(db, ASSET_A)
  addNote(db, { id: 'a', assetId: ASSET_A, ownerPk: OWNER_A, rho: RAW_ADDRESS, units: 10n })
  const book = {
    db,
    activeRules: { network: 0 },
    market: (assetId) => assetId === ASSET_A ? { assetId: ASSET_A, supply: 100n } : null,
  }
  const server = createServer({ db, wallet: {}, book, directory: null, limiter: { take: () => ({ ok: true }) }, presence: { network: 0 } })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`

  const response = await fetch(`${base}/api/holders?asset=${ASSET_A}&limit=9999&offset=-8`)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.data.page.limit, 100)
  assert.equal(body.data.page.offset, 0)
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes(OWNER_A), false)
  assert.equal(serialized.includes(RAW_ADDRESS), false)

  assert.equal((await fetch(`${base}/api/holders?asset=${ASSET_B}`)).status, 404)
  assert.equal((await fetch(`${base}/api/holders`)).status, 400)
})
