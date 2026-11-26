// Shared plumbing for the regtest drills.
//
// Extracted because two drills now talk to the same three processes (the
// daemon, the book's wallet, the buyer wallet) and a drill that measured fees
// slightly differently from the drill next to it would be worse than useless.

export const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5192'
export const BUYER_RPC = process.env.XMRPAD_BUYER_RPC ?? 'http://127.0.0.1:38086/json_rpc'
export const BOOK_RPC = process.env.XMRPAD_WALLET_RPC_URL ?? 'http://127.0.0.1:38085/json_rpc'
export const DAEMON = process.env.XMRPAD_DAEMON_URL ?? 'http://127.0.0.1:18181/json_rpc'
export const DAEMON_BASE = DAEMON.replace(/\/json_rpc$/, '')

export const xmr = (a) => (Number(BigInt(a)) / 1e12).toFixed(9)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const sum = (list) => list.reduce((a, b) => a + BigInt(b), 0n)

export function pct(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
}

export const step = (n, t) => console.log(`\n=== ${n}. ${t} ===`)

export async function rpc(url, method, params = {}) {
  // Repeating create_address may leave an unused address, but cannot pay twice.
  const retrySafe = new Set(['create_address', 'get_height', 'get_info', 'get_address', 'get_balance', 'get_accounts', 'get_transfers', 'get_transfer_by_txid', 'get_block_count'])
  let json
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
    signal: AbortSignal.timeout(120000),
  })
      if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`)
      json = await res.json()
      break
    } catch (err) {
      // A lost transfer response is ambiguous: never replay a mutation.
      const code = String(err.cause?.code ?? '')
      if (!retrySafe.has(method) || attempt >= 4 || !/UND_ERR_SOCKET|ECONNRESET|EPIPE/.test(code)) throw err
      await sleep(200 * (attempt + 1))
    }
  }
  if (json.error) throw new Error(`${method}: ${json.error.message} (${json.error.code})`)
  return json.result
}

export const buyer = (m, p) => rpc(BUYER_RPC, m, p)
export const bookWallet = (m, p) => rpc(BOOK_RPC, m, p)
export const daemon = (m, p) => rpc(DAEMON, m, p)

/** The daemon's non-JSON-RPC endpoints, needed for transaction sizes and inputs. */
export async function daemonRaw(path, body) {
  const res = await fetch(`${DAEMON_BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return res.json()
}

/** Returns the outcome rather than throwing: a rejection is often the expected result. */
export async function apiRaw(path, options = {}) {
  // POST /api/tick and operator-only health fields need the token (audit/leak-audit.md).
  const headers = { ...(process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}), ...(options.headers ?? {}) }
  const res = await fetch(`${BOOK}${path}`, { ...options, headers })
  let body
  try {
    body = await res.json()
  } catch {
    body = { success: false, error: `non-JSON response (HTTP ${res.status})` }
  }
  return { status: res.status, ok: res.ok && body.success !== false, body }
}

export async function api(path, options = {}) {
  const r = await apiRaw(path, options)
  if (!r.ok) throw new Error(`${path}: ${r.body.error ?? r.status}`)
  return r.body.data
}

export async function mine(blocks, address) {
  // "Block not accepted" means somebody else mined onto the same tip between
  // our template and our submission — another drill, or a second session using
  // the same private chain. It is a race, not a failure, so try again on a
  // fresh template rather than tearing the whole run down.
  for (let attempt = 0; ; attempt++) {
    try {
      await daemon('generateblocks', {
        amount_of_blocks: blocks,
        wallet_address: address,
        starting_nonce: Math.floor(Math.random() * 1e6),
      })
      break
    } catch (err) {
      if (attempt >= 5 || !/not accepted|Block not accepted/i.test(String(err.message ?? err))) throw err
      await sleep(300 * (attempt + 1))
    }
  }
  await buyer('refresh').catch(() => {})
  await bookWallet('refresh').catch(() => {})
}

/**
 * Spend, mining out of the way of Monero's own lock rules if necessary.
 *
 * A wallet that has just spent has its change locked for ten blocks, so a
 * sequence of transfers from one account fails on the second one with "not
 * enough unlocked money" even though the coins are plainly there. On a real
 * network you wait; here we own the chain, so we make blocks and try again.
 * The retry only fires on that specific failure, so it cannot mask a real one.
 */
export async function spend(wallet, method, params, minerAddress, tries = 8) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      return await wallet(method, params)
    } catch (err) {
      last = err
      if (!/not enough unlocked money|not enough money|no unlocked balance/i.test(String(err.message ?? err))) throw err
      await mine(11, minerAddress)
    }
  }
  throw last
}

export async function waitFor(label, check, { tries = 60, waitMs = 1000 } = {}) {
  for (let i = 0; i < tries; i++) {
    const value = await check()
    if (value) return value
    await sleep(waitMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Run `work` over `items` with a bounded number in flight, keeping input order. */
export async function pool(items, limit, work) {
  const out = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      try {
        out[i] = { ok: true, value: await work(items[i], i) }
      } catch (err) {
        out[i] = { ok: false, error: String(err.message ?? err) }
      }
    }
  })
  await Promise.all(runners)
  return out
}

/**
 * What a transaction actually cost, taken from the chain rather than from our
 * own bookkeeping: the fee the wallet paid, the bytes the daemon stored, and
 * how many inputs and outputs it carried. Input count is the thing fees scale
 * with, so it is measured rather than assumed.
 */
export async function txEconomics(wallet, txid, accountIndex = 0) {
  const out = { txid, feeAtomic: 0n, bytes: 0, inputs: 0, outputs: 0 }
  try {
    // A wallet only finds its own transfer inside the account that made it, so
    // the account has to be named or every fee comes back as zero.
    const r = await wallet('get_transfer_by_txid', { txid, account_index: accountIndex })
    out.feeAtomic = BigInt(r.transfer?.fee ?? 0)
  } catch {
    /* the wallet may not have indexed it yet; size and shape still tell us something */
  }
  try {
    const r = await daemonRaw('/get_transactions', { txs_hashes: [txid], decode_as_json: true })
    const tx = r.txs?.[0]
    const blob = tx?.as_hex ?? r.txs_as_hex?.[0] ?? ''
    out.bytes = Math.floor(String(blob).length / 2)
    const json = tx?.as_json ?? r.txs_as_json?.[0]
    if (json) {
      const parsed = JSON.parse(json)
      out.inputs = parsed.vin?.length ?? 0
      out.outputs = parsed.vout?.length ?? 0
    }
  } catch {
    /* not fatal: the fee is the number that matters */
  }
  return out
}

/**
 * Findings, not exceptions. A drill that stops at the first surprise tells you
 * about one problem; these are meant to report every problem in one run.
 */
export function makeLedger() {
  const findings = []
  return {
    findings,
    finding(severity, title, detail) {
      findings.push({ severity, title, detail })
      console.log(`  [${severity.toUpperCase()}] ${title}: ${detail}`)
      return false
    },
    check(ok, severity, title, detail) {
      if (!ok) this.finding(severity, title, detail)
      else console.log(`  [ok] ${title}`)
      return ok
    },
    counts() {
      return {
        critical: findings.filter((f) => f.severity === 'critical').length,
        high: findings.filter((f) => f.severity === 'high').length,
        total: findings.length,
      }
    },
  }
}
