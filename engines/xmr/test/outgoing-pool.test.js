// monero-wallet-rpc's get_transfers `pool` list is INCOMING unconfirmed money;
// our own unconfirmed sends are under `pending`. Found by the stagenet payout
// load test: with 16 order deposits sitting in the mempool, outgoingTransfers()
// reported them as money the book sent, the reconciliation's outflow check saw
// 16 "outgoing transfers the book did not send" and froze new money.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { RpcWallet } from '../server/wallet.js'

test('outgoingTransfers counts confirmed and pending sends, never incoming mempool deposits', async (t) => {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const p = JSON.parse(body).params ?? {}
      const result = {}
      if (p.out) result.out = [{ txid: 'sent1', amount: 10, fee: 1, height: 100, timestamp: 1, type: 'out', destinations: [{ address: 'A', amount: 10 }] }]
      if (p.pending) result.pending = [{ txid: 'sending1', amount: 20, fee: 1, height: 0, timestamp: 2, type: 'pending', destinations: [{ address: 'B', amount: 20 }] }]
      if (p.pool) result.pool = [{ txid: 'deposit-in-mempool', amount: 320, height: 0, timestamp: 3, type: 'pool', subaddr_index: { major: 0, minor: 9 } }]
      if (p.in) result.in = []
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: '0', result }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const w = new RpcWallet({ url: `http://127.0.0.1:${server.address().port}/json_rpc` })
  const out = await w.outgoingTransfers()
  const ids = out.map((o) => o.txid).sort()
  assert.deepEqual(ids, ['sending1', 'sent1'], 'an incoming mempool deposit is not an outgoing transfer')
  assert.equal(out.find((o) => o.txid === 'sending1').pending, true)
  assert.equal(out.find((o) => o.txid === 'sent1').pending, false)

  // And the mirror image: our own pending send is not money arriving.
  const inc = await w.incomingFor(9)
  assert.deepEqual(inc.map((i) => i.txid), ['deposit-in-mempool'], 'a pending send of ours is not an incoming payment')
  const all = await w.incomingTransfers()
  assert.ok(!all.some((i) => i.txid === 'sending1'), 'incomingTransfers ignores our own pending sends')
})
