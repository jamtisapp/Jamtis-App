// Funded stagenet run 3: creator fees and holder rewards, end to end.
//
// A market declares a 5% total fee: the 1% platform floor plus a 4% creator
// fee, split 50% to the creator's balance and 50% to holder rewards. Holders
// and a later buyer trade from SEPARATE wallets. The run proves, against the
// book's own numbers and against the chain:
//
//   - every buy charged exactly the declared creator fee (4% of the curve cost,
//     floored), and the creator balance is exactly its declared half of it
//   - holder rewards accrue at one per-unit rate across every holder (pro-rata),
//     and sum to the rewards half of the fee that funded them
//   - holders and the creator claim with signed ops and are paid on chain, to
//     the piconero; replays and a wrong-key creator claim are refused
//   - the reserve proof still covers everything owed
//
// Wallets (wallet-rpc ports): fee payer 38084 (account 0), holder 1 38091,
// holder 2 38092, later buyer 38093, creator payout wallet 38094.
//
//   node tools/creator-rewards-run.mjs        (resumable: data/stagenet-run/state-run3.json)

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { encodeClaimBody, encodeCreatorClaimBody, encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { SELL_BPS, minOutFromQuote, quotedBuyLimit } from './slippage-limits.mjs'

const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5190'
const STATE_FILE = path.resolve(process.env.XMRPAD_RUN_STATE ?? 'data/stagenet-run/state-run3.json')
const RUN_NAME = process.env.XMRPAD_RUN_NAME ?? 'Run 3'
const LOG_FILE = path.resolve('docs/stagenet-run.md')
const WALLETS = { payer: { port: 38084, account: 0 }, holder1: { port: 38091, account: 0 }, holder2: { port: 38092, account: 0 }, buyer: { port: 38093, account: 0 }, creator: { port: 38094, account: 0 } }
const FEES = { totalBuyBps: 500, splits: { creator: 5000, rewards: 5000 } }
const PLATFORM_BPS = 100n
const CREATOR_BPS = 400n
// No graduation inside this run: about 0.05 sXMR of reserve before the pool.
const CURVE = { basePrice: 100_000n, slope: 8n }
const BUYS = { holder1: 4_000_000_000n, holder2: 2_000_000_000n, buyer: 12_000_000_000n }

const MIN = 60_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(9)
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z'

fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { done: [], keys: {}, orders: {}, results: [], expected: {} }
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

async function rpc(who, method, params = {}) {
  const { port } = WALLETS[who]
  const res = await fetch(`http://127.0.0.1:${port}/json_rpc`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }), signal: AbortSignal.timeout(120000) })
  const j = await res.json()
  if (j.error) throw new Error(`${who} ${method}: ${j.error.message}`)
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
const address = async (who) => (await rpc(who, 'get_address', { account_index: WALLETS[who].account, address_index: [0] })).address

async function pay(who, to, atomic, label) {
  for (let i = 0; ; i++) {
    try {
      const t = await rpc(who, 'transfer', { destinations: [{ address: to, amount: Number(atomic) }], account_index: WALLETS[who].account, priority: 0 })
      md(`- \`${label}\`: [${t.tx_hash}](https://stagenet.xmrchain.net/tx/${t.tx_hash}) — ${xmr(atomic)} sXMR`)
      return t.tx_hash
    } catch (err) {
      if (!/unlocked|not enough/i.test(err.message) || i > 60) throw err
      await sleep(MIN)
    }
  }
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

async function buy(who) {
  const name = `${who}-buy`
  if (!state.orders[name]?.paid) {
    const keys = keysFor(who)
    const rho = crypto.randomBytes(32)
    // The quote plus 5% (docs/slippage.md): the book refuses an order without a limit.
    const maxPricePerUnit = await quotedBuyLimit(ok, state.assetId, BUYS[who])
    const op = signOp(encodeOrderBody({ assetId: unhex(state.assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo: await address(who) }), keys.priv)
    const r = await post('/api/order', op)
    if (r.status >= 400) throw new Error(`${name}: ${r.status} ${r.error}`)
    state.orders[name] = { orderId: r.data.orderId, rho: hex(rho) }
    save()
    await pay(who, r.data.payTo, BUYS[who], `${name} deposit`)
    state.orders[name].paid = true
    save()
  }
  const o = await waitOrder(name)
  md(`  - ${name}: **${o.status}**, ${o.unitsFilled} units, spent ${xmr(o.spentAtomic)}${BigInt(o.refundAtomic) > 0n ? `, change ${xmr(o.refundAtomic)}` : ''}`)
  return o
}

/**
 * The creator fee a curve buy was charged. spent = cost + floor(cost x 1%) +
 * floor(cost x 4%), so recover cost from spent and recompute the floors.
 */
function chargeOf(spentAtomic) {
  const spent = BigInt(spentAtomic)
  const total = (c) => c + (c * PLATFORM_BPS) / 10_000n + (c * CREATOR_BPS) / 10_000n
  let cost = (spent * 10_000n) / (10_000n + PLATFORM_BPS + CREATOR_BPS)
  while (total(cost + 1n) <= spent) cost += 1n
  while (total(cost) > spent) cost -= 1n
  const creator = (cost * CREATOR_BPS) / 10_000n
  const rewards = (creator * BigInt(FEES.splits.rewards)) / 10_000n
  return { cost, platform: (cost * PLATFORM_BPS) / 10_000n, creator, rewards, toCreator: creator - rewards, exact: total(cost) === spent }
}

const position = (who) => ok(`/api/dividends/position?asset=${state.assetId}&owner=${hex(keysFor(who).pub)}`)

async function figures(label) {
  const live = await ok('/api/solvency')
  md(`  - figures after ${label}: wallet ${xmr(live.walletBalanceAtomic)}, liabilities ${xmr(live.liabilitiesAtomic)}, surplus ${xmr(live.surplusAtomic)}, solvent ${live.solvent}`)
}

const claimOp = (encode, who, height) =>
  signOp(
    encode({ assetId: unhex(state.assetId), ownerPk: keysFor(who).pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: BigInt(height + 100), payoutTo: state.payTo[who] }),
    keysFor(who).priv,
  )

async function claimWhenFinal(kind, who) {
  const path = kind === 'creator' ? '/api/creator/claim' : '/api/dividends/claim'
  const encode = kind === 'creator' ? encodeCreatorClaimBody : encodeClaimBody
  for (let i = 0; i < 120; i++) {
    const h = (await ok('/api/health')).wallet.height
    const op = claimOp(encode, who, h)
    const r = await post(path, op)
    if (r.status === 200) return { r, op }
    if (!/not yet final|held until|under the .* floor|confirmations|try again/i.test(r.error ?? '')) return { r, op }
    await sleep(30000)
  }
  throw new Error(`${kind} claim for ${who} never became claimable`)
}

async function received(who, txid) {
  for (let i = 0; i < 60; i++) {
    await rpc(who, 'refresh').catch(() => {})
    const t = await rpc(who, 'get_transfers', { in: true, pool: true, account_index: WALLETS[who].account })
    const hit = [...(t.in ?? []), ...(t.pool ?? [])].filter((x) => x.txid === txid)
    if (hit.length) return hit.reduce((s, x) => s + BigInt(x.amount), 0n)
    await sleep(20000)
  }
  return null
}

// ---------------------------------------------------------------- steps

const steps = {}

steps.header = async () => {
  const h = await ok('/api/health')
  if (h.network !== 'stagenet' || h.simulated) throw new Error('refusing: not a real stagenet book')
  setNetworkByte(h.networkByte)
  state.payTo = {}
  for (const who of Object.keys(WALLETS)) state.payTo[who] = await address(who)
  save()
  md(`\n## ${RUN_NAME}: creator fee and holder rewards, started ${stamp()}\n`)
  md(`Fee schedule: total ${FEES.totalBuyBps / 100}% = 1% platform + 4% creator; the creator part splits ${FEES.splits.creator / 100}% to the creator balance and ${FEES.splits.rewards / 100}% to holder rewards. Every role trades from its own wallet: holder 1 (:38091), holder 2 (:38092), later buyer (:38093), creator payout wallet (:38094). Exit fee ${xmr(h.exitFee.atomic)} (${h.exitFee.tier}).\n`)
}

steps.market = async () => {
  md(`\n### 3.1 Create the market with a 4% creator fee`)
  if (!state.assetId) {
    const symbol = 'CR' + crypto.randomBytes(2).toString('hex').toUpperCase().replace(/\d/g, (d) => 'ABCDEFGHIJ'[d])
    const created = await ok('/api/market', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Creator Rewards',
        symbol,
        // graduateAt and supply are derived by the book from its graduation reserve.
        curve: { basePrice: String(CURVE.basePrice), slope: String(CURVE.slope) },
        fees: FEES,
        identity: { creator: { pubkey: hex(keysFor('creator').pub), label: 'run 3 creator' } },
      }),
    })
    state.assetId = created.assetId
    state.createPayTo = created.payTo
    state.createDue = String(created.dueAtomic ?? created.feeAtomic)
    save()
    md(`- ${symbol}, asset \`${created.assetId}\``)
  }
  if (!state.feePaid) {
    await pay('payer', state.createPayTo, BigInt(state.createDue), 'create fee')
    state.feePaid = true
    save()
  }
  for (let i = 0; ; i++) {
    const m = await ok(`/api/token?asset=${state.assetId}`)
    if (m.status === 'active') break
    if (i > 180) throw new Error('market never activated')
    await sleep(30000)
  }
  const earn = await ok(`/api/creator?asset=${state.assetId}`)
  result('the market publishes the declared creator fee and split', BigInt(earn.creatorBps) === CREATOR_BPS && Number(earn.splits.rewards) === FEES.splits.rewards && earn.creatorPk === hex(keysFor('creator').pub), `creatorBps ${earn.creatorBps}, splits ${JSON.stringify(earn.splits)}`)
}

steps.holders = async () => {
  md(`\n### 3.2 Two holders buy from their own wallets`)
  const a = await buy('holder1')
  const b = await buy('holder2')
  state.charges = { holder1: chargeOf(a.spentAtomic), holder2: chargeOf(b.spentAtomic) }
  save()
  await figures('two holders')
}

steps.laterBuy = async () => {
  md(`\n### 3.3 A later buyer pays the fee that funds the holders' rewards`)
  const before = {}
  for (const who of ['holder1', 'holder2', 'buyer']) before[who] = await position(who)
  const creatorBefore = await ok(`/api/creator?asset=${state.assetId}`)
  const c = await buy('buyer')
  const after = {}
  for (const who of ['holder1', 'holder2', 'buyer']) after[who] = await position(who)
  const creatorAfter = await ok(`/api/creator?asset=${state.assetId}`)
  const ch = chargeOf(c.spentAtomic)
  state.charges.buyer = ch
  save()

  md(`  - charge on the later buy: curve cost ${xmr(ch.cost)}, platform 1% ${xmr(ch.platform)}, creator 4% ${xmr(ch.creator)} (to creator ${xmr(ch.toCreator)}, to holders ${xmr(ch.rewards)}); spent reconstructs exactly: ${ch.exact}`)
  const creatorDelta = BigInt(creatorAfter.earnedAtomic) - BigInt(creatorBefore.earnedAtomic)
  result('the creator balance grows by exactly its declared half of the 4% fee', creatorDelta === ch.toCreator, `+${xmr(creatorDelta)} vs expected ${xmr(ch.toCreator)}`)

  const rows = []
  let sum = 0n
  const rates = []
  for (const who of ['holder1', 'holder2', 'buyer']) {
    const units = BigInt(before[who].units ?? 0)
    const delta = BigInt(after[who].accumulatedAtomic) - BigInt(before[who].accumulatedAtomic)
    sum += delta
    if (units > 0n) rates.push({ who, units, delta })
    rows.push(`${who} held ${units} units, earned ${xmr(delta)}`)
  }
  md(`  - rewards from this buy: ${rows.join('; ')}`)
  // Pro-rata: delta_i / units_i is the same for every holder, up to the floor
  // of one atomic unit per holder.
  const [r0, ...rest] = rates
  const proRata = rates.length >= 2 && rest.every((r) => {
    const lhs = r.delta * r0.units
    const rhs = r0.delta * r.units
    const tol = r0.units + r.units
    return lhs - rhs <= tol && rhs - lhs <= tol
  })
  result('holder rewards accrue pro-rata to units held', proRata, rates.map((r) => `${r.who} ${xmr(r.delta)} for ${r.units} units`).join(', '))
  const ownDelta = BigInt(after.buyer.accumulatedAtomic) - BigInt(before.buyer.accumulatedAtomic)
  result('a buyer earns no holder rewards from its own buy', ownDelta === 0n, `later buyer earned ${xmr(ownDelta)} from the fee it paid`)
  // Each holder's accrual is a floor over a running per-unit total, so carried
  // fractions from earlier distributions can tip one holder up by an atomic
  // unit here: one trade's credits may differ from its own fee half by up to a
  // unit per holder either way. The all-time sum is what must not exceed what
  // was paid in; checked from the book's summary at the end (proof step).
  const dust = ch.rewards - sum
  const tol = BigInt(rates.length)
  result('the rewards credited to holders add up to the rewards half of the fee', dust >= -tol && dust <= tol, `credited ${xmr(sum)} of ${xmr(ch.rewards)} (rounding ${dust} atomic, within ±${tol})`)

  const total = Object.values(state.charges).reduce((s, c) => s + BigInt(c.toCreator), 0n)
  result('across all three buys the creator earned exactly its declared share', BigInt(creatorAfter.earnedAtomic) === total, `earned ${xmr(creatorAfter.earnedAtomic)} vs ${xmr(total)} recomputed from the three fills`)
  await figures('later buy')
}

steps.claims = async () => {
  md(`\n### 3.4 Holders and the creator claim with signed ops, paid on chain`)
  state.claims = state.claims ?? {}
  for (const who of ['holder1', 'holder2']) {
    if (state.claims[who]) continue
    const owed = await position(who)
    const { r, op } = await claimWhenFinal('holder', who)
    const amount = BigInt(r.data?.amountAtomic ?? 0)
    state.claims[who] = { status: r.status, amount: String(amount), txid: r.data?.txid ?? '', op: hex(op), owed: String(owed.claimableAtomic) }
    save()
    if (r.data?.txid) md(`- \`${who} rewards claim\`: [${r.data.txid}](https://stagenet.xmrchain.net/tx/${r.data.txid}) — ${xmr(amount)} sXMR`)
    const chain = r.data?.txid ? await received(who, r.data.txid) : null
    result(`${who} claims its rewards and the chain shows exactly that amount`, r.status === 200 && chain === amount && amount > 0n, `${r.status} ${r.error ?? `claimed ${xmr(amount)}, chain shows ${chain === null ? 'nothing yet' : xmr(chain)}`}`)
  }
  if (!state.claims.creator) {
    const owed = await ok(`/api/creator?asset=${state.assetId}`)
    const { r, op } = await claimWhenFinal('creator', 'creator')
    const amount = BigInt(r.data?.amountAtomic ?? r.data?.payoutAtomic ?? 0)
    state.claims.creator = { status: r.status, amount: String(amount), txid: r.data?.txid ?? '', op: hex(op) }
    save()
    if (r.data?.txid) md(`- \`creator fee claim\`: [${r.data.txid}](https://stagenet.xmrchain.net/tx/${r.data.txid}) — ${xmr(amount)} sXMR`)
    const chain = r.data?.txid ? await received('creator', r.data.txid) : null
    const total = Object.values(state.charges).reduce((s, c) => s + BigInt(c.toCreator), 0n)
    result('the creator claims its balance and the chain shows exactly the declared fee', r.status === 200 && chain === amount && amount === total, `${r.status} ${r.error ?? `claimed ${xmr(amount)}, declared ${xmr(total)}, chain shows ${chain === null ? 'nothing yet' : xmr(chain)}; owed before ${xmr(owed.owedAtomic)}`}`)
  }
  const after = await ok(`/api/creator?asset=${state.assetId}`)
  result('after claiming, the creator is owed nothing', BigInt(after.owedAtomic) === 0n, `owed ${xmr(after.owedAtomic)}, claimed ${xmr(after.claimedAtomic)}`)
  await figures('claims')
}

steps.abuse = async () => {
  md(`\n### 3.5 Claims that must be refused`)
  const h = (await ok('/api/health')).wallet.height
  const replay = await post('/api/dividends/claim', unhex(state.claims.holder1.op))
  result('replaying a holder claim is refused', replay.status >= 400, `${replay.status} ${replay.error}`)
  const thief = signOp(
    encodeCreatorClaimBody({ assetId: unhex(state.assetId), ownerPk: keysFor('holder2').pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: BigInt(h + 100), payoutTo: state.payTo.holder2 }),
    keysFor('holder2').priv,
  )
  const wrong = await post('/api/creator/claim', thief)
  result('a creator claim signed by a holder key is refused', wrong.status >= 400, `${wrong.status} ${wrong.error}`)
  const again = await post('/api/creator/claim', unhex(state.claims.creator.op))
  result('replaying the creator claim is refused', again.status >= 400, `${again.status} ${again.error}`)
}

steps.curveSell = async () => {
  md(`\n### 3.6 A curve sell pays the 1% platform fee and the 4% creator fee`)
  const rec = state.orders['holder2-buy']
  const keys = keysFor('holder2')
  const notes = await ok(`/api/notes?owner=${hex(keys.pub)}`)
  const note = (Array.isArray(notes) ? notes : []).find((n) => n.rho === rec.rho)
  if (!note) throw new Error('holder2 has no note to sell')
  const q = await ok(`/api/quote?asset=${state.assetId}&side=sell&units=${note.units}`)
  const gross = BigInt(q.grossAtomic)
  const platform = BigInt(q.platformFeeAtomic ?? 0)
  const creator = BigInt(q.creatorFeeAtomic ?? 0)
  result(
    'the sell quote charges exactly 1% platform and 4% creator on the gross proceeds',
    platform === (gross * PLATFORM_BPS) / 10_000n && creator === (gross * CREATOR_BPS) / 10_000n,
    `gross ${xmr(gross)}, platform ${xmr(platform)}, creator ${xmr(creator)}, exit fee ${xmr(q.exitFeeAtomic)}, payout ${xmr(q.payoutAtomic)}`,
  )
  const earnedBefore = BigInt((await ok(`/api/creator?asset=${state.assetId}`)).earnedAtomic)
  const rho = unhex(rec.rho)
  const op = signOp(
    encodeExitBody({ assetId: unhex(state.assetId), value: BigInt(note.units), ownerPk: keys.pub, rho, unitsToSell: BigInt(note.units), minProceeds: minOutFromQuote(BigInt(q.payoutAtomic), SELL_BPS), spendMarker: spendMarkerFor(rho, keys.pub), notAfterHeight: 0n, payoutTo: state.payTo.holder2 }),
    keys.priv,
  )
  let r
  for (let i = 0; i < 90; i++) {
    r = await post('/api/exit', op)
    if (!(r.status === 409 && /becomes sellable/.test(r.error ?? ''))) break
    await sleep(30000)
  }
  if (r.data?.txid) md(`- \`holder2 curve sell\`: [${r.data.txid}](https://stagenet.xmrchain.net/tx/${r.data.txid}) — ${xmr(r.data.payoutAtomic)} sXMR`)
  const chain = r.data?.txid ? await received('holder2', r.data.txid) : null
  result(
    'the sell pays the quoted amount and the chain shows exactly that',
    r.status === 200 && r.data?.status === 'paid' && BigInt(r.data.payoutAtomic) === BigInt(q.payoutAtomic) && chain === BigInt(r.data.payoutAtomic),
    `${r.status} ${r.error ?? `paid ${xmr(r.data.payoutAtomic)} vs quoted ${xmr(q.payoutAtomic)}, chain shows ${chain === null ? 'nothing yet' : xmr(chain)}`}`,
  )
  const earnedAfter = BigInt((await ok(`/api/creator?asset=${state.assetId}`)).earnedAtomic)
  const toRewards = (creator * BigInt(FEES.splits.rewards)) / 10_000n
  result('the creator balance grows by its declared half of the sell fee', earnedAfter - earnedBefore === creator - toRewards, `+${xmr(earnedAfter - earnedBefore)} vs expected ${xmr(creator - toRewards)}`)
  await figures('curve sell')
}

steps.proof = async () => {
  md(`\n### 3.7 Reserve proof still covers everything owed`)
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
  const check = await rpc('payer', 'check_reserve_proof', { address: r.address, message: r.message, signature: r.signature })
  const held = BigInt(check.total) - BigInt(check.spent)
  result(
    'reserve proof verifies and the coins it names cover all liabilities, rewards and creator balances included',
    check.good === true && held >= BigInt(r.liabilitiesAtomic) && held === BigInt(r.balanceAtomic),
    `good=${check.good}, still held ${xmr(held)} = book balance ${xmr(r.balanceAtomic)}, liabilities ${xmr(r.liabilitiesAtomic)}, covered ${r.covered}`,
  )
  const dv = await ok(`/api/dividends?asset=${state.assetId}`)
  const distributed = BigInt(dv.distributedAtomic)
  const accounted = BigInt(dv.claimedAtomic) + BigInt(dv.owedAtomic) + BigInt(dv.undistributedAtomic ?? 0)
  result('all-time holder rewards: claimed + owed equals what fees paid in, to the atomic unit', distributed === accounted, `distributed ${distributed}, claimed ${dv.claimedAtomic} + owed ${dv.owedAtomic} + undistributed ${dv.undistributedAtomic ?? 0} = ${accounted}`)
  const passed = state.results.filter((x) => x.pass).length
  md(`\n**${RUN_NAME}: ${passed}/${state.results.length} checks passed.** Finished ${stamp()}.`)
}

const h0 = await ok('/api/health')
setNetworkByte(h0.networkByte)
for (const name of ['header', 'market', 'holders', 'laterBuy', 'claims', 'abuse', 'curveSell', 'proof']) {
  if (state.done.includes(name)) continue
  console.log(`\n=== ${name} ===`)
  try {
    await steps[name]()
  } catch (err) {
    md(`\n> **run 3 step ${name} failed** at ${stamp()}: ${String(err.message ?? err)}`)
    throw err
  }
  state.done.push(name)
  save()
}
