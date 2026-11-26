// Stagenet dry run with mainnet-like guardrails on: a team-only allowlist, a
// per-order cap, a per-market cap, a global liabilities cap, the kill switch
// (halt and resume, with exits still open while halted), and the production
// confirmation depths (10 to fill, 15 to sell). Real stagenet transactions,
// micro amounts; every txid and the book's figures go to docs/stagenet-run.md.
//
//   node tools/guardrail-dryrun.mjs init   writes the allowlist and prints the env for the guarded book
//   node tools/guardrail-dryrun.mjs run    drives the guarded book (resumable: data/stagenet-dryrun/state.json)
//
// Payers are accounts in the user wallet (XMRPAD_USER_RPC): account 0 is the
// creator, 1 is team member A, 2 is team member B, 4 is the outsider. The
// guarded book has its own wallet and its own operator key.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { loadOperatorKey } from '../server/receipts.js'
import { actionBytes } from '../server/opsactions.js'
import { ANY_FLOOR, NO_PRICE_CAP, quotedBuyLimit, quotedSellFloor } from './slippage-limits.mjs'

const DIR = path.resolve('data/stagenet-dryrun')
const STATE_FILE = path.join(DIR, 'state.json')
const ALLOWLIST = path.join(DIR, 'allowlist.json')
const OPERATOR_KEY = path.join(DIR, 'operator.key')
const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5197'
const USER_RPC = process.env.XMRPAD_USER_RPC ?? 'http://127.0.0.1:38084/json_rpc'
const LOG_FILE = path.resolve('docs/stagenet-run.md')

export const LIMITS = {
  createFee: 2_000_000_000n, // 0.002
  maxOrder: 2_500_000_000n, // 0.0025 per order
  maxMarket: 4_500_000_000n, // 0.0045 per market
  maxBook: 4_400_000_000n, // 0.0044 across the book
}
const ACCOUNTS = { creator: 0, teamA: 1, teamB: 2, outsider: 4 }

const MIN = 60_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(6)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'

fs.mkdirSync(DIR, { recursive: true })
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { done: [], keys: {}, orders: {}, results: [] }
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
const md = (t) => {
  fs.appendFileSync(LOG_FILE, t.endsWith('\n') ? t : t + '\n')
  console.log(t)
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
  const res = await fetch(USER_RPC, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }), signal: AbortSignal.timeout(120000) })
  const j = await res.json()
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
      if (res.status === 503 && /daemon cannot be read|solvency unknown|do not agree/.test(body.error ?? '') && i < 30) {
        await sleep(20000)
        continue
      }
      return { status: res.status, data: body.data, error: body.error }
    } catch (err) {
      if (i >= 30) throw err
      await sleep(20000)
    }
  }
}
const ok = async (p, init) => {
  const r = await call(p, init)
  if (r.status >= 400) throw new Error(`${p}: ${r.status} ${r.error}`)
  return r.data
}
const postOp = (p, op) => call(p, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })

const address = (role) => state.addresses[role]

async function pay(role, to, atomic, label) {
  for (let i = 0; ; i++) {
    try {
      const t = await rpc('transfer', { destinations: [{ address: to, amount: Number(atomic) }], account_index: ACCOUNTS[role], priority: 0 })
      md(`- \`${label}\`: [${t.tx_hash}](https://stagenet.xmrchain.net/tx/${t.tx_hash}) — ${xmr(atomic)} sXMR`)
      return t.tx_hash
    } catch (err) {
      if (!/unlocked|not enough/i.test(err.message) || i > 60) throw err
      console.log(`  ${label}: waiting for unlocked funds`)
      await sleep(MIN)
    }
  }
}

function result(check, pass, evidence) {
  state.results.push({ check, pass, evidence })
  save()
  md(`  - **${pass ? 'PASS' : 'FAIL'}** ${check}: ${evidence}`)
}

async function figures(label) {
  const h = await ok('/api/health')
  const s = h.safety ?? h.solvency?.safety ?? {}
  const sol = h.solvency ?? {}
  md(
    `  - figures after ${label}: liabilities ${xmr(sol.liabilitiesAtomic)}, wallet ${xmr(sol.walletBalanceAtomic)}, ` +
      `surplus ${xmr(sol.surplusAtomic)}, money in: ${s.newMoneyIn}, money out: ${s.moneyOut}`,
  )
  return { h, s, sol }
}

// Every order carries a price limit (docs/slippage.md). Paid orders sign the
// quote plus 5%; drill orders refused for another reason (allowlist, cap,
// halt) or left unpaid sign NO_PRICE_CAP so that reason is what is checked.
function orderOp(name, role, refundRole = role, { maxPricePerUnit = NO_PRICE_CAP } = {}) {
  const keys = keysFor(role)
  const rho = crypto.randomBytes(32)
  state.orders[name] = { role, rho: hex(rho) }
  save()
  return signOp(encodeOrderBody({ assetId: unhex(state.assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo: address(refundRole) }), keys.priv)
}

async function waitOrder(name, maxMs = 90 * MIN) {
  const start = Date.now()
  for (;;) {
    const o = (await ok(`/api/order/${state.orders[name].orderId}`))
    if (!['awaiting_payment', 'confirming', 'pending', 'refund_queued', 'refunding'].includes(o.status)) {
      Object.assign(state.orders[name], { status: o.status, unitsFilled: String(o.unitsFilled ?? 0), spentAtomic: String(o.spentAtomic ?? 0), refundAtomic: String(o.refundAtomic ?? 0), confirmations: o.confirmations, reason: o.reason ?? '' })
      save()
      return state.orders[name]
    }
    if (Date.now() - start > maxMs) throw new Error(`${name} still ${o.status}`)
    await sleep(20000)
  }
}

async function placeAndPay(name, role, atomic) {
  // Quoted at what the per-order cap lets fill; the rest comes back as change.
  const maxPricePerUnit = await quotedBuyLimit(ok, state.assetId, atomic < LIMITS.maxOrder ? atomic : LIMITS.maxOrder)
  const r = await postOp('/api/order', orderOp(name, role, role, { maxPricePerUnit }))
  if (r.status >= 400) throw new Error(`${name}: ${r.status} ${r.error}`)
  state.orders[name].orderId = r.data.orderId
  save()
  await pay(role, r.data.payTo, atomic, `${name} deposit`)
}

async function sell(name) {
  const rec = state.orders[name]
  const keys = keysFor(rec.role)
  const notes = await ok(`/api/notes?owner=${hex(keys.pub)}`)
  const note = (Array.isArray(notes) ? notes : []).find((n) => n.rho === rec.rho)
  if (!note) throw new Error(`no note for ${name}`)
  const rho = unhex(rec.rho)
  const minProceeds = await quotedSellFloor(ok, state.assetId, note.units, { fallback: ANY_FLOOR })
  const op = signOp(
    encodeExitBody({
      assetId: unhex(state.assetId),
      value: BigInt(note.units),
      ownerPk: keys.pub,
      rho,
      unitsToSell: BigInt(note.units),
      minProceeds,
      spendMarker: spendMarkerFor(rho, keys.pub),
      notAfterHeight: 0n,
      payoutTo: address(rec.role),
    }),
    keys.priv,
  )
  return postOp('/api/exit', op)
}

async function sellWhenFinal(name) {
  for (let i = 0; i < 90; i++) {
    const r = await sell(name)
    if (!(r.status === 409 && /becomes sellable/.test(r.error ?? ''))) return r
    await sleep(30000)
  }
  throw new Error(`${name} never became sellable`)
}

async function opsAction(action, reason) {
  const key = loadOperatorKey(OPERATOR_KEY)
  const expiresMs = Date.now() + 4 * MIN
  const fields = { action, assetId: '*', reason, expiresMs }
  const signatureHex = crypto.sign(null, actionBytes(fields), key.privateKey).toString('hex')
  return call('/api/ops/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...fields, signatureHex }) })
}

// ---------------------------------------------------------------- init

async function init() {
  state.addresses = {}
  for (const [role, index] of Object.entries(ACCOUNTS)) {
    state.addresses[role] = (await rpc('get_address', { account_index: index, address_index: [0] })).address
  }
  save()
  const team = ['creator', 'teamA', 'teamB']
  fs.writeFileSync(
    ALLOWLIST,
    JSON.stringify({ keys: team.map((r) => hex(keysFor(r).pub)), addresses: team.map((r) => state.addresses[r]) }, null, 2),
  )
  console.log(`allowlist written: ${ALLOWLIST} (${team.length} keys, ${team.length} addresses; the outsider is on neither list)`)
  console.log('guarded book env:')
  console.log(`  PORT=5197 XMRPAD_ALLOWLIST_FILE=${ALLOWLIST} XMRPAD_OPERATOR_KEY=${OPERATOR_KEY}`)
  console.log(`  XMRPAD_MAX_ORDER_ATOMIC=${LIMITS.maxOrder} XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC=${LIMITS.maxMarket} XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC=${LIMITS.maxBook}`)
  console.log(`  XMRPAD_TEST_CREATE_FEE_ATOMIC=${LIMITS.createFee} XMRPAD_CONFIRMATIONS=10 XMRPAD_EXIT_FINALITY=15`)
}

// ---------------------------------------------------------------- run

const steps = {}

steps.header = async () => {
  const h = await ok('/api/health')
  if (h.network !== 'stagenet' || h.simulated) throw new Error('refusing: not a real stagenet book')
  setNetworkByte(h.networkByte)
  const s = h.safety ?? {}
  md(`\n## Guardrail dry run (mainnet-like settings on stagenet), started ${stamp()}\n`)
  md(`Separate guarded book on :5197 with its own wallet and operator key. Team = creator, member A, member B (accounts 0, 1, 2 of the user wallet); outsider = account 4, on neither list.\n`)
  md(`- confirmations: fill ${h.confirmationsRequired}, sellable ${h.exitFinalityConfirmations}`)
  md(`- caps: per order ${xmr(LIMITS.maxOrder)}, per market ${xmr(LIMITS.maxMarket)}, whole book ${xmr(LIMITS.maxBook)} sXMR`)
  md(`- allowlist: ${JSON.stringify(s.allowlist ?? null)}`)
  result('production confirmation depths in force', h.confirmationsRequired === 10 && h.exitFinalityConfirmations === 15, `fill ${h.confirmationsRequired}, sell ${h.exitFinalityConfirmations}`)
  result('allowlist on and reporting counts only', s.allowlist?.enabled === true && !JSON.stringify(s.allowlist).includes(state.addresses.creator), `${s.allowlist?.keys ?? s.allowlist?.keyCount} keys, ${s.allowlist?.addresses ?? s.allowlist?.addressCount} addresses`)
}

steps.market = async () => {
  md(`\n### 1. Market creation is team-only`)
  const symbol = () => 'GR' + crypto.randomBytes(2).toString('hex').toUpperCase().replace(/\d/g, (d) => 'ABCDEFGHIJ'[d])
  // graduateAt and supply are derived by the book from its graduation reserve
  // (XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC on a test network, 20 XMR otherwise).
  const curve = { basePrice: '100000', slope: '80' }
  const anon = await call('/api/market', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'No Key', symbol: symbol(), curve }) })
  result('creating a market with no creator key is refused', anon.status === 403, `${anon.status} ${anon.error}`)
  const outsider = await call('/api/market', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Outsider', symbol: symbol(), curve, identity: { creator: { pubkey: hex(keysFor('outsider').pub) } } }),
  })
  result('creating a market with an outsider key is refused', outsider.status === 403, `${outsider.status} ${outsider.error}`)
  const created = await ok('/api/market', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Guarded Micro', symbol: symbol(), curve, identity: { creator: { pubkey: hex(keysFor('creator').pub) } } }),
  })
  state.assetId = created.assetId
  save()
  await pay('creator', created.payTo, BigInt(created.dueAtomic ?? created.feeAtomic), 'create fee')
  for (let i = 0; ; i++) {
    const m = await ok(`/api/token?asset=${state.assetId}`)
    if (m.status === 'active') break
    if (i > 180) throw new Error('market never activated')
    await sleep(30000)
  }
  result('team creator market goes live after its fee confirms', true, `asset ${state.assetId.slice(0, 16)}…`)
  await figures('market live')
}

steps.allowlist = async () => {
  md(`\n### 2. Outsiders cannot trade`)
  const r1 = await postOp('/api/order', orderOp('outsider-order', 'outsider'))
  result('an order signed by an outsider key is refused', r1.status === 403, `${r1.status} ${r1.error}`)
  const r2 = await postOp('/api/order', orderOp('teamA-to-outsider', 'teamA', 'outsider'))
  result('a team order refunding to an outsider address is refused', r2.status === 403, `${r2.status} ${r2.error}`)
}

steps.buys = async () => {
  md(`\n### 3. Team buys, the per-order cap, and fill depth`)
  await placeAndPay('A1', 'teamA', 1_500_000_000n)
  await placeAndPay('B1', 'teamB', 4_000_000_000n)
  const a1 = await waitOrder('A1')
  const b1 = await waitOrder('B1')
  md(`  - A1: ${a1.status}, spent ${xmr(a1.spentAtomic)}, refunded ${xmr(a1.refundAtomic)}, confirmations at read ${a1.confirmations}`)
  md(`  - B1: ${b1.status}, spent ${xmr(b1.spentAtomic)}, refunded ${xmr(b1.refundAtomic)}${b1.reason ? ` (${b1.reason})` : ''}`)
  result('team buy fills only at 10+ confirmations', a1.status === 'filled' && Number(a1.confirmations) >= 10, `A1 filled with ${a1.confirmations} confirmations`)
  result(
    'a 0.004 deposit against a 0.0025 per-order cap fills at most 0.0025 and returns the rest',
    b1.status === 'filled' && BigInt(b1.spentAtomic) <= LIMITS.maxOrder && BigInt(b1.refundAtomic) > 0n,
    `spent ${xmr(b1.spentAtomic)}, returned ${xmr(b1.refundAtomic)}`,
  )
  const early = await sell('A1')
  result('selling before 15 confirmations is refused', early.status === 409 && /15/.test(early.error ?? ''), `${early.status} ${early.error}`)
  await figures('team buys')
}

steps.marketCap = async () => {
  md(`\n### 4. The per-market cap, then the whole-book cap`)
  const before = await ok(`/api/token?asset=${state.assetId}`)
  await placeAndPay('A2', 'teamA', 1_500_000_000n)
  const a2 = await waitOrder('A2')
  const after = await ok(`/api/token?asset=${state.assetId}`)
  md(`  - A2: ${a2.status}, spent ${xmr(a2.spentAtomic)}, refunded ${xmr(a2.refundAtomic)}${a2.reason ? ` (${a2.reason})` : ''}; market reserve ${xmr(before.reserveAtomic)} → ${xmr(after.reserveAtomic)}`)
  result(
    'a buy that would cross the per-market cap fills only up to it (or is returned whole)',
    BigInt(after.reserveAtomic) <= LIMITS.maxMarket && BigInt(a2.refundAtomic) > 0n,
    `reserve ${xmr(after.reserveAtomic)} ≤ cap ${xmr(LIMITS.maxMarket)}, returned ${xmr(a2.refundAtomic)}`,
  )
  const { sol } = await figures('market cap')
  const refused = await postOp('/api/order', orderOp('A3-refused', 'teamA'))
  result(
    'with the book at its whole-book cap, a new order is refused',
    refused.status === 503 && /cap/.test(refused.error ?? ''),
    `liabilities ${xmr(sol.liabilitiesAtomic)} vs book cap ${xmr(LIMITS.maxBook)}: ${refused.status} ${refused.error}`,
  )
  const exit = await sellWhenFinal('B1')
  result('exits stay open at the cap', exit.status === 200 && exit.data?.status === 'paid', `B1 exit ${exit.status} ${exit.data?.status ?? exit.error}, paid ${xmr(exit.data?.payoutAtomic)}${exit.data?.txid ? `, tx ${exit.data.txid}` : ''}`)
  await figures('exit at the cap')
}

steps.killSwitch = async () => {
  md(`\n### 5. Kill switch: halt with exits open, then resume`)
  const halt = await opsAction('halt', 'guardrail dry run: halt drill')
  result('the operator can halt with a signed action', halt.status === 200, `${halt.status} ${halt.error ?? JSON.stringify(halt.data).slice(0, 120)}`)
  const refused = await postOp('/api/order', orderOp('A4-halted', 'teamA'))
  result('while halted, a new order is refused', refused.status === 503 && /halt/i.test(refused.error ?? ''), `${refused.status} ${refused.error}`)
  const exit = await sellWhenFinal('A1')
  result('while halted, an exit is still paid', exit.status === 200 && exit.data?.status === 'paid', `A1 exit ${exit.status} ${exit.data?.status ?? exit.error}, paid ${xmr(exit.data?.payoutAtomic)}${exit.data?.txid ? `, tx ${exit.data.txid}` : ''}`)
  const resume = await opsAction('resume', 'guardrail dry run: resume drill')
  result('the operator can resume with a signed action', resume.status === 200, `${resume.status} ${resume.error ?? ''}`)
  const replay = await call('/api/ops/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) })
  void replay
  const accepted = await postOp('/api/order', orderOp('A5-after-resume', 'teamA'))
  result('after resume (and under the caps again), a new order is accepted', accepted.status === 200, `${accepted.status} ${accepted.error ?? `order ${accepted.data?.orderId?.slice(0, 8)}…, left unpaid`}`)
  await figures('resume')
}

steps.proof = async () => {
  md(`\n### 6. Reserve proof`)
  let r
  for (let i = 0; ; i++) {
    const res = await call('/api/reserves')
    if (res.status === 200) {
      r = res.data
      break
    }
    if (!(res.status === 503 && /waiting to confirm/.test(res.error ?? '')) || i > 90) throw new Error(`/api/reserves: ${res.status} ${res.error}`)
    if (i === 0) {
      result('no proof is published while payouts are unconfirmed (it would under-prove)', true, `503 ${res.error}`)
    }
    await sleep(30000)
  }
  const check = await rpc('check_reserve_proof', { address: r.address, message: r.message, signature: r.signature })
  // A valid signature is not enough: the outputs it names must still be
  // unspent and cover what is owed. (The first pass of this dry run "passed"
  // on good=true with spent equal to total; that was the stale-cache bug.)
  const held = BigInt(check.total) - BigInt(check.spent)
  result(
    'reserve proof verifies from an outside wallet and the coins it names still cover the liabilities',
    check.good === true && held >= BigInt(r.liabilitiesAtomic) && held === BigInt(r.balanceAtomic),
    `good=${check.good}, total ${xmr(check.total)}, spent ${xmr(check.spent)}, still held ${xmr(held)} vs book balance ${xmr(r.balanceAtomic)} and liabilities ${xmr(r.liabilitiesAtomic)}${r.cached ? ' (cached)' : ' (fresh)'}`,
  )
  const passed = state.results.filter((x) => x.pass).length
  md(`\n**Guardrail dry run: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
}

const mode = process.argv[2]
if (mode === 'init') {
  await init()
} else if (mode === 'run') {
  const h = await ok('/api/health')
  setNetworkByte(h.networkByte)
  for (const name of ['header', 'market', 'allowlist', 'buys', 'marketCap', 'killSwitch', 'proof']) {
    if (state.done.includes(name)) continue
    console.log(`\n=== ${name} ===`)
    try {
      await steps[name]()
    } catch (err) {
      md(`\n> **dry run step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
      throw err
    }
    state.done.push(name)
    save()
  }
} else {
  console.error('usage: node tools/guardrail-dryrun.mjs init|run')
  process.exit(2)
}
