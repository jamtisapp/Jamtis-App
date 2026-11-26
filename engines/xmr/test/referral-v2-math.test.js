import test from 'node:test'
import assert from 'node:assert/strict'
import { REFERRAL_V2_TERMS } from '../server/config.js'
import { assertAcyclicBinding, planReferralFee, quoteWithdrawal, referralChain, validateReferralTerms } from '../server/referral-v2.js'
import { openDb } from '../server/db.js'
import { Referrals } from '../server/referral.js'

const terms = REFERRAL_V2_TERMS
const parents = new Map([['trader','L1'], ['L1','L2'], ['L2','L3'], ['L3','L4']])
const referrerOf = key => parents.get(key) ?? null

test('approved V2 fee split is 24.5/7/3.5, capped at 35%; create fee stays separate', () => {
  const r = planReferralFee({ feeAtomic: 10_000n, traderPk: 'trader', referrerOf, terms })
  assert.deepEqual(r.allocations.map(a => [a.tier,a.referrerPk,a.amountAtomic]), [[1,'L1',2450n],[2,'L2',700n],[3,'L3',350n]])
  assert.equal(r.referralAtomic, 3500n)
  assert.equal(r.keptAtomic, 6500n)
  assert.equal(terms.depositBps, 0n)
})

test('integer rounding, missing ancestors and very large atomic amounts conserve every unit', () => {
  for (const fee of [0n,1n,2n,99n,101n,10n ** 40n, ...Array.from({ length: 1000 },(_,i) => BigInt(i * 7919))]) {
    for (const depth of [0,1,2,3]) {
      const chain = depth ? new Map([...parents.entries()].slice(0,depth)) : new Map()
      const r = planReferralFee({ feeAtomic: fee, traderPk: 'trader', referrerOf: k => chain.get(k), terms })
      assert.equal(r.referralAtomic + r.keptAtomic, fee)
      assert.ok(r.referralAtomic * 10_000n <= fee * 3500n)
      assert.ok(r.keptAtomic * 10_000n >= fee * 6500n)
      assert.equal(r.allocations.length, depth)
    }
  }
})

test('invalid rates and cycles fail closed, including cycles beyond the three paid levels', () => {
  assert.throws(() => validateReferralTerms({ ...terms, tiersBps: [3500,1000,500] }))
  assert.throws(() => validateReferralTerms({ ...terms, maxTotalBps: 5000 }))
  assert.throws(() => validateReferralTerms({ ...terms, tiersBps: [-1,700,350] }))
  assert.throws(() => validateReferralTerms({ ...terms, tiersBps: [2450,700] }))
  assert.throws(() => planReferralFee({ feeAtomic: -1, traderPk: 'trader', referrerOf, terms }))
  assert.throws(() => assertAcyclicBinding(referrerOf, 'L4', 'trader'), /cycle/)
  assert.throws(() => assertAcyclicBinding(referrerOf, 'trader', 'trader'), /cycle/)
  assert.doesNotThrow(() => assertAcyclicBinding(referrerOf, 'fresh account of same person', 'trader'))
  assert.throws(() => referralChain(k => ({ A:'B',B:'A' })[k], 'A'), /cyclic/)
})

test('withdrawal fee is 1% with a network-fee minimum, network charge separately disclosed', () => {
  assert.deepEqual(quoteWithdrawal({ amountAtomic: 10000, networkFeeAtomic: 10, withdrawalBps: 100 }), { amountAtomic:10000n, withdrawalBps:100n, withdrawalFeeAtomic:100n, networkFeeAtomic:10n, payoutAtomic:9890n })
  assert.equal(quoteWithdrawal({ amountAtomic:1000, networkFeeAtomic:20, withdrawalBps:100 }).payoutAtomic, 960n)
  assert.equal(quoteWithdrawal({ amountAtomic:1000, networkFeeAtomic:20, withdrawalBps:0 }).payoutAtomic, 980n)
  for (const amount of [0,1,39,40]) assert.throws(() => quoteWithdrawal({ amountAtomic:amount, networkFeeAtomic:20, withdrawalBps:100 }))
  assert.throws(() => quoteWithdrawal({ amountAtomic:1000, networkFeeAtomic:20, withdrawalBps:101 }))
})

test('permanent binding rejects cycles atomically and still accepts distinct accounts owned by one person', () => {
  const db = openDb(':memory:')
  try {
    const referrals = new Referrals(db)
    const [a,b,c,d] = ['a1','b2','c3','d4'].map(s => s.repeat(32))
    let n = 0
    const bind = (referredPk, referrerPk) => referrals.bind({ referredPk, referrerPk, nonce:String(++n), notAfterHeight:100, height:1, digest:String(n), opHex:'00', hasTraded:false })
    bind(a,b); bind(b,c)
    assert.throws(() => bind(c,a), e => e.status === 400 && /cycle/.test(e.message))
    assert.equal(referrals.referrerOf(c), null)
    assert.throws(() => bind(a,d), e => e.status === 409)
    bind(d,a)
    assert.deepEqual(referralChain(k => referrals.referrerOf(k), d), [a,b,c])
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM referral_bindings').get().n, 3)
  } finally { db.close() }
})
