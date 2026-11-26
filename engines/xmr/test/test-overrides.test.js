// The micro-amount overrides for faucet-funded test runs must never reach mainnet.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const probe = (env) =>
  spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "const c = await import('./server/config.js'); console.log(String(c.FEES.createAtomic), String(c.MIN_BUY_ATOMIC))"],
    { env: { ...process.env, XMRPAD_TEST_CREATE_FEE_ATOMIC: '', XMRPAD_TEST_MIN_BUY_ATOMIC: '', ...env }, encoding: 'utf8' },
  )

test('stagenet accepts lowered create fee and buy floor', () => {
  const r = probe({ XMRPAD_NETWORK: 'stagenet', XMRPAD_TEST_CREATE_FEE_ATOMIC: '2000000000', XMRPAD_TEST_MIN_BUY_ATOMIC: '100000000' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), '2000000000 100000000')
})

test('defaults are unchanged when the overrides are unset', () => {
  const r = probe({ XMRPAD_NETWORK: 'stagenet' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), '10000000000 1000000000')
})

test('the fixed-cost share behind the derived minimum is overridable on stagenet only', () => {
  const read = (env) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', "const c = await import('./server/config.js'); console.log(String(c.MIN_BUY_FIXED_COST_BPS))"], {
      env: { ...process.env, XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '', ...env },
      encoding: 'utf8',
    })
  assert.equal(read({ XMRPAD_NETWORK: 'stagenet' }).stdout.trim(), '500')
  assert.equal(read({ XMRPAD_NETWORK: 'stagenet', XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '5000' }).stdout.trim(), '5000')
  assert.notEqual(read({ XMRPAD_NETWORK: 'stagenet', XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '10001' }).status, 0)
  assert.notEqual(read({ XMRPAD_NETWORK: 'mainnet', XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS: '5000' }).status, 0)
})

test('mainnet refuses to start with either override set', () => {
  for (const name of ['XMRPAD_TEST_CREATE_FEE_ATOMIC', 'XMRPAD_TEST_MIN_BUY_ATOMIC']) {
    const r = probe({ XMRPAD_NETWORK: 'mainnet', [name]: '1' })
    assert.notEqual(r.status, 0, `${name} must be refused on mainnet`)
    assert.match(r.stderr, /refused on mainnet/)
  }
})

test('garbage values are refused', () => {
  for (const v of ['0', '-5', '1.5', 'abc']) {
    const r = probe({ XMRPAD_NETWORK: 'stagenet', XMRPAD_TEST_MIN_BUY_ATOMIC: v })
    assert.notEqual(r.status, 0, `${v} must be refused`)
  }
})
