// Receipts and the liability root.
//
// These tests are written from the position of somebody who does not trust the
// operator: can a receipt be forged, can the owed total be quietly changed,
// can a note be removed from the set without anyone noticing.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import {
  Receipts,
  buildProof,
  buildTree,
  leafHash,
  loadOperatorKey,
  receiptBytes,
  signReceipt,
  verifyProof,
  verifyReceipt,
} from '../server/receipts.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { DEPOSIT_CONFIRMATIONS, NETWORK_BYTE } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const tmpKey = () => {
  const seed = crypto.randomBytes(32)
  const privateKey = privateKeyFromSeed(seed)
  return { privateKey, publicKey: rawPublicKey(crypto.createPublicKey(privateKey)) }
}

const sampleReceipt = (over = {}) => ({
  assetId: 'aa'.repeat(32),
  symbol: 'TEST',
  ownerPk: 'bb'.repeat(32),
  rho: 'cc'.repeat(32),
  units: '138043',
  pricePerUnitAtomic: '36219',
  paidAtomic: '5000000000000',
  paidTxid: 'b49fad7a',
  height: 3000027,
  issuedAt: 1759000000000,
  venue: 'curve',
  settlementMode: 'instant',
  metadataHash: '',
  ...over,
})

test('a signed receipt verifies, and anyone can check it without the server', () => {
  const key = tmpKey()
  const receipt = signReceipt(sampleReceipt(), key)
  const result = verifyReceipt(receipt)
  assert.equal(result.ok, true)
  assert.equal(result.operatorPk, hex(key.publicKey))
})

test('changing ANY field on a receipt breaks it', () => {
  const key = tmpKey()
  const receipt = signReceipt(sampleReceipt(), key)
  const fields = ['assetId', 'ownerPk', 'rho', 'units', 'pricePerUnitAtomic', 'paidAtomic', 'paidTxid', 'height', 'venue', 'settlementMode']
  for (const field of fields) {
    const tampered = { ...receipt }
    tampered[field] = typeof receipt[field] === 'number' ? receipt[field] + 1 : `${receipt[field]}x`
    const result = verifyReceipt(tampered)
    assert.equal(result.ok, false, `editing ${field} must invalidate the receipt`)
  }
})

test('a receipt cannot be re-pointed at a different operator key', () => {
  const real = tmpKey()
  const attacker = tmpKey()
  const receipt = signReceipt(sampleReceipt(), real)
  const swapped = { ...receipt, operatorPk: hex(attacker.publicKey) }
  assert.equal(verifyReceipt(swapped).ok, false)
})

test('fields cannot be shuffled between each other', () => {
  // Length-prefixed encoding: moving a character from one field to the next
  // must produce different signed bytes, or a crafted receipt could be
  // re-parsed into a different claim.
  const a = receiptBytes(sampleReceipt({ symbol: 'AB', paidTxid: 'CD' }))
  const b = receiptBytes(sampleReceipt({ symbol: 'A', paidTxid: 'BCD' }))
  assert.notEqual(hex(new Uint8Array(a)), hex(new Uint8Array(b)))
})

test('an incomplete receipt is refused rather than half accepted', () => {
  assert.equal(verifyReceipt(null).ok, false)
  assert.equal(verifyReceipt({}).ok, false)
  assert.equal(verifyReceipt({ assetId: 'x' }).ok, false)
})

// ---------------------------------------------------------------- merkle

const notes = (n) =>
  Array.from({ length: n }, (_, i) => ({
    assetId: 'aa'.repeat(32),
    ownerPk: String(i).padStart(64, '0'),
    rho: String(i).padStart(64, 'f'),
    units: String((i + 1) * 100),
  }))

test('every note in the set can prove it is in the root', () => {
  for (const count of [1, 2, 3, 5, 8, 17]) {
    const set = notes(count)
    const leaves = set.map(leafHash)
    const { root, levels } = buildTree(leaves)
    for (let i = 0; i < count; i++) {
      const path = buildProof(levels, i)
      assert.equal(
        verifyProof({ leaf: leaves[i], path, root }),
        true,
        `note ${i} of ${count} must prove inclusion`,
      )
    }
  }
})

test('a note that is not in the set cannot prove it is', () => {
  const set = notes(8)
  const leaves = set.map(leafHash)
  const { root, levels } = buildTree(leaves)
  const outsider = leafHash({ assetId: 'zz'.repeat(32), ownerPk: 'z', rho: 'z', units: '1' })
  assert.equal(verifyProof({ leaf: outsider, path: buildProof(levels, 0), root }), false)
})

test('changing a note changes the root, so the set cannot be edited quietly', () => {
  const set = notes(6)
  const before = hex(buildTree(set.map(leafHash)).root)

  const inflated = set.map((n, i) => (i === 2 ? { ...n, units: '999999' } : n))
  assert.notEqual(hex(buildTree(inflated.map(leafHash)).root), before, 'inflating a balance must show')

  const removed = set.filter((_, i) => i !== 4)
  assert.notEqual(hex(buildTree(removed.map(leafHash)).root), before, 'dropping a holder must show')

  const added = [...set, { assetId: 'aa'.repeat(32), ownerPk: 'n', rho: 'n', units: '1' }]
  assert.notEqual(hex(buildTree(added.map(leafHash)).root), before, 'minting a note must show')
})

test('an odd node is promoted, not duplicated', () => {
  // Duplicating the last node is CVE-2012-2459: two different sets produce one
  // root. Three leaves must not collide with those same three plus a repeat.
  const three = notes(3).map(leafHash)
  const withDupe = [...three, three[2]]
  assert.notEqual(hex(buildTree(three).root), hex(buildTree(withDupe).root))
})

test('a leaf cannot be passed off as an internal node', () => {
  const set = notes(2)
  const leaves = set.map(leafHash)
  const { root } = buildTree(leaves)
  assert.notEqual(hex(leaves[0]), hex(root), 'domain separation must keep the two apart')
})

// ---------------------------------------------------------------- end to end

async function filledBook() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Receipted', symbol: 'RCPT' })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()

  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  const pub = rawPublicKey(crypto.createPublicKey(priv))
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(created.assetId),
      buyerPk: pub,
      rho,
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()
  return { db, book, wallet, created, filled, ownerPk: hex(pub), rho: hex(rho) }
}

test('a published root commits to exactly what is outstanding', async () => {
  const { db, book, ownerPk, rho, filled } = await filledBook()
  const receipts = new Receipts(db, tmpKey())

  const published = receipts.publishRoot(3_000_030)
  assert.equal(published.leafCount, 1)
  assert.equal(published.totalUnits, BigInt(filled.unitsOut))
  assert.equal(receipts.verifyRootSignature({ ...published }), true)

  const proof = receipts.proofFor(ownerPk, rho)
  assert.ok(proof, 'the holder must be able to get a proof')
  assert.equal(proof.root, published.root)
  assert.equal(verifyProof({ leaf: proof.leaf, path: proof.path, root: proof.root }), true)
  assert.ok(book)
})

test('a tampered root signature is caught', async () => {
  const { db } = await filledBook()
  const receipts = new Receipts(db, tmpKey())
  const published = receipts.publishRoot(1)
  assert.equal(receipts.verifyRootSignature({ ...published, totalUnits: 999n }), false)
  assert.equal(receipts.verifyRootSignature({ ...published, root: 'ff'.repeat(32) }), false)
  assert.equal(receipts.verifyRootSignature({ ...published, leafCount: 99 }), false)
})

test('selling a note removes it from the next published root', async () => {
  const { db, ownerPk, rho } = await filledBook()
  const receipts = new Receipts(db, tmpKey())
  const before = receipts.publishRoot(1)
  assert.equal(before.leafCount, 1)

  db.prepare('UPDATE notes SET spent = 1 WHERE owner_pk = ? AND rho = ?').run(ownerPk, rho)

  const after = receipts.publishRoot(2)
  assert.equal(after.leafCount, 0, 'a spent note is no longer a liability')
  assert.equal(after.totalUnits, 0n)
  assert.notEqual(after.root, before.root)
  assert.equal(receipts.proofFor(ownerPk, rho), null)
})

test('an issued receipt names the Monero transaction that paid for it', async () => {
  const { db, book, created, ownerPk, rho } = await filledBook()
  const receipts = new Receipts(db, tmpKey())
  const market = book.market(created.assetId)
  const order = db.prepare('SELECT * FROM orders WHERE buyer_pk = ?').get(ownerPk)

  const issued = receipts.issue({
    market,
    order: { buyerPk: ownerPk, rho, txid: order.txid, id: order.id },
    units: 138_043n,
    pricePerUnitAtomic: 36_219n,
    paidAtomic: 5_000_000_000_000n,
    height: 3_000_027,
  })

  assert.equal(verifyReceipt(issued).ok, true)
  assert.equal(issued.paidTxid, order.txid)
  assert.ok(issued.paidTxid.length > 0, 'the receipt must tie back to a real on-chain payment')

  const stored = receipts.forNote(ownerPk, rho)
  assert.deepEqual(stored, issued)
  assert.equal(receipts.forOwner(ownerPk).length, 1)
})

test('the operator key is generated once and reused', () => {
  const path = `data/test-operator-${crypto.randomBytes(4).toString('hex')}.key`
  const a = loadOperatorKey(path)
  const b = loadOperatorKey(path)
  assert.equal(hex(a.publicKey), hex(b.publicKey), 'a restart must not change the operator identity')
})
