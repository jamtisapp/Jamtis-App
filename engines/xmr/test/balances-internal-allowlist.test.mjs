import test from 'node:test'
import assert from 'node:assert/strict'
import { Allowlist } from '../server/allowlist.js'

test('team allowlist accepts Pad-owned balance destinations but no arbitrary payout address', () => {
  const list = Allowlist.pinned({ keys: ['11'.repeat(32)], addresses: [] })
  list.internalAddress = (address) => address === 'SIM-owned-balance'
  assert.doesNotThrow(() => list.assertAddress('SIM-owned-balance', 'payout'))
  assert.throws(() => list.assertAddress('SIM-outsider', 'payout'), /not on the allowlist/)
})
