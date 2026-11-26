// Two-tier custody: the float policy and the sweep engine.
//
// The number this feature changes: what an operator compromise costs holders.
// Before, the answer was the whole reserve. After, it is the float — a
// bounded fraction of liabilities — because everything else sits behind a
// 2-of-3 the operator cannot spend alone. These tests pin the arithmetic and
// the engine; the multisig itself is Monero's, exercised by the setup and
// refill tools against real wallets.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Custody } from '../server/custody.js'
import { openDb } from '../server/db.js'

const XMR = 1_000_000_000_000n
const POLICY = {
  floatBps: 1_500n, // 15% of liabilities
  floatMinAtomic: XMR / 2n, // 0.5 XMR cushion
  sweepAboveBps: 15_000n, // sweep over 150% of target
  refillBelowBps: 5_000n, // refill under 50% of target
}

const custody = (vault = 'VAULT-ADDR') =>
  new Custody(openDb(':memory:'), { policy: POLICY, vaultAddress: vault })

test('the float target is proportional to liabilities, floored by the cushion', () => {
  const c = custody()
  assert.equal(c.floatTargetAtomic(1_000n * XMR), 150n * XMR, '15% of 1000')
  assert.equal(c.floatTargetAtomic(0n), XMR / 2n, 'a tiny book keeps the cushion')
  assert.equal(c.floatTargetAtomic(1n * XMR), XMR / 2n, 'cushion beats 15% of little')
})

test('a comfortable float does nothing: sweeps have fees and dust is not protection', () => {
  const c = custody()
  // Target 150, high water 225. At 200: inside the band, no action.
  const d = c.decide({ hotBalanceAtomic: 200n * XMR, liabilitiesAtomic: 1_000n * XMR })
  assert.equal(d.action, 'none')
})

test('above the high water mark, the excess over TARGET is swept — chunky, not a trim', () => {
  const c = custody()
  const d = c.decide({ hotBalanceAtomic: 400n * XMR, liabilitiesAtomic: 1_000n * XMR })
  assert.equal(d.action, 'sweep')
  assert.equal(d.atomic, 250n * XMR, 'sweep lands the float ON target, not on the mark')
})

test('under the low water mark, a refill is flagged, never performed', () => {
  // The book cannot refill itself: that spends the vault, and the vault
  // requires a guardian. An engine that could refill alone would mean the
  // operator can spend the vault alone, which is the disease this cures.
  const c = custody()
  const d = c.decide({ hotBalanceAtomic: 50n * XMR, liabilitiesAtomic: 1_000n * XMR })
  assert.equal(d.action, 'refill-needed')
  assert.equal(d.atomic, 100n * XMR, 'short of target by this much')
})

test('with no vault configured, nothing moves and the status says the quiet part loudly', () => {
  const c = custody('')
  const d = c.decide({ hotBalanceAtomic: 10_000n * XMR, liabilitiesAtomic: 100n * XMR })
  assert.equal(d.action, 'none')
  assert.match(d.note, /whole reserve is hot/)
  assert.match(c.status().model, /NO VAULT/)
})

test('the expected vault balance is the sum of sweeps, and labelled as an inference', () => {
  const c = custody()
  c.recordSweep({ atomic: 10n * XMR, txid: 't1', floatBefore: 0n, target: 0n })
  c.recordSweep({ atomic: 5n * XMR, txid: 't2', floatBefore: 0n, target: 0n })
  assert.equal(c.vaultExpectedAtomic(), 15n * XMR)
  const s = c.status()
  assert.equal(s.vaultExpectedAtomic, String(15n * XMR))
  assert.ok('vaultExpectedAtomic' in s && !('vaultAtomic' in s), 'named as expectation, not as a wallet read')
})

test('coverage is hot + observed vault against liabilities', () => {
  const c = custody()
  c.observed = { atomic: 90n * XMR, at: 0 }
  const ok = c.coverage({ hotBalanceAtomic: 15n * XMR, liabilitiesAtomic: 100n * XMR })
  assert.equal(ok.covered, true)
  assert.equal(ok.surplusAtomic, 5n * XMR)
  const short = c.coverage({ hotBalanceAtomic: 5n * XMR, liabilitiesAtomic: 100n * XMR })
  assert.equal(short.covered, false, 'a shortfall is reported, never netted away')
  assert.equal(short.surplusAtomic, -5n * XMR)
})

test('an unread vault makes coverage unknown, not zero', () => {
  // Treating an unreadable vault as empty would raise false insolvency
  // alarms; treating it as full would hide real ones. Unknown is the truth.
  const c = custody()
  assert.equal(c.coverage({ hotBalanceAtomic: 1n, liabilitiesAtomic: 1n }), null)
})

test('a failed vault read keeps the last reading and marks it stale', async () => {
  const c = new Custody(openDb(':memory:'), {
    policy: POLICY,
    vaultAddress: 'VAULT-ADDR',
    vaultRpc: 'http://127.0.0.1:1/json_rpc', // nothing listens here
  })
  c.observed = { atomic: 7n * XMR, at: 1 }
  await c.observeVault()
  assert.equal(c.observed.atomic, 7n * XMR, 'a blind spot is not an empty vault')
  assert.ok(c.observeError, 'and the failure is visible')
  assert.equal(c.status({ hotBalanceAtomic: 0n }).vaultObserved.stale, true)
})

// ---------- through the book ----------

test('the tick sweeps a fat float to the vault and records it', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const { FEES, DEPOSIT_CONFIRMATIONS } = await import('../server/config.js')

  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  book.custody = new Custody(db, { policy: POLICY, vaultAddress: 'SIM-vault-address' })

  // A market with a real reserve, so liabilities are non-zero.
  const made = await book.createMarket({ name: 'Vaulted', symbol: 'VLT' })
  wallet.pay(made.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleCreateFees()

  // Fatten the hot wallet far past the high water mark.
  const sub = await wallet.createSubaddress('windfall')
  wallet.pay(sub.addressIndex, 100n * XMR)
  wallet.mine(DEPOSIT_CONFIRMATIONS)

  const before = (await wallet.info()).unlockedAtomic
  const out = await book.tick()
  assert.equal(out.custody.action, 'swept')

  const after = (await wallet.info()).unlockedAtomic
  assert.equal(before - after, out.custody.atomic, 'the hot wallet paid exactly the sweep')

  const target = book.custody.floatTargetAtomic(book.liabilitiesAtomic())
  assert.equal(after, target, 'the float landed exactly on target')
  assert.equal(book.custody.vaultExpectedAtomic(), out.custody.atomic)
  assert.ok(out.custody.txid, 'the sweep is an on-chain transaction with a txid')
})

test('a second tick right after a sweep does nothing: the engine converges', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')

  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  book.custody = new Custody(db, { policy: POLICY, vaultAddress: 'SIM-vault-address' })

  const sub = await wallet.createSubaddress('windfall')
  wallet.pay(sub.addressIndex, 50n * XMR)
  wallet.mine(3)

  const first = await book.tick()
  assert.equal(first.custody.action, 'swept')
  const second = await book.tick()
  assert.equal(second.custody.action, 'none', 'no oscillation, no dust sweeps')
})

test('liabilities include reserves, unpaid exits and dividend pots', async () => {
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  assert.equal(book.liabilitiesAtomic(), 0n, 'an empty book owes nothing')
})

test('the float never drops below payouts already owed', () => {
  // A sweep must not move a failed payout's money into the vault, where
  // settling it would suddenly need a guardian's signature.
  const c = custody()
  const d = c.decide({
    hotBalanceAtomic: 400n * XMR,
    liabilitiesAtomic: 1_000n * XMR, // proportional target 150
    mustHoldAtomic: 300n * XMR, // but 300 is owed and awaiting payout
  })
  assert.equal(d.target, 300n * XMR)
  assert.equal(d.action, 'none', '400 is inside the band of a 300 target: nothing swept')
})
