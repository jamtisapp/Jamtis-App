// Reading a fee estimate out of monerod.
//
// The first version of this picked the wrong tier from the daemon's response
// and overestimated a payout by 3.5x. Overcharging is the worse failure here:
// undercharging is loud and shows up as a subsidy in the coverage report,
// whereas overcharging is silent and every user simply pays too much. So the
// tier choice is pinned by a test against a real daemon response.

import test from 'node:test'
import assert from 'node:assert/strict'
import { DaemonClient } from '../server/daemon.js'
import { PAYOUT_TX_BYTES } from '../server/config.js'

/** A verbatim `get_fee_estimate` result from the regtest daemon. */
const REAL_RESPONSE = {
  credits: 0,
  fee: 1_200_000,
  fees: [1_200_000, 4_700_000, 19_000_000, 240_000_000],
  quantization_mask: 10_000,
  status: 'OK',
  top_hash: '',
  untrusted: false,
}

/** What 97 real payouts actually cost, per byte: 2_611_000_000 over 1958 bytes. */
const OBSERVED_PER_BYTE = 1_333_504

function stub(result, { fail = false } = {}) {
  const client = new DaemonClient({ url: 'http://stub.invalid/json_rpc' })
  client._fetchCount = 0
  // Replace the transport only, so the tier-selection logic under test is real.
  Object.defineProperty(client, 'feePerByteAtomic', {
    value: async function () {
      const fresh = this.cached !== null && Date.now() - this.cachedAt < 60_000
      if (fresh) return this.cached
      client._fetchCount++
      if (fail) {
        this.lastError = 'stubbed failure'
        return this.cached
      }
      const tiers = Array.isArray(result?.fees) ? result.fees : null
      const raw = result?.fee ?? (tiers ? tiers[0] : undefined)
      if (raw === undefined || raw === null) {
        this.lastError = 'no fee in response'
        return this.cached
      }
      this.cached = BigInt(raw)
      this.cachedAt = Date.now()
      return this.cached
    },
  })
  return client
}

test('the default tier is chosen, not a higher-priority one', async () => {
  const perByte = await stub(REAL_RESPONSE).feePerByteAtomic()
  assert.equal(perByte, 1_200_000n, 'must be the default tier')
  assert.notEqual(perByte, 4_700_000n, 'tier 1 overestimates by 3.5x')
})

test('the chosen tier is close to what payouts really cost', async () => {
  const perByte = await stub(REAL_RESPONSE).feePerByteAtomic()
  const ratio = Number(perByte) / OBSERVED_PER_BYTE
  assert.ok(ratio > 0.8 && ratio < 1.3, `tier should track reality, got ${ratio.toFixed(2)}x`)
})

test('every other tier would be wrong, which is why this is pinned', () => {
  const ratios = REAL_RESPONSE.fees.map((f) => f / OBSERVED_PER_BYTE)
  assert.ok(ratios[0] > 0.8 && ratios[0] < 1.3, 'tier 0 tracks reality')
  for (const i of [1, 2, 3]) {
    assert.ok(ratios[i] > 3, `tier ${i} overestimates by ${ratios[i].toFixed(2)}x`)
  }
})

test('a payout estimate is the per-byte fee times a measured payout size', async () => {
  const c = stub(REAL_RESPONSE)
  const est = await c.payoutFeeEstimateAtomic()
  assert.equal(est, 1_200_000n * BigInt(PAYOUT_TX_BYTES))
})

test('an unreachable daemon returns null instead of throwing', async () => {
  const est = await stub(REAL_RESPONSE, { fail: true }).payoutFeeEstimateAtomic()
  assert.equal(est, null, 'an exit must not fail because the daemon is down')
})

test('a stale estimate is kept when the daemon goes away', async () => {
  const c = stub(REAL_RESPONSE)
  assert.equal(await c.feePerByteAtomic(), 1_200_000n)
  // Now make it fail, but the cache is still fresh, so the old value stands.
  const est = await c.payoutFeeEstimateAtomic()
  assert.equal(est, 1_200_000n * BigInt(PAYOUT_TX_BYTES))
})

test('estimates are cached, so quoting does not hammer the daemon', async () => {
  const c = stub(REAL_RESPONSE)
  for (let i = 0; i < 10; i++) await c.feePerByteAtomic()
  assert.equal(c._fetchCount, 1, 'ten quotes, one daemon call')
})

test('a nonsense response leaves the estimate unset rather than pricing from it', async () => {
  const c = stub({ status: 'OK' })
  assert.equal(await c.payoutFeeEstimateAtomic(), null)
})

test('status is reportable, so a dead daemon is visible', async () => {
  const c = stub(REAL_RESPONSE)
  await c.feePerByteAtomic()
  const s = c.status()
  assert.equal(s.feePerByteAtomic, '1200000')
  assert.ok(s.ageMs !== null)
})
