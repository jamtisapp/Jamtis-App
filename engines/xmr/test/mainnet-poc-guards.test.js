// The first mainnet launch is a pool launch (docs/mainnet-poc-plan.md). This
// proves it can be created and traded with every mainnet guard on, by booting
// the real config and Book as XMRPAD_NETWORK=mainnet in a child process.
//
// Boundary: there is no mainnet daemon or wallet here. The child runs the
// simulated wallet, which the startup nettype gate skips by design
// (safety.js nettypeGate); everything above the wallet is the production
// path: config validation, the signed rules, allowlist, caps, createMarket,
// settlement and fees. The nettype gate itself is covered in
// test/hardening.test.js; a real mainnet wallet is first exercised by the
// funded PoC run.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { privateKeyFromSeed, rawPublicKey } from '../server/ops.js'
import { hex } from '../shared/ops-codec.js'

const XMR = 1_000_000_000_000n
const PLAN = {
  seed: (4n * XMR) / 10n, // 0.4
  order: (2n * XMR) / 100n, // 0.02
  market: XMR / 2n, // 0.5
  book: (55n * XMR) / 100n, // 0.55
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-mainnet-poc-'))
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const roles = ['owner', 't1', 't2', 't3', 't4', 'lp', 'outsider']
const seeds = Object.fromEntries(roles.map((r) => [r, hex(crypto.randomBytes(32))]))
const pub = (role) => hex(rawPublicKey(crypto.createPublicKey(privateKeyFromSeed(Buffer.from(seeds[role], 'hex')))))
const team = roles.filter((r) => r !== 'outsider')
const allowlistFile = path.join(tmp, 'allowlist.json')
fs.writeFileSync(allowlistFile, JSON.stringify({ keys: team.map(pub), addresses: team.map((r) => `SIM-${r}-address`) }))
// On mainnet the book never creates its operator key (test/mainnet-defaults.test.js):
// like a real deploy, the key file exists before the first start.
fs.writeFileSync(path.join(tmp, 'operator.key'), hex(crypto.randomBytes(32)), { mode: 0o600 })

// Every XMRPAD_TEST_* name config.js knows, read from its source, so a new
// override cannot be added without this test refusing it on mainnet.
const configSource = fs.readFileSync(new URL('../server/config.js', import.meta.url), 'utf8')
const TEST_OVERRIDES = [...new Set(configSource.match(/XMRPAD_TEST_[A-Z0-9_]+/g))].sort()
const blankOverrides = Object.fromEntries(TEST_OVERRIDES.map((n) => [n, '']))

/** The environment of the real mainnet PoC box, minus the wallet. */
function mainnetEnv(extra = {}) {
  return {
    ...process.env,
    ...blankOverrides,
    XMRPAD_NETWORK: 'mainnet',
    XMRPAD_WALLET: 'sim',
    XMRPAD_DAEMON_RPC: 'http://127.0.0.1:9/json_rpc',
    XMRPAD_DAEMON_URL_2: '',
    XMRPAD_CONFIRMATIONS: '',
    XMRPAD_EXIT_FINALITY: '',
    XMRPAD_BATCH_PAYOUTS: '',
    XMRPAD_PAIR_POOLS: '',
    XMRPAD_PAIR_POOLS_MAINNET: '',
    // Exercise shipped new-market terms, not setup.mjs's legacy fee opt-out.
    XMRPAD_POOL_LP_FEE: 'on',
    XMRPAD_HALT: '',
    XMRPAD_RULES_NOTICE_HOURS: '',
    XMRPAD_CREATE_FEE_WAIVERS: '',
    XMRPAD_OPERATOR_KEY: path.join(tmp, 'operator.key'),
    XMRPAD_ALLOWLIST_FILE: allowlistFile,
    XMRPAD_OWNER_KEYS: pub('owner'),
    XMRPAD_MAX_ORDER_ATOMIC: String(PLAN.order),
    XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(PLAN.market),
    XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: String(PLAN.book),
    POC_KEYS: JSON.stringify(seeds),
    POC_SEED_ATOMIC: String(PLAN.seed),
    ...extra,
  }
}

function fixture(args, extra = {}) {
  const r = spawnSync(process.execPath, ['test/mainnet-poc-fixture.mjs', ...args], { env: mainnetEnv(extra), encoding: 'utf8', timeout: 120_000 })
  assert.equal(r.status, 0, `fixture ${args.join(' ')} failed:\n${r.stderr}`)
  return JSON.parse(r.stdout)
}

const probeConfig = (extra) =>
  spawnSync(process.execPath, ['--input-type=module', '-e', "const c = await import('./server/config.js'); console.log(JSON.stringify({ batch: c.BATCH_PAYOUTS, pairs: c.PAIR_POOLS }))"], {
    env: mainnetEnv(extra),
    encoding: 'utf8',
  })

// ---------------------------------------------------------------- boot refusals

test('mainnet PoC config boots; every XMRPAD_TEST_* override is refused on mainnet', () => {
  assert.ok(TEST_OVERRIDES.length >= 6, `found ${TEST_OVERRIDES.join(', ')}`)
  const clean = probeConfig({})
  assert.equal(clean.status, 0, clean.stderr)
  for (const name of TEST_OVERRIDES) {
    const r = probeConfig({ [name]: '1' })
    assert.notEqual(r.status, 0, `${name} must be refused on mainnet`)
    assert.match(r.stderr, new RegExp(`${name} is a test-network override and is refused on mainnet`))
  }
})

test('mainnet refuses confirmations below 10/15 and rules notice below 48h at boot', () => {
  for (const extra of [{ XMRPAD_CONFIRMATIONS: '9' }, { XMRPAD_EXIT_FINALITY: '14' }, { XMRPAD_CONFIRMATIONS: '3', XMRPAD_EXIT_FINALITY: '12' }]) {
    const r = probeConfig(extra)
    assert.notEqual(r.status, 0, JSON.stringify(extra))
    assert.match(r.stderr, /refusing to start on mainnet/)
  }
  assert.equal(probeConfig({ XMRPAD_CONFIRMATIONS: '10', XMRPAD_EXIT_FINALITY: '15' }).status, 0)
  const notice = probeConfig({ XMRPAD_RULES_NOTICE_HOURS: '24' })
  assert.notEqual(notice.status, 0)
  assert.match(notice.stderr, /XMRPAD_RULES_NOTICE_HOURS/)
})

test('batching is off by default on mainnet; pair pools are refused without the acknowledgement', () => {
  const clean = probeConfig({})
  assert.deepEqual(JSON.parse(clean.stdout), { batch: false, pairs: false })
  const pairs = probeConfig({ XMRPAD_PAIR_POOLS: 'on' })
  assert.notEqual(pairs.status, 0)
  assert.match(pairs.stderr, /refusing to start on mainnet with XMRPAD_PAIR_POOLS=on/)
  const acked = probeConfig({ XMRPAD_PAIR_POOLS: 'on', XMRPAD_PAIR_POOLS_MAINNET: 'i-understand' })
  assert.equal(acked.status, 0, acked.stderr)
  assert.equal(JSON.parse(acked.stdout).pairs, true)
})

// ---------------------------------------------------------------- the plan's pool launch

test('pool launch with mainnet guards on: allowlist, owner waiver, seed at 10 confirmations, caps, exact fees', () => {
  const r = fixture(['pool'])

  // The book really is a mainnet book with the plan's settings.
  assert.equal(r.config.network, 'mainnet')
  assert.equal(r.config.networkByte, 1)
  assert.equal(r.config.walletMode, 'sim', 'the documented boundary: no mainnet wallet in a unit test')
  assert.equal(r.config.fill, 10)
  assert.equal(r.config.sell, 15)
  assert.equal(r.config.batchConfig, false)
  assert.equal(r.config.batchBook, false)
  assert.deepEqual(r.config.caps, { order: String(PLAN.order), market: String(PLAN.market), book: String(PLAN.book) })
  assert.equal(r.config.allowlist.enabled, true)
  assert.equal(r.config.createFee, String(XMR / 100n), 'the create fee is the real 0.01 XMR')
  assert.equal(r.config.platformBps, '100')

  // Creation is team-only, and the seed floor holds.
  assert.equal(r.createNoKey.status, 403)
  assert.equal(r.createOutsider.status, 403)
  assert.match(r.createOutsider.error, /not on the allowlist/)
  assert.equal(r.createSmallSeed.status, 400)
  assert.match(r.createSmallSeed.error, /a pool launch needs a real seed/)

  // Fees for creation: a team key that is not an owner key pays 0.01 XMR on top of the seed.
  assert.equal(r.teamPaid.feeWaived, false)
  assert.equal(r.teamPaid.feeAtomic, String(XMR / 100n))
  assert.equal(r.teamPaid.dueAtomic, String(XMR / 100n + PLAN.seed))
  // Owner terms (a lower platform fee) are free with the terms signature alone; a copied signature is refused.
  assert.equal(r.ownerTerms.feeWaived, true)
  assert.equal(r.ownerTerms.feeAtomic, '0')
  assert.equal(r.ownerTerms.platformBps, '0')
  assert.equal(r.ownerTermsCopied.ok, false)
  assert.equal(r.ownerTermsCopied.status, 400)

  // The plan's launch: owner key, public 1% + 1% creator, waived by signature, due = seed only.
  assert.equal(r.launch.venue, 'pool')
  assert.equal(r.launch.feeWaived, true)
  assert.equal(r.launch.feeAtomic, '0')
  assert.equal(r.launch.dueAtomic, String(PLAN.seed))
  assert.equal(r.launch.fees.platformBps, '100')
  assert.equal(r.launch.fees.creatorBps, '100')
  // New markets lock 1% platform + 1% creator + 0.30% base LP
  // (owner decision 2026-10-20, tasks/lp-fee-token-xmr-pools.md).
  // These are the locked base rates; the variable LP part is priced per trade.
  assert.equal(r.launch.fees.pool.buyBps, '230')
  assert.equal(r.launch.fees.pool.sellBps, '230')
  assert.equal(r.launch.fees.pool.lpBps, '30')
  assert.equal(r.launch.fees.pool.lpFeeKind, 'dynamic')
  assert.equal(r.launch.fees.pool.baseFeeBps, '30')
  assert.equal(r.launch.fees.curve.lpBps, '0')

  // Not live at 9 confirmations; live, seeded and graduated at 10.
  assert.equal(r.at9.status, 'awaiting_fee')
  assert.equal(r.at9.orderWhileAwaiting.status, 409)
  assert.equal(r.at10.status, 'active')
  assert.equal(r.at10.venue, 'pool')
  assert.equal(r.at10.graduated, true)
  assert.equal(r.at10.reserveAtomic, String(PLAN.seed))
  assert.equal(r.at10.poolUnits, r.at10.supply, 'the whole supply opens in the pool')
  assert.equal(r.at10.feeRequired, '0')
  assert.equal(r.at10.pool.lockedShares, r.at10.pool.totalShares, 'the seed is locked depth, owned by nobody')

  // Trading is team-only, by key and by address.
  assert.equal(r.orderOutsider.status, 403)
  assert.equal(r.orderRefundToOutsider.status, 403)
  assert.match(r.orderRefundToOutsider.error, /refund address is not on the allowlist/)

  // A small buy: 1% platform + 1% creator + 0.30% LP base and
  // 0.01% variable LP for this path; units exactly the pre-trade quote.
  assert.equal(r.t1.status, 'filled')
  assert.deepEqual(r.t1.fees, {
    platformBps: '100',
    creatorBps: '100',
    lpBps: '31',
    baseFeeBps: '30',
    variableFeeBps: '1',
    platformExact: true,
    totalExact: true,
    lpExact: true,
    unitsMatchQuote: true,
    spentMatchesQuote: true,
  })
  assert.equal(r.t4.fees.lpExact, true)

  // Per-order cap: 0.03 deposited, at most 0.02 bought, the rest returned.
  assert.equal(r.t4.status, 'filled')
  assert.ok(BigInt(r.t4.spent) <= PLAN.order)
  assert.equal(BigInt(r.t4.change), BigInt(r.t4.paid) - BigInt(r.t4.spent))
  assert.equal(r.t4.fees.platformExact, true)
  assert.equal(r.t4.fees.totalExact, true)
  assert.equal(r.t4.fees.unitsMatchQuote, true, 'the fill is the quote at the capped budget')

  // Liquidity above the per-order cap is refunded whole; at the cap it fills.
  assert.notEqual(r.lpOverCap.status, 'filled')
  assert.match(String(r.lpOverCap.status), /refund/)
  assert.equal(r.lpAtCap.status, 'filled')
  assert.ok(BigInt(r.lpAtCap.shares) > 0n)

  // A sell: exact quoted platform, creator, dynamic LP and network fees; paid to the seller.
  assert.deepEqual(r.t1Sell, { status: 'paid', grossMatchesQuote: true, payoutMatchesQuote: true, feesExact: true, sentToSeller: true })

  // Market cap: never above it; a buy near it fills only the headroom; then deposits are refunded.
  assert.equal(r.marketCap.neverAbove, true)
  assert.ok(BigInt(r.marketCap.maxHeld) <= PLAN.market)
  assert.ok(r.marketCap.trimmed, `no trimmed fill in ${JSON.stringify(r.marketCap.steps)}`)
  assert.ok(r.marketCap.refusedAtCap, `never refused in ${JSON.stringify(r.marketCap.steps)}`)
  assert.match(r.marketCap.refusedAtCap.reason, /cap/)

  // Exits are never refused by a cap.
  assert.equal(r.exitAtCap.status, 'paid')
})

// ---------------------------------------------------------------- the cap drill

test('cap drill: market cap lowered to the seed refuses new money at placement', () => {
  const r = fixture(['marketcap'], { XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(PLAN.seed), XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: '0' })
  assert.equal(r.status, 'active')
  assert.equal(r.reserve, String(PLAN.seed))
  assert.equal(r.order.status, 503)
  assert.match(r.order.error, /market has reached its cap/)
  assert.equal(r.lpAdd.status, 503)
  assert.match(r.lpAdd.error, /market has reached its cap/)
})

test('cap drill: book cap lowered to the seed refuses orders and new markets', () => {
  const r = fixture(['bookcap'], { XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: '0', XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: String(PLAN.seed) })
  assert.equal(r.status, 'active')
  assert.ok(BigInt(r.liabilities) >= PLAN.seed)
  assert.equal(r.order.status, 503)
  assert.match(r.order.error, /liabilities cap/)
  assert.equal(r.secondMarket.status, 503)
  assert.match(r.secondMarket.error, /liabilities cap/)
})

test('on a public mainnet book a lowered cap applies at once, and raising it back waits out the notice', () => {
  const db = path.join(tmp, 'rules.db')
  const pub = { XMRPAD_ALLOWLIST_FILE: '' }
  const first = fixture(['rules', db], pub)
  assert.equal(first.active.maxMarketLiabilitiesAtomic, String(PLAN.market))
  assert.equal(first.pending, null)

  const lowered = fixture(['rules', db], { ...pub, XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(PLAN.seed) })
  assert.equal(lowered.active.maxMarketLiabilitiesAtomic, String(PLAN.seed), 'lowering a cap protects users: immediate')
  assert.equal(lowered.safety.market, String(PLAN.seed))
  assert.equal(lowered.pending, null)

  const raised = fixture(['rules', db], pub)
  assert.equal(raised.active.maxMarketLiabilitiesAtomic, String(PLAN.seed), 'the lowered cap stays in force')
  assert.equal(raised.safety.market, String(PLAN.seed))
  assert.ok(raised.pending, 'the raise is published as pending')
  assert.deepEqual(raised.pending.changes, [{ field: 'caps.maxMarketLiabilitiesAtomic', from: String(PLAN.seed), to: String(PLAN.market) }])
  assert.ok(raised.pending.secondsLeft > 47 * 3600, `notice ${raised.pending.secondsLeft}s`)
})

test('on a team-only mainnet book (allowlist on) a raised cap applies at once: nobody public to warn', () => {
  const db = path.join(tmp, 'rules-team.db')
  fixture(['rules', db], { XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: String(PLAN.seed) })
  const raised = fixture(['rules', db])
  assert.equal(raised.active.maxMarketLiabilitiesAtomic, String(PLAN.market))
  assert.equal(raised.pending, null)
})
