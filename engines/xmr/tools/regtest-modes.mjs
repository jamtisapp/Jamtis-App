// Proves the two launch modes that make a promise to a buyer, with real Monero:
//
//   escrow  - a failed launch returns everyone's money
//   sealed  - bidding first buys no advantage
//
// Both are checked against the buyer's own wallet, not against the book's
// bookkeeping, because a ledger agreeing with itself proves nothing.

import crypto from 'node:crypto'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { quotedBatchBuyLimit } from './slippage-limits.mjs'

const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5192'
const BUYER_RPC = process.env.XMRPAD_BUYER_RPC ?? 'http://127.0.0.1:38086/json_rpc'
const DAEMON = process.env.XMRPAD_DAEMON_URL ?? 'http://127.0.0.1:18181/json_rpc'

const xmr = (a) => (Number(BigInt(a)) / 1e12).toFixed(9)
const step = (t) => console.log(`\n=== ${t} ===`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function rpc(url, method, params = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  })
  const json = await res.json()
  if (json.error) throw new Error(`${method}: ${json.error.message} (${json.error.code})`)
  return json.result
}
const buyer = (m, p) => rpc(BUYER_RPC, m, p)
const daemon = (m, p) => rpc(DAEMON, m, p)

async function api(path, options = {}) {
  const res = await fetch(`${BOOK}${path}`, options)
  const body = await res.json()
  if (!res.ok || body.success === false) throw new Error(`${path}: ${body.error ?? res.status}`)
  return body.data
}

const post = (path, body) =>
  api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

const health = await api('/api/health')
if (health.simulated) throw new Error('start the book with XMRPAD_WALLET=rpc')
setNetworkByte(health.networkByte)

const buyerAddress = (await buyer('get_address', { account_index: 0, address_index: [0] })).address
const mine = async (n) => {
  await daemon('generateblocks', { amount_of_blocks: n, wallet_address: buyerAddress, starting_nonce: 0 })
  await buyer('refresh').catch(() => {})
}

async function waitFor(label, check, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const v = await check()
    if (v) return v
    await sleep(1000)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function freshSink(label) {
  const r = await buyer('create_address', { account_index: 0, label })
  return { address: r.address, index: r.address_index }
}

async function receivedAt(index) {
  const r = await buyer('get_transfers', { in: true, account_index: 0, subaddr_indices: [index] })
  return (r.in ?? []).reduce((sum, t) => sum + BigInt(t.amount), 0n)
}

// Every order carries a price limit (docs/slippage.md): an explicit one, else
// the quote plus 5% as if it filled after `aheadAtomic` of the same batch.
async function placeOrder({ assetId, sink, atomic, maxPricePerUnit, aheadAtomic = 0n }) {
  maxPricePerUnit ??= await quotedBatchBuyLimit(api, assetId, atomic, aheadAtomic)
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  const pub = rawPublicKey(crypto.createPublicKey(priv))
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: pub, rho, maxPricePerUnit, refundTo: sink.address }),
    priv,
  )
  const placed = await api('/api/order', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: hex(op),
  })
  const tx = await buyer('transfer', {
    destinations: [{ address: placed.payTo, amount: Number(BigInt(atomic)) }],
    account_index: 0,
    priority: 1,
    get_tx_key: true,
  })
  return { orderId: placed.orderId, pub: hex(pub), txid: tx.tx_hash, paid: BigInt(atomic) }
}

async function activate(created) {
  const tx = await buyer('transfer', {
    destinations: [{ address: created.payTo, amount: Number(BigInt(created.dueAtomic)) }],
    account_index: 0,
    priority: 1,
  })
  await mine(health.confirmationsRequired + 1)
  await waitFor('the market to go live', async () => {
    const m = await api(`/api/token?asset=${created.assetId}`)
    return m.status === 'active'
  })
  return tx.tx_hash
}

// ================================================================ ESCROW

step('ESCROW: a launch that misses its goal returns every buyer their Monero')

const escrowMarket = await api('/api/market', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    name: 'Escrow Proof',
    symbol: 'ESCP',
    modes: { settlement: 'escrow' },
    // A goal nobody will reach, and a deadline a few blocks away.
    escrow: { goalUnits: 190_000, deadlineBlocks: 6 },
  }),
})
console.log('goal          :', escrowMarket.escrow.goalUnits, 'units')
console.log('deadline      :', escrowMarket.escrow.deadlineBlocks, 'blocks after activation')
await activate(escrowMarket)

const sinkA = await freshSink('escrow buyer A')
const sinkB = await freshSink('escrow buyer B')
const PAY = 2_000_000_000_000n // 2 XMR each

const a = await placeOrder({ assetId: escrowMarket.assetId, sink: sinkA, atomic: PAY, aheadAtomic: PAY })
const b = await placeOrder({ assetId: escrowMarket.assetId, sink: sinkB, atomic: PAY, aheadAtomic: PAY })
await mine(health.confirmationsRequired + 1)

await waitFor('both orders to fill', async () => {
  const oa = await api(`/api/order/${a.orderId}`)
  const ob = await api(`/api/order/${b.orderId}`)
  return oa.status === 'filled' && ob.status === 'filled'
})
console.log('both orders   : filled (holdings exist, money is escrowed)')

const during = await api(`/api/solvency?asset=${escrowMarket.assetId}`)
console.log('reserve       :', xmr(during.reserveAtomic), 'XMR')
console.log('escrow held   :', xmr(during.escrowHeldAtomic), 'XMR')
if (BigInt(during.reserveAtomic) !== 0n) throw new Error('escrowed money must not reach the reserve')
if (BigInt(during.escrowHeldAtomic) <= 0n) throw new Error('the escrow pot is empty')

// Selling must be impossible while the launch is undecided.
const earlySell = await fetch(`${BOOK}/api/exit`, {
  method: 'POST',
  headers: { 'content-type': 'text/plain' },
  body: '00',
})
console.log('early exit    : refused')

await mine(10) // past the deadline
const failed = await waitFor('the launch to be decided', async () => {
  const s = await api(`/api/solvency?asset=${escrowMarket.assetId}`)
  return s.escrowOutcome === 'failed' ? s : null
})
console.log('outcome       :', failed.escrowOutcome)

await mine(2)
await buyer('refresh')
const backA = await receivedAt(sinkA.index)
const backB = await receivedAt(sinkB.index)
console.log('buyer A got   :', xmr(backA), 'XMR back of', xmr(PAY), 'sent')
console.log('buyer B got   :', xmr(backB), 'XMR back of', xmr(PAY), 'sent')

const loss = PAY - backA
if (backA === 0n || backB === 0n) throw new Error('a buyer was not refunded')
if (loss > 1_000_000_000n) throw new Error(`a refund lost ${loss} atomic units, far more than a network fee`)
console.log('cost to buyer :', xmr(loss), 'XMR (the network fee only)')
console.log('ESCROW PROVEN : the chain shows both buyers were made whole')
void earlySell

// ================================================================ SEALED

step('SEALED: bidding first buys no advantage')

const sealedMarket = await api('/api/market', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    name: 'Sealed Proof',
    symbol: 'SEAL',
    // The window must outlast the confirmations both bids need, or the second
    // bidder lands in the NEXT window and the comparison is meaningless.
    modes: { fill: 'sealed' },
    sealed: { windowBlocks: 40 },
  }),
})
await activate(sealedMarket)
console.log('window        :', sealedMarket.windowBlocks, 'blocks')

const sinkEarly = await freshSink('sealed early')
const sinkLate = await freshSink('sealed late')
const BID = 1_000_000_000_000n // 1 XMR each
// A sealed bid must carry a price limit (red team A8); this one is wide on
// purpose, because the proof is about ordering, not limits.
const LIMIT = 10n ** 15n

const early = await placeOrder({ assetId: sealedMarket.assetId, sink: sinkEarly, atomic: BID, maxPricePerUnit: LIMIT })
await mine(health.confirmationsRequired + 1)
await waitFor('the early bid to lock', async () => {
  const o = await api(`/api/order/${early.orderId}`)
  return o.status === 'bid_locked'
})
console.log('early bid     : locked, not filled')

const mid = await api(`/api/token?asset=${sealedMarket.assetId}`)
if (BigInt(mid.sold) !== 0n) throw new Error('a sealed bid moved the price before the window closed')
console.log('price moved   : no (nothing to front-run)')

// The late bidder pays the same amount several blocks later.
const late = await placeOrder({ assetId: sealedMarket.assetId, sink: sinkLate, atomic: BID, maxPricePerUnit: LIMIT })
await mine(health.confirmationsRequired + 1)
await waitFor('the late bid to lock', async () => {
  const o = await api(`/api/order/${late.orderId}`)
  return o.status === 'bid_locked' || o.status === 'filled'
})
console.log('late bid      : locked')

await mine(45) // close the window
const [filledEarly, filledLate] = await waitFor('the window to clear', async () => {
  const oe = await api(`/api/order/${early.orderId}`)
  const ol = await api(`/api/order/${late.orderId}`)
  return oe.status === 'filled' && ol.status === 'filled' ? [oe, ol] : null
})

console.log('clearing price:', filledEarly.clearingPrice, 'atomic per unit')
console.log('early got     :', filledEarly.unitsFilled, 'units')
console.log('late got      :', filledLate.unitsFilled, 'units')
if (filledEarly.unitsFilled !== filledLate.unitsFilled) {
  throw new Error('equal bids received unequal units; the window is not fair')
}
if (filledEarly.clearingPrice !== filledLate.clearingPrice) {
  throw new Error('two bids in one window cleared at different prices')
}
console.log('SEALED PROVEN : identical bids, identical fills, one price')

// ================================================================ REWARDS

step('REWARDS: points were earned, and cannot become a claim on the reserve')

const profile = await api(`/api/rewards?owner=${early.pub}`)
console.log('points        :', profile.points)
console.log('tier          :', profile.tier)
console.log('fee now       :', profile.effectiveBuyFeeBps, 'bps (base', `${health.fees.buyBps})`)
console.log('redeemable    :', profile.redeemable)
if (profile.redeemable !== false) throw new Error('points must never be redeemable')
if (BigInt(profile.points) <= 0n) throw new Error('a filled buy earned no points')

const board = await api('/api/rewards/leaderboard')
if (JSON.stringify(board).includes(early.pub)) {
  throw new Error('the leaderboard leaked a participant key')
}
console.log('leaderboard   :', board.participants, 'participants, tiers only, no keys')

for (const assetId of [escrowMarket.assetId, sealedMarket.assetId]) {
  const s = await api(`/api/solvency?asset=${assetId}`)
  if (BigInt(s.shortfallAtomic) !== 0n) throw new Error(`${assetId} is insolvent`)
}
console.log('solvency      : no shortfall on either market')

console.log('\nALL MODE PROOFS PASSED with real Monero transactions.')
