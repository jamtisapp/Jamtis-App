// A lying daemon must not be able to set prices or rewrite the book's memory.
//
// monerod is reached over unauthenticated plaintext HTTP, so these tests run
// the real DaemonClient against a real local HTTP server that answers whatever
// the test tells it to — the same shape as the red team's rt/fakedaemon.mjs.
// Nothing is stubbed inside the client.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { DaemonClient, FEE_PER_BYTE_MAX, FEE_PER_BYTE_MIN } from '../server/daemon.js'

/** Start a fake monerod. `answers` maps a JSON-RPC method to a result object. */
async function fakeDaemon(answers) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const { method, params } = JSON.parse(body)
      const answer = answers[method]
      const result = typeof answer === 'function' ? answer(params) : answer
      res.setHeader('content-type', 'application/json')
      // Raw JSON text so a test can send numbers JSON.stringify cannot make.
      const text = typeof result === 'string' ? result : JSON.stringify(result)
      res.end(`{"jsonrpc":"2.0","id":"0","result":${text}}`)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/json_rpc`
  return { url, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('H3b: an enormous fee estimate is clamped to the plausible band', async (t) => {
  const d = await fakeDaemon({
    get_fee_estimate: '{"fee": 1000000000000000000000000000000, "status": "OK"}',
  })
  t.after(d.close)
  const c = new DaemonClient({ url: d.url })
  const perByte = await c.feePerByteAtomic()
  assert.equal(perByte, FEE_PER_BYTE_MAX)
  // The client reads JSON integers exactly (server/jsonbig.js), so the figure
  // it reports is the one the daemon sent, not a double's rounding of it.
  assert.equal(c.status().lastClamp.reported, '1000000000000000000000000000000')
  assert.equal(c.status().lastClamp.used, String(FEE_PER_BYTE_MAX))
})

test('H3a: a fee of 1 is clamped up to the band floor', async (t) => {
  const d = await fakeDaemon({ get_fee_estimate: { fee: 1, status: 'OK' } })
  t.after(d.close)
  const c = new DaemonClient({ url: d.url })
  assert.equal(await c.feePerByteAtomic(), FEE_PER_BYTE_MIN)
  assert.ok(c.status().lastClamp, 'the clamp is visible in health')
})

test('H3d: a block hash that is not 64 hex characters is refused', async (t) => {
  const real = 'A1'.repeat(32)
  const d = await fakeDaemon({
    get_block_header_by_height: ({ height }) => ({
      block_header: { hash: height === 1 ? 'x' : height === 2 ? 'ab'.repeat(33) : real },
    }),
  })
  t.after(d.close)
  const c = new DaemonClient({ url: d.url })
  assert.equal(await c.blockHashAt(1), null, 'a one-character "hash" is a blind spot')
  assert.equal(await c.blockHashAt(2), null, 'so is 66 hex characters')
  assert.match(c.status().lastError, /implausible block hash/)
  assert.equal(await c.blockHashAt(3), real.toLowerCase(), 'a real hash is accepted, normalised')
})

test('H3c: an absurd block count is refused before it reaches the reorg trail', async (t) => {
  let count = '1e15'
  const d = await fakeDaemon({ get_block_count: () => `{"count": ${count}, "status": "OK"}` })
  t.after(d.close)
  const c = new DaemonClient({ url: d.url })
  assert.equal(await c.tipHeight(), null)
  assert.match(c.status().lastError, /implausible block count/)
  count = '3000041'
  assert.equal(await c.tipHeight(), 3_000_040)
})

test('a real regtest fee estimate passes through the band untouched', async (t) => {
  const d = await fakeDaemon({
    get_fee_estimate: { fee: 1_200_000, fees: [1_200_000, 4_700_000, 19_000_000, 240_000_000] },
  })
  t.after(d.close)
  const c = new DaemonClient({ url: d.url })
  assert.equal(await c.feePerByteAtomic(), 1_200_000n)
  assert.equal(c.status().lastClamp, null)
})
