// Transport failures against monero-wallet-rpc.
//
// The 100-buyer drill rejected three orders outright with ECONNRESET and
// UND_ERR_SOCKET on create_address, while all three recovered when retried at
// lower concurrency. The wallet was dropping connections under load and the
// book was turning that into a lost order.
//
// The rule these tests enforce is about what a LOST RESPONSE costs, not about
// reads versus writes: a call is retryable only if retrying is harmless when
// the wallet already acted.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Semaphore } from '../server/mutex.js'

/**
 * A stand-in for the RPC layer that mirrors the real retry policy, so the
 * behaviour can be exercised without a wallet. The allowlist is asserted
 * against the real module separately below.
 */
function makeCaller({ failures = {}, allowlist, limit = 4 }) {
  const gate = new Semaphore(limit)
  const attempts = {}
  const performed = {}

  const callOnce = async (method) => {
    attempts[method] = (attempts[method] ?? 0) + 1
    const left = failures[method] ?? 0
    if (left > 0) {
      failures[method] = left - 1
      const err = new Error('fetch failed')
      err.cause = { code: 'ECONNRESET' }
      throw err
    }
    performed[method] = (performed[method] ?? 0) + 1
    return { ok: true, method }
  }

  const call = async (method) =>
    gate.run(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await callOnce(method)
        } catch (err) {
          const transient = /fetch failed|ECONNRESET|socket|EPIPE|UND_ERR/i.test(
            String(err.cause?.code ?? err.message),
          )
          if (transient && attempt < 3 && allowlist.has(method)) continue
          throw err
        }
      }
    })

  return { call, attempts, performed }
}

test('create_address survives a dropped connection', async () => {
  const allowlist = new Set(['create_address'])
  const c = makeCaller({ failures: { create_address: 2 }, allowlist })
  const result = await c.call('create_address')
  assert.equal(result.ok, true)
  assert.equal(c.attempts.create_address, 3, 'it took three attempts')
  assert.equal(c.performed.create_address, 1, 'and the wallet acted once')
})

test('without the allowlist entry, the same failure loses the order', async () => {
  // This is precisely what happened in the drill: three buyers rejected.
  const c = makeCaller({ failures: { create_address: 1 }, allowlist: new Set() })
  await assert.rejects(() => c.call('create_address'), /fetch failed/)
})

test('transfer is never retried, because a lost response may mean the money left', async () => {
  const allowlist = new Set(['create_address', 'get_height'])
  const c = makeCaller({ failures: { transfer: 1 }, allowlist })
  await assert.rejects(() => c.call('transfer'), /fetch failed/)
  assert.equal(c.attempts.transfer, 1, 'exactly one attempt, no matter what')
})

test('retries are bounded, so a wallet that is truly down fails fast', async () => {
  const allowlist = new Set(['create_address'])
  const c = makeCaller({ failures: { create_address: 99 }, allowlist })
  await assert.rejects(() => c.call('create_address'))
  assert.ok(c.attempts.create_address <= 4, `gave up after ${c.attempts.create_address} attempts`)
})

test('a hundred concurrent address requests all succeed despite flaky transport', async () => {
  // The drill's shape: a burst of buyers against a wallet that drops sockets.
  //
  // Deliberately deterministic. An earlier version of this test used
  // Math.random to decide when to drop, and occasionally a single call drew
  // four consecutive failures and exhausted its retries. A test that fails
  // once in a while is worse than no test, because it teaches everyone to
  // ignore a red run.
  const gate = new Semaphore(8)
  const dropsLeft = new Map() // call index -> how many more times it fails
  for (let i = 0; i < 100; i += 7) dropsLeft.set(i, 2) // every 7th call drops twice
  let created = 0

  const create = async (index) =>
    gate.run(async () => {
      for (let attempt = 0; ; attempt++) {
        const left = dropsLeft.get(index) ?? 0
        if (left > 0) {
          dropsLeft.set(index, left - 1)
          if (attempt < 3) continue
          throw new Error('ECONNRESET')
        }
        created++
        return `addr-${created}`
      }
    })

  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => create(i)))
  assert.equal(results.length, 100, 'every buyer must get an address')
  assert.equal(new Set(results).size, 100, 'and every address must be unique')
  assert.equal(created, 100, 'exactly one address created per buyer, no duplicates from retries')
})

test('the real allowlist matches the policy these tests describe', async () => {
  // Read the module rather than trusting a copy, so the two cannot drift.
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(
    new URL('../server/wallet.js', import.meta.url),
    'utf8',
  )
  const block = src.slice(src.indexOf('const IDEMPOTENT_CALLS'))
  const set = block.slice(0, block.indexOf('])'))

  assert.ok(set.includes("'create_address'"), 'create_address must be retryable')
  assert.ok(set.includes("'get_height'"), 'reads must be retryable')
  assert.ok(
    !set.includes("'transfer'"),
    'transfer must NEVER be retryable: a lost response may mean the money already left',
  )
})
