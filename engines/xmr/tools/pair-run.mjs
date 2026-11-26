// Funded stagenet run: coin-coin pools ("tribes", docs/pairs.md), end to end.
//
// On a live stagenet book started with XMRPAD_PAIR_POOLS=on (and its rules
// carrying pairs.mode = on, see docs/pairs.md "Switching it on"), this run:
//
//   1. creates three coins (A: 1% creator fee, B: 3%, C: none) and graduates
//      each with one buy sized from its own curve (needs a small stagenet
//      graduation reserve: XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC on the book)
//   2. creates two pairs, A-B and B-C, paying the pair fee to a subaddress
//   3. adds liquidity to both from real notes
//   4. runs a 3-hop route XMR -> A -> B -> C with a price limit, and one whose
//      limit cannot be met, which must refund the XMR less only the network fee
//   5. swaps the C note it got back along C -> B (unit-in)
//   6. withdraws half of the A-B position
//   7. checks the reserve proof, book solvency, and per-coin unit conservation
//      (unspent notes + pair reserves + XMR-pool units = supply), and appends
//      every txid and figure to docs/stagenet-run.md
//
// Resumable: state in data/stagenet-run/state-pairs.json (XMRPAD_RUN_STATE).
// Re-running skips finished steps and never re-pays a deposit already sent.
//
//   XMRPAD_BOOK_URL=http://127.0.0.1:5197 node tools/pair-run.mjs
//
// One funded wallet-rpc pays everything and receives every refund and change:
// XMRPAD_RUN_WALLET_PORT (default 38084), account XMRPAD_RUN_WALLET_ACCOUNT (0).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  encodeOrderBody,
  encodePairLpAddBody,
  encodePairLpRemoveBody,
  encodePairSwapBody,
  encodeRouteOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { quotedBuyLimit } from './slippage-limits.mjs'

const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5190'
const STATE_FILE = path.resolve(process.env.XMRPAD_RUN_STATE ?? 'data/stagenet-run/state-pairs.json')
const RUN_NAME = process.env.XMRPAD_RUN_NAME ?? 'Pairs run'
const LOG_FILE = path.resolve('docs/stagenet-run.md')
const WALLET = { port: Number(process.env.XMRPAD_RUN_WALLET_PORT ?? 38084), account: Number(process.env.XMRPAD_RUN_WALLET_ACCOUNT ?? 0) }
const atomicEnv = (name, dflt) => BigInt(process.env[name] ?? dflt)
// Budgets (atomic). Defaults suit a book with a ~0.05 sXMR graduation reserve.
const LP_BUY = atomicEnv('XMRPAD_RUN_LP_BUY_ATOMIC', 10_000_000_000n) // 0.01 per LP note (4 notes)
const ROUTE_ATOMIC = atomicEnv('XMRPAD_RUN_ROUTE_ATOMIC', 5_000_000_000n) // 0.005 per route (2 routes)
const COINS = {
  A: { fees: { totalBuyBps: 200, splits: { creator: 5000, rewards: 5000 } } },
  B: { fees: { totalBuyBps: 400, splits: { creator: 10000 } } },
  C: { fees: null },
}
const BPS = 10_000n

const MIN = 60_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(9)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'

fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { done: [], keys: {}, orders: {}, coins: {}, pairs: {}, results: [] }
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, (k, v) => (typeof v === 'bigint' ? String(v) : v), 2))
const md = (t) => {
  fs.appendFileSync(LOG_FILE, t.endsWith('\n') ? t : t + '\n')
  console.log(t)
}
const result = (check, pass, evidence) => {
  state.results.push({ check, pass, evidence })
  save()
  md(`  - **${pass ? 'PASS' : 'FAIL'}** ${check}: ${evidence}`)
}

function keysFor(name) {
  if (!state.keys[name]) {
    state.keys[name] = hex(crypto.randomBytes(32))
    save()
  }
  const priv = privateKeyFromSeed(unhex(state.keys[name]))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function rpc(method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${WALLET.port}/json_rpc`, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
    signal: AbortSignal.timeout(120000),
  })
  const j = await res.json()
  if (j.error) throw new Error(`wallet ${method}: ${j.error.message}`)
  return j.result
}

async function call(p, init = {}) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(BOOK + p, { ...init, signal: AbortSignal.timeout(60000) })
      const body = await res.json().catch(() => ({}))
      if (res.status === 503 && /daemon cannot be read|solvency unknown|do not agree|payouts are paused/.test(body.error ?? '') && i < 45) {
        await sleep(20000)
        continue
      }
      return { status: res.status, data: body.data, error: body.error }
    } catch (err) {
      if (i >= 45) throw err
      await sleep(20000)
    }
  }
}
const ok = async (p, init) => {
  const r = await call(p, init)
  if (r.status >= 400) throw new Error(`${p}: ${r.status} ${r.error}`)
  return r.data
}
const post = (p, op) => call(p, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })
const postJson = (p, body) => ok(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const height = async () => (await ok('/api/health')).wallet.height
let payTo = null
const myAddress = async () => (payTo ??= (await rpc('get_address', { account_index: WALLET.account, address_index: [0] })).address)

async function pay(to, atomic, label) {
  for (let i = 0; ; i++) {
    try {
      const t = await rpc('transfer', { destinations: [{ address: to, amount: Number(atomic) }], account_index: WALLET.account, priority: 0 })
      md(`- \`${label}\`: [${t.tx_hash}](https://stagenet.xmrchain.net/tx/${t.tx_hash}) - ${xmr(atomic)} sXMR`)
      return t.tx_hash
    } catch (err) {
      if (!/unlocked|not enough/i.test(err.message) || i > 60) throw err
      await sleep(MIN)
    }
  }
}

/** Pay a signed order op's subaddress once (resumable), then wait for its outcome. */
async function placeAndPay(name, path, op, atomic) {
  if (!state.orders[name]?.paid) {
    if (!state.orders[name]) {
      const r = await post(path, op)
      if (r.status >= 400) throw new Error(`${name}: ${r.status} ${r.error}`)
      state.orders[name] = { orderId: r.data.orderId, payTo: r.data.payTo, atomic: String(atomic) }
      save()
    }
    const txid = await pay(state.orders[name].payTo, atomic, `${name} deposit`)
    Object.assign(state.orders[name], { paid: true, txid })
    save()
  }
  return waitOrder(name)
}

async function waitOrder(name) {
  for (let i = 0; i < 300; i++) {
    const o = await ok(`/api/order/${state.orders[name].orderId}`)
    if (!['awaiting_payment', 'confirming', 'pending', 'refund_queued', 'refunding'].includes(o.status)) {
      Object.assign(state.orders[name], { status: o.status, unitsFilled: String(o.unitsFilled ?? 0), spentAtomic: String(o.spentAtomic ?? 0), refundAtomic: String(o.refundAtomic ?? 0), reason: o.reason ?? '' })
      save()
      return state.orders[name]
    }
    await sleep(20000)
  }
  throw new Error(`${name} never settled`)
}

/** Retry an op the book refuses only because a deposit is not yet final. */
async function whenFinal(fn) {
  for (let i = 0; i < 120; i++) {
    const r = await fn()
    if (!(r.status === 409 && /sellable|confirmations|final/i.test(r.error ?? ''))) return r
    await sleep(30000)
  }
  throw new Error('a deposit never became final')
}

async function noteFor(who, rho) {
  const notes = await ok(`/api/notes?owner=${hex(keysFor(who).pub)}`)
  const n = notes.find((x) => x.rho === rho)
  if (!n) throw new Error(`${who} holds no note ${rho}`)
  return { ...n, units: BigInt(n.units) }
}

async function buyNote(who, name, assetId, atomic) {
  const keys = keysFor(who)
  state.orders[name] ??= { rho: hex(crypto.randomBytes(32)) }
  const rho = state.orders[name].rho
  if (!state.orders[name].orderId) {
    // The quote plus 5% (docs/slippage.md): the book refuses an order without a limit.
    const maxPricePerUnit = await quotedBuyLimit(ok, assetId, atomic)
    const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: unhex(rho), maxPricePerUnit, refundTo: await myAddress() }), keys.priv)
    const r = await post('/api/order', op)
    if (r.status >= 400) throw new Error(`${name}: ${r.status} ${r.error}`)
    Object.assign(state.orders[name], { orderId: r.data.orderId, payTo: r.data.payTo })
    save()
  }
  if (!state.orders[name].paid) {
    const txid = await pay(state.orders[name].payTo, atomic, `${name} deposit`)
    Object.assign(state.orders[name], { paid: true, txid })
    save()
  }
  const o = await waitOrder(name)
  if (o.status !== 'filled') throw new Error(`${name} did not fill: ${o.status} ${o.reason}`)
  md(`  - ${name}: ${o.unitsFilled} units for ${xmr(o.spentAtomic)}`)
  return { rho, units: BigInt(o.unitsFilled) }
}

async function figures(label) {
  const live = await ok('/api/solvency')
  md(`  - figures after ${label}: wallet ${xmr(live.walletBalanceAtomic)}, liabilities ${xmr(live.liabilitiesAtomic)}, surplus ${xmr(live.surplusAtomic)}, solvent ${live.solvent}`)
}

const curveCost = (p0, k, sold, n) => (n === 0n ? 0n : n * p0 + k * (n * sold + (n * (n - 1n)) / 2n))

// ---------------------------------------------------------------- steps

const steps = {}

steps.header = async () => {
  const h = await ok('/api/health')
  if (h.network !== 'stagenet' || h.simulated) throw new Error('refusing: not a real stagenet book')
  const pairs = await call('/api/pairs')
  if (pairs.status === 404) throw new Error('this book does not have coin-coin pools: start it with XMRPAD_PAIR_POOLS=on')
  if (!pairs.data.enabled) {
    throw new Error('XMRPAD_PAIR_POOLS=on, but the active signed rules do not carry pairs.mode = on yet (see /api/rules/pending); wait for it to take effect or run on a fresh book')
  }
  state.pairFeeAtomic = String(pairs.data.createFeeAtomic)
  save()
  md(`\n## ${RUN_NAME}: coin-coin pools, started ${stamp()}\n`)
  md(`Book ${BOOK}. Pair fee ${xmr(state.pairFeeAtomic)} sXMR. Exit fee ${xmr(h.exitFee.atomic)} (${h.exitFee.tier}). Coins: A 1% creator (split creator/rewards), B 3% creator, C none; platform 1% each. One wallet (wallet-rpc :${WALLET.port}) pays everything and receives every refund.\n`)
}

steps.coins = async () => {
  md(`\n### P.1 Three coins, each graduated with one buy`)
  for (const [label, spec] of Object.entries(COINS)) {
    const c = (state.coins[label] ??= {})
    if (!c.assetId) {
      const symbol = 'P' + label + crypto.randomBytes(2).toString('hex').toUpperCase().replace(/\d/g, (d) => 'ABCDEFGHIJ'[d])
      const body = { name: `Pair run ${label}`, symbol }
      if (spec.fees) Object.assign(body, { fees: spec.fees, identity: { creator: { pubkey: hex(keysFor(`creator-${label}`).pub), label: `pair run ${label}` } } })
      const created = await postJson('/api/market', body)
      Object.assign(c, { assetId: created.assetId, symbol, createPayTo: created.payTo, createDue: String(created.dueAtomic ?? created.feeAtomic) })
      save()
      md(`- coin ${label}: ${symbol}, asset \`${created.assetId}\``)
    }
    if (!c.feePaid) {
      await pay(c.createPayTo, BigInt(c.createDue), `create fee ${label}`)
      c.feePaid = true
      save()
    }
  }
  for (const [label, c] of Object.entries(state.coins)) {
    for (let i = 0; ; i++) {
      const m = await ok(`/api/token?asset=${c.assetId}`)
      if (m.status === 'active') break
      if (i > 180) throw new Error(`coin ${label} never activated`)
      await sleep(30000)
    }
    const m = await ok(`/api/token?asset=${c.assetId}`)
    if (!m.graduated) {
      const need = curveCost(BigInt(m.basePrice), BigInt(m.slope), BigInt(m.sold), BigInt(m.graduateAt) - BigInt(m.sold))
      const budget = (need * (BPS + 700n)) / BPS + 1_000_000_000n
      md(`  - graduating ${label}: curve needs ${xmr(need)} to graduation, sending ${xmr(budget)} (change comes back)`)
      await buyNote(`grad-${label}`, `graduate-${label}`, c.assetId, budget)
    }
    const after = await ok(`/api/token?asset=${c.assetId}`)
    result(`coin ${label} graduated into its XMR pool`, after.graduated === true, `reserve ${xmr(after.reserveAtomic)}, pool ${after.poolUnits} units, supply ${after.supply}`)
  }
  await figures('graduation')
}

steps.pairs = async () => {
  md(`\n### P.2 Two pairs, A-B and B-C, each for the pair fee`)
  for (const [name, x, y] of [['AB', 'A', 'B'], ['BC', 'B', 'C']]) {
    const p = (state.pairs[name] ??= {})
    if (!p.requestId) {
      const req = await postJson('/api/pair/create', { assetA: state.coins[x].assetId, assetB: state.coins[y].assetId, refundTo: await myAddress() })
      Object.assign(p, { requestId: req.requestId, pairId: req.pairId, payTo: req.payTo, fee: String(req.feeAtomic), assetA: req.assetA, assetB: req.assetB })
      save()
      md(`- pair ${name}: \`${req.pairId}\``)
    }
    if (!p.paid) {
      p.txid = await pay(p.payTo, BigInt(p.fee), `pair fee ${name}`)
      p.paid = true
      save()
    }
  }
  for (const [name, p] of Object.entries(state.pairs)) {
    let r
    for (let i = 0; i < 180; i++) {
      r = await ok(`/api/pair/request/${p.requestId}`)
      if (r.status !== 'awaiting_fee') break
      await sleep(30000)
    }
    const view = await ok(`/api/pair?pair=${p.pairId}`)
    result(`pair ${name} opened with its fee terms locked`, r.status === 'active' && view.pairId === p.pairId, `status ${r.status}, fee paid ${xmr(r.feePaid)}, terms ${view.termsHash.slice(0, 16)}...`)
  }
}

steps.liquidity = async () => {
  md(`\n### P.3 Liquidity into both pairs, from real notes`)
  for (const name of ['AB', 'BC']) {
    const p = state.pairs[name]
    if (p.lp) continue
    const na = await buyNote('lp', `lp-${name}-a`, p.assetA, LP_BUY)
    const nb = await buyNote('lp', `lp-${name}-b`, p.assetB, LP_BUY)
    const keys = keysFor('lp')
    const lpRho = crypto.randomBytes(32)
    const r = await whenFinal(async () =>
      post(
        '/api/pair/lp/add',
        signOp(
          encodePairLpAddBody({
            ownerPk: keys.pub,
            pairId: unhex(p.pairId),
            lpRho,
            noteRhoA: unhex(na.rho),
            noteValueA: na.units,
            spendMarkerA: spendMarkerFor(unhex(na.rho), keys.pub),
            noteRhoB: unhex(nb.rho),
            noteValueB: nb.units,
            spendMarkerB: spendMarkerFor(unhex(nb.rho), keys.pub),
            minShares: 1n,
            notAfterHeight: BigInt((await height()) + 50),
          }),
          keys.priv,
        ),
      ),
    )
    p.lp = { status: r.status, lpRho: hex(lpRho), shares: String(r.data?.shares ?? 0), usedA: String(r.data?.usedA ?? 0), usedB: String(r.data?.usedB ?? 0) }
    save()
    result(`liquidity added to ${name}`, r.status === 200 && BigInt(r.data.shares) > 0n, `${r.status} ${r.error ?? `${r.data.shares} shares for ${r.data.usedA} + ${r.data.usedB} units; warning shown: ${/impermanent loss/.test(r.data.warning)}`}`)
  }
}

steps.route = async () => {
  md(`\n### P.4 A 3-hop route XMR -> A -> B -> C with one price limit`)
  const [A, B, C] = ['A', 'B', 'C'].map((l) => state.coins[l].assetId)
  const keys = keysFor('router')
  if (!state.route) {
    const q = await ok(`/api/pair/quote?assets=${A},${B},${C}&atomic=${ROUTE_ATOMIC}`)
    const min = (BigInt(q.unitsOut) * 90n) / 100n
    const rho = crypto.randomBytes(32)
    state.route = { rho: hex(rho), quoted: String(q.unitsOut), min: String(min), steps: q.steps }
    save()
    md(`  - quote: ${q.unitsOut} C units for ${xmr(ROUTE_ATOMIC)}; hops sell ${q.steps.map((s) => s.assetIn ?? s.assetId).map((id) => Object.entries(state.coins).find(([, c]) => c.assetId === id)?.[0] ?? 'XMR').join(', ')}; limit ${min}`)
  }
  const op = signOp(
    encodeRouteOrderBody({ buyerPk: keys.pub, rho: unhex(state.route.rho), assets: [A, B, C].map(unhex), minUnitsOut: BigInt(state.route.min), notAfterHeight: BigInt((await height()) + 100), refundTo: await myAddress() }),
    keys.priv,
  )
  const o = await placeAndPay('route-3hop', '/api/pair/route', op, ROUTE_ATOMIC)
  const note = o.status === 'filled' ? await noteFor('router', state.route.rho) : null
  result(
    'the 3-hop route filled at or above its limit and the C note exists',
    o.status === 'filled' && note && note.assetId === C && note.units >= BigInt(state.route.min),
    `${o.status}${o.reason ? ` (${o.reason})` : ''}: ${note?.units ?? 0} C units, quoted ${state.route.quoted}, limit ${state.route.min}, spent ${xmr(o.spentAtomic)}`,
  )
  await figures('route')
}

steps.routeRefund = async () => {
  md(`\n### P.5 A route whose limit cannot be met refunds, less only the network fee`)
  const [A, B, C] = ['A', 'B', 'C'].map((l) => state.coins[l].assetId)
  const keys = keysFor('router-refund')
  state.routeRefund ??= { rho: hex(crypto.randomBytes(32)) }
  save()
  const op = signOp(
    encodeRouteOrderBody({ buyerPk: keys.pub, rho: unhex(state.routeRefund.rho), assets: [A, B, C].map(unhex), minUnitsOut: 10n ** 15n, notAfterHeight: BigInt((await height()) + 100), refundTo: await myAddress() }),
    keys.priv,
  )
  const o = await placeAndPay('route-refund', '/api/pair/route', op, ROUTE_ATOMIC)
  const notes = await ok(`/api/notes?owner=${hex(keys.pub)}`)
  result(
    'the unmeetable route was refunded and minted nothing',
    /refund/.test(o.status) && notes.length === 0 && /below the .* limit/.test(o.reason),
    `${o.status}: ${o.reason}`,
  )
}

steps.unitSwap = async () => {
  md(`\n### P.6 Unit-in swap: the C note back to B`)
  if (state.unitSwap) return
  const [B, C] = ['B', 'C'].map((l) => state.coins[l].assetId)
  const keys = keysFor('router')
  const note = await noteFor('router', state.route.rho)
  const newRho = crypto.randomBytes(32)
  const q = await ok(`/api/pair/quote?assets=${C},${B}&units=${note.units}`)
  const r = await whenFinal(async () =>
    post(
      '/api/pair/swap',
      signOp(
        encodePairSwapBody({
          ownerPk: keys.pub,
          noteRho: unhex(state.route.rho),
          noteValue: note.units,
          spendMarker: spendMarkerFor(unhex(state.route.rho), keys.pub),
          newRho,
          minUnitsOut: (BigInt(q.unitsOut) * 90n) / 100n,
          notAfterHeight: BigInt((await height()) + 50),
          assets: [C, B].map(unhex),
        }),
        keys.priv,
      ),
    ),
  )
  state.unitSwap = { status: r.status, unitsOut: String(r.data?.unitsOut ?? 0), newRho: hex(newRho) }
  save()
  result('the unit-in swap delivered B units to a new note', r.status === 200 && BigInt(r.data.unitsOut) > 0n, `${r.status} ${r.error ?? `${note.units} C -> ${r.data.unitsOut} B (quoted ${q.unitsOut}), fee units ${r.data.steps?.[0]?.feeUnits}`}`)
}

steps.withdraw = async () => {
  md(`\n### P.7 Withdraw half of the A-B position`)
  if (state.withdraw) return
  const p = state.pairs.AB
  const keys = keysFor('lp')
  const shares = BigInt(p.lp.shares) / 2n
  const q = await ok(`/api/pair/lp/quote?pair=${p.pairId}&side=remove&shares=${shares}`)
  const r = await post(
    '/api/pair/lp/remove',
    signOp(
      encodePairLpRemoveBody({
        ownerPk: keys.pub,
        pairId: unhex(p.pairId),
        lpRho: unhex(p.lp.lpRho),
        shares,
        newRhoA: crypto.randomBytes(32),
        newRhoB: crypto.randomBytes(32),
        minUnitsA: (BigInt(q.outA) * 95n) / 100n,
        minUnitsB: (BigInt(q.outB) * 95n) / 100n,
        notAfterHeight: BigInt((await height()) + 50),
      }),
      keys.priv,
    ),
  )
  state.withdraw = { status: r.status, unitsA: String(r.data?.unitsA ?? 0), unitsB: String(r.data?.unitsB ?? 0) }
  save()
  result('half of the A-B position came back as two notes', r.status === 200 && BigInt(r.data.unitsA) > 0n && BigInt(r.data.unitsB) > 0n, `${r.status} ${r.error ?? `${shares} shares -> ${r.data.unitsA} + ${r.data.unitsB} units`}`)
}

steps.proof = async () => {
  md(`\n### P.8 Solvency, reserve proof and per-coin conservation`)
  for (const [label, c] of Object.entries(state.coins)) {
    const s = await ok(`/api/solvency?asset=${c.assetId}`)
    const t = await ok(`/api/token?asset=${c.assetId}`)
    // outstandingUnits = unspent notes + units in pairs.
    const total = BigInt(s.outstandingUnits) + BigInt(t.poolUnits)
    result(
      `coin ${label}: notes + pair reserves + XMR pool = supply, and the market is solvent`,
      total === BigInt(t.supply) && s.solvent === true,
      `${s.outstandingUnits} outstanding (${s.pairPoolUnits ?? 0} in pairs) + ${t.poolUnits} pool = ${total} vs supply ${t.supply}; solvent ${s.solvent}`,
    )
  }
  let r
  for (let i = 0; ; i++) {
    const res = await call('/api/reserves')
    if (res.status === 200) {
      r = res.data
      break
    }
    if (!(res.status === 503 && /waiting to confirm/.test(res.error ?? '')) || i > 90) throw new Error(`/api/reserves: ${res.status} ${res.error}`)
    await sleep(30000)
  }
  const check = await rpc('check_reserve_proof', { address: r.address, message: r.message, signature: r.signature })
  const held = BigInt(check.total) - BigInt(check.spent)
  result('reserve proof verifies and covers every liability', check.good === true && held >= BigInt(r.liabilitiesAtomic), `good=${check.good}, held ${xmr(held)}, liabilities ${xmr(r.liabilitiesAtomic)}, covered ${r.covered}`)
  const keys = keysFor('lp')
  const proof = await ok(`/api/pair/proof?owner=${hex(keys.pub)}&lp=${state.pairs.BC.lp.lpRho}`)
  result('the B-C position is in the liability root, one leaf per coin', proof.leaves.length === 2, proof.leaves.map((l) => `${l.units} units under root ${l.root.slice(0, 16)}...`).join('; '))
  await figures('end')
  const passed = state.results.filter((x) => x.pass).length
  md(`\n**${RUN_NAME}: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
}

const h0 = await ok('/api/health')
setNetworkByte(h0.networkByte)
for (const name of ['header', 'coins', 'pairs', 'liquidity', 'route', 'routeRefund', 'unitSwap', 'withdraw', 'proof']) {
  if (state.done.includes(name)) continue
  console.log(`\n=== ${name} ===`)
  try {
    await steps[name]()
  } catch (err) {
    md(`\n> **${RUN_NAME} step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
    throw err
  }
  state.done.push(name)
  save()
}
