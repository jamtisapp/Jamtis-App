// The vault address and the last multisig sync date reach the public
// /api/health (and so the reserves and rules pages), and nothing else about
// custody does. The sync date comes from a signed `vault-sync` operator action.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const keyDir = mkdtempSync(join(tmpdir(), 'xmrpad-vault-sync-'))
process.env.XMRPAD_OPERATOR_KEY = join(keyDir, 'operator.key')
test.after(() => rmSync(keyDir, { recursive: true, force: true }))

const { openDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { Custody } = await import('../server/custody.js')
const { createServer } = await import('../server/index.js')
const { actionBytes } = await import('../server/opsactions.js')

const VAULT = 'SIM-vault-address'

async function boot({ vault = VAULT } = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  book.custody = new Custody(db, { vaultAddress: vault })
  // Health fails closed on an unread vault; pretend one read happened.
  if (vault) book.custody.observed = { atomic: 0n, at: Date.now() }
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  return { book, base, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }) }
}

const health = async (base) => {
  const body = await (await fetch(`${base}/api/health`)).json()
  assert.ok(body.data, `health answered ${JSON.stringify(body).slice(0, 300)}`)
  return body.data
}

async function signSync(book, base, reason = 'operator and guardian A exchanged multisig info') {
  const fields = { action: 'vault-sync', assetId: '*', reason, expiresMs: Date.now() + 60_000 }
  const signatureHex = crypto.sign(null, actionBytes(fields), book.receipts.key.privateKey).toString('hex')
  const res = await fetch(`${base}/api/ops/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...fields, signatureHex }),
  })
  return { status: res.status, body: await res.json() }
}

test('public health shows the vault address, and no sync date before one is signed', async (t) => {
  const s = await boot()
  t.after(s.close)
  const h = await health(s.base)
  assert.equal(h.custody.enabled, true)
  assert.equal(h.custody.vaultAddress, VAULT)
  assert.equal(h.custody.lastMultisigSync, null)
  for (const k of ['hotBalanceAtomic', 'floatTargetAtomic', 'lastSweep', 'vaultObserved', 'coverage', 'sweptInAtomic']) {
    assert.ok(!(k in h.custody), `custody.${k} must stay operator-only`)
  }
})

test('a signed vault-sync sets the published last sync date', async (t) => {
  const s = await boot()
  t.after(s.close)
  const before = Date.now()
  const r = await signSync(s.book, s.base)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.ok(r.body.data.lastMultisigSync.at >= before)
  const h = await health(s.base)
  assert.ok(h.custody.lastMultisigSync.at >= before)
  assert.match(h.custody.lastMultisigSync.attestedBy, /operator key/)
  assert.ok(!('reason' in h.custody.lastMultisigSync), 'the free-text reason stays in /api/ops/actions')
  const trail = (await (await fetch(`${s.base}/api/ops/actions`)).json()).data
  assert.equal(trail[0].action, 'vault-sync')
})

test('vault-sync is book-wide, single-use and needs the operator signature', async (t) => {
  const s = await boot()
  t.after(s.close)
  const fields = { action: 'vault-sync', assetId: 'some-market', reason: 'wrong scope', expiresMs: Date.now() + 60_000 }
  const sig = crypto.sign(null, actionBytes(fields), s.book.receipts.key.privateKey).toString('hex')
  const scoped = await fetch(`${s.base}/api/ops/action`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...fields, signatureHex: sig }),
  })
  assert.equal(scoped.status, 403)

  const forged = { action: 'vault-sync', assetId: '*', reason: 'forged sync', expiresMs: Date.now() + 60_000, signatureHex: '00'.repeat(64) }
  const bad = await fetch(`${s.base}/api/ops/action`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(forged),
  })
  assert.equal(bad.status, 403)
  assert.equal((await health(s.base)).custody.lastMultisigSync, null)
})

test('with no vault there is no address and no sync date, even after a vault-sync', async (t) => {
  const s = await boot({ vault: '' })
  t.after(s.close)
  const r = await signSync(s.book, s.base)
  assert.equal(r.status, 200)
  assert.equal(r.body.data.lastMultisigSync, null)
  const h = await health(s.base)
  assert.equal(h.custody.enabled, false)
  assert.equal(h.custody.vaultAddress, null)
  assert.equal(h.custody.lastMultisigSync, null)
  assert.match(h.custody.model, /NO VAULT/)
})
