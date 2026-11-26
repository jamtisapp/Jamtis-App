#!/usr/bin/env node
// Read-only go-live preflight for a mainnet book (docs/deploy.md, "Preflight").
//
// Run it on the server, as the book's own user, before opening and after every
// change to the environment:
//
//   node tools/deploy-preflight.mjs --env-file /etc/xmrpad/book.env \
//     --universe-env /etc/universe/universe.env --seed 0.4 [--book-url http://127.0.0.1:5190]
//
// It reads the environment, files, both daemons, monero-wallet-rpc and the
// universe social server. It never writes, never opens a wallet, never sends
// money and never prints a secret: secrets appear only as their length and an
// 8-hex sha256 fingerprint, and every line is scrubbed of every secret value
// before it is printed. Exit 0: no FAIL. Exit 1: at least one FAIL. Exit 2:
// the command line was wrong.
//
// Zero dependencies, one file: copy it to the server on its own if the
// deployed tree is a clean export without tools/.

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Every environment variable server/ reads. test/deploy-env-doc.test.js keeps
 * this list, the table in docs/deploy.md and the server code identical.
 */
export const KNOWN_ENV = Object.freeze([
  'HOST',
  'PORT',
  'XMRPAD_ACCOUNTS',
  'XMRPAD_ACCOUNTS_DB',
  'XMRPAD_ACCOUNT_SECRET',
  'XMRPAD_ALLOWLIST_FILE',
  'XMRPAD_ALLOW_INTEGRATED',
  'XMRPAD_BACKED_CHARACTERS',
  'XMRPAD_BACKED_CHARACTERS_MAINNET',
  'XMRPAD_BALANCES',
  'XMRPAD_BALANCES_MAINNET',
  'XMRPAD_BATCH_MAX',
  'XMRPAD_BATCH_PAYOUTS',
  'XMRPAD_BUY_TX_BYTES',
  'XMRPAD_CHANGENOW_LINK_ID',
  'XMRPAD_CONFIRMATIONS',
  'XMRPAD_CREATE_FEE_TTL_MS',
  'XMRPAD_CREATE_FEE_WAIVERS',
  'XMRPAD_DAEMON_RPC',
  'XMRPAD_DAEMON_TIP_TOLERANCE',
  'XMRPAD_DAEMON_URL_2',
  'XMRPAD_DB',
  'XMRPAD_DIRECTORY_DB',
  'XMRPAD_ESCROW_MIN_GOAL_BUYS',
  'XMRPAD_EXIT_FINALITY',
  'XMRPAD_GUARDIANS',
  'XMRPAD_HALT',
  'XMRPAD_HOT_OUTPUTS_TARGET',
  'XMRPAD_HOT_OUTPUT_ATOMIC',
  'XMRPAD_HOT_OUTPUT_FLOOR_ATOMIC',
  'XMRPAD_LOOPBACK_EXEMPT',
  'XMRPAD_MAIL',
  'XMRPAD_MAIL_FROM',
  'XMRPAD_MAIL_SPOOL',
  'XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC',
  'XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC',
  'XMRPAD_MAX_ORDER_ATOMIC',
  'XMRPAD_MEDIA_DIR',
  'XMRPAD_NETWORK',
  'XMRPAD_OFFRAMP_MIN_KYC',
  'XMRPAD_ONRAMP',
  'XMRPAD_ONRAMP_API_KEY',
  'XMRPAD_ONRAMP_MARKUP',
  'XMRPAD_ONRAMP_MIN_KYC',
  'XMRPAD_ONRAMP_SOCKS',
  'XMRPAD_ONRAMP_TTL_BLOCKS',
  'XMRPAD_ONRAMP_URL',
  'XMRPAD_OPERATOR_KEY',
  'XMRPAD_OPERATOR_TOKEN',
  'XMRPAD_OPLOG',
  'XMRPAD_OPLOG_EXPORT_MS',
  'XMRPAD_ORDER_TTL_BLOCKS',
  'XMRPAD_OWNER_KEYS',
  'XMRPAD_PAIR_POOLS',
  'XMRPAD_PAIR_POOLS_MAINNET',
  'XMRPAD_POOL_LP_FEE',
  'XMRPAD_REFERRALS_V2',
  'XMRPAD_TERMINAL_ORDERS',
  'XMRPAD_TERMINAL_ORDERS_MAINNET',
  'XMRPAD_PAYOUT_TX_BYTES',
  'XMRPAD_PROBE',
  'XMRPAD_PUBLIC_ORIGIN',
  'XMRPAD_RECONCILE_LEDGER_MS',
  'XMRPAD_RECONCILE_STATE_MS',
  'XMRPAD_REFUNDS_PER_HEIGHT',
  'XMRPAD_RULES_NOTICE_HOURS',
  'XMRPAD_PHASE',
  'XMRPAD_OWNER_BALANCE_PK',
  'XMRPAD_SENDMAIL',
  'XMRPAD_SENDMAIL_ARGS',
  'XMRPAD_SNAPSHOT_DIR',
  'XMRPAD_SNAPSHOT_EVERY_MS',
  'XMRPAD_SNAPSHOT_KEY',
  'XMRPAD_SNAPSHOT_MIRROR_DIR',
  'XMRPAD_SOCIAL',
  'XMRPAD_SOCIAL_TG_URL',
  'XMRPAD_SOCIAL_TOKEN',
  'XMRPAD_SOCIAL_URL',
  'XMRPAD_SOLANA_RPC',
  'XMRPAD_SOLANA_USDC_MINT',
  'XMRPAD_SWAP_DAY_ATOMIC',
  'XMRPAD_SWAP_MAX_ATOMIC',
  'XMRPAD_SWAP_SLIPPAGE_BPS',
  'XMRPAD_SYMBOL_EXCLUSIVE',
  'XMRPAD_TELEGRAM_BOT_TOKEN',
  'XMRPAD_TELEGRAM_CHAT_ID',
  'XMRPAD_TEST_CHAR_MIN_PRICE_ATOMIC',
  'XMRPAD_TEST_CREATE_FEE_ATOMIC',
  'XMRPAD_TEST_CREATOR_TRANSFER_DELAY_SECONDS',
  'XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC',
  'XMRPAD_TEST_MIN_BUY_ATOMIC',
  'XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS',
  'XMRPAD_TEST_PAIR_FEE_ATOMIC',
  'XMRPAD_TRANSFERS_TO_OTHERS',
  'XMRPAD_TRUST_PROXY',
  'XMRPAD_UNPAID_MARKETS_PER_CLIENT',
  'XMRPAD_VAULT_ADDRESS',
  'XMRPAD_VAULT_RPC',
  'XMRPAD_WALLET',
  'XMRPAD_WALLET_MAX_INFLIGHT',
  'XMRPAD_WALLET_RPC_PASS',
  'XMRPAD_WALLET_RPC_URL',
  'XMRPAD_WALLET_RPC_USER',
  'XMRPAD_WATCH_MS',
])

/** Variables whose values are secrets: never printed, scrubbed from every line. */
export const SECRET_ENV = Object.freeze([
  'XMRPAD_OPERATOR_TOKEN',
  'XMRPAD_SNAPSHOT_KEY',
  'XMRPAD_ACCOUNT_SECRET',
  'XMRPAD_SOCIAL_TOKEN',
  'XMRPAD_WALLET_RPC_PASS',
  'XMRPAD_TELEGRAM_BOT_TOKEN',
  'XMRPAD_ONRAMP_API_KEY',
])

/** What the go-live launch intends (docs/deploy.md, "Flags for this launch"). `--expect NAME=on|off` overrides one. */
export const GO_LIVE_FLAGS = Object.freeze({
  XMRPAD_BACKED_CHARACTERS: 'on',
  XMRPAD_ACCOUNTS: 'on',
  XMRPAD_SOCIAL: 'on',
  XMRPAD_BALANCES: 'off',
  XMRPAD_TRANSFERS_TO_OTHERS: 'off',
  XMRPAD_PAIR_POOLS: 'off',
  XMRPAD_REFERRALS_V2: 'off',
  XMRPAD_TERMINAL_ORDERS: 'off',
  XMRPAD_ONRAMP: 'off',
})

/** The caps table of docs/mainnet-poc-plan.md, atomic units. */
export const POC_CAPS = Object.freeze({
  '0.4': { XMRPAD_MAX_ORDER_ATOMIC: '20000000000', XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: '500000000000', XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: '550000000000' },
  '0.1': { XMRPAD_MAX_ORDER_ATOMIC: '5000000000', XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: '130000000000', XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: '140000000000' },
})

const MAINNET_MIN_CONFIRMATIONS = 10
const MAINNET_MIN_EXIT_FINALITY = 15
const MAINNET_MIN_RULES_NOTICE_HOURS = 48
const MIN_BUY_ATOMIC = 1_000_000_000n
const ACK = 'i-understand'
const DAEMON_NETTYPE = { mainnet: 'mainnet', stagenet: 'stagenet', testnet: 'testnet', regtest: 'fakechain' }

/** Numeric settings: [min, max] when set. Unset means the server default. */
const NUMERIC = {
  PORT: [1, 65535],
  XMRPAD_WALLET_MAX_INFLIGHT: [1, 22],
  XMRPAD_ORDER_TTL_BLOCKS: [10, 100_000],
  XMRPAD_WATCH_MS: [1000, 120_000],
  XMRPAD_REFUNDS_PER_HEIGHT: [1, 1000],
  XMRPAD_UNPAID_MARKETS_PER_CLIENT: [1, 1000],
  XMRPAD_HOT_OUTPUTS_TARGET: [0, 240],
  XMRPAD_BATCH_MAX: [1, 15],
  XMRPAD_PAYOUT_TX_BYTES: [500, 100_000],
  XMRPAD_BUY_TX_BYTES: [500, 100_000],
  XMRPAD_ESCROW_MIN_GOAL_BUYS: [1, 1_000_000],
  XMRPAD_ONRAMP_TTL_BLOCKS: [0, 100_000],
  XMRPAD_CREATE_FEE_TTL_MS: [60_000, 30 * 24 * 3_600_000],
  XMRPAD_DAEMON_TIP_TOLERANCE: [0, 50],
  XMRPAD_SNAPSHOT_EVERY_MS: [60_000, 24 * 3_600_000],
  XMRPAD_RECONCILE_STATE_MS: [10_000, 24 * 3_600_000],
  XMRPAD_OPLOG_EXPORT_MS: [1_000, 3_600_000],
  XMRPAD_RECONCILE_LEDGER_MS: [1_000, 3_600_000],
}

// ------------------------------------------------------------------ helpers

const PASS = 'PASS'
const WARN = 'WARN'
const FAIL = 'FAIL'
const SKIP = 'SKIP'

export const fingerprint = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8)
const describeSecret = (value) => `${String(value).length} chars, fp ${fingerprint(value)}`

/** systemd EnvironmentFile syntax, the subset the runbook uses: KEY=VALUE, # or ; comments, optional quotes. */
export function parseEnvFile(text) {
  const out = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))) value = value.slice(1, -1)
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = value
  }
  return out
}

/**
 * What is wrong with a POSIX mode for a file of this kind, or null.
 * secret: no group or other bits at all (600/400). private: nothing for others
 * (640, 750). integrity: at least not writable by others.
 */
export function permProblem(mode, kind) {
  const m = mode & 0o777
  const oct = m.toString(8).padStart(3, '0')
  if (m & 0o002) return `mode ${oct}: writable by anyone on the machine`
  if (kind === 'secret' && m & 0o077) return `mode ${oct}: readable by group or others (want 600 or 400)`
  if (kind === 'private' && m & 0o007) return `mode ${oct}: readable by others (want 640/750 or tighter)`
  return null
}

const isLoopbackHost = (h) => ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(h)
const isPrivateHost = (h) =>
  isLoopbackHost(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || /^\[f[cd]/i.test(h)

function parseUrl(raw) {
  try {
    return new URL(String(raw))
  } catch {
    return null
  }
}
/** A URL as printed: no user, no password, no query. */
const showUrl = (u) => (u ? `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}` : '(unparseable)')

const xmr = (atomic) => {
  const a = BigInt(atomic)
  const whole = a / 1_000_000_000_000n
  const frac = (a % 1_000_000_000_000n).toString().padStart(12, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac} XMR` : `${whole} XMR`
}

function parseDigestChallenge(header) {
  if (!header || !/^digest/i.test(header)) return null
  const challenges = String(header).split(/,\s*(?=Digest\s)/i).map((entry) => {
    const out = {}
    for (const m of entry.replace(/^Digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) out[m[1].toLowerCase()] = m[2] ?? m[3]
    return out
  })
  return challenges.find((challenge) => !/-sess$/i.test(challenge.algorithm ?? '')) ?? challenges[0]
}

function digestHeader({ challenge, user, pass, method, uri }) {
  const algorithm = (challenge.algorithm ?? 'MD5').toUpperCase()
  const algo = algorithm.startsWith('SHA-256') ? 'sha256' : 'md5'
  const h = (s) => crypto.createHash(algo).update(s).digest('hex')
  const cnonce = crypto.randomBytes(8).toString('hex')
  const nc = '00000001'
  const qop = (challenge.qop ?? 'auth').split(',')[0].trim()
  const initialHa1 = h(`${user}:${challenge.realm}:${pass}`)
  const ha1 = algorithm.endsWith('-SESS') ? h(`${initialHa1}:${challenge.nonce}:${cnonce}`) : initialHa1
  const response = h(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${qop}:${h(`${method}:${uri}`)}`)
  const parts = [`username="${user}"`, `realm="${challenge.realm}"`, `nonce="${challenge.nonce}"`, `uri="${uri}"`, `qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`, `response="${response}"`]
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`)
  if (challenge.algorithm) parts.push(`algorithm=${challenge.algorithm}`)
  return `Digest ${parts.join(', ')}`
}

const errText = (err) => {
  const cause = err?.cause ? ` (${[err.cause.code, err.cause.message].filter(Boolean).join(': ')})` : ''
  return `${err?.name === 'TimeoutError' ? 'timed out' : (err?.message ?? String(err))}${cause}`
}

/** JSON-RPC 2.0 over fetch, with digest auth when a user is given. Returns { result, text, authChallenged }. */
export async function jsonRpc(fetchImpl, url, method, params, { user = '', pass = '', timeoutMs = 5000 } = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: '0', method, params })
  const u = new URL(url)
  const keepAliveAgent = user && fetchImpl === globalThis.fetch
    ? (u.protocol === 'https:' ? new https.Agent({ keepAlive: true, maxSockets: 1 }) : new http.Agent({ keepAlive: true, maxSockets: 1 }))
    : null
  const send = (extra) =>
    keepAliveAgent
      ? postWithAgent(url, { headers: { 'content-type': 'application/json', ...extra }, body, agent: keepAliveAgent, timeoutMs })
      : fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
  try {
    let res = await send({})
    let authChallenged = false
    if (res.status === 401) {
      authChallenged = true
      const challenge = parseDigestChallenge(res.headers.get('www-authenticate'))
      if (!user || !challenge) throw new Error('HTTP 401: the RPC wants a login and none is configured')
      res = await send({ authorization: digestHeader({ challenge, user, pass, method: 'POST', uri: u.pathname + u.search }) })
      if (res.status === 401) throw new Error('HTTP 401: the RPC refused the configured login')
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    const json = JSON.parse(text)
    if (json.error) throw new Error(`${method}: ${json.error.message ?? 'error'}`)
    return { result: json.result ?? {}, text, authChallenged }
  } finally {
    keepAliveAgent?.destroy()
  }
}

function postWithAgent(url, { headers, body, agent, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const transport = u.protocol === 'https:' ? https : http
    const req = transport.request(u, { method: 'POST', headers, agent }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const responseBody = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: res.statusCode ?? 0,
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
          text: async () => responseBody,
        })
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end(body)
  })
}

/** An exact integer field from raw JSON text (balances can pass 2^53). */
const rawInt = (text, field) => {
  const m = new RegExp(`"${field}"\\s*:\\s*(\\d+)`).exec(text)
  return m ? BigInt(m[1]) : null
}

function operatorPublicKey(seedHex) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seedHex, 'hex')])
  const pk = crypto.createPublicKey(crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }))
  return Buffer.from(pk.export({ format: 'jwk' }).x, 'base64url').toString('hex')
}

/** Mirrors server/accounts.js parseSecret: at least 32 bytes, hex or base64. Returns the byte count or 0. */
function accountSecretBytes(raw) {
  const s = String(raw ?? '').trim()
  let b = null
  if (/^[0-9a-fA-F]{64,}$/.test(s)) b = Buffer.from(s, 'hex')
  else if (/^[A-Za-z0-9+/_=-]{43,}$/.test(s)) b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  return b ? b.length : 0
}

const looksMainnetAddress = (a) => /^[48][1-9A-HJ-NP-Za-km-z]{94}$/.test(a)

/** Every secret value in play, for the final scrub. */
function collectSecrets(env, universeEnv, extra) {
  const out = new Set()
  for (const name of SECRET_ENV) if (env[name]) out.add(String(env[name]))
  if (universeEnv) {
    if (universeEnv.UNIVERSE_SECRET) out.add(universeEnv.UNIVERSE_SECRET)
    for (const [, token] of worldTokens(universeEnv.UNIVERSE_WORLD_TOKENS)) if (token) out.add(token)
    if (universeEnv.UNIVERSE_WORLD_TOKENS) out.add(universeEnv.UNIVERSE_WORLD_TOKENS)
  }
  for (const v of extra) if (v) out.add(String(v))
  return [...out].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length)
}

function worldTokens(raw) {
  const out = []
  for (const part of String(raw ?? '').split(',')) {
    const i = part.indexOf('=')
    if (i > 0) out.push([part.slice(0, i).trim(), part.slice(i + 1).trim()])
  }
  return out
}

export function redact(text, secrets) {
  let s = String(text)
  for (const secret of secrets) s = s.split(secret).join('[redacted]')
  return s
}

// ------------------------------------------------------------------ the checks

/**
 * Runs every check. Pure apart from the injected I/O: `env` and `universeEnv`
 * are plain objects, `fetchImpl`/`stat`/`statfs`/`readFile` default to the
 * real ones. Returns { rows, ok, counts, secrets }.
 */
export async function runPreflight(opts = {}) {
  const {
    env = process.env,
    universeEnv = null,
    envFilePath = null,
    universeEnvPath = null,
    bookUrl = null,
    seed = null,
    expect = {},
    network = 'mainnet',
    minFreeGb = 10,
    timeoutMs = 5000,
    fetchImpl = globalThis.fetch,
    now = Date.now(),
    platform = process.platform,
    stat = (p) => fs.statSync(p),
    statfs = (p) => fs.statfsSync(p),
    readFile = (p) => fs.readFileSync(p, 'utf8'),
    exists = (p) => fs.existsSync(p),
    uid = typeof process.getuid === 'function' ? process.getuid() : null,
    nodeVersion = process.versions.node,
    offline = false,
  } = opts

  const rows = []
  const add = (status, check, detail = '') => rows.push({ status, check, detail })
  const get = (name) => {
    const v = env[name]
    return v === undefined || v === '' ? undefined : String(v)
  }
  const mainnet = network === 'mainnet'
  const posix = platform !== 'win32'
  const extraSecrets = []

  function checkPerm(label, p, kind) {
    if (!posix) return add(SKIP, `perms ${label}`, 'not a POSIX system')
    let st
    try {
      st = stat(p)
    } catch (err) {
      return add(FAIL, `perms ${label}`, `cannot stat ${p}: ${err.code ?? err.message}`)
    }
    const problem = permProblem(st.mode, kind)
    add(problem ? FAIL : PASS, `perms ${label}`, problem ? `${p}: ${problem}` : `${p}: mode ${(st.mode & 0o777).toString(8)}`)
  }

  // ---------------------------------------------------------------- env: network and wallet
  const net = get('XMRPAD_NETWORK') ?? 'stagenet'
  add(net === network ? PASS : FAIL, 'XMRPAD_NETWORK', net === network ? net : `is ${net}, expected ${network}${get('XMRPAD_NETWORK') ? '' : ' (unset defaults to stagenet)'}`)

  const walletMode = get('XMRPAD_WALLET') ?? 'sim'
  add(walletMode === 'rpc' ? PASS : FAIL, 'XMRPAD_WALLET', walletMode === 'rpc' ? 'rpc' : `is ${walletMode}: a simulated wallet must never serve a real book`)

  const walletUrlRaw = get('XMRPAD_WALLET_RPC_URL')
  const walletUrl = parseUrl(walletUrlRaw)
  if (!walletUrlRaw) add(FAIL, 'XMRPAD_WALLET_RPC_URL', 'unset (the default is the stagenet port 38083)')
  else if (!walletUrl || !/^https?:$/.test(walletUrl.protocol)) add(FAIL, 'XMRPAD_WALLET_RPC_URL', 'not an http(s) URL')
  else if (walletUrl.username || walletUrl.password) add(FAIL, 'XMRPAD_WALLET_RPC_URL', 'carries a user or password: use XMRPAD_WALLET_RPC_USER / _PASS')
  else if (!isLoopbackHost(walletUrl.hostname)) add(FAIL, 'XMRPAD_WALLET_RPC_URL', `${showUrl(walletUrl)}: the book's spending wallet must be on 127.0.0.1`)
  else add(walletUrl.pathname === '/json_rpc' ? PASS : WARN, 'XMRPAD_WALLET_RPC_URL', showUrl(walletUrl) + (walletUrl.pathname === '/json_rpc' ? '' : ' (path is not /json_rpc)'))

  const rpcUser = get('XMRPAD_WALLET_RPC_USER') ?? ''
  const rpcPass = get('XMRPAD_WALLET_RPC_PASS') ?? ''
  if (!rpcUser && !rpcPass) add(mainnet ? FAIL : WARN, 'wallet-rpc login', 'no XMRPAD_WALLET_RPC_USER/_PASS: any local process can spend through wallet-rpc')
  else if (!rpcUser || !rpcPass) add(FAIL, 'wallet-rpc login', 'only one of XMRPAD_WALLET_RPC_USER / _PASS is set')
  else add(rpcPass.length >= 24 ? PASS : mainnet ? FAIL : WARN, 'wallet-rpc login', `user set, password ${describeSecret(rpcPass)}${rpcPass.length >= 24 ? '' : ' (short: use 32+ random chars)'}`)

  const d1Raw = get('XMRPAD_DAEMON_RPC')
  const d1 = parseUrl(d1Raw)
  if (!d1Raw) add(mainnet ? FAIL : WARN, 'XMRPAD_DAEMON_RPC', 'unset: set the own node explicitly')
  else if (!d1 || !/^https?:$/.test(d1.protocol) || d1.username || d1.password) add(FAIL, 'XMRPAD_DAEMON_RPC', 'not a plain http(s) URL without credentials')
  else add(isLoopbackHost(d1.hostname) ? PASS : WARN, 'XMRPAD_DAEMON_RPC', showUrl(d1) + (isLoopbackHost(d1.hostname) ? '' : ': not this machine; the plan runs the own node locally'))

  const d2Raw = get('XMRPAD_DAEMON_URL_2')
  const d2 = parseUrl(d2Raw)
  if (!d2Raw) add(mainnet ? FAIL : WARN, 'XMRPAD_DAEMON_URL_2', 'unset: no second node, so a lying or eclipsed node goes unnoticed')
  else if (!d2 || !/^https?:$/.test(d2.protocol)) add(FAIL, 'XMRPAD_DAEMON_URL_2', 'not an http(s) URL')
  else if (d2.username || d2.password) add(FAIL, 'XMRPAD_DAEMON_URL_2', 'carries a user or password: the book cannot send it (fetch refuses credentials in URLs); use a tunnel')
  else if (d1 && d2.host === d1.host) add(FAIL, 'XMRPAD_DAEMON_URL_2', `${showUrl(d2)} is the same node as XMRPAD_DAEMON_RPC`)
  else if (d2.protocol === 'http:' && !isPrivateHost(d2.hostname)) add(WARN, 'XMRPAD_DAEMON_URL_2', `${showUrl(d2)}: plain http over the internet; prefer a WireGuard/SSH tunnel or https`)
  else if (isLoopbackHost(d2.hostname)) add(WARN, 'XMRPAD_DAEMON_URL_2', `${showUrl(d2)}: loopback; fine only if it is a tunnel to a node on another machine`)
  else add(PASS, 'XMRPAD_DAEMON_URL_2', showUrl(d2))

  // ---------------------------------------------------------------- env: mainnet guards
  const conf = get('XMRPAD_CONFIRMATIONS') ?? '10'
  const fin = get('XMRPAD_EXIT_FINALITY') ?? '15'
  const confN = Number(conf)
  const finN = Number(fin)
  if (!Number.isInteger(confN) || confN < 1) add(FAIL, 'XMRPAD_CONFIRMATIONS', `${conf} is not a positive whole number`)
  else if (mainnet && confN < MAINNET_MIN_CONFIRMATIONS) add(FAIL, 'XMRPAD_CONFIRMATIONS', `${confN} is below the mainnet floor ${MAINNET_MIN_CONFIRMATIONS}`)
  else add(PASS, 'XMRPAD_CONFIRMATIONS', `${confN}${get('XMRPAD_CONFIRMATIONS') ? '' : ' (default)'}`)
  if (!Number.isInteger(finN) || finN < 1) add(FAIL, 'XMRPAD_EXIT_FINALITY', `${fin} is not a positive whole number`)
  else if (mainnet && finN < MAINNET_MIN_EXIT_FINALITY) add(FAIL, 'XMRPAD_EXIT_FINALITY', `${finN} is below the mainnet floor ${MAINNET_MIN_EXIT_FINALITY}`)
  else if (Number.isInteger(confN) && finN < confN) add(FAIL, 'XMRPAD_EXIT_FINALITY', `${finN} is below XMRPAD_CONFIRMATIONS (${confN})`)
  else add(PASS, 'XMRPAD_EXIT_FINALITY', `${finN}${get('XMRPAD_EXIT_FINALITY') ? '' : ' (default)'}`)

  const noticeRaw = get('XMRPAD_RULES_NOTICE_HOURS') ?? '72'
  const notice = Number(noticeRaw)
  if (!Number.isFinite(notice) || notice < 0) add(FAIL, 'XMRPAD_RULES_NOTICE_HOURS', `${noticeRaw} is not a number of hours`)
  else if (mainnet && notice < MAINNET_MIN_RULES_NOTICE_HOURS) add(FAIL, 'XMRPAD_RULES_NOTICE_HOURS', `${notice} h is below the mainnet floor ${MAINNET_MIN_RULES_NOTICE_HOURS} h`)
  else add(PASS, 'XMRPAD_RULES_NOTICE_HOURS', `${notice} h${get('XMRPAD_RULES_NOTICE_HOURS') ? '' : ' (default)'}`)

  const testOverrides = Object.keys(env).filter((k) => k.startsWith('XMRPAD_TEST_') && String(env[k]) !== '').sort()
  if (testOverrides.length) add(mainnet ? FAIL : WARN, 'no XMRPAD_TEST_*', `set: ${testOverrides.join(', ')}${mainnet ? ' (the book refuses to boot on mainnet)' : ''}`)
  else add(PASS, 'no XMRPAD_TEST_*', 'none set')

  const batch = get('XMRPAD_BATCH_PAYOUTS') ?? (mainnet ? 'off' : 'on')
  if (mainnet && batch === 'on') add(FAIL, 'XMRPAD_BATCH_PAYOUTS', 'on: batching links holders in one transaction (docs/payouts.md); off for the PoC (decision 13)')
  else if (batch !== 'on' && batch !== 'off') add(WARN, 'XMRPAD_BATCH_PAYOUTS', `${batch} reads as off`)
  else add(PASS, 'XMRPAD_BATCH_PAYOUTS', `${batch}${get('XMRPAD_BATCH_PAYOUTS') ? '' : ' (default)'}`)

  // caps
  const capNames = ['XMRPAD_MAX_ORDER_ATOMIC', 'XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC', 'XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC']
  const caps = {}
  let capsOk = true
  for (const name of capNames) {
    const v = get(name)
    if (v === undefined || v === '0') {
      add(mainnet ? FAIL : WARN, name, v === '0' ? '0 means no cap' : 'unset means no cap')
      capsOk = false
    } else if (!/^\d+$/.test(v)) {
      add(FAIL, name, `${v} is not a whole number of atomic units`)
      capsOk = false
    } else {
      caps[name] = BigInt(v)
      add(PASS, name, xmr(v))
    }
  }
  if (capsOk) {
    const o = caps.XMRPAD_MAX_ORDER_ATOMIC
    const m = caps.XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC
    const b = caps.XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC
    if (o > m || m > b) add(FAIL, 'caps order', `per order ${xmr(o)} <= per market ${xmr(m)} <= book ${xmr(b)} does not hold`)
    else if (o < MIN_BUY_ATOMIC) add(FAIL, 'caps order', `per-order cap ${xmr(o)} is below the minimum buy ${xmr(MIN_BUY_ATOMIC)}: every buy would be refused`)
    else add(PASS, 'caps order', 'per order <= per market <= book')
  }
  if (seed !== null) {
    const want = POC_CAPS[seed]
    if (!want) add(FAIL, 'caps vs plan', `--seed ${seed}: the plan has 0.4 and 0.1 only`)
    else {
      const off = capNames.filter((n) => get(n) !== want[n])
      add(off.length ? FAIL : PASS, 'caps vs plan', off.length ? `seed ${seed} expects ${off.map((n) => `${n}=${want[n]}`).join(', ')}` : `match the ${seed} XMR seed table`)
    }
  } else add(WARN, 'caps vs plan', 'no --seed 0.4|0.1 given: caps not compared to docs/mainnet-poc-plan.md')

  // numeric settings
  const numericBad = []
  for (const [name, [lo, hi]] of Object.entries(NUMERIC)) {
    const v = get(name)
    if (v === undefined) continue
    const n = Number(v)
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < lo || n > hi) numericBad.push(`${name}=${v} (want ${lo}..${hi})`)
  }
  add(numericBad.length ? FAIL : PASS, 'numeric settings', numericBad.length ? numericBad.join('; ') : 'every numeric setting that is set is a whole number in range')
  for (const name of ['XMRPAD_HOT_OUTPUT_ATOMIC', 'XMRPAD_HOT_OUTPUT_FLOOR_ATOMIC']) {
    const v = get(name)
    if (v !== undefined && !/^[1-9]\d*$/.test(v)) add(FAIL, name, `${v} is not a positive whole number of atomic units`)
  }

  // ---------------------------------------------------------------- env: flags
  const expected = { ...GO_LIVE_FLAGS, ...expect }
  const flag = (name, dflt = 'off') => get(name) ?? dflt
  for (const [name, want] of Object.entries(expected)) {
    // The book defaults the on-ramp to off on mainnet (and refuses sim there).
    const dflt = name === 'XMRPAD_ONRAMP' ? (mainnet ? 'off' : 'sim') : 'off'
    const have = flag(name, dflt)
    const valid = name === 'XMRPAD_ONRAMP' ? ['trocador', 'exolix', 'mock', 'sim', 'off'] : ['on', 'off']
    if (!valid.includes(have)) add(FAIL, name, `${have} is not one of ${valid.join('|')}`)
    else if (name === 'XMRPAD_ONRAMP' && mainnet && (have === 'sim' || have === 'mock')) add(FAIL, name, `${have}${get(name) ? '' : ' (the default)'}: a simulated on-ramp must never be offered on mainnet; set off or trocador`)
    else if (name === 'XMRPAD_ONRAMP' && have === 'trocador' && !get('XMRPAD_ONRAMP_API_KEY')) add(FAIL, name, 'trocador without XMRPAD_ONRAMP_API_KEY: the swap routes cannot quote')
    else if (have !== want) add(FAIL, name, `${have}, intended ${want} for this launch (override with --expect ${name}=${have} if the owner decided so)`)
    else add(PASS, name, `${have}${get(name) ? '' : ' (default)'}`)
  }
  for (const [name, ackName] of [
    ['XMRPAD_BACKED_CHARACTERS', 'XMRPAD_BACKED_CHARACTERS_MAINNET'],
    ['XMRPAD_PAIR_POOLS', 'XMRPAD_PAIR_POOLS_MAINNET'],
    ['XMRPAD_BALANCES', 'XMRPAD_BALANCES_MAINNET'],
  ]) {
    const on = flag(name) === 'on'
    const ack = get(ackName)
    if (on && mainnet && ack !== ACK) add(FAIL, ackName, `${name}=on on mainnet needs ${ackName}=${ACK} or the book refuses to boot`)
    else if (!on && ack !== undefined) add(WARN, ackName, `set while ${name} is off: a stray acknowledgement`)
    else if (on && mainnet) add(PASS, ackName, ACK)
  }
  const strict = [
    ['XMRPAD_TRUST_PROXY', 'on', FAIL, 'behind the reverse proxy every client would share one rate-limit bucket'],
    ['XMRPAD_LOOPBACK_EXEMPT', 'off', FAIL, 'loopback traffic (Tor, the proxy without a forwarded header) would skip rate limits'],
    ['XMRPAD_OPLOG', 'on', FAIL, 'the ops log is the recovery record; never off on a real book'],
    ['XMRPAD_HALT', 'off', WARN, 'the book boots halted (abort mode); only a restart lifts it'],
    ['XMRPAD_ALLOW_INTEGRATED', 'off', WARN, 'payouts to integrated addresses with a wrong payment ID are lost'],
    ['XMRPAD_SYMBOL_EXCLUSIVE', 'on', WARN, 'tickers are not exclusive: same-ticker copies allowed'],
  ]
  for (const [name, want, sev, why] of strict) {
    const v = get(name)
    const effective = v === undefined ? want : name === 'XMRPAD_OPLOG' ? (v === 'off' ? 'off' : 'on') : name === 'XMRPAD_SYMBOL_EXCLUSIVE' ? (v === 'off' ? 'off' : 'on') : v === 'on' ? 'on' : 'off'
    add(effective === want ? PASS : sev, name, effective === want ? `${effective}${v === undefined ? ' (default)' : ''}` : `${effective}: ${why}`)
  }

  // ---------------------------------------------------------------- env: allowlist, owner keys
  const allowPath = get('XMRPAD_ALLOWLIST_FILE')
  let allowKeys = null
  if (!allowPath) add(mainnet ? FAIL : WARN, 'XMRPAD_ALLOWLIST_FILE', 'unset: the book is open to anyone (the PoC is team-only)')
  else if (!exists(allowPath)) add(FAIL, 'XMRPAD_ALLOWLIST_FILE', `${allowPath} does not exist`)
  else {
    try {
      const j = JSON.parse(readFile(allowPath))
      const keys = Array.isArray(j.keys) ? j.keys.map((k) => String(k).toLowerCase()) : []
      const addrs = Array.isArray(j.addresses) ? j.addresses.map(String) : []
      const badKeys = keys.filter((k) => !/^[0-9a-f]{64}$/.test(k))
      const badAddrs = mainnet ? addrs.filter((a) => !looksMainnetAddress(a)) : []
      allowKeys = new Set(keys)
      if (!keys.length || !addrs.length) add(FAIL, 'XMRPAD_ALLOWLIST_FILE', `${keys.length} keys, ${addrs.length} addresses: both must be non-empty`)
      else if (badKeys.length || badAddrs.length) add(FAIL, 'XMRPAD_ALLOWLIST_FILE', `${badKeys.length} malformed key(s), ${badAddrs.length} address(es) not mainnet-shaped`)
      else add(PASS, 'XMRPAD_ALLOWLIST_FILE', `${keys.length} keys, ${addrs.length} addresses (plan: 6 and 6)`)
    } catch (err) {
      add(FAIL, 'XMRPAD_ALLOWLIST_FILE', `not valid JSON: ${err.message}`)
    }
    checkPerm('allowlist', allowPath, 'integrity')
  }
  const ownerRaw = get('XMRPAD_OWNER_KEYS')
  if (!ownerRaw) add(mainnet ? FAIL : WARN, 'XMRPAD_OWNER_KEYS', 'unset: the owner launch pays the 0.01 XMR create fee')
  else {
    const keys = ownerRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    const bad = keys.filter((k) => !/^[0-9a-f]{64}$/.test(k))
    const missing = allowKeys ? keys.filter((k) => !allowKeys.has(k)) : []
    if (bad.length) add(FAIL, 'XMRPAD_OWNER_KEYS', `${bad.length} entr(ies) are not 64-hex ed25519 public keys (the book refuses to boot)`)
    else if (missing.length) add(FAIL, 'XMRPAD_OWNER_KEYS', `${missing.length} owner key(s) not on the allowlist: the launch would be refused`)
    else add(PASS, 'XMRPAD_OWNER_KEYS', `${keys.length} key(s)${allowKeys ? ', all on the allowlist' : ''}`)
  }
  const waivers = get('XMRPAD_CREATE_FEE_WAIVERS')
  if (waivers && waivers.split(',').some((p) => p.trim() && !/^[0-9a-fA-F]{64}$/.test(p.trim()))) add(FAIL, 'XMRPAD_CREATE_FEE_WAIVERS', 'an entry is not a 64-hex key (the book refuses to boot)')

  // ---------------------------------------------------------------- secrets and key files
  const keyPath = get('XMRPAD_OPERATOR_KEY')
  if (!keyPath) add(FAIL, 'XMRPAD_OPERATOR_KEY', 'unset: specify the existing operator key explicitly; mainnet refuses a missing key file')
  else if (!exists(keyPath)) add(FAIL, 'XMRPAD_OPERATOR_KEY', `${keyPath} does not exist: mainnet refuses a missing key file`)
  else {
    let seedHex = ''
    try {
      seedHex = readFile(keyPath).trim()
    } catch (err) {
      add(FAIL, 'XMRPAD_OPERATOR_KEY', `${keyPath} cannot be read: ${err.code ?? err.message}`)
    }
    if (seedHex) {
      extraSecrets.push(seedHex)
      if (!/^[0-9a-fA-F]{64}$/.test(seedHex)) add(FAIL, 'XMRPAD_OPERATOR_KEY', `${keyPath} is not a 64-hex seed`)
      else add(PASS, 'XMRPAD_OPERATOR_KEY', `${keyPath}, public key ${operatorPublicKey(seedHex)} (record it)`)
    }
    checkPerm('operator key', keyPath, 'secret')
  }

  const token = get('XMRPAD_OPERATOR_TOKEN')
  if (!token) add(FAIL, 'XMRPAD_OPERATOR_TOKEN', 'unset: operator view and signed actions over HTTP are disabled')
  else add(token.length >= 32 ? PASS : FAIL, 'XMRPAD_OPERATOR_TOKEN', `${describeSecret(token)}${token.length >= 32 ? '' : ' (want 32+ random chars)'}`)

  const mirror = get('XMRPAD_SNAPSHOT_MIRROR_DIR')
  const snapKey = get('XMRPAD_SNAPSHOT_KEY')
  const dbPath = get('XMRPAD_DB')
  if (!snapKey) add(mainnet ? FAIL : WARN, 'XMRPAD_SNAPSHOT_KEY', 'unset: nothing is mirrored off the box')
  else add(snapKey.length >= 32 ? PASS : FAIL, 'XMRPAD_SNAPSHOT_KEY', `${describeSecret(snapKey)}${snapKey.length >= 32 ? '' : ' (want 32+ random chars)'}`)
  if (!mirror) add(mainnet ? FAIL : WARN, 'XMRPAD_SNAPSHOT_MIRROR_DIR', 'unset: losing this machine loses the book')
  else if (!exists(mirror)) add(FAIL, 'XMRPAD_SNAPSHOT_MIRROR_DIR', `${mirror} does not exist`)
  else {
    let note = ''
    try {
      if (dbPath && exists(path.dirname(dbPath)) && stat(mirror).dev === stat(path.dirname(dbPath)).dev) note = ' same filesystem as the book DB: OK only with the off-box sync timer (docs/deploy.md, Backups)'
    } catch {}
    add(note ? WARN : PASS, 'XMRPAD_SNAPSHOT_MIRROR_DIR', `${mirror}${note}`)
    checkPerm('mirror dir', mirror, 'private')
  }

  if (!dbPath) add(WARN, 'XMRPAD_DB', 'unset: data/xmrpad.db relative to the working directory')
  else {
    if (!path.isAbsolute(dbPath)) add(WARN, 'XMRPAD_DB', `${dbPath} is relative to the working directory`)
    const dir = path.dirname(dbPath)
    if (!exists(dir)) add(FAIL, 'XMRPAD_DB', `directory ${dir} does not exist`)
    else {
      add(PASS, 'XMRPAD_DB', exists(dbPath) ? `${dbPath} (exists)` : `${dbPath} (new book)`)
      checkPerm('data dir', dir, 'private')
      if (exists(dbPath)) checkPerm('book DB', dbPath, 'private')
    }
  }
  for (const name of ['XMRPAD_DIRECTORY_DB', 'XMRPAD_MEDIA_DIR', 'XMRPAD_SNAPSHOT_DIR', 'XMRPAD_ACCOUNTS_DB']) {
    const v = get(name)
    if (v !== undefined && !path.isAbsolute(v)) add(WARN, name, `${v} is relative to the working directory`)
  }

  // accounts
  if (flag('XMRPAD_ACCOUNTS') === 'on') {
    const secret = get('XMRPAD_ACCOUNT_SECRET')
    const bytes = accountSecretBytes(secret)
    if (!secret) add(FAIL, 'XMRPAD_ACCOUNT_SECRET', 'unset: accounts stay off')
    else add(bytes >= 32 ? PASS : FAIL, 'XMRPAD_ACCOUNT_SECRET', bytes >= 32 ? `${bytes} bytes, fp ${fingerprint(secret)}` : `${secret.length} chars do not decode to 32+ bytes (hex or base64): accounts stay off`)
    const originRaw = get('XMRPAD_PUBLIC_ORIGIN')
    const origin = parseUrl(originRaw)
    if (!originRaw) add(FAIL, 'XMRPAD_PUBLIC_ORIGIN', 'unset: accounts stay off on mainnet')
    else if (!origin || origin.protocol !== 'https:') add(mainnet ? FAIL : WARN, 'XMRPAD_PUBLIC_ORIGIN', `${showUrl(origin)}: must be https`)
    else if (origin.pathname !== '/' || origin.search || origin.username || originRaw.endsWith('/')) add(FAIL, 'XMRPAD_PUBLIC_ORIGIN', `${originRaw.replace(/\/\/[^@/]*@/, '//')}: an origin only (scheme://host[:port]), no path or trailing slash`)
    else add(PASS, 'XMRPAD_PUBLIC_ORIGIN', `${origin.origin} (passkeys bind to ${origin.hostname}; they do not work on the .onion)`)
    const mail = get('XMRPAD_MAIL') ?? (get('XMRPAD_SENDMAIL') ? 'sendmail' : mainnet ? 'off' : 'spool')
    if (!['spool', 'sendmail', 'off'].includes(mail)) add(FAIL, 'XMRPAD_MAIL', `${mail} is not spool|sendmail|off`)
    else if (mail === 'off') add(WARN, 'XMRPAD_MAIL', 'off: email sign-in, unlock links and alert mail are refused; passkey and seed sign-in work')
    else if (mail === 'spool') add(mainnet ? WARN : PASS, 'XMRPAD_MAIL', 'spool: plaintext .eml files on disk, nothing is delivered')
    else {
      const bin = get('XMRPAD_SENDMAIL')
      add(bin && exists(bin) ? PASS : FAIL, 'XMRPAD_MAIL', bin ? `sendmail via ${bin}${exists(bin) ? '' : ' (missing)'}` : 'sendmail without XMRPAD_SENDMAIL')
    }
    const args = get('XMRPAD_SENDMAIL_ARGS')
    if (args !== undefined) {
      let ok = false
      try {
        const a = JSON.parse(args)
        ok = Array.isArray(a) && a.every((x) => typeof x === 'string')
      } catch {}
      if (!ok) add(WARN, 'XMRPAD_SENDMAIL_ARGS', 'not a JSON array of strings: the server silently uses ["-i"]')
    }
  } else add(SKIP, 'accounts config', 'XMRPAD_ACCOUNTS is off')

  // social
  let socialUrl = null
  const socialToken = get('XMRPAD_SOCIAL_TOKEN')
  if (flag('XMRPAD_SOCIAL') === 'on') {
    const raw = get('XMRPAD_SOCIAL_URL')
    const u = parseUrl(raw)
    if (!raw) add(FAIL, 'XMRPAD_SOCIAL_URL', 'unset: social stays off')
    else if (!u || !/^https?:$/.test(u.protocol)) add(FAIL, 'XMRPAD_SOCIAL_URL', 'not an http(s) URL: social stays off')
    else if (u.username || u.password) add(FAIL, 'XMRPAD_SOCIAL_URL', 'carries a user or password: social stays off')
    else if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) add(FAIL, 'XMRPAD_SOCIAL_URL', `${showUrl(u)}: plain http off this machine carries the world token in clear; social stays off`)
    else {
      socialUrl = u
      add(PASS, 'XMRPAD_SOCIAL_URL', showUrl(u))
    }
    if (!socialToken) add(FAIL, 'XMRPAD_SOCIAL_TOKEN', 'unset: social stays off')
    else add(socialToken.length >= 32 ? PASS : socialToken.length >= 16 ? WARN : FAIL, 'XMRPAD_SOCIAL_TOKEN', `${describeSecret(socialToken)}${socialToken.length >= 32 ? '' : ' (want 32+ random chars)'}`)
    const tg = get('XMRPAD_SOCIAL_TG_URL')
    if (tg !== undefined && !/^https:\/\/t\.me\/[A-Za-z0-9_]{4,64}$/.test(tg.trim())) add(WARN, 'XMRPAD_SOCIAL_TG_URL', 'not https://t.me/<name>: the chat footer link is silently hidden')
  } else add(SKIP, 'social config', 'XMRPAD_SOCIAL is off')

  // misc env
  if (Boolean(get('XMRPAD_TELEGRAM_BOT_TOKEN')) !== Boolean(get('XMRPAD_TELEGRAM_CHAT_ID'))) add(WARN, 'XMRPAD_TELEGRAM_*', 'only one of BOT_TOKEN / CHAT_ID is set: rules notices are not sent')
  const guardians = get('XMRPAD_GUARDIANS')
  if (guardians !== undefined) {
    try {
      JSON.parse(guardians)
      add(PASS, 'XMRPAD_GUARDIANS', 'valid JSON')
    } catch {
      add(FAIL, 'XMRPAD_GUARDIANS', 'not valid JSON: /api/guardians answers 500')
    }
  }
  const vault = get('XMRPAD_VAULT_ADDRESS')
  if (vault !== undefined && mainnet && !looksMainnetAddress(vault)) add(FAIL, 'XMRPAD_VAULT_ADDRESS', 'not a mainnet primary address')

  const unknown = Object.keys(env).filter((k) => k.startsWith('XMRPAD_') && !KNOWN_ENV.includes(k)).sort()
  add(unknown.length ? WARN : PASS, 'unknown XMRPAD_* names', unknown.length ? `not read by this build (typo or unbuilt feature): ${unknown.join(', ')}` : 'none')
  const placeholders = Object.keys(env).filter((k) => KNOWN_ENV.includes(k) && String(env[k]).includes('REPLACE_')).sort()
  add(placeholders.length ? FAIL : PASS, 'deployment placeholders', placeholders.length ? `replace locally: ${placeholders.join(', ')}` : 'none')
  {
    const host = get('HOST') ?? '127.0.0.1'
    const loop = ['127.0.0.1', '::1', 'localhost'].includes(host)
    add(loop ? PASS : FAIL, 'book listen address', loop
      ? `${host}:${get('PORT') ?? '5190'} (loopback: only the reverse proxy reaches it)`
      : `HOST=${host}: the book would be reachable without the proxy, and X-Forwarded-For could be forged; leave HOST unset or 127.0.0.1`)
  }

  // secrets distinct
  const named = SECRET_ENV.filter((n) => get(n)).map((n) => [n, get(n)])
  if (universeEnv?.UNIVERSE_SECRET) named.push(['UNIVERSE_SECRET', universeEnv.UNIVERSE_SECRET])
  const dupes = []
  for (let i = 0; i < named.length; i++) for (let j = i + 1; j < named.length; j++) if (named[i][1] === named[j][1]) dupes.push(`${named[i][0]} = ${named[j][0]}`)
  add(dupes.length ? FAIL : PASS, 'secrets distinct', dupes.length ? `reused: ${dupes.join(', ')}` : `${named.length} secret(s), no two alike`)

  // files
  if (envFilePath) checkPerm('env file', envFilePath, 'secret')

  // ---------------------------------------------------------------- universe env
  if (universeEnv) {
    add(universeEnv.NODE_ENV === 'production' ? PASS : FAIL, 'universe NODE_ENV', universeEnv.NODE_ENV === 'production' ? 'production' : 'not production: missing secrets are silently generated')
    const us = universeEnv.UNIVERSE_SECRET ?? ''
    add(us.length >= 32 ? PASS : FAIL, 'UNIVERSE_SECRET', us ? `${describeSecret(us)}${us.length >= 32 ? '' : ' (want 32+)'}` : 'unset')
    const tokens = worldTokens(universeEnv.UNIVERSE_WORLD_TOKENS)
    const byWorld = Object.fromEntries(tokens)
    const missing = ['pad', 'monero'].filter((w) => !byWorld[w])
    const values = tokens.map(([, t]) => t)
    if (missing.length) add(FAIL, 'UNIVERSE_WORLD_TOKENS', `no token for: ${missing.join(', ')}`)
    else if (new Set(values).size !== values.length) add(FAIL, 'UNIVERSE_WORLD_TOKENS', 'two worlds share one token')
    else if (tokens.some(([, t]) => t.length < 32)) add(WARN, 'UNIVERSE_WORLD_TOKENS', `worlds ${tokens.map(([w]) => w).join(', ')}; a token is under 32 chars`)
    else add(PASS, 'UNIVERSE_WORLD_TOKENS', `worlds ${tokens.map(([w]) => w).join(', ')}`)
    if (byWorld.pad && socialToken) add(byWorld.pad === socialToken ? PASS : FAIL, 'pad token matches', byWorld.pad === socialToken ? `XMRPAD_SOCIAL_TOKEN = universe pad token (fp ${fingerprint(socialToken)})` : `XMRPAD_SOCIAL_TOKEN fp ${fingerprint(socialToken)} != universe pad fp ${fingerprint(byWorld.pad)}`)
    const host = universeEnv.HOST
    add(!host || isLoopbackHost(host) ? PASS : FAIL, 'universe HOST', !host ? '127.0.0.1 (default)' : isLoopbackHost(host) ? host : `${host}: the universe speaks plain http and must stay on loopback`)
    add(universeEnv.UNIVERSE_STAFF ? PASS : WARN, 'UNIVERSE_STAFF', universeEnv.UNIVERSE_STAFF ? `${universeEnv.UNIVERSE_STAFF.split(',').filter(Boolean).length} staff entr(ies)` : 'empty: nobody can moderate chat')
    if (universeEnvPath) checkPerm('universe env file', universeEnvPath, 'secret')
  } else if (flag('XMRPAD_SOCIAL') === 'on') add(WARN, 'universe env', 'no --universe-env given: NODE_ENV, secret and token match not checked')

  // ---------------------------------------------------------------- system
  const [maj, min] = String(nodeVersion).split('.').map(Number)
  if (maj < 22 || (maj === 22 && min < 5)) add(FAIL, 'node version', `${nodeVersion}: node:sqlite needs 22.5+`)
  else add(maj >= 24 ? PASS : WARN, 'node version', `${nodeVersion}${maj >= 24 ? '' : ' (built and tested on 24)'}`)
  if (uid === 0) add(WARN, 'running user', 'root: run this as the book user so file access is tested as the book sees it')
  for (const [label, dir] of [
    ['disk (book DB)', dbPath ? path.dirname(dbPath) : null],
    ['disk (mirror)', mirror ?? null],
  ]) {
    if (!dir || !exists(dir)) continue
    try {
      const s = statfs(dir)
      const freeGb = (Number(s.bavail) * Number(s.bsize)) / 1e9
      add(freeGb >= minFreeGb ? PASS : FAIL, label, `${freeGb.toFixed(1)} GB free in ${dir} (want ${minFreeGb}+)`)
    } catch (err) {
      add(WARN, label, `cannot read free space: ${err.code ?? err.message}`)
    }
  }

  if (offline) {
    add(SKIP, 'live checks', 'offline: no network requests; this is not deployment approval')
  } else {
  // ---------------------------------------------------------------- network: daemons
  const wantNettype = DAEMON_NETTYPE[network]
  const daemons = []
  for (const [label, u] of [
    ['daemon 1', d1],
    ['daemon 2', d2],
  ]) {
    if (!u || u.username || u.password || !/^https?:$/.test(u.protocol)) {
      add(SKIP, label, 'no usable URL')
      continue
    }
    const url = u.href
    try {
      const { result: info } = await jsonRpc(fetchImpl, url, 'get_info', {}, { timeoutMs })
      const synced = info.synchronized === true && info.busy_syncing !== true && info.offline !== true && (!info.target_height || info.height >= info.target_height - 1)
      if (info.nettype !== wantNettype) add(FAIL, label, `${showUrl(u)} reports nettype ${info.nettype ?? 'none'}, want ${wantNettype}`)
      else if (!synced) add(FAIL, label, `${showUrl(u)} not synced: height ${info.height} of ${info.target_height || '?'}${info.busy_syncing ? ', busy syncing' : ''}`)
      else add(PASS, label, `${showUrl(u)} ${info.nettype}, synced, height ${info.height}`)
      daemons.push({ label, url, info })
    } catch (err) {
      add(FAIL, label, `${showUrl(u)} does not answer: ${errText(err)}`)
    }
  }
  if (daemons.length === 2) {
    const [a, b] = daemons
    const tol = Number(get('XMRPAD_DAEMON_TIP_TOLERANCE') ?? '3')
    const gap = Math.abs(a.info.height - b.info.height)
    if (gap > tol) add(FAIL, 'daemons agree', `tips ${a.info.height} and ${b.info.height} are ${gap} apart (tolerance ${tol}): the book pauses payouts`)
    else {
      const ref = Math.min(a.info.height, b.info.height) - 1 - 10
      try {
        const [ha, hb] = await Promise.all(
          [a, b].map((d) => jsonRpc(fetchImpl, d.url, 'get_block_header_by_height', { height: ref }, { timeoutMs }).then((r) => r.result.block_header?.hash)),
        )
        add(ha && ha === hb ? PASS : FAIL, 'daemons agree', ha && ha === hb ? `tips ${gap} apart; same block at height ${ref}` : `different block hash at height ${ref}: one node is on another chain`)
      } catch (err) {
        add(FAIL, 'daemons agree', `cannot compare block ${ref}: ${errText(err)}`)
      }
    }
  } else add(SKIP, 'daemons agree', 'needs both daemons answering')

  if (daemons.length) {
    try {
      const { result } = await jsonRpc(fetchImpl, daemons[0].url, 'get_last_block_header', {}, { timeoutMs })
      const ts = Number(result.block_header?.timestamp)
      const age = Math.round(now / 1000 - ts)
      if (!Number.isFinite(age)) add(WARN, 'clock skew', 'the daemon gave no block timestamp')
      else if (age < -300) add(FAIL, 'clock skew', `this clock is ${-age} s behind the newest block's timestamp: fix NTP (timedatectl)`)
      else if (age > 3600) add(FAIL, 'clock skew', `newest block is ${age} s old by this clock: the clock runs fast or the node is stuck`)
      else if (age > 1200) add(WARN, 'clock skew', `newest block is ${age} s old by this clock (blocks come every ~120 s): check NTP and the node`)
      else add(PASS, 'clock skew', `newest block is ${age} s old by this clock (coarse: one block timestamp)`)
    } catch (err) {
      add(WARN, 'clock skew', `cannot read the newest block: ${errText(err)}`)
    }
  } else add(SKIP, 'clock skew', 'no daemon answering')

  // ---------------------------------------------------------------- network: wallet-rpc
  let walletBalance = null
  if (walletUrl && !walletUrl.username && !walletUrl.password && /^https?:$/.test(walletUrl.protocol)) {
    const url = walletUrl.href
    const call = (method, params = {}) => jsonRpc(fetchImpl, url, method, params, { user: rpcUser, pass: rpcPass, timeoutMs })
    try {
      const v = await call('get_version')
      if (rpcUser && !v.authChallenged) add(mainnet ? FAIL : WARN, 'wallet-rpc auth', 'a login is configured but wallet-rpc did not ask for one (started with --disable-rpc-login?)')
      else if (!rpcUser && !v.authChallenged) add(mainnet ? FAIL : WARN, 'wallet-rpc auth', 'wallet-rpc answers without a login')
      else add(PASS, 'wallet-rpc auth', 'digest login required and accepted')
      const { result: addr } = await call('get_address', { account_index: 0, address_index: [0] })
      const primary = String(addr.address ?? '')
      const { result: val } = await call('validate_address', { address: primary, any_net_type: true })
      const wantWallet = network === 'regtest' ? 'mainnet' : network
      if (val.valid !== true || val.nettype !== wantWallet) add(FAIL, 'wallet nettype', `the wallet's primary address is ${val.nettype ?? 'invalid'}, want ${wantWallet}`)
      else add(PASS, 'wallet nettype', `${val.nettype}, primary ${primary.slice(0, 6)}…${primary.slice(-4)}`)
      const { result: hr } = await call('get_height')
      if (daemons[0]) {
        const behind = daemons[0].info.height - Number(hr.height)
        add(behind > 10 ? FAIL : behind > 2 ? WARN : PASS, 'wallet synced', `wallet height ${hr.height}, daemon ${daemons[0].info.height}${behind > 2 ? ` (${behind} behind)` : ''}`)
      } else add(PASS, 'wallet synced', `wallet height ${hr.height} (no daemon to compare)`)
      const bal = await call('get_balance', { account_index: 0 })
      walletBalance = rawInt(bal.text, 'balance')
      const unlocked = rawInt(bal.text, 'unlocked_balance')
      add(PASS, 'wallet balance', `${walletBalance === null ? '?' : xmr(walletBalance)} (unlocked ${unlocked === null ? '?' : xmr(unlocked)})`)
    } catch (err) {
      const msg = errText(err)
      add(FAIL, 'wallet-rpc', `${showUrl(walletUrl)}: ${/No wallet file|not open/i.test(msg) ? 'no wallet is open (start wallet-rpc with --wallet-file)' : msg}`)
    }
  } else add(SKIP, 'wallet-rpc', 'no usable URL')

  // ---------------------------------------------------------------- network: universe
  if (socialUrl) {
    try {
      const res = await fetchImpl(new URL('/healthz', socialUrl), { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
      const j = res.ok ? await res.json().catch(() => null) : null
      add(j?.ok === true && j?.service === 'universe' ? PASS : FAIL, 'universe /healthz', j?.ok === true ? `${showUrl(socialUrl)} ok` : `${showUrl(socialUrl)} HTTP ${res.status}`)
    } catch (err) {
      add(FAIL, 'universe /healthz', `${showUrl(socialUrl)} does not answer: ${errText(err)}`)
    }
    if (socialToken) {
      try {
        const res = await fetchImpl(new URL('/api/u/me', socialUrl), {
          headers: { 'x-world': 'pad', 'x-world-token': socialToken, 'user-agent': 'xmrpad-preflight' },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        })
        await res.body?.cancel?.()
        if (res.status === 401) add(PASS, 'universe pad token', 'accepted (401 "sign in first" past the world check)')
        else if (res.status === 403) add(FAIL, 'universe pad token', 'refused (403): XMRPAD_SOCIAL_TOKEN is not the universe pad token')
        else add(WARN, 'universe pad token', `unexpected HTTP ${res.status}`)
      } catch (err) {
        add(FAIL, 'universe pad token', `cannot ask: ${errText(err)}`)
      }
    }
  } else if (flag('XMRPAD_SOCIAL') === 'on') add(SKIP, 'universe /healthz', 'no usable XMRPAD_SOCIAL_URL')

  // ---------------------------------------------------------------- the running book (optional)
  if (bookUrl) {
    const u = parseUrl(bookUrl)
    try {
      const res = await fetchImpl(new URL('/api/health', u), { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
      const h = res.ok ? await res.json() : null
      if (!h) add(FAIL, 'book health', `${showUrl(u)} HTTP ${res.status}`)
      else {
        const s = h.safety ?? {}
        const problems = []
        if (h.network !== network) problems.push(`network ${h.network}`)
        if (h.simulated !== false) problems.push('simulated wallet')
        if (s.nettypeOk !== true) problems.push('nettype gate not ok')
        if (!s.nodeQuorum?.configured) problems.push('no second node')
        else if (s.nodeQuorum.agree !== true) problems.push('nodes disagree')
        if (allowPath && s.allowlist?.enabled !== true) problems.push('allowlist off')
        if (h.solvency?.solvent !== true) problems.push('not solvent')
        if (s.newMoneyIn !== 'open') problems.push('new money not open')
        if (s.moneyOut !== 'open') problems.push('payouts not open')
        if (s.halt?.halted !== false) problems.push('halted or halt state missing')
        if (h.confirmationsRequired !== confN || h.exitFinalityConfirmations !== finN) problems.push(`confirmations ${h.confirmationsRequired}/${h.exitFinalityConfirmations}`)
        for (const [name, field] of [
          ['XMRPAD_MAX_ORDER_ATOMIC', 'maxOrderAtomic'],
          ['XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC', 'maxMarketLiabilitiesAtomic'],
          ['XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC', 'maxBookLiabilitiesAtomic'],
        ]) {
          if (get(name) !== undefined && String(s.caps?.[field] ?? '') !== get(name)) problems.push(`${field} ${s.caps?.[field]} != env`)
        }
        add(problems.length ? FAIL : PASS, 'book health', problems.length ? problems.join('; ') : `${h.network}, real wallet, nettype ok, nodes agree, solvent`)
        const held = h.solvency?.heldAtomic
        const owed = h.solvency?.liabilitiesAtomic
        const validAtomic = (v) => (typeof v === 'string' && /^\d+$/.test(v)) || (Number.isSafeInteger(v) && v >= 0)
        if (validAtomic(held) && validAtomic(owed)) add(BigInt(held) >= BigInt(owed) ? PASS : FAIL, 'wallet vs liabilities', `held ${xmr(held)}, owed ${xmr(owed)}`)
        else add(FAIL, 'wallet vs liabilities', 'heldAtomic or liabilitiesAtomic missing or not an exact non-negative integer')
        add(s.halt?.halted ? WARN : PASS, 'book halt', s.halt?.halted ? `halted: ${s.halt.reason ?? ''}` : 'not halted')
      }
    } catch (err) {
      add(FAIL, 'book health', `${showUrl(u)} does not answer: ${errText(err)}`)
    }
  }
  }

  const secrets = collectSecrets(env, universeEnv, extraSecrets)
  for (const r of rows) {
    r.check = redact(r.check, secrets)
    r.detail = redact(r.detail, secrets)
  }
  const counts = { PASS: 0, WARN: 0, FAIL: 0, SKIP: 0 }
  for (const r of rows) counts[r.status]++
  return { rows, ok: counts.FAIL === 0, counts, secrets }
}

export function formatTable(rows, counts) {
  const w = Math.min(36, Math.max(5, ...rows.map((r) => r.check.length)))
  const lines = [`${'STATUS'.padEnd(6)}  ${'CHECK'.padEnd(w)}  DETAIL`, `${'-'.repeat(6)}  ${'-'.repeat(w)}  ${'-'.repeat(40)}`]
  for (const r of rows) lines.push(`${r.status.padEnd(6)}  ${r.check.padEnd(w)}  ${r.detail}`)
  lines.push('')
  lines.push(`${counts.PASS} pass, ${counts.WARN} warn, ${counts.FAIL} fail, ${counts.SKIP} skip: ${counts.FAIL ? 'NOT READY' : 'no failures'}`)
  return lines.join('\n')
}

const USAGE = `usage: node tools/deploy-preflight.mjs [options]
  --env-file <path>       the book's systemd EnvironmentFile (else this shell's environment)
  --universe-env <path>   the universe server's EnvironmentFile
  --seed 0.4|0.1          compare the caps with docs/mainnet-poc-plan.md
  --expect NAME=on|off    override one intended launch flag (repeatable)
  --book-url <url>        also read the running book's public /api/health
  --network <name>        expected network (default mainnet)
  --min-free-gb <n>       free disk wanted (default 10)
  --timeout-ms <n>        per request (default 5000)
  --offline               files/env/system only; zero network requests, not a launch gate
  --json                  JSON instead of the table`

export function parseArgs(argv) {
  const o = { expect: {}, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--env-file') o.envFile = next()
    else if (a === '--universe-env') o.universeEnv = next()
    else if (a === '--seed') o.seed = next()
    else if (a === '--book-url') o.bookUrl = next()
    else if (a === '--network') o.network = next()
    else if (a === '--min-free-gb') o.minFreeGb = Number(next())
    else if (a === '--timeout-ms') o.timeoutMs = Number(next())
    else if (a === '--json') o.json = true
    else if (a === '--offline') o.offline = true
    else if (a === '--expect') {
      const m = /^([A-Z0-9_]+)=(on|off|sim)$/.exec(next())
      if (!m || !(m[1] in GO_LIVE_FLAGS)) throw new Error(`--expect takes one of ${Object.keys(GO_LIVE_FLAGS).join(', ')} =on|off`)
      o.expect[m[1]] = m[2]
    } else if (a === '--help' || a === '-h') o.help = true
    else throw new Error(`unknown option ${a}`)
  }
  if (o.seed !== undefined && !Object.hasOwn(POC_CAPS, o.seed)) throw new Error('--seed must be 0.4 or 0.1')
  if (o.network !== undefined && !Object.hasOwn(DAEMON_NETTYPE, o.network)) throw new Error('--network must be mainnet, stagenet, testnet or regtest')
  if (o.timeoutMs !== undefined && (!Number.isSafeInteger(o.timeoutMs) || o.timeoutMs < 1)) throw new Error('--timeout-ms must be a positive integer')
  if (o.minFreeGb !== undefined && (!Number.isFinite(o.minFreeGb) || o.minFreeGb <= 0)) throw new Error('--min-free-gb must be positive')
  if (o.offline && o.bookUrl) throw new Error('--offline cannot check --book-url')
  if (o.bookUrl) {
    const u = parseUrl(o.bookUrl)
    if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('--book-url must be an http(s) URL without credentials, query or fragment')
  }
  return o
}

export async function main(argv = process.argv.slice(2), { out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n') } = {}) {
  let o
  try {
    o = parseArgs(argv)
  } catch (e) {
    err(`${e.message}\n${USAGE}`)
    return 2
  }
  if (o.help) {
    out(USAGE)
    return 0
  }
  let env = process.env
  let universeEnv = null
  try {
    if (o.envFile) env = parseEnvFile(fs.readFileSync(o.envFile, 'utf8'))
    if (o.universeEnv) universeEnv = parseEnvFile(fs.readFileSync(o.universeEnv, 'utf8'))
  } catch (e) {
    err(`cannot read an env file: ${e.code ?? e.message}`)
    return 2
  }
  const result = await runPreflight({
    env,
    universeEnv,
    envFilePath: o.envFile ?? null,
    universeEnvPath: o.universeEnv ?? null,
    bookUrl: o.bookUrl ?? null,
    seed: o.seed ?? null,
    expect: o.expect,
    network: o.network ?? 'mainnet',
    minFreeGb: Number.isFinite(o.minFreeGb) ? o.minFreeGb : 10,
    timeoutMs: Number.isFinite(o.timeoutMs) ? o.timeoutMs : 5000,
    offline: o.offline ?? false,
  })
  const text = o.json ? JSON.stringify({ ok: result.ok, counts: result.counts, rows: result.rows }, null, 2) : formatTable(result.rows, result.counts)
  out(redact(text, result.secrets))
  return result.ok ? 0 : 1
}

if (process.argv[1]
  && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
