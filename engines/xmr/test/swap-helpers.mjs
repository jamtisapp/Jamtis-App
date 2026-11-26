// Shared harness for test/swap-*.test.mjs (server/swap.js, docs/onramp.md):
// a book with balances and account protections on, the simulated wallet, the
// deterministic mock swap provider and a stub Solana RPC. No network.

import crypto from 'node:crypto'
import { protBoot } from './protections-helpers.mjs'
import { SwapDesk } from '../server/swap.js'
import { MockSwapProvider } from '../server/swap-providers.js'
import { SolanaProxy, base58Encode } from '../server/solana.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS } from './attack/helpers.mjs'

export { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS }

/** A random, canonical Solana address. */
export const solAddr = () => base58Encode(crypto.randomBytes(32))

/** A stub Solana RPC that counts its calls. */
export function stubRpc({ exists = new Set() } = {}) {
  const calls = []
  const rpc = async (method, params) => {
    calls.push({ method, params })
    if (method === 'getLatestBlockhash') return { context: { slot: 1 }, value: { blockhash: base58Encode(crypto.createHash('sha256').update(String(calls.length)).digest()), lastValidBlockHeight: 1000 + calls.length } }
    if (method === 'getAccountInfo') return { context: { slot: 1 }, value: exists.has(params[0]) ? { lamports: 1, data: ['', 'base64'] } : null }
    throw new Error(`stub rpc: no ${method}`)
  }
  return { rpc, calls, exists }
}

/**
 * A book (balances + protections), a mock provider and a desk over them.
 * `config` overrides the desk's configuration (caps, slippage, webhookBase).
 */
export function swapBoot({ config = {}, book = {}, mock = {}, rpc = stubRpc() } = {}) {
  const env = protBoot({ book: { balances: true, ...book } })
  const provider = new MockSwapProvider({ now: env.clock.now, ...mock })
  const desk = new SwapDesk(env.book, { provider, solana: new SolanaProxy({ rpc: rpc.rpc, now: env.clock.now }), now: env.clock.now, config })
  return { ...env, provider, desk, rpc }
}

/** Run the book's tick and then the desk's reconciliation. */
export async function tickAll(env) {
  await env.book.tick()
  return env.desk.tick()
}

/** Advance a mock trade one step and reconcile. */
export async function step(env, swapId, n = 1) {
  const ref = env.db.prepare('SELECT provider_ref FROM ramp_swaps WHERE id = ?').get(swapId).provider_ref
  for (let i = 0; i < n; i += 1) env.provider.advance(ref)
  await env.desk.tick()
  return env.desk.status(swapId)
}

export const refOf = (env, swapId) => env.db.prepare('SELECT * FROM ramp_swaps WHERE id = ?').get(swapId)

export async function rejects(promise, re, status) {
  try {
    await promise
  } catch (err) {
    if (re && !re.test(String(err.message))) throw new Error(`rejected with "${err.message}", expected ${re}`)
    if (status && err.status !== status) throw new Error(`rejected with status ${err.status}, expected ${status}: ${err.message}`)
    return err
  }
  throw new Error(`expected a rejection matching ${re}`)
}
