// Proof of reserves: the wallet's reserve proof, the message it signs, the
// ten-minute cache, and the rule that a wallet which cannot sign produces a
// 503 and never a stand-in proof.

import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import {
  RESERVE_MESSAGE_PREFIX,
  RESERVE_PROOF_TTL_MS,
  ReserveReporter,
  ReservesUnavailable,
  reserveMessage,
} from '../server/reserves.js'

function fixture() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  return { db, wallet, book }
}

/** A clock the test moves by hand. */
function clock(start = 1_700_000_000_000) {
  let t = start
  const now = () => t
  now.advance = (ms) => (t += ms)
  return now
}

test('SimWallet.reserveProof returns a labelled placeholder, never something that looks real', async () => {
  const proof = await new SimWallet().reserveProof({ message: 'anything' })
  assert.deepEqual(proof, { signature: 'SIM-not-a-real-proof', simulated: true })
})

test('the signed message names network, height and liability root, with no whitespace', () => {
  const message = reserveMessage({
    network: 'stagenet',
    height: 1_234_567,
    liabilityRoot: { root: 'ab'.repeat(32), height: 1_234_500, leafCount: 7 },
    liabilitiesAtomic: 42n,
    generatedAt: 0,
  })
  assert.ok(message.startsWith(RESERVE_MESSAGE_PREFIX))
  assert.match(message, /network=stagenet/)
  assert.match(message, /;height=1234567;/)
  assert.match(message, new RegExp(`liability_root=${'ab'.repeat(32)}`))
  assert.match(message, /liability_leaves=7/)
  assert.match(message, /liabilities_atomic=42/)
  // monero-wallet-cli splits its arguments on spaces.
  assert.doesNotMatch(message, /\s/)

  const empty = reserveMessage({ network: 'stagenet', height: 1, liabilityRoot: null, liabilitiesAtomic: 0n, generatedAt: 0 })
  assert.match(empty, /liability_root=none/)
})

test('a report carries the address, proof, liabilities, balance, height, root and verify steps', async () => {
  const { wallet, book } = fixture()
  const root = book.receipts.publishRoot(await wallet.height())
  const now = clock()
  const report = await new ReserveReporter({ now }).report({ wallet, book })

  const info = await wallet.info()
  assert.equal(report.address, info.primaryAddress)
  assert.equal(report.height, info.height)
  assert.equal(report.signature, 'SIM-not-a-real-proof')
  assert.equal(report.simulated, true)
  assert.equal(report.liabilitiesAtomic, book.liabilitiesAtomic())
  assert.equal(report.balanceAtomic, info.balanceAtomic)
  assert.equal(report.covered, report.balanceAtomic >= report.liabilitiesAtomic)
  assert.equal(report.liabilityRoot.root, root.root)
  assert.equal(report.liabilityRoot.signatureValid, true)
  assert.match(report.message, new RegExp(`height=${info.height}`))
  assert.match(report.message, new RegExp(`liability_root=${root.root}`))
  assert.equal(report.verify.rpc.method, 'check_reserve_proof')
  assert.deepEqual(Object.keys(report.verify.rpc.request.params), ['address', 'message', 'signature'])
  assert.ok(report.verify.cli.some((s) => s.includes('check_reserve_proof')))
  assert.ok(report.caveats.length > 0)
  assert.equal(report.expiresAt - report.generatedAt, RESERVE_PROOF_TTL_MS)
  assert.equal(report.cached, false)
})

test('a report with no published root says so instead of inventing one', async () => {
  const { wallet, book } = fixture()
  const report = await new ReserveReporter().report({ wallet, book })
  assert.equal(report.liabilityRoot, null)
  assert.match(report.message, /liability_root=none/)
})

test('the proof is cached for ten minutes, then signed again', async () => {
  const { wallet, book } = fixture()
  let calls = 0
  const original = wallet.reserveProof.bind(wallet)
  wallet.reserveProof = async (args) => {
    calls++
    return original(args)
  }
  const now = clock()
  const reporter = new ReserveReporter({ now })

  const first = await reporter.report({ wallet, book })
  now.advance(RESERVE_PROOF_TTL_MS - 1)
  wallet.mine(5)
  const second = await reporter.report({ wallet, book })
  assert.equal(calls, 1)
  assert.equal(second.cached, true)
  assert.equal(second.message, first.message, 'a cached report is one consistent snapshot')

  now.advance(1)
  const third = await reporter.report({ wallet, book })
  assert.equal(calls, 2)
  assert.equal(third.cached, false)
  assert.equal(third.height, first.height + 5)
})

test('a cached proof is re-signed as soon as the money it covers moves', async () => {
  // Found on the stagenet guardrail dry run: exits inside the ten-minute window
  // spent the very outputs the cached proof named, so check_reserve_proof said
  // good=true with spent equal to total, "proving" nothing was held while the
  // wallet held 0.002076.
  const { wallet, book } = fixture()
  let calls = 0
  const original = wallet.reserveProof.bind(wallet)
  wallet.reserveProof = async (args) => {
    calls++
    return original(args)
  }
  const now = clock()
  const reporter = new ReserveReporter({ now })
  const first = await reporter.report({ wallet, book })

  now.advance(60_000)
  const same = await reporter.report({ wallet, book })
  assert.equal(calls, 1, 'nothing moved: the cached proof stands')
  assert.equal(same.cached, true)

  wallet.pay(0, 7_000_000_000n)
  wallet.mine(1)
  const moved = await reporter.report({ wallet, book })
  assert.equal(calls, 2, 'the balance changed: signed again inside the ten minutes')
  assert.equal(moved.cached, false)
  assert.notEqual(moved.balanceAtomic, first.balanceAtomic)

  book.receipts.publishRoot(await wallet.height())
  const rooted = await reporter.report({ wallet, book })
  assert.equal(calls, 3, 'a newly published liability root is signed again too')
  assert.equal(rooted.liabilityRoot.root, book.receipts.latestRoot().root)
})

test('no proof is published while the book has payouts waiting to confirm', async () => {
  // Found on the stagenet guardrail dry run: with three exits/refunds in the
  // mempool, the wallet's money sat in their change, which no reserve proof can
  // name until it confirms. The proof that went out verified (good=true) yet
  // proved 0 held beside covered=true. Fail closed instead, saying why.
  const { wallet, book } = fixture()
  let pending = [{ txid: 'aa'.repeat(32), amount: 1n, feeAtomic: 1n, height: 0, destinations: [], pending: true }]
  wallet.outgoingTransfers = async () => pending
  let signed = 0
  const original = wallet.reserveProof.bind(wallet)
  wallet.reserveProof = async (args) => {
    signed++
    return original(args)
  }
  const now = clock()
  const reporter = new ReserveReporter({ now, failureTtlMs: 30_000 })
  await assert.rejects(reporter.report({ wallet, book }), (err) => err instanceof ReservesUnavailable && err.status === 503 && /1 payout.*waiting to confirm/.test(err.message))
  assert.equal(signed, 0, 'nothing is signed while change is unprovable')

  pending = []
  now.advance(30_000)
  const report = await reporter.report({ wallet, book })
  assert.equal(signed, 1, 'once the payouts confirm, the proof is signed')
  assert.equal(report.cached, false)
})

test('concurrent readers share one wallet call', async () => {
  const { wallet, book } = fixture()
  let calls = 0
  wallet.reserveProof = async () => {
    calls++
    await new Promise((r) => setTimeout(r, 10))
    return { signature: 'SIM-not-a-real-proof', simulated: true }
  }
  const reporter = new ReserveReporter()
  const all = await Promise.all([1, 2, 3, 4].map(() => reporter.report({ wallet, book })))
  assert.equal(calls, 1)
  assert.equal(new Set(all.map((r) => r.message)).size, 1)
})

test('fails closed: a wallet that cannot sign is a 503 with the reason, not a fake proof', async () => {
  const { wallet, book } = fixture()
  wallet.reserveProof = async () => {
    throw new Error('monero-wallet-rpc get_reserve_proof -> wallet is watch-only (-29)')
  }
  const now = clock()
  const reporter = new ReserveReporter({ now, failureTtlMs: 30_000 })
  await assert.rejects(
    reporter.report({ wallet, book }),
    (err) => err instanceof ReservesUnavailable && err.status === 503 && /watch-only/.test(err.message),
  )

  // The failure is remembered briefly, so a broken wallet is not hammered...
  let calls = 0
  wallet.reserveProof = async () => {
    calls++
    return { signature: 'SIM-not-a-real-proof', simulated: true }
  }
  await assert.rejects(reporter.report({ wallet, book }), ReservesUnavailable)
  assert.equal(calls, 0)
  // ...and retried once that window passes.
  now.advance(30_000)
  const ok = await reporter.report({ wallet, book })
  assert.equal(calls, 1)
  assert.equal(ok.signature, 'SIM-not-a-real-proof')
})

test('fails closed when the wallet cannot be read at all', async () => {
  const { wallet, book } = fixture()
  wallet.info = async () => {
    throw new Error('monero-wallet-rpc get_height -> ECONNREFUSED')
  }
  await assert.rejects(new ReserveReporter().report({ wallet, book }), (err) => err.status === 503 && /ECONNREFUSED/.test(err.message))
})

test('fails closed on an empty signature, or a simulated one from a wallet claiming to be real', async () => {
  const { wallet, book } = fixture()
  wallet.reserveProof = async () => ({ signature: '' })
  await assert.rejects(new ReserveReporter().report({ wallet, book }), ReservesUnavailable)

  const real = fixture()
  const realInfo = real.wallet.info.bind(real.wallet)
  real.wallet.info = async () => ({ ...(await realInfo()), simulated: false })
  real.wallet.reserveProof = async () => ({ signature: 'SIM-not-a-real-proof' })
  await assert.rejects(new ReserveReporter().report({ wallet: real.wallet, book: real.book }), /simulated proof/)
})

test('a wallet backend without reserveProof is refused rather than guessed at', async () => {
  const { book } = fixture()
  const wallet = { info: async () => ({ primaryAddress: 'x', network: 'stagenet', height: 1 }) }
  await assert.rejects(new ReserveReporter().report({ wallet, book }), /cannot produce reserve proofs/)
})

test('GET /api/reserves serves the report, and a 503 when the wallet cannot sign', async () => {
  const { createServer } = await import('../server/index.js')
  const ok = fixture()
  const broken = fixture()
  broken.wallet.reserveProof = async () => {
    throw new Error('monero-wallet-rpc get_reserve_proof -> HTTP 500')
  }
  const servers = [createServer(ok), createServer(broken)]
  await Promise.all(servers.map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))))
  try {
    const [good, bad] = await Promise.all(
      servers.map((s) => fetch(`http://127.0.0.1:${s.address().port}/api/reserves`)),
    )
    assert.equal(good.status, 200)
    const body = await good.json()
    assert.equal(body.success, true)
    assert.equal(body.data.address, (await ok.wallet.info()).primaryAddress)
    assert.equal(body.data.signature, 'SIM-not-a-real-proof')
    assert.equal(typeof body.data.liabilitiesAtomic, 'string', 'BigInt goes out as a string')

    assert.equal(bad.status, 503)
    const err = await bad.json()
    assert.equal(err.success, false)
    assert.match(err.error, /did not sign a reserve proof/)
    assert.doesNotMatch(err.error, /HTTP 500|monero-wallet-rpc/, 'the wallet RPC detail stays in the server log')
    assert.match(err.requestId, /^[0-9a-f]+$/)
    assert.equal(err.data, undefined, 'no proof of any kind on failure')
  } finally {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
  }
})
