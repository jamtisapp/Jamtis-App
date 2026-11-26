// A monerod that closes kept-alive sockets.
//
// Found live on stagenet: a local monerod reset every second request that Node
// sent over a reused keep-alive socket (undici UND_ERR_SOCKET / ECONNRESET).
// The two-daemon check then read only one daemon and paused money for good,
// although both daemons were healthy. Every daemon call is a read, so one
// retry on a fresh socket after a transport-level reset is safe.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { DaemonClient } from '../server/daemon.js'

const HASH = 'ab'.repeat(32)

/** Answers the first request on each socket, then destroys the socket mid-way through the next one. */
async function flakyDaemon({ resetEvery = 2 } = {}) {
  let n = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      n++
      if (n % resetEvery === 0) {
        req.socket.destroy()
        return
      }
      const { method } = JSON.parse(body)
      const result = method === 'get_block_header_by_height' ? { block_header: { hash: HASH } } : { count: 123 }
      res.setHeader('content-type', 'application/json')
      res.setHeader('connection', 'keep-alive')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: '0', result }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/json_rpc`,
    requests: () => n,
    close: () => new Promise((r) => server.close(r)),
  }
}

test('a reset socket is retried once, so a healthy daemon is never read as down', async () => {
  const d = await flakyDaemon({ resetEvery: 2 })
  try {
    const c = new DaemonClient({ url: d.url, timeoutMs: 5000 })
    for (let i = 0; i < 6; i++) assert.equal(await c.blockHashAt(1000 + i), HASH, `read ${i}`)
  } finally {
    await d.close()
  }
})

test('a daemon that resets every request is still reported unreachable (one retry, not a loop)', async () => {
  const d = await flakyDaemon({ resetEvery: 1 })
  try {
    const c = new DaemonClient({ url: d.url, timeoutMs: 5000 })
    assert.equal(await c.blockHashAt(1000), null)
    assert.equal(d.requests(), 2, 'exactly one retry')
  } finally {
    await d.close()
  }
})
