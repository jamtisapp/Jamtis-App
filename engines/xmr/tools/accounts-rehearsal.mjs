// Funded stagenet rehearsal of account login and payout protections
// (docs/accounts.md, docs/account-protections.md; flag XMRPAD_ACCOUNTS).
// The over-HTTP, real-wallet version of test/accounts-protections-e2e.test.mjs.
// Modelled on tools/poc-rehearsal.mjs and tools/characters-rehearsal.mjs.
//
//   node tools/accounts-rehearsal.mjs init    resolve the wallets, make the keys, the account
//                                             secret and the allowlist, print the funding needed
//                                             and the exact book env
//   node tools/accounts-rehearsal.mjs run     drive the rehearsal book step by step (resumable)
//   node tools/accounts-rehearsal.mjs sweep   24 h or more after `run`: exit the one note the run
//                                             leaves behind (see "What the run leaves" below)
//
// Resumable: seed, keys, TOTP secret, orders, txids and results live in <dir>/state.json
// (stagenet secrets: keep the dir private). Every check is appended to the log and the
// pass/fail table is written to <dir>/report.md.
//
// The market: the owner key (XMRPAD_OWNER_KEYS) launches a CURVE market with the create fee
// waived (waiver signature, as tools/poc-rehearsal.mjs does). A curve takes no seed, so the
// market costs nothing to open: buys build its reserve and exits sell back on the curve.
//
// Order of the protection steps. allowlist-on, a lower limit and freeze are instant; turning
// each back off is a 24 h weakening. And a payout is refused by freeze first, then by the
// allowlist, then (after the second factor) by the limit. So the run goes: exits that must
// succeed first, then the limit (5), then the allowlist (6), then freeze (7). Account A's
// second note (N2, one small buy) is the note every refusal is tried on, and it is left
// unexited at the end of `run`: the run then requests allowlist-off, limit-clear and unfreeze
// (each 24 h) and `sweep`, a day later, exits N2. Until then N2 stays owed (in liabilities and
// the reserve proof).
//
// Environment:
//   XMRPAD_ACCT_WALLETS   role=port[:account], comma separated. Roles: owner, seedonly, holder,
//                         outsider, listed, other. Default
//                         owner=38084:1,seedonly=38084:2,holder=38084:3,outsider=38084:4,listed=38084:5,other=38084:6
//   XMRPAD_ACCT_DIR       default data/acct-rehearsal. A dir holding another plan version is refused.
//   XMRPAD_BOOK_URL       the rehearsal book, default http://127.0.0.1:5207 (also its public origin)
//   XMRPAD_OPERATOR_TOKEN the rehearsal book's operator token (caps and solvency in health)
//   XMRPAD_ACCT_BUY_ATOMIC  each buy, default 3000000000 (0.003 sXMR)
//   XMRPAD_ACCT_LOG       log file appended to, default docs/stagenet-run.md
//   XMRPAD_ACCT_POLL_MS   poll interval, default 20000
//   XMRPAD_ACCT_DRYRUN=1  accept a simulated book (test/accounts-rehearsal-dryrun.test.mjs only);
//                         with XMRPAD_ACCT_CLOCK=<t0>:<k> the TOTP clock runs k times faster from t0,
//                         matching the dry-run book's accounts clock
//
// Stagenet only: without XMRPAD_ACCT_DRYRUN it refuses any book that is not a real stagenet book.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { waiverMessage } from '../server/rules.js'
import { ANY_FLOOR, NO_PRICE_CAP, quotedBuyLimit, quotedSellFloor } from './slippage-limits.mjs'
import { accountKeyFromSeed, deriveLoginKeys, newSalt, signAccountProof, unwrapSecret, useArgon2, wrapContext, wrapSecret, KDF } from '../web/js/account-crypto.js'
import { signLinkStatement, signSecurityRequest, LINK_HEADER, SECOND_FACTOR_HEADER } from '../web/js/account-link.js'

// ---------------------------------------------------------------- plan

const PLAN_VERSION = 1
const DIR = path.resolve(process.env.XMRPAD_ACCT_DIR ?? 'data/acct-rehearsal')
const STATE_FILE = path.join(DIR, 'state.json')
const ALLOWLIST = path.join(DIR, 'allowlist.json')
const SECRET_FILE = path.join(DIR, 'account.secret')
const OPERATOR_KEY = path.join(DIR, 'operator.key')
const SPOOL = path.join(DIR, 'mail-spool')
const REPORT = path.join(DIR, 'report.md')
const BOOK = (process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5207').replace(/\/+$/, '')
const ORIGIN = new URL(BOOK).origin
const LOG_FILE = path.resolve(process.env.XMRPAD_ACCT_LOG ?? 'docs/stagenet-run.md')
const POLL = Number(process.env.XMRPAD_ACCT_POLL_MS ?? 20_000)
const DRY = process.env.XMRPAD_ACCT_DRYRUN === '1'

const XMR = 1_000_000_000_000n
const CAPS = { order: 5_000_000_000n, market: 130_000_000_000n, book: 140_000_000_000n }
const BUY = BigInt(process.env.XMRPAD_ACCT_BUY_ATOMIC ?? '3000000000')
if (BUY <= 0n || BUY > CAPS.order) throw new Error(`XMRPAD_ACCT_BUY_ATOMIC must be in (0, ${CAPS.order}]`)
const NET_FEE = 100_000_000n // 0.0001 per send, generous for stagenet
const P_BPS = 100n
const C_BPS = 100n
// Buys: the seed-only user's, and account A's two birth-linked notes (#1 exits in step 4, #2 stays).
const BUYS = [
  ['S1', 'seedonly'],
  ['N1', 'holder'],
  ['N2', 'holder'],
]
const NOTE_INDEX = { N1: 1, N2: 2 }
const HOUR = 60 * 60 * 1000

const DEFAULT_WALLETS = 'owner=38084:1,seedonly=38084:2,holder=38084:3,outsider=38084:4,listed=38084:5,other=38084:6'
const ROLES = ['owner', 'seedonly', 'holder', 'outsider', 'listed', 'other']
const TEAM = ROLES.filter((r) => r !== 'outsider')
const WALLETS = Object.fromEntries(
  (process.env.XMRPAD_ACCT_WALLETS || DEFAULT_WALLETS)
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const [role, where] = pair.split('=').map((s) => s.trim())
      const [port, account = '0'] = where.split(':')
      return [role, { port: Number(port), account: Number(account) }]
    }),
)
for (const r of ROLES) if (!WALLETS[r]) throw new Error(`XMRPAD_ACCT_WALLETS has no entry for ${r}`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(6)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'
const MIN = 60_000

// The clock TOTP codes are computed from. Real time on stagenet; in the dry run it runs
// k times faster from t0, exactly as the dry-run book's accounts clock does.
const [CLOCK_T0, CLOCK_K] = DRY && process.env.XMRPAD_ACCT_CLOCK ? process.env.XMRPAD_ACCT_CLOCK.split(':').map(Number) : [0, 1]
const clockNow = () => (CLOCK_K === 1 ? Date.now() : CLOCK_T0 + (Date.now() - CLOCK_T0) * CLOCK_K)

// Browser Argon2id (account-crypto.js) on Node's native implementation; same output (V-ACC31).
useArgon2(
  (password, salt, kdf) =>
    new Promise((resolve, reject) =>
      crypto.argon2('argon2id', { message: password, nonce: salt, parallelism: kdf.p, tagLength: 32, memory: kdf.m, passes: kdf.t }, (e, k) => (e ? reject(e) : resolve(new Uint8Array(k)))),
    ),
)

// ---------------------------------------------------------------- state + log

const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { planVersion: PLAN_VERSION, done: [], keys: {}, orders: {}, results: [], seen: [], totpLastStep: 0 }
if (state.planVersion !== PLAN_VERSION) {
  throw new Error(`refusing ${DIR}: it holds an accounts rehearsal from plan version ${state.planVersion}, not ${PLAN_VERSION}. Leave it and start a fresh one, e.g. XMRPAD_ACCT_DIR=data/acct-rehearsal-2.`)
}
fs.mkdirSync(DIR, { recursive: true })
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 })
const md = (t) => {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true })
  fs.appendFileSync(LOG_FILE, t.endsWith('\n') ? t : t + '\n')
  console.log(t)
}

function check(name, pass, evidence) {
  state.results.push({ step: state.current ?? '', check: name, pass: Boolean(pass), evidence: String(evidence).slice(0, 400) })
  save()
  md(`  - **${pass ? 'PASS' : 'FAIL'}** ${name}: ${String(evidence).slice(0, 400)}`)
  return Boolean(pass)
}

const randomHex = (n) => crypto.randomBytes(n).toString('hex')
function secretFor(name, bytes = 32) {
  if (!state.keys[name]) {
    state.keys[name] = randomHex(bytes)
    save()
  }
  return state.keys[name]
}
const keysFromMaterial = (material) => {
  const priv = privateKeyFromSeed(Buffer.from(material))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)), material: Buffer.from(material) }
}
const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest()
/** A plain key for a role (seed-only user, owner, outsider's ops). */
const roleKeys = (role) => keysFromMaterial(unhex(secretFor(`role:${role}`)))
const pubHex = (k) => hex(k.pub)

/** Account A (and the outsider's account): every key a browser derives from one seed (web/js/core.js). */
function seedOf(who) {
  return Buffer.from(secretFor(`seed:${who}`), 'hex')
}
const noteKeys = (who, index) => keysFromMaterial(sha('XPAD-NOTE-V1', seedOf(who), String(index)))
const creatorKeys = (who) => keysFromMaterial(sha('XPAD-CREATOR-V1', seedOf(who)))
const referrerKeys = (who) => keysFromMaterial(sha('XPAD-REFERRER-V1', seedOf(who)))
const nftKeys = (who) => keysFromMaterial(sha('XPAD-NFT-V1', seedOf(who)))
const accountOf = (who) => accountKeyFromSeed(new Uint8Array(seedOf(who)))
/** The same key as a WebCrypto key, the way core.js holds it, for signLinkStatement. */
async function webSub(k) {
  const key = await crypto.webcrypto.subtle.importKey('pkcs8', Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), k.material]), { name: 'Ed25519' }, true, ['sign'])
  return { key, publicKey: new Uint8Array(k.pub) }
}
const address = (role) => state.addresses[role]

// ---------------------------------------------------------------- TOTP (RFC 6238, independent of the server's code)

function base32Decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const out = []
  for (const ch of String(s).toUpperCase().replace(/=+$/, '')) {
    const i = A.indexOf(ch)
    if (i < 0) throw new Error('bad base32')
    value = (value << 5) | i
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
const stepNow = () => Math.floor(clockNow() / 30_000)
/** A code for a time step the account has never used: the server spends every step up to the one it accepts. */
async function freshCode() {
  if (!state.totp?.secret) throw new Error('no TOTP secret enrolled yet')
  for (;;) {
    const step = stepNow()
    if (step > state.totpLastStep) {
      state.totpLastStep = step
      save()
      return totpAt(state.totp.secret, step)
    }
    const nextAt = (state.totpLastStep + 1) * 30_000
    await sleep(Math.max(50, Math.ceil((nextAt - clockNow()) / CLOCK_K) + 100))
  }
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
async function call(p, init = {}) {
  for (let i = 0; ; i++) {
    try {
      const headers = { origin: ORIGIN, ...(process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}), ...(init.headers ?? {}) }
      const res = await fetch(BOOK + p, { ...init, headers, signal: AbortSignal.timeout(90_000) })
      const body = await res.json().catch(() => ({}))
      if (res.status === 503 && TRANSIENT.test(body.error ?? '') && i < 45) {
        await sleep(POLL)
        continue
      }
      return { status: res.status, data: body.data, error: body.error, body, res }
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
const postOp = (p, op, headers = {}) => call(p, { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: hex(op) })
const postJson = (p, body, headers = {}) => call(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const brief = (r) => `${r.status} ${r.error ?? 'ok'}`.slice(0, 220)

// ---- part A (/api/account/*): cookie, CSRF header, Origin, JSON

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
  if (set.length) {
    const pair = set[0].split(';')[0]
    s.cookie = pair.endsWith('=') ? null : pair
  }
  const j = await res.json().catch(() => ({}))
  if (j?.data?.csrf) s.csrf = j.data.csrf
  state.sessions = { ...(state.sessions ?? {}), [who]: s }
  save()
  return { status: res.status, data: j.data, error: j.error, body: j }
}

/** Key login (seed / key method): sign the server's challenge with the account key. */
async function keyLogin(who) {
  const account = await accountOf(who)
  const ch = await acct(who, 'POST', '/api/account/key/challenge', { purpose: 'login' })
  if (ch.status !== 200) throw new Error(`key challenge: ${brief(ch)}`)
  const proof = await signAccountProof(account.privateKey, 'login', ch.data.challenge)
  return acct(who, 'POST', '/api/account/key/login', { accountPk: account.publicKeyHex, ...proof })
}
async function ensureSession(who) {
  const me = await acct(who, 'GET', '/api/account/me')
  if (me.status === 200) return me
  const r = await keyLogin(who)
  if (r.status !== 200) throw new Error(`key login: ${brief(r)}`)
  return acct(who, 'GET', '/api/account/me')
}

// ---- part B (/api/security/*): signed by the account key; the code rides in a header

async function security(who, action, params = {}, code = null) {
  const account = await accountOf(who)
  const { body } = await signSecurityRequest({ network: state.network, account, action, params })
  return postJson(action === 'state' ? '/api/security/state' : '/api/security/change', body, code ? { [SECOND_FACTOR_HEADER]: code } : {})
}
/** `who`: 'A' / 'O' (an account seed), or { key } for a plain key (the seed-only user). */
async function securityState(who) {
  let r
  if (typeof who === 'string') r = await security(who, 'state')
  else {
    const sub = await webSub(who.key)
    const account = { privateKey: sub.key, publicKeyHex: pubHex(who.key) }
    r = await postJson('/api/security/state', (await signSecurityRequest({ network: state.network, account, action: 'state' })).body)
  }
  if (r.status !== 200) throw new Error(`security state: ${brief(r)}`)
  return r.data.state
}
async function linkStatement(who, k) {
  return signLinkStatement({ network: state.network, account: await accountOf(who), sub: await webSub(k) })
}

// ---------------------------------------------------------------- money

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
    await sleep(POLL)
  }
  state.seen.push(txid)
  save()
  return check(`${label}: payout seen in the ${role} wallet with the exact amount`, got === BigInt(amount), `tx ${txid}, wallet received ${xmr(got)}, book says ${xmr(amount)}`)
}

/** A payout found by exact amount; only transfers at or after this run's start height count. */
async function seenAmount(role, label, amount) {
  const w = WALLETS[role]
  const start = Date.now()
  const minHeight = state.startHeight ?? Infinity
  for (;;) {
    await rpc(role, 'refresh').catch(() => {})
    const t = await rpc(role, 'get_transfers', { in: true, pool: true, account_index: w.account })
    const hit = [...(t.in ?? []), ...(t.pool ?? [])].find(
      (x) => (!x.height || x.height >= minHeight) && !state.seen.includes(x.txid) && !(state.paidTxids ?? []).includes(x.txid) && BigInt(x.amount) === BigInt(amount),
    )
    if (hit) {
      state.seen.push(hit.txid)
      save()
      return check(`${label}: payout seen in the ${role} wallet with the exact amount`, true, `tx ${hit.txid}, ${xmr(hit.amount)}`)
    }
    if (Date.now() - start > 30 * MIN) return check(`${label}: payout seen in the ${role} wallet with the exact amount`, false, `nothing of exactly ${xmr(amount)} after 30 minutes`)
    await sleep(POLL)
  }
}
const seenPayout = (role, r, label) => (r.txid ? seenTxid(role, r.txid, r.payoutAtomic, label) : seenAmount(role, label, r.payoutAtomic))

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
    await sleep(POLL)
  }
}

/** Until the deposit is EXIT_FINALITY deep (read from the payer's wallet), so no one-time code is spent on a 409. */
async function waitSellable(rec, label) {
  const w = WALLETS[rec.role]
  for (let i = 0; ; i++) {
    const r = await rpc(rec.role, 'get_transfer_by_txid', { txid: rec.depositTxid, account_index: w.account }).catch(() => null)
    const conf = Number(r?.transfer?.confirmations ?? 0)
    if (conf >= state.sell + 1) return
    if (i % 10 === 0) console.log(`  ${label}: deposit at ${conf} confirmations, sellable at ${state.sell}`)
    if (i > 2000) throw new Error(`${label}: deposit never reached ${state.sell} confirmations`)
    await sleep(POLL)
  }
}

// Every order and exit carries a price limit (docs/slippage.md). Buys sign
// the quote plus 5%; drill orders refused for another reason sign NO_PRICE_CAP
// so that reason is the one checked. Exits sign the quoted payout less 1%
// (the smallest floor when the drill's note has no payable quote).
function orderOp(keys, refundTo, maxPricePerUnit = NO_PRICE_CAP) {
  const rho = crypto.randomBytes(32)
  return { rho, op: signOp(encodeOrderBody({ assetId: unhex(state.assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo }), keys.priv) }
}
async function exitOp(keys, rec, payoutTo) {
  const r = unhex(rec.rho)
  const minProceeds = await quotedSellFloor(ok, state.assetId, rec.units, { fallback: ANY_FLOOR })
  return signOp(
    encodeExitBody({ assetId: unhex(state.assetId), value: BigInt(rec.units), ownerPk: keys.pub, rho: r, unitsToSell: BigInt(rec.units), minProceeds, spendMarker: spendMarkerFor(r, keys.pub), notAfterHeight: 0n, payoutTo }),
    keys.priv,
  )
}
const keysOfOrder = (name) => (name === 'S1' ? roleKeys('seedonly') : noteKeys('A', NOTE_INDEX[name]))
const postExit = (op, code = null) => postOp('/api/exit', op, code ? { [SECOND_FACTOR_HEADER]: code } : {})

/** Place (optionally birth-linked), pay, wait for the fill. */
async function buy(name, { link = false, afterPlace = null } = {}) {
  const rec = state.orders[name] ?? { role: BUYS.find(([n]) => n === name)[1] }
  state.orders[name] = rec
  if (rec.checked) return rec
  const keys = keysOfOrder(name)
  if (!rec.orderId) {
    const o = orderOp(keys, address(rec.role), await quotedBuyLimit(ok, state.assetId, state.buyAtomic))
    const headers = link ? { [LINK_HEADER]: JSON.stringify(await linkStatement('A', keys)) } : {}
    const placed = await postOp('/api/order', o.op, headers)
    if (placed.status >= 400) throw new Error(`${name}: ${brief(placed)}`)
    Object.assign(rec, { rho: hex(o.rho), orderId: placed.data.orderId, payTo: placed.data.payTo, amount: String(state.buyAtomic), key: pubHex(keys), linked: link })
    save()
  }
  if (afterPlace && !rec.afterPlaceDone) {
    await afterPlace(rec, keys, name)
    rec.afterPlaceDone = true
    save()
  }
  if (!rec.depositTxid) {
    rec.depositTxid = await pay(rec.role, rec.payTo, BigInt(rec.amount), `${name} deposit`)
    save()
  }
  const o = await waitOrder(rec.orderId, name)
  Object.assign(rec, { status: o.status, units: String(o.unitsFilled ?? 0), spent: String(o.spentAtomic ?? 0), refund: String(o.refundAtomic ?? 0) })
  save()
  check(`${name} (${rec.role}) filled`, o.status === 'filled' && BigInt(rec.units) > 0n, `${o.status}${o.reason ? ` (${o.reason})` : ''}, ${rec.units} units for ${xmr(rec.spent)}, returned ${xmr(rec.refund)}`)
  if (o.status === 'filled' && BigInt(rec.refund) > 0n) await seenAmount(rec.role, `${name} change`, rec.refund)
  rec.checked = true
  save()
  return rec
}

/** An exit that must succeed with a second factor: the code is fresh per attempt (a 409 still spends it). */
async function codedExit(name, payoutRole) {
  const rec = state.orders[name]
  await waitSellable(rec, name)
  const op = await exitOp(keysOfOrder(name), rec, address(payoutRole))
  for (let i = 0; ; i++) {
    const r = await postExit(op, await freshCode())
    if (!(r.status === 409 && /becomes sellable/.test(r.error ?? '')) || i > 60) return r
    await sleep(POLL)
  }
}

const sym = (p) => p + crypto.randomBytes(3).toString('hex').toUpperCase().replace(/\d/g, (d) => 'GHIJKLMNOP'[d]).slice(0, 5)

// ---------------------------------------------------------------- init

function bookEnv() {
  return {
    PORT: new URL(BOOK).port || '5207',
    XMRPAD_NETWORK: 'stagenet',
    XMRPAD_WALLET: 'rpc',
    XMRPAD_WALLET_RPC_URL: '<the rehearsal book wallet-rpc, NOT a live book wallet>',
    XMRPAD_DB: path.join(DIR, 'book.db'),
    XMRPAD_DIRECTORY_DB: path.join(DIR, 'directory.db'),
    XMRPAD_OPERATOR_KEY: OPERATOR_KEY,
    XMRPAD_OPERATOR_TOKEN: '<pick one; pass the same to this tool>',
    XMRPAD_ALLOWLIST_FILE: ALLOWLIST,
    XMRPAD_OWNER_KEYS: pubHex(roleKeys('owner')),
    XMRPAD_MAX_ORDER_ATOMIC: String(CAPS.order),
    XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(CAPS.market),
    XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: String(CAPS.book),
    XMRPAD_CONFIRMATIONS: '10',
    XMRPAD_EXIT_FINALITY: '15',
    XMRPAD_BATCH_PAYOUTS: 'off',
    XMRPAD_TEST_MIN_BUY_ATOMIC: '1000000000',
    XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '2000',
    XMRPAD_ACCOUNTS: 'on',
    XMRPAD_PUBLIC_ORIGIN: ORIGIN,
    XMRPAD_ACCOUNTS_DB: path.join(DIR, 'accounts.db'),
    XMRPAD_MAIL: 'spool',
    XMRPAD_MAIL_SPOOL: SPOOL,
  }
}

function funding() {
  const need = Object.fromEntries(ROLES.map((r) => [r, 0n]))
  for (const [, role] of BUYS) need[role] += BUY + NET_FEE
  return need
}

async function init() {
  state.addresses = {}
  for (const role of ROLES) {
    const w = WALLETS[role]
    state.addresses[role] = (await rpc(role, 'get_address', { account_index: w.account, address_index: [0] })).address
  }
  save()
  if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, randomHex(32) + '\n', { mode: 0o600 })
  // Team keys: the owner, the seed-only user, and account A's note keys (#1, #2, and #3 spare).
  const keys = [pubHex(roleKeys('owner')), pubHex(roleKeys('seedonly')), ...[1, 2, 3].map((i) => pubHex(noteKeys('A', i)))]
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ keys, addresses: TEAM.map((r) => state.addresses[r]) }, null, 2))
  state.teamCounts = { keys: keys.length, addresses: TEAM.length }
  save()
  fs.writeFileSync(path.join(DIR, 'book-env.json'), JSON.stringify(bookEnv(), null, 2))
  console.log(`allowlist written: ${ALLOWLIST} (${keys.length} keys, ${TEAM.length} addresses; the outsider is on neither)`)
  console.log(`account secret: ${SECRET_FILE} (generated once, never printed)`)
  console.log(`state dir ${DIR} (plan v${PLAN_VERSION})`)
  console.log(`market: a curve launched by the owner key, create fee waived, no seed (costs nothing)`)
  console.log(`buys: ${BUYS.map(([n, r]) => `${n} ${r} ${xmr(BUY)}`).join(', ')}`)
  console.log(`left owed at the end of \`run\`: N2 (about ${xmr(BUY)} less fees), until \`sweep\` 24 h later`)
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
  console.log(`  total      ${xmr(Object.values(need).reduce((a, b) => a + b, 0n))} sXMR (create fee waived: owner key; the book's own wallet needs nothing up front)`)
  if (short) console.log('\nsome wallets are short; fund them and wait 10 blocks before `run`.')
  console.log('\nrehearsal book env (PowerShell), a SEPARATE book with its own wallet-rpc and db (not one of the live books):')
  for (const [k, v] of Object.entries(bookEnv())) console.log(`  $env:${k}='${v}'`)
  console.log(`  $env:XMRPAD_ACCOUNT_SECRET=(Get-Content -Raw '${SECRET_FILE}').Trim()`)
  console.log('  node server/index.js')
  console.log(`\nthen, in this tool's shell: $env:XMRPAD_ACCT_DIR='${DIR}'; $env:XMRPAD_BOOK_URL='${BOOK}'; $env:XMRPAD_OPERATOR_TOKEN='<same token>'; node tools/accounts-rehearsal.mjs run`)
}

// ---------------------------------------------------------------- run

const steps = {}

steps.preflight = async () => {
  const h = await ok('/api/health')
  if (!DRY && (h.network !== 'stagenet' || h.simulated)) throw new Error(`refusing: book is ${h.network}, simulated=${h.simulated}`)
  if (!process.env.XMRPAD_OPERATOR_TOKEN) throw new Error('set XMRPAD_OPERATOR_TOKEN: caps and solvency are read from operator health')
  state.fill = Number(h.confirmationsRequired)
  state.sell = Number(h.exitFinalityConfirmations)
  save()
  md(`\n## Accounts + payout protections rehearsal (plan v${PLAN_VERSION}${DRY ? ', DRY RUN on a simulated book' : ''}), started ${stamp()}\n`)
  md(`Account login (key, TOTP, email + password), payout protections (2FA, links, limit, allowlist, freeze) over HTTP with a real wallet. State in ${DIR}. Book ${BOOK}; wallets ${Object.entries(WALLETS).map(([r, w]) => `${r}=:${w.port}/${w.account}`).join(', ')}.\n`)
  md('### 1. Preflight')
  const s = h.safety ?? {}
  const caps = s.caps ?? {}
  const pub = await (await fetch(`${BOOK}/api/health`, { signal: AbortSignal.timeout(60_000) })).json().catch(() => ({}))
  check('accounts enabled in public health', pub.data?.accounts?.enabled === true, `public health accounts ${JSON.stringify(pub.data?.accounts ?? null)}`)
  check('confirmations 10 to fill, 15 to sell; payouts not batched', state.fill === 10 && state.sell === 15 && h.payouts?.batching?.enabled === false, `fill ${state.fill}, sell ${state.sell}, batching ${JSON.stringify(h.payouts?.batching ?? null)}`)
  check(
    'caps: order 0.005, market 0.13, book 0.14',
    String(caps.maxOrderAtomic) === String(CAPS.order) && String(caps.maxMarketLiabilitiesAtomic) === String(CAPS.market) && String(caps.maxBookLiabilitiesAtomic) === String(CAPS.book),
    `order ${caps.maxOrderAtomic}, market ${caps.maxMarketLiabilitiesAtomic}, book ${caps.maxBookLiabilitiesAtomic}`,
  )
  check('team allowlist on with the rehearsal keys and addresses', s.allowlist?.enabled === true && Number(s.allowlist.keys) === state.teamCounts.keys && Number(s.allowlist.addresses) === state.teamCounts.addresses, JSON.stringify({ enabled: s.allowlist?.enabled, keys: s.allowlist?.keys, addresses: s.allowlist?.addresses }))
  const policy = await call('/api/security/policy')
  state.network = policy.data?.network
  save()
  check('security routes alive: policy', policy.status === 200 && policy.data.enabled === true && policy.data.header === SECOND_FACTOR_HEADER && policy.data.delays.addressDelayMs === 48 * HOUR && policy.data.delays.weakenDelayMs === 24 * HOUR, `${policy.status}, network ${state.network}, delays ${JSON.stringify(policy.data?.delays ?? {})}`)
  const probe = await accountKeyFromSeed(new Uint8Array(crypto.randomBytes(32)))
  const st = await postJson('/api/security/state', (await signSecurityRequest({ network: state.network, account: probe, action: 'state' })).body)
  check('security routes alive: a signed state request for an unknown key', st.status === 200 && st.data.state.protected === false && st.data.state.links.length === 0, brief(st))
  const unsigned = await postJson('/api/security/change', { accountPk: probe.publicKeyHex, action: 'freeze', nonce: randomHex(16), params: {}, signature: '0'.repeat(128) })
  check('a security change with a forged signature is refused', unsigned.status === 403, brief(unsigned))
  const minBuy = BigInt(h.minBuy?.atomic ?? 0)
  state.buyAtomic = String(BUY > minBuy ? BUY : minBuy)
  save()
  check('each buy is within the per-order cap and at or above the minimum buy', BigInt(state.buyAtomic) <= CAPS.order && BigInt(state.buyAtomic) >= minBuy, `buy ${xmr(state.buyAtomic)}, min ${xmr(minBuy)} (${h.minBuy?.basis ?? '?'}), exit fee ${xmr(h.exitFee?.atomic)}`)
}

steps.market = async () => {
  md('\n### 1b. Market: a curve launched by the owner key, fee waived')
  if (!state.assetId) {
    const h = await ok('/api/health')
    const owner = roleKeys('owner')
    const name = 'Accounts Rehearsal'
    const symbol = sym('ACR')
    const body = {
      name,
      symbol,
      modes: { venue: 'curve' },
      identity: { creator: { pubkey: pubHex(owner) } },
      fees: { totalBuyBps: Number(P_BPS + C_BPS), splits: { creator: 10_000 } },
      feeWaiverSig: crypto.sign(null, waiverMessage({ networkByte: h.networkByte, symbol, name }), owner.priv).toString('hex'),
    }
    const outsider = await postJson('/api/market', { ...body, symbol: sym('OUT'), identity: { creator: { pubkey: pubHex(roleKeys('outsider')) } }, feeWaiverSig: undefined })
    check('outsider: creating a market with the outsider key is refused', outsider.status === 403, brief(outsider))
    const created = await postJson('/api/market', body)
    if (created.status >= 400) throw new Error(`market: ${brief(created)}`)
    Object.assign(state, { assetId: created.data.assetId, symbol: created.data.symbol })
    save()
    check('create fee waived for the owner key, nothing due', created.data.feeWaived === true && BigInt(created.data.dueAtomic) === 0n, `feeWaived ${created.data.feeWaived}, due ${xmr(created.data.dueAtomic)}, asset ${state.assetId}`)
  }
  for (let i = 0; ; i++) {
    const t = await ok(`/api/token?asset=${state.assetId}`)
    if (t.status === 'active') break
    if (i > 240) throw new Error(`market still ${t.status}`)
    await sleep(POLL)
  }
  check('the market is live', true, `${state.symbol} ${state.assetId}`)
  const out = await postOp('/api/order', orderOp(roleKeys('outsider'), address('outsider')).op)
  check('outsider: an order signed by the outsider key is refused by the team allowlist', out.status === 403 && /team-only/.test(out.error ?? ''), brief(out))
}

steps.seedOnly = async () => {
  md('\n### 1c. A seed-only user (no account) is unchanged')
  const rec = await buy('S1')
  const keys = roleKeys('seedonly')
  if (!rec.exit) {
    const op = await exitOp(keys, rec, address('seedonly'))
    let r
    for (let i = 0; i < 240; i++) {
      r = await postExit(op)
      if (!(r.status === 409 && /becomes sellable/.test(r.error ?? ''))) break
      await sleep(POLL)
    }
    rec.exit = { http: r.status, error: r.error, ...(r.data ?? {}) }
    save()
  }
  check('seed-only exit with no second factor and no header is accepted', rec.exit.http === 200, `${rec.exit.http} ${rec.exit.error ?? `${rec.exit.status}, paid ${xmr(rec.exit.payoutAtomic)}`}`)
  if (rec.exit.http === 200 && !rec.exitSeen) {
    await seenPayout('seedonly', rec.exit, 'S1 exit')
    rec.exitSeen = true
    save()
  }
  const st = await securityState({ key: keys })
  check('the seed-only key has no protections and no links', st.protected === false && st.links.length === 0, `protected ${st.protected}, links ${st.links.length}`)
}

steps.account = async () => {
  md('\n### 2. Account A: key login, TOTP, recovery codes, protections on, anti-phishing, email')
  const account = await accountOf('A')
  state.accountPk = account.publicKeyHex
  save()
  if (!state.loggedIn) {
    const r = await keyLogin('A')
    check('key login creates the account (seed / key method)', r.status === 200 && r.data.created === true && r.data.accountPk === account.publicKeyHex && Boolean(sessions.A?.cookie), `${brief(r)}, created ${r.data?.created}, session ${r.data?.session?.method}`)
    state.loggedIn = true
    save()
  }
  await ensureSession('A')
  if (!state.totp) {
    const s = await acct('A', 'POST', '/api/account/totp/setup', {})
    if (s.status !== 200) throw new Error(`totp setup: ${brief(s)}`)
    state.totp = { secret: s.data.secret }
    save()
    const step = stepNow()
    const r = await acct('A', 'POST', '/api/account/totp/enable', { code: totpAt(s.data.secret, step) })
    state.totpLastStep = Math.max(state.totpLastStep, step)
    state.recoveryCodes = r.data?.recoveryCodes ?? []
    save()
    check('TOTP enabled with a code the tool computed from the enrolled secret', r.status === 200 && r.data.enabled === true, brief(r))
    check('ten recovery codes received once', state.recoveryCodes.length === 10 && state.recoveryCodes.every((c) => /^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}$/.test(c)), `${state.recoveryCodes.length} codes (kept in state.json, never logged)`)
  }
  const me = await acct('A', 'GET', '/api/account/me')
  check('GET me: TOTP on, second factor on, 10 recovery codes left', me.status === 200 && me.data.totp === true && me.data.secondFactor === true && me.data.recoveryCodesLeft === 10, `totp ${me.data?.totp}, secondFactor ${me.data?.secondFactor}, codes ${me.data?.recoveryCodesLeft}`)

  if (!state.twoFa) {
    const none = await security('A', 'enable-2fa')
    check('second factor on payouts: enabling without a code is refused', none.status === 403, brief(none))
    const on = await security('A', 'enable-2fa', {}, await freshCode())
    check('second factor on payouts enabled with a TOTP code', on.status === 200 && on.data.state.secondFactor === true, brief(on))
    state.twoFa = true
    save()
  }
  if (!state.linkedRoles) {
    const linked = []
    for (const [role, k] of [['creator', creatorKeys('A')], ['referrer', referrerKeys('A')], ['nft', nftKeys('A')]]) {
      const r = await postJson('/api/security/link', await linkStatement('A', k))
      linked.push(`${role} ${r.status}`)
    }
    const st = await securityState('A')
    check('protections on: the creator, referrer and NFT keys linked to the account', linked.every((l) => l.endsWith('200')) && st.links.length === 3, `${linked.join(', ')}; state lists ${st.links.length} links`)
    state.linkedRoles = true
    save()
  }
  if (!state.email) {
    state.email = { address: `acct-rehearsal-${randomHex(4)}@example.com`, password: `rehearsal ${randomHex(8)} horse battery`, salt: newSalt() }
    save()
  }
  if (!state.email.setup) {
    const keys = await deriveLoginKeys(state.email.password, state.email.salt, KDF)
    const wrappedKey = await wrapSecret(keys.wrapKey, new Uint8Array(seedOf('A')), wrapContext.password(account.publicKeyHex))
    const ch = await acct('A', 'POST', '/api/account/key/challenge', { purpose: 'wrap' })
    const keyProof = await signAccountProof(account.privateKey, 'wrap', ch.data.challenge)
    const r = await acct('A', 'POST', '/api/account/email/setup', { email: state.email.address, salt: state.email.salt, kdf: KDF, verifier: keys.verifier, wrappedKey, keyProof, secondFactor: { totp: await freshCode() } })
    check('email + password sign-in added (seed wrapped in the client, key proof, TOTP step-up)', r.status === 200, brief(r))
    state.email.setup = true
    save()
  }
  if (!state.email.verified) {
    const mail = await waitMail((m) => /#verify-email=/.test(m.text), 'the confirmation mail')
    const token = /#verify-email=([A-Za-z0-9_-]{43})/.exec(mail.text)[1]
    const v = await acct('A', 'POST', '/api/account/email/verify', { token })
    check('email confirmed with the link from the spooled mail', v.status === 200 && v.data.verified === true, `${brief(v)} (mail ${mail.file})`)
    state.email.verified = true
    save()
  }
  if (!state.antiPhishing) {
    state.antiPhishing = `acr-${randomHex(4)}`
    save()
    const none = await acct('A', 'POST', '/api/account/anti-phishing', { code: state.antiPhishing })
    check('setting the anti-phishing code without a second factor is refused', none.status === 403 && none.body?.secondFactorRequired === true, brief(none))
    const r = await acct('A', 'POST', '/api/account/anti-phishing', { code: state.antiPhishing, secondFactor: { totp: await freshCode() } })
    check('anti-phishing code set with a TOTP step-up', r.status === 200 && r.data.set === true, brief(r))
  }
  const alerts = await acct('A', 'GET', '/api/account/alerts?limit=50')
  const kinds = (alerts.data ?? []).map((a) => `${a.kind}:${a.details?.change ?? a.details?.action ?? ''}`)
  check('in-app alert recorded for the anti-phishing change', alerts.status === 200 && kinds.some((k) => k === 'security-change:anti-phishing code set'), kinds.slice(0, 8).join(', '))
  const mail = await waitMail((m) => /anti-phishing code set/.test(m.text), 'the anti-phishing alert mail')
  check('the alert mail is spooled and carries the anti-phishing code', mail.text.includes(`Your anti-phishing code: ${state.antiPhishing}`), `${mail.file}: "${mail.subject}"`)
  // Email + password + TOTP sign-in: the seed comes back from the wrapped blob.
  if (!state.emailLogin) {
    const params = await acct('A', 'POST', '/api/account/login/params', { email: state.email.address })
    const keys = await deriveLoginKeys(state.email.password, params.data.salt, params.data.kdf)
    const noCode = await acct('A', 'POST', '/api/account/login/password', { email: state.email.address, verifier: keys.verifier })
    const wrongPw = await acct('A', 'POST', '/api/account/login/password', { email: state.email.address, verifier: randomHex(32), totp: '000000' })
    check('email sign-in without the TOTP code, or with a wrong password, is refused', noCode.status === 400 && wrongPw.status === 401, `${brief(noCode)}; ${brief(wrongPw)}`)
    const r = await acct('A', 'POST', '/api/account/login/password', { email: state.email.address, verifier: keys.verifier, totp: await freshCode() })
    let seedOk = false
    if (r.status === 200) seedOk = Buffer.from(await unwrapSecret(keys.wrapKey, r.data.wrappedKey, wrapContext.password(account.publicKeyHex))).equals(seedOf('A'))
    check('email + password + TOTP sign-in returns the wrapped seed, and it unwraps to the seed', r.status === 200 && r.data.session?.method === 'password' && seedOk, `${brief(r)}, method ${r.data?.session?.method}, seed matches ${seedOk}`)
    state.emailLogin = true
    save()
  }
}

/** The newest spooled mail to account A's address that matches. */
async function waitMail(match, what) {
  for (let i = 0; i < 120; i++) {
    const files = fs.existsSync(SPOOL) ? fs.readdirSync(SPOOL).filter((f) => f.endsWith('.eml')).sort() : []
    for (const f of files.reverse()) {
      const text = fs.readFileSync(path.join(SPOOL, f), 'utf8').replace(/\r\n/g, '\n')
      if (!text.includes(`To: <${state.email.address}>`)) continue
      const m = { file: f, text, subject: /^Subject: (.*)$/m.exec(text)?.[1] ?? '' }
      if (match(m)) return m
    }
    await sleep(Math.min(POLL, 2000))
  }
  throw new Error(`${what} never reached ${SPOOL} (is the book's XMRPAD_MAIL_SPOOL this dir?)`)
}

steps.birth = async () => {
  md('\n### 3. Buys with a birth link: gated from birth')
  const n1 = noteKeys('A', 1)
  if (!state.badLink) {
    const bad = await postOp('/api/order', orderOp(n1, address('holder')).op, { [LINK_HEADER]: JSON.stringify(await linkStatement('A', noteKeys('A', 3))) })
    check('a birth link naming another key refuses the order', bad.status === 400, brief(bad))
    state.badLink = true
    save()
  }
  // Before the deposit is even paid, the new key is under the account and gated.
  const unborn = async (rec, keys, name) => {
    const st = await securityState('A')
    check(`${name}: the key is linked to account A as soon as the order is accepted, before any payment`, st.links.some((l) => l.key === rec.key), `${st.links.length} links, key ${rec.key.slice(0, 12)}…`)
    const early = await postExit(await exitOp(keys, { ...rec, units: '1' }, address('holder')))
    check(`${name}: an exit for the not-yet-existing note is already refused for want of a second factor`, early.status === 403 && /second factor required/.test(early.error ?? ''), brief(early))
  }
  for (const name of ['N1', 'N2']) await buy(name, { link: true, afterPlace: unborn })
  const st = await securityState('A')
  check('account A now has 5 links: creator, referrer, NFT, N1, N2', st.links.length === 5, `${st.links.length} links`)
}

steps.exits = async () => {
  md('\n### 4. Exits under the second factor')
  const rec = state.orders.N1
  const op = await exitOp(noteKeys('A', 1), rec, address('holder'))
  if (!state.exit4) {
    const none = await postExit(op)
    check('exit without the second factor: 403', none.status === 403 && /second factor required/.test(none.error ?? ''), brief(none))
    // A code spent on another signed request (re-enabling 2FA, harmless) is bound to it.
    const spent = await freshCode()
    const other = await security('A', 'enable-2fa', {}, spent)
    if (other.status !== 200) throw new Error(`enable-2fa with a fresh code: ${brief(other)}`)
    const reused = await postExit(op, spent)
    check('exit with a code already bound to a different request: 403', reused.status === 403 && /already used for a different request/.test(reused.error ?? ''), brief(reused))
    const good = await codedExit('N1', 'holder')
    state.exit4 = { http: good.status, error: good.error, ...(good.data ?? {}) }
    state.exit4Code = state.totpLastStep
    save()
    check('exit with the right, fresh code: accepted', good.status === 200, `${brief(good)}${good.data ? `, ${good.data.status}, paid ${xmr(good.data.payoutAtomic)}` : ''}`)
  }
  if (state.exit4.http === 200 && !state.exit4Seen) {
    await seenPayout('holder', state.exit4, 'N1 exit')
    state.exit4Seen = true
    save()
  }
  if (!state.exit4Again) {
    const n2 = state.orders.N2
    const again = await postExit(await exitOp(noteKeys('A', 2), n2, address('holder')), totpAt(state.totp.secret, state.exit4Code))
    check('the same code on another exit (N2): 403', again.status === 403, brief(again))
    state.exit4Again = true
    save()
  }
}

steps.limit = async () => {
  md('\n### 5. Daily limit (run before the allowlist: the allowlist would refuse first)')
  const n2 = state.orders.N2
  await waitSellable(n2, 'N2')
  const q = await ok(`/api/quote?asset=${state.assetId}&side=sell&units=${n2.units}`)
  const payout = BigInt(q.payoutAtomic)
  const low = payout / 2n
  if (!state.limit) {
    const set = await security('A', 'limit-set', { atomic: String(low) }, await freshCode())
    check(`limit set to ${xmr(low)} (below N2's ${xmr(payout)}): first limit, instant`, set.status === 200 && set.data.applied === true && set.data.state.limit.atomic === String(low), brief(set))
    const op = await exitOp(noteKeys('A', 2), n2, address('holder'))
    let r
    for (let i = 0; i < 60; i++) {
      r = await postExit(op, await freshCode())
      if (!(r.status === 409 && /becomes sellable/.test(r.error ?? ''))) break
      await sleep(POLL)
    }
    check('exit over the daily limit: refused', r.status === 403 && /daily withdrawal limit/.test(r.error ?? ''), brief(r))
    const notes = await ok(`/api/notes?owner=${n2.key}`)
    check('N2 is still unspent after the refusal', notes.some((n) => n.rho === n2.rho && !n.spent), `${notes.length} note(s)`)
    const raise = await security('A', 'limit-set', { atomic: String(payout * 10n) }, await freshCode())
    const p = raise.data?.state?.pending?.find((c) => c.action === 'limit-raise')
    check('a raise is pending 24 h', raise.status === 200 && raise.data.pending === true && p && Math.abs(p.remainingMs - 24 * HOUR) < 10 * MIN && raise.data.state.limit.atomic === String(low), `${brief(raise)}, remaining ${p ? (p.remainingMs / HOUR).toFixed(2) : '?'} h, limit still ${raise.data?.state?.limit?.atomic}`)
    const lower = await security('A', 'limit-set', { atomic: String(payout / 4n) }, await freshCode())
    check(
      'lowering is instant and drops the pending raise',
      lower.status === 200 && lower.data.applied === true && lower.data.state.limit.atomic === String(payout / 4n) && !lower.data.state.pending.some((c) => c.action === 'limit-raise'),
      `${brief(lower)}, limit ${lower.data?.state?.limit?.atomic}, pending ${JSON.stringify(lower.data?.state?.pending?.map((c) => c.action) ?? [])}`,
    )
    state.limit = { low: String(payout / 4n) }
    save()
  }
}

steps.allowlist = async () => {
  md('\n### 6. Address allowlist: a new address waits 48 h')
  const n2 = state.orders.N2
  if (!state.allowlist) {
    const on = await security('A', 'allowlist-on', {}, await freshCode())
    check('allowlist turned on (instant)', on.status === 200 && on.data.state.allowlist.enabled === true, brief(on))
    const add = await security('A', 'address-add', { address: address('listed') }, await freshCode())
    const entry = add.data?.state?.allowlist?.entries?.find((e) => e.id === add.data.addressId)
    check('a new address is listed pending, with a 48 h countdown', add.status === 200 && entry?.status === 'pending' && Math.abs(entry.remainingMs - 48 * HOUR) < 10 * MIN, `${brief(add)}, ${entry?.address} ${entry?.status}, ${entry ? (entry.remainingMs / HOUR).toFixed(2) : '?'} h left`)
    // A valid code rides along: the allowlist refuses before the code is checked, so it is not spent.
    const code = await freshCode()
    const pending = await postExit(await exitOp(noteKeys('A', 2), n2, address('listed')), code)
    check('exit to the pending address: refused while it waits', pending.status === 403 && /allowlist/.test(pending.error ?? ''), brief(pending))
    const other = await postExit(await exitOp(noteKeys('A', 2), n2, address('other')), code)
    check('exit to a team address not on the account allowlist: refused', other.status === 403 && /allowlist/.test(other.error ?? ''), brief(other))
    const rm = await security('A', 'address-remove', { id: add.data.addressId })
    check('the pending address is cancelled at once with the account key alone', rm.status === 200 && rm.data.state.allowlist.entries.length === 0, brief(rm))
    state.allowlist = true
    save()
  }
}

steps.freeze = async () => {
  md('\n### 7. Freeze by the account key alone')
  const n2 = state.orders.N2
  if (!state.freeze) {
    const fr = await security('A', 'freeze')
    check('freeze with no second factor: applied', fr.status === 200 && fr.data.state.frozen === true, brief(fr))
    const withCode = await postExit(await exitOp(noteKeys('A', 2), n2, address('holder')), await freshCode())
    check('every payout refused while frozen, even with a valid code', withCode.status === 403 && /frozen/.test(withCode.error ?? ''), brief(withCode))
    const un0 = await security('A', 'unfreeze')
    check('unfreeze without the second factor: refused', un0.status === 403, brief(un0))
    const rc = state.recoveryCodes[0]
    const un = await security('A', 'unfreeze', {}, rc)
    const p = un.data?.state?.pending?.find((c) => c.action === 'unfreeze')
    check('unfreeze with a recovery code as second factor: pending 24 h, still frozen', un.status === 200 && un.data.pending === true && un.data.state.frozen === true && p && Math.abs(p.remainingMs - 24 * HOUR) < 10 * MIN, `${brief(un)}, ${p ? (p.remainingMs / HOUR).toFixed(2) : '?'} h left`)
    const cancel = await security('A', 'cancel-change', { id: un.data?.changeId ?? '' })
    check('the pending unfreeze is cancelled with the account key alone', cancel.status === 200 && cancel.data.state.frozen === true && !cancel.data.state.pending.some((c) => c.action === 'unfreeze'), brief(cancel))
    state.recoveryCodes = state.recoveryCodes.slice(1)
    state.freeze = true
    save()
  }
  const me = await ensureSession('A')
  check('recovery codes left: 9 (one spent on the unfreeze request)', me.data?.recoveryCodesLeft === 9, `left ${me.data?.recoveryCodesLeft}`)
  const alerts = await acct('A', 'GET', '/api/account/alerts?limit=100')
  const kinds = new Set((alerts.data ?? []).map((a) => a.kind))
  check('protection events alerted through part A (withdrawal, change requested/cancelled, recovery code used)', ['withdrawal-requested', 'change-requested', 'change-cancelled', 'recovery-code-used'].every((k) => kinds.has(k)), [...kinds].join(', '))
}

steps.outsider = async () => {
  md('\n### 8. Outsider: refused by the team allowlist throughout')
  const login = await keyLogin('O')
  check('the outsider can make an account (sign-in is not team-gated)', login.status === 200, brief(login))
  const k = noteKeys('O', 1)
  const linked = await postOp('/api/order', orderOp(k, address('outsider')).op, { [LINK_HEADER]: JSON.stringify(await linkStatement('O', k)) })
  check('an outsider order, birth-linked to its own account, is refused by the team allowlist', linked.status === 403 && /team-only/.test(linked.error ?? ''), brief(linked))
  const toOutsider = await postOp('/api/order', orderOp(noteKeys('A', 3), address('outsider')).op)
  check('a team order refunding to the outsider address is refused', toOutsider.status === 403 && /team-only/.test(toOutsider.error ?? ''), brief(toOutsider))
  const plain = await postOp('/api/order', orderOp(roleKeys('outsider'), address('outsider')).op)
  check('the outsider key is still refused at the end', plain.status === 403 && /team-only/.test(plain.error ?? ''), brief(plain))
}

steps.end = async () => {
  md('\n### 9. End: what account A is owed, liabilities, reserve proof')
  const n1 = state.orders.N1
  const n2 = state.orders.N2
  const a1 = await ok(`/api/notes?owner=${n1.key}`)
  const a2 = await ok(`/api/notes?owner=${n2.key}`)
  const s1 = await ok(`/api/notes?owner=${state.orders.S1.key}`)
  const open = [...a1, ...a2].filter((n) => !n.spent)
  const q = await ok(`/api/quote?asset=${state.assetId}&side=sell&units=${n2.units}`)
  state.leftOwed = { note: 'N2', rho: n2.rho, units: n2.units, grossAtomic: String(q.grossAtomic), payoutAtomic: String(q.payoutAtomic) }
  save()
  check(
    'account A is owed exactly one note, the one the tool left (N2); N1 and the seed-only note are spent',
    open.length === 1 && open[0].rho === n2.rho && a1.every((n) => n.spent) && s1.every((n) => n.spent),
    `open ${open.length}: N2 ${n2.units} units, worth ${xmr(q.grossAtomic)} gross / ${xmr(q.payoutAtomic)} paid out at today's price`,
  )
  const st = await securityState('A')
  check('account A: frozen, allowlist on and empty, limit set, no pending change, nothing queued (only N1 counted in the window)', st.frozen && st.allowlist.enabled && st.allowlist.entries.length === 0 && st.limit.atomic === state.limit.low && st.pending.length === 0 && st.limit.usedAtomic === String(state.exit4.payoutAtomic), `used ${st.limit.usedAtomic} (N1 paid ${state.exit4.payoutAtomic}), limit ${st.limit.atomic}, ${st.links.length} links`)
  const h = await ok('/api/health')
  const sol = h.solvency ?? {}
  const creator = await ok(`/api/creator?asset=${state.assetId}`).catch(() => ({}))
  const liab = BigInt(sol.liabilitiesAtomic ?? -1)
  const slack = liab - BigInt(q.grossAtomic) - BigInt(creator.claimableNowAtomic ?? creator.earnedAtomic ?? 0)
  check('liabilities cover N2 and the creator earnings, and little else', liab >= BigInt(q.grossAtomic) && slack >= 0n && slack < 1_000_000_000n, `liabilities ${xmr(liab)}, N2 gross ${xmr(q.grossAtomic)}, creator ${xmr(creator.earnedAtomic ?? 0)}, rest ${xmr(slack)}`)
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
  const proof = await rpc('owner', 'check_reserve_proof', { address: r.address, message: r.message, signature: r.signature })
  const held = BigInt(proof.total) - BigInt(proof.spent)
  check('the reserve proof verifies from an outside wallet and covers every liability', proof.good === true && held >= BigInt(r.liabilitiesAtomic) && BigInt(r.liabilitiesAtomic) >= BigInt(q.grossAtomic), `good=${proof.good}, held ${xmr(held)}, liabilities ${xmr(r.liabilitiesAtomic)}${DRY ? ' (dry run: simulated proof)' : ''}`)
  // Start the 24 h clocks for `sweep`: allowlist off, limit cleared, unfreeze.
  if (!state.sweepRequested) {
    const out = []
    for (const action of ['allowlist-off', 'limit-clear', 'unfreeze']) {
      const x = await security('A', action, {}, await freshCode())
      out.push({ action, status: x.status, effectiveAt: x.data?.effectiveAt ?? 0, error: x.error })
    }
    state.sweepRequested = out
    save()
    check('for the sweep: allowlist-off, limit-clear and unfreeze requested, each pending 24 h', out.every((x) => x.status === 200 && x.effectiveAt > Date.now() + 23 * HOUR), out.map((x) => `${x.action} ${x.status} ${x.effectiveAt ? new Date(x.effectiveAt).toISOString() : x.error}`).join('; '))
  }
  const at = Math.max(...state.sweepRequested.map((x) => x.effectiveAt))
  md(`\n> Left owed to account A: note N2, ${n2.units} units (about ${xmr(q.payoutAtomic)} sXMR at today's price). Run \`node tools/accounts-rehearsal.mjs sweep\` after ${new Date(at).toISOString()} to exit it.`)
}

steps.summary = async () => {
  const passed = state.results.filter((r) => r.pass).length
  const table = [`| step | check | result | evidence |`, `|---|---|---|---|`, ...state.results.map((r) => `| ${r.step} | ${r.check.replace(/\|/g, '/')} | ${r.pass ? 'PASS' : '**FAIL**'} | ${String(r.evidence).replace(/\|/g, '/').slice(0, 160)} |`)]
  md(`\n### Pass/fail\n\n${table.join('\n')}`)
  md(`\n**Accounts rehearsal: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
  fs.writeFileSync(REPORT, `# Accounts rehearsal${DRY ? ' (dry run)' : ''}, ${stamp()}\n\n${table.join('\n')}\n\n**${passed}/${state.results.length} checks passed.**\n`)
  console.log(`report: ${REPORT}`)
}

steps.sweep = async () => {
  md('\n### 10. Sweep: exit the note the run left')
  // The book's clock decides: a change is applied on the first read at or after its time.
  const st = await securityState('A')
  const waiting = st.pending.filter((c) => ['allowlist-off', 'limit-raise', 'unfreeze'].includes(c.action))
  if (waiting.length) {
    console.log(`not yet: ${waiting.map((c) => `${c.action} at ${new Date(c.effectiveAt).toISOString()}`).join(', ')}; run sweep again then`)
    process.exit(3)
  }
  check('after 24 h: unfrozen, allowlist off, no limit', !st.frozen && !st.allowlist.enabled && st.limit.atomic === null, `frozen ${st.frozen}, allowlist ${st.allowlist.enabled}, limit ${st.limit.atomic}`)
  if (!state.sweepExit) {
    const r = await codedExit('N2', 'holder')
    state.sweepExit = { http: r.status, error: r.error, ...(r.data ?? {}) }
    save()
    check('N2 exits with a fresh code', r.status === 200, brief(r))
  }
  if (state.sweepExit.http === 200 && !state.sweepSeen) {
    await seenPayout('holder', state.sweepExit, 'N2 exit (sweep)')
    state.sweepSeen = true
    save()
  }
}

const ORDER = ['preflight', 'market', 'seedOnly', 'account', 'birth', 'exits', 'limit', 'allowlist', 'freeze', 'outsider', 'end', 'summary']

async function drive(order) {
  const h = await ok('/api/health')
  setNetworkByte(h.networkByte)
  if (state.startHeight == null) {
    state.startHeight = (await rpc('owner', 'get_height')).height
    save()
  }
  for (const name of order) {
    if (state.done.includes(name)) continue
    state.current = name
    console.log(`\n=== ${name} ===`)
    try {
      await steps[name]()
    } catch (err) {
      md(`\n> **accounts rehearsal step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
      throw err
    }
    state.done.push(name)
    save()
  }
}

const mode = process.argv[2]
if (mode === 'init') {
  await init()
} else if (mode === 'run') {
  if (!state.addresses) throw new Error('run `node tools/accounts-rehearsal.mjs init` first')
  await drive(ORDER)
} else if (mode === 'sweep') {
  if (!state.done.includes('end')) throw new Error('finish `run` first')
  await drive(['sweep'])
  state.current = 'summary'
  await steps.summary()
} else {
  console.error('usage: node tools/accounts-rehearsal.mjs init|run|sweep')
  process.exit(2)
}
