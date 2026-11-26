// Funded stagenet run with micro amounts: every step moves real (valueless)
// stagenet Monero through a running book, and every txid and the book's
// reserve/liability figures after each step are appended to docs/stagenet-run.md.
//
// Resumable: progress, keys and txids live in data/stagenet-run/state.json, so a
// crash or a timeout picks up at the step it stopped in. Stagenet only.
//
// The book must already be running against the book wallet, e.g.
//   XMRPAD_NETWORK=stagenet XMRPAD_WALLET=rpc XMRPAD_WALLET_RPC_URL=http://127.0.0.1:38083/json_rpc
//   XMRPAD_TEST_CREATE_FEE_ATOMIC=2000000000 XMRPAD_TEST_MIN_BUY_ATOMIC=200000000 node server/index.js
//
//   node tools/stagenet-run.mjs

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  encodeExitBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { ANY_FLOOR, quotedBatchBuyLimit, quotedLpAddFloor, quotedLpRemoveFloors, quotedSellFloor } from './slippage-limits.mjs'

const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5190'
const USER_RPC = process.env.XMRPAD_USER_RPC ?? 'http://127.0.0.1:38084/json_rpc'
const STATE_FILE = path.resolve(process.env.XMRPAD_RUN_STATE ?? 'data/stagenet-run/state.json')
// role=port pairs, e.g. buyer=38091,seller=38092,lp=38093,abuser=38094: each test
// user is its own wallet behind its own wallet-rpc, funded beforehand by the
// transaction named in XMRPAD_SPLIT_TXID. Unset: accounts inside the user wallet.
const SEPARATE = Object.fromEntries(
  (process.env.XMRPAD_SEPARATE_WALLETS ?? '')
    .split(',')
    .filter(Boolean)
    .map((pair) => pair.split('=').map((s) => s.trim())),
)
const RUN_LABEL = process.env.XMRPAD_RUN_LABEL ?? ''
const LOG_FILE = path.resolve('docs/stagenet-run.md')

const ROLES = ['buyer', 'seller', 'lp', 'abuser']
const SPLIT_OUTPUTS = 3
const SPLIT_EACH = 7_000_000_000n // 0.007 sXMR per output
const LP_ZAP = 3_000_000_000n
const LP_PAIR_XMR = 2_000_000_000n
const CURVE = { basePrice: 100_000n, slope: 80n } // graduation point derived by the book

const MIN = 60_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a)) / 1e12).toFixed(6)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'

// ---------------------------------------------------------------- state + log

fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { startedAt: stamp(), done: [], keys: {}, notes: {}, orders: {}, expectedIn: {}, txids: [] }
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))

function md(text) {
  fs.appendFileSync(LOG_FILE, text.endsWith('\n') ? text : text + '\n')
  console.log(text)
}

function tx(label, txid, amount) {
  state.txids.push({ label, txid, amount: amount === undefined ? null : String(amount), at: stamp() })
  save()
  md(`- \`${label}\`: ${txid ? `[${txid}](https://stagenet.xmrchain.net/tx/${txid})` : '(no txid)'}${amount === undefined ? '' : ` — ${xmr(amount)} sXMR`}`)
}

function expect(role, atomic, why) {
  state.expectedIn[role] = String(BigInt(state.expectedIn[role] ?? 0) + BigInt(atomic))
  state.expectedLog = [...(state.expectedLog ?? []), { role, atomic: String(atomic), why }]
  save()
}

// ---------------------------------------------------------------- transport

async function rpc(method, params = {}, port = null) {
  const url = port ? `http://127.0.0.1:${port}/json_rpc` : USER_RPC
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  })
  const json = await res.json()
  if (json.error) throw new Error(`${method}: ${json.error.message} (${json.error.code})`)
  return json.result
}

// The book fails closed (503) while its daemon is unreadable, and the public
// stagenet node drops out now and then. Wait those out instead of failing a step.
async function api(p, options = {}) {
  const start = Date.now()
  for (;;) {
    try {
      return await apiOnce(p, options)
    } catch (err) {
      // A flapping public second daemon briefly pauses money (quorum, by
      // design); that is a wait, not a failed step.
      const transient = /fetch failed|daemon cannot be read|ECONNREFUSED|payouts are paused|do not agree/i.test(String(err.message) + String(err.cause?.code ?? ''))
      if (!transient || Date.now() - start > 15 * MIN) throw err
      console.log(`  ${p}: transient (${String(err.message).slice(0, 80)}), retrying`)
      await sleep(20_000)
    }
  }
}

async function apiOnce(p, options = {}) {
  // Operator-only health fields need the token (audit/leak-audit.md).
  const headers = { ...(process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}), ...(options.headers ?? {}) }
  const res = await fetch(`${BOOK}${p}`, { ...options, headers })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body.success === false) {
    const err = new Error(`${p}: ${body.error ?? res.status}`)
    err.status = res.status
    throw err
  }
  return body.data
}

const postOp = (p, op) => api(p, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })

async function retry(label, fn, { until = /becomes sellable|withdrawable|confirmations|unlocked|not enough/i, maxMs = 90 * MIN, everyMs = 30_000 } = {}) {
  const start = Date.now()
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (!until.test(String(err.message)) || Date.now() - start > maxMs) throw err
      console.log(`  ${label}: waiting (${String(err.message).slice(0, 120)})`)
      await sleep(everyMs)
    }
  }
}

// ---------------------------------------------------------------- keys + wallet

function keysFor(name) {
  if (!state.keys[name]) {
    state.keys[name] = hex(crypto.randomBytes(32))
    save()
  }
  const priv = privateKeyFromSeed(unhex(state.keys[name]))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

const accountOf = (role) => state.accounts[role]

async function pay(role, address, atomic, label) {
  const acct = role === 'creator' ? { index: 0, port: null } : accountOf(role)
  const sent = await retry(`${label} payment`, () =>
    rpc(
      'transfer',
      {
        destinations: [{ address, amount: Number(BigInt(atomic)) }],
        account_index: acct.index,
        priority: 0,
        get_tx_key: true,
      },
      acct.port ?? null,
    ),
  )
  tx(label, sent.tx_hash, atomic)
  return sent
}

async function height() {
  return (await api('/api/health')).wallet.height
}

async function waitOrder(orderId, label, maxMs = 90 * MIN) {
  const start = Date.now()
  let last = ''
  for (;;) {
    const o = await api(`/api/order/${orderId}`)
    const line = `${o.status} conf=${o.confirmations ?? '?'}`
    if (line !== last) console.log(`  ${label}: ${line}`)
    last = line
    if (!['awaiting_payment', 'confirming', 'pending', 'refund_queued', 'refunding'].includes(o.status)) return o
    if (Date.now() - start > maxMs) throw new Error(`${label}: still ${o.status} after ${maxMs / MIN} minutes`)
    await sleep(20_000)
  }
}

async function snapshot(label) {
  const live = await api('/api/solvency').catch((e) => ({ error: e.message }))
  let market = null
  if (state.assetId) market = await api(`/api/solvency?asset=${state.assetId}`).catch((e) => ({ error: e.message }))
  const token = state.assetId ? await api(`/api/token?asset=${state.assetId}`).catch(() => null) : null
  const row = {
    label,
    at: stamp(),
    tip: live.daemonTip ?? null,
    walletBalance: live.walletBalanceAtomic ?? null,
    liabilities: live.liabilitiesAtomic ?? null,
    surplus: live.surplusAtomic ?? null,
    shortfall: live.shortfallAtomic ?? null,
    solvent: live.solvent ?? null,
    marketReserve: market?.reserveAtomic ?? null,
    marketExitOwed: market?.collectiveExitAtomic ?? null,
    graduated: token?.graduated ?? null,
  }
  state.snapshots = [...(state.snapshots ?? []), row]
  save()
  const f = (v) => (v === null || v === undefined ? '—' : xmr(v))
  md(
    `\n| after | tip | wallet | liabilities | surplus | shortfall | solvent | market reserve | owed if all exit | graduated |\n` +
      `|---|---|---|---|---|---|---|---|---|---|\n` +
      `| ${label} | ${row.tip ?? '—'} | ${f(row.walletBalance)} | ${f(row.liabilities)} | ${f(row.surplus)} | ${f(row.shortfall)} | ${row.solvent} | ${f(row.marketReserve)} | ${f(row.marketExitOwed)} | ${row.graduated ?? '—'} |\n`,
  )
  if (live.error) md(`> solvency read failed: ${live.error}`)
}

// ---------------------------------------------------------------- book ops

async function payOnce(rec, role, atomic, label) {
  if (rec.paid) return
  await pay(role, rec.payTo, atomic, label)
  rec.paid = true
  save()
}

// Every order carries a price limit (docs/slippage.md): an explicit one (the
// priced-out drill signs 1), else the quote for `atomic` plus 5%, as if it
// filled after `aheadAtomic` of other orders placed in the same batch.
async function placeOrder(role, name, { maxPricePerUnit, atomic, aheadAtomic = 0n } = {}) {
  if (state.orders[name]) return state.orders[name]
  maxPricePerUnit ??= await quotedBatchBuyLimit(api, state.assetId, atomic, aheadAtomic)
  const keys = keysFor(name)
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(state.assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo: accountOf(role).address }),
    keys.priv,
  )
  const placed = await postOp('/api/order', op)
  state.orders[name] = { role, orderId: placed.orderId, rho: hex(rho), payTo: placed.payTo }
  save()
  return placed
}

async function settleOrder(name, label) {
  const o = await waitOrder(state.orders[name].orderId, label)
  const rec = state.orders[name]
  Object.assign(rec, { status: o.status, unitsFilled: String(o.unitsFilled ?? 0), spentAtomic: String(o.spentAtomic ?? 0), refundAtomic: String(o.refundAtomic ?? 0), reason: o.reason ?? '' })
  save()
  if (BigInt(rec.refundAtomic) > 0n) expect(rec.role, rec.refundAtomic, `${name} refund/change`)
  md(`  - ${label}: **${o.status}**, units ${rec.unitsFilled}, spent ${xmr(rec.spentAtomic)}, refunded ${xmr(rec.refundAtomic)}${o.reason ? ` (${o.reason})` : ''}`)
  return rec
}

async function buy(role, name, atomic, opts) {
  await placeOrder(role, name, { atomic, ...opts })
  await payOnce(state.orders[name], role, atomic, `${name} deposit`)
  if (state.orders[name].status && state.orders[name].status !== 'awaiting_payment') return state.orders[name]
  return settleOrder(name, name)
}

async function noteFor(name) {
  const rec = state.orders[name]
  const notes = await api(`/api/notes?owner=${hex(keysFor(name).pub)}`)
  const list = Array.isArray(notes) ? notes : notes.notes ?? []
  return list.find((n) => n.rho === rec.rho) ?? null
}

async function sell(name, label) {
  if (state.exits?.[name]) return md(`  - ${label}: already done in an earlier pass`)
  const rec = state.orders[name]
  const keys = keysFor(name)
  const note = await noteFor(name)
  if (!note) throw new Error(`${label}: no note found for ${name}`)
  const rho = unhex(rec.rho)
  const minProceeds = await quotedSellFloor(api, state.assetId, note.units)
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
      payoutTo: accountOf(rec.role).address,
    }),
    keys.priv,
  )
  const exit = await retry(label, () => postOp('/api/exit', op))
  state.exits = { ...(state.exits ?? {}), [name]: hex(op) }
  save()
  md(`  - ${label}: **${exit.status}**, ${note.units} units → ${xmr(exit.payoutAtomic ?? 0)} sXMR`)
  if (exit.txid) tx(`${name} exit payout`, exit.txid, exit.payoutAtomic)
  if (exit.status === 'paid') expect(rec.role, exit.payoutAtomic, `${name} exit`)
  return exit
}

// ---------------------------------------------------------------- steps

const steps = {}

steps.header = async () => {
  if (!fs.existsSync(LOG_FILE) || !fs.readFileSync(LOG_FILE, 'utf8').includes('# Stagenet funded run')) {
    fs.writeFileSync(
      LOG_FILE,
      `# Stagenet funded run\n\n` +
        `Real stagenet Monero (valueless) moved through a running book in micro amounts.\n` +
        `Generated by \`tools/stagenet-run.mjs\`; every txid links to a stagenet explorer.\n\n` +
        `Stagenet only. Confirmation depths are the production defaults; the create fee and\n` +
        `minimum buy are lowered with the stagenet-only \`XMRPAD_TEST_*\` overrides, which the\n` +
        `book refuses on mainnet.\n`,
    )
  }
  const h = await api('/api/health')
  if (h.network !== 'stagenet' || h.simulated) throw new Error(`refusing: book is ${h.network}, simulated=${h.simulated}`)
  setNetworkByte(h.networkByte)
  md(`\n## Run started ${stamp()}${RUN_LABEL ? ` — ${RUN_LABEL}` : ''}\n\n- book: ${h.network}, wallet ${h.wallet.mode}, height ${h.wallet.height}, primary \`${h.wallet.primaryAddress}\``)
  md(`- confirmations: fill ${h.confirmationsRequired}, sellable ${h.exitFinalityConfirmations}`)
  md(`- fees: create ${xmr(h.fees.createAtomic)}, buy ${Number(h.fees.buyBps) / 100}%, min buy ${xmr(h.minBuy.atomic)} (${h.minBuy.basis}), exit fee ${xmr(h.exitFee.atomic)} (${h.exitFee.basis})`)
  state.minBuy = String(h.minBuy.atomic)
  save()
}

steps.accounts = async () => {
  if (Object.keys(SEPARATE).length) {
    md(`\n## 1. Four separate test wallets, each behind its own wallet-rpc`)
    state.accounts = {}
    for (const role of ROLES) {
      const port = Number(SEPARATE[role])
      if (!port) throw new Error(`XMRPAD_SEPARATE_WALLETS has no port for ${role}`)
      const { address } = await rpc('get_address', { account_index: 0 }, port)
      state.accounts[role] = { index: 0, port, address }
      md(`- ${role}: its own wallet on wallet-rpc :${port}, \`${address}\``)
    }
    state.splitTxid = process.env.XMRPAD_SPLIT_TXID ?? ''
    save()
    if (state.splitTxid) tx('funding of the four wallets (3 outputs x 0.008 each)', state.splitTxid, 96_000_000_000n)
    return
  }
  md(`\n## 1. Split the user wallet into test users`)
  const existing = await rpc('get_accounts')
  state.accounts = {}
  for (const role of ROLES) {
    const found = existing.subaddress_accounts.find((a) => a.label === `xmrpad-${role}`)
    const acct = found
      ? { index: found.account_index, address: found.base_address }
      : await rpc('create_account', { label: `xmrpad-${role}` }).then((r) => ({ index: r.account_index, address: r.address }))
    state.accounts[role] = acct
    md(`- ${role}: account ${acct.index}, \`${acct.address}\``)
  }
  save()
  const destinations = ROLES.flatMap((role) =>
    Array.from({ length: SPLIT_OUTPUTS }, () => ({ address: state.accounts[role].address, amount: Number(SPLIT_EACH) })),
  )
  const sent = await retry('split', () => rpc('transfer', { destinations, account_index: 0, priority: 0, get_tx_key: true }))
  tx('split to test users', sent.tx_hash, SPLIT_EACH * BigInt(destinations.length))
  md(`- ${destinations.length} outputs of ${xmr(SPLIT_EACH)} sXMR; network fee ${xmr(sent.fee)}`)
  state.splitTxid = sent.tx_hash
  save()
}

steps.unlock = async () => {
  md(`\n## 2. Wait for the split to unlock (10 blocks)`)
  const start = Date.now()
  for (;;) {
    await rpc('refresh').catch(() => {})
    const per = await Promise.all(
      ROLES.map(async (r) => {
        const a = state.accounts[r]
        if (a.port) await rpc('refresh', {}, a.port).catch(() => {})
        return rpc('get_balance', { account_index: a.index }, a.port ?? null)
      }),
    )
    const need = Object.keys(SEPARATE).length ? 3n * 8_000_000_000n - 1_000_000_000n : SPLIT_EACH * BigInt(SPLIT_OUTPUTS)
    const ready = per.every((b) => BigInt(b.unlocked_balance) >= need)
    const creator = await rpc('get_balance', { account_index: 0 })
    console.log(`  unlocked: ${per.map((b, i) => `${ROLES[i]}=${xmr(b.unlocked_balance)}`).join(' ')} creator=${xmr(creator.unlocked_balance)}`)
    if (ready && BigInt(creator.unlocked_balance) > 0n) break
    if (Date.now() - start > 60 * MIN) throw new Error('split never unlocked')
    await sleep(MIN)
  }
  md(`- unlocked at ${stamp()}`)
}

steps.market = async () => {
  if (state.assetId && state.feePaid) {
    md(`\n- resuming: market \`${state.assetId}\` already created and its fee paid`)
    return waitMarketActive()
  }
  md(`\n## 3. Create a market and pay its fee`)
  const symbol = 'MC' + crypto.randomBytes(2).toString('hex').toUpperCase().replace(/[0-9]/g, (d) => 'GHIJKLMNOP'[d])
  const created = await api('/api/market', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Stagenet Micro',
      symbol,
      // graduateAt and supply are derived by the book from its graduation
      // reserve; for the ~0.005 sXMR graduation this run expects, start the
      // book with XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC=5000000000 or so.
      curve: { basePrice: String(CURVE.basePrice), slope: String(CURVE.slope) },
    }),
  })
  state.assetId = created.assetId
  save()
  md(`- ${symbol}, asset \`${created.assetId}\`, curve graduateAt ${created.curve?.graduateAt} supply ${created.curve?.supply} base ${CURVE.basePrice} slope ${CURVE.slope}`)
  await pay('creator', created.payTo, BigInt(created.dueAtomic ?? created.feeAtomic), 'create fee')
  state.feePaid = true
  save()
  return waitMarketActive()
}

async function waitMarketActive() {
  const start = Date.now()
  for (;;) {
    const m = await api(`/api/token?asset=${state.assetId}`)
    if (m.status === 'active') break
    if (Date.now() - start > 90 * MIN) throw new Error(`market still ${m.status}`)
    await sleep(30_000)
  }
  md(`- market active at ${stamp()}`)
  await snapshot('market live')
}

const buyAmount = () => {
  const floor = (BigInt(state.minBuy ?? 0) * 12n) / 10n
  return floor > 2_000_000_000n ? floor : 2_000_000_000n
}

steps.buys = async () => {
  md(`\n## 4. Buys from different users, and a priced-out order that must be refunded`)
  const amt = buyAmount()
  const placed = []
  for (const [role, name, opts] of [
    ['buyer', 'buyer-1', { atomic: amt, aheadAtomic: amt }],
    ['seller', 'seller-1', { atomic: amt, aheadAtomic: amt }],
    ['abuser', 'abuser-pricedout', { maxPricePerUnit: 1n }],
  ]) {
    await placeOrder(role, name, opts)
    await payOnce(state.orders[name], role, amt, `${name} deposit`)
    placed.push(name)
  }
  for (const name of placed) if (!state.orders[name].status) await settleOrder(name, name)
  await snapshot('three buys')
}

steps.graduate = async () => {
  md(`\n## 5. Buy through graduation`)
  const amt = buyAmount()
  await buy('lp', 'lp-1', amt)
  for (let i = 2; i <= 6; i++) {
    const m = await api(`/api/token?asset=${state.assetId}`)
    if (m.graduated) break
    await buy('buyer', `buyer-${i}`, amt)
  }
  const m = await api(`/api/token?asset=${state.assetId}`)
  md(`- graduated: **${m.graduated}**`)
  await snapshot('graduation')
}

steps.poolBuy = async () => {
  md(`\n## 6. Buy from the pool`)
  await buy('seller', 'seller-pool', buyAmount())
  await snapshot('pool buy')
}

async function lpAdd(name, atomic, withNote) {
  const keys = keysFor(name)
  const prior = state.lp?.[name]
  if (prior?.paid) {
    const o = await waitOrder(prior.orderId, name)
    md(`  - ${name} (resumed): **${o.status}**`)
    const signerPub = hex(keysFor(prior.owner).pub)
    const list = await api(`/api/lp/positions?owner=${signerPub}`)
    prior.shares = String((Array.isArray(list) ? list : []).find((p) => p.lpRho === prior.lpRho)?.shares ?? 0)
    save()
    return
  }
  const lpRho = crypto.randomBytes(32)
  let note = null
  let noteRho = null
  if (withNote) {
    note = await noteFor(withNote)
    noteRho = unhex(state.orders[withNote].rho)
    // The note is spent into the pool, so it must be signed by its own key.
  }
  const signer = withNote ? keysFor(withNote) : keys
  const minShares = await quotedLpAddFloor(api, state.assetId, atomic, { units: note ? BigInt(note.units) : 0n })
  const op = signOp(
    encodeLpAddBody({
      assetId: unhex(state.assetId),
      ownerPk: signer.pub,
      lpRho,
      noteRho,
      noteValue: note ? BigInt(note.units) : 0n,
      spendMarker: note ? spendMarkerFor(noteRho, signer.pub) : null,
      minShares,
      notAfterHeight: BigInt((await height()) + 100),
      refundTo: accountOf('lp').address,
    }),
    signer.priv,
  )
  const placed = await retry(`${name} add`, () => postOp('/api/lp/add', op))
  state.lp = { ...(state.lp ?? {}), [name]: { lpRho: hex(lpRho), orderId: placed.orderId, owner: withNote ?? name } }
  save()
  await pay('lp', placed.payTo, atomic, `${name} deposit`)
  state.lp[name].paid = true
  save()
  const o = await waitOrder(placed.orderId, name)
  const positions = await api(`/api/lp/positions?owner=${hex(signer.pub)}`)
  const list = Array.isArray(positions) ? positions : positions.positions ?? []
  const pos = list.find((p) => p.lpRho === hex(lpRho) || p.rho === hex(lpRho))
  state.lp[name].shares = String(pos?.shares ?? 0)
  save()
  if (BigInt(o.refundAtomic ?? 0) > 0n) expect('lp', o.refundAtomic, `${name} refund`)
  md(`  - ${name}: **${o.status}**, shares ${state.lp[name].shares}${note ? `, with note of ${note.units} units` : ''}${o.reason ? ` (${o.reason})` : ''}`)
}

steps.lpZap = async () => {
  md(`\n## 7. Add liquidity, XMR only (zap)`)
  await lpAdd('lp-zap', LP_ZAP, null)
  await snapshot('LP zap add')
}

steps.lpPair = async () => {
  md(`\n## 8. Add liquidity, two-sided (note + XMR)`)
  await lpAdd('lp-pair', LP_PAIR_XMR, 'lp-1')
  await snapshot('LP two-sided add')
}

steps.sells = async () => {
  md(`\n## 9. Sell notes for real payouts`)
  await sell('seller-1', 'seller-1 sells')
  await sell('buyer-1', 'buyer-1 sells')
  await snapshot('two sells')
}

async function lpRemove(name, zapOut) {
  const rec = state.lp[name]
  if (rec.removeOp) return md(`  - ${name} withdraw: already done in an earlier pass`)
  const signer = keysFor(rec.owner)
  const newRho = crypto.randomBytes(32)
  const { minAtomic, minUnits } = await quotedLpRemoveFloors(api, state.assetId, rec.shares, { zapOut })
  const op = signOp(
    encodeLpRemoveBody({
      assetId: unhex(state.assetId),
      ownerPk: signer.pub,
      lpRho: unhex(rec.lpRho),
      shares: BigInt(rec.shares),
      newRho,
      minAtomic,
      minUnits,
      zapOut,
      notAfterHeight: BigInt((await height()) + 100),
      payoutTo: accountOf('lp').address,
    }),
    signer.priv,
  )
  const out = await retry(`${name} remove`, () => postOp('/api/lp/remove', op))
  rec.removeOp = hex(op)
  save()
  md(`  - ${name} withdraw (${zapOut ? 'all XMR' : 'both sides'}): **${out.status}**, ${xmr(out.payoutAtomic ?? 0)} sXMR + ${out.noteUnits ?? 0} units as a note`)
  if (out.txid) tx(`${name} withdrawal payout`, out.txid, out.payoutAtomic)
  if (out.status === 'paid') expect('lp', out.payoutAtomic, `${name} withdrawal`)
}

steps.lpRemove = async () => {
  md(`\n## 10. Withdraw liquidity`)
  await lpRemove('lp-zap', false)
  await lpRemove('lp-pair', true)
  await snapshot('LP withdrawals')
}

steps.abuse = async () => {
  md(`\n## 11. Abuse cases (each must be refused, no money moves)`)
  const tries = [
    ['replay the seller exit', () => postOp('/api/exit', unhex(state.exits['seller-1']))],
    ['replay an LP withdrawal', () => postOp('/api/lp/remove', unhex(state.lp['lp-zap'].removeOp))],
    [
      'sell the pool buyer note with the abuser key',
      async () => {
        const victim = state.orders['seller-pool']
        const thief = keysFor('abuser-thief')
        const note = await noteFor('seller-pool')
        const rho = unhex(victim.rho)
        return postOp(
          '/api/exit',
          signOp(
            encodeExitBody({
              assetId: unhex(state.assetId),
              value: BigInt(note?.units ?? 1),
              ownerPk: thief.pub,
              rho,
              unitsToSell: BigInt(note?.units ?? 1),
              // Refused for the wrong key, not the price: the smallest floor.
              minProceeds: ANY_FLOOR,
              spendMarker: spendMarkerFor(rho, thief.pub),
              notAfterHeight: 0n,
              payoutTo: accountOf('abuser').address,
            }),
            thief.priv,
          ),
        )
      },
    ],
  ]
  state.abuse = []
  for (const [label, fn] of tries) {
    let verdict
    try {
      const r = await fn()
      verdict = `**ACCEPTED — BUG**: ${JSON.stringify(r).slice(0, 200)}`
    } catch (err) {
      verdict = `refused: ${String(err.message).slice(0, 200)}`
    }
    state.abuse.push({ label, verdict })
    md(`- ${label}: ${verdict}`)
  }
  save()
  await snapshot('abuse attempts')
}

steps.finalSell = async () => {
  md(`\n## 12. Sell the pool buy`)
  try {
    await sell('seller-pool', 'seller-pool sells')
  } catch (err) {
    if (!/do not cover the exit fee/.test(String(err.message))) throw err
    md(`  - seller-pool sells: refused, as it should be — ${String(err.message).replace(/^\/api\/exit: /, '')}. The note stays held and is still a liability.`)
  }
  await snapshot('final sell')
}

steps.reserves = async () => {
  md(`\n## 13. Proof of reserves, checked by a wallet the book does not control`)
  const r = await retry('reserves', () => api('/api/reserves'), { until: /./, maxMs: 10 * MIN, everyMs: 60_000 })
  const check = await rpc('check_reserve_proof', { address: r.address, message: r.message, signature: r.signature })
  state.reserves = { height: r.height, balance: String(r.balanceAtomic), liabilities: String(r.liabilitiesAtomic), covered: r.covered, root: r.liabilityRoot?.root ?? null, rootSigValid: r.liabilityRoot?.signatureValid ?? null, check }
  save()
  md(`- book says: balance ${xmr(r.balanceAtomic)}, liabilities ${xmr(r.liabilitiesAtomic)}, covered ${r.covered}, height ${r.height}`)
  md(`- liability root \`${r.liabilityRoot?.root ?? 'none'}\` (${r.liabilityRoot?.leafCount ?? 0} leaves), operator signature valid: ${r.liabilityRoot?.signatureValid}`)
  md(`- \`check_reserve_proof\` from the user wallet: good=**${check.good}**, total ${xmr(check.total)}, spent ${xmr(check.spent)}, still held ${xmr(BigInt(check.total) - BigInt(check.spent))}`)
}

steps.audit = async () => {
  md(`\n## 14. Money in each test user's account vs what the book says it paid`)
  await sleep(2 * MIN)
  await rpc('refresh').catch(() => {})
  state.audit = {}
  for (const role of ROLES) {
    const a = state.accounts[role]
    if (a.port) await rpc('refresh', {}, a.port).catch(() => {})
    const t = await rpc('get_transfers', { in: true, pool: true, account_index: a.index }, a.port ?? null)
    const received = [...(t.in ?? []), ...(t.pool ?? [])]
      .filter((x) => x.txid !== state.splitTxid)
      .reduce((s, x) => s + BigInt(x.amount), 0n)
    const expected = BigInt(state.expectedIn[role] ?? 0)
    const ok = received === expected
    state.audit[role] = { received: String(received), expected: String(expected), ok }
    md(`- ${role}: chain shows ${xmr(received)}, book claims ${xmr(expected)} → ${ok ? '**MATCH**' : '**MISMATCH**'}`)
  }
  save()
  await snapshot('end of run')
  md(`\nRun finished ${stamp()}.`)
}

// ---------------------------------------------------------------- driver

const ORDER = ['header', 'accounts', 'unlock', 'market', 'buys', 'graduate', 'poolBuy', 'lpZap', 'lpPair', 'sells', 'lpRemove', 'abuse', 'finalSell', 'reserves', 'audit']

const h = await api('/api/health')
setNetworkByte(h.networkByte)
for (const name of ORDER) {
  if (state.done.includes(name) && name !== 'header') continue
  console.log(`\n=== ${name} ===`)
  try {
    await steps[name]()
  } catch (err) {
    md(`\n> **step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
    throw err
  }
  if (!state.done.includes(name)) state.done.push(name)
  save()
}
console.log('\nstagenet run complete')
