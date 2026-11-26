import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { RpcWallet } from '../server/wallet.js'
import { jsonRpc } from '../tools/deploy-preflight.mjs'

const USER = 'xmrpad'
const PASS = 'test-only-wallet-password'
const REALM = 'monero-rpc'
const NONCE = 'test-nonce'

function fields(header) {
  const out = {}
  for (const m of String(header).replace(/^Digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3]
  }
  return out
}

test('RpcWallet accepts monero-wallet-rpc combined MD5 and MD5-sess challenges', async (t) => {
  const challengedSockets = new WeakSet()
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization
    if (!auth) {
      challengedSockets.add(req.socket)
      res.setHeader('www-authenticate', [
        `Digest qop="auth",algorithm=MD5,realm="${REALM}",nonce="${NONCE}",stale=false`,
        `Digest qop="auth",algorithm=MD5-sess,realm="${REALM}",nonce="${NONCE}",stale=false`,
      ])
      res.writeHead(401).end()
      return
    }
    const f = fields(auth)
    const md5 = (value) => crypto.createHash('md5').update(value).digest('hex')
    const expected = md5(`${md5(`${USER}:${REALM}:${PASS}`)}:${NONCE}:${f.nc}:${f.cnonce}:${f.qop}:${md5(`POST:${f.uri}`)}`)
    if (!challengedSockets.has(req.socket) || f.algorithm !== 'MD5' || f.response !== expected) {
      res.writeHead(401).end()
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end('{"jsonrpc":"2.0","id":"0","result":{"height":123}}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))

  const wallet = new RpcWallet({ url: `http://127.0.0.1:${server.address().port}/json_rpc`, user: USER, pass: PASS })
  assert.equal(await wallet.height(), 123)
})

test('deployment preflight digest RPC keeps the challenged socket alive', async (t) => {
  const challengedSockets = new WeakSet()
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization
    if (!auth) {
      challengedSockets.add(req.socket)
      res.setHeader('www-authenticate', [
        `Digest qop="auth",algorithm=MD5,realm="${REALM}",nonce="${NONCE}",stale=false`,
        `Digest qop="auth",algorithm=MD5-sess,realm="${REALM}",nonce="${NONCE}",stale=false`,
      ])
      res.writeHead(401).end()
      return
    }
    const f = fields(auth)
    const md5 = (value) => crypto.createHash('md5').update(value).digest('hex')
    const expected = md5(`${md5(`${USER}:${REALM}:${PASS}`)}:${NONCE}:${f.nc}:${f.cnonce}:${f.qop}:${md5(`POST:${f.uri}`)}`)
    if (!challengedSockets.has(req.socket) || f.algorithm !== 'MD5' || f.response !== expected) {
      res.writeHead(401).end()
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end('{"jsonrpc":"2.0","id":"0","result":{"height":456}}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))

  const result = await jsonRpc(globalThis.fetch, `http://127.0.0.1:${server.address().port}/json_rpc`, 'get_height', {}, { user: USER, pass: PASS })
  assert.equal(result.result.height, 456)
  assert.equal(result.authChallenged, true)
})
