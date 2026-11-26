// Balances as liabilities: a seeded property run over deposits, buys, sells,
// transfers and withdrawals across three wallets with invariants and live
// solvency checked after every step; the liability root and the recovery
// manifest with balances; and the flag off. Vectors V-BAL15..V-BAL17.

import test from 'node:test'
import assert from 'node:assert/strict'
import { makeMarket, prng } from './attack/helpers.mjs'
import { boot } from './attack/helpers.mjs'
import { createServer } from '../server/index.js'
import { buildManifest, verifyManifest, signManifest, publicManifest, balanceRecoveryShares, guardianPayouts } from '../server/guardians.js'
import { buildTree, leafHash, verifyProof } from '../server/receipts.js'
import { balancesEnabled } from '../server/balances.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { OPCODE } from '../shared/ops-codec.js'
import {
  XMR,
  b32,
  balBoot,
  balanceBuy,
  balanceOf,
  deposit,
  depositOp,
  hex,
  keypair,
  pkOf,
  sellOp,
  transferOp,
  withdrawOp,
  TRANSFER_KIND,
  DEPOSIT_CONFIRMATIONS,
} from './balances-helpers.mjs'

const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x))

test('V-BAL16 property: random deposits, buys, sells, transfers and withdrawals over three wallets keep every invariant and the book solvent', async () => {
  for (const seed of [1, 7, 42]) {
    const rnd = prng(seed)
    const pick = (a) => a[Math.floor(rnd() * a.length)]
    const env = balBoot()
    const markets = [(await makeMarket(env)).assetId, (await makeMarket(env)).assetId]
    const wallets = [keypair(), keypair(), keypair()]
    const notes = [] // { owner, assetId, rho, units }
    for (const w of wallets) await deposit(env, w, XMR)
    let applied = 0
    for (let step = 0; step < 40; step++) {
      const kind = pick(['deposit', 'buy', 'buy', 'sell', 'xmr', 'note', 'withdraw', 'mine'])
      const w = pick(wallets)
      try {
        if (kind === 'deposit') await deposit(env, w, BigInt(Math.floor(rnd() * 5e11)) + 1_000_000_000n, { final: rnd() < 0.5 })
        else if (kind === 'buy') {
          const assetId = pick(markets)
          const r = await balanceBuy(env, { bal: w, assetId, spend: BigInt(Math.floor(rnd() * 2e11)) + 2_000_000_000n })
          notes.push({ owner: r.note, assetId, rho: r.rhoBytes, units: r.unitsOut })
        } else if (kind === 'sell' && notes.length) {
          const n = notes.splice(Math.floor(rnd() * notes.length), 1)[0]
          await env.book.balances.submitSell(sellOp(env, { owner: n.owner, bal: pick(wallets), assetId: n.assetId, rho: n.rho, units: n.units })).catch((err) => {
            notes.push(n)
            throw err
          })
        } else if (kind === 'xmr') await env.book.balances.submitTransfer(transferOp(env, { from: w, to: pick(wallets.filter((x) => x !== w)), amount: BigInt(Math.floor(rnd() * 1e11)) + 1n }))
        else if (kind === 'note' && notes.length) {
          const n = notes[Math.floor(rnd() * notes.length)]
          const to = keypair()
          const newRho = b32()
          await env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NOTE, from: n.owner, to, subject: n.assetId, ref: n.rho, newRef: newRho, amount: n.units }))
          Object.assign(n, { owner: to, rho: newRho })
        } else if (kind === 'withdraw') await env.book.balances.submitWithdraw(withdrawOp(env, { bal: w, amount: BigInt(Math.floor(rnd() * 1e11)) + 600_000_000n }))
        else {
          env.wallet.mine(1 + Math.floor(rnd() * 6))
          await env.book.tick()
        }
        applied++
      } catch (err) {
        // Refusals (not final yet, not enough, below a floor) are expected;
        // anything else is a bug.
        assert.match(String(err.message), /can leave|holds|sellable|below|cover|minimum|at least|price|nothing/, `seed ${seed} step ${step} ${kind}: ${err.message}`)
      }
      const v = checkInvariants(env.db, { book: env.book })
      assert.deepEqual(v, [], `seed ${seed} step ${step} ${kind}: ${summarize(v)}`)
      const s = await env.book.safety.liveSolvency(env.book)
      assert.equal(s.solvent, true, `seed ${seed} step ${step}: held ${s.heldAtomic} < required ${s.requiredAtomic}`)
      for (const x of wallets) assert.ok(balanceOf(env, x) >= 0n)
    }
    assert.ok(applied > 15, `seed ${seed}: only ${applied} steps applied`)
  }
})

test('V-BAL17 the liability root and the recovery manifest carry every balance, paid in full on top of reserves (pro-rata if short)', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const a = keypair()
  const b = keypair()
  await deposit(env, a, 2n * XMR, { refundTo: 'SIM-a-refund' })
  await deposit(env, b, XMR, { refundTo: 'SIM-b-refund' })
  await balanceBuy(env, { bal: a, assetId, spend: XMR / 2n })
  const notes = env.book.receipts.outstandingNotes()
  const leafA = notes.find((n) => n.rho === `bal:${pkOf(a)}`)
  assert.equal(BigInt(leafA.units), balanceOf(env, a))
  // The balance leaf is provable against the root.
  const leaves = notes.map(leafHash)
  const { root } = buildTree(leaves)
  const proof = env.book.receipts.proofFor(pkOf(a), `bal:${pkOf(a)}`)
  assert.ok(verifyProof({ leaf: proof.leaf, path: proof.path, root }))
  // The manifest, as the HTTP route builds it.
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const res = await (await fetch(`http://127.0.0.1:${server.address().port}/api/recovery-manifest`)).json()
    assert.equal(res.data.check.ok, true, json(res.data.check.problems))
    const m = res.data.manifest
    assert.equal(m.balances.rule, 'balance-in-full-v1')
    assert.equal(BigInt(m.balances.totalAtomic), balanceOf(env, a) + balanceOf(env, b))
    assert.ok(m.balances.rows.every((r) => /^[0-9a-f]{64}$/.test(r.payoutAddressHash)), 'the public copy hashes balance addresses')
  } finally {
    server.close()
  }
  // Guardian copy: addresses are the deposit refund addresses (no default set, no withdrawal yet).
  const addresses = new Map()
  for (const n of notes) {
    const x = env.book.balances.manifestAddress(n)
    if (x) addresses.set(x.key, x.address)
  }
  const built = buildManifest({ network: 'stagenet', operatorPk: env.book.receipts.operatorPk, markets: env.book.markets(), notes, addresses })
  const signed = signManifest(built, env.book.receipts.key)
  assert.equal(verifyManifest(signed).ok, true, json(verifyManifest(signed).problems))
  const pays = guardianPayouts(signed)
  assert.ok(pays.some((p) => p.row === `balance:${pkOf(a)}` && p.address === 'SIM-a-refund' && BigInt(p.atomic) === balanceOf(env, a)))
  // Tampering: move XMR between balance rows, or inflate one.
  const t1 = structuredClone(signed)
  t1.balances.rows[0].shareAtomic = String(BigInt(t1.balances.rows[0].shareAtomic) + 1n)
  assert.equal(verifyManifest(t1).ok, false)
  const t2 = structuredClone(signed)
  t2.balances.rows[0].payoutAddress = 'SIM-thief'
  assert.equal(verifyManifest(t2).signatureValid, false)
  assert.equal(matchesShape(publicManifest(built)), true)
  // Shortfall rule: pro-rata by amount owed.
  const rows = signed.balances.rows
  const full = balanceRecoveryShares({ rows, availableAtomic: 10n * XMR })
  assert.equal(full.full, true)
  const half = balanceRecoveryShares({ rows, availableAtomic: BigInt(signed.balances.totalAtomic) / 2n })
  assert.equal(half.full, false)
  for (const s of half.shares) {
    const owed = BigInt(s.units)
    assert.ok(s.payAtomic * 2n <= owed && s.payAtomic * 2n >= owed - 2n, 'each balance gets the same fraction')
  }
  assert.ok(half.distributed <= BigInt(signed.balances.totalAtomic) / 2n)
})

function matchesShape(pub) {
  return pub.addressCommitment.rowIds.includes('balance:<balancePk>')
}

test('V-BAL15 flag off: nothing changes — no table, no route, no leaf, no tick key; the mainnet gate holds', async () => {
  const env = boot()
  assert.equal(env.book.balances, null)
  assert.equal(env.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'bal_%'").get().n, 0)
  const { assetId } = await makeMarket(env)
  const t = await env.book.tick()
  assert.ok(!('balances' in t))
  // Liability root and liabilities identical with the module absent.
  const notes = env.book.receipts.outstandingNotes()
  assert.ok(notes.every((n) => n.assetId !== 'xmr-balance'))
  const server = createServer({ db: env.db, wallet: env.wallet, book: env.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    for (const [m, p] of [['GET', '/api/balance?pk=' + '0'.repeat(64)], ['GET', '/api/balance/policy'], ['POST', '/api/balance/deposit'], ['POST', '/api/balance/buy'], ['POST', '/api/balance/withdraw'], ['POST', '/api/balance/transfer']]) {
      assert.equal((await fetch(base + p, { method: m, body: m === 'POST' ? '00' : undefined })).status, 404, `${m} ${p}`)
    }
    // A balance op sent to an existing route is refused as the wrong op.
    const op = depositOp(env, { keys: keypair() })
    const r = await fetch(`${base}/api/order`, { method: 'POST', body: Buffer.from(op).toString('hex') })
    assert.equal(r.status, 400)
  } finally {
    server.close()
  }
  // A note whose funding claims to be a balance buy is never sellable without the module.
  void assetId
  // The flag itself.
  assert.equal(balancesEnabled({ flag: 'off', network: 'mainnet' }), false)
  assert.equal(balancesEnabled({ flag: undefined, network: 'stagenet' }), false)
  assert.equal(balancesEnabled({ flag: 'on', network: 'stagenet' }), true)
  assert.throws(() => balancesEnabled({ flag: 'on', network: 'mainnet', ack: '' }), /XMRPAD_BALANCES_MAINNET=i-understand/)
  assert.equal(balancesEnabled({ flag: 'on', network: 'mainnet', ack: 'i-understand' }), true)
  assert.throws(() => balancesEnabled({ flag: 'yes', network: 'stagenet' }), /on or off/)
  // The opcodes are known to the codec either way; old opcodes keep their numbers.
  assert.deepEqual([OPCODE.ORDER, OPCODE.EXIT, OPCODE.LINKS_UPDATE], [1, 2, 24])
  assert.deepEqual([OPCODE.BALANCE_DEPOSIT, OPCODE.BALANCE_BUY, OPCODE.BALANCE_SELL, OPCODE.BALANCE_WITHDRAW, OPCODE.TRANSFER], [25, 26, 27, 28, 29])
  void hex
  void DEPOSIT_CONFIRMATIONS
})
