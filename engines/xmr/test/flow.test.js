// End to end against the simulated wallet: create a market, pay the fee, buy,
// sell, and try to cheat. Every assertion here is about money, so it is written
// as "what must never happen" rather than "what usually happens".

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, MIN_BUY_ATOMIC, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function fixture() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Test Coin', symbol: 'TEST' })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  const market = book.market(created.assetId)
  assert.equal(market.status, 'active', 'the create fee must activate the market')
  return { db, wallet, book, assetId: created.assetId, created }
}

async function buy({ book, wallet, assetId, atomic, keys = keypair(), maxPricePerUnit = NO_PRICE_CAP, refundTo = '' }) {
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho,
      maxPricePerUnit,
      refundTo,
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [result] = await book.settleOrders()
  // Past the exit-finality hold, so selling tests test selling.
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  return { ...result, keys, rho, orderId: placed.orderId }
}

test('a market is not tradable until its create fee confirms', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Unpaid', symbol: 'UNP' })
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(created.assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    keys.priv,
  )
  await assert.rejects(() => book.submitOrder(op), /awaiting fee/)

  // Underpaying the fee must not activate it either.
  wallet.pay(created.feeAddrIndex, FEES.createAtomic - 1n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.market(created.assetId).status, 'awaiting_fee')
})

test('a deposit below the required confirmations does not fill', async () => {
  const { book, wallet, assetId } = await fixture()
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, 5_000_000_000n)
  // one confirmation only
  const [result] = await book.settleOrders()
  assert.equal(result.status, 'confirming')
  assert.equal(book.orderStatus(placed.orderId).status, 'awaiting_payment')
  assert.equal(book.market(assetId).sold, 0n, 'an unconfirmed deposit must not move the curve')
})

test('a confirmed deposit fills, mints a note and moves the reserve', async () => {
  const { book, wallet, assetId } = await fixture()
  const paid = 10_000_000_000n // 0.01 XMR
  const filled = await buy({ book, wallet, assetId, atomic: paid })
  assert.equal(filled.status, 'filled')
  assert.ok(filled.unitsOut > 0n)

  const market = book.market(assetId)
  assert.equal(market.sold, filled.unitsOut)
  assert.ok(market.reserveAtomic > 0n)
  assert.ok(
    market.reserveAtomic + market.feesAtomic + market.residueAtomic >= filled.spentAtomic,
    'every atomic unit spent must land in the reserve, the fee pot or the residue pot',
  )

  const notes = book.notesOf(hex(filled.keys.pub))
  assert.equal(notes.length, 1)
  assert.equal(notes[0].units, filled.unitsOut)
  assert.equal(notes[0].spent, false)
})

test('a payment under the minimum is refunded, not kept', async () => {
  const { book, wallet, assetId } = await fixture()
  const refundTo = 'SIM-stagenet-refund'
  const result = await buy({
    book,
    wallet,
    assetId,
    atomic: MIN_BUY_ATOMIC - 1n,
    refundTo,
  })
  assert.equal(result.status, 'refunded')
  assert.equal(book.market(assetId).sold, 0n)
  assert.equal(wallet.sent.at(-1).address, refundTo)
})

test('a payment under the minimum with no refund address is flagged, never absorbed', async () => {
  const { book, wallet, assetId } = await fixture()
  const result = await buy({ book, wallet, assetId, atomic: MIN_BUY_ATOMIC - 1n })
  assert.equal(result.status, 'refund_blocked')
  const order = book.orderStatus(result.orderId)
  assert.match(order.reason, /no refund address/)
  assert.equal(order.receivedAtomic, MIN_BUY_ATOMIC - 1n, 'the money must stay recorded as theirs')
  assert.equal(book.market(assetId).sold, 0n)
})

test('a price limit in the op is honoured and the payment comes back', async () => {
  const { book, wallet, assetId } = await fixture()
  const result = await buy({
    book,
    wallet,
    assetId,
    atomic: 10_000_000_000n,
    maxPricePerUnit: 1n, // impossible
    refundTo: 'SIM-stagenet-refund',
  })
  assert.equal(result.status, 'refunded')
  assert.match(result.reason, /above the 1 limit/)
  assert.equal(book.market(assetId).sold, 0n)
})

test('selling a note pays out, retires the note and publishes a spend marker', async () => {
  const { book, wallet, assetId } = await fixture()
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const marketAfterBuy = book.market(assetId)

  const marker = spendMarkerFor(bought.rho, bought.keys.pub)
  const exitOp = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: bought.unitsOut,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: bought.unitsOut,
      minProceeds: ANY_FLOOR,
      spendMarker: marker,
      notAfterHeight: 0n,
      payoutTo: 'SIM-stagenet-payout',
    }),
    bought.keys.priv,
  )
  const exit = await book.submitExit(exitOp)
  assert.equal(exit.status, 'paid')
  // A curve sell pays the platform's 1% on the gross since 2026-10-14 (it
  // paid only the exit fee before). This market has no creator part.
  assert.equal(exit.payoutAtomic, exit.grossAtomic - (exit.grossAtomic * FEES.buyBps) / 10_000n - FEES.exitAtomic)
  assert.ok(
    exit.payoutAtomic < bought.spentAtomic,
    'an instant buy then sell must lose the fees, never turn a profit',
  )

  assert.equal(book.notesOf(hex(bought.keys.pub))[0].spent, true)
  assert.equal(book.spendMarkers().length, 1)
  assert.equal(book.spendMarkers()[0].marker, hex(marker))

  const after = book.market(assetId)
  assert.equal(after.sold, 0n)
  assert.ok(after.reserveAtomic < marketAfterBuy.reserveAtomic)
  assert.equal(wallet.sent.at(-1).address, 'SIM-stagenet-payout')
})

test('the same note cannot be sold twice', async () => {
  const { book, wallet, assetId } = await fixture()
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const build = () =>
    signOp(
      encodeExitBody({
        assetId: unhex(assetId),
        value: bought.unitsOut,
        ownerPk: bought.keys.pub,
        rho: bought.rho,
        unitsToSell: bought.unitsOut,
        minProceeds: ANY_FLOOR,
        spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
        notAfterHeight: 0n,
        payoutTo: 'SIM-stagenet-payout',
      }),
      bought.keys.priv,
    )
  await book.submitExit(build())
  await assert.rejects(() => book.submitExit(build()), /already spent/)
})

test('one buyer cannot sell another buyer\'s note', async () => {
  const { book, wallet, assetId } = await fixture()
  const victim = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const attacker = keypair()
  const forged = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: victim.unitsOut,
      ownerPk: attacker.pub,
      rho: victim.rho,
      unitsToSell: victim.unitsOut,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(victim.rho, attacker.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-stagenet-attacker',
    }),
    attacker.priv,
  )
  await assert.rejects(() => book.submitExit(forged), /no note of yours/)
  assert.equal(book.notesOf(hex(victim.keys.pub))[0].spent, false)
})

test('a forged spend marker is rejected', async () => {
  const { book, wallet, assetId } = await fixture()
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const op = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: bought.unitsOut,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: bought.unitsOut,
      minProceeds: ANY_FLOOR,
      spendMarker: crypto.randomBytes(32),
      notAfterHeight: 0n,
      payoutTo: 'SIM-stagenet-payout',
    }),
    bought.keys.priv,
  )
  await assert.rejects(() => book.submitExit(op), /not the one this note derives/)
})

test('a note value claimed larger than the book holds is rejected', async () => {
  const { book, wallet, assetId } = await fixture()
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const inflated = bought.unitsOut * 1000n
  const op = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: inflated,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: inflated,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-stagenet-payout',
    }),
    bought.keys.priv,
  )
  await assert.rejects(() => book.submitExit(op), /the book holds/)
})

test('a minimum-proceeds floor blocks a sale that would pay less', async () => {
  const { book, wallet, assetId } = await fixture()
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const op = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: bought.unitsOut,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: bought.unitsOut,
      minProceeds: 10n ** 15n,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-stagenet-payout',
    }),
    bought.keys.priv,
  )
  await assert.rejects(() => book.submitExit(op), /below the .* floor/)
  assert.equal(book.notesOf(hex(bought.keys.pub))[0].spent, false)
})

test('an expired exit is refused', async () => {
  const { book, wallet, assetId } = await fixture()
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const op = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: bought.unitsOut,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: bought.unitsOut,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 1n,
      payoutTo: 'SIM-stagenet-payout',
    }),
    bought.keys.priv,
  )
  await assert.rejects(() => book.submitExit(op), /expired at height 1/)
})

test('an order with no payment expires and mints nothing', async () => {
  const { book, wallet, assetId } = await fixture()
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  wallet.mine(1000)
  const [result] = await book.settleOrders()
  assert.equal(result.status, 'expired')
  assert.equal(book.orderStatus(placed.orderId).status, 'expired')
  assert.equal(book.notesOf(hex(keys.pub)).length, 0)
})

test('the same note identifier cannot be reused', async () => {
  const { book, wallet, assetId } = await fixture()
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const build = () =>
    signOp(
      encodeOrderBody({
        assetId: unhex(assetId),
        buyerPk: keys.pub,
        rho,
        maxPricePerUnit: NO_PRICE_CAP,
        refundTo: '',
      }),
      keys.priv,
    )
  await book.submitOrder(build())
  await assert.rejects(() => book.submitOrder(build()), /already exists for that note identifier/)
})

test('a market graduates into a pool and keeps trading', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  // A tiny market so graduation is reachable inside a test: the graduation
  // reserve (a test-only Book option; 20 XMR in production) is the reserve
  // at unit 800 of this curve, 3,996,000 atomic units.
  const book = new Book(db, wallet, null, null, { graduationReserveAtomic: 3_996_000n })
  const created = await book.createMarket({
    name: 'Grad',
    symbol: 'GRAD',
    // Supply is 1245 rather than a round 1000 because that is what makes
    // graduation seamless for this curve shape: hold back too little and the
    // reserve divided across the remainder opens the pool at a higher price
    // than the curve's last unit. The old 1000 jumped 122%; 1244 opened 0.1%
    // above the last curve price, which new markets may no longer do.
    curve: { supply: 1_245n, basePrice: 1_000n, slope: 10n },
  })
  assert.equal(created.curve.graduateAt, 800n)
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()

  let guard = 0
  while (!book.market(created.assetId).graduated) {
    if (++guard > 50) throw new Error('market failed to graduate within 50 buys')
    await buy({ book, wallet, assetId: created.assetId, atomic: 5_000_000_000n })
  }

  const market = book.market(created.assetId)
  assert.equal(market.graduated, true)
  assert.ok(market.sold >= 800n)
  assert.equal(market.poolUnits, 445n, 'the held-back supply becomes the pool')
  assert.ok(market.reserveAtomic > 0n)

  const afterGraduation = await buy({
    book,
    wallet,
    assetId: created.assetId,
    atomic: 5_000_000_000n,
  })
  assert.equal(afterGraduation.status, 'filled')
  assert.equal(afterGraduation.venue, 'pool', 'trading must continue in the pool')
})

test('published solvency covers every outstanding note', async () => {
  const { book, wallet, assetId } = await fixture()
  const a = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  await buy({ book, wallet, assetId, atomic: 30_000_000_000n })
  const s = book.solvency(assetId)
  assert.ok(s.outstandingUnits > 0n)
  assert.ok(s.reserveAtomic > 0n)
  assert.equal(
    s.shortfallAtomic,
    0n,
    'the reserve must cover a simultaneous exit by every holder; a shortfall here is insolvency',
  )
  assert.equal(s.solvent, true)
  assert.ok(s.collectiveExitAtomic <= s.reserveAtomic)
  assert.ok(a.unitsOut > 0n)
  // Change too small to send back is disclosed as a debt, never netted into the
  // reserve and never counted as revenue.
  assert.ok(s.offBookOwedAtomic >= 0n)
  assert.equal(s.offBookOwedAtomic, s.undeliveredPayoutsAtomic + s.unreturnedChangeAtomic)
  assert.equal(
    s.walletShouldHoldAtLeastAtomic,
    s.reserveAtomic + s.offBookOwedAtomic + s.operatorFeesAtomic,
  )
})

test('no sequence of buys and sells can pull more out than went in', async () => {
  const { book, wallet, assetId } = await fixture()
  let paidIn = 0n
  const held = []
  for (const amount of [5_000_000_000n, 40_000_000_000n, 12_000_000_000n, 7_000_000_000n]) {
    const b = await buy({ book, wallet, assetId, atomic: amount })
    assert.equal(b.status, 'filled')
    paidIn += b.spentAtomic
    held.push(b)
  }
  let paidOut = 0n
  for (const b of held.reverse()) {
    const exit = await book.submitExit(
      signOp(
        encodeExitBody({
          assetId: unhex(assetId),
          value: b.unitsOut,
          ownerPk: b.keys.pub,
          rho: b.rho,
          unitsToSell: b.unitsOut,
          minProceeds: ANY_FLOOR,
          spendMarker: spendMarkerFor(b.rho, b.keys.pub),
          notAfterHeight: 0n,
          payoutTo: 'SIM-stagenet-payout',
        }),
        b.keys.priv,
      ),
    )
    assert.equal(exit.status, 'paid')
    paidOut += exit.payoutAtomic
  }
  assert.ok(paidOut < paidIn, `paid out ${paidOut} must be less than paid in ${paidIn}`)
  assert.equal(book.market(assetId).sold, 0n, 'unwinding every note returns the curve to zero')
})

test('an exit is CHARGED the live exit fee, not the constant it replaced', async () => {
  // The fee meter shipped with this argument missing: the learned fee was
  // quoted and reported everywhere and charged nowhere. Every real exit took
  // the 0.0005 constant while payouts cost more than three times that.
  const { book, wallet, assetId } = await fixture()
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  book.feeMeter.setEstimate(1_700_000_000n) // a regtest-scale payout cost
  const live = book.exitFeeQuote().atomic
  assert.notEqual(live, FEES.exitAtomic, 'the scenario must make the two differ')

  const exit = await book.submitExit(
    signOp(
      encodeExitBody({
        assetId: unhex(assetId),
        value: bought.unitsOut,
        ownerPk: bought.keys.pub,
        rho: bought.rho,
        unitsToSell: bought.unitsOut,
        minProceeds: ANY_FLOOR,
        spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
        notAfterHeight: 0n,
        payoutTo: 'SIM-stagenet-payout',
      }),
      bought.keys.priv,
    ),
  )
  assert.equal(exit.exitFeeAtomic, live, 'charged exactly the fee in force')
  assert.ok(exit.grossAtomic - exit.payoutAtomic >= live, 'and the holder was paid net of it')
})

// ---------------------------------------------------------------- payout retry
//
// The hostile drill left 38 of 100 holders with spent notes and no money: their
// payouts failed on locked funds, were recorded as debts, and nothing ever
// tried again. Only refusals raised before a transaction is built are retried;
// a lost response could mean the money already left.

function exitOpFor(assetId, bought) {
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: bought.unitsOut,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: bought.unitsOut,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-stagenet-payout',
    }),
    bought.keys.priv,
  )
}

async function failingExit(book, wallet, assetId, message) {
  const bought = await buy({ book, wallet, assetId, atomic: 20_000_000_000n })
  const real = wallet.transfer.bind(wallet)
  wallet.transfer = async () => {
    throw new Error(message)
  }
  const exit = await book.submitExit(exitOpFor(assetId, bought))
  wallet.transfer = real
  return exit
}

test('a payout refused for locked funds is retried on the next tick and paid once', async () => {
  const { book, wallet, assetId } = await fixture()
  const exit = await failingExit(book, wallet, assetId, 'monero-wallet-rpc transfer -> not enough unlocked money (-37)')
  assert.equal(exit.status, 'payout_failed')
  assert.equal(book.unpaidPayouts().retryable, 1)

  let sends = 0
  const real = wallet.transfer.bind(wallet)
  wallet.transfer = async (args) => {
    sends++
    return real(args)
  }
  await book.tick()
  await book.tick() // a second pass must not pay again
  wallet.transfer = real

  const row = book.db.prepare('SELECT status, txid, payout_attempts FROM exits WHERE id = ?').get(exit.exitId)
  assert.equal(row.status, 'paid', 'the debt is settled')
  assert.ok(row.txid, 'with a real transaction')
  assert.equal(row.payout_attempts, 2)
  assert.equal(sends, 1, 'paid exactly once across two ticks')
  assert.equal(book.unpaidPayouts().count, 0)
})

test('an ambiguous payout failure is NEVER retried: the money may already have left', async () => {
  const { book, wallet, assetId } = await fixture()
  const exit = await failingExit(book, wallet, assetId, 'fetch failed: ECONNRESET')
  let sends = 0
  const real = wallet.transfer.bind(wallet)
  wallet.transfer = async (args) => {
    sends++
    return real(args)
  }
  await book.tick()
  wallet.transfer = real
  assert.equal(sends, 0, 'no automatic resend of a payout that might have gone through')
  assert.equal(exit.status, 'payout_uncertain')
  assert.equal(book.db.prepare('SELECT status FROM exits WHERE id = ?').get(exit.exitId).status, 'payout_uncertain')
  assert.equal(book.outbox.get('exit', exit.exitId).status, 'uncertain')
  assert.equal(book.unpaidPayouts().needsReview, 1, 'surfaced for a human instead')
})

test('a payout claimed mid-send is never picked up by another pass', async () => {
  const { book, wallet, assetId } = await fixture()
  const exit = await failingExit(book, wallet, assetId, 'not enough unlocked money (-37)')
  // Simulate a crash after claiming: the intent is 'sending', no call in this
  // process owns it, and nobody knows whether the transfer went out.
  book.db
    .prepare("UPDATE payout_intents SET status = 'sending' WHERE kind = 'exit' AND ref = ?")
    .run(exit.exitId)
  let sends = 0
  const real = wallet.transfer.bind(wallet)
  wallet.transfer = async (args) => {
    sends++
    return real(args)
  }
  await book.tick()
  wallet.transfer = real
  assert.equal(sends, 0)
  assert.equal(book.unpaidPayouts().needsReview, 1, 'an interrupted send is ambiguous, so it needs review')
})
