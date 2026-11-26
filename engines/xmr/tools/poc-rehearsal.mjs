// Stagenet rehearsal of the mainnet PoC (docs/mainnet-poc-plan.md), step for
// step, with every XMR amount and cap multiplied by XMRPAD_POC_SCALE.
//
//   node tools/poc-rehearsal.mjs init   resolve the wallets, write the allowlist, print the
//                                       book env and the funding needed at this scale
//   node tools/poc-rehearsal.mjs run    drive the rehearsal book (resumable)
//
// Resumable: keys, orders, txids and results live in <dir>/state.json. Two
// steps need the book restarted with lowered caps (the plan's cap drill); the
// run stops there with exit code 3 and prints the env, and the next `run`
// continues. Everything is appended to docs/stagenet-run.md.
//
// Environment:
//   XMRPAD_POC_SEED_XMR       default 0.4; 0.1 is the smaller-seed option. Picks the plan
//                             (seed, caps, buys, LP) of docs/mainnet-poc-plan.md for that
//                             seed; independent of the scale below
//   XMRPAD_POC_SCALE          default 0.25 (all XMR amounts and caps x this)
//   XMRPAD_POC_WALLETS        role=port[:account], comma separated. Roles: creator, t1, t2,
//                             t3, t4, lp, outsider. Default
//                             creator=38084:0,t1=38084:1,t2=38084:2,t3=38084:3,outsider=38084:4,t4=38084:5,lp=38084:6
//   XMRPAD_POC_DIR            default data/poc-rehearsal (state, allowlist, operator key, book db).
//                             A new rehearsal needs a fresh dir (e.g. data/poc-rehearsal-3): a
//                             dir holding a rehearsal from another plan version (v1 before the
//                             LP cut, v2 on the 0.25% LP cut terms, e.g. data/poc-rehearsal-2)
//                             or for another seed or scale is refused, never written to
//   XMRPAD_BOOK_URL           the rehearsal book, default http://127.0.0.1:5199
//   XMRPAD_OPERATOR_TOKEN     the rehearsal book's operator token (health details)
//   XMRPAD_POC_PLATFORM_BPS   default 100 (the public fee; anything else is an owner-terms launch)
//   XMRPAD_POC_CREATOR_BPS    default 100
//
// Stagenet only: it refuses any book that is not a real stagenet book.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { encodeCreatorClaimBody, encodeExitBody, encodeLpAddBody, encodeLpRemoveBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { loadOperatorKey } from '../server/receipts.js'
import { actionBytes } from '../server/opsactions.js'
import { ownerTermsMessage, waiverMessage } from '../server/rules.js'
import { ANY_FLOOR, BUY_BPS, LP_BPS as LP_SLIP_BPS, NO_PRICE_CAP, SELL_BPS, maxPriceFromQuote, minOutFromQuote } from './slippage-limits.mjs'

// ---------------------------------------------------------------- configuration

const SCALE = Number(process.env.XMRPAD_POC_SCALE ?? '0.25')
if (!(SCALE > 0 && SCALE <= 1)) throw new Error(`XMRPAD_POC_SCALE must be in (0, 1], got ${process.env.XMRPAD_POC_SCALE}`)
const SCALE_PPM = BigInt(Math.round(SCALE * 1e6))
const scaled = (atomic) => (BigInt(atomic) * SCALE_PPM) / 1_000_000n
const DIR = path.resolve(process.env.XMRPAD_POC_DIR ?? 'data/poc-rehearsal')
const STATE_FILE = path.join(DIR, 'state.json')
const ALLOWLIST = path.join(DIR, 'allowlist.json')
const OPERATOR_KEY = path.join(DIR, 'operator.key')
const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5199'
const LOG_FILE = path.resolve('docs/stagenet-run.md')
const P_BPS = BigInt(process.env.XMRPAD_POC_PLATFORM_BPS ?? '100')
const C_BPS = BigInt(process.env.XMRPAD_POC_CREATOR_BPS ?? '100')
const BPS = 10_000n

// The plan at scale 1, atomic units (docs/mainnet-poc-plan.md), one per seed.
// Plan version 3 (2026-10-16, second decision): no LP cut. Pool trades pay
// 1% platform + the creator part; every check asserts nothing stays in the
// pool. Version 2 checked the 0.25% LP cut (now removed); version 1 had none.
const PLAN_VERSION = 3
const PLANS = {
  '0.4': {
    seed: 400_000_000_000n,
    maxOrder: 20_000_000_000n,
    maxMarket: 500_000_000_000n,
    maxBook: 550_000_000_000n,
    minBuyFloor: 1_000_000_000n,
    buys: [
      ['B1', 't1', 5_000_000_000n],
      ['B2', 't2', 10_000_000_000n],
      ['B3', 't3', 20_000_000_000n],
      ['B4', 't4', 30_000_000_000n], // above the per-order cap
      ['B5', 't1', 10_000_000_000n],
    ],
    lpOver: 25_000_000_000n, // above the per-order cap: refunded whole
    lp: 20_000_000_000n,
  },
  // The smaller seed: a quarter of the depth, so the per-order cap is a
  // quarter too (a 0.005 buy moves a 0.1 pool about as much as a 0.02 buy
  // moves a 0.4 pool, about 10%). Buys stay at or above 0.002, twice the
  // mainnet minimum buy.
  '0.1': {
    seed: 100_000_000_000n,
    maxOrder: 5_000_000_000n,
    maxMarket: 130_000_000_000n,
    maxBook: 140_000_000_000n,
    minBuyFloor: 1_000_000_000n,
    buys: [
      ['B1', 't1', 2_000_000_000n],
      ['B2', 't2', 3_000_000_000n],
      ['B3', 't3', 5_000_000_000n], // exactly the cap
      ['B4', 't4', 7_500_000_000n], // above the per-order cap
      ['B5', 't1', 3_000_000_000n],
    ],
    lpOver: 7_500_000_000n,
    lp: 5_000_000_000n,
  },
}
const SEED_XMR = String(process.env.XMRPAD_POC_SEED_XMR ?? '0.4').trim()
const PLAN = PLANS[SEED_XMR]
if (!PLAN) throw new Error(`XMRPAD_POC_SEED_XMR must be one of ${Object.keys(PLANS).join(', ')} (the seeds docs/mainnet-poc-plan.md has caps for), got ${SEED_XMR}`)
// What every pool trade of a market created now leaves in the pool (nothing:
// server/config.js POOL_LP_BPS = 0) and the fee ceiling (5%, owner decision 2026-10-29; 6% before).
const LP_BPS = 0n
const CEILING_BPS = 500n
const AMT = {
  seed: scaled(PLAN.seed),
  maxOrder: scaled(PLAN.maxOrder),
  maxMarket: scaled(PLAN.maxMarket),
  maxBook: scaled(PLAN.maxBook),
  minBuyFloor: scaled(PLAN.minBuyFloor),
  lpOver: scaled(PLAN.lpOver),
  lp: scaled(PLAN.lp),
}
const BUYS = PLAN.buys.map(([name, role, a]) => [name, role, scaled(a)])
// The derived minimum buy is fixed costs / this share. At scale < 1 the
// smallest buy shrinks while network fees do not, so the share is raised in
// proportion. Both are XMRPAD_TEST_* overrides: refused on mainnet.
const FIXED_COST_BPS = Math.min(10_000, Math.round(500 / SCALE))

const DEFAULT_WALLETS = 'creator=38084:0,t1=38084:1,t2=38084:2,t3=38084:3,outsider=38084:4,t4=38084:5,lp=38084:6'
const ROLES = ['creator', 't1', 't2', 't3', 't4', 'lp', 'outsider']
const TEAM = ROLES.filter((r) => r !== 'outsider')
const WALLETS = Object.fromEntries(
  (process.env.XMRPAD_POC_WALLETS || DEFAULT_WALLETS)
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const [role, where] = pair.split('=').map((s) => s.trim())
      const [port, account = '0'] = where.split(':')
      return [role, { port: Number(port), account: Number(account) }]
    }),
)
for (const r of ROLES) if (!WALLETS[r]) throw new Error(`XMRPAD_POC_WALLETS has no entry for ${r}`)

const MIN = 60_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(6)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'

// ---------------------------------------------------------------- state + log

// A state dir belongs to one rehearsal: one plan version, one seed, one
// scale. Anything else is refused BEFORE anything is written, so an older
// rehearsal (data/poc-rehearsal: plan v1, before the LP cut;
// data/poc-rehearsal-2: plan v2, on the 0.25% LP cut terms) is left exactly
// as it is.
const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { planVersion: PLAN_VERSION, seedXmr: SEED_XMR, scale: SCALE, done: [], keys: {}, orders: {}, lp: {}, results: [], seen: [], expectedIn: {}, creatorFees: '0' }
{
  const why =
    state.planVersion !== PLAN_VERSION
      ? `it holds a rehearsal from plan version ${state.planVersion ?? 1} (${(state.planVersion ?? 1) === 2 ? 'on the old 0.25% LP cut terms' : 'before the LP cut'}), not ${PLAN_VERSION} (no LP cut)`
      : state.seedXmr !== SEED_XMR
        ? `it holds a rehearsal with seed ${state.seedXmr}, not ${SEED_XMR}`
        : state.scale !== SCALE
          ? `it holds a rehearsal at scale ${state.scale}, not ${SCALE}`
          : null
  if (why) {
    throw new Error(`refusing ${DIR}: ${why}. Leave it as it is and start a fresh one, e.g. XMRPAD_POC_DIR=data/poc-rehearsal-3.`)
  }
}
fs.mkdirSync(DIR, { recursive: true })
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
const md = (t) => {
  fs.appendFileSync(LOG_FILE, t.endsWith('\n') ? t : t + '\n')
  console.log(t)
}

function keysFor(role) {
  if (!state.keys[role]) {
    state.keys[role] = hex(crypto.randomBytes(32))
    save()
  }
  const priv = privateKeyFromSeed(unhex(state.keys[role]))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}
const pubHex = (role) => hex(keysFor(role).pub)
const address = (role) => state.addresses[role]

function check(name, pass, evidence) {
  state.results.push({ step: state.current ?? '', check: name, pass: Boolean(pass), evidence })
  save()
  md(`  - **${pass ? 'PASS' : 'FAIL'}** ${name}: ${evidence}`)
  return Boolean(pass)
}

function expectIn(role, atomic, why) {
  state.expectedIn[role] = String(BigInt(state.expectedIn[role] ?? 0) + BigInt(atomic))
  save()
  void why
}

const addCreatorFee = (atomic) => {
  state.creatorFees = String(BigInt(state.creatorFees) + BigInt(atomic))
  save()
}

// ---------------------------------------------------------------- transport

async function rpc(role, method, params = {}) {
  const w = WALLETS[role]
  const res = await fetch(`http://127.0.0.1:${w.port}/json_rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
    signal: AbortSignal.timeout(120_000),
  })
  const j = await res.json()
  if (j.error) throw new Error(`${method} on :${w.port}: ${j.error.message} (${j.error.code})`)
  return j.result
}

const TRANSIENT = /daemon cannot be read|solvency unknown|do not agree|health unknown/
async function call(p, init = {}) {
  for (let i = 0; ; i++) {
    try {
      const headers = { ...(process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}), ...(init.headers ?? {}) }
      const res = await fetch(BOOK + p, { ...init, headers, signal: AbortSignal.timeout(90_000) })
      const body = await res.json().catch(() => ({}))
      if (res.status === 503 && TRANSIENT.test(body.error ?? '') && i < 45) {
        await sleep(20_000)
        continue
      }
      return { status: res.status, data: body.data, error: body.error }
    } catch (err) {
      if (i >= 45) throw err
      console.log(`  ${p}: ${String(err.message).slice(0, 80)}, retrying`)
      await sleep(20_000)
    }
  }
}
async function ok(p, init) {
  const r = await call(p, init)
  if (r.status >= 400) throw new Error(`${p}: ${r.status} ${r.error}`)
  return r.data
}
const postOp = (p, op) => call(p, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })
const postJson = (p, body) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

async function pay(role, to, atomic, label) {
  const w = WALLETS[role]
  for (let i = 0; ; i++) {
    try {
      const t = await rpc(role, 'transfer', { destinations: [{ address: to, amount: Number(atomic) }], account_index: w.account, priority: 0 })
      state.paidTxids = [...(state.paidTxids ?? []), t.tx_hash]
      save()
      md(`- \`${label}\` (${role}): [${t.tx_hash}](https://stagenet.xmrchain.net/tx/${t.tx_hash}) — ${xmr(atomic)} sXMR, network fee ${xmr(t.fee)}`)
      return t.tx_hash
    } catch (err) {
      if (!/unlocked|not enough/i.test(err.message) || i > 90) throw err
      console.log(`  ${label}: waiting for unlocked funds in ${role}`)
      await sleep(MIN)
    }
  }
}

async function height() {
  return Number((await ok('/api/health')).wallet.height)
}

async function figures(label) {
  const h = await ok('/api/health')
  const s = h.safety ?? {}
  const sol = h.solvency ?? {}
  const pool = state.assetId ? await ok(`/api/pool?asset=${state.assetId}`) : null
  md(
    `  - figures after ${label}: liabilities ${xmr(sol.liabilitiesAtomic)}, held ${xmr(sol.heldAtomic)}, ` +
      `pool ${pool ? `${xmr(pool.reserveAtomic)} sXMR / ${pool.poolUnits} units` : '—'}, money in: ${s.newMoneyIn}, money out: ${s.moneyOut}`,
  )
  return { h, s, sol, pool }
}

// ---------------------------------------------------------------- payouts on chain

/** A payout the book reported with a txid, seen in the receiving wallet with this exact amount. */
async function seenTxid(role, txid, amount, label) {
  const w = WALLETS[role]
  const start = Date.now()
  let got = 0n
  for (;;) {
    await rpc(role, 'refresh').catch(() => {})
    try {
      const r = await rpc(role, 'get_transfer_by_txid', { txid, account_index: w.account })
      const list = r.transfers ?? (r.transfer ? [r.transfer] : [])
      got = list.filter((t) => t.type === 'in' || t.type === 'pool').reduce((s, t) => s + BigInt(t.amount), 0n)
      if (got > 0n) break
    } catch (err) {
      if (!/not found|No such|wrong/i.test(err.message)) throw err
    }
    if (Date.now() - start > 30 * MIN) break
    await sleep(30_000)
  }
  state.seen.push(txid)
  if (got === BigInt(amount)) expectIn(role, amount, label)
  return check(`${label}: payout seen in the ${role} wallet`, got === BigInt(amount), `tx ${txid}, wallet received ${xmr(got)}, book says ${xmr(amount)}`)
}

/**
 * A payout the API gives no txid for (change, refunds, queued exits): found by amount.
 * Only transfers from this rehearsal count: the team wallets are reused across rehearsals, and
 * an older payout of the same amount must never satisfy a newer check.
 */
async function seenAmount(role, label, match, describe) {
  const w = WALLETS[role]
  const start = Date.now()
  const minHeight = state.startHeight ?? Infinity
  for (;;) {
    await rpc(role, 'refresh').catch(() => {})
    const t = await rpc(role, 'get_transfers', { in: true, pool: true, account_index: w.account })
    const hit = [...(t.in ?? []), ...(t.pool ?? [])].find(
      (x) =>
        (!x.height || x.height >= minHeight) &&
        !state.seen.includes(x.txid) &&
        !(state.paidTxids ?? []).includes(x.txid) &&
        match(BigInt(x.amount)),
    )
    if (hit) {
      state.seen.push(hit.txid)
      expectIn(role, hit.amount, label)
      return check(`${label}: payout seen in the ${role} wallet`, true, `tx ${hit.txid}, ${xmr(hit.amount)} (${describe})`)
    }
    if (Date.now() - start > 30 * MIN) return check(`${label}: payout seen in the ${role} wallet`, false, `nothing matching ${describe} after 30 minutes`)
    await sleep(30_000)
  }
}

// ---------------------------------------------------------------- book ops

// Every order carries a price limit (docs/slippage.md). The plan's buys sign
// the quote plus 5%; drill orders that are refused for another reason, or left
// unpaid, sign NO_PRICE_CAP so that reason is the one checked.
function orderOp(role, { refundRole = role, maxPricePerUnit = NO_PRICE_CAP } = {}) {
  const k = keysFor(role)
  const rho = crypto.randomBytes(32)
  return { rho, op: signOp(encodeOrderBody({ assetId: unhex(state.assetId), buyerPk: k.pub, rho, maxPricePerUnit, refundTo: address(refundRole) }), k.priv) }
}

async function waitOrder(orderId, label, maxMs = 120 * MIN) {
  const start = Date.now()
  let last = ''
  for (;;) {
    const o = await ok(`/api/order/${orderId}`)
    const line = `${o.status} conf=${o.confirmations ?? '?'}`
    if (line !== last) console.log(`  ${label}: ${line}`)
    last = line
    if (!['awaiting_payment', 'confirming', 'pending', 'refund_queued', 'refunding'].includes(o.status)) return o
    if (Date.now() - start > maxMs) throw new Error(`${label}: still ${o.status}`)
    await sleep(20_000)
  }
}

async function noteOf(role, rho) {
  const notes = await ok(`/api/notes?owner=${pubHex(role)}`)
  return (Array.isArray(notes) ? notes : (notes.notes ?? [])).find((n) => n.rho === rho) ?? null
}

function exitOpFor(role, rho, units, minProceeds = ANY_FLOOR) {
  const k = keysFor(role)
  const r = unhex(rho)
  return signOp(
    encodeExitBody({
      assetId: unhex(state.assetId),
      value: BigInt(units),
      ownerPk: k.pub,
      rho: r,
      unitsToSell: BigInt(units),
      minProceeds,
      spendMarker: spendMarkerFor(r, k.pub),
      notAfterHeight: 0n,
      payoutTo: address(role),
    }),
    k.priv,
  )
}

async function buy(name, role, amount) {
  const rec = state.orders[name] ?? {}
  if (rec.checked) return rec
  if (!rec.orderId) {
    const pool = await ok(`/api/pool?asset=${state.assetId}`)
    const headroom = AMT.maxMarket - BigInt(pool.reserveAtomic)
    let budget = amount < AMT.maxOrder ? amount : AMT.maxOrder
    if (headroom < budget) budget = headroom
    const quote = await ok(`/api/quote?asset=${state.assetId}&side=buy&atomic=${budget}`)
    const o = orderOp(role, { maxPricePerUnit: maxPriceFromQuote({ spentAtomic: BigInt(quote.spentAtomic), unitsOut: BigInt(quote.unitsOut) }, BUY_BPS) })
    const placed = await postOp('/api/order', o.op)
    if (placed.status >= 400) throw new Error(`${name}: ${placed.status} ${placed.error}`)
    Object.assign(rec, {
      role,
      amount: String(amount),
      budget: String(budget),
      rho: hex(o.rho),
      orderId: placed.data.orderId,
      payTo: placed.data.payTo,
      reserveBefore: String(pool.reserveAtomic),
      quote: { unitsOut: String(quote.unitsOut), spentAtomic: String(quote.spentAtomic), lpFeeAtomic: String(quote.lpFeeAtomic ?? 0) },
    })
    state.orders[name] = rec
    save()
  }
  if (!rec.paid) {
    await pay(role, rec.payTo, BigInt(rec.amount), `${name} deposit`)
    rec.paid = true
    save()
  }
  const o = await waitOrder(rec.orderId, name)
  Object.assign(rec, { status: o.status, units: String(o.unitsFilled ?? 0), spent: String(o.spentAtomic ?? 0), refund: String(o.refundAtomic ?? 0), confirmations: o.confirmations, reason: o.reason ?? '' })
  // The pool as this fill left it, read once (nothing else trades in between).
  if (rec.reserveAfter === undefined) rec.reserveAfter = String((await ok(`/api/pool?asset=${state.assetId}`)).reserveAtomic)
  save()
  md(`  - ${name} (${role}): **${o.status}**, sent ${xmr(rec.amount)}, spent ${xmr(rec.spent)}, units ${rec.units}, returned ${xmr(rec.refund)}${rec.reason ? ` (${rec.reason})` : ''}`)
  check(`${name} filled at ${state.fill}+ confirmations`, o.status === 'filled' && Number(o.confirmations ?? 0) >= state.fill, `${o.status}, ${o.confirmations} confirmations`)
  if (o.status !== 'filled') return rec
  const receipt = await ok(`/api/receipt?owner=${pubHex(role)}&rho=${rec.rho}`)
  const spent = BigInt(rec.spent)
  const platform = BigInt(receipt.platformFeeAtomic)
  const creator = BigInt(receipt.creatorFeeAtomic)
  const lp = BigInt(receipt.lpFeeAtomic ?? -1)
  check(
    `${name} fees: platform exactly ${state.P} bps, platform + creator exactly ${state.P + state.C} bps of the spend`,
    BigInt(receipt.platformBps) === BigInt(state.P) &&
      BigInt(receipt.creatorBps) === BigInt(state.C) &&
      platform === (spent * BigInt(state.P)) / BPS &&
      platform + creator === (spent * BigInt(state.P + state.C)) / BPS,
    `spent ${spent}, platform ${platform}, creator ${creator} (receipt bps ${receipt.platformBps}/${receipt.creatorBps})`,
  )
  // No LP cut: the v5 receipt signs LP 0, the quote said 0, and the pool
  // reserve grew by exactly spend - platform - creator (the swap input; the
  // platform and creator parts left the pool, nothing stayed behind).
  const grew = BigInt(rec.reserveAfter) - BigInt(rec.reserveBefore)
  check(
    `${name} no LP cut: reserve grew by exactly spend - platform - creator`,
    Number(receipt.receiptVersion) >= 5 &&
      BigInt(receipt.lpBps) === LP_BPS &&
      lp === 0n &&
      rec.quote.lpFeeAtomic === '0' &&
      grew === spent - platform - creator,
    `receipt v${receipt.receiptVersion} lp ${receipt.lpFeeAtomic} at ${receipt.lpBps} bps (quoted ${rec.quote.lpFeeAtomic}); reserve ${rec.reserveBefore} -> ${rec.reserveAfter}, +${grew} = spent ${spent} - platform ${platform} - creator ${creator}`,
  )
  check(`${name} never above 5%`, (platform + creator + lp) * BPS <= spent * CEILING_BPS, `${platform + creator + lp} of ${spent}`)
  check(
    `${name} fill equals the pre-trade quote`,
    rec.units === rec.quote.unitsOut && rec.spent === rec.quote.spentAtomic,
    `quote ${rec.quote.unitsOut} units for ${rec.quote.spentAtomic}, fill ${rec.units} for ${rec.spent} (budget ${rec.budget})`,
  )
  addCreatorFee(creator)
  if (BigInt(rec.refund) > 0n) {
    await seenAmount(role, `${name} change`, (a) => a === BigInt(rec.refund), `exactly ${xmr(rec.refund)}`)
  }
  rec.checked = true
  save()
  return rec
}

async function sellNote(name, role, rho) {
  state.sells = state.sells ?? {}
  if (state.sells[name]?.checked) return state.sells[name]
  const pool = await ok(`/api/pool?asset=${state.assetId}`)
  let rec = state.sells[name]
  if (!rec?.status) {
    const note = await noteOf(role, rho)
    if (!note) throw new Error(`${name}: no note ${rho.slice(0, 12)}… for ${role}`)
    let r
    for (let i = 0; i < 120; i++) {
      const quote = await ok(`/api/quote?asset=${state.assetId}&side=sell&units=${note.units}`)
      r = await postOp('/api/exit', exitOpFor(role, rho, note.units, minOutFromQuote(BigInt(quote.payoutAtomic), SELL_BPS)))
      rec = { role, rho, units: String(note.units), quoteGross: String(quote.grossAtomic), quoteLp: String(quote.lpFeeAtomic ?? 0), reserveBefore: String(pool.reserveAtomic) }
      if (!(r.status === 409 && /becomes sellable/.test(r.error ?? ''))) break
      await sleep(30_000)
    }
    if (r.status >= 400) {
      state.sells[name] = { ...rec, status: `refused ${r.status}`, error: r.error }
      save()
      check(`${name} sell`, false, `${r.status} ${r.error}`)
      return state.sells[name]
    }
    Object.assign(rec, { status: r.data.status, gross: String(r.data.grossAtomic), exitFee: String(r.data.exitFeeAtomic), payout: String(r.data.payoutAtomic), txid: r.data.txid ?? '' })
    rec.reserveAfter = String((await ok(`/api/pool?asset=${state.assetId}`)).reserveAtomic)
    state.sells[name] = rec
    save()
  }
  const gross = BigInt(rec.gross)
  const pf = (gross * BigInt(pool.platformFeeBps)) / BPS
  const cf = (gross * BigInt(pool.creatorFeeBps)) / BPS
  md(`  - ${name} (${role}): **${rec.status}**, ${rec.units} units, gross ${xmr(gross)}, exit fee ${xmr(rec.exitFee)}, paid ${xmr(rec.payout)}${rec.txid ? `, tx ${rec.txid}` : ''}`)
  check(`${name} gross equals the pre-trade quote`, rec.gross === rec.quoteGross, `quote ${rec.quoteGross}, sold ${rec.gross}`)
  check(
    `${name} fees: payout = gross − ${pool.platformFeeBps} bps − ${pool.creatorFeeBps} bps − exit fee, exactly`,
    gross - pf - cf - BigInt(rec.exitFee) === BigInt(rec.payout),
    `${gross} − ${pf} − ${cf} − ${rec.exitFee} = ${gross - pf - cf - BigInt(rec.exitFee)}, paid ${rec.payout}`,
  )
  // No LP cut: the reserve fell by exactly the gross (nothing stayed behind).
  if (rec.reserveBefore !== undefined && rec.reserveAfter !== undefined) {
    const fell = BigInt(rec.reserveBefore) - BigInt(rec.reserveAfter)
    check(
      `${name} no LP cut: reserve fell by exactly the gross`,
      BigInt(pool.liquidityFeeBps ?? -1) === LP_BPS && fell === gross && rec.quoteLp === '0',
      `reserve ${rec.reserveBefore} -> ${rec.reserveAfter}, fell ${fell}, gross ${gross} (pool LP ${pool.liquidityFeeBps} bps, quoted LP ${rec.quoteLp})`,
    )
  }
  addCreatorFee(cf)
  if (rec.txid) await seenTxid(role, rec.txid, rec.payout, `${name} payout`)
  else await seenAmount(role, `${name} payout`, (a) => a === BigInt(rec.payout), `exactly ${xmr(rec.payout)}, status ${rec.status}`)
  rec.checked = true
  save()
  return rec
}

async function opsAction(action, reason) {
  const key = loadOperatorKey(OPERATOR_KEY)
  const fields = { action, assetId: '*', reason, expiresMs: Date.now() + 4 * MIN }
  const signatureHex = crypto.sign(null, actionBytes(fields), key.privateKey).toString('hex')
  return postJson('/api/ops/action', { ...fields, signatureHex })
}

function lpAddOp(role, lpRho, notAfter, minShares = ANY_FLOOR) {
  const k = keysFor(role)
  return signOp(
    encodeLpAddBody({ assetId: unhex(state.assetId), ownerPk: k.pub, lpRho, noteRho: null, noteValue: 0n, spendMarker: null, minShares, notAfterHeight: BigInt(notAfter), refundTo: address(role) }),
    k.priv,
  )
}

const sym = (p) => p + crypto.randomBytes(3).toString('hex').toUpperCase().replace(/\d/g, (d) => 'GHIJKLMNOP'[d]).slice(0, 5)

async function launchBody(name, symbol) {
  const splits = C_BPS > 0n ? { creator: 10_000 } : {}
  const body = {
    name,
    symbol,
    modes: { venue: 'pool' },
    seedAtomic: String(AMT.seed),
    identity: { creator: { pubkey: pubHex('creator') } },
    fees: { totalBuyBps: Number(P_BPS + C_BPS), splits },
  }
  const { priv } = keysFor('creator')
  if (P_BPS !== 100n) {
    body.fees.platformBps = Number(P_BPS)
    body.ownerTermsSig = crypto
      .sign(null, ownerTermsMessage({ networkByte: state.networkByte, symbol, name, platformBps: P_BPS, totalBuyBps: P_BPS + C_BPS, splits: C_BPS > 0n ? { creator: 10_000n } : {} }), priv)
      .toString('hex')
  } else {
    body.feeWaiverSig = crypto.sign(null, waiverMessage({ networkByte: state.networkByte, symbol, name }), priv).toString('hex')
  }
  return body
}

/** Stop here unless the book is running with these caps; the next run continues. */
async function requireCaps({ market, book }, why) {
  const caps = (await ok('/api/health')).safety?.caps ?? {}
  if (String(caps.maxMarketLiabilitiesAtomic) === String(market) && String(caps.maxBookLiabilitiesAtomic) === String(book)) return
  md(`\n> rehearsal paused at ${stamp()}: ${why}. Restart the rehearsal book with the same env except:`)
  md(`>   XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC=${market} XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC=${book}`)
  md(`> (it reports market ${caps.maxMarketLiabilitiesAtomic ?? 'none'}, book ${caps.maxBookLiabilitiesAtomic ?? 'none'}), then run \`node tools/poc-rehearsal.mjs run\` again.`)
  save()
  process.exit(3)
}

// ---------------------------------------------------------------- init

function bookEnv() {
  const env = {
    PORT: new URL(BOOK).port || '5199',
    XMRPAD_NETWORK: 'stagenet',
    XMRPAD_WALLET: 'rpc',
    XMRPAD_WALLET_RPC_URL: '<the rehearsal book wallet-rpc, NOT a live book wallet>',
    XMRPAD_DB: path.join(DIR, 'book.db'),
    XMRPAD_DIRECTORY_DB: path.join(DIR, 'directory.db'),
    XMRPAD_OPERATOR_KEY: OPERATOR_KEY,
    XMRPAD_OPERATOR_TOKEN: '<pick one; pass the same to this tool>',
    XMRPAD_ALLOWLIST_FILE: ALLOWLIST,
    XMRPAD_OWNER_KEYS: pubHex('creator'),
    XMRPAD_MAX_ORDER_ATOMIC: String(AMT.maxOrder),
    XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(AMT.maxMarket),
    XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: String(AMT.maxBook),
    XMRPAD_CONFIRMATIONS: '10',
    XMRPAD_EXIT_FINALITY: '15',
    XMRPAD_BATCH_PAYOUTS: 'off',
  }
  if (SCALE < 1) {
    env.XMRPAD_TEST_MIN_BUY_ATOMIC = String(AMT.minBuyFloor)
    env.XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS = String(FIXED_COST_BPS)
  }
  return env
}

const NET_FEE = 100_000_000n // 0.0001 per send, generous for stagenet
function funding() {
  const need = Object.fromEntries(ROLES.map((r) => [r, 0n]))
  need.creator += AMT.seed + NET_FEE
  for (const [, role, a] of BUYS) need[role] += a + NET_FEE
  need.lp += AMT.lpOver + AMT.lp + 2n * NET_FEE
  return need
}

async function init() {
  state.addresses = {}
  for (const role of ROLES) {
    const w = WALLETS[role]
    state.addresses[role] = (await rpc(role, 'get_address', { account_index: w.account, address_index: [0] })).address
  }
  save()
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ keys: TEAM.map(pubHex), addresses: TEAM.map((r) => state.addresses[r]) }, null, 2))
  console.log(`allowlist written: ${ALLOWLIST} (${TEAM.length} keys, ${TEAM.length} addresses; the outsider is on neither)`)
  console.log(`\nstate dir ${DIR} (plan v${PLAN_VERSION})`)
  console.log(`seed plan ${SEED_XMR} XMR at scale ${SCALE}: seed ${xmr(AMT.seed)}, per order ${xmr(AMT.maxOrder)}, per market ${xmr(AMT.maxMarket)}, book ${xmr(AMT.maxBook)} sXMR`)
  console.log(`buys: ${BUYS.map(([n, r, a]) => `${n} ${r} ${xmr(a)}`).join(', ')}; LP ${xmr(AMT.lpOver)} (refused, above the cap) then ${xmr(AMT.lp)}`)
  console.log('the seed becomes locked pool depth: it can never be withdrawn')
  console.log('\nfunding needed (unlocked) vs what each wallet holds:')
  const need = funding()
  let short = false
  for (const role of ROLES) {
    const w = WALLETS[role]
    const b = await rpc(role, 'get_balance', { account_index: w.account }).catch((e) => ({ error: e.message }))
    const have = b.error ? null : BigInt(b.unlocked_balance)
    const lacking = have !== null && have < need[role]
    short ||= lacking
    console.log(`  ${role.padEnd(8)} :${w.port} acct ${w.account}  needs ${xmr(need[role])}  unlocked ${have === null ? `? (${b.error})` : xmr(have)}${lacking ? '  << SHORT' : ''}`)
  }
  console.log(`  total     ${xmr(Object.values(need).reduce((a, b) => a + b, 0n))} sXMR (create fee waived: owner key)`)
  if (short) console.log('\nsome wallets are short; fund them and wait 10 blocks before `run`.')
  console.log('\nrehearsal book env (PowerShell), a SEPARATE book with its own wallet-rpc and db:')
  for (const [k, v] of Object.entries(bookEnv())) console.log(`  $env:${k}='${v}'`)
  console.log('  node server/index.js')
  console.log(
    `\nthen, in this tool's shell: $env:XMRPAD_POC_SEED_XMR='${SEED_XMR}'; $env:XMRPAD_POC_SCALE='${SCALE}'; $env:XMRPAD_POC_DIR='${DIR}'; ` +
      `$env:XMRPAD_BOOK_URL='${BOOK}'; $env:XMRPAD_OPERATOR_TOKEN='<same token>'; node tools/poc-rehearsal.mjs run`,
  )
}

// ---------------------------------------------------------------- run

const steps = {}

steps.preflight = async () => {
  const h = await ok('/api/health')
  if (h.network !== 'stagenet' || h.simulated) throw new Error(`refusing: book is ${h.network}, simulated=${h.simulated}`)
  if (!process.env.XMRPAD_OPERATOR_TOKEN) throw new Error('set XMRPAD_OPERATOR_TOKEN: the cap drill reads the caps from operator health')
  state.networkByte = h.networkByte
  state.fill = Number(h.confirmationsRequired)
  state.sell = Number(h.exitFinalityConfirmations)
  save()
  md(`\n## Mainnet PoC rehearsal (pool launch, seed ${SEED_XMR} XMR, scale ${SCALE}, plan v${PLAN_VERSION}), started ${stamp()}\n`)
  md(`Steps of docs/mainnet-poc-plan.md for the ${SEED_XMR} XMR seed on stagenet, every amount and cap x ${SCALE}; state in ${DIR}. Book ${BOOK}; wallets ${Object.entries(WALLETS).map(([r, w]) => `${r}=:${w.port}/${w.account}`).join(', ')}.\n`)
  md(`### 1. Preflight`)
  const s = h.safety ?? {}
  const caps = s.caps ?? {}
  check('confirmations 10 to fill, 15 to sell', state.fill === 10 && state.sell === 15, `fill ${state.fill}, sell ${state.sell}`)
  check(
    'caps are the plan at this scale',
    String(caps.maxOrderAtomic) === String(AMT.maxOrder) && String(caps.maxMarketLiabilitiesAtomic) === String(AMT.maxMarket) && String(caps.maxBookLiabilitiesAtomic) === String(AMT.maxBook),
    `order ${caps.maxOrderAtomic}, market ${caps.maxMarketLiabilitiesAtomic}, book ${caps.maxBookLiabilitiesAtomic}`,
  )
  check('allowlist on with the 6 team keys and addresses', s.allowlist?.enabled === true && Number(s.allowlist.keys) === TEAM.length && Number(s.allowlist.addresses) === TEAM.length, JSON.stringify({ enabled: s.allowlist?.enabled, keys: s.allowlist?.keys, addresses: s.allowlist?.addresses }))
  check('halt off, money in and out open', !s.halt?.halted && s.newMoneyIn === 'open' && s.moneyOut === 'open', `in: ${s.newMoneyIn}; out: ${s.moneyOut}`)
  check('payouts are not batched (the mainnet default)', h.payouts?.batching?.enabled === false, `batching ${JSON.stringify(h.payouts?.batching ?? null)}`)
  check('nettype gate passed', s.nettypeGate?.ok === true, JSON.stringify(s.nettypeGate ?? null).slice(0, 160))
  const rules = await ok('/api/rules')
  const signedFees = rules.active?.rules?.fees ?? {}
  check(
    'rules in force: no LP cut on pool trades, pool creator max 400 bps, 10 XMR graduation',
    String(h.poolLpBps) === String(LP_BPS) &&
      String(h.maxPoolCreatorBps) === String(CEILING_BPS - 100n - LP_BPS) &&
      signedFees.poolLpBps === String(LP_BPS) &&
      signedFees.poolCreatorMaxBps === String(CEILING_BPS - 100n - LP_BPS) &&
      String(h.graduationReserveAtomic) !== '20000000000000',
    `health poolLpBps ${h.poolLpBps}, maxPoolCreatorBps ${h.maxPoolCreatorBps}; signed rules poolLpBps ${signedFees.poolLpBps}, poolCreatorMaxBps ${signedFees.poolCreatorMaxBps}; graduation ${xmr(h.graduationReserveAtomic)} (a test override may lower it on stagenet; 20 means the old rules are still in force; 25 / 475 means the 2026-10-15 rules are, so start a fresh book)`,
  )
  md(`  - rules v${rules.active?.version} \`${String(rules.active?.hash ?? '').slice(0, 16)}…\`, operator \`${rules.operatorPk}\`, min buy ${xmr(h.minBuy?.atomic)} (${h.minBuy?.basis}), exit fee ${xmr(h.exitFee?.atomic)} (${h.exitFee?.basis})`)
  await figures('preflight')
}

steps.launch = async () => {
  md(`\n### 2. Pool launch by the owner key`)
  if (!state.assetId) {
    const base = { modes: { venue: 'pool' }, seedAtomic: String(AMT.seed) }
    const anon = await postJson('/api/market', { ...base, name: 'No Key', symbol: sym('NK') })
    check('creating a market with no creator key is refused', anon.status === 403, `${anon.status} ${anon.error}`)
    const outsider = await postJson('/api/market', { ...base, name: 'Outsider', symbol: sym('OU'), identity: { creator: { pubkey: pubHex('outsider') } } })
    check('creating a market with the outsider key is refused', outsider.status === 403, `${outsider.status} ${outsider.error}`)
    const symbol = sym('POC')
    const created = await ok('/api/market', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await launchBody('PoC Pool', symbol)) })
    Object.assign(state, { assetId: created.assetId, symbol: created.symbol, launch: { payTo: created.payTo, dueAtomic: String(created.dueAtomic), metadataHash: created.metadataHash } })
    save()
    md(`  - ${created.symbol}, asset \`${created.assetId}\`, metadataHash \`${created.metadataHash}\`; fee sentence: "${created.feeSentence}"`)
    check('create fee waived for the owner key', created.feeWaived === true && BigInt(created.feeAtomic) === 0n, `feeWaived ${created.feeWaived}, fee ${xmr(created.feeAtomic)} (not waived it would be ${xmr((await ok('/api/health')).fees.createAtomic)})`)
    check('due is the seed alone', BigInt(created.dueAtomic) === AMT.seed, `due ${xmr(created.dueAtomic)}, seed ${xmr(AMT.seed)}`)
    // Pool terms: platform + the creator part, no LP cut and no clamp (the
    // creator part is the same on every venue, under the 5% ceiling).
    check(
      `locked terms: ${P_BPS} bps platform + ${LP_BPS} bps LP + ${C_BPS} bps creator (buy/sell ${P_BPS + LP_BPS + C_BPS} bps) on pool buys and sells`,
      created.modes.venue === 'pool' &&
        P_BPS + C_BPS <= CEILING_BPS &&
        BigInt(created.fees.platformBps) === P_BPS &&
        BigInt(created.fees.creatorBps) === C_BPS &&
        BigInt(created.fees.pool.lpBps ?? -1) === LP_BPS &&
        BigInt(created.fees.pool.creatorBps) === C_BPS &&
        BigInt(created.fees.pool.buyBps) === P_BPS + LP_BPS + C_BPS &&
        BigInt(created.fees.pool.sellBps) === P_BPS + LP_BPS + C_BPS,
      JSON.stringify(created.fees.pool),
    )
  }
  if (!state.launch.paid) {
    await pay('creator', state.launch.payTo, BigInt(state.launch.dueAtomic), 'pool seed')
    state.launch.paid = true
    save()
  }
  let lastConf = 0
  for (let i = 0; ; i++) {
    const t = await ok(`/api/token?asset=${state.assetId}`)
    if (t.status === 'active') break
    lastConf = Number(t.feePayment?.confirmations ?? lastConf)
    if (i > 240) throw new Error(`market still ${t.status}`)
    await sleep(30_000)
  }
  const pool = await ok(`/api/pool?asset=${state.assetId}`)
  state.P = Number(pool.platformFeeBps)
  state.C = Number(pool.creatorFeeBps)
  state.L = Number(pool.liquidityFeeBps ?? 0)
  save()
  check('the pool locked no LP cut at creation', BigInt(state.L) === LP_BPS && BigInt(pool.swapFeeBps ?? -1) === BigInt(state.P + state.C), `liquidityFeeBps ${pool.liquidityFeeBps}, swapFeeBps ${pool.swapFeeBps}`)
  check('not live before 10 confirmations', lastConf < 10, `last seen awaiting at ${lastConf} confirmations`)
  check(
    'live as a pool holding exactly the seed, every share locked',
    pool.open === true && BigInt(pool.reserveAtomic) === AMT.seed && String(pool.lockedShares) === String(pool.totalShares),
    `reserve ${xmr(pool.reserveAtomic)}, ${pool.poolUnits} units, spot ${pool.spotAtomic}, shares ${pool.totalShares} (locked ${pool.lockedShares})`,
  )
  await figures('launch')
}

steps.allowlist = async () => {
  md(`\n### 3. Outsiders cannot trade`)
  const a = await postOp('/api/order', orderOp('outsider').op)
  check('an order signed by the outsider key is refused', a.status === 403, `${a.status} ${a.error}`)
  const b = await postOp('/api/order', orderOp('t1', { refundRole: 'outsider' }).op)
  check('a team order refunding to the outsider address is refused', b.status === 403, `${b.status} ${b.error}`)
}

steps.buys = async () => {
  md(`\n### 4. Buys, one at a time, fee-checked`)
  for (const [name, role, amount] of BUYS) {
    await buy(name, role, amount)
    if (name === 'B1' && !state.earlySell) {
      const rec = state.orders.B1
      const early = await postOp('/api/exit', exitOpFor('t1', rec.rho, rec.units))
      state.earlySell = true
      save()
      check('selling before 15 confirmations is refused', early.status === 409 && /15/.test(early.error ?? ''), `${early.status} ${early.error}`)
    }
  }
  const b4 = state.orders.B4
  check(
    `per-order cap: B4 sent ${xmr(b4.amount)}, filled at most ${xmr(AMT.maxOrder)}, the rest returned`,
    b4.status === 'filled' && BigInt(b4.spent) <= AMT.maxOrder && BigInt(b4.refund) === BigInt(b4.amount) - BigInt(b4.spent),
    `spent ${xmr(b4.spent)}, returned ${xmr(b4.refund)}`,
  )
  await figures('buys')
}

steps.lpIn = async () => {
  md(`\n### 5. Liquidity in`)
  for (const [name, amount] of [['L0', AMT.lpOver], ['L1', AMT.lp]]) {
    const rec = state.lp[name] ?? {}
    if (!rec.orderId) {
      const quote = name === 'L1' ? await ok(`/api/lp/quote?asset=${state.assetId}&side=add&atomic=${amount}`) : null
      const lpRho = crypto.randomBytes(32)
      // L1 signs the quote less 1%; L0 is refunded whole for the cap, so its floor never binds.
      const r = await postOp('/api/lp/add', lpAddOp('lp', lpRho, (await height()) + 200, quote ? minOutFromQuote(BigInt(quote.shares), LP_SLIP_BPS) : ANY_FLOOR))
      if (r.status >= 400) throw new Error(`${name}: ${r.status} ${r.error}`)
      Object.assign(rec, {
        amount: String(amount),
        lpRho: hex(lpRho),
        orderId: r.data.orderId,
        payTo: r.data.payTo,
        quote: quote
          ? { shares: String(quote.shares), platform: String(quote.platformFeeAtomic), creator: String(quote.creatorFeeAtomic ?? 0), lp: String(quote.lpFeeAtomic ?? 0), swapSpent: String(quote.swap?.spentAtomic ?? 0) }
          : null,
      })
      state.lp[name] = rec
      save()
    }
    if (!rec.paid) {
      await pay('lp', rec.payTo, amount, `${name} liquidity deposit`)
      rec.paid = true
      save()
    }
    if (rec.checked) continue
    const o = await waitOrder(rec.orderId, name)
    rec.status = o.status
    rec.reason = o.reason ?? ''
    save()
    if (name === 'L0') {
      check(`liquidity above the per-order cap (${xmr(amount)}) is refunded whole`, /refund/.test(o.status) && /per-order cap/.test(rec.reason), `${o.status}: ${rec.reason}`)
      await seenAmount('lp', 'L0 refund', (a) => a < amount && a >= (amount * 95n) / 100n, `between 95% and 100% of ${xmr(amount)}: the deposit less the network fee`)
    } else {
      const positions = await ok(`/api/lp/positions?owner=${pubHex('lp')}`)
      const pos = (Array.isArray(positions) ? positions : []).find((p) => p.lpRho === rec.lpRho)
      rec.shares = String(pos?.shares ?? 0)
      save()
      check('L1 zap: shares equal the pre-trade quote', o.status === 'filled' && rec.shares === rec.quote.shares, `${o.status}, shares ${rec.shares}, quoted ${rec.quote.shares}`)
      check(
        `L1 zap swap fee: platform exactly ${state.P} bps of the swapped part, platform + creator exactly ${state.P + state.C} bps, no LP cut`,
        BigInt(rec.quote.platform) === (BigInt(rec.quote.swapSpent) * BigInt(state.P)) / BPS &&
          BigInt(rec.quote.platform) + BigInt(rec.quote.creator) === (BigInt(rec.quote.swapSpent) * BigInt(state.P + state.C)) / BPS &&
          BigInt(rec.quote.lp ?? -1) === 0n,
        `swap ${rec.quote.swapSpent}, platform ${rec.quote.platform}, creator ${rec.quote.creator}, LP ${rec.quote.lp}`,
      )
      addCreatorFee(rec.quote.creator)
      if (BigInt(o.refundAtomic ?? 0) > 0n) await seenAmount('lp', 'L1 leftover', (a) => a === BigInt(o.refundAtomic), `exactly ${xmr(o.refundAtomic)}`)
    }
    rec.checked = true
    save()
  }
  await figures('liquidity in')
}

steps.sells = async () => {
  md(`\n### 6. Sells, fee-checked, payouts seen on chain`)
  for (const name of ['B1', 'B2', 'B3']) {
    const o = state.orders[name]
    await sellNote(`S-${name}`, o.role, o.rho)
  }
  await figures('sells')
}

steps.lpOut = async () => {
  md(`\n### 7. Liquidity out, then the LP sells its note`)
  const rec = state.lp.L1
  if (!rec.removed) {
    const q = await ok(`/api/lp/quote?asset=${state.assetId}&side=remove&shares=${rec.shares}`)
    const k = keysFor('lp')
    const newRho = crypto.randomBytes(32)
    let r
    for (let i = 0; i < 120; i++) {
      r = await postOp(
        '/api/lp/remove',
        signOp(
          encodeLpRemoveBody({ assetId: unhex(state.assetId), ownerPk: k.pub, lpRho: unhex(rec.lpRho), shares: BigInt(rec.shares), newRho, minAtomic: minOutFromQuote(BigInt(q.payoutAtomic), LP_SLIP_BPS), minUnits: BigInt(q.unitsToNote ?? 0) > 0n ? minOutFromQuote(BigInt(q.unitsToNote), LP_SLIP_BPS) : ANY_FLOOR, zapOut: false, notAfterHeight: BigInt((await height()) + 100), payoutTo: address('lp') }),
          k.priv,
        ),
      )
      if (!(r.status === 409 && /sellable|confirmations/.test(r.error ?? ''))) break
      await sleep(30_000)
    }
    if (r.status >= 400) throw new Error(`LP withdrawal: ${r.status} ${r.error}`)
    rec.removed = { quote: { atomicOut: String(q.atomicOut), unitsOut: String(q.unitsOut) }, status: r.data.status, atomicOut: String(r.data.atomicOut), unitsOut: String(r.data.unitsOut), payout: String(r.data.payoutAtomic), txid: r.data.txid ?? '', newRho: r.data.newRho || hex(newRho) }
    save()
  }
  const x = rec.removed
  md(`  - L1 withdraw: **${x.status}**, ${xmr(x.atomicOut)} sXMR + ${x.unitsOut} units as a note, paid ${xmr(x.payout)}`)
  check('L1 withdrawal equals the pre-trade quote', x.atomicOut === x.quote.atomicOut && x.unitsOut === x.quote.unitsOut, `quote ${x.quote.atomicOut} + ${x.quote.unitsOut} units, got ${x.atomicOut} + ${x.unitsOut}`)
  if (!rec.removeSeen) {
    if (x.txid) await seenTxid('lp', x.txid, x.payout, 'L1 withdrawal')
    else await seenAmount('lp', 'L1 withdrawal', (a) => a === BigInt(x.payout), `exactly ${xmr(x.payout)}`)
    rec.removeSeen = true
    save()
  }
  await sellNote('S-LPnote', 'lp', x.newRho)
  await figures('liquidity out')
}

steps.creatorClaim = async () => {
  md(`\n### 8. Creator claim`)
  if (!state.claim) {
    const e = await ok(`/api/creator?asset=${state.assetId}`)
    check('creator earnings equal the sum of every trade\'s creator part', BigInt(e.earnedAtomic) === BigInt(state.creatorFees), `book ${e.earnedAtomic}, tool's sum ${state.creatorFees}`)
    const k = keysFor('creator')
    const op = signOp(
      encodeCreatorClaimBody({ assetId: unhex(state.assetId), ownerPk: k.pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: BigInt((await height()) + 20), payoutTo: address('creator') }),
      k.priv,
    )
    const r = await postOp('/api/creator/claim', op)
    state.claim = { ...(r.data ?? { error: r.error }), http: r.status, claimable: String(e.claimableNowAtomic) }
    save()
  }
  const c = state.claim
  check(
    'creator claim paid',
    c.http === 200 && c.status === 'paid' && BigInt(c.amountAtomic ?? 0) > 0n,
    `${c.http} ${c.error ?? `${c.status}, ${xmr(c.amountAtomic)} (claimable was ${xmr(c.claimable)})`}`,
  )
  if (c.txid && !c.seenDone) {
    await seenTxid('creator', c.txid, c.amountAtomic, 'creator claim')
    c.seenDone = true
    save()
  }
  await figures('creator claim')
}

steps.killSwitch = async () => {
  md(`\n### 9. Kill switch: halt with exits open, then resume`)
  if (!state.halted) {
    const halt = await opsAction('halt', 'PoC rehearsal: halt drill')
    check('the operator halts with a signed action', halt.status === 200, `${halt.status} ${halt.error ?? ''}`)
    state.halted = true
    save()
  }
  if (!state.haltRefused) {
    const refused = await postOp('/api/order', orderOp('t2').op)
    check('while halted, a new order is refused', refused.status === 503 && /halt/i.test(refused.error ?? ''), `${refused.status} ${refused.error}`)
    state.haltRefused = true
    save()
  }
  await sellNote('S-B4-halted', 't4', state.orders.B4.rho)
  if (!state.resumed) {
    const resume = await opsAction('resume', 'PoC rehearsal: resume drill')
    check('the operator resumes with a signed action', resume.status === 200, `${resume.status} ${resume.error ?? ''}`)
    state.resumed = true
    save()
  }
  const accepted = await postOp('/api/order', orderOp('t2').op)
  check('after resume a new order is accepted (left unpaid)', accepted.status === 200, `${accepted.status} ${accepted.error ?? `order ${String(accepted.data?.orderId).slice(0, 8)}…`}`)
  await figures('kill switch')
}

steps.reserves = async () => {
  md(`\n### 10. Reserve proof covering the pool`)
  let r
  for (let i = 0; ; i++) {
    const res = await call('/api/reserves')
    if (res.status === 200) {
      r = res.data
      break
    }
    if (!(res.status === 503 && /waiting to confirm/.test(res.error ?? '')) || i > 120) throw new Error(`/api/reserves: ${res.status} ${res.error}`)
    if (i === 0) check('no proof while payouts are unconfirmed (it would under-prove)', true, `503 ${res.error}`)
    await sleep(30_000)
  }
  const check2 = await rpc('creator', 'check_reserve_proof', { address: r.address, message: r.message, signature: r.signature })
  const held = BigInt(check2.total) - BigInt(check2.spent)
  const pool = await ok(`/api/pool?asset=${state.assetId}`)
  check(
    'the proof verifies from an outside wallet and covers liabilities, which include the pool',
    check2.good === true && held >= BigInt(r.liabilitiesAtomic) && held === BigInt(r.balanceAtomic) && BigInt(r.liabilitiesAtomic) >= BigInt(pool.reserveAtomic),
    `good=${check2.good}, held ${xmr(held)}, book balance ${xmr(r.balanceAtomic)}, liabilities ${xmr(r.liabilitiesAtomic)}, pool ${xmr(pool.reserveAtomic)}, height ${r.height}, root ${r.liabilityRoot?.root ?? '—'}${r.cached ? ' (cached)' : ''}`,
  )
}

steps.capMarket = async () => {
  md(`\n### 11a. Cap drill: market cap lowered to the seed`)
  await requireCaps({ market: AMT.seed, book: AMT.maxBook }, 'the market-cap drill needs the market cap lowered to the seed')
  const a = await postOp('/api/order', orderOp('t2').op)
  check('with the market at its cap, a new order is refused', a.status === 503 && /market has reached its cap/.test(a.error ?? ''), `${a.status} ${a.error}`)
  const b = await postOp('/api/lp/add', lpAddOp('lp', crypto.randomBytes(32), (await height()) + 100))
  check('with the market at its cap, a liquidity deposit is refused', b.status === 503 && /market has reached its cap/.test(b.error ?? ''), `${b.status} ${b.error}`)
  const rules = await ok('/api/rules')
  md(`  - rules now v${rules.active?.version}; pending: ${rules.pending ? JSON.stringify(rules.pending.changes) : 'none'}`)
}

steps.capBook = async () => {
  md(`\n### 11b. Cap drill: book cap lowered to the seed`)
  await requireCaps({ market: AMT.seed, book: AMT.seed }, 'the book-cap drill needs the book cap lowered to the seed as well')
  const a = await postOp('/api/order', orderOp('t2').op)
  check('with the book at its cap, a new order is refused', a.status === 503 && /liabilities cap/.test(a.error ?? ''), `${a.status} ${a.error}`)
  const m = await postJson('/api/market', await launchBody('PoC Second', sym('PCS')))
  check('with the book at its cap, a new market is refused', m.status === 503 && /liabilities cap/.test(m.error ?? ''), `${m.status} ${m.error}`)
  await sellNote('S-B5-at-cap', 't1', state.orders.B5.rho)
  check('exits stay open at the caps', state.sells['S-B5-at-cap']?.checked === true, `S-B5 ${state.sells['S-B5-at-cap']?.status}`)
  await figures('cap drill')
}

steps.audit = async () => {
  md(`\n### 12. Payout audit`)
  for (const role of TEAM) {
    const want = BigInt(state.expectedIn[role] ?? 0)
    md(`  - ${role}: ${xmr(want)} sXMR received from the book, each payout matched on chain above`)
  }
  const { sol, pool } = await figures('end of run')
  check(
    'at the end the book owes about the pool alone (locked seed plus rounding, unclaimed dust)',
    BigInt(sol.liabilitiesAtomic) >= BigInt(pool.reserveAtomic) && BigInt(sol.liabilitiesAtomic) - BigInt(pool.reserveAtomic) < AMT.maxOrder / 10n,
    `liabilities ${xmr(sol.liabilitiesAtomic)}, pool ${xmr(pool.reserveAtomic)}`,
  )
}

steps.summary = async () => {
  const passed = state.results.filter((r) => r.pass).length
  md(`\n### Pass/fail\n\n| step | check | result |\n|---|---|---|`)
  for (const r of state.results) md(`| ${r.step} | ${r.check} | ${r.pass ? 'PASS' : '**FAIL**'} |`)
  md(`\n**PoC rehearsal: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
  const copy = path.join(DIR, 'restore-drill-copy.db')
  md(`\n### 13. Restore drill (run by hand, on a copy)\n`)
  md('```text')
  md(`# 1. copy the rehearsal book (online backup; the live file is only read):`)
  md(`node -e "const {DatabaseSync,backup}=require('node:sqlite');backup(new DatabaseSync(process.argv[1],{readOnly:true}),process.argv[2]).then(()=>console.log('copied'))" "${path.join(DIR, 'book.db')}" "${copy}"`)
  md(`# 2. restore drill against the copy (exit 0 = identical restores):`)
  md(`node tools/restore-drill.mjs --db "${copy}" --operator-key "${OPERATOR_KEY}"`)
  md(`# 3. fresh-box half: restore into a new file and rebuild against the wallet`)
  md(`node tools/recovery.mjs restore --to <new.db> --snapshots "${path.join(DIR, 'snapshots')}" --log-from "${copy}"`)
  md(`node tools/recovery.mjs rebuild --snapshots "${path.join(DIR, 'snapshots')}"`)
  md(`# 4. boot a book on <new.db> (another port, same wallet-rpc read-only use): health must show the`)
  md(`#    'restore' freeze and moneyOut paused (V-RS1/V-RS2) until the first reconciliation passes.`)
  md('```')
}

const ORDER = ['preflight', 'launch', 'allowlist', 'buys', 'lpIn', 'sells', 'lpOut', 'creatorClaim', 'killSwitch', 'reserves', 'capMarket', 'capBook', 'audit', 'summary']

const mode = process.argv[2]
if (mode === 'init') {
  await init()
} else if (mode === 'run') {
  if (!state.addresses) throw new Error('run `node tools/poc-rehearsal.mjs init` first')
  const h = await ok('/api/health')
  setNetworkByte(h.networkByte)
  state.networkByte = h.networkByte
  if (state.startHeight == null) {
    state.startHeight = (await rpc('creator', 'get_height')).height
    save()
  }
  for (const name of ORDER) {
    if (state.done.includes(name)) continue
    state.current = name
    console.log(`\n=== ${name} ===`)
    try {
      await steps[name]()
    } catch (err) {
      md(`\n> **rehearsal step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
      throw err
    }
    state.done.push(name)
    save()
  }
} else {
  console.error('usage: node tools/poc-rehearsal.mjs init|run')
  process.exit(2)
}
