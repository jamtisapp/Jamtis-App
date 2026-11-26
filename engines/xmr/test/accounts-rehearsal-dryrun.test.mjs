// Dry run of tools/accounts-rehearsal.mjs: init, the whole `run`, then `sweep`,
// as child processes over HTTP against an in-process book exactly as
// server/index.js builds it from the env `init` prints (XMRPAD_ACCOUNTS on,
// spool mail, team allowlist, caps), but on the simulated wallet. A fake
// monero-wallet-rpc stands in for the six user wallets: it pays the book's
// subaddresses through SimWallet.pay and reports the book's payouts as
// incoming transfers. Proves every HTTP call the tool makes against the real
// routes before stagenet coins are spent.
//
// Clocks: part A's (TOTP) runs 30x faster from t0, and the tool computes its
// codes on the same scaled clock (XMRPAD_ACCT_CLOCK), so the run needs no real
// 30 s waits. Part B's clock is real time plus an offset the test moves 25 h
// forward before `sweep`, so the 24 h changes the run requested fall due.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const TOOL = path.join(ROOT, 'tools', 'accounts-rehearsal.mjs')

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

// Every child is killed when the test ends, and none may run longer than this:
// a tool waiting forever on a book that went away used to keep `npm test`
// from ever finishing.
const CHILDREN = new Set()
const TOOL_TIMEOUT_MS = 10 * 60_000
process.on('exit', () => {
  for (const c of CHILDREN) c.kill()
})

function runTool(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TOOL, ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    CHILDREN.add(child)
    const timer = setTimeout(() => child.kill(), TOOL_TIMEOUT_MS)
    child.on('close', () => {
      clearTimeout(timer)
      CHILDREN.delete(child)
    })
    const file = path.join(env.XMRPAD_ACCT_DIR, `${args[0]}.out`)
    let out = ''
    const take = (d) => {
      out += d
      fs.appendFileSync(file, d)
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.on('close', (code) => resolve({ code, out }))
  })
}

/** monero-wallet-rpc for accounts 1..6, backed by the book's SimWallet once it exists. */
function fakeWalletRpc(world) {
  const addr = (i) => `SIM-stagenet-user-${i}`
  const paid = [] // { txid, account, amount, height }
  const conf = (h) => Math.max(0, world.sim.blockHeight - h + 1)
  const incoming = (account) => world.sim.sent.filter((s) => s.address === addr(account))
  const methods = {
    get_address: ({ account_index }) => ({ address: addr(account_index) }),
    get_balance: () => ({ balance: 1e12, unlocked_balance: 1e12 }),
    get_height: () => ({ height: world.sim.blockHeight }),
    refresh: () => ({}),
    transfer: ({ destinations, account_index }) => {
      const [d] = destinations
      const index = [...world.sim.addresses].find(([, a]) => a === d.address)?.[0]
      if (index === undefined) throw Object.assign(new Error('unknown destination'), { code: -2 })
      const txid = world.sim.pay(index, BigInt(d.amount))
      paid.push({ txid, account: account_index, amount: d.amount, height: world.sim.blockHeight })
      return { tx_hash: txid, fee: 0 }
    },
    get_transfer_by_txid: ({ txid, account_index }) => {
      const out = paid.find((p) => p.txid === txid && p.account === account_index)
      if (out) return { transfer: { txid, type: 'out', amount: out.amount, height: out.height, confirmations: conf(out.height) } }
      const ins = incoming(account_index)
        .filter((s) => s.txid === txid)
        .map((s) => ({ txid, type: 'in', amount: Number(s.amount), height: s.height, confirmations: conf(s.height) }))
      if (!ins.length) throw Object.assign(new Error('Transaction not found.'), { code: -8 })
      return { transfer: ins[0], transfers: ins }
    },
    get_transfers: ({ account_index }) => ({ in: incoming(account_index).map((s) => ({ txid: s.txid, amount: Number(s.amount), height: s.height })) }),
    check_reserve_proof: async ({ signature }) => {
      const info = await world.sim.info()
      return signature === 'SIM-not-a-real-proof' ? { good: true, total: String(info.balanceAtomic), spent: 0 } : { good: false, total: 0, spent: 0 }
    },
  }
  return http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', async () => {
      const { method, params } = JSON.parse(body)
      try {
        if (!methods[method]) throw Object.assign(new Error(`no method ${method}`), { code: -32601 })
        const result = await methods[method](params ?? {})
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: '0', result }))
      } catch (err) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: '0', error: { code: err.code ?? -1, message: err.message } }))
      }
    })
  })
}

test('tools/accounts-rehearsal.mjs: init, run and sweep against an in-process book on the simulated wallet', { timeout: 15 * 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-acct-dry-'))
  t.after(() => {
    for (const c of CHILDREN) c.kill()
  })
  // On Windows a database file can still be held for a moment after close;
  // a leftover temp dir must never fail the test (EPERM seen in full runs).
  if (process.env.XMRPAD_DRYRUN_KEEP !== '1') {
    t.after(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {}
    })
  }
  else console.log(`[dry run] state dir ${dir}`)
  const world = { sim: null }
  const rpcServer = fakeWalletRpc(world)
  await new Promise((r) => rpcServer.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => rpcServer.close(r)))
  const rpcPort = rpcServer.address().port
  const bookPort = await freePort()
  const t0 = Date.now()
  const toolEnv = {
    XMRPAD_ACCT_DIR: dir,
    XMRPAD_ACCT_WALLETS: ['owner', 'seedonly', 'holder', 'outsider', 'listed', 'other'].map((r, i) => `${r}=${rpcPort}:${i + 1}`).join(','),
    XMRPAD_BOOK_URL: `http://127.0.0.1:${bookPort}`,
    XMRPAD_OPERATOR_TOKEN: 'dry-run-token',
    XMRPAD_ACCT_LOG: path.join(dir, 'log.md'),
    XMRPAD_ACCT_POLL_MS: '150',
    XMRPAD_ACCT_DRYRUN: '1',
    XMRPAD_ACCT_CLOCK: `${t0}:30`,
  }

  const init = await runTool(['init'], toolEnv)
  assert.equal(init.code, 0, init.out)
  assert.ok(!init.out.includes(fs.readFileSync(path.join(dir, 'account.secret'), 'utf8').trim()), 'init never prints the account secret')

  // The book, from the env init printed, on the simulated wallet.
  const env = JSON.parse(fs.readFileSync(path.join(dir, 'book-env.json'), 'utf8'))
  Object.assign(process.env, env, {
    XMRPAD_WALLET: 'sim',
    XMRPAD_ACCOUNT_SECRET: fs.readFileSync(path.join(dir, 'account.secret'), 'utf8').trim(),
    XMRPAD_OPERATOR_TOKEN: toolEnv.XMRPAD_OPERATOR_TOKEN,
  })
  const { openDb, openAccountsDb } = await import('../server/db.js')
  const { Book } = await import('../server/book.js')
  const { SimWallet } = await import('../server/wallet.js')
  const { createServer } = await import('../server/index.js')
  const { RateLimiter } = await import('../server/ratelimit.js')
  const A = await import('../server/accounts.js')
  const offset = { ms: 0 }
  const db = openDb(env.XMRPAD_DB)
  const sim = new SimWallet()
  world.sim = sim
  const book = new Book(db, sim, null, null, { protections: { now: () => Date.now() + offset.ms } })
  const scaled = () => t0 + (Date.now() - t0) * 30
  const accounts = new A.Accounts({
    db: openAccountsDb(env.XMRPAD_ACCOUNTS_DB),
    secret: A.parseSecret(process.env.XMRPAD_ACCOUNT_SECRET),
    origin: env.XMRPAD_PUBLIC_ORIGIN,
    mailer: A.makeMailer({ mode: 'spool', spoolDir: env.XMRPAD_MAIL_SPOOL, now: scaled }),
    now: scaled,
  })
  const limiter = new RateLimiter({ limits: { expensive: { burst: 1e6, perMinute: 1e6 }, write: { burst: 1e6, perMinute: 1e6 }, read: { burst: 1e6, perMinute: 1e6 } }, trustProxy: false, loopbackExempt: true })
  const server = createServer({ db, wallet: sim, book, accounts, limiter })
  await new Promise((r) => server.listen(bookPort, '127.0.0.1', r))
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }))
  // The chain: a block every 100 ms, and the watcher's tick after each.
  let busy = false
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      sim.mine(1)
      await book.tick()
    } catch (err) {
      console.error('[dry run] tick:', err.message)
    } finally {
      busy = false
    }
  }, 100)
  t.after(() => clearInterval(timer))

  const run = await runTool(['run'], toolEnv)
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
  const failed = st.results.filter((r) => !r.pass)
  console.log(fs.readFileSync(path.join(dir, 'report.md'), 'utf8'))
  assert.equal(run.code, 0, run.out.slice(-4000))
  assert.deepEqual(failed, [], 'every check of the run passes')
  assert.ok(st.results.length >= 50, `${st.results.length} checks`)

  // Too early: the 24 h changes are still pending, so sweep stops with 3.
  const early = await runTool(['sweep'], toolEnv)
  assert.equal(early.code, 3, early.out.slice(-2000))
  offset.ms = 25 * 60 * 60 * 1000
  const sweep = await runTool(['sweep'], toolEnv)
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
  assert.equal(sweep.code, 0, sweep.out.slice(-4000))
  assert.deepEqual(after.results.filter((r) => !r.pass), [], 'every check of the sweep passes')
  assert.ok(after.results.some((r) => r.step === 'sweep' && /N2 exit \(sweep\)/.test(r.check) && r.pass), 'N2 paid out on the sweep')
  const open = book.notesOf(after.orders.N2.key).filter((n) => !n.spent)
  assert.equal(open.length, 0, 'nothing left owed to account A after the sweep')
})
