// Hardening: nettype gate, two-daemon quorum, validate_address on every payout,
// V2 length-prefixed and chained liability roots, fail-closed solvency, caps and
// the kill switch, and exact (BigInt) money over the wire and out of SQLite.
//
// Every monero-wallet-rpc and monerod interaction here is against a local fake
// HTTP server or an in-process stub. Nothing connects to a real node.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { openDb } from '../server/db.js'
import { Book, HttpError } from '../server/book.js'
import { createServer } from '../server/index.js'
import { RpcWallet, SimWallet, vetAddressShape } from '../server/wallet.js'
import { DaemonClient } from '../server/daemon.js'
import { NodeQuorum, Safety, nettypeGate } from '../server/safety.js'
import { Outbox, PREFLIGHT_REFUSAL } from '../server/outbox.js'
import { actionBytes, assertActionShape } from '../server/opsactions.js'
import {
  Receipts,
  buildTree,
  leafHash,
  leafHashV1,
  leafHashV2,
  rootPayloadV1,
  verifyRootChain,
} from '../server/receipts.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { parseJsonBig, stringifyJsonBig } from '../server/jsonbig.js'
import { atomicToXmr } from '../web/js/feed-xmrpad.js'
import { encodeExitBody, encodeLpAddBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, NETWORK, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

// Shaped like real addresses for the configured network (stagenet by default):
// right first character, right length, base58 alphabet. Not real keys.
const PREFIX = { stagenet: ['5', '7'], mainnet: ['4', '8'], regtest: ['4', '8'], testnet: ['9', 'B'] }[NETWORK]
const STD = PREFIX[0] + 'A'.repeat(94)
const SUB = PREFIX[1] + 'B'.repeat(94)
const INTEGRATED = PREFIX[0] + 'C'.repeat(105)
const MAINNET_STD = '4' + 'A'.repeat(94)

/** A fake JSON-RPC endpoint. `answers` maps method -> result (or fn(params)).
 *  Every raw request body is recorded so a test can read exactly what was sent. */
async function fakeRpc(answers) {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const { method, params } = JSON.parse(body)
      calls.push({ method, params, raw: body })
      const answer = answers[method]
      res.setHeader('content-type', 'application/json')
      if (answer === undefined) {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: '0', error: { code: -1, message: `no fake for ${method}` } }))
        return
      }
      const result = typeof answer === 'function' ? answer(params) : answer
      const text = typeof result === 'string' ? result : JSON.stringify(result)
      res.end(`{"jsonrpc":"2.0","id":"0","result":${text}}`)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/json_rpc`,
    calls,
    close: () => new Promise((r) => server.close(r)),
  }
}

/** validate_address as monero-wallet-rpc answers it, for our fake addresses. */
const validateAnswer = ({ address }) => {
  if (address === MAINNET_STD) return { valid: true, integrated: false, subaddress: false, nettype: 'mainnet', openalias_address: '' }
  if (address === STD) return { valid: true, integrated: false, subaddress: false, nettype: 'stagenet', openalias_address: '' }
  if (address === SUB) return { valid: true, integrated: false, subaddress: true, nettype: 'stagenet', openalias_address: '' }
  if (address === INTEGRATED) return { valid: true, integrated: true, subaddress: false, nettype: 'stagenet', openalias_address: '' }
  return { valid: false, integrated: false, subaddress: false, nettype: '', openalias_address: '' }
}

async function launch({ wallet = new SimWallet(), options = {} } = {}) {
  const db = openDb(':memory:')
  const book = new Book(db, wallet)
  // Pin fee estimation: no daemon is reachable in tests.
  book.refreshFeeEstimate = async () => null
  const created = await book.createMarket({
    name: 'Hardening',
    symbol: `HD${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ...options,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, assetId: created.assetId, created }
}

function orderOp(assetId, { keys = keypair(), refundTo = 'SIM-refund', maxPricePerUnit = NO_PRICE_CAP } = {}) {
  const rho = crypto.randomBytes(32)
  return {
    keys,
    rho,
    op: signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo }), keys.priv),
  }
}

async function buy(book, wallet, assetId, atomic, opts = {}) {
  const o = orderOp(assetId, opts)
  const placed = await book.submitOrder(o.op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const touched = await book.settleOrders()
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  return { ...o, placed, result: touched.find((t) => t.orderId === placed.orderId) }
}

function exitOp(assetId, bought, payoutTo = 'SIM-payout') {
  const units = bought.result.unitsOut
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: units,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 0n,
      payoutTo,
    }),
    bought.keys.priv,
  )
}

async function serve(book) {
  const server = createServer({ db: book.db, wallet: book.wallet, book, directory: null })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    get: async (path) => {
      const res = await fetch(base + path)
      return { status: res.status, body: await res.json() }
    },
    close: () => new Promise((r) => server.close(r)),
  }
}

function signedAction(book, { action, assetId, reason }) {
  const expiresMs = Date.now() + 60_000
  const signatureHex = crypto
    .sign(null, actionBytes({ action, assetId, reason, expiresMs }), book.receipts.key.privateKey)
    .toString('hex')
  return book.applyOpsAction(book.opsActions.consume({ action, assetId, reason, expiresMs, signatureHex }))
}

// ======================================================= 1. nettype gate

test('1: the daemon nettype gate accepts the configured network and refuses any other', async (t) => {
  const good = await fakeRpc({ get_info: { nettype: 'stagenet', stagenet: true, mainnet: false, testnet: false } })
  const main = await fakeRpc({ get_info: { nettype: 'mainnet', stagenet: false, mainnet: true, testnet: false } })
  const liar = await fakeRpc({ get_info: { nettype: 'stagenet', stagenet: false, mainnet: true, testnet: false } })
  const fake = await fakeRpc({ get_info: { nettype: 'fakechain', stagenet: false, mainnet: false, testnet: false } })
  t.after(() => Promise.all([good.close(), main.close(), liar.close(), fake.close()]))

  assert.deepEqual((await new DaemonClient({ url: good.url }).assertNetwork('stagenet')).nettype, 'stagenet')
  await assert.rejects(new DaemonClient({ url: main.url }).assertNetwork('stagenet'), /nettype=mainnet.*refusing to start/)
  await assert.rejects(
    new DaemonClient({ url: liar.url }).assertNetwork('stagenet'),
    /refusing to start/,
    'a nettype string contradicted by its own flags is refused',
  )
  // regtest is FAKECHAIN on the daemon, and never "mainnet".
  assert.equal((await new DaemonClient({ url: fake.url }).assertNetwork('regtest')).nettype, 'fakechain')
  await assert.rejects(new DaemonClient({ url: main.url }).assertNetwork('regtest'), /refusing to start/)
  await assert.rejects(
    new DaemonClient({ url: 'http://127.0.0.1:1/json_rpc', timeoutMs: 500 }).assertNetwork('stagenet'),
    /could not be read.*refusing to start/,
  )
})

test('1: the wallet nettype gate parses the primary address and asks the wallet to agree', async (t) => {
  const ok = await fakeRpc({ get_address: { address: STD }, validate_address: validateAnswer })
  const wrongPrefix = await fakeRpc({ get_address: { address: MAINNET_STD }, validate_address: validateAnswer })
  const sub = await fakeRpc({ get_address: { address: SUB }, validate_address: validateAnswer })
  // The address parses as ours but the wallet itself says it is on another network.
  const disagree = await fakeRpc({
    get_address: { address: STD },
    validate_address: { valid: true, integrated: false, subaddress: false, nettype: 'testnet' },
  })
  t.after(() => Promise.all([ok.close(), wrongPrefix.close(), sub.close(), disagree.close()]))

  const w = (u) => new RpcWallet({ url: u, user: '', pass: '' })
  assert.equal((await w(ok.url).assertNetwork(NETWORK)).ok, true)
  await assert.rejects(w(wrongPrefix.url).assertNetwork(NETWORK), /does not belong to/)
  await assert.rejects(w(sub.url).assertNetwork(NETWORK), /not a primary address/)
  await assert.rejects(w(disagree.url).assertNetwork(NETWORK), /reports its primary address as testnet/)
})

test('1: nettypeGate skips a simulated wallet and fails closed for a real one', async (t) => {
  const sim = await nettypeGate({ wallet: new SimWallet(), daemons: [] })
  assert.match(sim.skipped, /simulated/)

  const wallet = await fakeRpc({ get_address: { address: STD }, validate_address: validateAnswer })
  const d1 = await fakeRpc({ get_info: { nettype: 'stagenet', stagenet: true } })
  const d2 = await fakeRpc({ get_info: { nettype: 'mainnet', mainnet: true } })
  t.after(() => Promise.all([wallet.close(), d1.close(), d2.close()]))
  const rpc = new RpcWallet({ url: wallet.url, user: '', pass: '' })
  if (NETWORK === 'stagenet') {
    const okGate = await nettypeGate({ wallet: rpc, daemons: [new DaemonClient({ url: d1.url })], network: 'stagenet' })
    assert.equal(okGate.daemons.length, 1)
    await assert.rejects(
      nettypeGate({ wallet: rpc, daemons: [new DaemonClient({ url: d1.url }), new DaemonClient({ url: d2.url })], network: 'stagenet' }),
      /mainnet/,
      'a second daemon on another network stops the boot too',
    )
  }
  await assert.rejects(nettypeGate({ wallet: rpc, daemons: [], network: NETWORK }), /no daemon/)
})

// ======================================================= 1. two-node quorum

const stubDaemon = ({ tip, hash = (h) => crypto.createHash('sha256').update(`chain-a:${h}`).digest('hex') }) => ({
  tipHeight: async () => tip,
  blockHashAt: async (h) => (hash ? hash(h) : null),
})

test('1: the node quorum agrees, and disagrees on hash, tip gap, or an unreadable node', async () => {
  const a = stubDaemon({ tip: 1000 })
  assert.equal((await new NodeQuorum(null).check(a)).configured, false)
  assert.equal((await new NodeQuorum(stubDaemon({ tip: 1001 })).check(a)).agree, true)

  const fork = stubDaemon({ tip: 1000, hash: (h) => crypto.createHash('sha256').update(`chain-b:${h}`).digest('hex') })
  const s1 = await new NodeQuorum(fork).check(a)
  assert.equal(s1.agree, false)
  assert.equal(s1.comparedHeight, 990, 'compared ten below the lower tip')
  assert.match(s1.reason, /disagree on the block at height 990/)

  assert.match((await new NodeQuorum(stubDaemon({ tip: 1010 }), { tolerance: 3 }).check(a)).reason, /tips differ by 10/)
  assert.match((await new NodeQuorum(stubDaemon({ tip: null })).check(a)).reason, /second daemon could not be read/)
  const q = new NodeQuorum(stubDaemon({ tip: 1000 }))
  assert.equal(q.state.agree, null, 'configured but unchecked is not agreement')
})

test('1: disagreeing daemons pause settlement and refuse exits and new orders; /api/health says why', async (t) => {
  const { book, wallet, assetId } = await launch()
  const bought = await buy(book, wallet, assetId, 20_000_000_000n)
  assert.equal(bought.result.status, 'filled')

  const primary = stubDaemon({ tip: 3_000_100 })
  book.daemon.tipHeight = primary.tipHeight
  book.daemon.blockHashAt = primary.blockHashAt
  book.safety.quorum = new NodeQuorum(
    stubDaemon({ tip: 3_000_100, hash: (h) => crypto.createHash('sha256').update(`other:${h}`).digest('hex') }),
  )
  const tick = await book.tick()
  assert.match(tick.paused, /do not agree/)

  await assert.rejects(book.submitExit(exitOp(assetId, bought)), (err) => err instanceof HttpError && err.status === 503)
  await assert.rejects(book.submitOrder(orderOp(assetId).op), (err) => err.status === 503)

  const http = await serve(book)
  t.after(http.close)
  const health = await http.get('/api/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.data.safety.nodeQuorum.agree, false)
  assert.match(health.body.data.safety.moneyOut, /do not agree/)

  // The daemons converge: everything reopens.
  book.safety.quorum = new NodeQuorum(stubDaemon({ tip: 3_000_100 }))
  const resumed = await book.tick()
  assert.equal(resumed.paused, undefined)
  const exit = await book.submitExit(exitOp(assetId, bought))
  assert.equal(exit.status, 'paid')
})

// ======================================================= 2. validate_address

test('2: RpcWallet.validateAddress needs the wallet to agree on validity, nettype and policy', async (t) => {
  const rpc = await fakeRpc({ validate_address: validateAnswer })
  t.after(rpc.close)
  const w = new RpcWallet({ url: rpc.url, user: '', pass: '' })
  if (NETWORK === 'stagenet') {
    assert.equal((await w.validateAddress(STD)).ok, true)
    assert.equal((await w.validateAddress(SUB)).kind, 'subaddress')
  }
  assert.match((await w.validateAddress(INTEGRATED)).reason, /integrated/)
  assert.match((await w.validateAddress(MAINNET_STD)).reason, /not a stagenet address|mainnet/)
  assert.match((await w.validateAddress('SIM-anything')).reason, /simulated/)
  // Structurally fine, but the wallet says no.
  const typo = PREFIX[0] + 'D'.repeat(94)
  assert.match((await w.validateAddress(typo)).reason, /not a valid Monero address/)
})

test('2: RpcWallet.transfer refuses a rejected destination before any transfer call, as a pre-flight refusal', async (t) => {
  const rpc = await fakeRpc({
    validate_address: validateAnswer,
    transfer: { tx_hash: 'ab'.repeat(32), fee: 1000 },
  })
  t.after(rpc.close)
  const w = new RpcWallet({ url: rpc.url, user: '', pass: '' })
  const err = await w.transfer({ address: INTEGRATED, amountAtomic: 5n }).catch((e) => e)
  assert.ok(err instanceof Error)
  assert.match(err.message, /destination address rejected/)
  assert.ok(PREFLIGHT_REFUSAL.test(err.message), 'classified as nothing-sent, so the outbox may retry safely')
  assert.equal(rpc.calls.filter((c) => c.method === 'transfer').length, 0, 'the wallet was never asked to send')
})

test('2: the outbox marks a payout to a rejected address refused (never uncertain) and sends nothing', async () => {
  const wallet = new SimWallet()
  wallet.validateAddress = async (a) => (a === 'SIM-bad' ? { ok: false, reason: 'blocked by test' } : { ok: true })
  const outbox = new Outbox(openDb(':memory:'), wallet)
  const r = await outbox.pay({ kind: 'exit', ref: 'x1', address: 'SIM-bad', amountAtomic: 10n })
  assert.equal(r.status, 'refused')
  assert.equal(wallet.sent.length, 0)
  assert.equal(outbox.status().needsReview, 0, 'nothing ambiguous: no money can have left')
})

test('2: a SimWallet refuses integrated addresses and keeps its SIM- addresses', async () => {
  const w = new SimWallet()
  assert.equal((await w.validateAddress('SIM-stagenet-anything')).ok, true)
  assert.equal(vetAddressShape(INTEGRATED).ok, false)
  assert.equal(vetAddressShape(INTEGRATED, { allowIntegrated: true }).ok, true)
  await assert.rejects(w.transfer({ address: INTEGRATED, amountAtomic: 1n }), /destination address rejected/)
  assert.equal(w.sent.length, 0)
})

test('2: orders and exits are refused at submission when the wallet rejects the address', async () => {
  const wallet = new SimWallet()
  wallet.validateAddress = async (a) => (a.includes('reject') ? { ok: false, reason: 'wrong nettype (test)' } : { ok: true })
  const { book, assetId } = await launch({ wallet })
  await assert.rejects(
    book.submitOrder(orderOp(assetId, { refundTo: 'SIM-reject-me' }).op),
    (err) => err.status === 400 && /refund address rejected: wrong nettype/.test(err.message),
  )
  const bought = await buy(book, wallet, assetId, 20_000_000_000n)
  await assert.rejects(
    book.submitExit(exitOp(assetId, bought, 'SIM-reject-payout')),
    (err) => err.status === 400 && /payout address rejected/.test(err.message),
  )
  assert.equal(book.notesOf(hex(bought.keys.pub))[0].spent, false, 'a refused exit spends nothing')
})

// ======================================================= 3. V2 leaves and chained roots

test('3: V1 leaves collide across field boundaries; V2 leaves do not', () => {
  const a = { assetId: 'aa', ownerPk: 'bb', rho: 'xy', units: '12' }
  const b = { assetId: 'aa', ownerPk: 'bb', rho: 'x', units: 'y12' }
  assert.equal(hex(leafHashV1(a)), hex(leafHashV1(b)), 'the ambiguity V2 fixes')
  assert.notEqual(hex(leafHashV2(a)), hex(leafHashV2(b)))
  assert.equal(hex(leafHash(a)), hex(leafHashV2(a)), 'new leaves are V2')
})

test('3: each root is signed with the root before it, and history verifies as a chain', async () => {
  const { book, wallet, assetId } = await launch()
  await buy(book, wallet, assetId, 20_000_000_000n)
  const r = book.receipts
  const first = r.publishRoot(1)
  await buy(book, wallet, assetId, 30_000_000_000n)
  const second = r.publishRoot(2)
  assert.equal(first.version, 2)
  assert.equal(second.prevRoot, first.root)
  assert.equal(r.verifyRootSignature(second), true)
  assert.equal(r.verifyRootSignature({ ...second, prevRoot: 'ff'.repeat(32) }), false, 'prevRoot is inside the signature')
  assert.equal(r.verifyHistory().ok, true)
  assert.equal(r.latestRoot().prevRoot, first.root)

  const proof = r.proofFor(r.outstandingNotes()[0].ownerPk, r.outstandingNotes()[0].rho)
  assert.equal(proof.leafVersion, 2)

  // Remove a root from the middle of history: the chain shows it.
  const third = r.publishRoot(3)
  book.db.prepare('DELETE FROM liability_roots WHERE root = ? AND height = 2').run(second.root)
  const broken = r.verifyHistory()
  assert.equal(broken.ok, false)
  assert.equal(broken.chainBreaks[0].root, third.root)
  assert.equal(verifyRootChain([first, third]).ok, false)
})

test('3: a V1 root published before the upgrade still verifies, and the first V2 root chains to it', () => {
  const db = openDb(':memory:')
  // A database from before V2: the table without its new columns.
  db.exec(`CREATE TABLE liability_roots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT NOT NULL, leaf_count INTEGER NOT NULL,
    total_units TEXT NOT NULL, height INTEGER NOT NULL, signature TEXT NOT NULL,
    operator_pk TEXT NOT NULL, created_at INTEGER NOT NULL)`)
  const key = (() => {
    const priv = privateKeyFromSeed(crypto.randomBytes(32))
    return { privateKey: priv, publicKey: rawPublicKey(crypto.createPublicKey(priv)) }
  })()
  const v1 = { root: 'ab'.repeat(32), leafCount: 3, totalUnits: 999n, height: 7 }
  const sig = crypto.sign(null, rootPayloadV1(v1), key.privateKey).toString('hex')
  db.prepare(
    'INSERT INTO liability_roots (root, leaf_count, total_units, height, signature, operator_pk, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(v1.root, 3, '999', 7, sig, hex(key.publicKey), Date.now())

  const r = new Receipts(db, key) // migrates the table in place
  const old = r.latestRoot()
  assert.equal(old.version, 1)
  assert.equal(r.verifyRootSignature(old), true, 'old roots verify with the payload they were signed with')
  assert.equal(r.verifyRootSignature({ ...old, totalUnits: 1000n }), false)

  const next = r.publishRoot(8)
  assert.equal(next.prevRoot, v1.root)
  assert.deepEqual(r.verifyHistory(), { ok: true, count: 2, badSignatures: [], chainBreaks: [] })
})

test('3: manifests carry their leaf version; V1 manifests still verify and the version cannot be stripped', () => {
  const key = (() => {
    const priv = privateKeyFromSeed(crypto.randomBytes(32))
    return { privateKey: priv, publicKey: rawPublicKey(crypto.createPublicKey(priv)) }
  })()
  const note = { assetId: 'a1'.repeat(32), ownerPk: 'b2'.repeat(32), rho: 'c3'.repeat(32), units: 100n }
  const market = { assetId: note.assetId, symbol: 'MAN', name: 'M', reserveAtomic: 1_000_000n, poolUnits: 0n, escrowAtomic: 0n }
  const base = { network: NETWORK, operatorPk: hex(key.publicKey), markets: [market], notes: [note], addresses: new Map([[`${note.ownerPk}:${note.rho}`, 'SIM-x']]) }

  const v2 = signManifest(buildManifest(base), key)
  assert.equal(v2.leafVersion, 2)
  assert.equal(v2.liabilityRoot, hex(buildTree([leafHashV2(note)]).root))
  assert.deepEqual(verifyManifest(v2).problems, [])

  const { leafVersion, signature, ...stripped } = v2
  void leafVersion
  void signature
  assert.equal(verifyManifest({ ...stripped, signature: v2.signature }).ok, false, 'dropping leafVersion breaks the signature')

  // A manifest exactly as V1 wrote it: no leafVersion, V1 leaf, V1 root.
  const unsigned = buildManifest(base)
  delete unsigned.leafVersion
  const leaf = hex(leafHashV1(note))
  unsigned.liabilityRoot = leaf
  unsigned.assets[0].payouts[0].leaf = leaf
  unsigned.assets[0].payouts[0].proof = []
  assert.deepEqual(verifyManifest(signManifest(unsigned, key)).problems, [])
})

// ======================================================= 4. fail-closed solvency

test('4: /api/solvency and /api/health return 503 when the wallet cannot be read', async (t) => {
  const { book, assetId } = await launch()
  const http = await serve(book)
  t.after(http.close)
  assert.equal((await http.get(`/api/solvency?asset=${assetId}`)).status, 200)

  book.wallet.info = async () => {
    throw new Error('connection refused')
  }
  const s = await http.get(`/api/solvency?asset=${assetId}`)
  assert.equal(s.status, 503)
  assert.match(s.body.error, /wallet balance cannot be read/)
  assert.equal(s.body.data, undefined, 'no number at all, reassuring or otherwise')
  assert.equal((await http.get('/api/solvency')).status, 503)
  assert.equal((await http.get('/api/health')).status, 503)
})

test('4: for a real wallet, an unreadable daemon is a 503 too', async (t) => {
  const { book } = await launch()
  const info = await book.wallet.info()
  book.wallet.info = async () => ({ ...info, simulated: false, mode: 'rpc' })
  book.daemon.tipHeight = async () => null
  const http = await serve(book)
  t.after(http.close)
  const s = await http.get('/api/solvency')
  assert.equal(s.status, 503)
  assert.match(s.body.error, /daemon cannot be read/)
})

test('4: a wallet short of liabilities reads solvent:false, freezes new orders, and exits keep working', async (t) => {
  const { book, wallet, assetId } = await launch()
  const bought = await buy(book, wallet, assetId, 50_000_000_000n)
  await book.tick()
  assert.equal(book.safety.lastSolvency.solvent, true)

  // Money leaves the wallet behind the book's back.
  const { balanceAtomic } = await wallet.info()
  wallet.sent.push({ address: 'SIM-thief', amount: balanceAtomic - 1n, txid: 'f'.repeat(64), height: wallet.blockHeight, at: Date.now() })

  const http = await serve(book)
  t.after(http.close)
  const s = await http.get(`/api/solvency?asset=${assetId}`)
  assert.equal(s.status, 200)
  assert.equal(s.body.data.solvent, false, 'reported loudly, even though the market reserve itself is intact')
  assert.equal(s.body.data.marketSolvent, true)
  assert.match(s.body.data.book.warning, /INSOLVENT/)
  assert.ok(BigInt(s.body.data.book.shortfallAtomic) > 0n)

  await book.tick()
  await assert.rejects(book.submitOrder(orderOp(assetId).op), (err) => err.status === 503 && /not taking new money/.test(err.message))
  await assert.rejects(book.createMarket({ name: 'Nope', symbol: 'NOPE' }), (err) => err.status === 503)
  const exit = await book.submitExit(exitOp(assetId, bought))
  assert.equal(exit.status, 'paid', 'exits are the holders\u2019 protection and stay open')
})

// ======================================================= 5. caps and kill switch

test('5: a deposit above the per-order cap fills up to the cap and the excess is returned', async () => {
  const { book, wallet, assetId, db } = await launch()
  const cap = 10_000_000_000n
  book.safety = new Safety(db, { maxOrderAtomic: cap, secondary: null })
  const paid = 25_000_000_000n
  const b = await buy(book, wallet, assetId, paid, { refundTo: 'SIM-capped' })
  assert.equal(b.result.status, 'filled')
  assert.ok(b.result.spentAtomic <= cap, 'no more than the cap bought anything')
  const change = wallet.sent.find((s) => s.address === 'SIM-capped')
  assert.ok(change, 'the excess was returned')
  assert.equal(change.amount, paid - b.result.spentAtomic)
})

test('5: the liabilities cap refuses new orders once reached', async () => {
  const { book, wallet, assetId, db } = await launch()
  await buy(book, wallet, assetId, 20_000_000_000n)
  const owed = book.liabilitiesAtomic()
  book.safety = new Safety(db, { maxLiabilitiesAtomic: owed, secondary: null })
  await assert.rejects(book.submitOrder(orderOp(assetId).op), (err) => err.status === 503 && /liabilities cap/.test(err.message))
  book.safety = new Safety(db, { maxLiabilitiesAtomic: owed + 1n, secondary: null })
  assert.ok((await book.submitOrder(orderOp(assetId).op)).orderId)
})

test('5: operator halt stops orders, deposits and market creation; exits and refunds keep working; resume reopens', async (t) => {
  const { book, wallet, assetId } = await launch()
  const bought = await buy(book, wallet, assetId, 20_000_000_000n)
  // An order placed before the halt whose money arrives during it.
  const pending = orderOp(assetId, { refundTo: 'SIM-pending' })
  const placed = await book.submitOrder(pending.op)

  assert.throws(() => assertActionShape({ action: 'halt', assetId, reason: 'kill switch', expiresMs: Date.now() + 1000 }), /assetId "\*"/)
  assert.throws(() => assertActionShape({ action: 'freeze', assetId: '*', reason: 'nope nope', expiresMs: Date.now() + 1000 }), /not an asset/)
  const halted = signedAction(book, { action: 'halt', assetId: '*', reason: 'incident drill' })
  assert.equal(halted.halt.halted, true)

  await assert.rejects(book.submitOrder(orderOp(assetId).op), (err) => err.status === 503 && /halted/.test(err.message))
  await assert.rejects(book.createMarket({ name: 'Halted', symbol: 'HALT' }), (err) => err.status === 503)

  wallet.pay(book.orderStatus(placed.orderId).addressIndex, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const held = (await book.settleOrders()).find((o) => o.orderId === placed.orderId)
  assert.equal(held.status, 'confirming')
  assert.equal(held.halted, true, 'held, not filled and not lost')

  // Refunds still go out: an under-minimum deposit placed before the halt.
  const tiny = orderOp(assetId, { refundTo: 'SIM-tiny' })
  signedAction(book, { action: 'resume', assetId: '*', reason: 'place one more order' })
  const tinyPlaced = await book.submitOrder(tiny.op)
  signedAction(book, { action: 'halt', assetId: '*', reason: 'halt again for the refund check' })
  wallet.pay(book.orderStatus(tinyPlaced.orderId).addressIndex, 600_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const refunded = (await book.settleOrders()).find((o) => o.orderId === tinyPlaced.orderId)
  assert.equal(refunded.status, 'refunded')

  const exit = await book.submitExit(exitOp(assetId, bought))
  assert.equal(exit.status, 'paid')

  const http = await serve(book)
  t.after(http.close)
  const health = (await http.get('/api/health')).body.data
  assert.equal(health.safety.halt.halted, true)
  assert.match(health.safety.newMoneyIn, /halted/)
  assert.equal(health.safety.moneyOut, 'open')
  assert.ok('maxOrderAtomic' in health.safety.caps)

  signedAction(book, { action: 'resume', assetId: '*', reason: 'drill over' })
  const filled = (await book.settleOrders()).find((o) => o.orderId === placed.orderId)
  assert.equal(filled.status, 'filled', 'the held deposit fills on resume')
})

test('5: XMRPAD_HALT in the environment cannot be lifted by an operator resume', async () => {
  const { book, db } = await launch()
  book.safety = new Safety(db, { haltEnv: true, secondary: null })
  const r = signedAction(book, { action: 'resume', assetId: '*', reason: 'try to lift env halt' })
  assert.equal(r.halt.halted, true)
  assert.equal(r.halt.source, 'env')
  assert.match(r.note, /XMRPAD_HALT=on/)
})

test('5: a halt refuses liquidity deposits', async () => {
  const wallet = new SimWallet()
  const { book, assetId } = await launch({ wallet, options: { modes: { venue: 'pool' }, seedAtomic: 2n * XMR } })
  assert.equal(book.market(assetId).graduated, true)
  signedAction(book, { action: 'halt', assetId: '*', reason: 'no deposits please' })
  const keys = keypair()
  const op = signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      lpRho: crypto.randomBytes(32),
      noteRho: null,
      noteValue: 0n,
      spendMarker: null,
      minShares: ANY_FLOOR,
      notAfterHeight: BigInt((await wallet.height()) + 100),
      refundTo: 'SIM-lp-refund',
    }),
    keys.priv,
  )
  await assert.rejects(book.submitLpAdd(op), (err) => err.status === 503 && /halted/.test(err.message))
})

// ======================================================= 6. exact money

test('6: JSON amounts above 2^53 round-trip exactly; the transfer body carries the exact integer', async (t) => {
  const big = 18_446_744_073_709_551_615n // uint64 max
  const parsed = parseJsonBig(`{"balance":${big},"small":5,"fee":1.5}`)
  assert.equal(parsed.balance, big)
  assert.equal(parsed.small, 5)
  assert.equal(parsed.fee, 1.5)
  assert.equal(stringifyJsonBig({ amount: big }), `{"amount":${big}}`)

  const amount = 9_007_199_254_740_993n // 2^53 + 1: Number() makes it ...992
  const rpc = await fakeRpc({
    validate_address: validateAnswer,
    transfer: { tx_hash: 'cd'.repeat(32), fee: 1 },
    get_balance: `{"balance":${big},"unlocked_balance":${amount}}`,
    get_height: { height: 10 },
    get_address: { address: STD },
  })
  t.after(rpc.close)
  const w = new RpcWallet({ url: rpc.url, user: '', pass: '' })
  if (NETWORK === 'stagenet') {
    await w.transfer({ address: STD, amountAtomic: amount })
    const raw = rpc.calls.find((c) => c.method === 'transfer').raw
    assert.match(raw, /"amount":9007199254740993\b/, 'not 9007199254740992')
  }
  const info = await w.info()
  assert.equal(info.balanceAtomic, big)
  assert.equal(info.unlockedAtomic, amount)
})

test('6: liabilities above 2^53 atomic are summed exactly instead of throwing', async () => {
  const { book, assetId } = await launch()
  const huge = 10_000_000_000_000_000_000n // 10 million XMR, far past 2^53
  book.db.prepare('UPDATE markets SET reserve_atomic = ? WHERE asset_id = ?').run(String(huge), assetId)
  assert.equal(book.liabilitiesAtomic() >= huge, true)
  assert.equal(book.liabilitiesAtomic() - huge < XMR, true)
})

test('6: the chart conversion splits whole XMR from the fraction', () => {
  assert.equal(atomicToXmr(1_500_000_000_000n), 1.5)
  assert.equal(atomicToXmr('2'), 2e-12)
  assert.equal(atomicToXmr(-3n * XMR), -3)
})
