// The concurrency fix.
//
// A 100-buyer drill on the private chain showed ten concurrent exits paying out
// 1.7x the reserve they were drawing on: each read the reserve, awaited, and
// then wrote a value derived from a figure that was already stale. That is a
// lost update, and on this codebase it is a fund-loss bug.
//
// These tests reproduce the shape of that failure and prove the lock prevents
// it, rather than merely asserting that a lock exists.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Semaphore, lockCount, withLock } from '../server/mutex.js'

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

test('without a lock, read-modify-write loses updates', async () => {
  // The control case. If this ever stops failing, the test below proves nothing.
  let reserve = 1_000n
  const spend = async (amount) => {
    const seen = reserve
    await tick(1)
    reserve = seen - amount
  }
  await Promise.all([spend(100n), spend(100n), spend(100n)])
  assert.notEqual(reserve, 700n, 'the unguarded version is expected to lose updates')
})

test('with a lock, every update lands', async () => {
  let reserve = 1_000n
  const spend = (amount) =>
    withLock('asset:x', async () => {
      const seen = reserve
      await tick(1)
      reserve = seen - amount
    })
  await Promise.all([spend(100n), spend(100n), spend(100n)])
  assert.equal(reserve, 700n, 'all three deductions must be applied')
})

test('the overpay shape is prevented: ten concurrent exits cannot exceed the reserve', async () => {
  let reserve = 1_000n
  let paid = 0n

  const exit = (want) =>
    withLock('asset:y', async () => {
      const available = reserve
      await tick(1) // the gap where the original bug lived
      const amount = want <= available ? want : available
      reserve = available - amount
      paid += amount
    })

  await Promise.all(Array.from({ length: 10 }, () => exit(200n)))

  assert.equal(paid, 1_000n, 'exactly the reserve is paid out, never more')
  assert.equal(reserve, 0n)
  assert.ok(paid <= 1_000n, `paid ${paid} against a reserve of 1000`)
})

test('different keys do not wait on each other', async () => {
  const order = []
  const slow = withLock('a', async () => {
    await tick(30)
    order.push('slow')
  })
  const fast = withLock('b', async () => {
    order.push('fast')
  })
  await Promise.all([slow, fast])
  assert.deepEqual(order, ['fast', 'slow'], 'a busy market must not block a quiet one')
})

test('the same key runs strictly in order', async () => {
  const order = []
  const jobs = [30, 1, 1].map((ms, i) =>
    withLock('same', async () => {
      await tick(ms)
      order.push(i)
    }),
  )
  await Promise.all(jobs)
  assert.deepEqual(order, [0, 1, 2], 'queued sections must run in the order they were queued')
})

test('a failing section does not release everything queued behind it', async () => {
  const order = []
  const failing = withLock('k', async () => {
    order.push('start')
    await tick(5)
    throw new Error('boom')
  })
  const after = withLock('k', async () => {
    order.push('after')
  })

  await assert.rejects(() => failing, /boom/)
  await after
  assert.deepEqual(order, ['start', 'after'], 'the next section still runs, and only after')
})

test('a rejected section does not become an unhandled rejection', async () => {
  // The tail promise is deliberately separate and always settled. Attaching
  // bookkeeping to the caller's promise would turn a handled failure into an
  // unhandled one and, in Node, crash the process.
  let unhandled = null
  const onUnhandled = (err) => {
    unhandled = err
  }
  process.on('unhandledRejection', onUnhandled)

  await assert.rejects(
    () => withLock('u', async () => { throw new Error('handled') }),
    /handled/,
  )
  await tick(20)
  process.off('unhandledRejection', onUnhandled)
  assert.equal(unhandled, null, 'a handled rejection must not surface as unhandled')
})

test('keys are forgotten once nothing is queued behind them', async () => {
  const before = lockCount()
  await withLock('temporary', async () => {})
  await tick(10)
  assert.ok(
    lockCount() <= before,
    'a long-lived process must not keep one promise per market forever',
  )
})

// ---------------------------------------------------------------- semaphore

test('a semaphore bounds how many things run at once', async () => {
  const sem = new Semaphore(3)
  let active = 0
  let peak = 0

  await Promise.all(
    Array.from({ length: 20 }, () =>
      sem.run(async () => {
        active++
        peak = Math.max(peak, active)
        await tick(2)
        active--
      }),
    ),
  )

  assert.ok(peak <= 3, `peak concurrency was ${peak}, above the limit of 3`)
  assert.equal(active, 0, 'everything must release')
})

test('a semaphore releases its slot when the work throws', async () => {
  const sem = new Semaphore(1)
  await assert.rejects(() => sem.run(async () => { throw new Error('nope') }), /nope/)
  // If the slot leaked, this would hang rather than resolve.
  let ran = false
  await sem.run(async () => {
    ran = true
  })
  assert.equal(ran, true, 'a failed job must not permanently consume a slot')
})

test('a semaphore of one is a plain lock', async () => {
  const sem = new Semaphore(1)
  const order = []
  await Promise.all([
    sem.run(async () => {
      await tick(20)
      order.push('first')
    }),
    sem.run(async () => {
      order.push('second')
    }),
  ])
  assert.deepEqual(order, ['first', 'second'])
})

test('backpressure is visible rather than silent', async () => {
  const sem = new Semaphore(2)
  await Promise.all(Array.from({ length: 10 }, () => sem.run(() => tick(2))))
  assert.ok(
    sem.maxQueued > 0,
    'the high-water mark exists so a queue building up can be seen, not guessed at',
  )
})
