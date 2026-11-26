// Funded stagenet rehearsal of in-app balances (docs/balances.md; flag
// XMRPAD_BALANCES): deposit -> credit, instant buys and sells, a sell held
// until the funding deposit is final, concurrent buys that cannot overspend,
// withdrawals through account protections (second factor, 48 h new address,
// daily limit), transfers between own wallets, an over-cap deposit refunded,
// launching a project from the balance, sealed markets refused, and balances
// in the liabilities, the reserve proof and the recovery manifest.
// Modelled on tools/slippage-check.mjs and tools/accounts-rehearsal.mjs.
//
//   node tools/balances-rehearsal.mjs init   resolve the wallets, make the keys and the allowlist,
//                                            print the funding needed and the exact book env
//   node tools/balances-rehearsal.mjs run    drive the rehearsal book (resumable)
//
// Resumable: seeds, keys, TOTP secret, txids and results live in <dir>/state.json (stagenet
// secrets: keep the dir private). Every check is appended to the log; the pass/fail table is
// written to <dir>/report.md.
//
// Users (each a seed, keys derived exactly as web/js/wallets.js derives them):
//   U1  unprotected; also the owner key (its creator key is in XMRPAD_OWNER_KEYS). Deposits
//       twice to one address, launches the owner market from its balance (fee waived), buys,
//       sells, races three buys, moves XMR to its own wallet 1 and withdraws from there.
//   U2  unprotected; one deposit larger than an ordinary order, credited in full, then
//       launches a paid project from the balance and races a second launch against buys.
//   A   an account with protections: second factor, linked keys, daily limit, allowlist.
//
// Environment:
//   XMRPAD_BAL_WALLETS    role=port[:account]; roles u1 u2 a (payers) and listed other outsider
//                         (addresses only). Default u1=38084:1,u2=38084:3,a=38084:6,listed=38084:5,
//                         other=38084:2,outsider=38084:4
//   XMRPAD_BAL_DIR        default data/bal-rehearsal. A dir holding another plan version is refused.
//   XMRPAD_BOOK_URL       the rehearsal book, default http://127.0.0.1:5215 (also its public origin)
//   XMRPAD_OPERATOR_TOKEN the rehearsal book's operator token
//   XMRPAD_BAL_LOG        log appended to, default docs/stagenet-run.md
//   XMRPAD_BAL_POLL_MS    poll interval, default 20000
//
// Stagenet only: it refuses any book that is not a real stagenet book.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  COSIGN_ROLE,
  TRANSFER_KIND,
  encodeBalanceBuyBody,
  encodeBalanceDepositBody,
  encodeBalanceLaunchBody,
  encodeBalanceSellBody,
  encodeBalanceWithdrawBody,
  encodeOrderBody,
  encodeTransferBody,
  hex,
  setNetworkByte,
  setTransferCosig,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { waiverMessage } from '../server/rules.js'
import { signTransferCosig } from '../server/balances.js'
import { verifyProof } from '../server/receipts.js'
import { checkBalances } from '../audit/invariants.mjs'
import { NO_PRICE_CAP } from './slippage-limits.mjs'
import { accountKeyFromSeed, signAccountProof } from '../web/js/account-crypto.js'
import { signLinkStatement, signSecurityRequest, LINK_HEADER, SECOND_FACTOR_HEADER } from '../web/js/account-link.js'

// ---------------------------------------------------------------- plan

const PLAN_VERSION = 1
const DIR = path.resolve(process.env.XMRPAD_BAL_DIR ?? 'data/bal-rehearsal')
const STATE_FILE = path.join(DIR, 'state.json')
const ALLOWLIST = path.join(DIR, 'allowlist.json')
const OPERATOR_KEY = path.join(DIR, 'operator.key')
const REPORT = path.join(DIR, 'report.md')
const BOOK = (process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5215').replace(/\/+$/, '')
const ORIGIN = new URL(BOOK).origin
const LOG_FILE = path.resolve(process.env.XMRPAD_BAL_LOG ?? 'docs/stagenet-run.md')
const POLL = Number(process.env.XMRPAD_BAL_POLL_MS ?? 20_000)

const CAPS = { order: 5_000_000_000n, market: 130_000_000_000n, book: 140_000_000_000n }
const CREATE_FEE = 1_000_000_000n // XMRPAD_TEST_CREATE_FEE_ATOMIC, 0.001 sXMR
const D = {
  u1: 3_000_000_000n, // U1 first deposit
  u1Top: 1_000_000_000n, // U1 top-up, same address
  u2: 6_000_000_000n, // U2, larger than the 0.005 order cap
  a: 3_000_000_000n, // account A
}
const BUY = 1_000_000_000n // the minimum balance buy, 0.001
const NET_FEE = 100_000_000n
const HOUR = 3_600_000
const MIN = 60_000

const DEFAULT_WALLETS = 'u1=38084:1,u2=38084:3,a=38084:6,listed=38084:5,other=38084:2,outsider=38084:4'
const ROLES = ['u1', 'u2', 'a', 'listed', 'other', 'outsider']
const WALLETS = Object.fromEntries(
  (process.env.XMRPAD_BAL_WALLETS || DEFAULT_WALLETS)
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const [role, where] = pair.split('=').map((s) => s.trim())
      const [port, account = '0'] = where.split(':')
      return [role, { port: Number(port), account: Number(account) }]
    }),
)
for (const r of ROLES) if (!WALLETS[r]) throw new Error(`XMRPAD_BAL_WALLETS has no entry for ${r}`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(6)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'
const big = (v) => BigInt(v ?? 0)
const rand32 = () => crypto.randomBytes(32)

// ---------------------------------------------------------------- state + log

const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { planVersion: PLAN_VERSION, done: [], keys: {}, results: [], seen: [], paidTxids: [], totpLastStep: 0 }
if (state.planVersion !== PLAN_VERSION) throw new Error(`refusing ${DIR}: plan version ${state.planVersion}, not ${PLAN_VERSION}`)
fs.mkdirSync(DIR, { recursive: true })
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 })
const md = (t) => {
  fs.appendFileSync(LOG_FILE, t.endsWith('\n') ? t : t + '\n')
  console.log(t)
}
function check(name, pass, evidence) {
  state.results.push({ step: state.current ?? '', check: name, pass: Boolean(pass), evidence: String(evidence).slice(0, 400) })
  save()
  md(`  - **${pass ? 'PASS' : 'FAIL'}** ${name}: ${String(evidence).slice(0, 400)}`)
  return Boolean(pass)
}

// ---------------------------------------------------------------- keys (web/js/wallets.js derivation)

const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest()
function secret(name) {
  if (!state.keys[name]) {
    state.keys[name] = crypto.randomBytes(32).toString('hex')
    save()
  }
  return Buffer.from(state.keys[name], 'hex')
}
const keysOf = (material) => {
  const priv = privateKeyFromSeed(Buffer.from(material))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)), material: Buffer.from(material) }
}
const seedOf = (who) => secret(`seed:${who}`)
const rootOf = (who, i = 0) => (i === 0 ? seedOf(who) : sha('XPAD-WALLET-V1', seedOf(who), String(i)))
const balKeys = (who, i = 0) => keysOf(sha('XPAD-BALANCE-V1', rootOf(who, i)))
const noteKeys = (who, n, i = 0) => keysOf(sha('XPAD-NOTE-V1', rootOf(who, i), String(n)))
const creatorKeys = (who) => keysOf(sha('XPAD-CREATOR-V1', rootOf(who)))
const outsiderKeys = () => keysOf(secret('role:outsider'))
const pk = (k) => hex(k.pub)
const address = (role) => state.addresses[role]
const accountOf = (who) => accountKeyFromSeed(new Uint8Array(seedOf(who)))
async function webSub(k) {
  const key = await crypto.webcrypto.subtle.importKey('pkcs8', Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), k.material]), { name: 'Ed25519' }, true, ['sign'])
  return { key, publicKey: new Uint8Array(k.pub) }
}
const linkStatement = async (who, k) => signLinkStatement({ network: state.network, account: await accountOf(who), sub: await webSub(k) })

// ---------------------------------------------------------------- TOTP (RFC 6238)

function base32Decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const out = []
  for (const ch of String(s).toUpperCase().replace(/=+$/, '')) {
    value = (value << 5) | A.indexOf(ch)
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}
function totpAt(secretB32, step) {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(msg).digest()
  const o = h[h.length - 1] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
const stepNow = () => Math.floor(Date.now() / 30_000)
async function freshCode() {
  for (;;) {
    const step = stepNow()
    if (step > state.totpLastStep) {
      state.totpLastStep = step
      save()
      return totpAt(state.totp.secret, step)
    }
    await sleep((state.totpLastStep + 1) * 30_000 - Date.now() + 200)
  }
}

// ---------------------------------------------------------------- transport

async function rpc(role, method, params = {}) {
  const w = WALLETS[role]
  const res = await fetch(`http://127.0.0.1:${w.port}/json_rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }), signal: AbortSignal.timeout(120_000) })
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
      await sleep(POLL)
    }
  }
}
async function ok(p, init) {
  const r = await call(p, init)
  if (r.status >= 400) throw new Error(`${p}: ${r.status} ${r.error}`)
  return r.data
}
const postOp = (p, op, headers = {}) => call(p, { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: hex(op) })
const postJson = (p, body, headers = {}) => call(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const brief = (r) => `${r.status} ${r.error ?? 'ok'}`.slice(0, 220)
const code2fa = async () => ({ [SECOND_FACTOR_HEADER]: await freshCode() })

// part A (/api/account/*): cookie session, CSRF header
const sessions = {}
async function acct(who, method, p, body) {
  const s = (sessions[who] ??= state.sessions?.[who] ?? { cookie: null, csrf: null })
  const headers = { origin: ORIGIN }
  if (s.cookie) headers.cookie = s.cookie
  if (method === 'POST') {
    headers['content-type'] = 'application/json'
    if (s.csrf) headers['x-xmrpad-csrf'] = s.csrf
  }
  const res = await fetch(BOOK + p, { method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined, signal: AbortSignal.timeout(90_000) })
  const set = res.headers.getSetCookie?.() ?? []
  if (set.length) s.cookie = set[0].split(';')[0].endsWith('=') ? null : set[0].split(';')[0]
  const j = await res.json().catch(() => ({}))
  if (j?.data?.csrf) s.csrf = j.data.csrf
  state.sessions = { ...(state.sessions ?? {}), [who]: s }
  save()
  return { status: res.status, data: j.data, error: j.error }
}
async function keyLogin(who) {
  const account = await accountOf(who)
  const ch = await acct(who, 'POST', '/api/account/key/challenge', { purpose: 'login' })
  if (ch.status !== 200) throw new Error(`key challenge: ${brief(ch)}`)
  return acct(who, 'POST', '/api/account/key/login', { accountPk: account.publicKeyHex, ...(await signAccountProof(account.privateKey, 'login', ch.data.challenge)) })
}
async function security(who, action, params = {}, code = null) {
  const { body } = await signSecurityRequest({ network: state.network, account: await accountOf(who), action, params })
  return postJson(action === 'state' ? '/api/security/state' : '/api/security/change', body, code ? { [SECOND_FACTOR_HEADER]: code } : {})
}

// ---------------------------------------------------------------- money

async function pay(role, to, atomic, label) {
  const w = WALLETS[role]
  for (let i = 0; ; i++) {
    try {
      const t = await rpc(role, 'transfer', { destinations: [{ address: to, amount: Number(atomic) }], account_index: w.account, priority: 0 })
      state.paidTxids.push(t.tx_hash)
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
async function confsOf(role, txid) {
  const r = await rpc(role, 'get_transfer_by_txid', { txid, account_index: WALLETS[role].account }).catch(() => null)
  return Number(r?.transfer?.confirmations ?? 0)
}
async function seenAmount(role, label, amount, txid = '') {
  const w = WALLETS[role]
  const start = Date.now()
  for (;;) {
    await rpc(role, 'refresh').catch(() => {})
    const t = await rpc(role, 'get_transfers', { in: true, pool: true, account_index: w.account })
    const hit = [...(t.in ?? []), ...(t.pool ?? [])].find(
      (x) => (txid ? x.txid === txid : true) && (!x.height || x.height >= state.startHeight) && !state.seen.includes(x.txid) && !state.paidTxids.includes(x.txid) && big(x.amount) === big(amount),
    )
    if (hit) {
      state.seen.push(hit.txid)
      save()
      return check(`${label}: seen in the ${role} wallet at the exact amount`, true, `tx ${hit.txid}, ${xmr(hit.amount)}, height ${hit.height || 'pool'}`)
    }
    if (Date.now() - start > 40 * MIN) return check(`${label}: seen in the ${role} wallet`, false, `nothing of exactly ${xmr(amount)}${txid ? ` in ${txid}` : ''} after 40 minutes`)
    await sleep(POLL)
  }
}

const height = async () => Number((await ok('/api/health')).wallet.height)
const expiry = async (n = 600) => BigInt((await height()) + n)
const view = (k) => ok(`/api/balance?pk=${pk(k)}`)
const sym = (p) => p + crypto.randomBytes(3).toString('hex').toUpperCase().replace(/\d/g, (d) => 'GHIJKLMNOP'[d]).slice(0, 5)

async function depositOp(k, refundTo) {
  return signOp(encodeBalanceDepositBody({ balancePk: k.pub, nonce: rand32(), notAfterHeight: await expiry(), refundTo }), k.priv)
}
async function buyOp(bal, note, assetId, spend, maxPrice = NO_PRICE_CAP) {
  const rho = rand32()
  return { rho, op: signOp(encodeBalanceBuyBody({ balancePk: bal.pub, assetId: unhex(assetId), notePk: note.pub, rho, spendAtomic: spend, maxPricePerUnit: maxPrice, nonce: rand32(), notAfterHeight: await expiry() }), bal.priv) }
}
async function sellOp(owner, bal, assetId, rhoHex, units, minProceeds) {
  const rho = unhex(rhoHex)
  return signOp(encodeBalanceSellBody({ ownerPk: owner.pub, assetId: unhex(assetId), rho, value: big(units), minProceeds, spendMarker: spendMarkerFor(rho, owner.pub), balancePk: bal.pub, notAfterHeight: await expiry() }), owner.priv)
}
async function withdrawOp(bal, amount, payoutTo) {
  return signOp(encodeBalanceWithdrawBody({ balancePk: bal.pub, nonce: rand32(), amountAtomic: amount, minPayout: 1n, notAfterHeight: await expiry(), payoutTo }), bal.priv)
}
async function launchOp(bal, assetId, payAtomic, note = null, spend = 0n) {
  const rho = rand32()
  const n = note ?? keysOf(rand32())
  return { rho, op: signOp(encodeBalanceLaunchBody({ balancePk: bal.pub, assetId: unhex(assetId), payAtomic, notePk: n.pub, rho, spendAtomic: spend, maxPricePerUnit: spend > 0n ? NO_PRICE_CAP : 0n, nonce: rand32(), notAfterHeight: await expiry() }), bal.priv) }
}
async function xmrTransferOp(from, to, amount) {
  const e = encodeTransferBody({ kind: TRANSFER_KIND.XMR, fromPk: from.pub, toPk: to.pub, amount, nonce: rand32(), notAfterHeight: await expiry() })
  setTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, signTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, to.priv))
  return signOp(e, from.priv)
}
/** Wait until `pred(view)` holds for the balance of `k`; returns the view. */
async function waitView(k, pred, label, maxMs = 120 * MIN) {
  const start = Date.now()
  for (;;) {
    const v = await view(k)
    if (pred(v)) return v
    if (Date.now() - start > maxMs) throw new Error(`${label}: timed out`)
    await sleep(POLL)
  }
}
/** A sell into the balance, retried while its funding is not yet final; returns the first refusal too. */
async function sellWhenFinal(owner, bal, assetId, rho, units) {
  let first = null
  for (let i = 0; ; i++) {
    const q = await ok(`/api/quote?asset=${assetId}&side=sell&units=${units}`)
    const r = await postOp('/api/balance/sell', await sellOp(owner, bal, assetId, rho, units, (big(q.payoutAtomic) * 99n) / 100n || 1n))
    if (!(r.status === 409 && /becomes sellable/.test(r.error ?? ''))) return { r, first }
    first ??= r
    if (i > 2000) return { r, first }
    await sleep(POLL)
  }
}

// ---------------------------------------------------------------- init

function teamKeys() {
  const ks = [creatorKeys('U1'), creatorKeys('U2')]
  for (const who of ['U1', 'U2', 'A']) {
    for (const i of [0, 1]) {
      ks.push(balKeys(who, i))
      for (const n of [1, 2, 3, 4, 5, 6]) ks.push(noteKeys(who, n, i))
    }
  }
  return ks.map(pk)
}
function bookEnv() {
  return {
    PORT: new URL(BOOK).port || '5215',
    XMRPAD_NETWORK: 'stagenet',
    XMRPAD_WALLET: 'rpc',
    XMRPAD_WALLET_RPC_URL: '<this rehearsal book wallet-rpc, NOT a live book wallet>',
    XMRPAD_DB: path.join(DIR, 'book.db'),
    XMRPAD_DIRECTORY_DB: path.join(DIR, 'directory.db'),
    XMRPAD_OPERATOR_KEY: OPERATOR_KEY,
    XMRPAD_ALLOWLIST_FILE: ALLOWLIST,
    XMRPAD_OWNER_KEYS: pk(creatorKeys('U1')),
    XMRPAD_MAX_ORDER_ATOMIC: String(CAPS.order),
    XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(CAPS.market),
    XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: String(CAPS.book),
    XMRPAD_CONFIRMATIONS: '10',
    XMRPAD_EXIT_FINALITY: '15',
    XMRPAD_BATCH_PAYOUTS: 'off',
    XMRPAD_TEST_MIN_BUY_ATOMIC: '1000000000',
    XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '2000',
    XMRPAD_TEST_CREATE_FEE_ATOMIC: String(CREATE_FEE),
    XMRPAD_PAIR_POOLS: 'off',
    XMRPAD_BALANCES: 'on',
    XMRPAD_ACCOUNTS: 'on',
    XMRPAD_PUBLIC_ORIGIN: ORIGIN,
    XMRPAD_ACCOUNTS_DB: path.join(DIR, 'accounts.db'),
    XMRPAD_MAIL: 'spool',
    XMRPAD_MAIL_SPOOL: path.join(DIR, 'mail-spool'),
  }
}
const FUND = { u1: D.u1 + D.u1Top + 2n * NET_FEE, u2: D.u2 + NET_FEE, a: D.a + NET_FEE }

async function init() {
  state.addresses = {}
  for (const role of ROLES) state.addresses[role] = (await rpc(role, 'get_address', { account_index: WALLETS[role].account, address_index: [0] })).address
  save()
  const keys = teamKeys()
  const addrs = ROLES.filter((r) => r !== 'outsider').map(address)
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ keys, addresses: addrs }, null, 2))
  state.teamCounts = { keys: keys.length, addresses: addrs.length }
  save()
  fs.writeFileSync(path.join(DIR, 'book-env.json'), JSON.stringify(bookEnv(), null, 2))
  console.log(`allowlist: ${keys.length} keys, ${addrs.length} addresses (outsider on neither)`)
  let short = false
  for (const [role, need] of Object.entries(FUND)) {
    const b = await rpc(role, 'get_balance', { account_index: WALLETS[role].account })
    const lack = big(b.unlocked_balance) < need
    short ||= lack
    console.log(`  ${role} :${WALLETS[role].port}/${WALLETS[role].account} needs ${xmr(need)}, unlocked ${xmr(b.unlocked_balance)}${lack ? ' << SHORT' : ''}`)
  }
  console.log(`total ${xmr(Object.values(FUND).reduce((a, b) => a + b, 0n))} sXMR${short ? ' (SHORT: fund first)' : ''}`)
  for (const [k, v] of Object.entries(bookEnv())) console.log(`  $env:${k}='${v}'`)
}

// ---------------------------------------------------------------- run

const steps = {}

steps.preflight = async () => {
  const h = await ok('/api/health')
  if (h.network !== 'stagenet' || h.simulated) throw new Error(`refusing: book is ${h.network}, simulated=${h.simulated}`)
  if (!process.env.XMRPAD_OPERATOR_TOKEN) throw new Error('set XMRPAD_OPERATOR_TOKEN')
  md(`\n## In-app balances: funded stagenet rehearsal (plan v${PLAN_VERSION}), started ${stamp()}\n`)
  md(`\`tools/balances-rehearsal.mjs\` against a separate guarded book (${BOOK}, own wallet-rpc and data dir ${DIR}). Wallets ${Object.entries(WALLETS).map(([r, w]) => `${r}=:${w.port}/${w.account}`).join(', ')}; start height ${state.startHeight}.\n`)
  md('### 1. Preflight')
  const s = h.safety ?? {}
  const caps = s.caps ?? {}
  const policy = await call('/api/balance/policy', {}, { operator: false })
  check('balances on (public policy), credit at 10, withdraw at 15, launch opcode served', policy.status === 200 && policy.data.enabled === true && policy.data.confirmations.credit === 10 && policy.data.confirmations.withdraw === 15 && policy.data.opcodes.launch === 30, JSON.stringify(policy.data ?? policy.error).slice(0, 300))
  check('caps: order (per deposit) 0.005, market 0.13, book 0.14; payouts not batched', String(caps.maxOrderAtomic) === String(CAPS.order) && String(caps.maxMarketLiabilitiesAtomic) === String(CAPS.market) && String(caps.maxBookLiabilitiesAtomic) === String(CAPS.book) && h.payouts?.batching?.enabled === false, `order ${caps.maxOrderAtomic}, market ${caps.maxMarketLiabilitiesAtomic}, book ${caps.maxBookLiabilitiesAtomic}`)
  check('team allowlist on with the rehearsal keys and addresses', s.allowlist?.enabled === true && Number(s.allowlist.keys) === state.teamCounts.keys && Number(s.allowlist.addresses) === state.teamCounts.addresses, JSON.stringify({ keys: s.allowlist?.keys, addresses: s.allowlist?.addresses }))
  const sec = await call('/api/security/policy')
  state.network = sec.data?.network
  state.exitFee = String(h.exitFee?.atomic ?? 0)
  save()
  check('account protections on, 48 h new-address delay', sec.status === 200 && sec.data.enabled === true && sec.data.delays.addressDelayMs === 48 * HOUR, JSON.stringify(sec.data?.delays ?? sec.error))
}

steps.markets = async () => {
  md('\n### 2. Markets: the owner launch (fee waived), a paid project, a sealed market')
  const h = await ok('/api/health')
  const owner = creatorKeys('U1')
  const make = async (key, name, symbol, extra = {}) => {
    const r = await postJson('/api/market', { name, symbol, modes: { venue: 'curve', ...(extra.modes ?? {}) }, identity: { creator: { pubkey: pk(key) } }, ...(extra.waive ? { feeWaiverSig: crypto.sign(null, waiverMessage({ networkByte: h.networkByte, symbol, name }), key.priv).toString('hex') } : {}) })
    if (r.status >= 400) throw new Error(`market ${name}: ${brief(r)}`)
    return r.data
  }
  if (!state.m1) {
    const m = await make(owner, 'Balance Owner', sym('BOW'), { waive: true })
    state.m1 = { assetId: m.assetId, due: String(m.dueAtomic), waived: m.feeWaived }
    save()
  }
  check('owner market created with the create fee waived (nothing due)', state.m1.waived === true && big(state.m1.due) === 0n, `asset ${state.m1.assetId}, due ${xmr(state.m1.due)}`)
  if (!state.m4) {
    const m = await make(owner, 'Balance Sealed', sym('BSL'), { waive: true, modes: { fill: 'sealed' } })
    state.m4 = { assetId: m.assetId }
    save()
  }
  if (!state.m2) {
    const m = await make(creatorKeys('U2'), 'Balance Project', sym('BPR'))
    state.m2 = { assetId: m.assetId, due: String(m.dueAtomic), payTo: m.payTo }
    save()
  }
  check('a paid project waits for its create fee (0.001 on this book)', big(state.m2.due) === CREATE_FEE, `asset ${state.m2.assetId}, due ${xmr(state.m2.due)}`)
}

steps.fund = async () => {
  md('\n### 3. Deposit once: one address per wallet, top up any time')
  for (const [who, role] of [['U1', 'u1'], ['U2', 'u2'], ['A', 'a']]) {
    const key = `dep${who}`
    if (!state[key]) {
      const r = await postOp('/api/balance/deposit', await depositOp(balKeys(who), address(role)))
      if (r.status !== 200) throw new Error(`deposit ${who}: ${brief(r)}`)
      state[key] = { depositId: r.data.depositId, payTo: r.data.payTo }
      save()
    }
  }
  const out = await postOp('/api/balance/deposit', await depositOp(outsiderKeys(), address('outsider')))
  check('outsider key: no deposit address (team allowlist)', out.status === 403 && !out.data?.payTo, brief(out))
  if (!state.txU1) state.txU1 = await pay('u1', state.depU1.payTo, D.u1, 'U1 deposit')
  if (!state.txU2) state.txU2 = await pay('u2', state.depU2.payTo, D.u2, 'U2 balance deposit (larger than the 0.005 order cap)')
  if (!state.txA) state.txA = await pay('a', state.depA.payTo, D.a, 'A deposit')
  save()
  // The top-up goes to the same address as soon as the wallet can spend again.
  if (!state.txU1Top) {
    state.txU1Top = await pay('u1', state.depU1.payTo, D.u1Top, 'U1 top-up, same address')
    save()
  }
}

steps.credit = async () => {
  md('\n### 4. Deposit -> credit at 10 confirmations, progress shown on the way')
  const u1 = balKeys('U1')
  if (!state.credit1) {
    let progress = []
    const v = await waitView(u1, (v) => {
      for (const p of v.pending ?? []) if (p.txid === state.txU1 && !progress.includes(p.confirmations)) progress.push(p.confirmations)
      return big(v.balanceAtomic) > 0n
    }, 'U1 credit')
    const confs = await confsOf('u1', state.txU1)
    const credit = v.deposits.flatMap((d) => d.credits).find((c) => c.txid === state.txU1)
    state.credit1 = { progress, confs, credited: String(credit?.creditedAtomic ?? 0), final: credit?.final, at: Date.now() }
    save()
  }
  const c = state.credit1
  check('the balance view showed the deposit waiting with its live depth before credit', c.progress.length > 0 && c.progress.every((n) => n < 10), `depths seen while pending: ${c.progress.join(', ')}`)
  check('credited in full at the fill depth (10), not final yet', big(c.credited) === D.u1 && c.confs >= 10 && c.final === false, `credited ${xmr(c.credited)} with the payer at ${c.confs} confirmations, final ${c.final}`)
  const u2 = balKeys('U2')
  const v2 = await waitView(u2, (v) => big(v.balanceAtomic) > 0n, 'U2 credit')
  const cr2 = v2.deposits.flatMap((d) => d.credits).find((x) => x.txid === state.txU2)
  check('balance deposit larger than the order cap is credited in full', big(cr2?.creditedAtomic) === D.u2 && big(cr2?.refundedAtomic) === 0n, `deposit ${xmr(D.u2)}, credited ${xmr(cr2?.creditedAtomic)}, refunded ${xmr(cr2?.refundedAtomic)}, residue ${xmr(cr2?.residueAtomic)}`)
}

steps.instant = async () => {
  md('\n### 5. Trading at once from the balance (deposit not yet final)')
  const u1 = balKeys('U1')
  if (!state.launch1) {
    const n = noteKeys('U1', 1)
    const l = await launchOp(u1, state.m1.assetId, 0n, n, BUY)
    const t0 = Date.now()
    const r = await postOp('/api/balance/launch', l.op)
    state.launch1 = { http: r.status, error: r.error, ms: Date.now() - t0, rho: hex(l.rho), ...(r.data ? { status: r.data.status, paid: String(r.data.paidAtomic), waived: r.data.feeWaived, units: String(r.data.firstBuy?.unitsOut ?? 0), spent: String(r.data.firstBuy?.spentAtomic ?? 0), sellableNow: r.data.firstBuy?.sellableNow, receipt: r.data.receipt?.kind } : {}) }
    save()
  }
  const L = state.launch1
  check('owner launch from the balance: fee waived, nothing taken for it, first buy filled', L.http === 200 && L.status === 'active' && L.waived === true && big(L.paid) === 0n && big(L.units) > 0n && L.receipt === 'balance-launch', `${L.http} ${L.error ?? ''} status ${L.status}, paid ${xmr(L.paid)}, first buy ${L.units} units for ${xmr(L.spent)}, ${L.ms} ms`)
  check('units bought with a not-yet-final deposit are marked not sellable yet', L.sellableNow === false, `sellableNow ${L.sellableNow}`)
  if (!state.buy1) {
    const n = noteKeys('U1', 2)
    const b = await buyOp(u1, n, state.m1.assetId, BUY)
    const t0 = Date.now()
    const r = await postOp('/api/balance/buy', b.op)
    state.buy1 = { http: r.status, error: r.error, ms: Date.now() - t0, rho: hex(b.rho), units: String(r.data?.unitsOut ?? 0), spent: String(r.data?.spentAtomic ?? 0), sellableNow: r.data?.sellableNow }
    save()
  }
  check('instant buy from the balance: filled in one request, no chain wait', state.buy1.http === 200 && big(state.buy1.units) > 0n, `${state.buy1.http} ${state.buy1.error ?? ''} ${state.buy1.units} units for ${xmr(state.buy1.spent)} in ${state.buy1.ms} ms`)
  const early = await postOp('/api/balance/withdraw', await withdrawOp(u1, BUY / 2n, address('u1')))
  check('withdrawal before the deposit is final: refused, says how much is waiting', early.status === 409 && /not yet at 15 confirmations/.test(early.error ?? ''), brief(early))
}

steps.finality = async () => {
  md('\n### 6. Sell waits for the funding deposit to be final, then goes through')
  const u1 = balKeys('U1')
  if (!state.sell1) {
    const { r, first } = await sellWhenFinal(noteKeys('U1', 2), u1, state.m1.assetId, state.buy1.rho, state.buy1.units)
    state.sell1 = { firstHttp: first?.status, firstError: first?.error, http: r.status, error: r.error, credited: String(r.data?.creditedAtomic ?? 0), at: Date.now() }
    save()
  }
  const s = state.sell1
  check('sell before finality: 409 with the blocks left and the minutes, nothing sold', s.firstHttp === 409 && /about \d+ more block.*roughly \d+ minutes/.test(s.firstError ?? ''), `${s.firstHttp} ${String(s.firstError).slice(0, 200)}`)
  check('sell after finality: credited to the balance', s.http === 200 && big(s.credited) > 0n, `${s.http} ${s.error ?? ''} credited ${xmr(s.credited)}`)
}

steps.race = async () => {
  md('\n### 7. Three buys at once cannot spend more than the balance')
  const u1 = balKeys('U1')
  if (!state.race) {
    const before = big((await view(u1)).balanceAtomic)
    // Each buy 45% of the balance: two fit, the third cannot.
    const each = (before * 45n) / 100n
    if (each < BUY) throw new Error(`U1 holds ${xmr(before)}; too little to race three ${xmr(BUY)} buys`)
    const ops = []
    for (const n of [3, 4, 5]) ops.push(await buyOp(u1, noteKeys('U1', n), state.m1.assetId, each))
    const rs = await Promise.all(ops.map((o) => postOp('/api/balance/buy', o.op)))
    const after = big((await view(u1)).balanceAtomic)
    state.race = { before: String(before), after: String(after), results: rs.map((r, i) => ({ http: r.status, error: r.error, spent: String(r.data?.spentAtomic ?? 0), rho: hex(ops[i].rho), units: String(r.data?.unitsOut ?? 0), n: i + 3 })) }
    save()
  }
  const R = state.race
  const spent = R.results.reduce((s, r) => s + big(r.spent), 0n)
  const refused = R.results.filter((r) => r.http !== 200)
  check(
    'concurrent buys: the total spent never exceeds the balance; the over-budget ones are refused with nothing taken',
    spent <= big(R.before) && big(R.after) === big(R.before) - spent && refused.length >= 1 && refused.every((r) => r.http === 409 && /holds/.test(r.error ?? '')),
    `balance ${xmr(R.before)} -> ${xmr(R.after)}; ${R.results.map((r) => `${r.http}${r.http === 200 ? ` ${xmr(r.spent)}` : ` ${String(r.error).slice(0, 60)}`}`).join(' | ')}`,
  )
}

steps.transfer = async () => {
  md('\n### 8. Transfer between own wallets, then withdraw on chain')
  const w0 = balKeys('U1', 0)
  const w1 = balKeys('U1', 1)
  await waitView(w0, (v) => big(v.awaitingFinalityAtomic) === 0n, 'U1 final')
  if (!state.xfer) {
    const v = await view(w0)
    const amount = big(v.withdrawableAtomic) / 2n
    const r = await postOp('/api/balance/transfer', await xmrTransferOp(w0, w1, amount))
    state.xfer = { http: r.status, error: r.error, amount: String(amount), to: String(r.data?.toBalanceAtomic ?? 0), from: String(r.data?.fromBalanceAtomic ?? 0) }
    save()
  }
  check('XMR moved from wallet 0 to wallet 1 of the same seed, both keys signing', state.xfer.http === 200 && big(state.xfer.to) === big(state.xfer.amount), `${state.xfer.http} ${state.xfer.error ?? ''} moved ${xmr(state.xfer.amount)}, wallet 1 now ${xmr(state.xfer.to)}, wallet 0 ${xmr(state.xfer.from)}`)
  const forged = await (async () => {
    const e = encodeTransferBody({ kind: TRANSFER_KIND.XMR, fromPk: w0.pub, toPk: w1.pub, amount: 1n, nonce: rand32(), notAfterHeight: await expiry() })
    setTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, signTransferCosig(e.op, e.bodyLen, COSIGN_ROLE.TO, outsiderKeys().priv))
    return postOp('/api/balance/transfer', signOp(e, w0.priv))
  })()
  check('a transfer whose receiving key did not cosign is refused', forged.status === 403, brief(forged))
  if (!state.wd1) {
    const r = await postOp('/api/balance/withdraw', await withdrawOp(w1, big(state.xfer.amount), address('u1')))
    state.wd1 = { http: r.status, error: r.error, payout: String(r.data?.payoutAtomic ?? 0), fee: String(r.data?.exitFeeAtomic ?? 0), txid: r.data?.txid ?? '', status: r.data?.status, left: String(r.data?.balanceAtomic ?? '') }
    save()
  }
  check('withdrawal from wallet 1 (no protections): accepted, amount = network fee + payout, balance emptied', state.wd1.http === 200 && big(state.wd1.left) === 0n && big(state.wd1.payout) + big(state.wd1.fee) === big(state.xfer.amount), `${state.wd1.http} ${state.wd1.error ?? ''} ${state.wd1.status}, pays ${xmr(state.wd1.payout)} (fee ${xmr(state.wd1.fee)})`)
  if (state.wd1.http === 200 && !state.wd1Seen) {
    await seenAmount('u1', 'U1 wallet-1 withdrawal', state.wd1.payout, state.wd1.txid)
    state.wd1Seen = true
    save()
  }
}

steps.launch = async () => {
  md('\n### 9. Launch a project from the balance (paid fee), and a launch racing buys')
  const u2 = balKeys('U2')
  if (!state.launch2) {
    const before = big((await view(u2)).balanceAtomic)
    const l = await launchOp(u2, state.m2.assetId, big(state.m2.due), noteKeys('U2', 1), BUY)
    const r = await postOp('/api/balance/launch', l.op)
    const after = big((await view(u2)).balanceAtomic)
    const tok = await ok(`/api/token?asset=${state.m2.assetId}`)
    state.launch2 = { http: r.status, error: r.error, before: String(before), after: String(after), paid: String(r.data?.paidAtomic ?? 0), spent: String(r.data?.firstBuy?.spentAtomic ?? 0), status: tok.status, receipt: r.data?.receipt?.kind }
    save()
  }
  const L = state.launch2
  check('paid launch: market live at once, the 0.001 fee and the first buy both taken from the balance, receipt issued', L.http === 200 && L.status === 'active' && big(L.paid) === CREATE_FEE && big(L.before) - big(L.after) === big(L.paid) + big(L.spent) && L.receipt === 'balance-launch', `${L.http} ${L.error ?? ''} ${xmr(L.before)} -> ${xmr(L.after)} (fee ${xmr(L.paid)}, first buy ${xmr(L.spent)}), market ${L.status}`)
  const hist = (await view(u2)).history ?? []
  check('the balance history lists the launch fee', hist.some((h) => h.kind === 'launch' && big(h.deltaAtomic) === -CREATE_FEE), hist.slice(0, 6).map((h) => `${h.kind} ${xmr(h.deltaAtomic)}`).join(', '))
  // A second waiting project, launched while two buys race it.
  if (!state.m3) {
    const r = await postJson('/api/market', { name: 'Balance Race', symbol: sym('BRC'), modes: { venue: 'curve' }, identity: { creator: { pubkey: pk(creatorKeys('U2')) } } })
    if (r.status >= 400) throw new Error(`m3: ${brief(r)}`)
    state.m3 = { assetId: r.data.assetId, due: String(r.data.dueAtomic) }
    save()
  }
  if (!state.race2) {
    const before = big((await view(u2)).balanceAtomic)
    // The fee plus a first buy of the whole balance is more than the balance.
    const tooMuch = await postOp('/api/balance/launch', (await launchOp(u2, state.m3.assetId, big(state.m3.due), noteKeys('U2', 2), before)).op)
    const still = (await ok(`/api/token?asset=${state.m3.assetId}`)).status
    const mid = big((await view(u2)).balanceAtomic)
    const each = (before * 45n) / 100n
    const ops = [await launchOp(u2, state.m3.assetId, big(state.m3.due), noteKeys('U2', 3), each - CREATE_FEE > BUY ? each - CREATE_FEE : BUY), await buyOp(u2, noteKeys('U2', 4), state.m1.assetId, each), await buyOp(u2, noteKeys('U2', 5), state.m1.assetId, each)]
    const rs = await Promise.all([postOp('/api/balance/launch', ops[0].op), postOp('/api/balance/buy', ops[1].op), postOp('/api/balance/buy', ops[2].op)])
    const after = big((await view(u2)).balanceAtomic)
    state.race2 = { tooMuch: brief(tooMuch), tooMuchStatus: tooMuch.status, still, before: String(before), mid: String(mid), after: String(after), results: rs.map((r) => ({ http: r.status, error: r.error, spent: String(big(r.data?.paidAtomic) + big(r.data?.firstBuy?.spentAtomic ?? r.data?.spentAtomic)) })) }
    save()
  }
  const R = state.race2
  check('launch costing more than the balance: refused, market still waiting, nothing taken', R.tooMuchStatus === 409 && /holds/.test(R.tooMuch) && R.still === 'awaiting_fee' && R.mid === R.before, `${R.tooMuch}; market ${R.still}; balance ${xmr(R.before)} -> ${xmr(R.mid)}`)
  const spent = R.results.reduce((s, r) => s + (r.http === 200 ? big(r.spent) : 0n), 0n)
  check(
    'a launch racing two buys from one balance: never more than the balance spent, the loser refused',
    spent <= big(R.mid) && big(R.after) === big(R.mid) - spent && R.results.some((r) => r.http === 409 && /holds/.test(r.error ?? '')),
    `${xmr(R.mid)} -> ${xmr(R.after)}; ${R.results.map((r) => `${r.http}${r.http === 200 ? ` ${xmr(r.spent)}` : ` ${String(r.error).slice(0, 50)}`}`).join(' | ')}`,
  )
}

steps.sealed = async () => {
  md('\n### 10. A sealed-bid market refuses balance trades and takes pay-per-order')
  const u1 = balKeys('U1')
  const before = big((await view(u1)).balanceAtomic)
  const buy = await postOp('/api/balance/buy', (await buyOp(u1, noteKeys('U1', 6), state.m4.assetId, BUY)).op)
  check('balance buy on a sealed market: refused, pay per order there', buy.status === 409 && /sealed/.test(buy.error ?? ''), brief(buy))
  const launch = await postOp('/api/balance/launch', (await launchOp(u1, state.m4.assetId, 0n, noteKeys('U1', 6), BUY)).op)
  check('first buy from the balance on a sealed launch: refused', launch.status === 409 && /sealed/.test(launch.error ?? ''), brief(launch))
  const k = noteKeys('U1', 6)
  const order = await postOp('/api/order', signOp(encodeOrderBody({ assetId: unhex(state.m4.assetId), buyerPk: k.pub, rho: rand32(), maxPricePerUnit: NO_PRICE_CAP, refundTo: address('u1') }), k.priv))
  check('the same buyer gets a pay-per-order address on that market (not paid in this run)', order.status === 200 && Boolean(order.data?.payTo), brief(order))
  check('nothing left the balance', big((await view(u1)).balanceAtomic) === before, `${xmr(before)}`)
}

steps.protections = async () => {
  md('\n### 11. Account A: withdrawals and spends through the account protections')
  const a0 = balKeys('A', 0)
  const a1 = balKeys('A', 1)
  if (!state.acct) {
    const r = await keyLogin('A')
    if (r.status !== 200) throw new Error(`login: ${brief(r)}`)
    const s = await acct('A', 'POST', '/api/account/totp/setup', {})
    state.totp = { secret: s.data.secret }
    const step = stepNow()
    const en = await acct('A', 'POST', '/api/account/totp/enable', { code: totpAt(s.data.secret, step) })
    state.totpLastStep = step
    save()
    const on = await security('A', 'enable-2fa', {}, await freshCode())
    const links = []
    for (const k of [a0, noteKeys('A', 1), noteKeys('A', 2)]) links.push((await postJson('/api/security/link', await linkStatement('A', k))).status)
    state.acct = { totp: en.status, twoFa: on.status, links }
    save()
  }
  check('account A: TOTP on, second factor on payouts, balance and note keys linked', state.acct.totp === 200 && state.acct.twoFa === 200 && state.acct.links.every((s) => s === 200), JSON.stringify(state.acct))
  await waitView(a0, (v) => big(v.balanceAtomic) > 0n, 'A credit')
  if (!state.aBuy) {
    const b = await buyOp(a0, noteKeys('A', 1), state.m1.assetId, BUY)
    const none = await postOp('/api/balance/buy', b.op)
    const good = await postOp('/api/balance/buy', b.op, await code2fa())
    state.aBuy = { none: brief(none), noneStatus: none.status, good: brief(good), goodStatus: good.status }
    save()
  }
  check('buy from a protected balance without the second factor: 403', state.aBuy.noneStatus === 403 && /second factor/.test(state.aBuy.none), state.aBuy.none)
  check('the same buy with a fresh code: filled', state.aBuy.goodStatus === 200, state.aBuy.good)
  await waitView(a0, (v) => big(v.awaitingFinalityAtomic) === 0n, 'A final')
  const amt = 800_000_000n
  if (!state.aWd) {
    const op = await withdrawOp(a0, amt, address('a'))
    const none = await postOp('/api/balance/withdraw', op)
    const good = await postOp('/api/balance/withdraw', op, await code2fa())
    state.aWd = { none: brief(none), noneStatus: none.status, http: good.status, error: good.error, payout: String(good.data?.payoutAtomic ?? 0), txid: good.data?.txid ?? '' }
    save()
  }
  check('withdrawal without the second factor: 403, nothing leaves', state.aWd.noneStatus === 403 && /second factor/.test(state.aWd.none), state.aWd.none)
  check('withdrawal with a fresh code: paid', state.aWd.http === 200, `${state.aWd.http} ${state.aWd.error ?? ''} pays ${xmr(state.aWd.payout)}`)
  if (state.aWd.http === 200 && !state.aWdSeen) {
    await seenAmount('a', 'A protected withdrawal', state.aWd.payout, state.aWd.txid)
    state.aWdSeen = true
    save()
  }
  if (!state.aXfer) {
    const amount = 200_000_000n
    const unlinked = await postOp('/api/balance/transfer', await xmrTransferOp(a0, a1, amount), await code2fa())
    const link = await postJson('/api/security/link', await linkStatement('A', a1))
    const linked = await postOp('/api/balance/transfer', await xmrTransferOp(a0, a1, amount), await code2fa())
    state.aXfer = { unlinked: brief(unlinked), unlinkedStatus: unlinked.status, link: link.status, linked: brief(linked), linkedStatus: linked.status }
    save()
  }
  check('transfer from a protected balance to a key outside the account: refused', state.aXfer.unlinkedStatus === 409 && /not under this account/.test(state.aXfer.unlinked), state.aXfer.unlinked)
  check('after linking A\'s wallet 1 balance key: the transfer between own wallets goes through', state.aXfer.link === 200 && state.aXfer.linkedStatus === 200, `link ${state.aXfer.link}; ${state.aXfer.linked}`)
  if (!state.aLimit) {
    const set = await security('A', 'limit-set', { atomic: String(100_000_000n) }, await freshCode())
    const r = await postOp('/api/balance/withdraw', await withdrawOp(a0, 500_000_000n, address('a')), await code2fa())
    state.aLimit = { set: brief(set), r: brief(r), status: r.status }
    save()
  }
  check('daily limit set to 0.0001: a 0.0005 withdrawal is refused', state.aLimit.status === 403 && /daily withdrawal limit/.test(state.aLimit.r), `${state.aLimit.set}; ${state.aLimit.r}`)
  if (!state.aAllow) {
    const on = await security('A', 'allowlist-on', {}, await freshCode())
    const add = await security('A', 'address-add', { address: address('listed') }, await freshCode())
    const entry = add.data?.state?.allowlist?.entries?.find((e) => e.id === add.data.addressId)
    const code = await freshCode()
    const toNew = await postOp('/api/balance/withdraw', await withdrawOp(a0, 50_000_000n, address('listed')), { [SECOND_FACTOR_HEADER]: code })
    const toOther = await postOp('/api/balance/withdraw', await withdrawOp(a0, 50_000_000n, address('other')), { [SECOND_FACTOR_HEADER]: code })
    const rm = await security('A', 'address-remove', { id: add.data?.addressId ?? '' })
    state.aAllow = { on: on.status, entry: entry ? `${entry.status} ${(entry.remainingMs / HOUR).toFixed(2)} h` : 'none', remainingMs: entry?.remainingMs, toNew: brief(toNew), toNewStatus: toNew.status, toOther: brief(toOther), toOtherStatus: toOther.status, rm: rm.status }
    save()
  }
  const W = state.aAllow
  check('a new payout address waits 48 h', W.on === 200 && /^pending/.test(W.entry) && Math.abs(W.remainingMs - 48 * HOUR) < 10 * MIN, W.entry)
  check('withdrawal to the new (pending) address: refused', W.toNewStatus === 403 && /allowlist/.test(W.toNew), W.toNew)
  check('withdrawal to an address not on the account allowlist: refused', W.toOtherStatus === 403 && /allowlist/.test(W.toOther), `${W.toOther}; pending address removed ${W.rm}`)
}

steps.end = async () => {
  md('\n### 12. End: balances in liabilities, the liability root, the recovery manifest and the reserve proof')
  const keys = { U1: balKeys('U1'), U1w1: balKeys('U1', 1), U2: balKeys('U2'), A: balKeys('A'), Aw1: balKeys('A', 1) }
  const held = {}
  for (const [n, k] of Object.entries(keys)) held[n] = big((await view(k)).balanceAtomic)
  const sum = Object.values(held).reduce((a, b) => a + b, 0n)
  const h = await ok('/api/health')
  const liab = big(h.solvency?.liabilitiesAtomic ?? -1)
  check('the book\'s liabilities include every balance', liab >= sum && sum > 0n, `balances ${Object.entries(held).map(([n, v]) => `${n} ${xmr(v)}`).join(', ')} = ${xmr(sum)}; liabilities ${xmr(liab)}`)
  const proofs = []
  for (const [n, k] of Object.entries(keys)) {
    if (held[n] === 0n) continue
    let r
    for (let i = 0; i < 60; i++) {
      r = await call(`/api/liability-proof?owner=${pk(k)}&rho=bal:${pk(k)}`)
      if (r.status === 200 && big(r.data.note.units) === held[n]) break
      await sleep(POLL)
    }
    const good = r.status === 200 && big(r.data.note.units) === held[n] && verifyProof({ leaf: unhex(r.data.leaf), path: r.data.path, root: unhex(r.data.root) })
    proofs.push(`${n} ${good ? 'ok' : `BAD ${r.status} ${r.error ?? ''}`}`)
  }
  check('each balance is a leaf of the liability root, at its amount, and its proof verifies', proofs.length > 0 && proofs.every((p) => p.endsWith('ok')), proofs.join(', '))
  const man = await ok('/api/recovery-manifest')
  const rows = man.manifest?.balances?.rows ?? []
  const rowsOk = Object.entries(keys).filter(([n]) => held[n] > 0n).every(([n, k]) => rows.some((r) => r.ownerPk === pk(k) && big(r.shareAtomic) === held[n]))
  check('the signed recovery manifest pays every balance in full (balance-in-full-v1), and it verifies', man.check?.ok === true && man.manifest?.balances?.rule === 'balance-in-full-v1' && rowsOk, `check ${man.check?.ok}${man.check?.problems?.length ? ` (${man.check.problems.join('; ')})` : ''}, ${rows.length} balance rows, total ${xmr(man.manifest?.balances?.totalAtomic)}`)
  let res
  for (let i = 0; ; i++) {
    res = await call('/api/reserves')
    if (res.status === 200 || i > 120 || !(res.status === 503 && /waiting to confirm/.test(res.error ?? ''))) break
    await sleep(POLL)
  }
  if (res.status !== 200) throw new Error(`/api/reserves: ${brief(res)}`)
  const proof = await rpc('u1', 'check_reserve_proof', { address: res.data.address, message: res.data.message, signature: res.data.signature })
  const heldOnChain = big(proof.total) - big(proof.spent)
  check('the reserve proof verifies from an outside wallet and covers every liability, balances included', proof.good === true && heldOnChain >= big(res.data.liabilitiesAtomic) && big(res.data.liabilitiesAtomic) >= sum, `good=${proof.good}, held ${xmr(heldOnChain)}, liabilities ${xmr(res.data.liabilitiesAtomic)}`)
  const db = new DatabaseSync(path.join(DIR, 'book.db'), { readOnly: true })
  const bad = checkBalances(db)
  db.close()
  check('I17 on the live book database (read-only): every ledger, credit, buy, sell, withdrawal, transfer and launch adds up', bad.length === 0, bad.length ? JSON.stringify(bad).slice(0, 300) : 'no findings')
}

steps.summary = async () => {
  const passed = state.results.filter((r) => r.pass).length
  const table = ['| step | check | result | evidence |', '|---|---|---|---|', ...state.results.map((r) => `| ${r.step} | ${r.check.replace(/\|/g, '/')} | ${r.pass ? 'PASS' : '**FAIL**'} | ${String(r.evidence).replace(/\|/g, '/').slice(0, 160)} |`)]
  md(`\n### Pass/fail\n\n${table.join('\n')}`)
  md(`\n**Balances rehearsal: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
  fs.writeFileSync(REPORT, `# Balances rehearsal, ${stamp()}\n\n${table.join('\n')}\n\n**${passed}/${state.results.length} checks passed.**\n`)
}

const ORDER = ['preflight', 'markets', 'fund', 'credit', 'instant', 'finality', 'race', 'transfer', 'launch', 'sealed', 'protections', 'end', 'summary']

const mode = process.argv[2]
if (mode === 'init') {
  await init()
} else if (mode === 'run') {
  if (!state.addresses) throw new Error('run init first')
  setNetworkByte((await ok('/api/health')).networkByte)
  if (state.startHeight == null) {
    state.startHeight = (await rpc('u1', 'get_height')).height
    save()
  }
  const only = process.argv[3]
  for (const name of ORDER) {
    if (only ? name !== only : state.done.includes(name)) continue
    state.current = name
    console.log(`\n=== ${name} ===`)
    try {
      await steps[name]()
    } catch (err) {
      md(`\n> **balances rehearsal step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
      throw err
    }
    if (!state.done.includes(name)) state.done.push(name)
    save()
  }
} else {
  console.error('usage: node tools/balances-rehearsal.mjs init|run [step]')
  process.exit(2)
}
