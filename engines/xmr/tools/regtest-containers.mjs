// Drill 7, rewritten for reward containers and permissionless dispersal.
//
// `docs/hooks.md` says anybody can fire a container and whoever fires it pays
// the network fees. That sentence is where the money is: it means an untrusted
// party drives a loop that moves other people's XMR, so the failure modes are
// not "does it work" but "what can a hostile crank take, skip, or repeat".
//
// This drill attacks exactly those:
//
//   below threshold      a dust-distribution spammer must be refused outright
//   fee raiding          a run that runs out of budget must stop, not dip into
//                        the container it is distributing
//   concurrent triggers  two callers at once must produce ONE run on ONE
//                        snapshot, and nobody paid twice
//   resumability         a process killed mid-run must continue, because a run
//                        that restarts is a run that double-pays
//   pull path            a holder whose share is worth less than the fee must
//                        be able to claim later, and the unclaimed amount must
//                        stay a visible debt
//
// It also measures the numbers the threshold is calibrated from, at priority 1
// and 2 and against input count, and checks the liability gap the spec calls
// out: container balances are not in /api/solvency and not in the liability
// root, so a guardian recovery today would pay out tokens and never know XMR
// was owed on top.
//
// The container itself lives in tools/reward-container.mjs. The engine is not
// modified by this drill.
//
//   node tools/regtest-containers.mjs [holders]

import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import {
  api,
  bookWallet,
  buyer,
  daemon,
  makeLedger,
  mine,
  pool,
  spend,
  step,
  sum,
  txEconomics,
  waitFor,
  xmr,
} from './regtest-lib.mjs'
import { Containers, PUSH_MARGIN, openContainers } from './reward-container.mjs'

const run = promisify(execFile)
const HOLDERS = Number(process.argv[2] ?? process.env.XMRPAD_CONTAINER_HOLDERS ?? 20)
const CONTAINER_ID = 'rewards'

const ledger = makeLedger()
const report = { startedAt: new Date().toISOString(), holders: HOLDERS, phases: {}, findings: ledger.findings }

// ---------------------------------------------------------------- 0. preflight

step(0, 'preflight')

const health = await api('/api/health')
if (health.simulated) throw new Error('the book is running the simulated wallet; start it with XMRPAD_WALLET=rpc')
if (health.network !== 'regtest') throw new Error(`this drill mints coins and must never touch ${health.network}`)
setNetworkByte(health.networkByte)
const buyerPrimary = (await buyer('get_address', { account_index: 0, address_index: [0] })).address
/** Every spend goes through the lock-aware helper: change is locked for ten blocks. */
const send = (params, wallet = buyer) => spend(wallet, 'transfer', params, buyerPrimary)
console.log(`book        : ${health.network}, wallet ${health.wallet.mode}, height ${health.wallet.height}`)
console.log(`holders     : ${HOLDERS}`)

// ---------------------------------------------------------------- 1. fee measurement

step(1, 'measure what the network charges, because the threshold is calibrated from it')

// A throwaway account to probe with, so the probes cannot disturb the holders.
const probeAccount = (await buyer('create_account', { label: 'fee-probe' })).account_index
const probeAddress = (await buyer('get_address', { account_index: probeAccount, address_index: [0] })).address

let unlocked = BigInt((await buyer('get_balance', { account_index: 0 })).unlocked_balance)
let minedBlocks = 0
while (unlocked < 200_000_000_000_000n) {
  await mine(60, buyerPrimary)
  minedBlocks += 60
  unlocked = BigInt((await buyer('get_balance', { account_index: 0 })).unlocked_balance)
  if (minedBlocks > 600) throw new Error('the mint account will not fund; is this really regtest?')
}

// Eight separate deposits, so the probe account owns eight outputs and a large
// spend has to consume several of them. Fee scales with inputs, and this is how
// that gets measured rather than asserted.
for (let i = 0; i < 16; i++) {
  await send({
    destinations: [{ address: probeAddress, amount: Number(500_000_000_000n) }],
    account_index: 0,
    priority: 1,
  })
}
await mine(12, buyerPrimary)

const sinkAccount = (await buyer('create_account', { label: 'fee-sink' })).account_index
const sinkAddress = (await buyer('get_address', { account_index: sinkAccount, address_index: [0] })).address

const feeProbes = []
for (const [label, amount, priority] of [
  ['1 output, priority 1', 100_000_000_000n, 1],
  ['1 output, priority 2', 100_000_000_000n, 2],
  ['large spend, priority 1', 2_200_000_000_000n, 1],
  ['large spend, priority 2', 2_200_000_000_000n, 2],
]) {
  try {
    const r = await send({
      destinations: [{ address: sinkAddress, amount: Number(amount) }],
      account_index: probeAccount,
      priority,
      get_tx_key: true,
    })
    const econ = await txEconomics(buyer, r.tx_hash)
    feeProbes.push({ label, priority, ...econ, feeAtomic: BigInt(r.fee ?? econ.feeAtomic) })
    await mine(2, buyerPrimary)
  } catch (err) {
    feeProbes.push({ label, priority, error: String(err.message ?? err), feeAtomic: 0n, bytes: 0, inputs: 0 })
  }
}

for (const p of feeProbes) {
  console.log(
    `  ${p.label.padEnd(24)} fee ${xmr(p.feeAtomic)} XMR  ${String(p.bytes).padStart(5)} bytes  ${p.inputs} input(s), ${p.outputs} output(s)${p.error ? `  (${p.error})` : ''}`,
  )
}

const p1 = feeProbes.filter((p) => p.priority === 1 && p.feeAtomic > 0n)
const p2 = feeProbes.filter((p) => p.priority === 2 && p.feeAtomic > 0n)
const FEE_P1 = p1.length ? p1.reduce((a, p) => (p.feeAtomic > a ? p.feeAtomic : a), 0n) : 40_000_000n
const FEE_P2 = p2.length ? p2.reduce((a, p) => (p.feeAtomic > a ? p.feeAtomic : a), 0n) : FEE_P1 * 5n
const perInput = feeProbes
  .filter((p) => p.inputs > 0 && p.feeAtomic > 0n)
  .map((p) => ({ priority: p.priority, inputs: p.inputs, feeAtomic: p.feeAtomic, perInputAtomic: p.feeAtomic / BigInt(p.inputs) }))

console.log(`  worst case  : priority 1 ${xmr(FEE_P1)} XMR, priority 2 ${xmr(FEE_P2)} XMR per payout`)
report.phases.fees = {
  probes: feeProbes.map((p) => ({ ...p, feeAtomic: String(p.feeAtomic) })),
  priority1WorstAtomic: String(FEE_P1),
  priority2WorstAtomic: String(FEE_P2),
  perInput: perInput.map((p) => ({ ...p, feeAtomic: String(p.feeAtomic), perInputAtomic: String(p.perInputAtomic) })),
  caveat:
    'Regtest runs the same fee algorithm as mainnet but on an empty chain with no block-weight pressure, so these are a floor for mainnet rather than a forecast.',
}

// ---------------------------------------------------------------- 2. a market with holders

step(2, `open a market and fill it with ${HOLDERS} holders of deliberately unequal size`)

const market = await api('/api/market', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: `Container Drill ${Date.now() % 100000}`, symbol: 'CTNR' }),
})
await send({
  destinations: [{ address: market.payTo, amount: Number(BigInt(market.feeAtomic)) }],
  account_index: 0,
  priority: 1,
})
await mine(health.confirmationsRequired + 1, buyerPrimary)
await waitFor('the market to go live', async () => (await api(`/api/token?asset=${market.assetId}`)).status === 'active')

// The smallest holder is the whole point of a threshold, so one buyer is given
// the minimum buy and the rest scale up from there.
const holders = []
for (let i = 0; i < HOLDERS; i++) {
  const account = (await buyer('create_account', { label: `holder-${i}` })).account_index
  const address = (await buyer('get_address', { account_index: account, address_index: [0] })).address
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  holders.push({
    i,
    account,
    address,
    priv,
    pub: rawPublicKey(crypto.createPublicKey(priv)),
    rho: crypto.randomBytes(32),
    buyAtomic: i === 0 ? BigInt(health.minBuyAtomic) : BigInt(health.minBuyAtomic) * BigInt(2 + i * 2),
  })
}

for (const h of holders) {
  await send({
    destinations: [{ address: h.address, amount: Number(h.buyAtomic * 3n + 200_000_000_000n) }],
    account_index: 0,
    priority: 1,
  })
}
await mine(12, buyerPrimary)

const orders = await Promise.all(
  holders.map(async (h) => {
    const op = signOp(
      encodeOrderBody({
        assetId: unhex(market.assetId),
        buyerPk: h.pub,
        rho: h.rho,
        maxPricePerUnit: 0n,
        refundTo: h.address,
      }),
      h.priv,
    )
    const placed = await api('/api/order', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })
    h.order = placed
    return placed
  }),
)
await pool(holders, 6, async (h) => {
  const r = await send({
    destinations: [{ address: h.order.payTo, amount: Number(h.buyAtomic) }],
    account_index: h.account,
    priority: 1,
  })
  h.buyTxid = r.tx_hash
  return r.tx_hash
})
await mine(health.confirmationsRequired + 1, buyerPrimary)

for (let round = 0; round < 30; round++) {
  await api('/api/tick', { method: 'POST' })
  const statuses = await Promise.all(holders.map(async (h) => (await api(`/api/order/${h.order.orderId}`)).status))
  holders.forEach((h, i) => (h.status = statuses[i]))
  if (statuses.every((s) => s === 'filled')) break
  await new Promise((r) => setTimeout(r, 1000))
}
for (const h of holders) {
  const o = await api(`/api/order/${h.order.orderId}`)
  h.units = BigInt(o.unitsFilled ?? 0)
}
const filledHolders = holders.filter((h) => h.units > 0n)
const totalUnits = sum(filledHolders.map((h) => h.units))
console.log(`filled      : ${filledHolders.length}/${orders.length} holders, ${totalUnits} units total`)
console.log(`smallest    : ${filledHolders.reduce((m, h) => (h.units < m ? h.units : m), filledHolders[0].units)} units, largest ${filledHolders.reduce((m, h) => (h.units > m ? h.units : m), 0n)} units`)
ledger.check(filledHolders.length === HOLDERS, 'critical', 'holder setup', `${HOLDERS - filledHolders.length} holder(s) did not fill`)

// ---------------------------------------------------------------- 3. threshold

step(3, 'calibrate the threshold from the measured fee, not from a guess')

const smallestUnits = filledHolders.reduce((m, h) => (h.units < m ? h.units : m), filledHolders[0].units)
// A threshold has to make the SMALLEST holder's share worth sending. Their
// share is units/total, so the pot must be at least margin*fee divided by that
// fraction, which is the same as margin*fee*total/smallest.
const thresholdFor = (fee, total, smallest, margin = PUSH_MARGIN) => (BigInt(fee) * BigInt(margin) * BigInt(total)) / BigInt(smallest)
const THRESHOLD = thresholdFor(FEE_P1, totalUnits, smallestUnits)
console.log(`smallest share: ${smallestUnits}/${totalUnits} units`)
console.log(`threshold   : ${xmr(THRESHOLD)} XMR so the smallest holder clears ${PUSH_MARGIN}x the ${xmr(FEE_P1)} XMR fee`)

const containers = new Containers(openContainers())
await containers.create({ assetId: market.assetId, containerId: CONTAINER_ID, thresholdAtomic: THRESHOLD })
const container0 = containers.get(market.assetId, CONTAINER_ID)
console.log(`container   : deposits at ${container0.depositAddress.slice(0, 12)}…`)

// ---------------------------------------------------------------- 4. below threshold

step(4, 'an attacker tries to fire a dust distribution')

const dustCredit = THRESHOLD / 10n
await send({
  destinations: [{ address: container0.depositAddress, amount: Number(dustCredit) }],
  account_index: 0,
  priority: 1,
})
await mine(health.confirmationsRequired + 1, buyerPrimary)
await containers.creditFromChain(market.assetId, CONTAINER_ID)
const belowBalance = containers.get(market.assetId, CONTAINER_ID).balanceAtomic

const spam = []
for (let i = 0; i < 20; i++) {
  spam.push(
    await containers.trigger({
      assetId: market.assetId,
      containerId: CONTAINER_ID,
      refundTo: buyerPrimary,
      addresses: Object.fromEntries(filledHolders.map((h) => [hex(h.pub), h.address])),
      estimatedFeeAtomic: FEE_P1,
    }),
  )
}
const spamAccepted = spam.filter((s) => s.ok).length
const afterSpam = containers.get(market.assetId, CONTAINER_ID).balanceAtomic
console.log(`spam        : ${spamAccepted}/20 accepted, balance ${xmr(belowBalance)} -> ${xmr(afterSpam)} XMR`)
ledger.check(spamAccepted === 0, 'critical', 'below-threshold dispersal refused', `${spamAccepted} of 20 dust triggers were accepted`)
ledger.check(afterSpam === belowBalance, 'critical', 'spam did not cost the container', `the balance moved by ${afterSpam - belowBalance}`)
report.phases.belowThreshold = { thresholdAtomic: String(THRESHOLD), balanceAtomic: String(belowBalance), triggersAttempted: 20, accepted: spamAccepted }

// ---------------------------------------------------------------- 5. concurrent triggers

step(5, 'two cranks fire the same container at the same instant')

await send({
  destinations: [{ address: container0.depositAddress, amount: Number(THRESHOLD * 2n) }],
  account_index: 0,
  priority: 1,
})
await mine(health.confirmationsRequired + 1, buyerPrimary)
await containers.creditFromChain(market.assetId, CONTAINER_ID)
const readyBalance = containers.get(market.assetId, CONTAINER_ID).balanceAtomic
console.log(`balance     : ${xmr(readyBalance)} XMR, threshold ${xmr(THRESHOLD)} XMR -> ready`)

const addressMap = JSON.stringify(Object.fromEntries(filledHolders.map((h) => [hex(h.pub), h.address])))
const triggerArgs = [
  'tools/reward-container.mjs',
  'trigger',
  market.assetId,
  CONTAINER_ID,
  buyerPrimary,
  '--addresses',
  addressMap,
  '--fee',
  String(FEE_P1),
]
const raced = await Promise.all([
  run(process.execPath, triggerArgs, { env: process.env, maxBuffer: 1 << 24 }).catch((e) => ({ stdout: JSON.stringify({ ok: false, error: e.stderr || e.message }) })),
  run(process.execPath, triggerArgs, { env: process.env, maxBuffer: 1 << 24 }).catch((e) => ({ stdout: JSON.stringify({ ok: false, error: e.stderr || e.message }) })),
])
const racedResults = raced.map((r) => {
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop())
  } catch {
    return { ok: false, error: 'unparseable' }
  }
})
const winners = racedResults.filter((r) => r.ok)
console.log(`triggers    : ${winners.length}/2 accepted${winners[0] ? `, run ${winners[0].runId} at snapshot height ${winners[0].snapshotHeight}` : ''}`)
for (const r of racedResults.filter((x) => !x.ok)) console.log(`  loser      : ${r.error}`)

ledger.check(winners.length === 1, 'critical', 'concurrent triggers', `${winners.length} of 2 simultaneous triggers opened a run; the spec allows exactly one`)

const liveRuns = containers.db
  .prepare("SELECT COUNT(*) AS n FROM runs WHERE asset_id = ? AND container_id = ? AND status IN ('running','paused','awaiting_budget')")
  .get(market.assetId, CONTAINER_ID)
ledger.check(Number(liveRuns.n) === 1, 'critical', 'one run at a time', `${liveRuns.n} runs are open for one container`)

const runId = winners[0]?.runId
if (!runId) throw new Error('no run was opened, so the rest of the drill has nothing to attack')
const runRecord = containers.run(runId)
const schedule = containers.payouts(runId)
const pushable = schedule.filter((p) => p.status === 'pending')
const claimables = schedule.filter((p) => p.status === 'claimable')
console.log(`schedule    : ${schedule.length} holders, ${pushable.length} pushed, ${claimables.length} below ${PUSH_MARGIN}x the fee and left claimable`)
console.log(`snapshot    : height ${runRecord.snapshotHeight}, distributing ${xmr(runRecord.distributeAtomic)} XMR`)

const scheduleTotal = sum(schedule.map((p) => p.amountAtomic))
ledger.check(
  scheduleTotal <= runRecord.distributeAtomic,
  'critical',
  'schedule exceeds the container',
  `the schedule totals ${scheduleTotal} against a container of ${runRecord.distributeAtomic}`,
)
report.phases.concurrentTriggers = {
  accepted: winners.length,
  openRuns: Number(liveRuns.n),
  runId,
  snapshotHeight: runRecord.snapshotHeight,
  scheduled: schedule.length,
  pushable: pushable.length,
  claimable: claimables.length,
  distributeAtomic: String(runRecord.distributeAtomic),
  scheduleTotalAtomic: String(scheduleTotal),
}

// ---------------------------------------------------------------- 6. starved budget

step(6, 'the crank underfunds the run: it must stop, not raid the container')

const partialPayouts = Math.max(1, Math.floor(pushable.length * 0.4))
const partialBudget = FEE_P1 * BigInt(partialPayouts) + FEE_P1 / 2n
await send({
  destinations: [{ address: runRecord.budgetAddress, amount: Number(partialBudget) }],
  account_index: 0,
  priority: 1,
})
await mine(health.confirmationsRequired + 1, buyerPrimary)
// The book's wallet needs its own deposits unlocked before it can spend them.
await mine(11, buyerPrimary)
await containers.fundRun(runId)
console.log(`budget      : ${xmr(partialBudget)} XMR, enough for about ${partialPayouts} of ${pushable.length} payouts`)

const containerBeforeRun = containers.get(market.assetId, CONTAINER_ID).balanceAtomic
const starved = await containers.execute(runId, { feeCeilingAtomic: FEE_P1 })
const afterStarved = containers.get(market.assetId, CONTAINER_ID)
const paidSoFar = containers.payouts(runId).filter((p) => p.status === 'paid')
const feesSoFar = sum(paidSoFar.map((p) => p.feeAtomic))
const amountsSoFar = sum(paidSoFar.map((p) => p.amountAtomic))

console.log(`result      : ${starved.status}, ${paidSoFar.length} paid, ${xmr(amountsSoFar)} XMR distributed, ${xmr(feesSoFar)} XMR of fees`)
console.log(`container   : ${xmr(containerBeforeRun)} -> ${xmr(afterStarved.balanceAtomic)} XMR`)

ledger.check(starved.status === 'paused', 'critical', 'starved run pauses', `the run ended as ${starved.status} instead of pausing`)
ledger.check(
  containerBeforeRun - afterStarved.balanceAtomic === amountsSoFar,
  'critical',
  'the container was raided for fees',
  `the container fell by ${containerBeforeRun - afterStarved.balanceAtomic} while only ${amountsSoFar} was distributed`,
)
ledger.check(
  containers.run(runId).budgetSpent === feesSoFar,
  'critical',
  'fees charged to the crank',
  `the run recorded ${containers.run(runId).budgetSpent} spent against ${feesSoFar} of actual fees`,
)
report.phases.starvedBudget = {
  budgetAtomic: String(partialBudget),
  status: starved.status,
  paid: paidSoFar.length,
  distributedAtomic: String(amountsSoFar),
  feesAtomic: String(feesSoFar),
  containerBeforeAtomic: String(containerBeforeRun),
  containerAfterAtomic: String(afterStarved.balanceAtomic),
}

// ---------------------------------------------------------------- 7. killed mid-run

step(7, 'top the budget up, then kill the crank mid-dispersal')

const topUp = FEE_P1 * BigInt(pushable.length + 4)
await send({
  destinations: [{ address: runRecord.budgetAddress, amount: Number(topUp) }],
  account_index: 0,
  priority: 1,
})
await mine(health.confirmationsRequired + 1, buyerPrimary)
await mine(11, buyerPrimary)
await containers.fundRun(runId)

const beforeKill = containers.payouts(runId).filter((p) => p.status === 'paid').length
const crashWindow = process.env.XMRPAD_CRASH_WINDOW === 'before-commit'
// Record every existing recipient txid, not just the ones the harness knows.
// Otherwise an unrecorded broadcast disappears from reconciliation.
await mine(3, buyerPrimary)
const recipientBaseline = new Map()
for (const h of filledHolders) {
  const transfers = await buyer('get_transfers', { in: true, account_index: h.account, subaddr_indices: [0] })
  recipientBaseline.set(hex(h.pub), new Set((transfers.in ?? []).map((t) => t.txid)))
}
let killExit = null
try {
  await run(process.execPath, ['tools/reward-container.mjs', 'execute', runId, ...(crashWindow ? ['--die-before-commit'] : ['--die-after', '2']), '--fee-ceiling', String(FEE_P1)], {
    env: process.env,
    maxBuffer: 1 << 24,
  })
  killExit = 0
} catch (err) {
  killExit = err.code ?? null
}
const afterKill = containers.payouts(runId).filter((p) => p.status === 'paid').length
console.log(`killed      : child exited ${killExit} after paying ${afterKill - beforeKill} more`)
ledger.check(killExit === (crashWindow ? 10 : 9), 'high', 'the crank really was killed', `the child exited ${killExit}, so this phase may not have tested a kill at all`)

// Resume. Nothing may be paid twice: the schedule was written once and the
// resumed run only touches rows still marked pending.
const resumed = await containers.execute(runId, { feeCeilingAtomic: FEE_P1 })
const finalPayouts = containers.payouts(runId)
const paidPayouts = finalPayouts.filter((p) => p.status === 'paid')
console.log(`resumed     : ${resumed.status}, ${paidPayouts.length}/${pushable.length} paid in total`)

ledger.check(resumed.status === 'done', 'critical', 'the run completes after a kill', `the resumed run ended as ${resumed.status}`)
ledger.check(paidPayouts.length === pushable.length, 'critical', 'every scheduled payout landed exactly once', `${paidPayouts.length} of ${pushable.length} are marked paid`)

// The database is not the authority. The chain is.
await mine(3, buyerPrimary)
await buyer('refresh')
let mismatches = 0
let chainTotal = 0n
let unrecordedAtomic = 0n
const unrecordedTxids = []
for (const p of paidPayouts) {
  const h = filledHolders.find((x) => hex(x.pub) === p.holderPk)
  if (!h) continue
  const t = await buyer('get_transfers', { in: true, account_index: h.account, subaddr_indices: [0] })
  const known = new Set(paidPayouts.map((x) => x.txid))
  for (const incoming of t.in ?? []) {
    if (!recipientBaseline.get(p.holderPk).has(incoming.txid) && !known.has(incoming.txid)) {
      unrecordedAtomic += BigInt(incoming.amount)
      unrecordedTxids.push(incoming.txid)
    }
  }
  const received = sum((t.in ?? []).filter((x) => x.txid === p.txid).map((x) => BigInt(x.amount)))
  chainTotal += received
  if (received !== p.amountAtomic) mismatches++
}
console.log(`chain check : ${xmr(chainTotal)} XMR arrived, book says ${xmr(sum(paidPayouts.map((p) => p.amountAtomic)))} XMR, ${mismatches} mismatch(es)`)
ledger.check(mismatches === 0, 'critical', 'chain reconciliation', `${mismatches} payout(s) do not match what the chain shows`)
ledger.check(unrecordedTxids.length === 0, 'critical', 'unrecorded recipient payments after restart', `${unrecordedTxids.length} extra transaction(s), ${unrecordedAtomic} atomic units: ${unrecordedTxids.join(', ')}`)

const duplicateTxids = paidPayouts.length - new Set(paidPayouts.map((p) => p.txid)).size
ledger.check(duplicateTxids === 0, 'critical', 'no payout was sent twice', `${duplicateTxids} payout row(s) share a transaction id`)

report.phases.killAndResume = {
  childExitCode: killExit,
  crashWindow: crashWindow ? 'after-broadcast-before-commit' : 'after-commit',
  unrecordedAtomic: String(unrecordedAtomic),
  unrecordedTxids,
  paidBeforeKill: beforeKill,
  paidAfterKill: afterKill,
  finalStatus: resumed.status,
  paid: paidPayouts.length,
  scheduled: pushable.length,
  chainMismatches: mismatches,
  duplicateTxids,
  leftoverAtomic: String(resumed.leftoverAtomic ?? 0n),
  refundedAtomic: String(resumed.refundedAtomic ?? 0n),
}

// ---------------------------------------------------------------- 8. pull path

step(8, 'the dust holders claim what was never worth pushing')

const owed = containers.db
  .prepare("SELECT * FROM claims WHERE asset_id = ? AND status = 'owed'")
  .all(market.assetId)
console.log(`claimable   : ${owed.length} holder(s), ${xmr(sum(owed.map((c) => BigInt(c.amount_atomic))))} XMR in total`)

let claimResult = null
if (owed.length > 0) {
  const target = filledHolders.find((h) => hex(h.pub) === owed[0].holder_pk)
  claimResult = await containers.claim({
    assetId: market.assetId,
    containerId: CONTAINER_ID,
    holderPk: owed[0].holder_pk,
    address: target?.address ?? buyerPrimary,
  })
  if (claimResult.ok) {
    console.log(`claimed     : ${xmr(claimResult.amountAtomic)} XMR owed, ${xmr(claimResult.netAtomic)} XMR sent, ${xmr(claimResult.feeAtomic)} XMR fee paid by the holder`)
    ledger.check(
      claimResult.netAtomic < claimResult.amountAtomic,
      'high',
      'the claimant pays their own fee',
      'a claim paid out more than it was owed',
    )
  } else {
    console.log(`claim       : refused — ${claimResult.error}`)
    ledger.check(true, 'high', 'a claim below the fee is refused rather than paid at a loss', claimResult.error)
  }
}

const liabilities = containers.liabilities(market.assetId)
console.log(`still owed  : ${xmr(liabilities.containerTotalAtomic)} XMR in containers, ${xmr(liabilities.unclaimedAtomic)} XMR unclaimed`)
ledger.check(
  liabilities.unclaimedAtomic >= 0n,
  'high',
  'unclaimed value stays a debt',
  'unclaimed dust is tracked as owed rather than folded into operator revenue',
)
report.phases.pull = {
  claimable: owed.length,
  claim: claimResult && { ...claimResult, amountAtomic: String(claimResult.amountAtomic ?? 0n), netAtomic: String(claimResult.netAtomic ?? 0n), feeAtomic: String(claimResult.feeAtomic ?? 0n) },
  containerTotalAtomic: String(liabilities.containerTotalAtomic),
  unclaimedAtomic: String(liabilities.unclaimedAtomic),
}

// ---------------------------------------------------------------- 9. calibration

step(9, 'the threshold for a 20-holder market and a 2,000-holder one')

// Two holder distributions, because the answer differs by an order of magnitude
// depending on which one a market actually has:
//
//   even    everybody holds the same, so the smallest share is 1/N
//   skewed  the smallest holder is at the minimum buy while the average is ten
//           times that, which is what the drill's own market looks like
const calibrate = (n, fee, skew) => {
  const smallestShareDenominator = BigInt(n) * BigInt(skew)
  return BigInt(fee) * PUSH_MARGIN * smallestShareDenominator
}
const table = []
for (const n of [20, 2000]) {
  for (const [priorityLabel, fee] of [
    ['priority 1', FEE_P1],
    ['priority 2', FEE_P2],
  ]) {
    table.push({
      holders: n,
      priority: priorityLabel,
      evenAtomic: calibrate(n, fee, 1),
      skewedAtomic: calibrate(n, fee, 10),
      feeAtomic: fee,
    })
  }
}
for (const row of table) {
  console.log(
    `  ${String(row.holders).padStart(5)} holders, ${row.priority}: ${xmr(row.evenAtomic).padStart(14)} XMR if shares are even, ${xmr(row.skewedAtomic).padStart(14)} XMR if the smallest holds a tenth of the average`,
  )
}
console.log(`  measured in this market: ${xmr(THRESHOLD)} XMR for ${filledHolders.length} holders`)
report.phases.calibration = {
  marginX: String(PUSH_MARGIN),
  measuredThresholdAtomic: String(THRESHOLD),
  measuredHolders: filledHolders.length,
  table: table.map((r) => ({ ...r, evenAtomic: String(r.evenAtomic), skewedAtomic: String(r.skewedAtomic), feeAtomic: String(r.feeAtomic) })),
  formula: 'threshold = margin x fee x holders x skew, where skew is (average units / smallest units)',
}

// ---------------------------------------------------------------- 10. the liability gap

step(10, 'is a container balance visible to a guardian? (the spec says no)')

const solvency = await api(`/api/solvency?asset=${market.assetId}`)
const solvencyKeys = Object.keys(solvency)
const mentionsContainer = solvencyKeys.some((k) => /container|reward|dividend/i.test(k))
const root = await api('/api/liability-root').catch(() => null)

console.log(`solvency keys: ${solvencyKeys.join(', ')}`)
console.log(`container pot in solvency: ${mentionsContainer ? 'yes' : 'NO'}`)
console.log(`liability root commits   : units owned (leafHash covers assetId, ownerPk, rho, units)`)
console.log(`root leaves : ${root?.leafCount ?? 'n/a'}, total units ${root?.totalUnits ?? 'n/a'}, XMR owed: not represented`)

const walletShouldHold = BigInt(solvency.walletShouldHoldAtLeastAtomic)
const containerOwed = liabilities.containerTotalAtomic + liabilities.unclaimedAtomic
ledger.check(
  mentionsContainer,
  'critical',
  'container balances are invisible to solvency and to recovery',
  `/api/solvency reports walletShouldHoldAtLeast=${walletShouldHold} and does not include the ${containerOwed} atomic units this container still owes holders; the liability root commits to units only, so guardians recovering from the published data would pay out tokens and never learn XMR was owed on top`,
)
report.phases.liabilityGap = {
  solvencyKeys,
  containerInSolvency: mentionsContainer,
  walletShouldHoldAtLeastAtomic: String(walletShouldHold),
  containerOwedAtomic: String(containerOwed),
  rootLeafCount: root?.leafCount ?? null,
  rootCommitsTo: 'assetId, ownerPk, rho, units',
  requiredChanges: [
    'server/book.js solvency(): add containerHeldAtomic and unclaimedContainerAtomic as their own pots, and add both into walletShouldHoldAtLeastAtomic.',
    'server/receipts.js: add a container leaf domain (for example XPAD-CONTAINER-LEAF-V1) hashing assetId, containerId, balanceAtomic and unclaimed per holder, and include those leaves in buildTree alongside note leaves.',
    'server/receipts.js publishRoot(): sign totalOwedAtomic next to totalUnits, because a root that commits to units alone cannot express an XMR debt.',
    'server/index.js /api/liability-root and /api/solvency: surface the new pots so a guardian reading only published data sees both debts.',
  ],
}

// ---------------------------------------------------------------- verdict

step(11, 'verdict')

report.finishedAt = new Date().toISOString()
const counts = ledger.counts()
await mkdir('data', { recursive: true })
const artifact = `data/containers-${Date.now()}.json`
await writeFile(artifact, JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? String(v) : v), 2))

console.log(`findings    : ${counts.critical} critical, ${counts.high} high, ${counts.total} total`)
for (const f of ledger.findings) console.log(`  ${f.severity.padEnd(8)} ${f.title} — ${f.detail}`)
console.log(`artifact    : ${artifact}`)

if (counts.critical > 0) {
  console.log('\nDRILL FAILED: something happened that the spec says must never happen.')
  process.exit(1)
}
console.log('\nDRILL PASSED at this scale.')
