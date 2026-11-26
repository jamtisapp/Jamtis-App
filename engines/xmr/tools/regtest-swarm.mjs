// A hostile, at-scale drill on the private chain: 100 buyers at once, plus the
// network-fee economics measured instead of assumed.
//
// Everything proved so far assumed a polite user doing one thing at a time. Two
// wallets ever existed and every operation ran in sequence. The logic is well
// tested; the adversary is not. This drill exists to attack the parts sequential
// tests cannot reach:
//
//   - 100 orders placed in the same instant, against one market
//   - 100 payments confirming in the same block
//   - 100 exits submitted concurrently against one reserve
//   - the same signed op replayed in parallel with itself
//   - payments below the minimum, and payments too small to refund
//
// and to put numbers on the thing nobody had measured: what the Monero network
// charges to run all of that, and how small a position can get before the fees
// eat it.
//
// The 100 buyers are 100 accounts inside one wallet, not 100 wallet processes.
// Each account has its own address, its own outputs and its own signatures, so
// the book sees 100 genuinely unrelated payers. What it does NOT reproduce is
// 100 machines signing at once: one monero-wallet-rpc signs one transaction at a
// time, so the payment phase is pipelined rather than parallel. Every number
// this drill reports about concurrency at the book's HTTP surface is real; the
// wallet's own signing throughput is a floor, not a ceiling.
//
// Prerequisites: the regtest daemon (18181), the book's wallet (38085), the
// buyer wallet (38086), and the book itself started with XMRPAD_NETWORK=regtest
// and XMRPAD_WALLET=rpc.
//
//   node tools/regtest-swarm.mjs [buyers]

import crypto from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import {
  api,
  apiRaw,
  bookWallet,
  buyer,
  makeLedger,
  mine,
  pct,
  pool,
  sleep,
  spend,
  step,
  sum,
  txEconomics,
  waitFor,
  xmr,
} from './regtest-lib.mjs'
import { ANY_FLOOR, NO_PRICE_CAP, quotedBatchBuyLimit, quotedBatchSellFloor } from './slippage-limits.mjs'

const BUYERS = Number(process.argv[2] ?? process.env.XMRPAD_SWARM_BUYERS ?? 100)
/**
 * What each swarm buyer spends. Set after preflight, from the book's own
 * minimum in force: the minimum is derived from live fees now, and a drill
 * that hard-coded 0.01 XMR sent 100 payments under a 0.094 XMR minimum, had
 * every one correctly refunded, and reported it as a CRITICAL settlement
 * failure. The drill must test the book's behaviour, not its own stale
 * assumption about the book.
 */
let BUY_ATOMIC = BigInt(process.env.XMRPAD_SWARM_BUY ?? 10_000_000_000n) // 0.01 XMR floor
/** What each buyer account is funded with: the buy, plus room for fees and the extra probes. */
let FUND_ATOMIC = BUY_ATOMIC * 6n
/** How many payments are in flight at the book at once. The wallet still signs one at a time. */
const PAY_CONCURRENCY = Number(process.env.XMRPAD_SWARM_PAY_CONCURRENCY ?? 8)
/** Backpressure used to retry whatever the uncapped storms lose. */
const RETRY_CONCURRENCY = Number(process.env.XMRPAD_SWARM_RETRY_CONCURRENCY ?? 6)

const ledger = makeLedger()
const findings = ledger.findings
const check = (ok, severity, title, detail) => ledger.check(ok, severity, title, detail)
const report = { startedAt: new Date().toISOString(), buyers: BUYERS, phases: {}, findings }

const postOp = (path, opBytes) =>
  apiRaw(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(opBytes) })

/** Every spend in this drill goes through the lock-aware helper. */
const send = (params, wallet = buyer) => spend(wallet, 'transfer', params, buyerPrimary)

// ---------------------------------------------------------------- 0. preflight

step(0, 'preflight: the chain, the book, and the two wallets')

const health = await api('/api/health')
if (health.simulated) throw new Error('the book is running the simulated wallet; start it with XMRPAD_WALLET=rpc')
if (health.network !== 'regtest') {
  throw new Error(`this drill mints its own coins and must never touch a real network; the book says ${health.network}`)
}
setNetworkByte(health.networkByte)
{
  // Buy 10% above the minimum in force, so every order is one the book must fill.
  const minInForce = BigInt(health.minBuy?.atomic ?? health.minBuyAtomic)
  const aboveMin = (minInForce * 11n) / 10n
  if (BUY_ATOMIC < aboveMin) BUY_ATOMIC = aboveMin
  FUND_ATOMIC = BUY_ATOMIC * 6n
}
console.log(`book        : network=${health.network} wallet=${health.wallet.mode} height=${health.wallet.height}`)
console.log(`buyers      : ${BUYERS}, ${xmr(BUY_ATOMIC)} XMR each`)
console.log(`fees config : buy ${health.fees.buyBps} bps, exit ${xmr(health.fees.exitAtomic)} XMR, create ${xmr(health.fees.createAtomic)} XMR`)
console.log(`min buy     : ${xmr(health.minBuy?.atomic ?? health.minBuyAtomic)} XMR in force (${health.minBuy?.basis ?? 'floor'}), floor ${xmr(health.minBuyAtomic)} XMR, confirmations ${health.confirmationsRequired}`)

const buyerPrimary = (await buyer('get_address', { account_index: 0, address_index: [0] })).address

// ---------------------------------------------------------------- 1. funding

step(1, `mint coins and give ${BUYERS} independent accounts their own money`)

const needed = FUND_ATOMIC * BigInt(BUYERS) + 2n * BigInt(health.fees.createAtomic) + 5_000_000_000_000n
let balance = BigInt((await buyer('get_balance', { account_index: 0 })).unlocked_balance)
let mined = 0
while (balance < needed) {
  await mine(60, buyerPrimary)
  mined += 60
  balance = BigInt((await buyer('get_balance', { account_index: 0 })).unlocked_balance)
  if (mined > 600) throw new Error('mined 600 blocks and account 0 is still short; is the daemon really in regtest?')
}
console.log(`mined       : ${mined} block(s); account 0 holds ${xmr(balance)} XMR unlocked`)

const accounts = (await buyer('get_accounts')).subaddress_accounts ?? []
for (let i = accounts.length; i <= BUYERS; i++) {
  await buyer('create_account', { label: `swarm-buyer-${i}` })
}
console.log(`accounts    : ${BUYERS} buyer accounts ready (account 0 is the mint, 1..${BUYERS} are the buyers)`)

/** Each buyer: their own account, their own payout sink inside it. */
const swarm = []
for (let i = 1; i <= BUYERS; i++) {
  const addr = (await buyer('get_address', { account_index: i, address_index: [0] })).address
  const sink = await buyer('create_address', { account_index: i, label: 'sink' })
  const seed = crypto.randomBytes(32)
  const priv = privateKeyFromSeed(seed)
  swarm.push({
    i,
    account: i,
    address: addr,
    sink: sink.address,
    sinkIndex: sink.address_index,
    priv,
    pub: rawPublicKey(crypto.createPublicKey(priv)),
    rho: crypto.randomBytes(32),
  })
}

// Funding is itself a fee measurement: paying 100 people is the same shape as
// paying a dividend to 100 holders, which is measured properly later on.
const fundChunks = []
for (let i = 0; i < swarm.length; i += 15) fundChunks.push(swarm.slice(i, i + 15))
const fundTxids = []
let fundFee = 0n
for (const chunk of fundChunks) {
  const r = await spend(
    buyer,
    'transfer_split',
    {
      destinations: chunk.map((b) => ({ address: b.address, amount: Number(FUND_ATOMIC) })),
      account_index: 0,
      priority: 1,
    },
    buyerPrimary,
  )
  for (const f of r.fee_list ?? []) fundFee += BigInt(f)
  fundTxids.push(...(r.tx_hash_list ?? []))
}
await mine(12, buyerPrimary) // 10 blocks for the funds to unlock, plus room
await buyer('refresh')

const funded = []
for (const b of swarm) {
  const bal = BigInt((await buyer('get_balance', { account_index: b.account })).unlocked_balance)
  funded.push(bal)
}
const underfunded = funded.filter((b) => b < BUY_ATOMIC).length
console.log(`funded      : ${BUYERS - underfunded}/${BUYERS} accounts hold at least ${xmr(BUY_ATOMIC)} XMR unlocked`)
console.log(`fan-out cost: ${fundTxids.length} tx(s), ${xmr(fundFee)} XMR total network fee`)
check(underfunded === 0, 'critical', 'funding', `${underfunded} account(s) could not be funded`)

report.phases.funding = {
  buyers: BUYERS,
  perBuyerAtomic: String(FUND_ATOMIC),
  txCount: fundTxids.length,
  totalFeeAtomic: String(fundFee),
  feePerRecipientAtomic: String(fundFee / BigInt(BUYERS)),
}

// ---------------------------------------------------------------- 2. market

step(2, 'open one market for the whole swarm to hit')

const market = await api('/api/market', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  // Unique per run: live symbols are exclusive now, and this drill leaves its
  // markets active in the same database, so a fixed ticker would refuse the
  // second run and every one after it.
  body: JSON.stringify({
    name: `Swarm Drill ${Date.now() % 100000}`,
    symbol: `SW${Date.now().toString(36).slice(-6).toUpperCase()}`,
  }),
})
const feeTx = await send({
  destinations: [{ address: market.payTo, amount: Number(BigInt(market.feeAtomic)) }],
  account_index: 0,
  priority: 1,
  get_tx_key: true,
})
await mine(health.confirmationsRequired + 1, buyerPrimary)
await waitFor('the market to go live', async () => (await api(`/api/token?asset=${market.assetId}`)).status === 'active')
console.log(`market      : ${market.assetId.slice(0, 16)}… active, create fee paid in ${feeTx.tx_hash.slice(0, 16)}…`)

// ---------------------------------------------------------------- 3. order storm

step(3, `${BUYERS} orders placed in the same instant`)

// Every order carries a price limit (docs/slippage.md): the quote plus 5% as
// if it filled last of the whole swarm, signed before the storm.
const swarmLimit = await quotedBatchBuyLimit(api, market.assetId, BUY_ATOMIC, BUY_ATOMIC * BigInt(BUYERS - 1))
const orderOps = swarm.map((b) =>
  signOp(
    encodeOrderBody({
      assetId: unhex(market.assetId),
      buyerPk: b.pub,
      rho: b.rho,
      maxPricePerUnit: swarmLimit,
      refundTo: b.sink,
    }),
    b.priv,
  ),
)

const orderStart = performance.now()
const orderResults = await Promise.all(
  orderOps.map(async (op, i) => {
    const t0 = performance.now()
    const r = await postOp('/api/order', op)
    return { i, ms: performance.now() - t0, ...r }
  }),
)
const orderWall = performance.now() - orderStart
const accepted = orderResults.filter((r) => r.ok)
const orderLatencies = orderResults.map((r) => r.ms)
for (const r of accepted) swarm[r.i].order = r.body.data

// Why the rejected ones were rejected matters more than how many: a limit the
// book chose is a different problem from a limit it hit by accident.
const rejectionReasons = {}
for (const r of orderResults.filter((x) => !x.ok)) {
  const reason = String(r.body?.error ?? `HTTP ${r.status}`).slice(0, 120)
  rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1
}
console.log(`accepted    : ${accepted.length}/${BUYERS} in ${orderWall.toFixed(0)} ms wall clock`)
for (const [reason, count] of Object.entries(rejectionReasons)) console.log(`  rejected ${String(count).padStart(3)}x: ${reason}`)

// Whatever the storm lost, retry with backpressure. The uncapped number above
// is the finding; this is what makes the remaining phases measurable at full
// size instead of at whatever size happened to survive.
const retried = await pool(
  orderResults.filter((r) => !r.ok),
  RETRY_CONCURRENCY,
  async (r) => {
    const again = await postOp('/api/order', orderOps[r.i])
    if (again.ok) swarm[r.i].order = again.body.data
    return again.ok
  },
)
const recovered = retried.filter((r) => r.ok && r.value).length
if (retried.length) {
  console.log(`retry       : ${recovered}/${retried.length} of the rejected orders succeeded at ${RETRY_CONCURRENCY} in flight`)
}
console.log(`latency     : p50 ${pct(orderLatencies, 50).toFixed(0)} ms, p95 ${pct(orderLatencies, 95).toFixed(0)} ms, max ${Math.max(...orderLatencies).toFixed(0)} ms`)
check(accepted.length === BUYERS, 'critical', 'order storm', `${BUYERS - accepted.length} order(s) were rejected under concurrency`)

// Every order must have its own subaddress. Two buyers sharing one would mix
// their money together, which is the worst failure this phase can hide.
const withOrders = swarm.filter((b) => b.order)
const payTos = new Set(withOrders.map((b) => b.order.payTo))
check(payTos.size === withOrders.length, 'critical', 'subaddress collision', `${withOrders.length} orders share only ${payTos.size} deposit addresses`)

report.phases.orderStorm = {
  requested: BUYERS,
  accepted: accepted.length,
  recoveredWithBackpressure: recovered,
  retryConcurrency: RETRY_CONCURRENCY,
  wallClockMs: Math.round(orderWall),
  latencyMs: { p50: Math.round(pct(orderLatencies, 50)), p95: Math.round(pct(orderLatencies, 95)), max: Math.round(Math.max(...orderLatencies)) },
  uniqueDepositAddresses: payTos.size,
  rejectionReasons,
}

// ---------------------------------------------------------------- 4. payment storm

step(4, `${accepted.length} real payments, then one block that confirms them all`)

const payable = swarm.filter((b) => b.order)
const payStart = performance.now()
const payResults = await pool(payable, PAY_CONCURRENCY, async (b) => {
  const r = await buyer('transfer', {
    destinations: [{ address: b.order.payTo, amount: Number(BUY_ATOMIC) }],
    account_index: b.account,
    priority: 1,
    get_tx_key: true,
  })
  b.buyTxid = r.tx_hash
  b.buyFeeAtomic = BigInt(r.fee ?? 0)
  return r.tx_hash
})
const payWall = performance.now() - payStart
const paid = payResults.filter((r) => r.ok).length
console.log(`sent        : ${paid}/${payable.length} payments in ${(payWall / 1000).toFixed(1)} s (${PAY_CONCURRENCY} in flight, one wallet signing)`)
check(paid === payable.length, 'high', 'payment storm', `${payable.length - paid} payment(s) failed to send`)

await mine(health.confirmationsRequired + 1, buyerPrimary)

// ---------------------------------------------------------------- 5. settlement under load

step(5, 'settlement: how long a tick takes with a hundred open orders')

const tickTimes = []
let settled = 0
for (let round = 0; round < 40; round++) {
  const t0 = performance.now()
  await api('/api/tick', { method: 'POST' })
  tickTimes.push(performance.now() - t0)
  const statuses = await Promise.all(
    payable.map(async (b) => (await api(`/api/order/${b.order.orderId}`)).status),
  )
  settled = statuses.filter((s) => s !== 'awaiting_payment' && s !== 'confirming').length
  if (settled === payable.length) break
  await sleep(1000)
}

const finalOrders = await Promise.all(payable.map(async (b) => ({ b, o: await api(`/api/order/${b.order.orderId}`) })))
for (const { b, o } of finalOrders) b.filled = o
const filled = finalOrders.filter(({ o }) => o.status === 'filled')
console.log(`filled      : ${filled.length}/${payable.length}`)
console.log(`tick cost   : first ${tickTimes[0]?.toFixed(0)} ms, median ${pct(tickTimes, 50).toFixed(0)} ms, max ${Math.max(...tickTimes).toFixed(0)} ms over ${tickTimes.length} tick(s)`)
check(filled.length === payable.length, 'critical', 'settlement', `${payable.length - filled.length} paid order(s) did not fill`)

// The curve must never sell two buyers the same unit at the same price. Sorted
// by the order they filled in, the price per unit must never fall.
const fills = await api(`/api/fills?asset=${market.assetId}&limit=1000`)
const buyFills = fills.filter((f) => f.kind === 'buy').reverse()
let monotonic = true
for (let i = 1; i < buyFills.length; i++) {
  if (BigInt(buyFills[i].pricePerUnit) < BigInt(buyFills[i - 1].pricePerUnit)) monotonic = false
}
check(monotonic, 'critical', 'curve pricing under load', 'a later buy filled at a lower price per unit than an earlier one')

const spentTotal = sum(filled.map(({ o }) => BigInt(o.spentAtomic)))
const unitsTotal = sum(filled.map(({ o }) => BigInt(o.unitsFilled)))
const solvencyAfterBuys = await api(`/api/solvency?asset=${market.assetId}`)
console.log(`units sold  : ${unitsTotal} across ${filled.length} buyers`)
console.log(`spent       : ${xmr(spentTotal)} XMR, reserve now ${xmr(solvencyAfterBuys.reserveAtomic)} XMR`)
console.log(`shortfall   : ${xmr(solvencyAfterBuys.shortfallAtomic)} XMR`)
check(BigInt(solvencyAfterBuys.shortfallAtomic) === 0n, 'critical', 'solvency after the buy storm', `the book is short ${solvencyAfterBuys.shortfallAtomic} atomic units`)

report.phases.settlement = {
  paid,
  filled: filled.length,
  tickMs: { first: Math.round(tickTimes[0] ?? 0), median: Math.round(pct(tickTimes, 50)), max: Math.round(Math.max(...tickTimes, 0)) },
  ticks: tickTimes.length,
  unitsSold: String(unitsTotal),
  spentAtomic: String(spentTotal),
  reserveAtomic: String(solvencyAfterBuys.reserveAtomic),
  priceMonotonic: monotonic,
}

// ---------------------------------------------------------------- 6. hostile probes

step(6, 'hostile probes: duplicate identifiers, underpayment, dust')

// (a) The same note identifier, five times, in parallel. Exactly one may live.
const dupSeed = crypto.randomBytes(32)
const dupPriv = privateKeyFromSeed(dupSeed)
const dupPub = rawPublicKey(crypto.createPublicKey(dupPriv))
const dupRho = crypto.randomBytes(32)
const dupOp = signOp(
  encodeOrderBody({
    assetId: unhex(market.assetId),
    buyerPk: dupPub,
    rho: dupRho,
    // The probes test identifiers, signatures and dust, not price.
    maxPricePerUnit: NO_PRICE_CAP,
    refundTo: swarm[0].sink,
  }),
  dupPriv,
)
const dupResults = await Promise.all(Array.from({ length: 5 }, () => postOp('/api/order', dupOp)))
const dupAccepted = dupResults.filter((r) => r.ok).length
console.log(`duplicate rho: ${dupAccepted}/5 accepted`)
check(dupAccepted === 1, 'critical', 'duplicate note identifier race', `${dupAccepted} concurrent orders were accepted for one note identifier; the check is read-then-write with an await in between`)

// (b) A payment below the minimum buy. It must come back, not fill.
const underBuyer = swarm[0]
const underOp = signOp(
  encodeOrderBody({
    assetId: unhex(market.assetId),
    buyerPk: rawPublicKey(crypto.createPublicKey(privateKeyFromSeed(crypto.randomBytes(32)))),
    rho: crypto.randomBytes(32),
    maxPricePerUnit: NO_PRICE_CAP,
    refundTo: underBuyer.sink,
  }),
  underBuyer.priv,
)
// The op above is signed by a different key than it names, so it must be refused
// outright: a forged order is cheaper to catch here than after money moves.
const forged = await postOp('/api/order', underOp)
check(!forged.ok, 'critical', 'forged signature', 'an order signed by the wrong key was accepted')
console.log(`forged op   : ${forged.ok ? 'ACCEPTED (bug)' : `rejected — ${forged.body.error}`}`)

const smallPriv = privateKeyFromSeed(crypto.randomBytes(32))
const smallPub = rawPublicKey(crypto.createPublicKey(smallPriv))
const smallRho = crypto.randomBytes(32)
const smallOrder = await api('/api/order', {
  method: 'POST',
  headers: { 'content-type': 'text/plain' },
  body: hex(
    signOp(
      encodeOrderBody({
        assetId: unhex(market.assetId),
        buyerPk: smallPub,
        rho: smallRho,
        maxPricePerUnit: NO_PRICE_CAP,
        refundTo: underBuyer.sink,
      }),
      smallPriv,
    ),
  ),
})
const underAmount = BigInt(health.minBuyAtomic) / 2n
await send({
  destinations: [{ address: smallOrder.payTo, amount: Number(underAmount) }],
  account_index: underBuyer.account,
  priority: 1,
})
await mine(health.confirmationsRequired + 1, buyerPrimary)
let underStatus = ''
for (let i = 0; i < 20; i++) {
  await api('/api/tick', { method: 'POST' })
  underStatus = (await api(`/api/order/${smallOrder.orderId}`)).status
  // 'refunding' is a queued refund the outbox is still sending (for example
  // while deposits are locked): in motion, not an outcome.
  if (!['awaiting_payment', 'confirming', 'refunding'].includes(underStatus)) break
  if (underStatus === 'refunding') await mine(2, buyerPrimary)
  await sleep(1000)
}
console.log(`underpaid   : ${xmr(underAmount)} XMR -> ${underStatus}`)
check(
  underStatus === 'refunded' || underStatus === 'refund_blocked',
  'high',
  'underpayment',
  `a payment below the minimum ended as ${underStatus}`,
)

report.phases.hostile = {
  duplicateRhoAccepted: dupAccepted,
  forgedSignatureAccepted: forged.ok,
  underpaymentStatus: underStatus,
}

// ---------------------------------------------------------------- 7. exit storm

step(7, `${filled.length} exits submitted at once against one reserve`)

// Monero locks a received output for ten blocks. Without this the exit storm
// would fail on unlocked balance rather than on anything the book did, which
// would make the phase measure the chain instead of the code.
//
// And the book refuses to sell a note until the deposit behind it has
// exitFinalityConfirmations (the reorg double-spend guard), so mine past that
// too. The deposits confirmed in phase 4; this is generous on purpose.
await mine(Math.max(11, Number(health.exitFinalityConfirmations ?? 0) + 1), buyerPrimary)

const reserveBefore = BigInt((await api(`/api/solvency?asset=${market.assetId}`)).reserveAtomic)
// Each exit's floor: the quote less 1% as if it settled last of the storm
// (docs/slippage.md), quoted before the storm so the storm stays a storm.
const stormUnits = sum(filled.map(({ o }) => BigInt(o.unitsFilled)))
const exitFloors = []
for (const { o } of filled) {
  exitFloors.push(await quotedBatchSellFloor(api, market.assetId, o.unitsFilled, stormUnits - BigInt(o.unitsFilled), { fallback: ANY_FLOOR }))
}
const exitOps = filled.map(({ b, o }, i) => ({
  b,
  op: signOp(
    encodeExitBody({
      assetId: unhex(market.assetId),
      value: BigInt(o.unitsFilled),
      ownerPk: b.pub,
      rho: b.rho,
      unitsToSell: BigInt(o.unitsFilled),
      minProceeds: exitFloors[i],
      spendMarker: spendMarkerFor(b.rho, b.pub),
      notAfterHeight: 0n,
      payoutTo: b.sink,
    }),
    b.priv,
  ),
}))

const exitStart = performance.now()
const exitResults = await Promise.all(
  exitOps.map(async ({ b, op }) => {
    const t0 = performance.now()
    const r = await postOp('/api/exit', op)
    return { b, op, ms: performance.now() - t0, ...r }
  }),
)
const exitWall = performance.now() - exitStart
const exitLatencies = exitResults.map((r) => r.ms)
const exitFailureReasons = {}
for (const r of exitResults.filter((x) => !x.ok)) {
  const reason = String(r.body?.error ?? `HTTP ${r.status}`).slice(0, 120)
  exitFailureReasons[reason] = (exitFailureReasons[reason] ?? 0) + 1
}
for (const [reason, count] of Object.entries(exitFailureReasons)) console.log(`  rejected ${String(count).padStart(3)}x: ${reason}`)

// Same treatment as the order storm: the uncapped result is the finding, the
// retry is what makes the audit below cover every holder.
const exitRetries = await pool(
  exitResults.filter((r) => !r.ok),
  RETRY_CONCURRENCY,
  async (r) => {
    const again = await postOp('/api/exit', r.op)
    return again.ok ? { ...again, b: r.b, op: r.op, ms: 0 } : null
  },
)
const exitRecovered = exitRetries.filter((r) => r.ok && r.value).map((r) => r.value)
if (exitRetries.length) console.log(`retry       : ${exitRecovered.length}/${exitRetries.length} of the rejected exits succeeded at ${RETRY_CONCURRENCY} in flight`)

const allExitResults = [...exitResults, ...exitRecovered]
// "Accepted" means the book debited the note and owes the payout, whether or
// not the transfer went through on the first attempt. A failed payout is a
// debt the book settles on a later tick, so the ledger check below must count
// it; an earlier version compared against paid exits only and reported the
// book's correct debt accounting as a CRITICAL ledger mismatch.
const exitsAccepted = allExitResults.filter((r) => r.ok)
const exitsPaid = exitsAccepted.filter((r) => r.body.data.status === 'paid')
const exitsOwed = exitsAccepted.filter((r) => r.body.data.status !== 'paid')
const exitsFailed = allExitResults.filter((r) => !r.ok)
const payoutTotal = sum(exitsAccepted.map((r) => BigInt(r.body.data.payoutAtomic)))
const grossTotal = sum(exitsAccepted.map((r) => BigInt(r.body.data.grossAtomic)))

console.log(`paid        : ${exitsPaid.length}/${exitOps.length} on the first attempt, ${exitsOwed.length} owed for retry, rejected ${exitsFailed.length}`)
console.log(`latency     : p50 ${pct(exitLatencies, 50).toFixed(0)} ms, p95 ${pct(exitLatencies, 95).toFixed(0)} ms, max ${Math.max(...exitLatencies).toFixed(0)} ms, wall ${(exitWall / 1000).toFixed(1)} s`)
console.log(`reserve     : ${xmr(reserveBefore)} XMR before, gross claimed ${xmr(grossTotal)} XMR, paid out ${xmr(payoutTotal)} XMR`)

// The question this phase exists to answer: can concurrent exits pay out more
// than the reserve they are all drawing on? Every exit reads the market, then
// awaits, then writes back a figure computed from what it read.
check(
  grossTotal <= reserveBefore,
  'critical',
  'concurrent exits oversold the reserve',
  `${exitsPaid.length} exits claimed ${grossTotal} atomic units against a reserve of ${reserveBefore}`,
)

const solvencyAfterExits = await api(`/api/solvency?asset=${market.assetId}`)
// The ledger must record everything it paid. If the reserve falls by less than
// the exits took out of it, the book now believes it holds money that has
// already left the wallet, which is worse than a failed payout.
const ledgerDeduction = reserveBefore - BigInt(solvencyAfterExits.reserveAtomic)
console.log(`ledger      : reserve fell by ${xmr(ledgerDeduction)} XMR while exits took ${xmr(grossTotal)} XMR`)
check(
  ledgerDeduction === grossTotal,
  'critical',
  'the reserve ledger does not match what was paid',
  `the reserve fell by ${ledgerDeduction} atomic units while ${grossTotal} was actually paid out; the difference of ${grossTotal - ledgerDeduction} is money the book still thinks it has`,
)
console.log(`after       : reserve ${xmr(solvencyAfterExits.reserveAtomic)} XMR, shortfall ${xmr(solvencyAfterExits.shortfallAtomic)} XMR, outstanding ${solvencyAfterExits.outstandingUnits} units`)
check(BigInt(solvencyAfterExits.shortfallAtomic) === 0n, 'critical', 'solvency after the exit storm', `the book is short ${solvencyAfterExits.shortfallAtomic} atomic units`)
check(BigInt(solvencyAfterExits.reserveAtomic) >= 0n, 'critical', 'negative reserve', `the reserve is ${solvencyAfterExits.reserveAtomic}`)

// Replay: one already-spent exit op, ten times at once. All ten must fail.
if (exitsPaid.length > 0) {
  const replay = exitsPaid[0]
  const replayResults = await Promise.all(Array.from({ length: 10 }, () => postOp('/api/exit', replay.op)))
  const replayAccepted = replayResults.filter((r) => r.ok).length
  console.log(`replay      : ${replayAccepted}/10 accepted`)
  check(replayAccepted === 0, 'critical', 'exit replay under concurrency', `${replayAccepted} replays of a spent note were accepted`)
  report.phases.replayAccepted = replayAccepted
}

// Owed payouts must settle. A payout that failed because deposits had not
// unlocked is a debt; the book retries refusals on its tick. Mine past the
// unlock window and tick until nothing retryable is owed, then require that
// every accepted exit was actually delivered. Before the retry loop existed,
// 38 of 100 holders here were left with spent notes and nothing else.
{
  let unpaid = (await api('/api/health')).unpaidPayouts
  for (let round = 0; round < 8 && unpaid && unpaid.count > 0; round++) {
    await mine(11, buyerPrimary)
    await api('/api/tick', { method: 'POST' })
    unpaid = (await api('/api/health')).unpaidPayouts
  }
  console.log(`owed payouts: ${unpaid?.count ?? 0} still unpaid after retries (${unpaid?.needsReview ?? 0} need review)`)
  check(
    (unpaid?.count ?? 0) === 0,
    'critical',
    'accepted exits were never paid',
    `${unpaid?.count} exits debited their notes but have not delivered, ${unpaid?.needsReview} of them ambiguous`,
  )
}

await mine(3, buyerPrimary)
await buyer('refresh')

// The chain is the authority, not the book. Every payout must be visible at the
// buyer's own sink, which the book does not control. Both sides count the SAME
// buyers: an earlier version read the sinks of paid exits only but added the
// buy refunds of every filled buyer, and flagged the difference as the chain
// disagreeing with the book.
let sinkTotal = 0n
for (const r of exitsAccepted) {
  const t = await buyer('get_transfers', { in: true, account_index: r.b.account, subaddr_indices: [r.b.sinkIndex] })
  sinkTotal += sum((t.in ?? []).map((x) => BigInt(x.amount)))
}
const exitedBuyers = new Set(exitsAccepted.map((r) => r.b))
const expectedAtSinks =
  payoutTotal +
  sum(filled.filter(({ b }) => exitedBuyers.has(b)).map(({ o }) => BigInt(o.refundAtomic)))
console.log(`chain check : sinks hold ${xmr(sinkTotal)} XMR, book claims ${xmr(expectedAtSinks)} XMR`)
check(sinkTotal === expectedAtSinks, 'critical', 'chain disagrees with the book', `the chain shows ${sinkTotal} at the sinks, the book claims ${expectedAtSinks}`)

report.phases.exitStorm = {
  submitted: exitOps.length,
  paid: exitsPaid.length,
  rejected: exitsFailed.length,
  wallClockMs: Math.round(exitWall),
  latencyMs: { p50: Math.round(pct(exitLatencies, 50)), p95: Math.round(pct(exitLatencies, 95)), max: Math.round(Math.max(...exitLatencies)) },
  reserveBeforeAtomic: String(reserveBefore),
  grossClaimedAtomic: String(grossTotal),
  paidOutAtomic: String(payoutTotal),
  reserveAfterAtomic: String(solvencyAfterExits.reserveAtomic),
  shortfallAfterAtomic: String(solvencyAfterExits.shortfallAtomic),
  sinkTotalAtomic: String(sinkTotal),
  bookClaimAtomic: String(expectedAtSinks),
}

// ---------------------------------------------------------------- 8. fee economics

step(8, 'what the network actually charged, measured on chain')

const buyEcon = []
for (const b of payable.filter((x) => x.buyTxid).slice(0, 100)) {
  const econ = await txEconomics(buyer, b.buyTxid, b.account)
  buyEcon.push({ ...econ, feeAtomic: econ.feeAtomic > 0n ? econ.feeAtomic : (b.buyFeeAtomic ?? 0n) })
}
const buyFees = buyEcon.map((e) => e.feeAtomic).filter((f) => f > 0n)
const buySizes = buyEcon.map((e) => e.bytes).filter((b) => b > 0)
const avgBuyFee = buyFees.length ? sum(buyFees) / BigInt(buyFees.length) : 0n
const avgBuyBytes = buySizes.length ? Math.round(buySizes.reduce((a, b) => a + b, 0) / buySizes.length) : 0

const payoutEcon = []
for (const r of exitsPaid.slice(0, 100)) {
  if (r.body.data.txid) payoutEcon.push(await txEconomics(bookWallet, r.body.data.txid))
}
const payoutFees = payoutEcon.map((e) => e.feeAtomic).filter((f) => f > 0n)
const avgPayoutFee = payoutFees.length ? sum(payoutFees) / BigInt(payoutFees.length) : 0n
const avgPayoutBytes = payoutEcon.length
  ? Math.round(payoutEcon.reduce((a, e) => a + e.bytes, 0) / payoutEcon.length)
  : 0

console.log(`buy tx      : ${xmr(avgBuyFee)} XMR average fee, ${avgBuyBytes} bytes, ${avgBuyBytes ? Number(avgBuyFee) / avgBuyBytes : 0} atomic/byte`)
console.log(`payout tx   : ${xmr(avgPayoutFee)} XMR average fee, ${avgPayoutBytes} bytes (paid by the book, out of the exit fee it charges)`)
// Grade what exits were ACTUALLY CHARGED, read off each paid exit's own
// receipt — never what a config field or health endpoint says is in force.
// This drill has now been fooled twice by reading the wrong number: first the
// config constant, then the health quote, which reported a learned fee that
// the exit path was not passing to quoteSell. Both said "covered" while every
// exit charged 0.0005 against a ~0.0018 payout. The receipt cannot lie about
// what was taken.
const chargedFees = exitsPaid.map((r) => BigInt(r.body.data.exitFeeAtomic ?? 0))
const avgCharged = chargedFees.length ? sum(chargedFees) / BigInt(chargedFees.length) : 0n
const quoted = await api('/api/health')
const quotedFee = BigInt(quoted.exitFee?.atomic ?? health.fees.exitAtomic)
const liveExitFee = avgCharged // used below for round-trip arithmetic

console.log(
  `exit fee    : ${xmr(avgCharged)} XMR charged on average (health now quotes ${xmr(quotedFee)}, basis ${quoted.exitFee?.basis ?? 'constant'}), ${xmr(avgPayoutFee)} XMR spent -> ${avgPayoutFee > avgCharged ? 'LOSS' : 'covered'}`,
)
check(
  avgPayoutFee <= avgCharged,
  'high',
  'exit fee does not cover the payout',
  `exits were charged ${avgCharged} on average but an average payout costs ${avgPayoutFee} in network fees`,
)

// The number a user cares about: on a round trip of this size, what fraction of
// the money disappears, and where it goes.
const sampleSpent = filled.length ? BigInt(filled[0].o.spentAtomic) : 0n
const samplePayout = exitsPaid.length ? BigInt(exitsPaid[0].body.data.payoutAtomic) : 0n
const roundTripLoss = sampleSpent > 0n ? sampleSpent - samplePayout : 0n
const lossBps = sampleSpent > 0n ? (roundTripLoss * 10_000n) / sampleSpent : 0n

// Break-even: the buy size at which the fixed costs (both network fees plus the
// flat exit fee) stop being most of the position. Fixed cost is per trade and
// does not shrink, so this is simply fixed / target share.
const fixedCost = avgBuyFee + liveExitFee
const breakEven = (share) => (fixedCost * 10_000n) / BigInt(share)

console.log(`round trip  : bought ${xmr(sampleSpent)} XMR, got back ${xmr(samplePayout)} XMR, lost ${xmr(roundTripLoss)} XMR (${lossBps} bps)`)
console.log(`fixed cost  : ${xmr(fixedCost)} XMR per round trip (network fee in + exit fee in force)`)
console.log(`min sensible buy: ${xmr(breakEven(100))} XMR for fixed costs under 1%, ${xmr(breakEven(500))} XMR for under 5%`)

report.phases.feeEconomics = {
  buyTx: { sampled: buyEcon.length, avgFeeAtomic: String(avgBuyFee), avgBytes: avgBuyBytes },
  payoutTx: { sampled: payoutEcon.length, avgFeeAtomic: String(avgPayoutFee), avgBytes: avgPayoutBytes },
  configuredExitFeeAtomic: String(health.fees.exitAtomic),
  exitFeeCoversPayout: avgPayoutFee <= BigInt(health.fees.exitAtomic),
  roundTrip: { spentAtomic: String(sampleSpent), payoutAtomic: String(samplePayout), lossAtomic: String(roundTripLoss), lossBps: String(lossBps) },
  fixedCostAtomic: String(fixedCost),
  minBuyForOnePercentAtomic: String(breakEven(100)),
  minBuyForFivePercentAtomic: String(breakEven(500)),
  caveat:
    'Regtest fees come from the same fee algorithm as mainnet but from an empty chain with no block-weight pressure, so these are a floor for mainnet, not a forecast.',
}

// ---------------------------------------------------------------- 9. dividends

step(9, 'a dividends token: what it costs to pay 100 holders')

// No dividend feature exists in the book, and this does not add one. What it
// measures is the thing that decides whether such a feature could ever work:
// paying N holders on Monero costs real money per payment, so below some pot
// size the distribution is worth less than the fee to deliver it.
const holders = swarm.slice(0, Math.min(100, swarm.length))
const DIVIDEND_POT = BigInt(process.env.XMRPAD_DIVIDEND_POT ?? 1_000_000_000_000n) // 1 XMR
const perHolder = DIVIDEND_POT / BigInt(holders.length)

// Path A: one batched distribution, which is what a sane operator would do.
const batchChunks = []
for (let i = 0; i < holders.length; i += 15) batchChunks.push(holders.slice(i, i + 15))
let batchFee = 0n
let batchTxs = 0
const batchStart = performance.now()
for (const chunk of batchChunks) {
  const r = await spend(
    buyer,
    'transfer_split',
    {
      destinations: chunk.map((h) => ({ address: h.sink, amount: Number(perHolder) })),
      account_index: 0,
      priority: 1,
    },
    buyerPrimary,
  )
  for (const f of r.fee_list ?? []) batchFee += BigInt(f)
  batchTxs += (r.tx_hash_list ?? []).length
}
const batchMs = performance.now() - batchStart
await mine(2, buyerPrimary)

// Path B: one transaction per holder, which is what a naive implementation does.
// Ten are measured rather than a hundred, because the tenth tells you what the
// hundredth costs and the other ninety only cost time.
const SAMPLE = 10
let singleFee = 0n
const singleStart = performance.now()
for (const h of holders.slice(0, SAMPLE)) {
  const r = await send({
    destinations: [{ address: h.sink, amount: Number(perHolder) }],
    account_index: 0,
    priority: 1,
  })
  singleFee += BigInt(r.fee ?? 0)
}
const singleMs = performance.now() - singleStart
await mine(2, buyerPrimary)

const singlePer = singleFee / BigInt(SAMPLE)
const singleProjected = singlePer * BigInt(holders.length)
const batchPer = batchFee / BigInt(holders.length)
const feeShareBatchBps = perHolder > 0n ? (batchPer * 10_000n) / perHolder : 0n
const feeShareSingleBps = perHolder > 0n ? (singlePer * 10_000n) / perHolder : 0n

console.log(`pot         : ${xmr(DIVIDEND_POT)} XMR to ${holders.length} holders, ${xmr(perHolder)} XMR each`)
console.log(`batched     : ${batchTxs} tx(s), ${xmr(batchFee)} XMR total, ${xmr(batchPer)} XMR per holder (${feeShareBatchBps} bps of their dividend), ${(batchMs / 1000).toFixed(1)} s`)
console.log(`one by one  : ${xmr(singlePer)} XMR per holder measured over ${SAMPLE}, projected ${xmr(singleProjected)} XMR for ${holders.length} (${feeShareSingleBps} bps each), ${(singleMs / 1000).toFixed(1)} s for ${SAMPLE}`)
console.log(`overhead    : paying one at a time costs ${singleProjected > 0n && batchFee > 0n ? Number(singleProjected * 100n / batchFee) / 100 : 0}x the batched fee`)

// A dividend is pointless when the fee to deliver it is a large share of it.
const minPotFor1Pct = batchPer * 100n * BigInt(holders.length)
console.log(`viable pot  : ${xmr(minPotFor1Pct)} XMR is the smallest pot where delivery costs under 1% of each holder's share (batched)`)
check(
  feeShareBatchBps < 10_000n,
  'high',
  'dividend economics',
  `delivering a ${xmr(DIVIDEND_POT)} XMR pot to ${holders.length} holders costs ${feeShareBatchBps} bps of each holder's share`,
)

report.phases.dividends = {
  potAtomic: String(DIVIDEND_POT),
  holders: holders.length,
  perHolderAtomic: String(perHolder),
  batched: { txCount: batchTxs, totalFeeAtomic: String(batchFee), perHolderFeeAtomic: String(batchPer), feeShareBps: String(feeShareBatchBps), ms: Math.round(batchMs) },
  oneByOne: { sampled: SAMPLE, perHolderFeeAtomic: String(singlePer), projectedTotalFeeAtomic: String(singleProjected), feeShareBps: String(feeShareSingleBps), basis: 'measured on a sample of 10 and multiplied out' },
  minimumViablePotAtomic: String(minPotFor1Pct),
  note: 'The book has no dividend feature. This measures what one would cost to operate, nothing more.',
}

// ---------------------------------------------------------------- 10. verdict

step(10, 'verdict')

report.finishedAt = new Date().toISOString()
const critical = findings.filter((f) => f.severity === 'critical')
const high = findings.filter((f) => f.severity === 'high')

await mkdir('data', { recursive: true })
const artifact = `data/swarm-${Date.now()}.json`
await writeFile(artifact, JSON.stringify(report, null, 2))

console.log(`findings    : ${critical.length} critical, ${high.length} high, ${findings.length} total`)
for (const f of findings) console.log(`  ${f.severity.padEnd(8)} ${f.title} — ${f.detail}`)
console.log(`artifact    : ${artifact}`)

if (critical.length > 0) {
  console.log('\nDRILL FAILED: the book did something under load that it must never do.')
  process.exit(1)
}
console.log('\nDRILL PASSED: no critical finding at this scale.')
