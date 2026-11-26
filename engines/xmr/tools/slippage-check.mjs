// Funded stagenet check of required price limits (docs/slippage.md): the
// signed rules carry trading.priceLimitRequired, a trade without a limit is
// refused before any money moves, a buy at the UI's default 5% fills inside
// its limit, a buy whose limit the price outruns is refunded less only the
// network fee, a sell floor above the book's price is refused with the note
// untouched, and a 1% floor pays. Modelled on tools/accounts-rehearsal.mjs.
//
//   node tools/slippage-check.mjs init   resolve the wallets, write the allowlist, print the funding
//                                        needed against the balances, and the book env
//   node tools/slippage-check.mjs run    drive the check book (resumable)
//
// Resumable: keys, orders, txids and results live in <dir>/state.json. The
// pass/fail table is appended to the log (docs/stagenet-run.md).
//
// Environment:
//   XMRPAD_SLIP_DIR         default data/slip-check (state, allowlist, operator key, book db).
//                           A dir holding another plan version is refused, never written to.
//   XMRPAD_SLIP_WALLETS     role=port[:account]; roles t1 t2 t3 (team) and outsider.
//                           Default t1=38084:1,t2=38084:2,t3=38084:3,outsider=38084:4
//   XMRPAD_BOOK_URL         the check book, default http://127.0.0.1:5211
//   XMRPAD_OPERATOR_TOKEN   the check book's operator token
//   XMRPAD_SLIP_BUY_ATOMIC  each buy, default 2000000000 (0.002); raised to the book's minimum buy
//   XMRPAD_SLIP_LEAD_CONFS  how deep A's deposit is before B's is sent, default 3
//   XMRPAD_SLIP_LOG         log appended to, default docs/stagenet-run.md
//   XMRPAD_SLIP_POLL_MS     poll interval, default 20000
//   XMRPAD_SLIP_DRYRUN=1    accept a simulated book (test/slippage-check-dryrun.test.mjs only)
//
// Three buys, all by team wallets: C4 (t1) at the default 5% limit; A (t2) and
// B (t3) placed together, B with a 0.5% limit from the quote before A fills; A
// is paid first so it fills first and B is refunded. C4's note is then sold.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  encodeExitBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  encodePairSwapBody,
  encodeRouteOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { verifyRulesHistory, waiverMessage } from '../server/rules.js'
import { NO_PRICE_CAP, SLIPPAGE, quotedBuyLimit, quotedSellFloor } from './slippage-limits.mjs'

// ---------------------------------------------------------------- plan

const PLAN_VERSION = 1
const DIR = path.resolve(process.env.XMRPAD_SLIP_DIR ?? 'data/slip-check')
const STATE_FILE = path.join(DIR, 'state.json')
const ALLOWLIST = path.join(DIR, 'allowlist.json')
const OPERATOR_KEY = path.join(DIR, 'operator.key')
const REPORT = path.join(DIR, 'report.md')
const BOOK = (process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5211').replace(/\/+$/, '')
const ORIGIN = new URL(BOOK).origin
const LOG_FILE = path.resolve(process.env.XMRPAD_SLIP_LOG ?? 'docs/stagenet-run.md')
const POLL = Number(process.env.XMRPAD_SLIP_POLL_MS ?? 20_000)
const DRY = process.env.XMRPAD_SLIP_DRYRUN === '1'
const LEAD = Number(process.env.XMRPAD_SLIP_LEAD_CONFS ?? 3)

const CAPS = { order: 5_000_000_000n, market: 130_000_000_000n, book: 140_000_000_000n }
const BUY = BigInt(process.env.XMRPAD_SLIP_BUY_ATOMIC ?? '2000000000')
const NET_FEE = 100_000_000n // 0.0001 per send, generous for stagenet
const BUDGET = 12_000_000_000n // the whole check stays under 0.012 sXMR
const BUYS = { C4: 't1', A: 't2', B: 't3' }
const TIGHT_BPS = SLIPPAGE.MIN_BPS // 0.5%, the tightest the app lets a user set

const DEFAULT_WALLETS = 't1=38084:1,t2=38084:2,t3=38084:3,outsider=38084:4'
const ROLES = ['t1', 't2', 't3', 'outsider']
const TEAM = ROLES.filter((r) => r !== 'outsider')
const WALLETS = Object.fromEntries(
  (process.env.XMRPAD_SLIP_WALLETS || DEFAULT_WALLETS)
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const [role, where] = pair.split('=').map((s) => s.trim())
      const [port, account = '0'] = where.split(':')
      return [role, { port: Number(port), account: Number(account) }]
    }),
)
for (const r of ROLES) if (!WALLETS[r]) throw new Error(`XMRPAD_SLIP_WALLETS has no entry for ${r}`)

const MIN = 60_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(6)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'
const big = (v) => BigInt(v ?? 0)

// ---------------------------------------------------------------- state + log

const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { planVersion: PLAN_VERSION, done: [], keys: {}, orders: {}, results: [], seen: [] }
if (state.planVersion !== PLAN_VERSION) {
  throw new Error(`refusing ${DIR}: it holds a slippage check from plan version ${state.planVersion}, not ${PLAN_VERSION}. Start a fresh one, e.g. XMRPAD_SLIP_DIR=data/slip-check-2.`)
}
fs.mkdirSync(DIR, { recursive: true })
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 })
const md = (t) => {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true })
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

const TRANSIENT = /daemon cannot be read|daemon could not be read|solvency unknown|do not agree|health unknown/
async function call(p, init = {}, { operator = true } = {}) {
  for (let i = 0; ; i++) {
    try {
      const token = operator && process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}
      const res = await fetch(BOOK + p, { ...init, headers: { origin: ORIGIN, ...token, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(90_000) })
      const body = await res.json().catch(() => ({}))
      if (res.status === 503 && TRANSIENT.test(body.error ?? '') && i < 45) {
        await sleep(POLL)
        continue
      }
      return { status: res.status, data: body.data, error: body.error }
    } catch (err) {
      if (i >= 45) throw err
      console.log(`  ${p}: ${String(err.message).slice(0, 80)}, retrying`)
      await sleep(POLL)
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
const brief = (r) => `${r.status} ${r.error ?? 'ok'}`.slice(0, 220)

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

/** Confirmations of a deposit, read from the payer's own wallet. */
async function depositConfs(role, txid) {
  const r = await rpc(role, 'get_transfer_by_txid', { txid, account_index: WALLETS[role].account }).catch(() => null)
  return Number(r?.transfer?.confirmations ?? 0)
}

/** A payout the book reported with a txid, seen in the receiving wallet with this exact amount. */
async function seenTxid(role, txid, amount, label) {
  const w = WALLETS[role]
  const start = Date.now()
  let got = 0n
  let height = null
  for (;;) {
    await rpc(role, 'refresh').catch(() => {})
    try {
      const r = await rpc(role, 'get_transfer_by_txid', { txid, account_index: w.account })
      const list = (r.transfers ?? (r.transfer ? [r.transfer] : [])).filter((t) => t.type === 'in' || t.type === 'pool')
      got = list.reduce((s, t) => s + BigInt(t.amount), 0n)
      height = list[0]?.height ?? null
      if (got > 0n) break
    } catch (err) {
      if (!/not found|No such|wrong/i.test(err.message)) throw err
    }
    if (Date.now() - start > 30 * MIN) break
    await sleep(POLL)
  }
  state.seen.push(txid)
  save()
  const fresh = !height || height >= state.startHeight
  return check(`${label}: seen in the ${role} wallet, exact amount, at/after the start height`, got === big(amount) && fresh, `tx ${txid}, received ${xmr(got)}, book says ${xmr(amount)}, height ${height ?? 'pool'} (start ${state.startHeight})`)
}

/** A payout found by exact amount; only transfers at or after this run's start height count. */
async function seenAmount(role, label, amount) {
  const w = WALLETS[role]
  const start = Date.now()
  for (;;) {
    await rpc(role, 'refresh').catch(() => {})
    const t = await rpc(role, 'get_transfers', { in: true, pool: true, account_index: w.account })
    const hit = [...(t.in ?? []), ...(t.pool ?? [])].find(
      (x) => (!x.height || x.height >= state.startHeight) && !state.seen.includes(x.txid) && !(state.paidTxids ?? []).includes(x.txid) && big(x.amount) === big(amount),
    )
    if (hit) {
      state.seen.push(hit.txid)
      save()
      return check(`${label}: seen in the ${role} wallet, exact amount, at/after the start height`, true, `tx ${hit.txid}, ${xmr(hit.amount)}, height ${hit.height || 'pool'} (start ${state.startHeight})`)
    }
    if (Date.now() - start > 30 * MIN) return check(`${label}: seen in the ${role} wallet`, false, `nothing of exactly ${xmr(amount)} at/after height ${state.startHeight} after 30 minutes`)
    await sleep(POLL)
  }
}
const seenPayout = (role, txid, amount, label) => (txid ? seenTxid(role, txid, amount, label) : seenAmount(role, label, amount))

const SETTLING = ['awaiting_payment', 'confirming', 'pending', 'refund_queued', 'refunding']
async function waitOrder(orderId, label, maxMs = 120 * MIN) {
  const start = Date.now()
  let last = ''
  for (;;) {
    const o = await ok(`/api/order/${orderId}`)
    const line = `${o.status} conf=${o.confirmations ?? '?'}`
    if (line !== last) console.log(`  ${label}: ${line}`)
    last = line
    if (!SETTLING.includes(o.status)) return o
    if (Date.now() - start > maxMs) throw new Error(`${label}: still ${o.status}`)
    await sleep(POLL)
  }
}

const height = async () => Number((await ok('/api/health')).wallet.height)
const expiry = async (n = 600) => BigInt((await height()) + n)
const rand32 = () => crypto.randomBytes(32)
const sym = (p) => p + crypto.randomBytes(3).toString('hex').toUpperCase().replace(/\d/g, (d) => 'GHIJKLMNOP'[d]).slice(0, 5)

function orderOp(role, maxPricePerUnit) {
  const k = keysFor(role)
  const rho = rand32()
  return { rho, op: signOp(encodeOrderBody({ assetId: unhex(state.assetId), buyerPk: k.pub, rho, maxPricePerUnit, refundTo: address(role) }), k.priv) }
}
function exitOp(role, rec, minProceeds) {
  const k = keysFor(role)
  const rho = unhex(rec.rho)
  return signOp(
    encodeExitBody({ assetId: unhex(state.assetId), value: big(rec.units), ownerPk: k.pub, rho, unitsToSell: big(rec.units), minProceeds, spendMarker: spendMarkerFor(rho, k.pub), notAfterHeight: 0n, payoutTo: address(role) }),
    k.priv,
  )
}
/** An exit, retried while the deposit behind the note is not yet final. */
async function postExit(op) {
  for (let i = 0; ; i++) {
    const r = await postOp('/api/exit', op)
    if (!(r.status === 409 && /becomes sellable/.test(r.error ?? '')) || i > 2000) return r
    if (i % 10 === 0) console.log('  exit: waiting for the deposit to be final')
    await sleep(POLL)
  }
}
const exitFeeNow = async () => big((await ok('/api/health')).exitFee?.atomic)

/** Place an order (once), recording its limit and the quote it came from. */
async function place(name, maxPricePerUnit, extra = {}) {
  const rec = (state.orders[name] ??= { role: BUYS[name] })
  if (rec.orderId) return rec
  const o = orderOp(rec.role, maxPricePerUnit)
  const placed = await postOp('/api/order', o.op)
  if (placed.status >= 400) throw new Error(`${name}: ${brief(placed)}`)
  Object.assign(rec, { rho: hex(o.rho), orderId: placed.data.orderId, payTo: placed.data.payTo, amount: state.buyAtomic, limit: String(maxPricePerUnit), key: pubHex(rec.role), ...extra })
  save()
  return rec
}
async function deposit(name) {
  const rec = state.orders[name]
  if (!rec.depositTxid) {
    rec.depositTxid = await pay(rec.role, rec.payTo, big(rec.amount), `${name} deposit`)
    save()
  }
  return rec
}
async function settle(name) {
  const rec = state.orders[name]
  const o = await waitOrder(rec.orderId, name)
  Object.assign(rec, { status: o.status, units: String(o.unitsFilled ?? 0), spent: String(o.spentAtomic ?? 0), refund: String(o.refundAtomic ?? 0), received: String(o.receivedAtomic ?? 0), reason: o.reason ?? '', maxPrice: String(o.maxPrice ?? '') })
  save()
  return { rec, o }
}

// ---------------------------------------------------------------- init

function bookEnv() {
  return {
    PORT: new URL(BOOK).port || '5211',
    XMRPAD_NETWORK: 'stagenet',
    XMRPAD_WALLET: 'rpc',
    XMRPAD_WALLET_RPC_URL: '<the check book wallet-rpc, NOT a live book wallet>',
    XMRPAD_DB: path.join(DIR, 'book.db'),
    XMRPAD_DIRECTORY_DB: path.join(DIR, 'directory.db'),
    XMRPAD_OPERATOR_KEY: OPERATOR_KEY,
    XMRPAD_OPERATOR_TOKEN: '<pick one; pass the same to this tool>',
    XMRPAD_ALLOWLIST_FILE: ALLOWLIST,
    XMRPAD_OWNER_KEYS: pubHex('t1'),
    XMRPAD_MAX_ORDER_ATOMIC: String(CAPS.order),
    XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(CAPS.market),
    XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: String(CAPS.book),
    XMRPAD_CONFIRMATIONS: '10',
    XMRPAD_EXIT_FINALITY: '15',
    XMRPAD_BATCH_PAYOUTS: 'off',
    XMRPAD_TEST_MIN_BUY_ATOMIC: '1000000000',
    XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '2000',
    XMRPAD_PAIR_POOLS: 'off',
  }
}

function funding() {
  const need = Object.fromEntries(ROLES.map((r) => [r, 0n]))
  for (const role of Object.values(BUYS)) need[role] += BUY + NET_FEE
  return need
}

async function init() {
  if (BUY <= 0n || BUY > CAPS.order) throw new Error(`XMRPAD_SLIP_BUY_ATOMIC must be in (0, ${CAPS.order}]`)
  state.addresses = {}
  for (const role of ROLES) {
    const w = WALLETS[role]
    state.addresses[role] = (await rpc(role, 'get_address', { account_index: w.account, address_index: [0] })).address
  }
  save()
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ keys: TEAM.map(pubHex), addresses: TEAM.map(address) }, null, 2))
  state.teamCounts = { keys: TEAM.length, addresses: TEAM.length }
  save()
  fs.writeFileSync(path.join(DIR, 'book-env.json'), JSON.stringify(bookEnv(), null, 2))
  console.log(`allowlist written: ${ALLOWLIST} (${TEAM.length} keys and addresses; the outsider is on neither)`)
  console.log(`state dir ${DIR} (plan v${PLAN_VERSION})`)
  console.log('market: a curve launched by the t1 key (an owner key), create fee waived, no seed')
  console.log(`buys: ${Object.entries(BUYS).map(([n, r]) => `${n} ${r} ${xmr(BUY)}`).join(', ')}; B is refunded less the network fee, C4 is sold back`)
  console.log('\nfunding needed (unlocked) vs what each wallet holds:')
  const need = funding()
  let short = false
  for (const role of ROLES) {
    const w = WALLETS[role]
    const b = await rpc(role, 'get_balance', { account_index: w.account }).catch((e) => ({ error: e.message }))
    const have = b.error ? null : BigInt(b.unlocked_balance)
    const lacking = have !== null && have < need[role]
    short ||= lacking
    console.log(`  ${role.padEnd(9)} :${w.port} acct ${w.account}  needs ${xmr(need[role])}  unlocked ${have === null ? `? (${b.error})` : xmr(have)}${lacking ? '  << SHORT' : ''}`)
  }
  const total = Object.values(need).reduce((a, b) => a + b, 0n)
  console.log(`  total      ${xmr(total)} sXMR (budget ${xmr(BUDGET)}; create fee waived; the book's own wallet needs nothing up front)`)
  if (total > BUDGET) throw new Error(`funding ${xmr(total)} is over the ${xmr(BUDGET)} budget; lower XMRPAD_SLIP_BUY_ATOMIC`)
  if (short) console.log('\nsome wallets are short; fund them and wait 10 blocks before `run`.')
  console.log('\ncheck book env (PowerShell), a SEPARATE book with its own wallet-rpc and db (not one of the live books):')
  for (const [k, v] of Object.entries(bookEnv())) console.log(`  $env:${k}='${v}'`)
  console.log('  node server/index.js')
  console.log(`\nthen, in this tool's shell: $env:XMRPAD_SLIP_DIR='${DIR}'; $env:XMRPAD_BOOK_URL='${BOOK}'; $env:XMRPAD_OPERATOR_TOKEN='<same token>'; node tools/slippage-check.mjs run`)
}

// ---------------------------------------------------------------- run

const steps = {}

steps.preflight = async () => {
  const h = await ok('/api/health')
  if (!DRY && (h.network !== 'stagenet' || h.simulated)) throw new Error(`refusing: book is ${h.network}, simulated=${h.simulated}`)
  if (!process.env.XMRPAD_OPERATOR_TOKEN) throw new Error('set XMRPAD_OPERATOR_TOKEN: caps and solvency are read from operator health')
  md(`\n## Slippage limits check (plan v${PLAN_VERSION}${DRY ? ', DRY RUN on a simulated book' : ''}), started ${stamp()}\n`)
  md(`Required price limits on a guarded book. State in ${DIR}. Book ${BOOK}; wallets ${Object.entries(WALLETS).map(([r, w]) => `${r}=:${w.port}/${w.account}`).join(', ')}; start height ${state.startHeight}.\n`)
  md('### 1. Signed rules and the guarded book')
  const s = h.safety ?? {}
  const caps = s.caps ?? {}
  check('confirmations 10 to fill, 15 to sell; payouts not batched', Number(h.confirmationsRequired) === 10 && Number(h.exitFinalityConfirmations) === 15 && h.payouts?.batching?.enabled === false, `fill ${h.confirmationsRequired}, sell ${h.exitFinalityConfirmations}, batching ${JSON.stringify(h.payouts?.batching?.enabled ?? null)}`)
  check(
    'caps: order 0.005, market 0.13, book 0.14',
    String(caps.maxOrderAtomic) === String(CAPS.order) && String(caps.maxMarketLiabilitiesAtomic) === String(CAPS.market) && String(caps.maxBookLiabilitiesAtomic) === String(CAPS.book),
    `order ${caps.maxOrderAtomic}, market ${caps.maxMarketLiabilitiesAtomic}, book ${caps.maxBookLiabilitiesAtomic}`,
  )
  check('team allowlist on with the check keys and addresses', s.allowlist?.enabled === true && Number(s.allowlist.keys) === state.teamCounts.keys && Number(s.allowlist.addresses) === state.teamCounts.addresses, JSON.stringify({ enabled: s.allowlist?.enabled, keys: s.allowlist?.keys, addresses: s.allowlist?.addresses }))
  // Public reads: no operator token.
  const pub = (await call('/api/health', {}, { operator: false })).data ?? {}
  const rules = (await call('/api/rules', {}, { operator: false })).data ?? {}
  const flag = rules.active?.rules?.trading?.priceLimitRequired
  const history = verifyRulesHistory(rules.history ?? [])
  check('signed rules carry trading.priceLimitRequired = on, and the history verifies', flag === 'on' && history.ok && rules.active?.hash, `flag ${flag}, version ${rules.active?.version}, hash ${String(rules.active?.hash).slice(0, 16)}, history ${history.ok ? 'ok' : history.problems.join('; ')}`)
  check('public health names those signed rules (same version and hash)', pub.rules?.hash === rules.active?.hash && pub.rules?.version === rules.active?.version, `health rules v${pub.rules?.version} ${String(pub.rules?.hash).slice(0, 16)}`)
  state.pairs = Boolean(rules.active?.rules?.pairs)
  const minBuy = big(h.minBuy?.atomic)
  state.buyAtomic = String(BUY > minBuy ? BUY : minBuy)
  save()
  const total = 3n * (big(state.buyAtomic) + NET_FEE)
  check('each buy within the per-order cap and at/above the minimum buy; all three under the 0.012 budget', big(state.buyAtomic) <= CAPS.order && total <= BUDGET, `buy ${xmr(state.buyAtomic)}, min ${xmr(minBuy)} (${h.minBuy?.basis ?? '?'}), total ${xmr(total)}, exit fee ${xmr(h.exitFee?.atomic)}`)
  if (total > BUDGET) throw new Error('the minimum buy puts the check over budget')
}

steps.market = async () => {
  md('\n### 2. Market: a curve launched by the owner key, fee waived')
  if (!state.assetId) {
    const h = await ok('/api/health')
    const owner = keysFor('t1')
    const name = 'Slippage Check'
    const symbol = sym('SLP')
    const body = {
      name,
      symbol,
      modes: { venue: 'curve' },
      identity: { creator: { pubkey: pubHex('t1') } },
      fees: { totalBuyBps: 200, splits: { creator: 10_000 } },
      feeWaiverSig: crypto.sign(null, waiverMessage({ networkByte: h.networkByte, symbol, name }), owner.priv).toString('hex'),
    }
    const outsider = await postJson('/api/market', { ...body, symbol: sym('OUT'), identity: { creator: { pubkey: pubHex('outsider') } }, feeWaiverSig: undefined })
    state.outsiderMarket = brief(outsider)
    const created = await postJson('/api/market', body)
    if (created.status >= 400) throw new Error(`market: ${brief(created)}`)
    Object.assign(state, { assetId: created.data.assetId, symbol: created.data.symbol, outsiderMarketStatus: outsider.status })
    save()
    check('create fee waived for the owner key, nothing due', created.data.feeWaived === true && big(created.data.dueAtomic) === 0n, `feeWaived ${created.data.feeWaived}, due ${xmr(created.data.dueAtomic)}, asset ${state.assetId}`)
  }
  for (let i = 0; ; i++) {
    const t = await ok(`/api/token?asset=${state.assetId}`)
    if (t.status === 'active') {
      state.hasPool = Boolean(t.graduated || t.venueMode === 'pool')
      save()
      check('the market is live (curve)', true, `${state.symbol} ${state.assetId}, venue ${t.venueMode}, graduated ${t.graduated}`)
      return
    }
    if (i > 240) throw new Error(`market still ${t.status}`)
    await sleep(POLL)
  }
}

const names = (r, field) => r.status === 400 && new RegExp(`\\b${field}\\b`).test(r.error ?? '')

steps.noLimit = async () => {
  md('\n### 3. A trade without a limit (0) is refused before any money moves')
  const order = await postOp('/api/order', orderOp('t1', 0n).op)
  check('order with maxPricePerUnit = 0: 400 naming the field, no deposit address', names(order, 'maxPricePerUnit') && !order.data?.payTo, `${brief(order)}; payTo ${order.data?.payTo ?? 'none'}`)
  // The check comes before the note is looked up, so any note identifier will do.
  const k = keysFor('t1')
  const rho = rand32()
  const exit = await postOp('/api/exit', signOp(encodeExitBody({ assetId: unhex(state.assetId), value: 1000n, ownerPk: k.pub, rho, unitsToSell: 1000n, minProceeds: 0n, spendMarker: spendMarkerFor(rho, k.pub), notAfterHeight: 0n, payoutTo: address('t1') }), k.priv))
  check('exit with minProceeds = 0: 400 naming the field', names(exit, 'minProceeds'), brief(exit))
  if (state.pairs) {
    const route = await postOp('/api/pair/route', signOp(encodeRouteOrderBody({ buyerPk: k.pub, rho: rand32(), assets: [unhex(state.assetId)], minUnitsOut: 0n, notAfterHeight: await expiry(), refundTo: address('t1') }), k.priv))
    check('route order with minUnitsOut = 0: 400 naming the field, no deposit address', names(route, 'minUnitsOut') && !route.data?.payTo, brief(route))
    const nr = rand32()
    const swap = await postOp('/api/pair/swap', signOp(encodePairSwapBody({ ownerPk: k.pub, noteRho: nr, noteValue: 1000n, spendMarker: spendMarkerFor(nr, k.pub), newRho: rand32(), minUnitsOut: 0n, notAfterHeight: await expiry(), assets: [unhex(state.assetId), rand32()] }), k.priv))
    check('pair swap with minUnitsOut = 0: 400 naming the field', names(swap, 'minUnitsOut'), brief(swap))
  } else {
    check('route / swap with a 0 limit: SKIPPED, coin-coin pools are off on this book (XMRPAD_PAIR_POOLS=off)', true, 'the signed rules carry no pairs section; nothing to route through')
  }
  if (state.hasPool) {
    const add = await postOp('/api/lp/add', signOp(encodeLpAddBody({ assetId: unhex(state.assetId), ownerPk: k.pub, lpRho: rand32(), minShares: 0n, notAfterHeight: await expiry(), refundTo: address('t1') }), k.priv))
    check('LP add with minShares = 0: 400 naming the field, no deposit address', names(add, 'minShares') && !add.data?.payTo, brief(add))
    const rm = await postOp('/api/lp/remove', signOp(encodeLpRemoveBody({ assetId: unhex(state.assetId), ownerPk: k.pub, lpRho: rand32(), shares: 1n, newRho: rand32(), minAtomic: 0n, minUnits: 0n, notAfterHeight: await expiry(), payoutTo: address('t1') }), k.priv))
    check('LP remove with minAtomic = 0: 400 naming the field', names(rm, 'minAtomic'), brief(rm))
  } else {
    check('LP add / remove with 0 floors: SKIPPED, this curve market has no pool yet', true, 'a curve market gets its pool at graduation; the 0-floor refusal for LP ops is covered by test/slippage.test.js')
  }
}

steps.defaultBuy = async () => {
  md('\n### 4. A buy at the UI default 5% limit, from a live quote, fills inside it')
  if (!state.orders.C4?.orderId) {
    const limit = await quotedBuyLimit(ok, state.assetId, state.buyAtomic) // SLIPPAGE.DEFAULT_BPS.order, as the browser signs
    await place('C4', limit, { bps: SLIPPAGE.DEFAULT_BPS.order })
  }
  await deposit('C4')
  const { rec, o } = await settle('C4')
  check('C4 (t1) filled', o.status === 'filled' && big(rec.units) > 0n, `${o.status}${o.reason ? ` (${o.reason})` : ''}, ${rec.units} units for ${xmr(rec.spent)}, limit ${rec.limit} per unit (5%), stored ${rec.maxPrice}`)
  if (o.status !== 'filled') return
  const receipt = await ok(`/api/receipt?owner=${rec.key}&rho=${rec.rho}`)
  check('C4 receipt price per unit <= the signed limit', big(receipt.pricePerUnitAtomic) > 0n && big(receipt.pricePerUnitAtomic) <= big(rec.limit) && rec.maxPrice === rec.limit, `receipt ${receipt.pricePerUnitAtomic} per unit, ${receipt.units} units, paid ${xmr(receipt.paidAtomic)}; limit ${rec.limit}`)
  if (big(rec.refund) > 0n) await seenAmount('t1', 'C4 change', rec.refund)
}

steps.refund = async () => {
  md(`\n### 5. Limit exceeded: B (${TIGHT_BPS / 100}% limit) is refunded after A moves the price`)
  if (!state.orders.B?.orderId) {
    // Both limits come from quotes taken now, before A has filled.
    const q = await ok(`/api/quote?asset=${state.assetId}&side=buy&atomic=${state.buyAtomic}`)
    await place('A', await quotedBuyLimit(ok, state.assetId, state.buyAtomic))
    await place('B', await quotedBuyLimit(ok, state.assetId, state.buyAtomic, { bps: TIGHT_BPS }), { bps: TIGHT_BPS, quote: { spentAtomic: String(q.spentAtomic), unitsOut: String(q.unitsOut) } })
  }
  const a = await deposit('A')
  if (!state.orders.B.depositTxid) {
    // A's deposit goes LEAD blocks deep first, so it reaches 10 confirmations, and fills, before B's.
    for (let i = 0; ; i++) {
      const conf = await depositConfs('t2', a.depositTxid)
      const st = (await ok(`/api/order/${a.orderId}`)).status
      if (conf >= LEAD || st === 'filled') {
        state.orders.B.sentWhen = { aConfirmations: conf, aStatus: st }
        save()
        break
      }
      if (i % 10 === 0) console.log(`  A deposit at ${conf} confirmations; B is sent at ${LEAD}`)
      if (i > 2000) throw new Error('A deposit never confirmed')
      await sleep(POLL)
    }
    state.orders.B.feeBefore = String(await exitFeeNow())
    save()
    await deposit('B')
  }
  const A = await settle('A')
  check('A (t2) filled first, at its 5% limit', A.o.status === 'filled', `${A.o.status}${A.o.reason ? ` (${A.o.reason})` : ''}, ${A.rec.units} units for ${xmr(A.rec.spent)}; B's deposit was sent with A ${state.orders.B.sentWhen.aConfirmations} deep (${state.orders.B.sentWhen.aStatus})`)
  if (A.o.status === 'filled' && big(A.rec.refund) > 0n) await seenAmount('t2', 'A change', A.rec.refund)
  const B = await settle('B')
  const fee = big(B.rec.received) - big(B.rec.refund)
  const feeCap = [big(state.orders.B.feeBefore), await exitFeeNow()].reduce((x, y) => (x > y ? x : y))
  check(
    'B (t3) is refunded, not filled: the price passed its limit',
    ['refunded', 'refund_uncertain'].includes(B.o.status) && big(B.rec.units) === 0n && /above the \d+ limit/.test(B.rec.reason),
    `${B.o.status}, ${B.rec.units} units; ${B.rec.reason}; limit ${B.rec.limit} from quote ${B.rec.quote?.spentAtomic}/${B.rec.quote?.unitsOut}`,
  )
  check(
    'B refunded in full less only the network fee',
    big(B.rec.received) === big(B.rec.amount) && big(B.rec.refund) > 0n && fee >= 0n && fee <= feeCap,
    `deposit ${xmr(B.rec.amount)}, received ${xmr(B.rec.received)}, refunded ${xmr(B.rec.refund)}, kept ${xmr(fee)} (exit fee quote ${xmr(feeCap)})`,
  )
  if (big(B.rec.refund) > 0n) await seenAmount('t3', 'B refund', B.rec.refund)
}

steps.sell = async () => {
  md('\n### 6. Sells: a floor above the book is refused, a 1% floor pays')
  const rec = state.orders.C4
  if (!state.highFloor) {
    const q = await ok(`/api/quote?asset=${state.assetId}&side=sell&units=${rec.units}`)
    const floor = big(q.payoutAtomic) * 2n + 1n
    const r = await postExit(exitOp('t1', rec, floor))
    const notes = await ok(`/api/notes?owner=${rec.key}`)
    const note = notes.find((n) => n.rho === rec.rho)
    state.highFloor = { status: r.status, error: r.error, floor: String(floor) }
    save()
    check('sell with minProceeds above what the book pays: 409, note untouched', r.status === 409 && /below the \d+ floor/.test(r.error ?? '') && note && !note.spent && String(note.units) === rec.units, `${brief(r)}; quote ${xmr(q.payoutAtomic)}, floor ${xmr(floor)}; note ${note ? `${note.units} units, spent ${note.spent}` : 'missing'}`)
  }
  if (!state.sold) {
    const floor = await quotedSellFloor(ok, state.assetId, rec.units) // SELL_BPS = 1%
    const r = await postExit(exitOp('t1', rec, floor))
    state.sold = { ...(r.data ?? {}), http: r.status, error: r.error, floor: String(floor) }
    save()
    check('sell with a 1% floor: paid, payout >= floor', r.status === 200 && big(r.data.payoutAtomic) >= floor, `${brief(r)}${r.data ? `, ${r.data.status}, paid ${xmr(r.data.payoutAtomic)} >= floor ${xmr(floor)}` : ''}`)
  }
  if (state.sold.http === 200 && !state.soldSeen) {
    await seenPayout('t1', state.sold.txid, state.sold.payoutAtomic, 'C4 sale')
    state.soldSeen = true
    save()
  }
}

steps.outsider = async () => {
  md('\n### 7. The outsider is refused by the team allowlist')
  check('outsider: creating a market with the outsider key is refused', state.outsiderMarketStatus === 403, state.outsiderMarket)
  const r = await postOp('/api/order', orderOp('outsider', NO_PRICE_CAP).op)
  check('outsider: an order (with a limit) signed by the outsider key is refused', r.status === 403 && /team-only/.test(r.error ?? '') && !r.data?.payTo, brief(r))
}

steps.end = async () => {
  md('\n### 8. End: liabilities and the reserve proof')
  const a = state.orders.A
  const notes = await ok(`/api/notes?owner=${a.key}`)
  const open = notes.filter((n) => !n.spent)
  const q = await ok(`/api/quote?asset=${state.assetId}&side=sell&units=${a.units}`)
  const h = await ok('/api/health')
  const creator = await ok(`/api/creator?asset=${state.assetId}`).catch(() => ({}))
  const liab = big(h.solvency?.liabilitiesAtomic ?? -1)
  const earned = big(creator.claimableNowAtomic ?? creator.earnedAtomic ?? 0)
  const slack = liab - big(q.grossAtomic) - earned
  check('owed at the end: A\'s note and the creator earnings, little else (C4 sold, B refunded)', open.length === 1 && open[0].rho === a.rho && slack >= 0n && slack < 1_000_000_000n, `liabilities ${xmr(liab)}, A gross ${xmr(q.grossAtomic)}, creator ${xmr(earned)}, rest ${xmr(slack)}`)
  let r
  for (let i = 0; ; i++) {
    const res = await call('/api/reserves')
    if (res.status === 200) {
      r = res.data
      break
    }
    if (!(res.status === 503 && /waiting to confirm/.test(res.error ?? '')) || i > 120) throw new Error(`/api/reserves: ${brief(res)}`)
    await sleep(POLL)
  }
  const proof = await rpc('t1', 'check_reserve_proof', { address: r.address, message: r.message, signature: r.signature })
  const held = big(proof.total) - big(proof.spent)
  check('the reserve proof verifies from an outside wallet and covers every liability', proof.good === true && held >= big(r.liabilitiesAtomic) && big(r.liabilitiesAtomic) >= big(q.grossAtomic), `good=${proof.good}, held ${xmr(held)}, liabilities ${xmr(r.liabilitiesAtomic)}${DRY ? ' (dry run: simulated proof)' : ''}`)
  md(`\n> Left owed: A's note, ${a.units} units (about ${xmr(q.payoutAtomic)} sXMR at today's price), and the creator earnings.`)
}

steps.summary = async () => {
  const passed = state.results.filter((r) => r.pass).length
  const table = [`| step | check | result | evidence |`, `|---|---|---|---|`, ...state.results.map((r) => `| ${r.step} | ${r.check.replace(/\|/g, '/')} | ${r.pass ? 'PASS' : '**FAIL**'} | ${String(r.evidence).replace(/\|/g, '/').slice(0, 160)} |`)]
  md(`\n### Pass/fail\n\n${table.join('\n')}`)
  md(`\n**Slippage check: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
  fs.writeFileSync(REPORT, `# Slippage check${DRY ? ' (dry run)' : ''}, ${stamp()}\n\n${table.join('\n')}\n\n**${passed}/${state.results.length} checks passed.**\n`)
  console.log(`report: ${REPORT}`)
}

const ORDER = ['preflight', 'market', 'noLimit', 'defaultBuy', 'refund', 'sell', 'outsider', 'end', 'summary']

const mode = process.argv[2]
if (mode === 'init') {
  await init()
} else if (mode === 'run') {
  if (!state.addresses) throw new Error('run `node tools/slippage-check.mjs init` first')
  const h = await ok('/api/health')
  setNetworkByte(h.networkByte)
  if (state.startHeight == null) {
    state.startHeight = (await rpc('t1', 'get_height')).height
    save()
  }
  for (const name of ORDER) {
    if (state.done.includes(name)) continue
    state.current = name
    console.log(`\n=== ${name} ===`)
    try {
      await steps[name]()
    } catch (err) {
      md(`\n> **slippage check step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
      throw err
    }
    state.done.push(name)
    save()
  }
} else {
  console.error('usage: node tools/slippage-check.mjs init|run')
  process.exit(2)
}
