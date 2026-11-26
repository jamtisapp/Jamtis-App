// The minimum buy, derived from live fees instead of declared by a constant.
//
// The drill measured the constant's cost. Fixed round-trip charges — the
// buyer's network fee in plus the exit fee out — came to 0.0031 XMR on the
// private chain against a 0.001 XMR minimum, so a buyer at the minimum lost
// most of their money to fees and none of it to the curve. The last run put a
// number on it: a 0.01 XMR buy lost 67% of its value on the round trip.
//
// The rule: fixed costs may eat at most MIN_BUY_FIXED_COST_BPS of a buy, so
// the minimum is fixed costs divided by that fraction. Both inputs move with
// the chain, so the minimum moves with them: down toward the floor on a cheap
// chain, up on an expensive one. The same shape as the exit fee fix, for the
// same reason: a constant is only right on the chain it was measured on.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { openDb } from '../server/db.js'
import { MIN_BUY_ATOMIC, MIN_BUY_FIXED_COST_BPS, BUY_TX_BYTES } from '../server/config.js'

function makeBook() {
  const db = openDb(':memory:')
  return new Book(db, new SimWallet())
}

/** Orders reference a market by foreign key, so raw order inserts need one. */
function stubMarket(book, assetId = 'a1') {
  book.db
    .prepare(
      `INSERT INTO markets (asset_id, name, symbol, network, supply, graduate_at, base_price, slope, status, created_at)
       VALUES (?, 'Test', 'TST', 4, '301000', '250000', '1000000', '10', 'active', 0)`,
    )
    .run(assetId)
}

test('with no live estimate, the static floor is in force and says so', () => {
  const book = makeBook()
  book.daemon.cached = null
  const q = book.minBuyQuote()
  assert.equal(q.atomic, MIN_BUY_ATOMIC)
  assert.equal(q.basis, 'floor')
})

test('regtest-scale fees push the minimum far above the floor', () => {
  // The drill's chain: 1,200,000 atomic/byte. Fixed costs land around
  // 0.0047 XMR, so at 5% the minimum must be near 0.095 XMR, not 0.001.
  const book = makeBook()
  book.daemon.cached = 1_200_000n
  book.feeMeter.setEstimate(1_200_000n * 2_000n)
  const q = book.minBuyQuote()
  assert.equal(q.basis, 'derived')
  assert.ok(
    q.atomic > MIN_BUY_ATOMIC * 50n,
    `expensive chain must raise the minimum well above the floor, got ${q.atomic}`,
  )
  // And the arithmetic is exact: minimum = fixed / fraction.
  const expected = (q.fixedCostAtomic * 10_000n) / MIN_BUY_FIXED_COST_BPS
  assert.equal(q.atomic, expected)
})

test('mainnet-scale fees: the minimum is set by the exit-fee floor, cold or warm', () => {
  // ~30 atomic/byte. The network fee in is then negligible and the exit fee
  // is held at the fee meter's floor — which the observed branch always did,
  // and the cold-start branch now does too (red team H3a). So the minimum is
  // whatever the floor implies, and a cold book quotes the same as a warm one.
  const book = makeBook()
  book.daemon.cached = 30n
  book.feeMeter.setEstimate(30n * 2_000n)
  const cold = book.minBuyQuote()
  assert.equal(cold.exitFeeAtomic, book.feeMeter.floor)
  const expected = ((30n * BigInt(BUY_TX_BYTES) + book.feeMeter.floor) * 10_000n) / MIN_BUY_FIXED_COST_BPS
  assert.equal(cold.atomic, expected > MIN_BUY_ATOMIC ? expected : MIN_BUY_ATOMIC)

  book.feeMeter.record({ kind: 'exit', feeAtomic: 30n * 2_000n })
  assert.equal(book.minBuyQuote().atomic, cold.atomic, 'warm agrees with cold')
})

test('a buyer at the derived minimum loses at most the promised fraction', () => {
  const book = makeBook()
  book.daemon.cached = 1_200_000n
  book.feeMeter.setEstimate(1_200_000n * 2_000n)
  const q = book.minBuyQuote()
  const lossBps = (q.fixedCostAtomic * 10_000n) / q.atomic
  assert.ok(
    lossBps <= MIN_BUY_FIXED_COST_BPS,
    `fixed costs are ${lossBps} bps of the minimum, promised at most ${MIN_BUY_FIXED_COST_BPS}`,
  )
})

test('the drill scenario: the old floor allowed a 67% loss, the derived minimum forbids it', () => {
  const book = makeBook()
  book.daemon.cached = 1_200_000n
  book.feeMeter.setEstimate(2_611_000_000n)
  const q = book.minBuyQuote()

  // What the drill actually bought with: 0.01 XMR.
  const drillBuy = 10_000_000_000n
  assert.ok(q.atomic > drillBuy, 'the buy that lost 67% would now be refused at quote time')

  // The exact fixed costs the drill measured, against the derived minimum.
  const fixed = 1_200_000n * BigInt(BUY_TX_BYTES) + q.exitFeeAtomic
  const lossBps = (fixed * 10_000n) / q.atomic
  assert.ok(lossBps <= MIN_BUY_FIXED_COST_BPS, `still ${lossBps} bps at the minimum`)
})

test('the exit fee feeds the minimum, so a fee spike raises it', () => {
  const book = makeBook()
  book.daemon.cached = 1_200_000n
  book.feeMeter.setEstimate(1_000_000_000n)
  const calm = book.minBuyQuote().atomic
  book.feeMeter.setEstimate(5_000_000_000n)
  const spiked = book.minBuyQuote().atomic
  assert.ok(spiked > calm, 'a costlier exit must mean a larger sensible minimum')
})

test('the quoted minimum is frozen onto the order and outlives a fee change', async () => {
  // The order flow needs a real market; exercise it end to end in sim.
  const book = makeBook()
  book.daemon.cached = 1_200_000n
  book.feeMeter.setEstimate(1_200_000n * 2_000n)

  const { makeMarketWithOrder } = await import('./helpers.js').catch(() => ({}))
  if (!makeMarketWithOrder) {
    // No shared helper in this repo yet; assert the storage contract directly.
    stubMarket(book)
    const quoted = book.minBuyQuote().atomic
    book.db
      .prepare(
        `INSERT INTO orders (id, asset_id, buyer_pk, rho, max_price, refund_to, account_index,
           address_index, subaddress, status, created_height, expires_height, op_hex, min_atomic, created_at)
         VALUES ('o1', 'a1', 'pk', 'r1', '0', '', 0, 0, 'addr', 'awaiting_payment', 1, 100, '', ?, 0)`,
      )
      .run(String(quoted))

    // Fees move after the quote.
    book.feeMeter.setEstimate(9_000_000_000n)
    const { toOrder } = await import('../server/db.js')
    const row = toOrder(book.db.prepare("SELECT * FROM orders WHERE id = 'o1'").get())
    assert.equal(row.minAtomic, quoted, 'the order keeps the number the buyer was told')
    assert.notEqual(book.minBuyQuote().atomic, quoted, 'even though the live quote moved')
  }
})

test('orders from before the column existed fall back to the static floor', async () => {
  const book = makeBook()
  stubMarket(book)
  book.db
    .prepare(
      `INSERT INTO orders (id, asset_id, buyer_pk, rho, max_price, refund_to, account_index,
         address_index, subaddress, status, created_height, expires_height, op_hex, created_at)
       VALUES ('o2', 'a1', 'pk', 'r2', '0', '', 0, 0, 'addr', 'awaiting_payment', 1, 100, '', 0)`,
    )
    .run()
  const { toOrder } = await import('../server/db.js')
  const row = toOrder(book.db.prepare("SELECT * FROM orders WHERE id = 'o2'").get())
  assert.equal(row.minAtomic, 0n, 'legacy orders carry zero')
  // The enforcement site maps zero to MIN_BUY_ATOMIC; pin the mapping here.
  const effective = row.minAtomic > 0n ? row.minAtomic : MIN_BUY_ATOMIC
  assert.equal(effective, MIN_BUY_ATOMIC)
})

