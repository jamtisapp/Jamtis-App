// Wiring tests: the features that existed but were not connected.
//
// identity.js and guardians.js both passed their own tests while being
// completely inert — metadataHash was empty in every receipt and no manifest
// could be produced. A module with passing tests that nothing calls is a
// feature that does not exist, so these tests assert the CONNECTIONS.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { verifyReceipt } from '../server/receipts.js'
import { identityHash, normaliseIdentity } from '../server/identity.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

const IDENTITY = {
  tagline: 'The first token on Monero',
  description: 'A market with a real identity.',
  logo: { url: 'https://example.test/logo.png', sha256: 'ab'.repeat(32) },
  links: { website: 'https://example.test', x: 'https://x.com/example' },
  creator: { label: 'someone' },
}

async function launch(over = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({
    name: 'Wired',
    symbol: 'WIRE',
    identity: IDENTITY,
    ...over,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, created }
}

async function buy(book, wallet, assetId, atomic = 20_000_000_000n) {
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho,
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: 'SIM-stagenet-refund',
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()
  return { keys, rho: hex(rho), filled }
}

// ---------------------------------------------------------------- identity

test('a market stores its identity and commits to it', async () => {
  const { book, created } = await launch()
  assert.ok(created.metadataHash, 'creation must return a commitment')
  assert.equal(created.metadataHash.length, 64)

  const market = book.market(created.assetId)
  assert.equal(market.metadataHash, created.metadataHash)
  assert.equal(market.identity.tagline, IDENTITY.tagline)
  assert.equal(market.identity.links.website, 'https://example.test')
})

test('the receipt carries the identity commitment, so it is no longer inert', async () => {
  const { book, wallet, created } = await launch()
  const { keys, rho } = await buy(book, wallet, created.assetId)

  const receipt = book.receipts.forNote(hex(keys.pub), rho)
  assert.ok(receipt, 'a fill must issue a receipt')
  assert.equal(verifyReceipt(receipt).ok, true)
  assert.equal(
    receipt.metadataHash,
    created.metadataHash,
    'the receipt must commit to what the token claimed to be when they bought',
  )
  assert.notEqual(receipt.metadataHash, '', 'an empty commitment proves nothing')
})

test('changing the identity after launch no longer matches issued receipts', async () => {
  const { book, wallet, created } = await launch()
  const { keys, rho } = await buy(book, wallet, created.assetId)
  const receipt = book.receipts.forNote(hex(keys.pub), rho)

  // The creator swaps the logo and the website for something else.
  const swapped = identityHash(
    normaliseIdentity({ ...IDENTITY, links: { website: 'https://evil.test' } }),
    {
      totalBuyBps: String(FEES.buyBps),
      platformBps: String(FEES.buyBps),
      splits: {},
    },
    null,
  )
  assert.notEqual(
    swapped,
    receipt.metadataHash,
    'a swapped identity must not match a receipt already issued',
  )
})

test('the fee schedule is committed and the buyer gets a sentence', async () => {
  const { created } = await launch({
    // 'dev', 'buyback' and 'pool' were accepted names before 2026-10-14;
    // only creator and rewards are now.
    fees: { totalBuyBps: 500, splits: { creator: 6000, rewards: 4000 } },
    identity: { ...IDENTITY, creator: { label: 'someone', pubkey: 'c1'.repeat(32) } },
  })
  assert.equal(created.feeSchedule.totalBuyBps, 500n)
  assert.equal(created.feeSchedule.creatorBps, 500n - FEES.buyBps)
  assert.match(created.feeSentence, /^You pay 5% on every buy and every sell\./)
  assert.doesNotMatch(created.feeSentence, /stays in the pool/)
  assert.match(created.feeSentence, /to the platform/)
  assert.match(created.feeSentence, /to holder rewards/)
  assert.match(created.feeSentence, /can never be changed/)
})

test('a fee schedule above the ceiling is refused before any money is taken', async () => {
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  await assert.rejects(
    () =>
      book.createMarket({
        name: 'Taxy',
        symbol: 'TAX',
        fees: { totalBuyBps: 4000, splits: { creator: 10000 } },
      }),
    /cannot exceed 5%/,
  )
  assert.equal(book.markets().length, 0, 'a refused market must not exist at all')
})

test('a hostile identity is refused at creation', async () => {
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  await assert.rejects(
    () =>
      book.createMarket({
        name: 'Bad',
        symbol: 'BAD',
        identity: { links: { website: 'javascript:alert(1)' } },
      }),
    /http, https or .onion/,
  )
})

// ---------------------------------------------------------------- manifest

test('a recovery manifest can be built from live book state and verifies', async () => {
  const { book, wallet, created } = await launch()
  const a = await buy(book, wallet, created.assetId, 20_000_000_000n)
  const b = await buy(book, wallet, created.assetId, 50_000_000_000n)

  const market = book.market(created.assetId)
  const notes = book.receipts.outstandingNotes()
  assert.equal(notes.length, 2)

  // Payout addresses come from what each buyer nominated on their order.
  const addresses = new Map()
  for (const note of notes) {
    const order = book.db
      .prepare('SELECT refund_to FROM orders WHERE buyer_pk = ? AND rho = ?')
      .get(note.ownerPk, note.rho)
    addresses.set(`${note.ownerPk}:${note.rho}`, order?.refund_to ?? '')
  }

  const manifest = signManifest(
    buildManifest({
      network: 'stagenet',
      operatorPk: book.receipts.operatorPk,
      markets: [market],
      notes,
      addresses,
      height: 3_000_100,
      reason: 'wiring test',
    }),
    book.receipts.key,
  )

  const result = verifyManifest(manifest)
  assert.equal(result.ok, true, result.problems.join('; '))
  assert.equal(result.holders, 2)
  assert.equal(manifest.totals.payoutsWithoutAddress, 0)

  // Every payout must be somewhere real, and must not exceed the reserve.
  const asset = manifest.assets[0]
  const paid = asset.payouts.reduce((sum, p) => sum + BigInt(p.shareAtomic), 0n)
  assert.ok(paid <= market.reserveAtomic)
  assert.equal(paid + BigInt(asset.remainderAtomic), market.reserveAtomic)

  // The bigger buyer must receive the bigger share.
  const shares = asset.payouts.map((p) => BigInt(p.shareAtomic)).sort((x, y) => (x < y ? -1 : 1))
  assert.ok(shares[1] > shares[0])
  assert.ok(a.filled.status === 'filled' && b.filled.status === 'filled')
})

test('a manifest proof verifies against the separately published liability root', async () => {
  const { book, wallet, created } = await launch()
  await buy(book, wallet, created.assetId)
  await buy(book, wallet, created.assetId, 30_000_000_000n)

  // The root the book published during normal operation.
  const published = book.receipts.publishRoot(3_000_200)

  const manifest = buildManifest({
    network: 'stagenet',
    operatorPk: book.receipts.operatorPk,
    markets: [book.market(created.assetId)],
    notes: book.receipts.outstandingNotes(),
  })

  assert.equal(
    manifest.liabilityRoot,
    published.root,
    'a manifest must commit to the same root the book already published, or a guardian cannot check it against history',
  )
})

test('the recovery manifest is served over HTTP and verifies', async () => {
  // It never had: the route handler did not receive `db`, so every call to
  // /api/recovery-manifest returned 500 "db is not defined". The unit tests
  // above build manifests directly and could not see it. The red team found
  // it by calling the route. This test calls the route.
  const { createServer } = await import('../server/index.js')
  const { openDirectory } = await import('../server/directory.js')
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const directory = openDirectory(':memory:')

  const created = await book.createMarket({ name: 'Recoverable', symbol: 'RCVR' })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  const pub = rawPublicKey(crypto.createPublicKey(priv))
  const placed = await book.submitOrder(
    signOp(
      encodeOrderBody({
        assetId: unhex(created.assetId),
        buyerPk: pub,
        rho: crypto.randomBytes(32),
        maxPricePerUnit: NO_PRICE_CAP,
        refundTo: 'SIM-holder-refund',
      }),
      priv,
    ),
  )
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()

  const server = createServer({ db, wallet, book, directory })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const tokenBefore = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = 'wiring-test-token'
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/recovery-manifest`)
    const body = await res.json()
    assert.equal(res.status, 200, `the route must answer: ${body.error ?? ''}`)
    assert.equal(body.success, true)
    assert.equal(body.data.check.ok, true, `the manifest must verify: ${JSON.stringify(body.data.check.problems ?? [])}`)
    // The public copy names where the holder would be paid only as a hash
    // (audit/leak-audit.md, owner decision 3); the guardian copy names it.
    assert.ok(!JSON.stringify(body.data).includes('SIM-holder-refund'), 'the public copy carries no raw address')
    const { addressCommitment, rowsForAddress } = await import('../server/guardians.js')
    const row = body.data.manifest.assets[0].payouts[0]
    assert.equal(
      row.payoutAddressHash,
      addressCommitment({ network: body.data.manifest.network, row: `note:${created.assetId}:${row.ownerPk}:${row.rho}`, address: 'SIM-holder-refund' }),
    )
    assert.equal(rowsForAddress(body.data.manifest, 'SIM-holder-refund').length, 1)
    const g = await (
      await fetch(`http://127.0.0.1:${server.address().port}/api/recovery-manifest/guardian`, { headers: { 'x-operator-token': 'wiring-test-token' } })
    ).json()
    assert.equal(g.data.check.ok, true, JSON.stringify(g.data.check.problems))
    assert.equal(g.data.manifest.assets[0].payouts[0].payoutAddress, 'SIM-holder-refund', 'and the guardian copy names where the holder would be paid')
    assert.equal(g.data.matchesPublic, true)
  } finally {
    if (tokenBefore === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = tokenBefore
    server.close()
  }
})
