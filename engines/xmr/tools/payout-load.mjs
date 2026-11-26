// Stagenet payout load test: many exits landing within a few blocks.
//
//   node tools/payout-load.mjs setup   create a market, place N orders and pay each from
//                                      its own pre-split output (load-generator account)
//   node tools/payout-load.mjs fire    once the notes are sellable: submit every exit as
//                                      fast as the book accepts them, then watch until all
//                                      are paid; measures time-to-paid and queue depth and
//                                      checks no double payment and solvency throughout
//
// Resumable: data/stagenet-run/state-load.json. Results append to docs/stagenet-run.md.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { ANY_FLOOR, quotedBatchBuyLimit, quotedBatchSellFloor } from './slippage-limits.mjs'

const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5190'
const WALLET = process.env.XMRPAD_USER_RPC ?? 'http://127.0.0.1:38084/json_rpc'
const ACCOUNT = Number(process.env.XMRPAD_LOAD_ACCOUNT ?? 5)
const N = Number(process.env.XMRPAD_LOAD_N ?? 55)
const BUY = BigInt(process.env.XMRPAD_LOAD_BUY_ATOMIC ?? 320_000_000) // 0.00032
const STATE_FILE = path.resolve(process.env.XMRPAD_LOAD_STATE ?? 'data/stagenet-run/state-load.json')
const LOG_FILE = path.resolve('docs/stagenet-run.md')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(9)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { notes: [] }
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, (k, v) => (typeof v === 'bigint' ? String(v) : v), 2))
const md = (t) => {
  fs.appendFileSync(LOG_FILE, t.endsWith('\n') ? t : t + '\n')
  console.log(t)
}

async function rpc(method, params = {}) {
  const j = await (await fetch(WALLET, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }), signal: AbortSignal.timeout(120000) })).json()
  if (j.error) throw new Error(`${method}: ${j.error.message}`)
  return j.result
}

async function call(p, init = {}) {
  for (let i = 0; ; i++) {
    try {
      // Operator-only health fields need the token (audit/leak-audit.md).
      const headers = { ...(process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}), ...(init.headers ?? {}) }
      const res = await fetch(BOOK + p, { ...init, headers, signal: AbortSignal.timeout(60000) })
      const body = await res.json().catch(() => ({}))
      if (res.status === 503 && /daemon cannot be read|solvency unknown|do not agree|payouts are paused/.test(body.error ?? '') && i < 45) {
        await sleep(10000)
        continue
      }
      if (res.status === 429 && i < 200) {
        await sleep(2000)
        continue
      }
      return { status: res.status, data: body.data, error: body.error }
    } catch (err) {
      if (i >= 45) throw err
      await sleep(10000)
    }
  }
}
const ok = async (p, init) => {
  const r = await call(p, init)
  if (r.status >= 400) throw new Error(`${p}: ${r.status} ${r.error}`)
  return r.data
}
const post = (p, op) => call(p, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })

const keys = (seedHex) => {
  const priv = privateKeyFromSeed(unhex(seedHex))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function setup() {
  const h = await ok('/api/health')
  if (h.network !== 'stagenet' || h.simulated) throw new Error('refusing: not a real stagenet book')
  setNetworkByte(h.networkByte)
  state.payTo = state.payTo ?? (await rpc('get_address', { account_index: ACCOUNT, address_index: [0] })).address
  if (!state.assetId) {
    const symbol = 'LD' + crypto.randomBytes(2).toString('hex').toUpperCase().replace(/\d/g, (d) => 'ABCDEFGHIJ'[d])
    const created = await ok('/api/market', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Payout Load', symbol }) })
    state.assetId = created.assetId
    save()
    const t = await rpc('transfer', { destinations: [{ address: created.payTo, amount: Number(created.dueAtomic ?? created.feeAtomic) }], account_index: 0, priority: 0 })
    state.createTx = t.tx_hash
    save()
    md(`\n## Payout load test, setup ${stamp()}\n\n- market ${symbol} \`${state.assetId}\`, create fee tx ${t.tx_hash}`)
  }
  for (let i = 0; ; i++) {
    const m = await ok(`/api/token?asset=${state.assetId}`)
    if (m.status === 'active') break
    if (i > 180) throw new Error('market never activated')
    await sleep(30000)
  }
  while (state.notes.length < N) {
    const seed = hex(crypto.randomBytes(32))
    const k = keys(seed)
    const rho = crypto.randomBytes(32)
    // The quote plus 5% as if this buy filled last of all N (docs/slippage.md).
    const maxPricePerUnit = await quotedBatchBuyLimit(ok, state.assetId, BUY, BUY * BigInt(N - 1))
    const op = signOp(encodeOrderBody({ assetId: unhex(state.assetId), buyerPk: k.pub, rho, maxPricePerUnit, refundTo: state.payTo }), k.priv)
    const r = await post('/api/order', op)
    if (r.status >= 400) throw new Error(`order ${state.notes.length}: ${r.status} ${r.error}`)
    let tx
    for (let j = 0; ; j++) {
      try {
        tx = await rpc('transfer', { destinations: [{ address: r.data.payTo, amount: Number(BUY) }], account_index: ACCOUNT, priority: 0 })
        break
      } catch (err) {
        if (!/unlocked|not enough/i.test(err.message) || j > 60) throw err
        await sleep(30000)
      }
    }
    state.notes.push({ seed, rho: hex(rho), orderId: r.data.orderId, depositTx: tx.tx_hash })
    save()
    console.log(`order ${state.notes.length}/${N} paid ${tx.tx_hash.slice(0, 12)}`)
  }
  md(`- ${N} orders placed and paid from ${N} separate pre-split outputs (load-generator account ${ACCOUNT}), ${xmr(BUY)} each`)
}

async function fire() {
  const h0 = await ok('/api/health')
  setNetworkByte(h0.networkByte)
  // Everything must be sellable before the burst, or the test measures the
  // finality wait instead of the payout path.
  for (let pass = 0; ; pass++) {
    let waiting = 0
    for (const n of state.notes) {
      const o = await ok(`/api/order/${n.orderId}`)
      if (o.status === 'filled') n.units = String(o.unitsFilled)
      if (o.status !== 'filled' || Number(o.confirmations ?? 0) < Number(h0.exitFinalityConfirmations ?? 15)) waiting++
    }
    save()
    if (waiting === 0) break
    if (pass > 120) throw new Error(`${waiting} notes never became sellable`)
    console.log(`  ${waiting}/${state.notes.length} notes not yet sellable; waiting`)
    await sleep(30000)
  }
  const before = await ok('/api/solvency')
  const t0 = Date.now()
  const samples = []
  let watching = true
  const watcher = (async () => {
    while (watching) {
      const h = await call('/api/health').catch(() => null)
      const p = h?.data?.payouts ?? h?.data?.unpaidPayouts ?? null
      const sol = h?.data?.solvency
      samples.push({ t: Date.now() - t0, payouts: p, solvent: sol?.solvent ?? null, unlocked: h?.data?.wallet?.unlockedAtomic ?? null })
      await sleep(5000)
    }
  })()

  // Each exit's floor: the quote less 1% as if it settled last of the burst
  // (docs/slippage.md). Quoted before the burst so the burst stays a burst.
  const burstUnits = state.notes.filter((n) => n.exit?.status !== 'paid').reduce((t, n) => t + BigInt(n.units), 0n)
  const floors = new Map()
  for (const n of state.notes) {
    if (n.exit?.status !== 'paid') floors.set(n.rho, await quotedBatchSellFloor(ok, state.assetId, n.units, burstUnits - BigInt(n.units), { fallback: ANY_FLOOR }))
  }
  // The burst: every exit submitted back to back.
  const results = await Promise.all(
    state.notes.map(async (n, i) => {
      if (n.exit?.status === 'paid') return n.exit
      const k = keys(n.seed)
      const rho = unhex(n.rho)
      const op = signOp(
        encodeExitBody({ assetId: unhex(state.assetId), value: BigInt(n.units), ownerPk: k.pub, rho, unitsToSell: BigInt(n.units), minProceeds: floors.get(n.rho), spendMarker: spendMarkerFor(rho, k.pub), notAfterHeight: 0n, payoutTo: state.payTo }),
        k.priv,
      )
      await sleep(i * 50)
      const sentAt = Date.now() - t0
      const r = await post('/api/exit', op)
      n.exit = { status: r.data?.status ?? `http ${r.status}`, error: r.error ?? '', txid: r.data?.txid ?? '', payoutAtomic: String(r.data?.payoutAtomic ?? 0), sentAt, answeredAt: Date.now() - t0, op: hex(op) }
      save()
      return n.exit
    }),
  )
  const accepted = results.filter((r) => !r.error)
  md(`\n## Payout load test, burst ${stamp()}\n\n- ${results.length} exits submitted in ${((Math.max(...results.map((r) => r.answeredAt))) / 1000).toFixed(1)} s; statuses: ${JSON.stringify(results.reduce((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {}))}`)
  const refused = results.filter((r) => r.error)
  if (refused.length) md(`- refused: ${[...new Set(refused.map((r) => r.error))].slice(0, 3).join(' | ')}`)

  // Wait until the book owes nothing for these exits, then until the chain shows it.
  const owedDone = async () => {
    const h = await ok('/api/health')
    const p = h.payouts ?? {}
    const unpaid = h.unpaidPayouts ?? {}
    return (p.queue?.depth ?? 0) === 0 && (unpaid.count ?? 0) === 0
  }
  let paidAllAt = null
  for (let i = 0; i < 360; i++) {
    if (await owedDone()) {
      paidAllAt = Date.now() - t0
      break
    }
    await sleep(10000)
  }
  watching = false
  await watcher

  // Chain check: everything the book says it paid arrives exactly once.
  const claimed = accepted.reduce((s, r) => s + BigInt(r.payoutAtomic), 0n)
  let chainSum = 0n
  let txids = new Set()
  for (let i = 0; i < 90; i++) {
    await rpc('refresh').catch(() => {})
    const t = await rpc('get_transfers', { in: true, pool: true, account_index: ACCOUNT })
    const rows = [...(t.in ?? []), ...(t.pool ?? [])].filter((x) => x.timestamp * 1000 >= Date.now() - 6 * 3600_000 && !state.notes.some((n) => n.depositTx === x.txid))
    const ours = rows.filter((x) => x.timestamp * 1000 >= t0 - 60_000)
    chainSum = ours.reduce((s, x) => s + BigInt(x.amount), 0n)
    txids = new Set(ours.map((x) => x.txid))
    if (chainSum >= claimed) break
    await sleep(20000)
  }
  const after = await ok('/api/solvency')
  const depths = samples.map((s) => s.payouts?.queue?.depth ?? 0)
  const finalHealth = await ok('/api/health')
  state.metrics = finalHealth.payouts
  save()
  md(`- book metrics after the burst: timeToPaid ${JSON.stringify(finalHealth.payouts?.timeToPaid ?? null)}, batching ${JSON.stringify(finalHealth.payouts?.batching ?? null)}, hot float ${JSON.stringify(finalHealth.payouts?.hotFloat?.last ?? finalHealth.payouts?.hotFloat ?? null).slice(0, 300)}`)
  const paidTimes = accepted.filter((r) => r.status === 'paid').map((r) => r.answeredAt - r.sentAt).sort((a, b) => a - b)
  const pct = (q) => (paidTimes.length ? paidTimes[Math.min(paidTimes.length - 1, Math.floor(q * paidTimes.length))] : null)
  state.result = { n: results.length, accepted: accepted.length, claimed: String(claimed), chainSum: String(chainSum), payoutTxs: txids.size, paidAllAt, maxQueue: Math.max(0, ...depths), solventAlways: samples.every((s) => s.solvent !== false), samples }
  save()
  md(`- book finished paying all ${accepted.length} exits after **${paidAllAt === null ? 'NOT within 60 min' : (paidAllAt / 1000).toFixed(0) + ' s'}**; peak payout queue depth **${state.result.maxQueue}**`)
  md(`- immediate answers: ${paidTimes.length} paid in-line; median ${pct(0.5)} ms, p90 ${pct(0.9)} ms`)
  md(`- chain: the payout address received ${xmr(chainSum)} across ${txids.size} transaction(s); the book says it paid ${xmr(claimed)} → ${chainSum === claimed ? '**MATCH, no double payment**' : '**MISMATCH**'}`)
  md(`- solvency: before ${before.solvent}, after ${after.solvent} (surplus ${xmr(after.surplusAtomic)}); never false during the burst: ${state.result.solventAlways}`)
}

const mode = process.argv[2]
if (mode === 'setup') await setup()
else if (mode === 'fire') await fire()
else {
  console.error('usage: node tools/payout-load.mjs setup|fire')
  process.exit(2)
}
