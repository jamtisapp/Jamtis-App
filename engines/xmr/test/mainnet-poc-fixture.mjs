// Child-process half of test/mainnet-poc-guards.test.js. Not a test file on
// its own (the runner only picks up *.test.js).
//
// The parent starts this with XMRPAD_NETWORK=mainnet and the mainnet PoC
// configuration in the environment, so server/config.js validates exactly as
// it would on the real box. The one difference is the wallet: there is no
// mainnet daemon here, so the book runs on the simulated wallet, which the
// startup nettype gate skips by design (safety.js nettypeGate). Everything
// below the wallet (config, signed rules, allowlist, caps, createMarket,
// settlement, fees) is the production code path.
//
//   node test/mainnet-poc-fixture.mjs pool        the plan's launch and trades
//   node test/mainnet-poc-fixture.mjs marketcap   the cap drill: market cap at the seed
//   node test/mainnet-poc-fixture.mjs bookcap     the cap drill: book cap at the seed
//   node test/mainnet-poc-fixture.mjs rules <db>  boot on a file DB and report the caps in force
//
// Prints one JSON object on stdout.

import crypto from 'node:crypto'

const scenario = process.argv[2]
const config = await import('../server/config.js')
const { openDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { waiverMessage, ownerTermsMessage } = await import('../server/rules.js')
const { quoteBuy, quoteSell } = await import('../server/curve.js')
const { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } = await import('../server/ops.js')
const { encodeExitBody, encodeLpAddBody, encodeOrderBody, hex, setNetworkByte, unhex } = await import('../shared/ops-codec.js')
const { SLIPPAGE, maxPriceFromQuote, minOutFromQuote } = await import('../shared/slippage.js')

const { NETWORK, NETWORK_BYTE, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, BATCH_PAYOUTS, MIN_BUY_ATOMIC } = config
setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
const SEED = BigInt(process.env.POC_SEED_ATOMIC ?? String((4n * XMR) / 10n))
const seeds = JSON.parse(process.env.POC_KEYS ?? '{}')
const keys = Object.fromEntries(
  Object.entries(seeds).map(([role, s]) => {
    const priv = privateKeyFromSeed(unhex(s))
    return [role, { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }]
  }),
)
const addr = (role) => `SIM-${role}-address`
const out = {}
const big = (v) => (typeof v === 'bigint' ? String(v) : v)
const emit = () => process.stdout.write(JSON.stringify(out, (_, v) => big(v)))

async function attempt(fn) {
  try {
    const value = await fn()
    return { ok: true, value }
  } catch (err) {
    return { ok: false, status: err.status ?? null, error: String(err.message ?? err) }
  }
}

function boot(dbPath = ':memory:') {
  const wallet = new SimWallet()
  const book = new Book(openDb(dbPath), wallet)
  book.refreshFeeEstimate = async () => null
  return { book, wallet }
}

const sym = (p) => `${p}${crypto.randomBytes(2).toString('hex').toUpperCase().replace(/\d/g, (d) => 'GHIJKLMNOP'[d])}`

/** The plan's launch: owner key, public 1% platform, 1% creator part, create fee waived by signature. */
async function ownerPoolLaunch(book, { seedAtomic = SEED, name = 'PoC Pool' } = {}) {
  const symbol = sym('POC')
  const feeWaiverSig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol, name }), keys.owner.priv).toString('hex')
  return book.createMarket({
    name,
    symbol,
    modes: { venue: 'pool' },
    seedAtomic,
    identity: { creator: { pubkey: hex(keys.owner.pub) } },
    fees: { totalBuyBps: 200, splits: { creator: 10_000 } },
    feeWaiverSig,
  })
}

async function activate(book, wallet, created) {
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleCreateFees()
  return book.market(created.assetId)
}

// Every order carries a price limit (docs/slippage.md). Orders here that are
// refused for another reason (allowlist, a market still awaiting its fee)
// sign a limit that can never bind, so that reason is the one tested.
const NO_PRICE_CAP = 1n << 62n

function orderOp(assetId, role, { refundRole = role, maxPricePerUnit = NO_PRICE_CAP } = {}) {
  const rho = crypto.randomBytes(32)
  const k = keys[role]
  return { rho, op: signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho, maxPricePerUnit, refundTo: addr(refundRole) }), k.priv) }
}

/** The quote's average price plus the 5% pay-per-order default. */
function buyLimit(market, atomic) {
  try {
    return maxPriceFromQuote(quoteBuy(market, atomic), SLIPPAGE.DEFAULT_BPS.order)
  } catch {
    return NO_PRICE_CAP
  }
}

async function buy(book, wallet, assetId, role, atomic) {
  const quotedAtPlacement = book.market(assetId)
  const o = orderOp(assetId, role, { maxPricePerUnit: buyLimit(quotedAtPlacement, atomic) })
  const placed = await book.submitOrder(o.op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  // Dynamic volatility decays while the deposit confirms. Exact settlement
  // comparisons use this height, not the earlier placement quote's height.
  const before = book.market(assetId, BigInt(wallet.blockHeight))
  const touched = await book.settleOrders()
  const result = touched.find((t) => t.orderId === placed.orderId) ?? { status: book.orderStatus(placed.orderId).status }
  const order = book.orderStatus(placed.orderId)
  const receipt = result.status === 'filled' ? book.receipts.forNote(hex(keys[role].pub), hex(o.rho)) : null
  return { rho: o.rho, role, paid: atomic, before, after: book.market(assetId), result, order, receipt }
}

function lpAddOp(assetId, role, height, minShares = 1n) {
  const k = keys[role]
  return signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: k.pub,
      lpRho: crypto.randomBytes(32),
      noteRho: null,
      noteValue: 0n,
      spendMarker: null,
      minShares,
      notAfterHeight: BigInt(height + 100),
      refundTo: addr(role),
    }),
    k.priv,
  )
}

async function lpAdd(book, wallet, assetId, role, atomic) {
  const minShares = minOutFromQuote(book.quoteLpAdd(assetId, atomic).shares, SLIPPAGE.DEFAULT_BPS.lp)
  const placed = await book.submitLpAdd(lpAddOp(assetId, role, await wallet.height(), minShares))
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const touched = await book.settleOrders()
  return touched.find((t) => t.orderId === placed.orderId) ?? { status: book.orderStatus(placed.orderId).status }
}

/** A sell with the quoted payout less the 1% default as its floor. */
function exitOp(book, assetId, bought, payoutRole = bought.role) {
  const k = keys[bought.role]
  const units = BigInt(bought.result.unitsOut)
  const quoted = quoteSell(book.market(assetId), units, book.exitFeeQuote().atomic).payoutAtomic
  const minProceeds = quoted > 0n ? minOutFromQuote(quoted, SLIPPAGE.DEFAULT_BPS.instant) : 1n
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: units,
      ownerPk: k.pub,
      rho: bought.rho,
      unitsToSell: units,
      minProceeds,
      spendMarker: spendMarkerFor(bought.rho, k.pub),
      notAfterHeight: 0n,
      payoutTo: addr(payoutRole),
    }),
    k.priv,
  )
}

/** Platform exactly its bps of the spend, the creator part exactly the rest of the total, both floored. */
function buyFeeCheck(b) {
  const spent = BigInt(b.result.spentAtomic)
  const r = b.receipt
  const platform = BigInt(r.platformFeeAtomic)
  const creator = BigInt(r.creatorFeeAtomic)
  const P = BigInt(r.platformBps)
  const C = BigInt(r.creatorBps)
  const L = BigInt(r.lpBps ?? 0)
  const quoted = quoteBuy(b.before, b.budget ?? b.paid)
  return {
    platformBps: P,
    creatorBps: C,
    lpBps: L,
    baseFeeBps: BigInt(r.baseFeeBps ?? 0),
    variableFeeBps: BigInt(r.variableFeeBps ?? 0),
    platformExact: platform === (spent * P) / 10_000n,
    totalExact: platform + creator === (spent * (P + C)) / 10_000n,
    // LP fees stay in the reserve; only platform and creator fees leave.
    lpExact:
      BigInt(r.lpFeeAtomic ?? 0) === (spent * L) / 10_000n &&
      BigInt(b.after.reserveAtomic) - BigInt(b.before.reserveAtomic) === spent - platform - creator,
    unitsMatchQuote: BigInt(b.result.unitsOut) === quoted.unitsOut,
    spentMatchesQuote: spent === quoted.spentAtomic,
  }
}

if (scenario === 'pool') {
  const { book, wallet } = boot()
  out.config = {
    network: NETWORK,
    networkByte: NETWORK_BYTE,
    walletMode: wallet.mode,
    fill: book.depositConfirmations,
    sell: book.exitFinality,
    batchConfig: BATCH_PAYOUTS,
    batchBook: book.batchPayouts,
    caps: { order: book.safety.maxOrderAtomic, market: book.safety.maxMarketAtomic, book: book.safety.maxLiabilitiesAtomic },
    allowlist: book.safety.allowlist.status(),
    createFee: book.createFeeAtomic,
    minBuy: MIN_BUY_ATOMIC,
    platformBps: config.FEES.buyBps,
  }

  // ---- creation: team-only, owner waived, seed floor
  const plain = { name: 'Nobody', symbol: sym('NOB'), modes: { venue: 'pool' }, seedAtomic: SEED }
  out.createNoKey = await attempt(() => book.createMarket(plain))
  out.createOutsider = await attempt(() => book.createMarket({ ...plain, symbol: sym('OUT'), identity: { creator: { pubkey: hex(keys.outsider.pub) } } }))
  out.createSmallSeed = await attempt(() => ownerPoolLaunch(book, { seedAtomic: MIN_BUY_ATOMIC * 100n - 1n, name: 'Too Small' }))
  const teamPaid = await attempt(() =>
    book.createMarket({ name: 'Team Paid', symbol: sym('TPD'), modes: { venue: 'pool' }, seedAtomic: SEED, identity: { creator: { pubkey: hex(keys.t1.pub) } } }),
  )
  out.teamPaid = teamPaid.ok ? { feeAtomic: teamPaid.value.feeAtomic, feeWaived: teamPaid.value.feeWaived, dueAtomic: teamPaid.value.dueAtomic } : teamPaid
  {
    const symbol = sym('OWT')
    const name = 'Owner Terms'
    const terms = { platformBps: 0n, totalBuyBps: 100n, splits: { creator: 10_000n } }
    const ownerTermsSig = crypto.sign(null, ownerTermsMessage({ networkByte: NETWORK_BYTE, symbol, name, ...terms }), keys.owner.priv).toString('hex')
    const r = await attempt(() =>
      book.createMarket({
        name,
        symbol,
        modes: { venue: 'pool' },
        seedAtomic: SEED,
        identity: { creator: { pubkey: hex(keys.owner.pub) } },
        fees: { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } },
        ownerTermsSig,
      }),
    )
    out.ownerTerms = r.ok ? { feeAtomic: r.value.feeAtomic, feeWaived: r.value.feeWaived, dueAtomic: r.value.dueAtomic, platformBps: r.value.feeSchedule.platformBps } : r
    // The same signature copied onto a non-owner key claims nothing.
    const copied = await attempt(() =>
      book.createMarket({
        name,
        symbol: sym('CPY'),
        modes: { venue: 'pool' },
        seedAtomic: SEED,
        identity: { creator: { pubkey: hex(keys.t1.pub) } },
        fees: { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } },
        ownerTermsSig,
      }),
    )
    out.ownerTermsCopied = copied
  }

  const created = await ownerPoolLaunch(book)
  out.launch = { feeAtomic: created.feeAtomic, feeWaived: created.feeWaived, seedAtomic: created.seedAtomic, dueAtomic: created.dueAtomic, fees: created.fees, venue: created.modes.venue }
  const assetId = created.assetId

  // ---- the seed deposit: not live at 9 confirmations, live at 10
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS - 2)
  await book.settleCreateFees()
  out.at9 = { status: book.market(assetId).status, orderWhileAwaiting: await attempt(() => book.submitOrder(orderOp(assetId, 't1').op)) }
  wallet.mine(1)
  await book.settleCreateFees()
  const live = book.market(assetId)
  out.at10 = {
    status: live.status,
    venue: live.venueMode,
    graduated: live.graduated,
    reserveAtomic: live.reserveAtomic,
    poolUnits: live.poolUnits,
    supply: live.supply,
    feeRequired: live.feeRequired,
    pool: book.pool(assetId),
  }

  // ---- trading: allowlist
  out.orderOutsider = await attempt(() => book.submitOrder(orderOp(assetId, 'outsider').op))
  out.orderRefundToOutsider = await attempt(() => book.submitOrder(orderOp(assetId, 't1', { refundRole: 'outsider' }).op))

  // ---- buys with fee checks
  const t1 = await buy(book, wallet, assetId, 't1', 5_000_000_000n)
  out.t1 = { status: t1.result.status, spent: t1.result.spentAtomic, units: t1.result.unitsOut, fees: buyFeeCheck(t1) }

  // ---- per-order cap: 0.03 deposited, 0.02 cap
  const t4 = await buy(book, wallet, assetId, 't4', 30_000_000_000n)
  t4.budget = book.safety.maxOrderAtomic
  const change = wallet.sent.filter((s) => s.address === addr('t4')).reduce((s, x) => s + x.amount, 0n)
  out.t4 = { status: t4.result.status, paid: t4.paid, spent: t4.result.spentAtomic, change, fees: buyFeeCheck(t4) }

  // ---- liquidity: above the per-order cap is refunded whole; at the cap fills
  out.lpOverCap = await lpAdd(book, wallet, assetId, 'lp', 25_000_000_000n)
  out.lpAtCap = await lpAdd(book, wallet, assetId, 'lp', 20_000_000_000n)

  // ---- a sell, with its fee check against the pre-trade quote
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  {
    const pre = book.market(assetId)
    const exitFee = book.exitFeeQuote().atomic
    const q = quoteSell(pre, BigInt(t1.result.unitsOut), exitFee)
    const exit = await book.submitExit(exitOp(book, assetId, t1))
    const gross = BigInt(exit.grossAtomic)
    out.t1Sell = {
      status: exit.status,
      grossMatchesQuote: gross === q.grossAtomic,
      payoutMatchesQuote: BigInt(exit.payoutAtomic) === q.payoutAtomic,
      // Base + path-dependent LP fees are retained, not paid to the seller.
      feesExact: gross - q.platformFeeAtomic - q.creatorFeeAtomic - q.lpFeeAtomic - BigInt(exit.exitFeeAtomic) === BigInt(exit.payoutAtomic),
      sentToSeller: wallet.sent.some((s) => s.address === addr('t1') && s.amount === BigInt(exit.payoutAtomic)),
    }
  }

  // ---- drive the market to its cap with 0.02 buys: trimmed to the headroom, then refunded
  const cap = book.safety.maxMarketAtomic
  const steps = []
  let trimmed = null
  let refusedAtCap = null
  const held = []
  for (let i = 0; i < 20 && !refusedAtCap; i++) {
    const role = i % 2 ? 't2' : 't3'
    const b = await buy(book, wallet, assetId, role, 20_000_000_000n)
    const m = book.market(assetId)
    held.push(m.reserveAtomic + m.escrowAtomic)
    steps.push({ role, status: b.result.status, spent: b.result.spentAtomic ?? null, reason: b.order.reason ?? '' })
    if (b.result.status === 'filled' && BigInt(b.result.spentAtomic) < 19_000_000_000n && !trimmed) {
      trimmed = { spent: b.result.spentAtomic, change: 20_000_000_000n - BigInt(b.result.spentAtomic) }
    }
    if (b.result.status !== 'filled') refusedAtCap = { status: b.result.status, reason: b.order.reason ?? b.result.reason ?? '' }
  }
  out.marketCap = { cap, steps, trimmed, refusedAtCap, maxHeld: held.reduce((a, b) => (b > a ? b : a), 0n), neverAbove: held.every((h) => h <= cap) }

  // ---- exits stay open at the cap
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const exitAtCap = await attempt(() => book.submitExit(exitOp(book, assetId, t4)))
  out.exitAtCap = exitAtCap.ok ? { status: exitAtCap.value.status } : exitAtCap
  out.liabilities = book.liabilitiesAtomic()
  emit()
} else if (scenario === 'marketcap' || scenario === 'bookcap') {
  const { book, wallet } = boot()
  const created = await ownerPoolLaunch(book)
  const live = await activate(book, wallet, created)
  out.caps = { order: book.safety.maxOrderAtomic, market: book.safety.maxMarketAtomic, book: book.safety.maxLiabilitiesAtomic }
  out.status = live.status
  out.reserve = live.reserveAtomic
  out.liabilities = book.liabilitiesAtomic()
  out.order = await attempt(() => book.submitOrder(orderOp(created.assetId, 't1').op))
  out.lpAdd = await attempt(async () => book.submitLpAdd(lpAddOp(created.assetId, 'lp', await wallet.height())))
  out.secondMarket = await attempt(() => ownerPoolLaunch(book, { name: 'Second Pool' }))
  emit()
} else if (scenario === 'rules') {
  const { book } = boot(process.argv[3])
  out.active = book.rules.active().rules.caps
  out.activeVersion = book.rules.active().version
  const pending = book.rules.pendingView()
  out.pending = pending ? { changes: pending.changes.map((c) => ({ field: c.field, from: c.from, to: c.to })), secondsLeft: pending.secondsLeft } : null
  out.safety = { order: book.safety.maxOrderAtomic, market: book.safety.maxMarketAtomic, book: book.safety.maxLiabilitiesAtomic }
  book.db.close?.()
  emit()
} else {
  console.error('usage: node test/mainnet-poc-fixture.mjs pool|marketcap|bookcap|rules <db>')
  process.exit(2)
}
