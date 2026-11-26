// Funded stagenet check of the auto-compound slider on Liquid NFTs
// (docs/auto-compound.md): a holder sets 100%, another NFT's sale pays its
// collector rewards, the book adds them to the holder NFT's backing only once
// that sale is final, signs a receipt, and the liability root, the positions
// read and the reserve proof all carry the new backing; turning the slider
// off afterwards never lowers it, and the next rewards stay claimable.
// Modelled on tools/slippage-check.mjs.
//
//   node tools/autocompound-check.mjs init   resolve the wallets, write the allowlist, print the funding
//                                            needed against the balances, and the book env
//   node tools/autocompound-check.mjs run    drive the check book (resumable)
//
// Resumable: keys, orders, txids and results live in <dir>/state.json. The
// pass/fail table is appended to the log (docs/stagenet-run.md).
//
// Environment:
//   XMRPAD_AC_DIR         default data/ac-check (state, allowlist, operator key, book db).
//                         A dir holding another plan version is refused, never written to.
//   XMRPAD_AC_WALLETS     role=port[:account]; roles t1 t2 t3. Default t1=38084:1,t2=38084:2,t3=38084:3
//   XMRPAD_BOOK_URL       the check book, default http://127.0.0.1:5212
//   XMRPAD_OPERATOR_TOKEN the check book's operator token
//   XMRPAD_AC_LOG         log appended to, default docs/stagenet-run.md
//   XMRPAD_AC_POLL_MS     poll interval, default 20000
//   XMRPAD_AC_DRYRUN=1    accept a simulated book (test/autocompound-check-dryrun.test.mjs only)
//
// Roles: t1 opens the collection (an owner key: create fee waived) and buys
// NFT #2 from t3; t2 mints NFT #1 and sets its slider; t3 mints NFT #2,
// sells it to t1, and at the end buys it back from t1 (the second sale, after
// the slider is off). Pair positions are covered by the sim suite
// (test/autocompound-pair.test.mjs); a funded pair run needs two graduated
// coins and is not in this plan.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  AUTOCOMPOUND_TARGET,
  CHAR_ART_KIND,
  encodeAutocompoundSetBody,
  encodeCharBuyBody,
  encodeCharCollectionBody,
  encodeCharListBody,
  encodeCharMintBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { artHashOf, normaliseArt } from '../server/characters.js'
import { actionBytes } from '../server/opsactions.js'
import { verifyCharacterReceipt } from '../server/receipts.js'

// ---------------------------------------------------------------- plan

const PLAN_VERSION = 1
const DIR = path.resolve(process.env.XMRPAD_AC_DIR ?? 'data/ac-check')
const STATE_FILE = path.join(DIR, 'state.json')
const ALLOWLIST = path.join(DIR, 'allowlist.json')
const OPERATOR_KEY = path.join(DIR, 'operator.key')
const REPORT = path.join(DIR, 'report.md')
const BOOK = (process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5212').replace(/\/+$/, '')
const ORIGIN = new URL(BOOK).origin
const LOG_FILE = path.resolve(process.env.XMRPAD_AC_LOG ?? 'docs/stagenet-run.md')
const POLL = Number(process.env.XMRPAD_AC_POLL_MS ?? 20_000)
const DRY = process.env.XMRPAD_AC_DRYRUN === '1'

const MINT = 1_000_000_000n // 0.001, the minimum character price
const SALE = 2_000_000_000n // 0.002 per resale
const COLLECTOR_BPS = 400n // 4% of a resale (1% platform + 4% = the 5% ceiling), all to the one other NFT
const NET_FEE = 100_000_000n // 0.0001 per send, generous for stagenet
const BUDGET = 8_000_000_000n // the whole check stays under 0.008 sXMR
const CAPS = { order: 5_000_000_000n, market: 130_000_000_000n, book: 140_000_000_000n }

const DEFAULT_WALLETS = 't1=38084:1,t2=38084:2,t3=38084:3'
const ROLES = ['t1', 't2', 't3']
const WALLETS = Object.fromEntries(
  (process.env.XMRPAD_AC_WALLETS || DEFAULT_WALLETS)
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const [role, where] = pair.split('=').map((s) => s.trim())
      const [port, account = '0'] = where.split(':')
      return [role, { port: Number(port), account: Number(account) }]
    }),
)
for (const r of ROLES) if (!WALLETS[r]) throw new Error(`XMRPAD_AC_WALLETS has no entry for ${r}`)

const MIN = 60_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(6)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'
const big = (v) => BigInt(v ?? 0)

// ---------------------------------------------------------------- state + log

const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { planVersion: PLAN_VERSION, done: [], keys: {}, orders: {}, results: [] }
if (state.planVersion !== PLAN_VERSION) {
  throw new Error(`refusing ${DIR}: it holds an auto-compound check from plan version ${state.planVersion}, not ${PLAN_VERSION}. Start a fresh one, e.g. XMRPAD_AC_DIR=data/ac-check-2.`)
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
async function call(p, init = {}) {
  for (let i = 0; ; i++) {
    try {
      const token = process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}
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
      md(`- \`${label}\` (${role}): [${t.tx_hash}](https://stagenet.xmrchain.net/tx/${t.tx_hash}) — ${xmr(atomic)} sXMR, network fee ${xmr(t.fee)}`)
      return t.tx_hash
    } catch (err) {
      if (!/unlocked|not enough/i.test(err.message) || i > 90) throw err
      console.log(`  ${label}: waiting for unlocked funds in ${role}`)
      await sleep(MIN)
    }
  }
}

const height = async () => Number((await ok('/api/health')).wallet.height)
const expiry = async (n = 600) => BigInt((await height()) + n)
const rand32 = () => crypto.randomBytes(32)

const SETTLING = ['awaiting_payment', 'confirming', 'pending']
/** Place a character order once (the op from `build`), pay it once, wait until it settles. */
async function order(name, role, build, amount) {
  const rec = (state.orders[name] ??= { role })
  if (!rec.orderId) {
    const placed = await postOp(rec.kind === 'buy' ? '/api/character/buy' : '/api/character/mint', await build())
    if (placed.status >= 400) throw new Error(`${name}: ${brief(placed)}`)
    Object.assign(rec, { orderId: placed.data.orderId, payTo: placed.data.payTo, amount: String(amount) })
    save()
  }
  if (!rec.txid) {
    rec.txid = await pay(role, rec.payTo, amount, `${name} deposit`)
    save()
  }
  const start = Date.now()
  let last = ''
  for (;;) {
    const o = await ok(`/api/character/order/${rec.orderId}`)
    const line = `${o.status}`
    if (line !== last) console.log(`  ${name}: ${line}`)
    last = line
    if (!SETTLING.includes(o.status)) {
      Object.assign(rec, { status: o.status, characterId: o.characterId ?? '', reason: o.reason ?? '' })
      save()
      return rec
    }
    if (Date.now() - start > 120 * MIN) throw new Error(`${name}: still ${o.status}`)
    await sleep(POLL)
  }
}

const mintOp = (role) => async () => {
  const k = keysFor(role)
  return signOp(encodeCharMintBody({ buyerPk: k.pub, collectionId: unhex(state.collectionId), nonce: rand32(), maxPrice: MINT, notAfterHeight: await expiry(), refundTo: address(role) }), k.priv)
}
const buyOp = (role, listingId, price) => async () => {
  const k = keysFor(role)
  return signOp(encodeCharBuyBody({ buyerPk: k.pub, listingId: unhex(listingId), nonce: rand32(), maxPrice: price, notAfterHeight: await expiry(), refundTo: address(role) }), k.priv)
}
async function listFor(name, role, characterId, price) {
  const rec = (state.orders[`${name}-list`] ??= {})
  if (rec.listingId) return rec.listingId
  const k = keysFor(role)
  let r
  for (let i = 0; ; i++) {
    r = await postOp('/api/character/list', signOp(encodeCharListBody({ ownerPk: k.pub, characterId: unhex(characterId), nonce: rand32(), price, notAfterHeight: await expiry(), payoutTo: address(role) }), k.priv))
    // A character bought with a deposit not yet final cannot be listed; wait it out.
    if (!(r.status === 409 && /not yet final/.test(r.error ?? '')) || i > 2000) break
    if (i % 10 === 0) console.log(`  ${name}: waiting for the deposit behind the NFT to be final`)
    await sleep(POLL)
  }
  if (r.status >= 400) throw new Error(`${name} listing: ${brief(r)}`)
  rec.listingId = r.data.listingId
  save()
  return rec.listingId
}
async function setSlider(role, characterId, pct, nonce = rand32()) {
  const k = keysFor(role)
  const op = signOp(encodeAutocompoundSetBody({ ownerPk: k.pub, targetKind: AUTOCOMPOUND_TARGET.NFT, target: unhex(characterId), pct, nonce, notAfterHeight: await expiry(100) }), k.priv)
  return { op, r: await postOp('/api/autocompound/set', op) }
}
const nft = (id) => ok(`/api/character/${id}`)
const acOf = (role) => ok(`/api/autocompound?owner=${pubHex(role)}`)
const claimableOf = async (role) => {
  const h = await ok(`/api/characters?owner=${pubHex(role)}`)
  return big(h.collectorRewards.find((r) => r.collectionId === state.collectionId)?.claimableAtomic)
}

// ---------------------------------------------------------------- init

function bookEnv() {
  return {
    PORT: new URL(BOOK).port || '5212',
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
    XMRPAD_BACKED_CHARACTERS: 'on',
    XMRPAD_PAIR_POOLS: 'off',
  }
}

/** Mint each; t3 also buys #2 back at the end, t1 buys #2 once. */
function funding() {
  return { t1: SALE + NET_FEE, t2: MINT + NET_FEE, t3: MINT + SALE + 2n * NET_FEE }
}

async function init() {
  state.addresses = {}
  for (const role of ROLES) {
    const w = WALLETS[role]
    state.addresses[role] = (await rpc(role, 'get_address', { account_index: w.account, address_index: [0] })).address
  }
  save()
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ keys: ROLES.map(pubHex), addresses: ROLES.map(address) }, null, 2))
  fs.writeFileSync(path.join(DIR, 'book-env.json'), JSON.stringify(bookEnv(), null, 2))
  console.log(`allowlist written: ${ALLOWLIST} (${ROLES.length} keys and addresses)`)
  console.log(`state dir ${DIR} (plan v${PLAN_VERSION})`)
  console.log(`collection: opened by t1 (an owner key, create fee waived), mint ${xmr(MINT)}, collector rewards ${COLLECTOR_BPS} bps, backing 50%`)
  console.log(`orders: t2 mints #1, t3 mints #2; t3 sells #2 to t1 at ${xmr(SALE)} (pays #1's rewards, compounded), t1 sells it back to t3 (after the slider is off)`)
  console.log('\nfunding needed (unlocked) vs what each wallet holds:')
  const need = funding()
  let short = false
  for (const role of ROLES) {
    const w = WALLETS[role]
    const b = await rpc(role, 'get_balance', { account_index: w.account }).catch((e) => ({ error: e.message }))
    const have = b.error ? null : BigInt(b.unlocked_balance)
    const lacking = have !== null && have < need[role]
    short ||= lacking
    console.log(`  ${role.padEnd(4)} :${w.port} acct ${w.account}  needs ${xmr(need[role])}  unlocked ${have === null ? `? (${b.error})` : xmr(have)}${lacking ? '  << SHORT' : ''}`)
  }
  const total = Object.values(need).reduce((a, b) => a + b, 0n)
  console.log(`  total ${xmr(total)} sXMR (budget ${xmr(BUDGET)}; sale proceeds come back to the sellers less the network fee)`)
  if (total > BUDGET) throw new Error(`funding ${xmr(total)} is over the ${xmr(BUDGET)} budget`)
  if (short) console.log('\nsome wallets are short; fund them and wait 10 blocks before `run`.')
  console.log('\ncheck book env (PowerShell), a SEPARATE book with its own wallet-rpc and db (not one of the live books):')
  for (const [k, v] of Object.entries(bookEnv())) console.log(`  $env:${k}='${v}'`)
  console.log('  node server/index.js')
  console.log(`\nthen, in this tool's shell: $env:XMRPAD_AC_DIR='${DIR}'; $env:XMRPAD_BOOK_URL='${BOOK}'; $env:XMRPAD_OPERATOR_TOKEN='<same token>'; node tools/autocompound-check.mjs run`)
}

// ---------------------------------------------------------------- run

const steps = {}

steps.preflight = async () => {
  const h = await ok('/api/health')
  if (!DRY && (h.network !== 'stagenet' || h.simulated)) throw new Error(`refusing: book is ${h.network}, simulated=${h.simulated}`)
  if (!process.env.XMRPAD_OPERATOR_TOKEN) throw new Error('set XMRPAD_OPERATOR_TOKEN: caps and solvency are read from operator health')
  md(`\n## Auto-compound check (plan v${PLAN_VERSION}${DRY ? ', DRY RUN on a simulated book' : ''}), started ${stamp()}\n`)
  md(`Liquid NFT auto-compound on a guarded book. State in ${DIR}. Book ${BOOK}; wallets ${Object.entries(WALLETS).map(([r, w]) => `${r}=:${w.port}/${w.account}`).join(', ')}.\n`)
  md('### 1. The guarded book')
  const rules = (await call('/api/rules')).data ?? {}
  check('Liquid NFTs on in the signed rules; confirmations 10 / 15', rules.active?.rules?.characters?.mode === 'on' && Number(h.confirmationsRequired) === 10 && Number(h.exitFinalityConfirmations) === 15, `characters ${rules.active?.rules?.characters?.mode}, fill ${h.confirmationsRequired}, sell ${h.exitFinalityConfirmations}`)
  const route = await call(`/api/autocompound?owner=${pubHex('t2')}`)
  check('the auto-compound routes are served', route.status === 200, brief(route))
}

steps.collection = async () => {
  md('\n### 2. A collection opened by the owner key, fee waived')
  // Shared character art was removed: the collection's art is a 1x1 PNG
  // upload, approved below with the check book's operator key.
  const art = { kind: 'upload' }
  const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  if (!state.collectionId) {
    const descriptor = normaliseArt(art, imageBase64).descriptor
    const k = keysFor('t1')
    const op = signOp(
      encodeCharCollectionBody({
        creatorPk: k.pub,
        nonce: rand32(),
        artHash: unhex(artHashOf(descriptor)),
        mintPrice: MINT,
        supply: 5n,
        royaltyBps: 0n,
        collectorBps: COLLECTOR_BPS,
        backingBps: 5000n,
        notAfterHeight: await expiry(),
        artKind: CHAR_ART_KIND.UPLOAD,
        name: 'AC check',
        refundTo: address('t1'),
      }),
      k.priv,
    )
    const r = await postJson('/api/collection/create', { op: hex(op), art, imageBase64 })
    if (r.status >= 400) throw new Error(`collection: ${brief(r)}`)
    state.collectionId = r.data.collectionId
    save()
    check('create fee waived for the owner key', r.data.feeWaived === true, `collection ${state.collectionId}, fee ${xmr(r.data.feeAtomic)}`)
  }
  if (!state.artApproved) {
    const action = { action: 'char-art-approve', assetId: state.collectionId, reason: 'AC check art, uploaded by the owner key', expiresMs: Date.now() + 10 * 60_000 }
    const operator = privateKeyFromSeed(unhex(fs.readFileSync(OPERATOR_KEY, 'utf8').trim()))
    const signatureHex = crypto.sign(null, actionBytes(action), operator).toString('hex')
    const a = await postJson('/api/ops/action', { ...action, signatureHex })
    if (a.status >= 400) throw new Error(`art approval: ${brief(a)}`)
    state.artApproved = true
    save()
    check('the uploaded art is approved by the operator key', a.data?.artStatus === 'approved', brief(a))
  }
}

steps.mints = async () => {
  md('\n### 3. Two mints: #1 for t2 (the holder), #2 for t3')
  const a = await order('mint1', 't2', mintOp('t2'), MINT)
  const b = await order('mint2', 't3', mintOp('t3'), MINT)
  check('both mints filled', a.status === 'filled' && b.status === 'filled' && a.characterId && b.characterId, `#1 ${a.status} ${a.characterId}, #2 ${b.status} ${b.characterId}`)
  if (!state.backing0) {
    state.backing0 = String((await nft(a.characterId)).backingAtomic)
    save()
  }
  check('#1 backing is its locked half of the mint price', big(state.backing0) === MINT / 2n, `${xmr(state.backing0)} sXMR`)
}

steps.slider = async () => {
  md('\n### 4. t2 sets 100% on NFT #1; nobody else can, and the op cannot be replayed')
  const id = state.orders.mint1.characterId
  if (!state.sliderOn) {
    const before = await acOf('t2')
    check('default is 0%: no setting yet', before.settings.length === 0, JSON.stringify(before.settings))
    const thief = await setSlider('t3', id, 100)
    check('another key setting #1: 403', thief.r.status === 403, brief(thief.r))
    const s = await setSlider('t2', id, 100)
    if (s.r.status >= 400) throw new Error(`slider: ${brief(s.r)}`)
    state.sliderOn = { pct: s.r.data.pct, receipt: s.r.data.receipt }
    save()
    const again = await postOp('/api/autocompound/set', s.op)
    check('the same signed setting again: 409', again.status === 409, brief(again))
  }
  check('setting accepted at 100%, receipt verifies', state.sliderOn.pct === 100 && verifyCharacterReceipt(state.sliderOn.receipt).ok, `kind ${state.sliderOn.receipt.kind}, pct ${state.sliderOn.receipt.pct}`)
  const pos = await ok(`/api/positions?keys=${pubHex('t2')}`)
  const row = pos.liquidNfts.find((n) => n.characterId === id)
  check('/api/positions shows 100% on #1 with the plain-words lock warning', row?.autoCompound?.pct === 100 && /locked forever/.test(row.autoCompound.note), `${row?.autoCompound?.pct}% - ${String(row?.autoCompound?.note).slice(0, 80)}`)
}

steps.sale = async () => {
  md('\n### 5. t3 sells #2 to t1: #1 earns collector rewards, compounded once the sale is final')
  const id2 = state.orders.mint2.characterId
  const listingId = await listFor('sale1', 't3', id2, SALE)
  state.orders.sale1 ??= { role: 't1', kind: 'buy' }
  state.orders.sale1.kind = 'buy'
  save()
  const s = await order('sale1', 't1', buyOp('t1', listingId, SALE), SALE)
  check('t1 bought #2', s.status === 'filled', `${s.status} ${s.reason}`)
  const id = state.orders.mint1.characterId
  const start = Date.now()
  let ev
  for (;;) {
    ev = (await acOf('t2')).events.find((e) => e.kind === 'nft-compound' && e.target === id)
    if (ev) break
    if (Date.now() - start > 120 * MIN) throw new Error('no compound after two hours')
    await sleep(POLL)
  }
  const want = (SALE * COLLECTOR_BPS) / 10_000n
  state.compound = { accrued: ev.accrued_a, compounded: ev.compounded, height: ev.height }
  save()
  check('the whole accrual (4% of the sale, one other NFT) went to backing', big(ev.accrued_a) === want && big(ev.compounded) === want && big(ev.claimable_a) === 0n, `accrued ${xmr(ev.accrued_a)}, compounded ${xmr(ev.compounded)}, claimable ${xmr(ev.claimable_a)}`)
  const fill = await ok(`/api/character/order/${state.orders.sale1.orderId}`)
  check('compounded only once the sale was final (5 blocks past its fill)', fill.fillHeight != null && Number(ev.height) >= Number(fill.fillHeight) + 5, `compound at ${ev.height}, sale filled at ${fill.fillHeight ?? '?'}`)
  check('the compound receipt verifies', verifyCharacterReceipt(ev.receipt).ok && ev.receipt.backingAfterAtomic === String(big(state.backing0) + want), `backing ${xmr(ev.receipt.backingBeforeAtomic)} -> ${xmr(ev.receipt.backingAfterAtomic)}`)
  const view = await nft(id)
  check('#1 backing is now mint backing + compounded', big(view.backingAtomic) === big(state.backing0) + want, `${xmr(view.backingAtomic)} sXMR`)
  const proof = await ok(`/api/character/${id}/proof`)
  check('the published liability leaf char:#1 carries the whole backing', String(proof.note?.units ?? '') === String(view.backingAtomic), `leaf ${String(proof.leaf).slice(0, 16)}, units ${proof.note?.units}, root ${String(proof.root).slice(0, 16)}`)
}

steps.off = async () => {
  md('\n### 6. Slider off; t1 sells #2 back to t3: backing stays, the new rewards are claimable')
  const id = state.orders.mint1.characterId
  if (!state.sliderOff) {
    const s = await setSlider('t2', id, 0)
    if (s.r.status >= 400) throw new Error(`slider off: ${brief(s.r)}`)
    state.sliderOff = true
    save()
  }
  const claimBefore = state.claimBefore ?? String(await claimableOf('t2'))
  state.claimBefore = claimBefore
  save()
  const listingId = await listFor('sale2', 't1', state.orders.mint2.characterId, SALE)
  state.orders.sale2 ??= { role: 't3', kind: 'buy' }
  state.orders.sale2.kind = 'buy'
  save()
  const s = await order('sale2', 't3', buyOp('t3', listingId, SALE), SALE)
  check('t3 bought #2 back', s.status === 'filled', `${s.status} ${s.reason}`)
  const view = await nft(id)
  const want = (SALE * COLLECTOR_BPS) / 10_000n
  check('backing unchanged by turning the slider off', big(view.backingAtomic) === big(state.backing0) + want, `${xmr(view.backingAtomic)} sXMR`)
  const claim = await claimableOf('t2')
  check('the second sale\'s rewards are claimable, not locked', claim - big(claimBefore) === want, `claimable ${xmr(claimBefore)} -> ${xmr(claim)}`)
}

steps.end = async () => {
  md('\n### 7. End: the reserve proof covers everything owed, the compounded backing included')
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
  const backing = big((await nft(state.orders.mint1.characterId)).backingAtomic)
  check('the reserve proof verifies and covers every liability (>= #1 backing)', proof.good === true && held >= big(r.liabilitiesAtomic) && big(r.liabilitiesAtomic) >= backing, `good=${proof.good}, held ${xmr(held)}, liabilities ${xmr(r.liabilitiesAtomic)}, #1 backing ${xmr(backing)}${DRY ? ' (dry run: simulated proof)' : ''}`)
}

steps.summary = async () => {
  const passed = state.results.filter((r) => r.pass).length
  const table = ['| step | check | result | evidence |', '|---|---|---|---|', ...state.results.map((r) => `| ${r.step} | ${r.check.replace(/\|/g, '/')} | ${r.pass ? 'PASS' : '**FAIL**'} | ${String(r.evidence).replace(/\|/g, '/').slice(0, 160)} |`)]
  md(`\n### Pass/fail\n\n${table.join('\n')}`)
  md(`\n**Auto-compound check: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
  fs.writeFileSync(REPORT, `# Auto-compound check${DRY ? ' (dry run)' : ''}, ${stamp()}\n\n${table.join('\n')}\n\n**${passed}/${state.results.length} checks passed.**\n`)
  console.log(`report: ${REPORT}`)
}

const ORDER = ['preflight', 'collection', 'mints', 'slider', 'sale', 'off', 'end', 'summary']

const mode = process.argv[2]
if (mode === 'init') {
  await init()
} else if (mode === 'run') {
  if (!state.addresses) throw new Error('run `node tools/autocompound-check.mjs init` first')
  const h = await ok('/api/health')
  setNetworkByte(h.networkByte)
  for (const name of ORDER) {
    if (state.done.includes(name)) continue
    state.current = name
    console.log(`\n=== ${name} ===`)
    try {
      await steps[name]()
    } catch (err) {
      md(`\n> **auto-compound check step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
      throw err
    }
    state.done.push(name)
    save()
  }
  if (state.results.some((r) => !r.pass)) process.exitCode = 1
} else {
  console.log('usage: node tools/autocompound-check.mjs init|run')
  process.exitCode = 2
}
