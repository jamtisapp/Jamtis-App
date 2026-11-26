// Launching a project from an in-app balance (BALANCE_LAUNCH, server/balances.js
// submitLaunch, docs/balances.md section 2b): the create fee (and a pool
// seed) and the creator's first buy are paid from the balance in one signed
// op, through the same locks, protections, receipts and liabilities as a buy.
// Vectors V-BAL18..V-BAL22.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { encodeBalanceLaunchBody } from '../shared/ops-codec.js'
import { waiverMessage } from '../server/rules.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import {
  XMR,
  NO_LIMIT,
  NETWORK_BYTE,
  DEPOSIT_CONFIRMATIONS,
  b32,
  balBoot,
  balanceOf,
  buyOp,
  deposit,
  expiry,
  hex,
  keypair,
  pkOf,
  rejects,
  sellOp,
  signOp,
  unhex,
} from './balances-helpers.mjs'

const clean = (env) => assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))
const sym = () => `LB${crypto.randomInt(1e6)}`

function launchOp(env, { bal, assetId, pay, note = keypair(), spend = 0n, maxPrice = NO_LIMIT, rho = b32(), nonce = b32(), notAfterHeight }) {
  const op = signOp(
    encodeBalanceLaunchBody({ balancePk: bal.pub, assetId: unhex(assetId), payAtomic: pay, notePk: note.pub, rho, spendAtomic: spend, maxPricePerUnit: spend > 0n ? maxPrice : 0n, nonce, notAfterHeight: notAfterHeight ?? expiry(env) }),
    bal.priv,
  )
  return { op, note, rho }
}

async function waitingMarket(env, over = {}) {
  const created = await env.book.createMarket({ name: `Launch ${crypto.randomInt(1e6)}`, symbol: sym(), ...over })
  assert.equal(created.status, 'awaiting_fee')
  return created
}

test('V-BAL18 a project launches from the balance: fee and first buy in one step, recorded as the fee, in receipts and liabilities', async () => {
  const env = balBoot()
  const bal = keypair()
  const created = await waitingMarket(env)
  const due = BigInt(created.dueAtomic)
  assert.ok(due > 0n, 'this book charges a create fee')
  await deposit(env, bal, due + XMR)
  const liabBefore = env.book.liabilitiesAtomic()
  const l = launchOp(env, { bal, assetId: created.assetId, pay: due, spend: XMR / 2n })
  const r = await env.book.balances.submitLaunch(l.op)
  assert.equal(r.status, 'active', 'live at once, no chain wait')
  assert.equal(r.paidAtomic, due)
  assert.equal(r.feeWaived, false)
  assert.ok(r.firstBuy && r.firstBuy.unitsOut > 0n, 'the creator holds the first units')
  assert.equal(r.firstBuy.sellableNow, true, 'bought from final money')
  assert.equal(balanceOf(env, bal), due + XMR - due - r.firstBuy.spentAtomic)
  const m = env.db.prepare('SELECT status, fee_paid, fee_txid FROM markets WHERE asset_id = ?').get(created.assetId)
  assert.equal(m.status, 'active')
  assert.equal(BigInt(m.fee_paid), due)
  assert.equal(m.fee_txid, `balance:${r.launchId}`)
  const note = env.db.prepare('SELECT units, order_id FROM notes WHERE owner_pk = ? AND rho = ?').get(pkOf(l.note), hex(l.rho))
  assert.equal(BigInt(note.units), r.firstBuy.unitsOut)
  assert.match(note.order_id, /^bal:/)
  // Receipts: a signed launch receipt on the balance, the ordinary note receipt for the buy.
  assert.equal(r.receipt.kind, 'balance-launch')
  assert.equal(r.receipt.paidAtomic, String(due))
  assert.ok(env.book.balances.receiptsOf(pkOf(bal)).some((x) => x.kind === 'balance-launch' && x.launchId === r.launchId))
  assert.ok(r.firstBuy.receipt, 'note receipt issued')
  // History and liabilities: the fee left the balance (platform revenue, no
  // longer owed to the user); the first buy moved into the market reserve.
  const view = await env.book.balances.view(pkOf(bal))
  assert.ok(view.history.some((h) => h.kind === 'launch' && h.deltaAtomic === -due))
  assert.equal(liabBefore - env.book.liabilitiesAtomic(), due + r.firstBuy.spentAtomic - BigInt(env.book.market(created.assetId).reserveAtomic), 'fee out of liabilities, buy into the reserve')
  // The fee address never received anything, and the tick does not activate again.
  await env.book.tick()
  assert.equal(env.book.market(created.assetId).status, 'active')
  // The first buy sells like any balance-bought note.
  const sold = await env.book.balances.submitSell(sellOp(env, { owner: l.note, bal, assetId: created.assetId, rho: l.rho, units: r.firstBuy.unitsOut }))
  assert.ok(sold.creditedAtomic > 0n)
  // Replay of the same signed launch.
  await rejects(env.book.balances.submitLaunch(l.op), /not waiting|already used/)
  clean(env)
})

test('V-BAL19 insufficient balance: refused, nothing taken, the market keeps waiting; a buy too big rolls back the fee too', async () => {
  const env = balBoot()
  const bal = keypair()
  const created = await waitingMarket(env)
  const due = BigInt(created.dueAtomic)
  await deposit(env, bal, due / 2n)
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: created.assetId, pay: due }).op), /holds/)
  assert.equal(balanceOf(env, bal), due / 2n)
  assert.equal(env.book.market(created.assetId).status, 'awaiting_fee')
  // Enough for the fee, not for the fee and the first buy: all or nothing.
  await deposit(env, bal, due)
  const before = balanceOf(env, bal)
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: created.assetId, pay: due, spend: before }).op), /holds/)
  assert.equal(balanceOf(env, bal), before, 'the fee debit rolled back with the buy')
  assert.equal(env.book.market(created.assetId).status, 'awaiting_fee')
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM bal_launches').get().n, 0)
  // The op must name exactly what is due.
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: created.assetId, pay: due - 1n }).op), /costs/)
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: created.assetId, pay: due + 1n }).op), /costs/)
  assert.equal(balanceOf(env, bal), before)
  // A price limit the first buy cannot meet: nothing at all happens.
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: created.assetId, pay: due, spend: XMR / 100n, maxPrice: 1n }).op), /above the 1 limit/)
  assert.equal(env.book.market(created.assetId).status, 'awaiting_fee')
  assert.equal(balanceOf(env, bal), before)
  clean(env)
})

test('V-BAL20 double spend: a launch racing buys from the same balance can never spend more than it holds', async () => {
  for (const order of ['launch-first', 'buy-first']) {
    const env = balBoot()
    const bal = keypair()
    const other = await waitingMarket(env)
    // A live market to buy on (fee paid on chain the ordinary way).
    env.wallet.pay(other.feeAddrIndex, BigInt(other.dueAtomic))
    env.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await env.book.tick()
    assert.equal(env.book.market(other.assetId).status, 'active')
    const created = await waitingMarket(env)
    const due = BigInt(created.dueAtomic)
    await deposit(env, bal, due + XMR / 2n)
    const spend = (6n * XMR) / 10n
    const launch = launchOp(env, { bal, assetId: created.assetId, pay: due, spend: XMR / 10n })
    const b1 = buyOp(env, { bal, assetId: other.assetId, spend })
    const b2 = buyOp(env, { bal, assetId: other.assetId, spend })
    const calls = order === 'launch-first'
      ? [() => env.book.balances.submitLaunch(launch.op), () => env.book.balances.submitBuy(b1.op), () => env.book.balances.submitBuy(b2.op)]
      : [() => env.book.balances.submitBuy(b1.op), () => env.book.balances.submitLaunch(launch.op), () => env.book.balances.submitBuy(b2.op)]
    const results = await Promise.allSettled(calls.map((c) => c()))
    const ok = results.filter((r) => r.status === 'fulfilled')
    for (const r of results.filter((x) => x.status === 'rejected')) assert.match(r.reason.message, /holds/, order)
    assert.ok(ok.length >= 1, order)
    assert.ok(ok.length < results.length, `${order}: the three together cost more than the balance, so one must be refused`)
    const spent = ok.reduce((s, r) => s + BigInt(r.value.paidAtomic ?? 0n) + BigInt(r.value.firstBuy?.spentAtomic ?? r.value.spentAtomic ?? 0n), 0n)
    assert.ok(spent <= due + XMR / 2n, `${order}: spent ${spent} of ${due + XMR / 2n}`)
    assert.equal(balanceOf(env, bal), due + XMR / 2n - spent, order)
    assert.ok(balanceOf(env, bal) >= 0n)
    clean(env)
  }
})

test('V-BAL21 waived fee for an owner key: nothing taken for the fee, the first buy from the balance; also once the free market went live by itself', async () => {
  const owner = keypair()
  const env = balBoot({ ownerKeys: [hex(owner.pub)] })
  const bal = keypair()
  await deposit(env, bal, XMR)
  const launch = async () => {
    const name = `Owner ${crypto.randomInt(1e6)}`
    const symbol = sym()
    const sig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol, name }), owner.priv).toString('hex')
    return env.book.createMarket({ name, symbol, identity: { creator: { pubkey: hex(owner.pub) } }, feeWaiverSig: sig })
  }
  const c1 = await launch()
  assert.equal(c1.feeWaived, true)
  assert.equal(BigInt(c1.dueAtomic), 0n)
  // Naming a fee that is not due is refused.
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: c1.assetId, pay: XMR / 10n }).op), /costs 0/)
  const r1 = await env.book.balances.submitLaunch(launchOp(env, { bal, assetId: c1.assetId, pay: 0n, spend: XMR / 4n }).op)
  assert.equal(r1.status, 'active')
  assert.equal(r1.paidAtomic, 0n)
  assert.equal(r1.feeWaived, true)
  assert.equal(balanceOf(env, bal), XMR - r1.firstBuy.spentAtomic, 'only the first buy left the balance')
  assert.ok(!(await env.book.balances.view(pkOf(bal))).history.some((h) => h.kind === 'launch'), 'no fee entry in the history')
  // A free market goes live on the next tick by itself; the first buy from
  // the balance still goes through the launch op.
  const c2 = await launch()
  await env.book.tick()
  assert.equal(env.book.market(c2.assetId).status, 'active')
  const was = balanceOf(env, bal)
  const r2 = await env.book.balances.submitLaunch(launchOp(env, { bal, assetId: c2.assetId, pay: 0n, spend: XMR / 10n }).op)
  assert.equal(balanceOf(env, bal), was - r2.firstBuy.spentAtomic)
  // But a launch op with nothing to buy on a live market is refused.
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: c2.assetId, pay: 0n }).op), /not waiting/)
  clean(env)
})

test('V-BAL22 refusals: fee already paid on chain, sealed / escrow first buy, expired, voided money, unknown market', async () => {
  const env = balBoot()
  const bal = keypair()
  // A payment already at the fee address: the market goes live from it, the balance is not touched.
  await deposit(env, bal, 3n * XMR)
  const paid = await waitingMarket(env)
  env.wallet.pay(paid.feeAddrIndex, BigInt(paid.dueAtomic))
  const before = balanceOf(env, bal)
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: paid.assetId, pay: BigInt(paid.dueAtomic) }).op), /already arrived/)
  assert.equal(balanceOf(env, bal), before)
  // Sealed: the fee may come from the balance, a first buy may not.
  const sealed = await waitingMarket(env, { modes: { fill: 'sealed' } })
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: sealed.assetId, pay: BigInt(sealed.dueAtomic), spend: XMR / 10n }).op), /sealed/)
  assert.equal(env.book.market(sealed.assetId).status, 'awaiting_fee')
  const s = await env.book.balances.submitLaunch(launchOp(env, { bal, assetId: sealed.assetId, pay: BigInt(sealed.dueAtomic) }).op)
  assert.equal(s.status, 'active')
  assert.equal(s.firstBuy, null)
  assert.ok(env.book.market(sealed.assetId).windowCloses > 0, 'the sealed window opened at activation')
  // Expired op.
  const late = await waitingMarket(env)
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: late.assetId, pay: BigInt(late.dueAtomic), notAfterHeight: BigInt(env.wallet.blockHeight - 1) }).op), /expired/)
  // Unknown market.
  await rejects(env.book.balances.submitLaunch(launchOp(env, { bal, assetId: hex(b32()), pay: 0n }).op), /no such market/)
  // Not final: the fee may be paid at the fill depth (as an on-chain fee is),
  // a first buy bought with it waits for finality to sell.
  const fresh = keypair()
  await deposit(env, fresh, 2n * XMR, { final: false })
  const c = await waitingMarket(env)
  const l = launchOp(env, { bal: fresh, assetId: c.assetId, pay: BigInt(c.dueAtomic), spend: XMR / 10n })
  const r = await env.book.balances.submitLaunch(l.op)
  assert.equal(r.firstBuy.sellableNow, false)
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: l.note, bal: fresh, assetId: c.assetId, rho: l.rho, units: r.firstBuy.unitsOut })), /becomes sellable/)
  clean(env)
})

test('V-BAL22b over HTTP: /api/balance/launch, policy names the opcode, and a book with balances off answers 404', async () => {
  const { createServer } = await import('../server/index.js')
  const env = balBoot()
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const policy = await (await fetch(`${base}/api/balance/policy`)).json()
    assert.equal(policy.data.opcodes.launch, 30)
    const bal = keypair()
    const created = await waitingMarket(env)
    await deposit(env, bal, 2n * XMR)
    const l = launchOp(env, { bal, assetId: created.assetId, pay: BigInt(created.dueAtomic), spend: XMR / 10n })
    const res = await fetch(`${base}/api/balance/launch`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: Buffer.from(l.op).toString('hex') })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    assert.equal(body.data.status, 'active')
  } finally {
    server.close()
  }
  const off = (await import('./attack/helpers.mjs')).boot()
  const server2 = createServer({ db: off.db, wallet: off.wallet, book: off.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server2.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server2.address().port}/api/balance/launch`, { method: 'POST', body: '00' })
    assert.equal(res.status, 404)
  } finally {
    server2.close()
  }
})

test('V-BAL23 the balance view shows live deposit progress: a pending transfer below the fill depth, then credit confirmations', async () => {
  const env = balBoot()
  const bal = keypair()
  const d = await env.book.balances.submitDeposit((await import('./balances-helpers.mjs')).depositOp(env, { keys: bal }))
  const idx = env.db.prepare('SELECT address_index FROM bal_deposits WHERE id = ?').get(d.depositId).address_index
  env.wallet.pay(idx, XMR)
  env.wallet.mine(3)
  await env.book.tick()
  let v = await env.book.balances.view(pkOf(bal))
  assert.equal(v.balanceAtomic, 0n)
  assert.equal(v.pending.length, 1)
  assert.equal(v.pending[0].amountAtomic, XMR)
  assert.ok(v.pending[0].confirmations >= 3 && v.pending[0].confirmations < DEPOSIT_CONFIRMATIONS)
  env.wallet.mine(DEPOSIT_CONFIRMATIONS - 3)
  await env.book.tick()
  v = await env.book.balances.view(pkOf(bal))
  assert.equal(v.pending.length, 0)
  assert.equal(v.balanceAtomic, XMR)
  assert.ok(v.deposits[0].credits[0].confirmations >= DEPOSIT_CONFIRMATIONS)
  assert.equal(v.deposits[0].credits[0].final, false)
})

test('V-BAL24 legacy balance-cap hooks cannot clip confirmed user deposits', async () => {
  const env = balBoot({ balancesOptions: { maxAccountAtomic: XMR, maxTotalAtomic: (3n * XMR) / 2n } })
  const a = keypair()
  const b = keypair()
  await deposit(env, a, 2n * XMR)
  assert.equal(balanceOf(env, a), 2n * XMR)
  await deposit(env, b, XMR)
  assert.equal(balanceOf(env, b), XMR)
  assert.equal(env.db.prepare("SELECT count(*) n FROM payout_intents WHERE kind = 'balance-refund'").get().n, 0)
  const policy = env.book.balances.policy()
  assert.equal(policy.maxBalanceAtomic, undefined)
  assert.equal(policy.maxBalancesTotalAtomic, undefined)
  clean(env)
})
