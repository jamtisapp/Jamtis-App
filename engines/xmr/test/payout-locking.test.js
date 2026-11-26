// Payout throughput under Monero's 10-block output lock (docs/payouts.md).
//
// Every output a wallet receives, change from its own sends included, is
// spendable only 10 blocks after it was mined. A hot wallet holding a few
// large outputs can therefore make only that many payouts per 10 blocks, and
// a burst of exits stalls behind "not enough unlocked money (-37)" with the
// balance plainly there. These tests run the sim wallet with locking on and
// show the stall as the book behaved before, then the two fixes: splitting
// the hot float into payout-sized outputs, and batching same-tick payouts
// into one multi-destination transaction. Never at the cost of paying anyone
// twice or of the books not adding up.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { Outbox } from '../server/outbox.js'
import { SimWallet } from '../server/wallet.js'
import { PAYOUT_KINDS } from '../server/feemeter.js'
import { encodeExitBody, encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const SPLIT_SIZE = 100_000_000_000n // 0.1 XMR: above every payout in these tests
const BUY = 20_000_000_000n // 0.02 XMR
const FLOAT = 5_000_000_000_000n // the operator's own working money in the hot wallet

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

const lockingWallet = () => new SimWallet({ locking: true, feeAtomic: 30_000_000n, feePerOutputAtomic: 2_000_000n })

async function fixture({ db = openDb(':memory:'), wallet = lockingWallet(), batch = false, target = 0 } = {}) {
  const book = new Book(db, wallet, null, null, {
    batchPayouts: batch,
    hotFloat: { target, outputAtomic: SPLIT_SIZE },
  })
  const created = await book.createMarket({ name: 'Lock Coin', symbol: `LK${crypto.randomBytes(2).toString('hex').toUpperCase()}` })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  // The create fee alone is now bigger than a split output, so hold the
  // hot-float job off for this first tick; the test decides when it runs.
  book.hotFloat.target = 0
  await book.tick()
  book.hotFloat.target = target
  // The operator's float: surplus over what the book owes, as on a real
  // book, so a split has big outputs to cut and a fee to come out of. Paid
  // after the first tick so no split runs before the test shapes the wallet.
  const float = await wallet.createSubaddress('operator-float')
  wallet.pay(float.addressIndex, FLOAT)
  return { db, wallet, book, assetId: created.assetId }
}

/** n holders, each with a final note worth one buy. Settled without ticking,
 *  so the hot-float job has not run yet. */
async function holders(book, wallet, assetId, n) {
  const placed = []
  for (let i = 0; i < n; i++) {
    const keys = keypair()
    const rho = crypto.randomBytes(32)
    const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-refund' }), keys.priv)
    const { orderId } = await book.submitOrder(op)
    wallet.pay(book.orderStatus(orderId).addressIndex, BUY)
    placed.push({ keys, rho, orderId })
  }
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const filled = new Map((await book.settleOrders()).map((f) => [f.orderId, f]))
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  return placed.map((p, i) => ({ ...p, units: filled.get(p.orderId).unitsOut, payoutTo: `SIM-payout-${i}` }))
}

const exitOp = (assetId, h) =>
  signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: h.units,
      ownerPk: h.keys.pub,
      rho: h.rho,
      unitsToSell: h.units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(h.rho, h.keys.pub),
      notAfterHeight: 0n,
      payoutTo: h.payoutTo,
    }),
    h.keys.priv,
  )

const paidCount = (book) => book.db.prepare("SELECT COUNT(*) AS n FROM exits WHERE status = 'paid'").get().n

/** 60 exits inside 2 blocks, then one tick per block until all are paid or
 *  `maxBlocks` pass. Returns blocks taken (null if not done) and paid count. */
async function runBurst(book, wallet, assetId, hs, maxBlocks) {
  const exits = []
  const half = Math.ceil(hs.length / 2)
  for (const h of hs.slice(0, half)) exits.push(await book.submitExit(exitOp(assetId, h)))
  wallet.mine(1)
  await book.tick()
  for (const h of hs.slice(half)) exits.push(await book.submitExit(exitOp(assetId, h)))
  const inline = exits.filter((e) => e.status === 'paid').length
  let blocks = 1
  while (paidCount(book) < hs.length && blocks < maxBlocks) {
    wallet.mine(1)
    blocks++
    await book.tick()
  }
  return { exits, inline, blocks: paidCount(book) === hs.length ? blocks : null, paid: paidCount(book) }
}

/** Every exit paid exactly once, to its own address, for its ledger amount,
 *  and the wallet's own outputs, fees and history add up. */
async function assertSettledOnce(book, wallet, hs) {
  const own = new Set(wallet.addresses.values())
  let ledger = 0n
  for (const h of hs) {
    const row = book.db.prepare('SELECT * FROM exits WHERE payout_to = ?').get(h.payoutTo)
    assert.equal(row.status, 'paid', `${h.payoutTo} paid`)
    const sends = wallet.sent.filter((s) => s.address === h.payoutTo)
    assert.equal(sends.length, 1, `${h.payoutTo} paid exactly once`)
    assert.equal(sends[0].amount, BigInt(row.payout_atomic), 'for the amount the ledger owes')
    assert.equal(sends[0].txid, row.txid, 'under the txid the ledger records')
    ledger += BigInt(row.payout_atomic)
  }
  const external = wallet.sent.filter((s) => !own.has(s.address))
  const paidOut = external.filter((s) => s.address.startsWith('SIM-payout-')).reduce((s, x) => s + x.amount, 0n)
  assert.equal(paidOut, ledger, 'wallet destinations sum to what the ledger owed')
  // Conservation: what came in, less what left and the fees, is exactly
  // what the wallet holds.
  const selfTx = new Set(wallet.sent.filter((s) => own.has(s.address)).map((s) => s.txid))
  let received = 0n
  for (const list of wallet.incoming.values()) for (const t of list) if (!selfTx.has(t.txid)) received += t.amount
  const left = external.reduce((s, x) => s + x.amount, 0n)
  const fees = [...wallet.txFees.values()].reduce((s, f) => s + f, 0n)
  const info = await wallet.info()
  assert.equal(info.balanceAtomic, received - left - fees, 'in - out - fees = balance')
  const solvency = await book.safety.liveSolvency(book)
  assert.equal(solvency.solvent, true, `solvent (surplus ${solvency.surplusAtomic})`)
  assert.equal(book.unpaidPayouts().count, 0, 'nothing owed')
}

// ------------------------------------------------------------- the sim model

test('locking sim: change is locked for 10 blocks and a send it cannot cover is refused like wallet-rpc', async () => {
  const wallet = new SimWallet({ locking: true, feeAtomic: 1_000n })
  const { addressIndex } = await wallet.createSubaddress('dep')
  wallet.pay(addressIndex, 1_000_000n)
  await assert.rejects(wallet.transfer({ address: 'SIM-x', amountAtomic: 10n }), /not enough unlocked money \(-37\)/)
  wallet.mine(9) // the 10th confirmation
  assert.equal((await wallet.info()).unlockedAtomic, 1_000_000n)
  await wallet.transfer({ address: 'SIM-x', amountAtomic: 100_000n })
  const info = await wallet.info()
  assert.equal(info.balanceAtomic, 1_000_000n - 100_000n - 1_000n)
  assert.equal(info.unlockedAtomic, 0n, 'the change is locked')
  await assert.rejects(wallet.transfer({ address: 'SIM-x', amountAtomic: 10n }), /not enough unlocked money \(-37\)/)
  await assert.rejects(wallet.transfer({ address: 'SIM-x', amountAtomic: 5_000_000n }), /not enough money \(-17\)/)
  wallet.mine(10)
  await wallet.transfer({ address: 'SIM-x', amountAtomic: 10n })
  await assert.rejects(
    wallet.transferMany({ destinations: Array.from({ length: 16 }, () => ({ address: 'SIM-x', amountAtomic: 1n })) }),
    /at most 15 .*tx not possible/,
  )
  // The default wallet is unchanged: always spendable, no outputs modelled.
  assert.equal(await new SimWallet().outputs(), null)
})

// ------------------------------------------------------------- the burst

test('burst of 60 exits in 2 blocks: the stall, then the fix (split + batch), each paid exactly once', async () => {
  // Before: two large outputs, one payout at a time. Two exits pay at once,
  // then two more per 10-block lock: most of the burst is still waiting an
  // hour later.
  const before = await fixture({ batch: false, target: 0 })
  const hsBefore = await holders(before.book, before.wallet, before.assetId, 60)
  before.wallet.consolidate(2)
  before.wallet.mine(10)
  const stalled = await runBurst(before.book, before.wallet, before.assetId, hsBefore, 40)
  assert.equal(stalled.inline, 2, 'two outputs, two inline payouts')
  assert.equal(stalled.blocks, null, 'not done in 40 blocks')
  assert.ok(stalled.paid <= 12, `at most two per lock period: ${stalled.paid} paid after 40 blocks`)
  const waiting = before.book.db.prepare("SELECT reason FROM exits WHERE status = 'payout_failed'").get()
  assert.match(waiting.reason, /10-block lock; retried automatically/, 'the holder is told why and that it will be retried')
  assert.equal(before.book.payoutMetrics().queue.depth, 60 - stalled.paid, 'queue depth in health')

  // After: the same wallet shape, but the tick has split the float into
  // payout-sized outputs and batches whatever is queued.
  const after = await fixture({ batch: true, target: 24 })
  const hsAfter = await holders(after.book, after.wallet, after.assetId, 60)
  after.wallet.consolidate(2)
  after.wallet.mine(10)
  const t = await after.book.tick()
  assert.equal(t.hotFloat.action, 'split')
  assert.equal(t.hotFloat.splits.length, 2, 'one split per unlocked large output')
  const ready = (await after.wallet.outputs()).filter((o) => o.amount >= SPLIT_SIZE).length
  assert.ok(ready >= 24, `${ready} payout-sized outputs after the split`)
  after.wallet.mine(10)
  const fixed = await runBurst(after.book, after.wallet, after.assetId, hsAfter, 40)
  assert.ok(fixed.inline >= 30, `${fixed.inline} paid inline from split outputs`)
  // The rest wait for one lock period at most, then go out batched.
  assert.ok(fixed.blocks !== null && fixed.blocks <= 12, `all 60 paid in ${fixed.blocks} blocks`)
  const batched = after.book.db
    .prepare("SELECT txid, COUNT(*) AS n FROM payout_intents WHERE kind = 'exit' GROUP BY txid HAVING n > 1")
    .all()
  assert.ok(batched.length >= 1, 'the queued tail went out in multi-destination transactions')
  await assertSettledOnce(after.book, after.wallet, hsAfter)
  const m = after.book.payoutMetrics()
  assert.equal(m.queue.depth, 0)
  assert.equal(m.timeToPaid.samples, 60)
  assert.ok(m.timeToPaid.batchedShare > 0)
  assert.equal(m.hotFloat.target, 24)

  // The stalled book finishes too, given time, and it adds up the same way.
  let finishing = 0
  for (; finishing < 400 && paidCount(before.book) < 60; finishing++) {
    before.wallet.mine(1)
    await before.book.tick()
  }
  await assertSettledOnce(before.book, before.wallet, hsBefore)
  console.log(
    `[payout-locking] 60 exits, 2 outputs: before ${stalled.paid}/60 after 40 blocks, all 60 after ${40 + finishing} blocks; ` +
      `after split+batch all 60 in ${fixed.blocks} blocks (${fixed.inline} inline, ${batched.length} batch txs)`,
  )
})

test('batching alone (no split) turns two outputs into fifteen payouts each per lock', async () => {
  const f = await fixture({ batch: true, target: 0 })
  const hs = await holders(f.book, f.wallet, f.assetId, 60)
  f.wallet.consolidate(2)
  f.wallet.mine(10)
  const r = await runBurst(f.book, f.wallet, f.assetId, hs, 40)
  assert.equal(r.inline, 2)
  // Two outputs, two batches of 15 per lock period: two periods.
  assert.ok(r.blocks !== null && r.blocks <= 25, `all 60 paid in ${r.blocks} blocks`)
  await assertSettledOnce(f.book, f.wallet, hs)
})

// ------------------------------------------------------------- crash safety

test('crash mid-batch: every intent is settled from the batch transaction, nothing resent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-batch-'))
  try {
    const path = join(dir, 'book.db')
    const wallet = lockingWallet()
    const { book, assetId } = await fixture({ db: openDb(path), wallet, batch: true })
    const hs = await holders(book, wallet, assetId, 6)
    wallet.consolidate(1)
    // Locked: every inline exit is refused and queued.
    for (const h of hs) assert.equal((await book.submitExit(exitOp(assetId, h))).status, 'payout_failed')
    wallet.mine(10)
    // The batch goes out, then the process dies before recording it.
    const real = wallet.transferMany.bind(wallet)
    let batchTxid = ''
    wallet.transferMany = async (args) => {
      const r = await real(args)
      batchTxid = r.txid
      throw new Error('monero-wallet-rpc transfer -> ECONNRESET')
    }
    await book.tick()
    wallet.transferMany = real
    assert.ok(batchTxid, 'one transaction was sent')
    assert.equal(wallet.sent.filter((s) => s.txid === batchTxid).length, 6, 'paying all six')
    const states = book.db.prepare("SELECT status FROM payout_intents WHERE kind = 'exit'").all().map((r) => r.status)
    assert.deepEqual([...new Set(states)], ['uncertain'], 'an ambiguous batch is uncertain as a whole, never refused')
    book.db.close()

    const restarted = new Book(openDb(path), wallet, null, null, { batchPayouts: true, hotFloat: { target: 0 } })
    const before = wallet.sent.length
    await restarted.tick()
    await restarted.tick()
    assert.equal(wallet.sent.length, before, 'zero sends after the restart')
    for (const h of hs) {
      const row = restarted.db.prepare('SELECT status, txid FROM exits WHERE payout_to = ?').get(h.payoutTo)
      assert.equal(row.status, 'paid')
      assert.equal(row.txid, batchTxid, 'each intent resolved to the batch txid')
    }
    await assertSettledOnce(restarted, wallet, hs)
    restarted.db.close()
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // a database left open by a failed assertion; the assertion is the news
    }
  }
})

test('a refused batch leaves every intent retryable and none sent', async () => {
  const { book, wallet, assetId } = await fixture({ batch: true })
  const hs = await holders(book, wallet, assetId, 4)
  wallet.consolidate(1)
  for (const h of hs) await book.submitExit(exitOp(assetId, h))
  // Still locked: the batch, its halves and the single sends are all refused.
  wallet.mine(1)
  const t = await book.tick()
  assert.ok(t.payouts.length >= 1)
  const rows = book.db.prepare("SELECT status, txid FROM payout_intents WHERE kind = 'exit'").all()
  assert.ok(rows.every((r) => r.status === 'refused' && r.txid === ''), 'all retryable, none marked sent')
  assert.equal(book.unpaidPayouts().retryable, 4)
  wallet.mine(10)
  await book.tick()
  await assertSettledOnce(book, wallet, hs)
})

test('outbox: one batch transaction settles two identical intents once each, and never a third', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const outbox = new Outbox(db, wallet)
  const same = { address: 'SIM-twin', amountAtomic: 5_000n }
  for (const ref of ['a', 'b', 'c']) outbox.enqueue({ kind: 'exit', ref, ...same })
  const real = wallet.transferMany.bind(wallet)
  wallet.transferMany = async (args) => {
    await real(args)
    throw new Error('socket hang up')
  }
  const r = await outbox.payBatch([{ kind: 'exit', ref: 'a', ...same }, { kind: 'exit', ref: 'b', ...same }])
  assert.equal(r.get('exit:a').status, 'uncertain')
  // 'c' was never sent but looks identical; mark it interrupted too.
  db.prepare("UPDATE payout_intents SET status = 'uncertain' WHERE ref = 'c'").run()
  const changed = await outbox.resolve()
  assert.deepEqual(changed.map((c) => `${c.ref}:${c.result.status}`).sort(), ['a:sent', 'b:sent'])
  assert.equal(outbox.get('exit', 'a').txid, outbox.get('exit', 'b').txid)
  assert.equal(outbox.get('exit', 'c').status, 'uncertain', 'the transaction had two outputs, not three')
})

// ------------------------------------------------------------- the split job

test('split: a self-transfer of payout-sized outputs; balance moves only by the fee, owed money untouched', async () => {
  const { book, wallet, assetId } = await fixture({ target: 10 })
  await holders(book, wallet, assetId, 5)
  wallet.consolidate(1)
  wallet.mine(10)
  const balance = (await wallet.info()).balanceAtomic
  const owed = book.liabilitiesAtomic()
  const t = await book.tick()
  assert.equal(t.hotFloat.action, 'split')
  const [s] = t.hotFloat.splits
  assert.equal(s.status, 'sent')
  const hot = await book.hotFloat.subaddress()
  const tx = wallet.sent.filter((x) => x.txid === s.txid)
  assert.ok(tx.length >= 2 && tx.length <= 15)
  assert.ok(tx.every((x) => x.address === hot.address && x.amount === SPLIT_SIZE), 'only to our own subaddress')
  const fee = wallet.txFees.get(s.txid)
  assert.equal((await wallet.info()).balanceAtomic, balance - fee, 'balance changed by the fee alone')
  assert.equal(book.liabilitiesAtomic(), owed, 'nothing owed changed')
  assert.equal(book.unpaidPayouts().count, 0, 'a split is not a debt')
  const recorded = book.db.prepare("SELECT fee_atomic FROM payout_fees WHERE kind = 'split'").all()
  assert.deepEqual(recorded.map((r) => BigInt(r.fee_atomic)), [fee], 'fee recorded as a split fee')
  assert.ok(!PAYOUT_KINDS.includes('split'), 'and kept out of the exit price')
  assert.equal((await book.safety.liveSolvency(book)).solvent, true)
  // Next tick: enough outputs (locked ones count), so nothing more is sent.
  const sent = wallet.sent.length
  assert.equal((await book.tick()).hotFloat.action, 'none')
  assert.equal(wallet.sent.length, sent)
})

test('split: idempotent across a crash and a restart, never sent twice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-split-'))
  try {
    const path = join(dir, 'book.db')
    const wallet = lockingWallet()
    const { book, assetId } = await fixture({ db: openDb(path), wallet, target: 10 })
    await holders(book, wallet, assetId, 5)
    wallet.consolidate(1)
    wallet.mine(10)
    const real = wallet.transferMany.bind(wallet)
    let txid = ''
    wallet.transferMany = async (args) => {
      txid = (await real(args)).txid
      throw new Error('monero-wallet-rpc transfer -> ECONNRESET')
    }
    const t = await book.tick()
    wallet.transferMany = real
    assert.equal(t.hotFloat.action, 'split-uncertain')
    // The process dies before anything else is recorded.
    book.db.prepare("UPDATE payout_intents SET status = 'sending' WHERE kind = 'split'").run()
    book.db.close()

    const restarted = new Book(openDb(path), wallet, null, null, { hotFloat: { target: 10, outputAtomic: SPLIT_SIZE } })
    const before = wallet.sent.length
    const r = await restarted.tick()
    assert.equal(wallet.sent.length, before, 'no second split')
    const row = restarted.db.prepare("SELECT status, txid FROM payout_intents WHERE kind = 'split'").get()
    assert.equal(row.status, 'sent', 'settled from the wallet history')
    assert.equal(row.txid, txid)
    assert.equal(r.hotFloat.action, 'none', 'the outputs it made are counted')
    restarted.db.close()
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // a database left open by a failed assertion; the assertion is the news
    }
  }
})

test('split: refuses while money-out is paused', async () => {
  const { book, wallet, assetId } = await fixture({ target: 10 })
  await holders(book, wallet, assetId, 5)
  wallet.consolidate(1)
  wallet.mine(10)
  const why = 'payouts are paused: the two configured Monero daemons do not agree on the chain (test)'
  book.safety.moneyOutBlocked = () => why
  const sent = wallet.sent.length
  const t = await book.tick()
  assert.equal(t.paused, why)
  assert.equal(wallet.sent.length, sent, 'the paused tick sends nothing')
  const direct = await book.hotFloat.maintain()
  assert.equal(direct.action, 'paused', 'and the job refuses on its own too')
  assert.equal(wallet.sent.length, sent)
  assert.equal(book.db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE kind = 'split'").get().n, 0)
})

test('split: no surplus to pay the fee from, no split', async () => {
  const { book, wallet, assetId } = await fixture({ target: 10 })
  await holders(book, wallet, assetId, 5)
  wallet.consolidate(1)
  wallet.mine(10)
  book.hotFloat.surplusAtomic = async () => 0n
  const sent = wallet.sent.length
  assert.equal((await book.hotFloat.maintain()).action, 'no-surplus')
  assert.equal(wallet.sent.length, sent)
})
