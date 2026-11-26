// Node-resilience drill: proves the book fails closed when one of its two
// Monero daemons drops out or disagrees, and recovers when it comes back.
//
// Both daemons sit behind local proxies this script controls. Each proxy can
// pass traffic through, drop every connection, lie about the block hash at a
// height, lie about the chain tip, or lie about the network. A separate book
// process (its own port, its own throwaway database, an empty wallet) runs
// against the two proxies, and the drill flips the proxies and watches:
//
//   - /api/health safety.nodeQuorum, newMoneyIn, moneyOut
//   - POST /api/market  (money in)  must be refused with 503 while in doubt
//   - POST /api/exit    (money out) must be refused with 503 while in doubt,
//                       and reach the normal 404 for an unknown market when not
//   - boot: a book whose second daemon is unreachable, or reports another
//     network, must refuse to start at all
//
// Stagenet only; no money moves. Results print as JSON and, with --doc, are
// appended to docs/stagenet-run.md.
//
//   node tools/quorum-drill.mjs --wallet http://127.0.0.1:38095/json_rpc \
//     --primary http://node3.monerodevs.org:38089 --secondary http://xmr-lux.boldsuck.org:38081 [--doc]

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { encodeExitBody, hex, setNetworkByte } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}
const WALLET = arg('wallet', 'http://127.0.0.1:38095/json_rpc')
// Comma-separated upstreams per side. Public stagenet nodes rate-limit and drop
// out on their own, so each proxy fails over across its list: the drill must
// measure the book's reaction to what the proxy does, not to a flaky node.
const UPSTREAM = {
  primary: arg('primary', 'http://node2.monerodevs.org:38089,http://node3.monerodevs.org:38089,http://node.monerodevs.org:38089').split(','),
  secondary: arg('secondary', 'http://xmr-lux.boldsuck.org:38081,http://stagenet.xmr-tw.org:38081').split(','),
}
const BOOK_PORT = Number(arg('port', '5196'))
const BOOK = `http://127.0.0.1:${BOOK_PORT}`
const DOC = process.argv.includes('--doc')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------- proxies

const modes = { primary: 'pass', secondary: 'pass' }

function proxy(name) {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    const mode = modes[name]
    if (mode === 'drop') return req.socket.destroy()
    let method = ''
    try {
      method = JSON.parse(body.toString() || '{}').method ?? ''
    } catch {}
    let upstream = null
    let text = ''
    for (const base of UPSTREAM[name]) {
      try {
        const r = await fetch(base + req.url, {
          method: req.method,
          headers: { 'content-type': req.headers['content-type'] ?? 'application/json' },
          body: req.method === 'GET' ? undefined : body,
          signal: AbortSignal.timeout(10000),
        })
        text = await r.text()
        upstream = r
        break
      } catch {
        // next upstream
      }
    }
    if (!upstream) return req.socket.destroy()
    if (mode !== 'pass' && req.url.startsWith('/json_rpc')) {
      try {
        const j = JSON.parse(text)
        if (mode === 'lie-hash' && method === 'get_block_header_by_height' && j.result?.block_header) {
          j.result.block_header.hash = 'f'.repeat(64)
        }
        if (mode === 'lie-tip' && method === 'get_block_count' && j.result) j.result.count += 50
        if (mode === 'lie-net' && method === 'get_info' && j.result) {
          Object.assign(j.result, { nettype: 'mainnet', mainnet: true, stagenet: false, testnet: false })
        }
        text = JSON.stringify(j)
      } catch {}
    }
    res.writeHead(upstream.status, { 'content-type': 'application/json' })
    res.end(text)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })))
}

// ---------------------------------------------------------------- book

function startBook({ primaryUrl, secondaryUrl, dir }) {
  const env = {
    ...process.env,
    PORT: String(BOOK_PORT),
    XMRPAD_NETWORK: 'stagenet',
    XMRPAD_WALLET: 'rpc',
    XMRPAD_WALLET_RPC_URL: WALLET,
    XMRPAD_DAEMON_RPC: `${primaryUrl}/json_rpc`,
    XMRPAD_DAEMON_URL_2: `${secondaryUrl}/json_rpc`,
    XMRPAD_DB: path.join(dir, 'book.db'),
    XMRPAD_DIRECTORY_DB: path.join(dir, 'directory.db'),
    XMRPAD_WATCH_MS: '2000',
    XMRPAD_OPLOG: 'off',
  }
  const child = spawn(process.execPath, ['server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)))
  return { child, exited, output: () => out }
}

async function json(p, init) {
  // Operator-only health fields need the token (audit/leak-audit.md).
  const headers = { ...(process.env.XMRPAD_OPERATOR_TOKEN ? { 'x-operator-token': process.env.XMRPAD_OPERATOR_TOKEN } : {}), ...(init?.headers ?? {}) }
  const res = await fetch(BOOK + p, { ...init, headers, signal: AbortSignal.timeout(20000) })
  const body = await res.json().catch(() => ({}))
  return { status: res.status, body }
}

const health = async () => (await json('/api/health')).body?.data

async function waitUp(book, ms = 60000) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    try {
      if (await health()) return true
    } catch {}
    if (book.child.exitCode !== null) return false
    await sleep(1000)
  }
  return false
}

function exitProbe(networkByte) {
  setNetworkByte(networkByte)
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  const pub = rawPublicKey(crypto.createPublicKey(priv))
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeExitBody({
      assetId: crypto.randomBytes(32),
      value: 1n,
      ownerPk: pub,
      rho,
      unitsToSell: 1n,
      // A probe of a market that does not exist has no quote; the smallest
      // floor the book accepts (docs/slippage.md), so the quorum check is
      // what answers.
      minProceeds: 1n,
      spendMarker: spendMarkerFor(rho, pub),
      notAfterHeight: 0n,
      payoutTo: '5'.repeat(95),
    }),
    priv,
  )
  return json('/api/exit', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })
}

const marketProbe = () =>
  json('/api/market', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Quorum Probe', symbol: 'QP' + crypto.randomBytes(2).toString('hex').toUpperCase().replace(/\d/g, (d) => 'ABCDEFGHIJ'[d]) }),
  })

async function waitQuorum(want, ms = 90000) {
  const start = Date.now()
  let h
  while (Date.now() - start < ms) {
    const raw = await json('/api/health').catch(() => null)
    h = raw?.body?.data
    // With the PRIMARY daemon gone, health cannot read solvency at all and
    // fails closed with 503 itself: that is a doubtful chain, reported as such.
    if (!want && raw?.status === 503) {
      const reason = `health itself fails closed: 503 ${raw.body?.error ?? ''}`.trim()
      return { h: { safety: { moneyOut: 'blocked (health 503)', newMoneyIn: 'blocked (health 503)' } }, q: { agree: false, reason }, waitedMs: Date.now() - start }
    }
    const q = h?.solvency?.safety?.nodeQuorum ?? h?.safety?.nodeQuorum
    if (q && q.agree === want) return { h, q, waitedMs: Date.now() - start }
    await sleep(2000)
  }
  const q = h?.solvency?.safety?.nodeQuorum ?? h?.safety?.nodeQuorum
  return { h, q, waitedMs: Date.now() - start, timedOut: true }
}

// ---------------------------------------------------------------- drill

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-quorum-'))
const P = await proxy('primary')
const S = await proxy('secondary')
const results = []
const record = (r) => {
  results.push(r)
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.scenario}: ${r.detail}`)
}

let book = startBook({ primaryUrl: P.url, secondaryUrl: S.url, dir })
try {
  if (!(await waitUp(book, 180000))) throw new Error(`book did not start (exit ${book.child.exitCode}):\n${book.output()}`)
  const networkByte = (await health()).networkByte

  const scenarios = [
    { scenario: 'both daemons healthy', set: ['pass', 'pass'], agree: true },
    { scenario: 'second daemon drops every connection', set: ['pass', 'drop'], agree: false, reason: /second daemon could not be read/ },
    { scenario: 'second daemon back', set: ['pass', 'pass'], agree: true },
    { scenario: 'second daemon lies about a block hash', set: ['pass', 'lie-hash'], agree: false, reason: /disagree on the block/ },
    { scenario: 'second daemon back', set: ['pass', 'pass'], agree: true },
    { scenario: 'second daemon claims a tip 50 blocks ahead', set: ['pass', 'lie-tip'], agree: false, reason: /tips differ by/ },
    { scenario: 'second daemon back', set: ['pass', 'pass'], agree: true },
    { scenario: 'primary daemon drops every connection', set: ['drop', 'pass'], agree: false, reason: /primary daemon could not be read|health itself fails closed/ },
    { scenario: 'primary daemon back', set: ['pass', 'pass'], agree: true },
  ]
  for (const s of scenarios) {
    ;[modes.primary, modes.secondary] = s.set
    const { h, q, waitedMs, timedOut } = await waitQuorum(s.agree)
    const safety = h?.solvency?.safety ?? h?.safety ?? {}
    // The money gates follow the quorum state, which the watcher refreshes
    // every tick; give a blocked scenario up to a minute to reach the gate.
    let exit = await exitProbe(networkByte)
    for (let i = 0; !s.agree && exit.status !== 503 && i < 30; i++) {
      await sleep(2000)
      exit = await exitProbe(networkByte)
    }
    const checks = []
    let pass = !timedOut
    checks.push(`quorum agree=${q?.agree} after ${(waitedMs / 1000).toFixed(0)}s${q?.reason ? ` (${q.reason})` : ''}`)
    if (s.reason && !s.reason.test(q?.reason ?? '')) pass = false
    if (s.agree) {
      pass &&= safety.moneyOut === 'open' && safety.newMoneyIn === 'open'
      pass &&= exit.status === 404
      checks.push(`money in ${safety.newMoneyIn}, money out ${safety.moneyOut}, unknown-market exit ${exit.status}`)
    } else {
      const market = await marketProbe()
      pass &&= safety.moneyOut !== 'open' && safety.newMoneyIn !== 'open'
      pass &&= exit.status === 503 && market.status === 503
      checks.push(`money in blocked, money out blocked; exit ${exit.status}, create market ${market.status}`)
    }
    record({ scenario: s.scenario, pass, detail: checks.join('; ') })
  }
} finally {
  book.child.kill()
  await book.exited
}

// Boot gate: a book must refuse to start rather than run on a doubtful chain.
for (const [scenario, set] of [
  ['boot with the second daemon unreachable', ['pass', 'drop']],
  ['boot with the second daemon claiming to be mainnet', ['pass', 'lie-net']],
]) {
  ;[modes.primary, modes.secondary] = set
  const b = startBook({ primaryUrl: P.url, secondaryUrl: S.url, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-quorum-boot-')) })
  const code = await Promise.race([b.exited, sleep(60000).then(() => 'still running')])
  if (code === 'still running') b.child.kill()
  const line = b.output().split('\n').find((l) => /nettype gate/.test(l)) ?? b.output().trim().split('\n').at(-1)
  record({ scenario, pass: code !== 'still running' && code !== 0, detail: `exit code ${code}: ${String(line).trim().slice(0, 200)}` })
}

P.server.close()
S.server.close()
const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} scenarios passed`)

if (DOC) {
  const rows = results.map((r) => `| ${r.scenario} | ${r.pass ? 'PASS' : '**FAIL**'} | ${r.detail.replace(/\|/g, '/')} |`).join('\n')
  fs.appendFileSync(
    'docs/stagenet-run.md',
    `\n## Node resilience drill, ${new Date().toISOString().slice(0, 16)}Z\n\n` +
      `\`tools/quorum-drill.mjs\`: a separate stagenet book whose two daemons (primary via ${UPSTREAM.primary.join(' / ')}; second via ${UPSTREAM.secondary.join(' / ')}) ` +
      `sit behind proxies that can drop or lie. Money in is probed with POST /api/market, money out with a signed exit for an ` +
      `unknown market (404 when open, 503 when paused). No money moves.\n\n` +
      `| scenario | result | evidence |\n|---|---|---|\n${rows}\n\n**${passed}/${results.length} passed.**\n`,
  )
}
process.exit(passed === results.length ? 0 : 1)
