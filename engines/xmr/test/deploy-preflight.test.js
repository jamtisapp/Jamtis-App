// tools/deploy-preflight.mjs: every check against a fake environment and stub
// servers (an injected fetch, no sockets), and that no secret value is ever
// printed, in the table, in JSON or from the command line.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  runPreflight,
  formatTable,
  parseEnvFile,
  permProblem,
  redact,
  main,
  fingerprint,
  GO_LIVE_FLAGS,
  KNOWN_ENV,
  parseArgs,
} from '../tools/deploy-preflight.mjs'

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0)
const HEIGHT = 3_000_000
const ADDR = '4' + 'A'.repeat(94)
const OWNER = 'ab'.repeat(32)

const SECRETS = {
  XMRPAD_OPERATOR_TOKEN: 'optok-' + 'a1'.repeat(20),
  XMRPAD_SNAPSHOT_KEY: 'snapk-' + 'b2'.repeat(20),
  XMRPAD_ACCOUNT_SECRET: 'c3'.repeat(32),
  XMRPAD_SOCIAL_TOKEN: 'padtk-' + 'd4'.repeat(20),
  XMRPAD_WALLET_RPC_PASS: 'rpcpw-' + 'e5'.repeat(20),
}
const UNIVERSE_SECRET = 'unisec-' + 'f6'.repeat(20)
const MONERO_TOKEN = 'montk-' + '07'.repeat(20)
const SEED_HEX = '18'.repeat(32)

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'))
  fs.mkdirSync(path.join(dir, 'data'))
  fs.mkdirSync(path.join(dir, 'mirror'))
  fs.writeFileSync(path.join(dir, 'operator.key'), SEED_HEX + '\n')
  fs.writeFileSync(path.join(dir, 'allowlist.json'), JSON.stringify({ keys: [OWNER, 'cd'.repeat(32)], addresses: [ADDR, '8' + 'B'.repeat(94)] }))
  const env = {
    XMRPAD_NETWORK: 'mainnet',
    XMRPAD_WALLET: 'rpc',
    XMRPAD_WALLET_RPC_URL: 'http://127.0.0.1:18083/json_rpc',
    XMRPAD_WALLET_RPC_USER: 'xmrpad',
    XMRPAD_DAEMON_RPC: 'http://127.0.0.1:18081/json_rpc',
    XMRPAD_DAEMON_URL_2: 'http://10.66.0.2:18089/json_rpc',
    XMRPAD_DB: path.join(dir, 'data', 'xmrpad.db'),
    XMRPAD_OPERATOR_KEY: path.join(dir, 'operator.key'),
    XMRPAD_ALLOWLIST_FILE: path.join(dir, 'allowlist.json'),
    XMRPAD_OWNER_KEYS: OWNER,
    XMRPAD_MAX_ORDER_ATOMIC: '20000000000',
    XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: '500000000000',
    XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: '550000000000',
    XMRPAD_CONFIRMATIONS: '10',
    XMRPAD_EXIT_FINALITY: '15',
    XMRPAD_SNAPSHOT_MIRROR_DIR: path.join(dir, 'mirror'),
    XMRPAD_ONRAMP: 'off',
    XMRPAD_BACKED_CHARACTERS: 'on',
    XMRPAD_BACKED_CHARACTERS_MAINNET: 'i-understand',
    XMRPAD_ACCOUNTS: 'on',
    XMRPAD_PUBLIC_ORIGIN: 'https://pad.example',
    XMRPAD_MAIL: 'off',
    XMRPAD_SOCIAL: 'on',
    XMRPAD_SOCIAL_URL: 'http://127.0.0.1:5300',
    ...SECRETS,
  }
  const universeEnv = {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    UNIVERSE_SECRET,
    UNIVERSE_WORLD_TOKENS: `pad=${SECRETS.XMRPAD_SOCIAL_TOKEN},monero=${MONERO_TOKEN}`,
    UNIVERSE_STAFF: 'p1=TEAM|MOD',
  }
  return { dir, env, universeEnv }
}

const ALL_SECRETS = [...Object.values(SECRETS), UNIVERSE_SECRET, MONERO_TOKEN, SEED_HEX]

/** A fake network: daemons, a digest-protected wallet-rpc, the universe and the book. */
function fakeNet(over = {}) {
  const o = {
    nettype1: 'mainnet',
    nettype2: 'mainnet',
    height1: HEIGHT,
    height2: HEIGHT + 1,
    hash2: 'aa'.repeat(32),
    synced2: true,
    walletNettype: 'mainnet',
    walletHeight: HEIGHT,
    blockAgeSec: 60,
    walletLogin: true,
    walletPass: SECRETS.XMRPAD_WALLET_RPC_PASS,
    universeUp: true,
    padToken: SECRETS.XMRPAD_SOCIAL_TOKEN,
    down: new Set(),
    health: null,
    ...over,
  }
  const calls = []
  const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } })
  const rpc = (result) => json({ jsonrpc: '2.0', id: '0', result })
  const nonce = crypto.randomBytes(8).toString('hex')

  function checkDigest(header, method, uri) {
    const p = {}
    for (const m of header.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) p[m[1]] = m[2] ?? m[3]
    const md5 = (s) => crypto.createHash('md5').update(s).digest('hex')
    const ha1 = md5(`xmrpad:monero-rpc:${o.walletPass}`)
    const ha2 = md5(`${method}:${uri}`)
    return p.nonce === nonce && p.response === md5(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`)
  }

  async function fetchImpl(input, init = {}) {
    const url = new URL(String(input))
    calls.push({ url: url.href, headers: init.headers ?? {} })
    if (o.down.has(url.host)) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } })
    const body = init.body ? JSON.parse(init.body) : null
    if (url.host === '127.0.0.1:18081' || url.host === '10.66.0.2:18089') {
      const first = url.host === '127.0.0.1:18081'
      if (body.method === 'get_info') {
        return rpc({
          nettype: first ? o.nettype1 : o.nettype2,
          synchronized: first ? true : o.synced2,
          busy_syncing: false,
          offline: false,
          height: first ? o.height1 : o.height2,
          target_height: first ? o.height1 : o.height2,
          status: 'OK',
        })
      }
      if (body.method === 'get_block_header_by_height') return rpc({ block_header: { hash: first ? 'aa'.repeat(32) : o.hash2, height: body.params.height } })
      if (body.method === 'get_last_block_header') return rpc({ block_header: { timestamp: Math.floor(NOW / 1000) - o.blockAgeSec } })
    }
    if (url.host === '127.0.0.1:18083') {
      if (o.walletLogin) {
        const auth = init.headers?.authorization
        if (!auth) return json({}, 401, { 'www-authenticate': `Digest qop="auth",algorithm=MD5,realm="monero-rpc",nonce="${nonce}",stale=false, Digest qop="auth",algorithm=MD5-sess,realm="monero-rpc",nonce="${nonce}",stale=false` })
        if (!checkDigest(auth, 'POST', url.pathname)) return json({}, 401, { 'www-authenticate': `Digest qop="auth",algorithm=MD5,realm="monero-rpc",nonce="${nonce}"` })
      }
      if (body.method === 'get_version') return rpc({ version: 65562 })
      if (body.method === 'get_address') return rpc({ address: ADDR })
      if (body.method === 'validate_address') return rpc({ valid: true, nettype: o.walletNettype })
      if (body.method === 'get_height') return rpc({ height: o.walletHeight })
      if (body.method === 'get_balance') {
        return new Response('{"jsonrpc":"2.0","id":"0","result":{"balance":12345678901234567890,"unlocked_balance":600000000000}}', { status: 200 })
      }
    }
    if (url.host === '127.0.0.1:5300') {
      if (!o.universeUp) return json({ error: 'down' }, 502)
      if (url.pathname === '/healthz') return json({ ok: true, service: 'universe' })
      if (url.pathname === '/api/u/me') return init.headers?.['x-world-token'] === o.padToken ? json({ error: 'Sign in first.' }, 401) : json({ error: 'Only a world server can connect here.' }, 403)
    }
    if (url.host === '127.0.0.1:5190' && url.pathname === '/api/health') return json(o.health)
    return json({ error: 'not found' }, 404)
  }
  return { fetchImpl, calls }
}

const fakeStat = (dir, { mode = 0o100600, sameDev = false } = {}) => (p) => ({
  mode: fs.statSync(p).isDirectory() ? 0o040750 : mode,
  dev: sameDev ? 1 : p.startsWith(path.join(dir, 'mirror')) ? 2 : 1,
})

async function run({ env, universeEnv, dir }, net = fakeNet(), extra = {}) {
  return runPreflight({
    env,
    universeEnv,
    seed: '0.4',
    fetchImpl: net.fetchImpl,
    now: NOW,
    platform: 'linux',
    stat: fakeStat(dir),
    statfs: () => ({ bavail: 1_000_000_000, bsize: 4096 }),
    uid: 1000,
    nodeVersion: '24.3.0',
    ...extra,
  })
}

const row = (result, check) => result.rows.find((r) => r.check === check)
const fails = (result) => result.rows.filter((r) => r.status === 'FAIL')

function assertNoSecrets(text, extra = []) {
  for (const s of [...ALL_SECRETS, ...extra]) assert.ok(!String(text).includes(s), `a secret value leaked into the output: ${s.slice(0, 6)}…`)
}

test('a correct mainnet go-live configuration has no FAIL', async () => {
  const ctx = setup()
  const r = await run(ctx)
  assert.deepEqual(fails(r), [], JSON.stringify(fails(r), null, 1))
  assert.equal(r.ok, true)
  assert.equal(row(r, 'daemons agree').status, 'PASS')
  assert.equal(row(r, 'wallet-rpc auth').status, 'PASS')
  assert.equal(row(r, 'wallet nettype').status, 'PASS')
  assert.equal(row(r, 'universe pad token').status, 'PASS')
  assert.equal(row(r, 'pad token matches').status, 'PASS')
  assert.match(row(r, 'wallet balance').detail, /^12345678\.90123456789 XMR/) // exact above 2^53
  assert.match(row(r, 'XMRPAD_OPERATOR_KEY').detail, /public key [0-9a-f]{64}/)
  assert.equal(row(r, 'book listen address').status, 'PASS')
  assertNoSecrets(formatTable(r.rows, r.counts))
  assertNoSecrets(JSON.stringify(r.rows))
})

test('no secret value appears in any output, even when checks fail or a secret is pasted into the wrong variable', async () => {
  const ctx = setup()
  // short and reused secrets fail, and print only lengths and fingerprints
  ctx.env.XMRPAD_SNAPSHOT_KEY = 'short-snap-key'
  ctx.env.XMRPAD_SOCIAL_TOKEN = 'tiny-pad-tok'
  ctx.env.XMRPAD_ACCOUNT_SECRET = SECRETS.XMRPAD_OPERATOR_TOKEN
  // a secret pasted where a plain value belongs: the row would echo it, the scrub removes it
  ctx.env.XMRPAD_WALLET = SECRETS.XMRPAD_OPERATOR_TOKEN
  ctx.env.XMRPAD_NETWORK = SECRETS.XMRPAD_WALLET_RPC_PASS
  const net = fakeNet({ walletPass: 'something-else', padToken: 'nope', universeUp: true })
  const r = await run(ctx, net)
  assert.equal(r.ok, false)
  assert.equal(row(r, 'secrets distinct').status, 'FAIL')
  assert.equal(row(r, 'XMRPAD_SNAPSHOT_KEY').status, 'FAIL')
  assert.match(row(r, 'XMRPAD_SNAPSHOT_KEY').detail, /^14 chars, fp [0-9a-f]{8}/)
  assert.match(row(r, 'XMRPAD_WALLET').detail, /\[redacted\]/)
  const out = formatTable(r.rows, r.counts) + JSON.stringify(r.rows)
  assertNoSecrets(out, ['short-snap-key', 'tiny-pad-tok'])
  // the fingerprint is a hash prefix, not the value
  assert.ok(out.includes(fingerprint('short-snap-key')))
})

test('mainnet guards: each refusal the book would make is a FAIL here first', async () => {
  const cases = [
    [{ XMRPAD_NETWORK: 'stagenet' }, 'XMRPAD_NETWORK'],
    [{ XMRPAD_WALLET: 'sim' }, 'XMRPAD_WALLET'],
    [{ XMRPAD_CONFIRMATIONS: '3' }, 'XMRPAD_CONFIRMATIONS'],
    [{ XMRPAD_EXIT_FINALITY: '12' }, 'XMRPAD_EXIT_FINALITY'],
    [{ XMRPAD_CONFIRMATIONS: '20', XMRPAD_EXIT_FINALITY: '15' }, 'XMRPAD_EXIT_FINALITY'],
    [{ XMRPAD_RULES_NOTICE_HOURS: '24' }, 'XMRPAD_RULES_NOTICE_HOURS'],
    [{ XMRPAD_TEST_MIN_BUY_ATOMIC: '1' }, 'no XMRPAD_TEST_*'],
    [{ XMRPAD_BATCH_PAYOUTS: 'on' }, 'XMRPAD_BATCH_PAYOUTS'],
    [{ XMRPAD_MAX_ORDER_ATOMIC: undefined }, 'XMRPAD_MAX_ORDER_ATOMIC'],
    [{ XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: '0' }, 'XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC'],
    [{ XMRPAD_MAX_ORDER_ATOMIC: '600000000000' }, 'caps order'],
    [{ XMRPAD_MAX_ORDER_ATOMIC: '5000000000' }, 'caps vs plan'],
    [{ XMRPAD_WATCH_MS: 'abc' }, 'numeric settings'],
    [{ XMRPAD_ONRAMP: 'sim' }, 'XMRPAD_ONRAMP'],
    [{ HOST: '0.0.0.0' }, 'book listen address'],
    [{ XMRPAD_PAIR_POOLS: 'on', XMRPAD_PAIR_POOLS_MAINNET: 'i-understand' }, 'XMRPAD_PAIR_POOLS'],
    [{ XMRPAD_BALANCES: 'on' }, 'XMRPAD_BALANCES'],
    [{ XMRPAD_BALANCES: 'on' }, 'XMRPAD_BALANCES_MAINNET'],
    [{ XMRPAD_BACKED_CHARACTERS_MAINNET: undefined }, 'XMRPAD_BACKED_CHARACTERS_MAINNET'],
    [{ XMRPAD_SOCIAL: 'off' }, 'XMRPAD_SOCIAL'],
    [{ XMRPAD_SOCIAL_URL: 'http://universe.example:5300' }, 'XMRPAD_SOCIAL_URL'],
    [{ XMRPAD_PUBLIC_ORIGIN: 'http://pad.example' }, 'XMRPAD_PUBLIC_ORIGIN'],
    [{ XMRPAD_PUBLIC_ORIGIN: 'https://pad.example/app' }, 'XMRPAD_PUBLIC_ORIGIN'],
    [{ XMRPAD_TRUST_PROXY: 'off' }, 'XMRPAD_TRUST_PROXY'],
    [{ XMRPAD_LOOPBACK_EXEMPT: 'on' }, 'XMRPAD_LOOPBACK_EXEMPT'],
    [{ XMRPAD_OPLOG: 'off' }, 'XMRPAD_OPLOG'],
    [{ XMRPAD_WALLET_RPC_URL: 'http://10.0.0.5:18083/json_rpc' }, 'XMRPAD_WALLET_RPC_URL'],
    [{ XMRPAD_DAEMON_URL_2: undefined }, 'XMRPAD_DAEMON_URL_2'],
    [{ XMRPAD_DAEMON_URL_2: 'http://127.0.0.1:18081/json_rpc' }, 'XMRPAD_DAEMON_URL_2'],
    [{ XMRPAD_DAEMON_URL_2: 'https://user:pw@node.example/json_rpc' }, 'XMRPAD_DAEMON_URL_2'],
    [{ XMRPAD_ALLOWLIST_FILE: undefined }, 'XMRPAD_ALLOWLIST_FILE'],
    [{ XMRPAD_OWNER_KEYS: 'ef'.repeat(32) }, 'XMRPAD_OWNER_KEYS'],
    [{ XMRPAD_OPERATOR_KEY: undefined }, 'XMRPAD_OPERATOR_KEY'],
    [{ XMRPAD_OPERATOR_KEY: '/nonexistent/operator.key' }, 'XMRPAD_OPERATOR_KEY'],
    [{ XMRPAD_OPERATOR_TOKEN: 'short' }, 'XMRPAD_OPERATOR_TOKEN'],
    [{ XMRPAD_WALLET_RPC_PASS: 'short' }, 'wallet-rpc login'],
    [{ XMRPAD_ACCOUNT_SECRET: 'not-a-secret' }, 'XMRPAD_ACCOUNT_SECRET'],
    [{ XMRPAD_SNAPSHOT_MIRROR_DIR: undefined }, 'XMRPAD_SNAPSHOT_MIRROR_DIR'],
    [{ XMRPAD_GUARDIANS: '{nope' }, 'XMRPAD_GUARDIANS'],
  ]
  for (const [patch, check] of cases) {
    const ctx = setup()
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete ctx.env[k]
      else ctx.env[k] = v
    }
    const r = await run(ctx)
    const got = row(r, check)
    assert.ok(got, `no row ${check} for ${JSON.stringify(patch)}`)
    assert.equal(got.status, 'FAIL', `${JSON.stringify(patch)} -> ${check}: ${got.status} ${got.detail}`)
    assert.equal(r.ok, false)
  }
})

test('--expect follows an owner decision instead of the default launch flags', async () => {
  const ctx = setup()
  ctx.env.XMRPAD_ACCOUNTS = 'off'
  assert.equal(row(await run(ctx), 'XMRPAD_ACCOUNTS').status, 'FAIL')
  const r = await run(ctx, fakeNet(), { expect: { XMRPAD_ACCOUNTS: 'off' } })
  assert.equal(row(r, 'XMRPAD_ACCOUNTS').status, 'PASS')
  assert.equal(row(r, 'accounts config').status, 'SKIP')
  assert.ok('XMRPAD_BALANCES' in GO_LIVE_FLAGS && GO_LIVE_FLAGS.XMRPAD_BALANCES === 'off')
})

test('unknown XMRPAD_* names and stray acknowledgements are reported', async () => {
  const ctx = setup()
  ctx.env.XMRPAD_CREATOR_STUDIO = 'on'
  ctx.env.XMRPAD_CONFIRMATION = '3' // typo
  ctx.env.XMRPAD_PAIR_POOLS_MAINNET = 'i-understand'
  const r = await run(ctx)
  assert.equal(row(r, 'unknown XMRPAD_* names').status, 'WARN')
  assert.match(row(r, 'unknown XMRPAD_* names').detail, /XMRPAD_CONFIRMATION, XMRPAD_CREATOR_STUDIO/)
  assert.equal(row(r, 'XMRPAD_PAIR_POOLS_MAINNET').status, 'WARN')
})

test('live checks: wrong nettype, unsynced or disagreeing nodes, a stale clock, a lagging wallet', async () => {
  const cases = [
    [{ nettype1: 'stagenet' }, 'daemon 1'],
    [{ nettype2: 'testnet' }, 'daemon 2'],
    [{ synced2: false }, 'daemon 2'],
    [{ height2: HEIGHT + 9 }, 'daemons agree'],
    [{ hash2: 'bb'.repeat(32) }, 'daemons agree'],
    [{ walletNettype: 'stagenet' }, 'wallet nettype'],
    [{ walletHeight: HEIGHT - 50 }, 'wallet synced'],
    [{ blockAgeSec: -900 }, 'clock skew'],
    [{ blockAgeSec: 7200 }, 'clock skew'],
    [{ walletPass: 'not-the-configured-password' }, 'wallet-rpc'],
    [{ universeUp: false }, 'universe /healthz'],
    [{ padToken: 'another-token' }, 'universe pad token'],
    [{ down: new Set(['10.66.0.2:18089']) }, 'daemon 2'],
    [{ down: new Set(['127.0.0.1:18083']) }, 'wallet-rpc'],
  ]
  for (const [over, check] of cases) {
    const ctx = setup()
    const r = await run(ctx, fakeNet(over))
    const got = row(r, check)
    assert.ok(got, `no row ${check} for ${JSON.stringify(over)}`)
    assert.equal(got.status, 'FAIL', `${JSON.stringify(over)} -> ${check}: ${got.status} ${got.detail}`)
    assertNoSecrets(formatTable(r.rows, r.counts))
  }
})

test('a wallet-rpc without a login fails the mainnet deployment gate', async () => {
  const ctx = setup()
  const r = await run(ctx, fakeNet({ walletLogin: false }))
  assert.equal(row(r, 'wallet-rpc auth').status, 'FAIL')
  assert.match(row(r, 'wallet-rpc auth').detail, /did not ask/)
  delete ctx.env.XMRPAD_WALLET_RPC_USER
  delete ctx.env.XMRPAD_WALLET_RPC_PASS
  const r2 = await run(ctx, fakeNet({ walletLogin: false }))
  assert.equal(row(r2, 'wallet-rpc login').status, 'FAIL')
  assert.equal(row(r2, 'wallet-rpc auth').status, 'FAIL')
  assert.match(row(r2, 'wallet-rpc auth').detail, /without a login/)
})

test('the pad world token is sent only to the universe, and wallet credentials only as a digest', async () => {
  const ctx = setup()
  const net = fakeNet()
  await run(ctx, net)
  for (const c of net.calls) {
    const sent = JSON.stringify(c.headers)
    if (!c.url.startsWith('http://127.0.0.1:5300/')) assert.ok(!sent.includes(SECRETS.XMRPAD_SOCIAL_TOKEN), c.url)
    assert.ok(!sent.includes(SECRETS.XMRPAD_WALLET_RPC_PASS), c.url)
    assert.ok(!sent.includes(SECRETS.XMRPAD_OPERATOR_TOKEN), c.url)
  }
})

test('file permissions: key and env files must be 600/400, data not readable by others', async () => {
  assert.equal(permProblem(0o100600, 'secret'), null)
  assert.equal(permProblem(0o100400, 'secret'), null)
  assert.match(permProblem(0o100640, 'secret'), /group or others/)
  assert.equal(permProblem(0o040750, 'private'), null)
  assert.match(permProblem(0o040755, 'private'), /readable by others/)
  assert.match(permProblem(0o100666, 'integrity'), /writable by anyone/)
  const ctx = setup()
  const r = await run(ctx, fakeNet(), { stat: fakeStat(ctx.dir, { mode: 0o100644 }), envFilePath: ctx.env.XMRPAD_OPERATOR_KEY })
  assert.equal(row(r, 'perms operator key').status, 'FAIL')
  assert.equal(row(r, 'perms env file').status, 'FAIL')
  const w = await run(ctx, fakeNet(), { platform: 'win32' })
  assert.equal(row(w, 'perms operator key').status, 'SKIP')
  const same = await run(ctx, fakeNet(), { stat: fakeStat(ctx.dir, { sameDev: true }) })
  assert.equal(row(same, 'XMRPAD_SNAPSHOT_MIRROR_DIR').status, 'WARN')
})

test('universe env: production, distinct world tokens, the pad token matching the book', async () => {
  const ctx = setup()
  ctx.universeEnv.NODE_ENV = 'development'
  ctx.universeEnv.UNIVERSE_WORLD_TOKENS = `pad=${'x'.repeat(40)},monero=${MONERO_TOKEN}`
  ctx.universeEnv.HOST = '0.0.0.0'
  const r = await run(ctx)
  assert.equal(row(r, 'universe NODE_ENV').status, 'FAIL')
  assert.equal(row(r, 'pad token matches').status, 'FAIL')
  assert.equal(row(r, 'universe HOST').status, 'FAIL')
  assertNoSecrets(formatTable(r.rows, r.counts), ['x'.repeat(40)])
})

test('disk space and node version', async () => {
  const ctx = setup()
  const r = await run(ctx, fakeNet(), { statfs: () => ({ bavail: 1000, bsize: 4096 }), nodeVersion: '22.1.0' })
  assert.equal(row(r, 'disk (book DB)').status, 'FAIL')
  assert.equal(row(r, 'node version').status, 'FAIL')
})

test('--book-url reads the public health and compares it with the environment', async () => {
  const ctx = setup()
  const good = {
    network: 'mainnet',
    simulated: false,
    confirmationsRequired: 10,
    exitFinalityConfirmations: 15,
    solvency: { solvent: true, heldAtomic: '600000000000', liabilitiesAtomic: '400000000000' },
    safety: {
      nettypeOk: true,
      nodeQuorum: { configured: true, agree: true },
      allowlist: { enabled: true, keys: 2, addresses: 2 },
      caps: { maxOrderAtomic: '20000000000', maxMarketLiabilitiesAtomic: '500000000000', maxBookLiabilitiesAtomic: '550000000000' },
      halt: { halted: false },
      newMoneyIn: 'open',
      moneyOut: 'open',
    },
  }
  const r = await run(ctx, fakeNet({ health: good }), { bookUrl: 'http://127.0.0.1:5190' })
  assert.equal(row(r, 'book health').status, 'PASS', row(r, 'book health').detail)
  assert.equal(row(r, 'wallet vs liabilities').status, 'PASS')
  const bad = structuredClone(good)
  bad.simulated = true
  bad.safety.nodeQuorum.agree = false
  bad.solvency = { solvent: false, heldAtomic: '1', liabilitiesAtomic: '2' }
  const r2 = await run(ctx, fakeNet({ health: bad }), { bookUrl: 'http://127.0.0.1:5190' })
  assert.match(row(r2, 'book health').detail, /simulated wallet; nodes disagree; not solvent/)
  assert.equal(row(r2, 'wallet vs liabilities').status, 'FAIL')
  for (const patch of [{ newMoneyIn: 'restore' }, { moneyOut: 'reconcile' }, { moneyOut: undefined }, { halt: { halted: true } }]) {
    const health = structuredClone(good)
    Object.assign(health.safety, patch)
    assert.equal(row(await run(ctx, fakeNet({ health }), { bookUrl: 'http://127.0.0.1:5190' }), 'book health').status, 'FAIL')
  }
  for (const held of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'oops']) {
    const missing = structuredClone(good)
    missing.solvency.heldAtomic = held
    assert.equal(row(await run(ctx, fakeNet({ health: missing }), { bookUrl: 'http://127.0.0.1:5190' }), 'wallet vs liabilities').status, 'FAIL')
  }
})

test('offline preflight never calls fetch and explicitly skips live checks', async () => {
  const r = await run(setup(), { fetchImpl: () => { assert.fail('offline network access') } }, { offline: true })
  assert.equal(r.ok, true)
  assert.equal(row(r, 'live checks').status, 'SKIP')
  assert.match(row(r, 'live checks').detail, /not deployment approval/)
  assert.equal(row(r, 'daemon 1'), undefined)
})

test('legacy balance caps are unknown and cannot silently limit balances', async () => {
  const ctx = setup()
  Object.assign(ctx.env, { XMRPAD_BALANCES: 'on', XMRPAD_BALANCES_MAINNET: 'i-understand' })
  const extra = { expect: { XMRPAD_BALANCES: 'on' } }
  let r = await run(ctx, fakeNet(), extra)
  assert.equal(r.ok, true)
  assert.equal(row(r, 'XMRPAD_MAX_BALANCE_ATOMIC'), undefined)
  Object.assign(ctx.env, { XMRPAD_MAX_BALANCE_DEPOSIT_ATOMIC: '40000000000', XMRPAD_MAX_BALANCE_ATOMIC: '50000000000', XMRPAD_MAX_BALANCES_TOTAL_ATOMIC: '250000000000' })
  r = await run(ctx, fakeNet(), extra)
  assert.equal(r.ok, true)
  assert.equal(row(r, 'unknown XMRPAD_* names').status, 'WARN')
  assert.match(row(r, 'unknown XMRPAD_* names').detail, /XMRPAD_MAX_BALANCE_ATOMIC/)
  assert.match(row(r, 'unknown XMRPAD_* names').detail, /XMRPAD_MAX_BALANCE_DEPOSIT_ATOMIC/)
  assert.match(row(r, 'unknown XMRPAD_* names').detail, /XMRPAD_MAX_BALANCES_TOTAL_ATOMIC/)
})

test('balance funding creates the Pad address before asking for a withdrawal destination', () => {
  const balance = fs.readFileSync(new URL('../web/js/balance.js', import.meta.url), 'utf8')
  const terminal = fs.readFileSync(new URL('../web/js/terminal.js', import.meta.url), 'utf8')
  assert.match(balance, /Add a destination only when you choose to withdraw/)
  assert.match(balance, /Your Pad deposit address/)
  assert.match(balance, /Copy deposit address/)
  assert.match(balance, /Need a Monero wallet\?/)
  assert.match(balance, /Cake Wallet for iPhone/)
  assert.match(balance, /Cake Wallet for Android/)
  assert.match(balance, /getmonero\.org\/downloads\/#mobilelight/)
  assert.doesNotMatch(balance, /refund address first|balance deposit limit/)
  assert.match(terminal, /Full deposit amount credited/)
  assert.match(terminal, /Withdrawal destination.*Chosen later/)
})

test('CLI rejects invalid gate arguments rather than silently falling back', () => {
  for (const argv of [
    ['--seed', '0.2'], ['--network', 'typo'], ['--timeout-ms', 'NaN'],
    ['--timeout-ms', '-1'], ['--min-free-gb', '0'], ['--min-free-gb', 'NaN'],
    ['--offline', '--book-url', 'http://127.0.0.1:5190'],
    ['--book-url', 'https://user:pass@example.org'],
  ]) assert.throws(() => parseArgs(argv))
  assert.equal(parseArgs(['--offline']).offline, true)
})

test('deployment env is parser-safe, uses the approved small-seed caps, and rejects unfilled placeholders', async () => {
  const src = fs.readFileSync(new URL('../deploy/team-mainnet/book.env.example', import.meta.url), 'utf8')
  const env = parseEnvFile(src)
  for (const [name, value] of Object.entries(env)) {
    assert.ok(KNOWN_ENV.includes(name), `unknown template variable ${name}`)
    assert.ok(!value.includes('#'), `inline comment in ${name}`)
  }
  assert.equal(env.HOST, '127.0.0.1')
  assert.equal(env.XMRPAD_MAX_ORDER_ATOMIC, '5000000000')
  assert.equal(env.XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC, '130000000000')
  assert.equal(env.XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC, '140000000000')
  for (const name of ['XMRPAD_BALANCES', 'XMRPAD_TRANSFERS_TO_OTHERS', 'XMRPAD_PAIR_POOLS', 'XMRPAD_ONRAMP']) assert.equal(env[name], 'off')
  const ctx = setup()
  ctx.env.XMRPAD_OPERATOR_TOKEN = 'REPLACE_OPERATOR_TOKEN'
  const r = await run(ctx, fakeNet(), { offline: true })
  assert.equal(row(r, 'deployment placeholders').status, 'FAIL')
  assert.match(row(r, 'deployment placeholders').detail, /XMRPAD_OPERATOR_TOKEN/)
  const unit = fs.readFileSync(new URL('../deploy/team-mainnet/xmrpad.service', import.meta.url), 'utf8')
  assert.match(unit, /ExecStartPre=.*deploy-preflight\.mjs --env-file \/etc\/xmrpad\/book\.env --seed 0\.1/)
  assert.ok(!/^ExecStartPre=.*--offline/m.test(unit))
  assert.match(unit, /User=xmrpad/)
})

test('parseEnvFile reads the systemd EnvironmentFile subset the runbook uses', () => {
  const env = parseEnvFile('# comment\n; also\nA=1\nB="two words"\n C = \'x\' \nbad line\n=no\nD=a=b\n')
  assert.deepEqual(env, { A: '1', B: 'two words', C: 'x', D: 'a=b' })
})

test('redact removes every occurrence of every secret', () => {
  assert.equal(redact('a SECRET b SECRET', ['SECRET']), 'a [redacted] b [redacted]')
})

test('the command line: exit codes, and no secret on stdout or stderr', async () => {
  const ctx = setup()
  // every service on a closed loopback port: everything live fails, quickly
  const env = { ...ctx.env, XMRPAD_WALLET_RPC_URL: 'http://127.0.0.1:9/json_rpc', XMRPAD_DAEMON_RPC: 'http://127.0.0.1:9/json_rpc', XMRPAD_DAEMON_URL_2: 'http://127.0.0.2:9/json_rpc', XMRPAD_SOCIAL_URL: 'http://127.0.0.1:9' }
  const envFile = path.join(ctx.dir, 'book.env')
  fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n'))
  const uniFile = path.join(ctx.dir, 'universe.env')
  fs.writeFileSync(uniFile, Object.entries(ctx.universeEnv).map(([k, v]) => `${k}=${v}`).join('\n'))
  for (const extra of [[], ['--json']]) {
    const p = spawnSync(process.execPath, ['tools/deploy-preflight.mjs', '--env-file', envFile, '--universe-env', uniFile, '--seed', '0.4', '--timeout-ms', '500', ...extra], { encoding: 'utf8', timeout: 60_000 })
    assert.equal(p.status, 1, p.stderr)
    assert.match(p.stdout, /FAIL/)
    assertNoSecrets(p.stdout + p.stderr)
  }
  assert.equal(spawnSync(process.execPath, ['tools/deploy-preflight.mjs', '--bogus'], { encoding: 'utf8' }).status, 2)
  const linkedRoot = path.join(ctx.dir, 'current')
  fs.symlinkSync(path.resolve('.'), linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')
  const linked = spawnSync(process.execPath, [path.join(linkedRoot, 'tools', 'deploy-preflight.mjs'), '--bogus'], { encoding: 'utf8' })
  assert.equal(linked.status, 2)
  assert.match(linked.stderr, /unknown option --bogus/)
  const lines = []
  assert.equal(await main(['--help'], { out: (s) => lines.push(s), err: (s) => lines.push(s) }), 0)
  assert.match(lines.join('\n'), /--env-file/)
  assert.equal(await main(['--expect', 'XMRPAD_NOPE=on'], { out: () => {}, err: () => {} }), 2)
})
