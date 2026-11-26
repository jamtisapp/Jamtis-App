import test from 'node:test'
import assert from 'node:assert/strict'
import { matchesWithdrawalQuote, fundPendingDeposit } from '../tools/referral-withdrawal-check.mjs'
import { quoteWithdrawal } from '../server/referral-v2.js'

test('funded acceptance honors the network minimum instead of assuming the percentage always wins', () => {
  const q=quoteWithdrawal({amountAtomic:1_000_000_000n,networkFeeAtomic:48_000_000n,withdrawalBps:100n})
  // Actual paid stagenet withdrawal: 48M platform + 48M network, 904M net.
  const result={amountAtomic:1_000_000_000n,withdrawalFeeAtomic:48_000_000n,payoutAtomic:904_000_000n}
  assert.equal(matchesWithdrawalQuote(result,q),true)
  assert.equal(matchesWithdrawalQuote({...result,withdrawalFeeAtomic:10_000_000n},q),false)
  assert.equal(matchesWithdrawalQuote({...result,payoutAtomic:952_000_000n},q),false)
})

test('funded continuation never waits for or repeats an already recorded deposit', async () => {
  let waited = 0, paid = 0
  await fundPendingDeposit({ payment: { txid: 'recorded' }, waitUnlocked: async () => { waited++ }, pay: async () => { paid++ } })
  assert.equal(waited, 0, 'the funder has already spent the deposit; waiting for the same funds again cannot complete')
  assert.equal(paid, 0)
  await fundPendingDeposit({ waitUnlocked: async () => { waited++ }, pay: async () => { paid++ } })
  assert.equal(waited, 1)
  assert.equal(paid, 1)
  await assert.rejects(fundPendingDeposit({ payment: { attemptedAt: 'prior' }, waitUnlocked: async () => { waited++ }, pay: async () => { paid++ } }), /ambiguous/)
  assert.equal(waited, 1)
  assert.equal(paid, 1)
})
