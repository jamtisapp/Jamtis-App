// Signed operator actions: the escape hatch that stops being manual SQL.
//
// The properties that matter: only the operator key authorises, every action
// is single-use, expiry is enforced, the reason is signed (it appears on the
// frozen market's own token read, so it must not be forgeable separately from
// the decision), and everything lands in a public audit trail.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  MAX_EXPIRY_MS,
  MAX_REASON_BYTES,
  OPS_DOMAIN,
  OpsActions,
  actionBytes,
} from '../server/opsactions.js'
import { privateKeyFromSeed, rawPublicKey } from '../server/ops.js'
import { openDb } from '../server/db.js'

function operator() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pubRaw: rawPublicKey(crypto.createPublicKey(priv)) }
}

function signed(op, { action = 'unfreeze', assetId = 'a1', reason = 'verified by hand', expiresMs = Date.now() + 60_000 } = {}) {
  const signatureHex = crypto
    .sign(null, actionBytes({ action, assetId, reason, expiresMs }), op.priv)
    .toString('hex')
  return { action, assetId, reason, expiresMs, signatureHex }
}

test('a well-signed action is consumed and returned', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  const out = ops.consume(signed(op))
  assert.deepEqual(out, { action: 'unfreeze', assetId: 'a1', reason: 'verified by hand' })
})

test('only the operator key authorises', () => {
  const op = operator()
  const stranger = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  assert.throws(() => ops.consume(signed(stranger)), /does not verify/)
})

test('an action is single-use: replay is refused even inside the expiry window', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  const a = signed(op)
  ops.consume(a)
  assert.throws(() => ops.consume(a), /already used/)
})

test('expiry is enforced, so a copied request dies on its own', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  const stale = signed(op, { expiresMs: Date.now() - 1_000 })
  assert.throws(() => ops.consume(stale), /expired/)
})

test('tampering with any signed field breaks the signature', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  for (const tamper of [
    { action: 'freeze' }, // flip the verb
    { assetId: 'a2' }, // point at another market
    { reason: 'totally legitimate' }, // rewrite the public reason
    { expiresMs: Date.now() + 3_600_000 }, // extend the window
  ]) {
    const a = { ...signed(op), ...tamper }
    assert.throws(() => ops.consume(a), /does not verify/, JSON.stringify(tamper))
  }
})

test('an empty reason is refused: an audit trail of empty strings audits nothing', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  assert.throws(() => ops.consume(signed(op, { reason: 'x' })), /reason/)
})

test('the audit trail lists what was done, newest first', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  ops.consume(signed(op, { assetId: 'first', reason: 'drill freeze', action: 'freeze' }))
  ops.consume(signed(op, { assetId: 'second', reason: 'drill thaw' }))
  const trail = ops.list()
  assert.equal(trail.length, 2)
  assert.equal(trail[0].assetId, 'second')
  assert.equal(trail[1].action, 'freeze')
  assert.equal(trail[1].reason, 'drill freeze')
})

// ---------- red team M6/M7 ----------

test('M6: shifting a colon between assetId and reason no longer gives the same bytes', () => {
  // The red team's pair: byte-identical under the old colon-joined format.
  const a = actionBytes({ action: 'freeze', assetId: 'A', reason: 'reorg: depth 5', expiresMs: 100 })
  const b = actionBytes({ action: 'freeze', assetId: 'A:reorg', reason: ' depth 5', expiresMs: 100 })
  assert.notDeepEqual(a, b)
})

test('M6: a signature cannot be replayed under a reason the operator did not write', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  const real = signed(op, { action: 'freeze', assetId: 'A', reason: 'reorg: depth 5' })
  const forged = { ...real, assetId: 'A:reorg', reason: ' depth 5' }
  assert.throws(() => ops.consume(forged), /does not verify/)
})

test('M7: an expiry far in the future is refused, so a leaked signature is not a permanent freeze', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  for (const expiresMs of [Number.MAX_SAFE_INTEGER, Date.now() + MAX_EXPIRY_MS + 60_000]) {
    assert.throws(() => ops.consume(signed(op, { expiresMs })), /at most/, String(expiresMs))
  }
  // Inside the ceiling still works.
  ops.consume(signed(op, { expiresMs: Date.now() + MAX_EXPIRY_MS - 60_000 }))
})

test('M7: the reason has a length cap and no control characters', () => {
  const op = operator()
  const ops = new OpsActions(openDb(':memory:'), op.pubRaw)
  assert.throws(() => ops.consume(signed(op, { reason: 'x'.repeat(MAX_REASON_BYTES + 1) })), /at most/)
  assert.throws(() => ops.consume(signed(op, { reason: 'fine\u0000then not' })), /control/)
  ops.consume(signed(op, { reason: 'y'.repeat(MAX_REASON_BYTES) }))
})

test('M7: the spend key is a domain-separated hash of the payload, not of the signature', () => {
  const op = operator()
  const db = openDb(':memory:')
  const ops = new OpsActions(db, op.pubRaw)
  const a = signed(op)
  ops.consume(a)
  const stored = db.prepare('SELECT sig_hash FROM ops_actions').get().sig_hash
  const sigOnly = crypto.createHash('sha256').update(Buffer.from(a.signatureHex, 'hex')).digest('hex')
  assert.notEqual(stored, sigOnly)
  const payload = actionBytes(a)
  const expected = crypto
    .createHash('sha256')
    .update(Buffer.concat([Buffer.from('xmrpad-ops-spend-v1'), payload]))
    .digest('hex')
  assert.equal(stored, expected)
})

test('the signed bytes start with the ops domain, so they can never be a receipt', () => {
  const b = actionBytes({ action: 'freeze', assetId: 'a', reason: 'abc', expiresMs: 1 })
  assert.equal(b.readUInt32BE(0), OPS_DOMAIN.length)
  assert.equal(b.subarray(4, 4 + OPS_DOMAIN.length).toString('utf8'), OPS_DOMAIN)
})

// ---------- through the book ----------

test('unfreeze thaws a reorg-frozen market and remembers why it was frozen', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const { FEES, DEPOSIT_CONFIRMATIONS } = await import('../server/config.js')

  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  const wallet = book.wallet
  const made = await book.createMarket({ name: 'Thaw Me', symbol: 'THAW' })
  wallet.pay(made.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleCreateFees()
  db.prepare("UPDATE markets SET frozen = 1, frozen_reason = 'a reorg froze this' WHERE asset_id = ?").run(made.assetId)

  // Sign with the book's own operator key, the way the CLI does.
  const signatureFor = (fields) =>
    crypto.sign(null, actionBytes(fields), book.receipts.key.privateKey).toString('hex')

  const fields = {
    action: 'unfreeze',
    assetId: made.assetId,
    reason: 'deposits re-verified by hand',
    expiresMs: Date.now() + 60_000,
  }
  const consumed = book.opsActions.consume({ ...fields, signatureHex: signatureFor(fields) })
  const out = book.applyOpsAction(consumed)

  assert.equal(out.frozen, false)
  assert.equal(out.previousReason, 'a reorg froze this')
  assert.equal(book.market(made.assetId).frozen, false, 'the market trades again')

  // And freezing by hand works symmetrically, with the operator named.
  const f = {
    action: 'freeze',
    assetId: made.assetId,
    reason: 'suspected exploit',
    expiresMs: Date.now() + 60_000,
  }
  book.applyOpsAction(book.opsActions.consume({ ...f, signatureHex: signatureFor(f) }))
  const frozen = book.market(made.assetId)
  assert.equal(frozen.frozen, true)
  assert.match(frozen.frozenReason, /^by the operator: suspected exploit/)
})

test('unfreezing a market that is not frozen says so instead of failing', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  const made = await book.createMarket({ name: 'Warm', symbol: 'WARM' })
  const out = book.applyOpsAction({ action: 'unfreeze', assetId: made.assetId, reason: 'oops' })
  assert.equal(out.frozen, false)
  assert.match(out.note, /was not frozen/, 'usually an operator holding the wrong assetId')
})
