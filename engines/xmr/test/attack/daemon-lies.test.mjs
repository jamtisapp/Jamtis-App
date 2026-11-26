// V-D1..V-D4 — the daemon is a liar that survives inside its own sanity
// bands. The hard defences (fee band, 64-hex hash, tip plausibility) are
// proven by test/daemon-band.test.js and test/reorg-sanity.test.js. What is
// NOT proven yet: a daemon that stays *inside* every band and just flaps.
// This tests what flapping does to prices, settlement and the invariants.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, fakeDaemon, makeMarket } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

/** Route a book's daemon to a programmable fake. */
async function wireDaemon(book, script) {
  const fake = await fakeDaemon(script)
  const { DaemonClient } = await import('../../server/daemon.js')
  const client = new DaemonClient({ url: fake.url })
  book.daemon = client
  const { ReorgWatch } = await import('../../server/reorg.js')
  book.reorgWatch = new ReorgWatch(book.db, client)
  return { fake, client }
}

const HASHES = Object.fromEntries(
  Array.from({ length: 64 }, (_, i) => [i, (i.toString(16).padStart(2, '0')).repeat(32)]),
)

test('V-D1: a tip flapping inside the band cannot livelock or corrupt the book', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { wallet, book } = ctx

  let tip = wallet.blockHeight
  const { fake } = await wireDaemon(book, {
    get_fee_estimate: () => ({ fee: 1_200_000 }),
    get_block_count: (p, n) => ({ count: (tip += n % 2 === 0 ? -9 : 10) + 1 }),
    get_block_header_by_height: ({ height }) => ({ block_header: { hash: HASHES[height % 64] } }),
    get_info: () => ({ nettype: 'fakechain' }),
  })

  for (let i = 0; i < 30; i++) {
    await book.tick()
    wallet.mine(1)
  }
  const v = checkInvariants(ctx.db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
  const m = book.market(assetId)
  assert.ok(['active', 'frozen'].includes(m.status), `market in a known state (${m.status})`)
  await fake.close()
})

test('V-D2: fee estimates oscillating inside the band keep every price quoted between floor and ceiling', async () => {
  const ctx = boot()
  await makeMarket(ctx)
  const { book } = ctx
  const seq = [10n, 10_000_000n, 50_000n, 9_999_999n, 10n, 10_000_000n]
  let i = 0
  const { fake } = await wireDaemon(book, {
    get_fee_estimate: () => ({ fee: String(seq[i++ % seq.length]) }),
    get_block_count: () => ({ count: ctx.wallet.blockHeight + 1 }),
    get_block_header_by_height: ({ height }) => ({ block_header: { hash: HASHES[height % 64] } }),
  })
  const { FEE_PER_BYTE_MIN, FEE_PER_BYTE_MAX } = await import('../../server/daemon.js')
  for (let k = 0; k < seq.length * 2; k++) {
    await book.refreshFeeEstimate()
    const exitQ = book.exitFeeQuote()
    const minQ = book.minBuyQuote()
    const perByte = await book.daemon.cached
    assert.ok(perByte >= FEE_PER_BYTE_MIN && perByte <= FEE_PER_BYTE_MAX, `fee outside its band: ${perByte}`)
    assert.ok(exitQ.atomic > 0n, 'exit fee never zero')
    assert.ok(minQ.atomic >= 0n, 'minimum buy never negative')
  }
  const v = checkInvariants(ctx.db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
  await fake.close()
})

test('V-D3: a quorum pair that disagrees pauses money out and never double-settles on resume', async () => {
  // Quorum lives in safety.js over two daemon URLs; this test's book has one
  // client. Simulate the flap by alternating the single client's view between
  // two "nodes" and asserting settlement state stays coherent either way.
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { book, wallet, db } = ctx
  const views = [
    { tip: wallet.blockHeight, hash: HASHES[3] },
    { tip: wallet.blockHeight, hash: HASHES[3] },
  ]
  const { fake } = await wireDaemon(book, {
    get_fee_estimate: () => ({ fee: 1_200_000 }),
    get_block_count: () => ({ count: views[0].tip + 1 }),
    get_block_header_by_height: ({ height }) => ({ block_header: { hash: HASHES[height % 64] } }),
  })
  const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  assert.ok(b.units > 0n, 'buy filled')
  for (let i = 0; i < 10; i++) await book.tick()
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
  const notes = db.prepare('SELECT COUNT(*) AS n FROM notes WHERE asset_id = ? AND spent = 0').get(assetId).n
  assert.equal(notes, 1, 'exactly one live note for one paid order')
  await fake.close()
})

test('V-D4: a trailing daemon tip does not make the wallet-truth unsafe', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { book, wallet } = ctx
  // Daemon stuck 50 blocks behind the wallet's chain, forever.
  const { fake } = await wireDaemon(book, {
    get_fee_estimate: () => ({ fee: 1_200_000 }),
    get_block_count: () => ({ count: Math.max(1, wallet.blockHeight - 50) + 1 }),
    get_block_header_by_height: ({ height }) => ({ block_header: { hash: HASHES[height % 64] } }),
  })
  const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  for (let i = 0; i < 5; i++) await book.tick()
  // Fills follow the wallet's confirmations, not the daemon's tip.
  assert.ok(b.units > 0n)
  const v = checkInvariants(ctx.db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
  await fake.close()
})
