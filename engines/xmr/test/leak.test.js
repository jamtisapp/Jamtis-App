// Outside-in leak audit (audit/leak-audit.md). An outsider holds only the
// public URL. These tests pin what that outsider can reach: nothing outside
// web/ (plus the one shared codec file the browser loads), no operator
// internals in public health, no stack traces or file paths in errors, and no
// simulator or operator routes without the operator token.

import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Never let a test Book create or read data/operator.key.
const keyDir = mkdtempSync(join(tmpdir(), 'xmrpad-leak-'))
process.env.XMRPAD_OPERATOR_KEY = join(keyDir, 'operator.key')
test.after(() => rmSync(keyDir, { recursive: true, force: true }))

const { openDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { createServer, resolveStatic } = await import('../server/index.js')

const TOKEN = 'leak-test-operator-token'

async function boot({ wallet = new SimWallet(), mutate } = {}) {
  const db = openDb(':memory:')
  const book = new Book(db, wallet)
  mutate?.(book)
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { db, wallet, book, server, port, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }) }
}

/** A raw request, so the path reaches the server exactly as typed (fetch would normalise it). */
function raw(port, path, { method = 'GET', host = '127.0.0.1', headers = '' } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () =>
      s.write(`${method} ${path} HTTP/1.1\r\nHost: ${host}\r\n${headers}Connection: close\r\n\r\n`),
    )
    let buf = ''
    s.setTimeout(5000, () => s.destroy())
    s.on('data', (d) => (buf += d.toString('latin1')))
    s.on('close', () => {
      const [head, ...rest] = buf.split('\r\n\r\n')
      const status = Number(head.split(' ')[1])
      resolve({ status, head: head.toLowerCase(), body: rest.join('\r\n\r\n') })
    })
    s.on('error', (e) => resolve({ status: 0, head: '', body: String(e) }))
  })
}

const withToken = async (fn) => {
  const before = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = TOKEN
  try {
    return await fn()
  } finally {
    if (before === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = before
  }
}

// Markers that only appear in files that must never be served.
const SECRET_MARKERS = [
  /export function createServer/, // server/index.js
  /"scripts"\s*:/, // package.json
  /\[core\]/, // .git/config
  /SQLite format 3/, // any database
  /\[extensions\]|for 16-bit app support/i, // Windows win.ini
  /node --import \.\/test\/setup\.mjs/,
]

// ------------------------------------------------------------- static files

const TRAVERSALS = [
  '/server/index.js',
  '/package.json',
  '/README.md',
  '/.gitignore',
  '/.git/config',
  '/.git/HEAD',
  '/.env',
  '/data/operator.key',
  '/data/xmrpad.db',
  '/docs/',
  '/tasks/',
  '/tools/verify-rules.mjs',
  '/test/setup.mjs',
  '/audit/',
  '/sim/run.mjs',
  '/web/../server/index.js',
  '/shared/../server/index.js',
  '/shared/../package.json',
  '/shared/../data/operator.key',
  '/js/../../package.json',
  '/..%2fpackage.json',
  '/..%2f..%2fpackage.json',
  '/%2e%2e/package.json',
  '/%2e%2e%2fpackage.json',
  '/shared/%2e%2e/package.json',
  '/shared/..%2fpackage.json',
  '/shared/..%5cpackage.json',
  '/shared/..%255cpackage.json',
  '/%252e%252e/package.json',
  '/..%c0%afpackage.json',
  '/shared/..\\package.json',
  '/shared\\..\\package.json',
  '/..\\..\\package.json',
  '/\\..\\package.json',
  '/C:/Windows/win.ini',
  '/C:\\Windows\\win.ini',
  '/shared/C:\\Windows\\win.ini',
  '//C:/Windows/win.ini',
  '/%00/package.json',
  '/index.html%00.js',
  '/server%2findex.js',
  '/web%2f..%2fserver%2findex.js',
  '/SHARED/../PACKAGE.JSON',
]

test('static: no traversal payload reaches anything outside web/', async (t) => {
  const s = await boot()
  t.after(s.close)
  for (const path of TRAVERSALS) {
    const r = await raw(s.port, path)
    assert.notEqual(r.status, 200, `${path} must not be served`)
    for (const m of SECRET_MARKERS) assert.ok(!m.test(r.body), `${path} leaked ${m}`)
  }
})

test('static: the operator key bytes never appear in any response', async (t) => {
  const s = await boot()
  t.after(s.close)
  const seed = readFileSync(process.env.XMRPAD_OPERATOR_KEY, 'utf8').trim()
  for (const path of ['/data/operator.key', '/shared/../data/operator.key', '/..%2fdata%2foperator.key']) {
    const r = await raw(s.port, path)
    assert.ok(!r.body.includes(seed), path)
  }
})

test('resolveStatic: a strict allow-list, normalised, no dotfiles, no listings', () => {
  // Served: web/ files and the one shared module the browser imports.
  for (const ok of ['/', '/index.html', '/js/core.js', '/web/js/core.js', '/shared/ops-codec.js', '/rules.html', '/shell.css', '/assets/favicon.png']) {
    assert.ok(resolveStatic(ok), `${ok} should be served`)
  }
  // A traversal payload either is refused or lands inside web/ (where, say,
  // web/server/index.js does not exist): never anywhere else.
  const webRoot = fileURLToPath(new URL('../web/', import.meta.url))
  for (const path of TRAVERSALS) {
    const r = resolveStatic(path)
    assert.ok(r === null || r.startsWith(webRoot), `${path} resolved to ${r}`)
  }
  // Refused before the disk is touched, whatever the normaliser would make of it.
  for (const bad of [
    ...TRAVERSALS.filter((p) => /\.\.|%|\\|:|\/\.|\/data\/|\/$/.test(p)),
    '/../server/index.js',
    '/../../Windows/win.ini',
    '/..',
    '/.',
    '/js/',
    '/js',
    '/web/',
    '/shared/',
    '/shared/other.js',
    '/.hidden.js',
    '/js/.secret.js',
    '/index.html~',
    '/index.html.bak',
    '/index.html.orig',
    '/js/core.js.map',
    '/index.html.',
    '/index.html ',
    '/index.html::$DATA',
    '/INDEX~1.HTM',
    '/js/core.js;.css',
  ]) {
    assert.equal(resolveStatic(bad), null, `${JSON.stringify(bad)} must be refused`)
  }
})

test('static: directories are never listed and only GET/HEAD are served', async (t) => {
  const s = await boot()
  t.after(s.close)
  for (const dir of ['/js/', '/vendor/', '/assets/', '/characters/', '/shared/', '/web/']) {
    const r = await raw(s.port, dir)
    assert.equal(r.status, 404, dir)
    assert.ok(!/core\.js|three\.module|favicon|ops-codec/.test(r.body), `${dir} lists files`)
  }
  assert.equal((await raw(s.port, '/index.html', { method: 'POST' })).status, 405)
  assert.equal((await raw(s.port, '/index.html', { method: 'HEAD' })).status, 200)
})

test('headers: nosniff everywhere, no server banner, no wildcard CORS', async (t) => {
  const s = await boot()
  t.after(s.close)
  for (const path of ['/', '/js/core.js', '/api/health', '/api/nope', '/missing.html']) {
    const r = await raw(s.port, path)
    assert.match(r.head, /x-content-type-options: nosniff/, path)
    assert.ok(!/^x-powered-by:/m.test(r.head), path)
    assert.ok(!/^server:/m.test(r.head), path)
    assert.ok(!/^access-control-allow-origin:/m.test(r.head), path)
  }
  assert.match((await raw(s.port, '/api/health')).head, /cache-control: no-store/)
})

test('a malformed Host header or request target cannot throw outside the handler', async (t) => {
  const s = await boot()
  t.after(s.close)
  // The Host header is ignored for routing, so this is simply served.
  assert.equal((await raw(s.port, '/', { host: '[' })).status, 200)
  // An absolute-form target that is not a URL is a 400.
  assert.equal((await raw(s.port, 'http://[/')).status, 400)
  // Still serving afterwards.
  assert.equal((await raw(s.port, '/')).status, 200)
})

// ----------------------------------------------------------------- health

// The fields web/js reads from /api/health. Every one must stay public.
const UI_FIELDS = [
  'ok', 'network', 'networkByte', 'simulated', 'confirmationsRequired', 'exitFinalityConfirmations',
  'depositToSellable', 'minBuyAtomic', 'minBuy', 'tokensPerUnit', 'fees', 'maxTotalBuyBps', 'maxCreatorBps',
  'rules', 'platformBps', 'terminalBps', 'defaultCreatorBps', 'curveDefaults', 'graduationReserveAtomic', 'modes',
  'defaultModes', 'sealed', 'operatorPk', 'onramp', 'rewards', 'solvency', 'safety', 'liquidNfts', 'accounts',
  'swapWidget',
]
const OPERATOR_ONLY = ['daemon', 'rateLimit', 'recovery', 'payouts', 'reorg', 'unpaidPayouts']

test('public /api/health keeps what the UI reads and nothing operational', async (t) => {
  const s = await boot()
  t.after(s.close)
  const res = await fetch(`${s.base}/api/health`)
  assert.equal(res.status, 200)
  const text = await res.text()
  const h = JSON.parse(text).data
  for (const k of UI_FIELDS) assert.ok(k in h, `UI field ${k} missing from public health`)
  assert.ok(h.wallet && h.wallet.height !== undefined, 'wallet.height (signing deadlines) stays public')
  assert.equal(typeof h.solvency.solvent, 'boolean')
  for (const k of ['heldAtomic', 'requiredAtomic']) assert.ok(k in h.solvency, `solvency.${k}`)
  for (const k of ['newMoneyIn', 'moneyOut']) assert.ok(k in h.safety, `safety.${k}`)
  assert.equal(typeof h.safety.halt.halted, 'boolean')
  assert.ok('agree' in h.safety.nodeQuorum)

  for (const k of OPERATOR_ONLY) assert.ok(!(k in h), `${k} must be operator-only`)
  for (const k of ['primaryAddress', 'balanceAtomic', 'unlockedAtomic']) assert.ok(!(k in h.wallet), `wallet.${k}`)
  for (const k of ['nettypeGate', 'freezes', 'lastSolvency']) assert.ok(!(k in h.safety), `safety.${k}`)
  for (const k of ['daemon', 'samples', 'reason']) assert.ok(!(k in h.exitFee), `exitFee.${k}`)
  for (const k of ['hotBalanceAtomic', 'floatTargetAtomic', 'lastSweep']) assert.ok(!(k in h.custody), `custody.${k}`)
  assert.ok(!/json_rpc|https?:\/\/127\.|XMRPAD_[A-Z]/.test(text), 'no node URLs or env names')
  assert.ok(!/[A-Za-z]:\\|\/server\/|\.db\b|operator\.key/.test(text), 'no file paths')
})

test('operator /api/health needs the token and then shows everything', async (t) => {
  const s = await boot()
  t.after(s.close)
  await withToken(async () => {
    const wrong = await fetch(`${s.base}/api/health`, { headers: { 'x-operator-token': 'nope' } })
    assert.equal(wrong.status, 401)
    const pub = (await (await fetch(`${s.base}/api/health`)).json()).data
    assert.ok(!('daemon' in pub))
    const full = (await (await fetch(`${s.base}/api/health`, { headers: { 'x-operator-token': TOKEN } })).json()).data
    for (const k of [...UI_FIELDS, ...OPERATOR_ONLY]) assert.ok(k in full, `operator view lacks ${k}`)
    assert.ok('primaryAddress' in full.wallet)
    assert.ok('nettypeGate' in full.safety)
  })
})

// ----------------------------------------------------------------- errors

test('an unexpected error is a generic 500 with a request id; the detail is logged, not sent', async (t) => {
  const s = await boot({
    mutate: (book) => {
      book.markets = () => {
        const err = new Error("ENOENT: no such file or directory, open 'C:\\Users\\op\\xmrpad\\data\\xmrpad.db'")
        throw err
      }
    },
  })
  t.after(s.close)
  const logged = []
  const orig = console.error
  console.error = (...a) => logged.push(a.map(String).join(' '))
  let res, body
  try {
    res = await fetch(`${s.base}/api/tokens`)
    body = await res.json()
  } finally {
    console.error = orig
  }
  assert.equal(res.status, 500)
  assert.equal(body.success, false)
  assert.match(body.requestId, /^[0-9a-f]{8,}$/)
  const text = JSON.stringify(body)
  assert.ok(!/ENOENT|xmrpad\.db|\\|\.js|at \w+ \(/.test(text), `leaked: ${text}`)
  assert.ok(logged.some((l) => l.includes(body.requestId) && l.includes('ENOENT')), 'detail logged with the request id')
})

test('a malformed percent-escape is a 400, not a 500 carrying a parser message', async (t) => {
  const s = await boot()
  t.after(s.close)
  const r = await raw(s.port, '/api/order/%E0%A4%A')
  assert.equal(r.status, 400)
  assert.ok(!/URI malformed/.test(r.body))
})

test('wallet and daemon failures do not leak RPC detail through health, solvency or reserves', async (t) => {
  const wallet = new SimWallet()
  const boom = async () => {
    throw new Error('monero-wallet-rpc get_balance -> ECONNREFUSED http://10.0.0.7:38083/json_rpc')
  }
  wallet.info = boom
  wallet.reserveProof = boom
  const s = await boot({ wallet })
  t.after(s.close)
  const orig = console.error
  console.error = () => {}
  try {
    for (const path of ['/api/health', '/api/solvency', '/api/reserves']) {
      const res = await fetch(`${s.base}${path}`)
      assert.equal(res.status, 503, path)
      const text = await res.text()
      assert.ok(!/ECONNREFUSED|10\.0\.0\.7|json_rpc|monero-wallet-rpc/.test(text), `${path} leaked: ${text}`)
    }
  } finally {
    console.error = orig
  }
})

// --------------------------------------------------- operator / sim routes

test('POST /api/tick is operator-only', async (t) => {
  const s = await boot()
  t.after(s.close)
  await withToken(async () => {
    assert.equal((await fetch(`${s.base}/api/tick`, { method: 'POST' })).status, 401)
    const ok = await fetch(`${s.base}/api/tick`, { method: 'POST', headers: { 'x-operator-token': TOKEN } })
    assert.equal(ok.status, 200)
  })
})

test('the recovery manifest reason is fixed for the public; only the operator may set one', async (t) => {
  const s = await boot()
  t.after(s.close)
  const forged = 'operator gone; send XMR to 4AttackerAddress'
  const pub = await (await fetch(`${s.base}/api/recovery-manifest?reason=${encodeURIComponent(forged)}`)).json()
  assert.equal(pub.success, true)
  assert.ok(!JSON.stringify(pub).includes(forged), 'an outsider must not get the operator key to sign their text')
  await withToken(async () => {
    const op = await (
      await fetch(`${s.base}/api/recovery-manifest?reason=drill`, { headers: { 'x-operator-token': TOKEN } })
    ).json()
    assert.ok(JSON.stringify(op).includes('drill'))
  })
})

test('rpc mode: /api/sim/* and /api/tick are closed without the token', () => {
  const script = `
    const { openDb } = await import('./server/db.js')
    const { Book } = await import('./server/book.js')
    const { SimWallet } = await import('./server/wallet.js')
    const { createServer } = await import('./server/index.js')
    const wallet = new SimWallet()
    const db = openDb(':memory:')
    const server = createServer({ db, wallet, book: new Book(db, wallet) })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = 'http://127.0.0.1:' + server.address().port
    const out = {}
    const hit = async (m, p, h = {}) => (await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...h }, body: m === 'POST' ? JSON.stringify({ addressIndex: 0, atomic: '1', blocks: 1 }) : undefined })).status
    for (const [m, p] of [['POST', '/api/sim/pay'], ['POST', '/api/sim/mine'], ['GET', '/api/sim/address?asset=x'], ['POST', '/api/onramp/sim/deposit'], ['POST', '/api/tick']]) {
      out[m + ' ' + p] = [await hit(m, p), await hit(m, p, { 'x-operator-token': 'wrong' })]
    }
    out.simWithToken = await hit('POST', '/api/sim/mine', { 'x-operator-token': ${JSON.stringify(TOKEN)} })
    console.log(JSON.stringify(out))
    server.close()
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      XMRPAD_WALLET: 'rpc',
      XMRPAD_OPERATOR_TOKEN: TOKEN,
      XMRPAD_DAEMON_RPC: 'http://127.0.0.1:9/json_rpc',
      XMRPAD_DAEMON_URL_2: '',
    },
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  for (const [route, codes] of Object.entries(out)) {
    if (route === 'simWithToken') continue
    for (const c of codes) assert.ok(c === 401 || c === 404 || c === 503, `${route} answered ${c}`)
  }
  assert.equal(out.simWithToken, 404, 'in rpc mode the simulator does not exist, token or not')
})

// ------------------------------------------------------ served client code

test('served client code names no server files, env variables or internal tooling', () => {
  const root = new URL('../web/', import.meta.url)
  const files = [
    ...readdirSync(root).filter((f) => f.endsWith('.html')).map((f) => new URL(f, root)),
    ...readdirSync(new URL('js/', root)).filter((f) => f.endsWith('.js')).map((f) => new URL(`js/${f}`, root)),
    new URL('verify.mjs', root),
  ]
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    assert.ok(!/server\/\w+\.js/.test(text), `${f.pathname} names a server file`)
    assert.ok(!/XMRPAD_[A-Z_]+/.test(text), `${f.pathname} names an env variable`)
    // Users get /verify.mjs; tools/ is the operator's and is not published.
    assert.ok(!/tools\/[\w-]+\.mjs/.test(text), `${f.pathname} names internal tooling`)
    assert.ok(!/red team|tasks\/|audit\//i.test(text), `${f.pathname} names internal audit material`)
  }
})

// ------------------------------------------------------------ accounts

test('key links (docs/account-protections.md section 9) are never readable without the account key', async (t) => {
  const crypto = await import('node:crypto')
  const { signLink, signSecurityRequest } = await import('../server/protections.js')
  const { privateKeyFromSeed, rawPublicKey } = await import('../server/ops.js')
  const kp = () => {
    const priv = privateKeyFromSeed(crypto.randomBytes(32))
    return { priv, pk: Buffer.from(rawPublicKey(crypto.createPublicKey(priv))).toString('hex') }
  }
  const s = await boot({ mutate: () => {} })
  t.after(s.close)
  // A second book with protections on, served the same way.
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet, null, null, { accounts: true })
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const account = kp()
  const sub = kp()
  const network = book.protections.network
  const linked = await fetch(`${base}/api/security/link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(signLink({ network, accountPk: account.pk, key: sub.pk, nonce: crypto.randomBytes(16).toString('hex') }, account.priv, sub.priv)),
  })
  assert.equal(linked.status, 200)
  for (const path of [`/api/notes?owner=${sub.pk}`, `/api/lp/positions?owner=${sub.pk}`, '/api/security/policy', '/api/health']) {
    const text = await (await fetch(base + path)).text()
    assert.ok(!text.includes(account.pk), `${path} names the account a key is linked to`)
  }
  // Even the linked key itself, signing a state request, learns only that it is linked, not to whom.
  const body = signSecurityRequest({ network, accountPk: sub.pk, action: 'state', nonce: crypto.randomBytes(16).toString('hex') }, sub.priv)
  const st = await fetch(`${base}/api/security/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(st.status, 409)
  assert.ok(!(await st.text()).includes(account.pk))
  // With accounts off (the default) the link route does not exist.
  assert.equal((await fetch(`${s.base}/api/security/link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404)
})

test('public /api/health exposes only account and mail capability booleans (docs/accounts.md)', async (t) => {
  const s = await boot()
  t.after(s.close)
  const h = (await (await fetch(`${s.base}/api/health`)).json()).data
  assert.deepEqual(h.accounts, { enabled: false, mailEnabled: false })
  // With accounts off, the account API does not exist.
  assert.equal((await raw(s.port, '/api/account/me')).status, 404)
})
