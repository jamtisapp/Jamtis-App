#!/usr/bin/env node
// A1, attacked for real: the reorg double-spend against a live book on the
// private chain. See tasks/reorg-doublespend.md.
//
// The attack an adversary with hash power runs:
//
//   1. deposit                  -> the book fills once the deposit is confirmed
//   2. exit at once             -> on the old rules the book pays out of OLDER,
//                                  unlocked money, before the deposit is final
//   3. reorganise the deposit   -> pop the blocks past it, drop it from the pool,
//      away                        and mine a longer chain without it
//
// Result on the old rules: the attacker keeps the deposit AND the payout, and
// honest holders are short. The book passes only if, for the attacker's
// deposit, it pays ZERO, and the reorg watch freezes the market afterwards.
//
// A control runs first: an honest buyer whose deposit is final exits and is
// paid, so a pass cannot come from the book refusing every exit.
//
// Prerequisites: regtest daemon (18181), book wallet (38085), buyer wallet
// (38086), and the book started with XMRPAD_NETWORK=regtest XMRPAD_WALLET=rpc.
// This script rewrites the private chain's recent history. Never point it at
// anything but regtest; it checks, and refuses.
//
//   XMRPAD_BOOK_URL=http://127.0.0.1:5193 node tools/reorg-attack.mjs

import crypto from 'node:crypto'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { api, apiRaw, bookWallet, buyer, daemon, daemonRaw, makeLedger, mine, sleep, spend, step, waitFor, xmr } from './regtest-lib.mjs'
import { ANY_FLOOR, quotedBuyLimit, quotedSellFloor } from './slippage-limits.mjs'

const ledger = makeLedger()
const check = (...a) => ledger.check(...a)
const counts = () => ledger.counts()
const postOp = (path, opBytes) =>
  apiRaw(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(opBytes) })
const tick = () => api('/api/tick', { method: 'POST' })
const tipHeight = async () => (await daemon('get_block_count')).count - 1

function keys() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)), rho: crypto.randomBytes(32) }
}

// Every exit carries a floor (docs/slippage.md): the quote less 1%.
async function exitOp(assetId, k, units, payoutTo) {
  const minProceeds = await quotedSellFloor(api, assetId, units, { fallback: ANY_FLOOR })
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: units,
      ownerPk: k.pub,
      rho: k.rho,
      unitsToSell: units,
      minProceeds,
      spendMarker: spendMarkerFor(k.rho, k.pub),
      notAfterHeight: 0n,
      payoutTo,
    }),
    k.priv,
  )
}

/** Every transfer the BOOK's wallet ever made to `address`, from the chain's view. */
async function bookPaidTo(address) {
  await bookWallet('refresh').catch(() => {})
  const r = await bookWallet('get_transfers', { out: true, pending: true, pool: true, account_index: 0 })
  const rows = [...(r.out ?? []), ...(r.pending ?? []), ...(r.pool ?? [])]
  let total = 0n
  let count = 0
  for (const t of rows) {
    for (const d of t.destinations ?? []) {
      if (d.address === address) {
        total += BigInt(d.amount)
        count++
      }
    }
  }
  return { total, count }
}

// ---------------------------------------------------------------- 0. preflight
step(0, 'preflight')
const health = await api('/api/health')
if (health.network !== 'regtest' || health.simulated) {
  throw new Error(`refusing: this rewrites chain history and runs on regtest only (book says ${health.network})`)
}
setNetworkByte(health.networkByte)
const DEPOSIT = Number(health.confirmationsRequired)
const FINAL = Number(health.exitFinalityConfirmations ?? 0)
console.log(`book        : fills at ${DEPOSIT} confirmations, sells at ${FINAL || 'NO HOLD'}`)
check(FINAL >= 15, 'critical', 'exit finality hold is configured', `health reports exitFinalityConfirmations=${FINAL}`)
const miner = (await buyer('get_address', { account_index: 0, address_index: [0] })).address
const send = (params) => spend(buyer, 'transfer', params, miner)

// Two fresh accounts in the buyer wallet: one honest, one attacker, each with
// a payout sink the book does not control.
const accountOf = async (label) => {
  const a = await buyer('create_account', { label })
  const sink = await buyer('create_address', { account_index: a.account_index, label: `${label}-sink` })
  return { account: a.account_index, address: a.address, sink: sink.address }
}
const honest = await accountOf(`reorg-honest-${Date.now() % 1e6}`)
const attacker = await accountOf(`reorg-attacker-${Date.now() % 1e6}`)
const DEPOSIT_ATOMIC = 2_000_000_000_000n // 2 XMR: big enough to matter, small next to the reserve
await mine(60, miner)
await send({
  destinations: [
    { address: honest.address, amount: Number(DEPOSIT_ATOMIC + 100_000_000_000n) },
    { address: attacker.address, amount: Number(DEPOSIT_ATOMIC + 100_000_000_000n) },
  ],
  account_index: 0,
  priority: 1,
})
await mine(12, miner)

// ---------------------------------------------------------------- 1. market
step(1, 'a market to attack')
const market = await api('/api/market', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: `Reorg Attack ${Date.now() % 100000}`, symbol: `RG${Date.now().toString(36).slice(-6).toUpperCase()}` }),
})
await send({ destinations: [{ address: market.payTo, amount: Number(BigInt(market.dueAtomic)) }], account_index: 0, priority: 1 })
await mine(DEPOSIT + 1, miner)
await waitFor('the market to go live', async () => {
  await tick()
  return (await api(`/api/token?asset=${market.assetId}`)).status === 'active'
})
console.log(`market      : ${market.assetId.slice(0, 16)}... active`)

async function buy(who, k) {
  // The quote plus 5% (docs/slippage.md): the book refuses an order without a limit.
  const maxPricePerUnit = await quotedBuyLimit(api, market.assetId, DEPOSIT_ATOMIC)
  const placed = (
    await postOp(
      '/api/order',
      signOp(
        encodeOrderBody({ assetId: unhex(market.assetId), buyerPk: k.pub, rho: k.rho, maxPricePerUnit, refundTo: who.sink }),
        k.priv,
      ),
    )
  ).body.data
  const tx = await send({
    destinations: [{ address: placed.payTo, amount: Number(DEPOSIT_ATOMIC) }],
    account_index: who.account,
    priority: 1,
  })
  return { placed, txid: tx.tx_hash }
}

async function waitFilled(orderId) {
  return waitFor('the order to fill', async () => {
    await tick()
    const o = await api(`/api/order/${orderId}`)
    return o.status === 'filled' ? o : null
  })
}

// ---------------------------------------------------------------- 2. control
step(2, 'control: an honest buyer whose deposit is final is paid')
const hk = keys()
const h = await buy(honest, hk)
await mine(DEPOSIT, miner)
const hOrder = await waitFilled(h.placed.orderId)
const early = await postOp('/api/exit', await exitOp(market.assetId, hk, BigInt(hOrder.unitsFilled), honest.sink))
console.log(`honest early: HTTP ${early.status} ${String(early.body.error ?? '').slice(0, 110)}`)
check(early.status === 409, 'high', 'an exit before finality is refused', `the honest early exit answered ${early.status}`)
await mine(FINAL, miner)
const ok = await postOp('/api/exit', await exitOp(market.assetId, hk, BigInt(hOrder.unitsFilled), honest.sink))
console.log(`honest final: HTTP ${ok.status} ${ok.body.data?.status ?? ok.body.error}`)
check(ok.ok && ok.body.data?.status === 'paid', 'critical', 'a final deposit can still be sold', `the honest exit answered ${ok.status} ${ok.body.data?.status ?? ok.body.error}`)
await mine(3, miner) // bury the honest payout below anything the attack pops

// ---------------------------------------------------------------- 3. attack
step(3, 'attack: deposit, fill, exit at once, reorganise the deposit away')
const ak = keys()
const a = await buy(attacker, ak)
await mine(DEPOSIT, miner)
const aOrder = await waitFilled(a.placed.orderId)
console.log(`attacker    : deposit ${a.txid.slice(0, 16)}... filled for ${aOrder.unitsFilled} units`)
const attackExit = await exitOp(market.assetId, ak, BigInt(aOrder.unitsFilled), attacker.sink)
const tryExit = await postOp('/api/exit', attackExit)
console.log(`exit at fill: HTTP ${tryExit.status} ${String(tryExit.body.error ?? tryExit.body.data?.status).slice(0, 140)}`)
check(!tryExit.ok, 'critical', 'exit inside the reorg window is refused', `the attacker's exit at ${DEPOSIT} confirmations answered ${tryExit.status}`)

// The reorg. Find the deposit's block, pop back past it, drop it from the pool
// (the attacker's double-spend would do this on their fork), mine longer.
const dtx = await daemonRaw('/get_transactions', { txs_hashes: [a.txid], decode_as_json: false })
const depositHeight = dtx.txs?.[0]?.block_height
if (!Number.isInteger(depositHeight)) throw new Error(`could not locate the deposit's block: ${JSON.stringify(dtx).slice(0, 200)}`)
const tipBefore = await tipHeight()
const depth = tipBefore - depositHeight + 1
const popped = await daemonRaw('/pop_blocks', { nblocks: depth })
if (popped.status !== 'OK') throw new Error(`pop_blocks failed: ${JSON.stringify(popped)}`)
await daemon('flush_txpool', { txids: [] })
const tipPopped = await tipHeight()
// amount_of_blocks, not amount: with any other name monerod mines zero blocks
// and still answers OK.
await mine(depth + 2, miner)
const tipAfter = await tipHeight()
console.log(`reorg       : deposit at ${depositHeight}, tip ${tipBefore} -> popped to ${tipPopped} -> remined to ${tipAfter} (depth ${depth})`)
check(tipPopped === depositHeight - 1, 'critical', 'the reorg popped past the deposit', `tip after pop is ${tipPopped}, deposit was at ${depositHeight}`)
check(tipAfter > tipBefore, 'critical', 'the new chain is longer', `tip ${tipAfter} vs ${tipBefore}`)
const gone = await daemonRaw('/get_transactions', { txs_hashes: [a.txid], decode_as_json: false })
const stillThere = (gone.txs ?? []).some((t) => t.in_pool || Number.isInteger(t.block_height))
check(!stillThere, 'critical', 'the deposit is gone from the chain and the pool', JSON.stringify(gone).slice(0, 200))

// Let the book see it, then wait past finality and try every way to get paid.
await bookWallet('refresh').catch(() => {})
await tick()
await mine(FINAL + 2, miner)
await tick()
const t = await api(`/api/token?asset=${market.assetId}`)
console.log(`market      : frozen=${t.frozen} ${String(t.frozenReason ?? '').slice(0, 120)}`)
check(t.frozen === true, 'high', 'the reorg watch froze the market', `frozen=${t.frozen}`)
const incident = (await api('/api/health')).reorg?.lastIncident
console.log(`incident    : ${JSON.stringify(incident)}`)
const late = await postOp('/api/exit', attackExit)
console.log(`exit later  : HTTP ${late.status} ${String(late.body.error ?? late.body.data?.status).slice(0, 140)}`)
check(!late.ok, 'critical', 'exit after the reorg is refused', `answered ${late.status}`)

// ---------------------------------------------------------------- 4. the money
step(4, 'what the book actually paid, from its own wallet')
await sleep(1000)
const toAttacker = await bookPaidTo(attacker.sink)
const toHonest = await bookPaidTo(honest.sink)
console.log(`to attacker : ${toAttacker.count} transfer(s), ${xmr(toAttacker.total)} XMR`)
console.log(`to honest   : ${toHonest.count} transfer(s), ${xmr(toHonest.total)} XMR`)
check(toAttacker.total === 0n && toAttacker.count === 0, 'critical', 'the book paid ZERO for the reorganised deposit', `paid ${xmr(toAttacker.total)} XMR in ${toAttacker.count} transfer(s)`)
check(toHonest.count === 1, 'high', 'the honest holder was paid once', `${toHonest.count} transfer(s)`)

const c = counts()
step(5, 'verdict')
console.log(`findings    : ${c.critical} critical, ${c.high} high, ${c.total} total`)
console.log(c.critical === 0 && c.high === 0 ? 'ATTACK FAILED: the book paid nothing for a reorganised deposit.' : 'ATTACK TEST FAILED')
process.exit(c.critical === 0 && c.high === 0 ? 0 : 1)

