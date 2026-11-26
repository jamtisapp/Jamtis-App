// Provider adapters and helpers (server/swap-providers.js, server/solana.js):
// exact decimal handling, the Trocador request shape and status mapping
// against a stub, the zero-dependency SOCKS5 path end to end on loopback,
// and the Solana address helpers. No network. Vectors V-SWAP23..V-SWAP26.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { TrocadorProvider, baseToDec, decToBase, normalizeTrocadorStatus, numStr, requestJson } from '../server/swap-providers.js'
import { associatedTokenAddress, base58Decode, base58Encode, isOnCurve, isSolanaAddress, USDC_MAINNET_MINT } from '../server/solana.js'

test('V-SWAP23 amounts: decimal strings to base units and back, no floats, no silent rounding', () => {
  assert.equal(decToBase('1', 9), 1_000_000_000n)
  assert.equal(decToBase('0.000000001', 9), 1n)
  assert.equal(decToBase('.5', 6), 500_000n)
  assert.throws(() => decToBase('0.0000000001', 9), /decimal places/)
  assert.equal(decToBase('0.0000000001', 9, { round: 'up' }), 1n)
  assert.equal(decToBase('0.0000000019', 9, { round: 'trunc' }), 1n)
  assert.throws(() => decToBase('1e', 9))
  assert.throws(() => decToBase('-1', 9))
  assert.throws(() => decToBase('', 9))
  assert.equal(decToBase('1.5e-3', 12), 1_500_000_000n)
  assert.equal(baseToDec(1_500_000_000n, 12), '0.0015')
  assert.equal(baseToDec(0n, 9), '0')
  assert.equal(numStr(0.1), '0.1')
  assert.equal(numStr(1.23e-7), '0.000000123')
  assert.equal(decToBase(numStr(0.30000000000000004), 12, { round: 'trunc' }), 300_000_000_000n)
})

test('V-SWAP24 Trocador: server-side calls with the API-Key header, the KYC floor, no user data; statuses normalised', async () => {
  const calls = []
  const answers = {
    new_rate: { trade_id: 'R1', provider: 'DeskA', fixed: 'True', amount_from: 1, amount_to: 0.169, quotes: { quotes: [{ provider: 'DeskA', kycrating: 'A', eta: 12 }] } },
    new_trade: { trade_id: 'T1', address_provider: 'So1Deposit', address_provider_memo: '0', address_user: '8SUB', refund_address: 'SOLREFUND', amount_from: 1, amount_to: 0.169, fixed: true, quotes: { expiresAt: '2026-10-19T12:00:00Z', support: { email: 'x', url: 'https://desk.example/help' } } },
    trade: [{ trade_id: 'T1', status: 'halted', amount_to: 0.169, details: { hashout: '' } }],
  }
  const request = async ({ url, headers, method }) => {
    const u = new URL(url)
    calls.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), headers, method })
    return { status: 200, json: answers[u.pathname.replace(/^\//, '')] }
  }
  const t = new TrocadorProvider({ apiKey: 'K-secret', request })
  const q = await t.quote({ direction: 'in', asset: 'SOL', amountFrom: '1', minKyc: 'B' })
  assert.deepEqual(q, { rateId: 'R1', desk: 'DeskA', fixed: true, amountFrom: '1', amountTo: '0.169', etaMinutes: 12, expiresAt: null })
  assert.equal(calls[0].path, '/new_rate')
  assert.equal(calls[0].headers['API-Key'], 'K-secret')
  assert.equal(calls[0].params.min_kycrating, 'B')
  assert.equal(calls[0].params.markup, '0')
  assert.equal(calls[0].params.ticker_from, 'sol')
  assert.equal(calls[0].params.ticker_to, 'xmr')
  assert.ok(!('api_key' in calls[0].params), 'the key travels in a header, never the URL')
  for (const h of Object.keys(calls[0].headers)) assert.ok(!/forwarded|client-ip|real-ip|cookie|email/i.test(h), `no user data header ${h}`)

  const c = await t.create({ direction: 'in', asset: 'SOL', rateId: 'R1', desk: 'DeskA', fixed: true, amountFrom: '1', payoutAddress: '8SUB', refundAddress: 'SOLREFUND', webhookUrl: 'https://x.example/api/swap/webhook/abc', webhookKey: 'wk', minKyc: 'B' })
  assert.equal(c.depositAddress, 'So1Deposit')
  assert.equal(c.depositMemo, '', "'0' means no memo")
  assert.equal(c.supportUrl, 'https://desk.example/help')
  assert.equal(c.expiresAt, Date.parse('2026-10-19T12:00:00Z'))
  const p = calls[1].params
  assert.equal(p.id, 'R1')
  assert.equal(p.provider, 'DeskA')
  assert.equal(p.fixed, 'True')
  assert.equal(p.refund, 'SOLREFUND')
  assert.equal(p.webhook_key, 'wk')

  const s = await t.status('T1')
  assert.equal(s.status, 'held', 'halted is a hold, not a failure')

  // A trade that echoes another payout address is refused.
  answers.new_trade = { ...answers.new_trade, address_user: '8ATTACKER' }
  await assert.rejects(t.create({ direction: 'in', asset: 'SOL', rateId: 'R1', desk: 'DeskA', fixed: true, amountFrom: '1', payoutAddress: '8SUB', refundAddress: 'SOLREFUND', minKyc: 'B' }), /different payout/)

  for (const [raw, want] of [['new', 'waiting'], ['waiting', 'waiting'], ['confirming', 'confirming'], ['sending', 'sending'], ['finished', 'finished'], ['failed', 'failed'], ['expired', 'expired'], ['halted', 'held'], ['refunded', 'refunded'], ['paid partially', 'held'], ['nonsense', null]]) {
    assert.equal(normalizeTrocadorStatus(raw), want, raw)
  }
  assert.throws(() => new TrocadorProvider({}), /API key/)
})

test('V-SWAP25 the SOCKS5 path: provider calls go through the proxy by host name (Tor resolves the onion)', async () => {
  const api = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: req.url, key: req.headers['api-key'], host: req.headers.host }))
  })
  await new Promise((r) => api.listen(0, '127.0.0.1', r))
  const names = []
  const open = new Set()
  const socks = net.createServer((c) => {
    open.add(c)
    let stage = 0
    let buf = Buffer.alloc(0)
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      if (stage === 0 && buf.length >= 3) {
        buf = buf.subarray(2 + buf[1])
        c.write(Buffer.from([5, 0]))
        stage = 1
      }
      if (stage === 1 && buf.length >= 5 && buf.length >= 7 + buf[4]) {
        names.push(buf.subarray(5, 5 + buf[4]).toString())
        stage = 2
        const up = net.connect(api.address().port, '127.0.0.1', () => {
          open.add(up)
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
          c.pipe(up)
          up.pipe(c)
        })
      }
    })
  })
  await new Promise((r) => socks.listen(0, '127.0.0.1', r))
  try {
    const onion = 'trocadorfyhlu27aefre5u7zri66gudtzdyelymftvr4yjwcxhfaqsid.onion'
    const r = await requestJson({ url: `http://${onion}/api/trade?id=1`, headers: { 'API-Key': 'k' }, socks: { host: '127.0.0.1', port: socks.address().port } })
    assert.equal(r.status, 200)
    assert.equal(r.json.path, '/api/trade?id=1')
    assert.equal(r.json.key, 'k')
    assert.deepEqual(names, [onion], 'the proxy, not this process, resolves the name')
  } finally {
    for (const s of open) s.destroy()
    socks.close()
    api.closeAllConnections()
    api.close()
  }
})

test('V-SWAP26 Solana addresses: canonical base58 of 32 bytes; the ATA is a program address off the curve', () => {
  for (let i = 0; i < 50; i += 1) {
    const b = crypto.randomBytes(32)
    if (i === 0) b[0] = 0
    assert.equal(base58Decode(base58Encode(b)).toString('hex'), b.toString('hex'))
    assert.ok(isSolanaAddress(base58Encode(b)))
  }
  assert.equal(isSolanaAddress('0OIl'), false)
  assert.equal(isSolanaAddress(base58Encode(crypto.randomBytes(31))), false)
  assert.equal(isSolanaAddress(`1${base58Encode(crypto.randomBytes(32))}`), false, 'a non-canonical leading 1')
  assert.equal(isOnCurve(Buffer.from('5866666666666666666666666666666666666666666666666666666666666666', 'hex')), true, 'the ed25519 base point')
  const owner = base58Encode(crypto.randomBytes(32))
  const ata = associatedTokenAddress(owner, USDC_MAINNET_MINT)
  assert.ok(isSolanaAddress(ata))
  assert.equal(isOnCurve(base58Decode(ata)), false)
  assert.equal(associatedTokenAddress(owner, USDC_MAINNET_MINT), ata, 'deterministic')
})
