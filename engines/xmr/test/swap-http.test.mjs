// The /api/swap/* and /api/solana/* routes over HTTP (server/swap.js,
// docs/onramp.md): the fixed contract shapes, the flag-off 404, the leak
// rules, the webhook key, the Solana proxy cache and the mainnet refusal.
// Vectors V-SWAP18..V-SWAP22.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from '../server/index.js'
import { onrampMode } from '../server/config.js'
import { SwapDesk, swapConfigFromEnv } from '../server/swap.js'
import { MockSwapProvider } from '../server/swap-providers.js'
import { SolanaProxy, USDC_MAINNET_MINT, associatedTokenAddress } from '../server/solana.js'
import { refOf, solAddr, stubRpc, swapBoot } from './swap-helpers.mjs'
import { deposit, hex, keypair, pkOf, withdrawOp, XMR } from './balances-helpers.mjs'

async function serve(env, { swaps = env.desk } = {}) {
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) }, swaps })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const seen = []
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    seen.push(text)
    return { status: res.status, json: JSON.parse(text) }
  }
  return { server, call, seen, close: () => new Promise((r) => server.close(r)) }
}

test('V-SWAP18 flag off: every swap and Solana proxy route is the ordinary 404', async () => {
  const env = swapBoot()
  const h = await serve(env, { swaps: null })
  try {
    for (const [m, p] of [['POST', '/api/swap/quote'], ['POST', '/api/swap/create'], ['GET', `/api/swap/${'a'.repeat(32)}`], ['GET', '/api/solana/blockhash'], ['GET', '/api/solana/token-account'], ['POST', '/api/swap/withdraw']]) {
      const r = await h.call(m, p, m === 'POST' ? {} : undefined)
      assert.equal(r.status, 404, `${m} ${p}`)
    }
  } finally {
    await h.close()
  }
})

test('V-SWAP19 the contract over HTTP, and no provider id, rate id, desk or key in any public response', async () => {
  const env = swapBoot({ config: { webhookBase: 'https://xmrpad.example' } })
  const keys = keypair()
  await deposit(env, keys, XMR)
  const h = await serve(env)
  try {
    const q = await h.call('POST', '/api/swap/quote', { from: 'SOL', amount: '0.5', target: { kind: 'balance', balancePk: pkOf(keys) }, refundAddress: solAddr() })
    assert.equal(q.status, 200)
    assert.deepEqual(Object.keys(q.json.data).sort(), ['amountIn', 'etaMinutes', 'expectedXmrAtomic', 'expiresAt', 'from', 'minXmrAtomic', 'provider', 'quoteId'].sort())
    assert.equal(typeof q.json.data.expectedXmrAtomic, 'string')
    assert.equal(typeof q.json.data.expiresAt, 'number')
    const c = await h.call('POST', '/api/swap/create', { quoteId: q.json.data.quoteId })
    assert.equal(c.status, 200)
    assert.deepEqual(Object.keys(c.json.data).sort(), ['depositAddress', 'depositAmount', 'depositAmountBase', 'expiresAt', 'memo', 'mint', 'swapId'].sort())
    const id = c.json.data.swapId
    const s = await h.call('GET', `/api/swap/${id}`)
    assert.equal(s.status, 200)
    assert.deepEqual(Object.keys(s.json.data).sort(), ['etaMinutes', 'providerStatus', 'state', 'swapId'].sort())
    assert.equal(s.json.data.state, 'waiting_payment')
    assert.equal((await h.call('GET', `/api/swap/${'0'.repeat(32)}`)).status, 404)

    // Webhook: the per-swap key only; the call triggers a poll and trusts nothing it carries.
    const trade = env.provider.trade(refOf(env, id).provider_ref)
    assert.equal(trade.webhookUrl, `https://xmrpad.example/api/swap/webhook/${id}`)
    assert.equal((await h.call('POST', `/api/swap/webhook/${id}`, { status: 'finished' }, { 'webhook-key': 'wrong' })).status, 401)
    assert.equal((await h.call('POST', `/api/swap/webhook/${id}`, { status: 'finished' })).status, 401)
    env.provider.set(trade.ref, 'confirming')
    const w = await h.call('POST', `/api/swap/webhook/${id}`, { status: 'finished', amount_to: 999 }, { 'webhook-key': trade.webhookKey })
    assert.equal(w.status, 200)
    assert.equal(env.desk.status(id).state, 'confirming', 'the state is the provider API answer, not the webhook body')

    // Off-ramp over HTTP.
    const wq = await h.call('POST', '/api/swap/withdraw-quote', { to: 'SOL', xmrAtomic: String(XMR / 10n), destAddress: solAddr() })
    assert.equal(wq.status, 200)
    const op = withdrawOp(env, { bal: keys, amount: XMR / 10n, payoutTo: wq.json.data.depositAddress })
    const wd = await h.call('POST', '/api/swap/withdraw', { quoteId: wq.json.data.quoteId, op: hex(op) })
    assert.equal(wd.status, 200)
    assert.ok(wd.json.data.swapId)

    const policy = await h.call('GET', '/api/swap/policy')
    assert.equal(policy.json.data.provider, 'mock')

    const all = h.seen.join('\n')
    for (const secret of ['mock-trade-', 'mock-rate-', 'MockDesk', trade.webhookKey, 'provider_ref', 'providerRef', 'rate_id']) {
      assert.ok(!all.includes(secret), `public responses leak ${secret}`)
    }
    // The operator view does carry them, behind the operator token.
    assert.equal((await h.call('GET', '/api/swap/operator')).status, 503)
  } finally {
    await h.close()
  }
})

test('V-SWAP20 the Solana proxy: cached blockhash, ATA existence, validation, and 503 with no RPC', async () => {
  const owner = solAddr()
  const rpc = stubRpc({ exists: new Set([associatedTokenAddress(owner, USDC_MAINNET_MINT)]) })
  const env = swapBoot({ rpc })
  const h = await serve(env)
  try {
    const a = await h.call('GET', '/api/solana/blockhash')
    const b = await h.call('GET', '/api/solana/blockhash')
    assert.equal(a.status, 200)
    assert.deepEqual(Object.keys(a.json.data).sort(), ['blockhash', 'lastValidBlockHeight'])
    assert.deepEqual(a.json.data, b.json.data)
    assert.equal(rpc.calls.filter((c) => c.method === 'getLatestBlockhash').length, 1, 'served from the 10 s cache')
    env.clock.advance(11_000)
    await h.call('GET', '/api/solana/blockhash')
    assert.equal(rpc.calls.filter((c) => c.method === 'getLatestBlockhash').length, 2)
    const yes = await h.call('GET', `/api/solana/token-account?owner=${owner}&mint=${USDC_MAINNET_MINT}`)
    assert.deepEqual(yes.json.data, { exists: true })
    const no = await h.call('GET', `/api/solana/token-account?owner=${solAddr()}&mint=${USDC_MAINNET_MINT}`)
    assert.deepEqual(no.json.data, { exists: false })
    assert.equal((await h.call('GET', `/api/solana/token-account?owner=bad&mint=${USDC_MAINNET_MINT}`)).status, 400)
  } finally {
    await h.close()
  }
  const bare = swapBoot()
  bare.desk.solana = new SolanaProxy()
  const h2 = await serve(bare)
  try {
    assert.equal((await h2.call('GET', '/api/solana/blockhash')).status, 503)
  } finally {
    await h2.close()
  }
  // The upstream budget.
  const tight = new SolanaProxy({ rpc: stubRpc().rpc, upstreamPerMinute: 1, blockhashTtlMs: 0 })
  await tight.blockhash()
  await assert.rejects(tight.blockhash(), /busy/)
})

test('V-SWAP21 mainnet refuses mock and sim; the configuration refuses an onion URL without a SOCKS proxy', () => {
  assert.throws(() => onrampMode('mock', 'mainnet'), /refused on mainnet/)
  assert.throws(() => onrampMode('sim', 'mainnet'), /refused on mainnet/)
  assert.equal(onrampMode('trocador', 'mainnet'), 'trocador')
  assert.equal(onrampMode('off', 'mainnet'), 'off')
  assert.throws(() => onrampMode('changenow', 'stagenet'), /must be one of/)
  const env = swapBoot()
  assert.throws(() => new SwapDesk(env.book, { provider: new MockSwapProvider(), config: { network: 'mainnet' } }), /refused on mainnet/)
  assert.throws(() => swapConfigFromEnv({ XMRPAD_ONRAMP_URL: 'http://trocadorfyhlu27aefre5u7zri66gudtzdyelymftvr4yjwcxhfaqsid.onion/api/' }), /SOCKS/)
  assert.equal(swapConfigFromEnv({ XMRPAD_ONRAMP_URL: 'http://trocadorfyhlu27aefre5u7zri66gudtzdyelymftvr4yjwcxhfaqsid.onion/api/', XMRPAD_ONRAMP_SOCKS: '127.0.0.1:9050' }).socks.port, 9050)
  assert.throws(() => swapConfigFromEnv({ XMRPAD_ONRAMP_URL: 'http://api.example/' }, { network: 'mainnet' }), /https/)
  assert.throws(() => swapConfigFromEnv({ XMRPAD_ONRAMP_MIN_KYC: 'E' }), /A, B, C, D/)
  assert.throws(() => swapConfigFromEnv({ XMRPAD_ONRAMP_MARKUP: '5' }), /MARKUP/)
  assert.throws(() => swapConfigFromEnv({ XMRPAD_SWAP_MAX_ATOMIC: '1.5' }), /whole number/)
  assert.equal(swapConfigFromEnv({ XMRPAD_PUBLIC_ORIGIN: 'http://insecure.example' }).webhookBase, '', 'no webhook over plain http')
})

test('V-SWAP22 the mock dev controls need the operator token', async () => {
  const env = swapBoot()
  const keys = keypair()
  await deposit(env, keys, XMR)
  const c = await env.desk.create({ quoteId: (await env.desk.quote({ from: 'SOL', amount: '1', target: { kind: 'balance', balancePk: pkOf(keys) }, refundAddress: solAddr() })).quoteId })
  const prev = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = 'swap-test-token'
  const h = await serve(env)
  try {
    assert.equal((await h.call('POST', '/api/swap/mock/advance', { swapId: c.swapId })).status, 401)
    const ok = await h.call('POST', '/api/swap/mock/advance', { swapId: c.swapId }, { 'x-operator-token': 'swap-test-token' })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.data.state, 'confirming')
    const view = await h.call('GET', '/api/swap/operator', undefined, { 'x-operator-token': 'swap-test-token' })
    assert.equal(view.status, 200)
    assert.ok(view.json.data.swaps.some((s) => s.swapId === c.swapId && s.providerRef))
  } finally {
    if (prev === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = prev
    await h.close()
  }
})
