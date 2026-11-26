// The proof: real Monero moving through the whole book.
//
// A private regtest chain, two separate wallets (the book's and a buyer's), and
// real transactions for every step. Nothing here is simulated: the buyer signs
// and broadcasts an actual Monero transfer, the watcher detects it after real
// confirmations, and the exit pays real Monero back out to an address the book
// does not control.
//
// Run the book first with XMRPAD_NETWORK=regtest and XMRPAD_WALLET=rpc.
//
//   node tools/regtest-e2e.mjs

import crypto from 'node:crypto'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { quotedBuyLimit, quotedSellFloor } from './slippage-limits.mjs'

const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5192'
const BUYER_RPC = process.env.XMRPAD_BUYER_RPC ?? 'http://127.0.0.1:38086/json_rpc'
const DAEMON = process.env.XMRPAD_DAEMON_URL ?? 'http://127.0.0.1:18181/json_rpc'

const xmr = (a) => (Number(BigInt(a)) / 1e12).toFixed(9)
const step = (n, t) => console.log(`\n=== ${n}. ${t} ===`)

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

async function api(path, options = {}) {
  const res = await fetch(`${BOOK}${path}`, options)
  const body = await res.json()
  if (!res.ok || body.success === false) throw new Error(`${path}: ${body.error ?? res.status}`)
  return body.data
}

const buyer = (m, p) => rpc(BUYER_RPC, m, p)
const daemon = (m, p) => rpc(DAEMON, m, p)

/** Mine blocks so pending transactions confirm. */
async function mine(blocks, address) {
  await daemon('generateblocks', {
    amount_of_blocks: blocks,
    wallet_address: address,
    starting_nonce: 0,
  })
  await buyer('refresh').catch(() => {})
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(label, check, { tries = 30, waitMs = 1000 } = {}) {
  for (let i = 0; i < tries; i++) {
    const value = await check()
    if (value) return value
    await sleep(waitMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

// ---------------------------------------------------------------- setup

const health = await api('/api/health')
if (health.simulated) throw new Error('the book is running the simulated wallet; start it with XMRPAD_WALLET=rpc')
setNetworkByte(health.networkByte)
console.log(`book: network=${health.network} wallet=${health.wallet.mode} height=${health.wallet.height}`)

const buyerAddress = (await buyer('get_address', { account_index: 0, address_index: [0] })).address
const sink = await buyer('create_address', { account_index: 0, label: 'payout sink' })
const sinkAddress = sink.address
const sinkIndex = sink.address_index
console.log('buyer address :', buyerAddress)
console.log('payout sink   :', sinkAddress, '(the book does not control this)')

const buyerBefore = BigInt((await buyer('get_balance', { account_index: 0 })).balance)
console.log('buyer balance :', xmr(buyerBefore), 'XMR')

// ---------------------------------------------------------------- 1. market

step(1, 'create a market and pay its fee with real Monero')
const market = await api('/api/market', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'Regtest Proof', symbol: 'PROOF' }),
})
console.log('fee address   :', market.payTo)
console.log('fee amount    :', xmr(market.feeAtomic), 'XMR')

const feeTx = await buyer('transfer', {
  destinations: [{ address: market.payTo, amount: Number(BigInt(market.feeAtomic)) }],
  account_index: 0,
  priority: 1,
  get_tx_key: true,
})
console.log('fee tx        :', feeTx.tx_hash)
await mine(health.confirmationsRequired + 1, buyerAddress)

await waitFor('the market to go live', async () => {
  const m = await api(`/api/token?asset=${market.assetId}`)
  return m.status === 'active'
})
console.log('market status : active (the fee confirmed on chain)')

// ---------------------------------------------------------------- 2. buy

step(2, 'sign an order, pay its subaddress, watch it fill')
const keySeed = crypto.randomBytes(32)
const priv = privateKeyFromSeed(keySeed)
const pub = rawPublicKey(crypto.createPublicKey(priv))
const rho = crypto.randomBytes(32)
const SPEND = 5_000_000_000_000n // 5 XMR

const orderOp = signOp(
  encodeOrderBody({
    assetId: unhex(market.assetId),
    buyerPk: pub,
    rho,
    // The quote for SPEND plus 5% (docs/slippage.md).
    maxPricePerUnit: await quotedBuyLimit(api, market.assetId, SPEND),
    refundTo: sinkAddress,
  }),
  priv,
)
const placed = await api('/api/order', {
  method: 'POST',
  headers: { 'content-type': 'text/plain' },
  body: hex(orderOp),
})
console.log('order id      :', placed.orderId)
console.log('pay to        :', placed.payTo)

const buyTx = await buyer('transfer', {
  destinations: [{ address: placed.payTo, amount: Number(SPEND) }],
  account_index: 0,
  priority: 1,
  get_tx_key: true,
})
console.log('buy tx        :', buyTx.tx_hash, `(${xmr(SPEND)} XMR)`)

await mine(health.confirmationsRequired + 1, buyerAddress)
const filled = await waitFor('the order to fill', async () => {
  const o = await api(`/api/order/${placed.orderId}`)
  if (o.status === 'awaiting_payment') return null
  return o
}, { tries: 60 })

console.log('order status  :', filled.status)
if (filled.status !== 'filled') throw new Error(`the order did not fill: ${filled.reason}`)
console.log('units bought  :', filled.unitsFilled)
console.log('spent         :', xmr(filled.spentAtomic), 'XMR')
console.log('change sent   :', xmr(filled.refundAtomic), 'XMR')

// ---------------------------------------------------------------- 3. sell

step(3, 'sell the note and take real Monero back out')
const solvencyBefore = await api(`/api/solvency?asset=${market.assetId}`)
console.log('reserve       :', xmr(solvencyBefore.reserveAtomic), 'XMR')
console.log('owed if all exit:', xmr(solvencyBefore.collectiveExitAtomic), 'XMR')
console.log('shortfall     :', xmr(solvencyBefore.shortfallAtomic), 'XMR')

// A note becomes sellable only once its deposit reaches exit finality, which is
// deeper than the fill depth. Mine the difference (plus one) before selling.
const finality = Number(health.exitFinalityConfirmations ?? health.confirmationsRequired)
const extra = finality - (health.confirmationsRequired + 1) + 1
if (extra > 0) await mine(extra, buyerAddress)
await sleep(3000)

const exitOp = signOp(
  encodeExitBody({
    assetId: unhex(market.assetId),
    value: BigInt(filled.unitsFilled),
    ownerPk: pub,
    rho,
    unitsToSell: BigInt(filled.unitsFilled),
    minProceeds: await quotedSellFloor(api, market.assetId, filled.unitsFilled),
    spendMarker: spendMarkerFor(rho, pub),
    notAfterHeight: 0n,
    payoutTo: sinkAddress,
  }),
  priv,
)
// The book counts confirmations from its own wallet, which refreshes on its own
// schedule, so retry while the only objection is exit finality.
let exit
for (let i = 0; ; i++) {
  try {
    exit = await api('/api/exit', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: hex(exitOp),
    })
    break
  } catch (err) {
    if (i >= 30 || !/becomes sellable once/.test(err.message)) throw err
    await sleep(3000)
  }
}
console.log('exit status   :', exit.status)
if (exit.status !== 'paid') throw new Error(`the payout failed: ${exit.reason}`)
console.log('payout tx     :', exit.txid)
console.log('paid out      :', xmr(exit.payoutAtomic), 'XMR to', exit.payoutTo)

await mine(3, buyerAddress)
await buyer('refresh')

// ---------------------------------------------------------------- 4. audit

step(4, 'check the money against the chain, not against the book')
const sinkTransfers = await buyer('get_transfers', {
  in: true,
  account_index: 0,
  subaddr_indices: [sinkIndex],
})
const received = (sinkTransfers.in ?? []).reduce((sum, t) => sum + BigInt(t.amount), 0n)
console.log('sink received :', xmr(received), 'XMR across', (sinkTransfers.in ?? []).length, 'transfer(s)')

const expected = BigInt(exit.payoutAtomic) + BigInt(filled.refundAtomic)
if (received !== expected) {
  throw new Error(`the chain shows ${received} at the sink, the book claimed ${expected}`)
}
console.log('MATCH         : the chain agrees with the book, to the piconero')

const roundTrip = BigInt(filled.spentAtomic) - BigInt(exit.payoutAtomic)
console.log('round-trip cost:', xmr(roundTrip), 'XMR (fees, as designed)')
if (roundTrip <= 0n) throw new Error('a buy then immediate sell made money, which would drain the reserve')

const after = await api(`/api/solvency?asset=${market.assetId}`)
console.log('shortfall after:', xmr(after.shortfallAtomic), 'XMR')
if (BigInt(after.shortfallAtomic) !== 0n) throw new Error('the book is insolvent after the round trip')

const doubleSpend = await fetch(`${BOOK}/api/exit`, {
  method: 'POST',
  headers: { 'content-type': 'text/plain' },
  body: hex(exitOp),
})
const dsBody = await doubleSpend.json()
console.log('replayed exit :', dsBody.error ?? 'ACCEPTED (this would be a bug)')
if (dsBody.success !== false) throw new Error('the same note was sold twice')

console.log('\nALL CHECKS PASSED with real Monero transactions on a private chain.')
