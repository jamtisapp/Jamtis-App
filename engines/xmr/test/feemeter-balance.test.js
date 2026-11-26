import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../server/db.js'
import { FeeMeter } from '../server/feemeter.js'

test('ordinary balance withdrawals and deposit refunds count as observed one-destination network costs', () => {
  const db=openDb(':memory:')
  try {
    const meter=new FeeMeter(db,{floorAtomic:0n,fallbackAtomic:500_000_000n,ceilingAtomic:20_000_000_000n})
    meter.setEstimate(40_000_000n)
    for(const kind of ['balance','balance-refund','referral'])meter.record({kind,feeAtomic:30_000_000n})
    assert.equal(meter.quote().samples,3)
    assert.equal(meter.quote().tier,'observed')
    assert.equal(meter.quote().atomic,36_000_000n)
    meter.record({kind:'sweep',feeAtomic:10_000_000_000n})
    meter.record({kind:'split',feeAtomic:10_000_000_000n})
    assert.equal(meter.quote().atomic,36_000_000n)
  } finally {db.close()}
})
