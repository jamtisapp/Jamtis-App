// Several wallets from one seed (web/js/wallets.js, docs/balances.md
// section 1): wallet 0 is byte-for-byte today's keys, derivation is
// deterministic, one seed restores every derived wallet, and the browser's
// op builders produce ops the book accepts. Vector V-BAL1.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { privateKeyFromSeed, rawPublicKey } from '../server/ops.js'
import { makeMarket } from './attack/helpers.mjs'
import { balBoot, balanceOf, hex, unhex, XMR, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, TRANSFER_KIND } from './balances-helpers.mjs'
import * as W from '../web/js/wallets.js'

const SEED = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join('') // 000102...1f

const memStore = (init = {}) => {
  const m = new Map(Object.entries(init))
  return { get: (k) => (m.has(k) ? m.get(k) : null), set: (k, v) => m.set(k, String(v)), remove: (k) => m.delete(k), m }
}

/** Today's derivation (web/js/core.js), recomputed with node:crypto, independently of wallets.js. */
const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest()
const pkFrom = (material) => hex(rawPublicKey(crypto.createPublicKey(privateKeyFromSeed(material))))
const today = {
  note: (seed, i) => pkFrom(sha(Buffer.from('XPAD-NOTE-V1'), Buffer.from(seed, 'hex'), Buffer.from(String(i)))),
  creator: (seed) => pkFrom(sha(Buffer.from('XPAD-CREATOR-V1'), Buffer.from(seed, 'hex'))),
  referrer: (seed) => pkFrom(sha(Buffer.from('XPAD-REFERRER-V1'), Buffer.from(seed, 'hex'))),
  nft: (seed) => pkFrom(sha(Buffer.from('XPAD-NFT-V1'), Buffer.from(seed, 'hex'))),
}

test('V-BAL1a wallet 0 is exactly the wallet every existing user already has (test vector against core.js)', async () => {
  // The formulas core.js uses today, read from its source, so a change there
  // breaks this test rather than silently forking wallet 0.
  const core = readFileSync(new URL('../web/js/core.js', import.meta.url), 'utf8')
  assert.ok(core.includes("sha256(utf8('XPAD-NOTE-V1'), unhex(seedHex()), utf8(String(index)))"))
  for (const d of ['CREATOR', 'REFERRER', 'NFT']) assert.ok(core.includes(`sha256(utf8('XPAD-${d}-V1'), unhex(seedHex()))`), d)
  const root0 = await W.walletRoot(SEED, 0)
  assert.equal(hex(root0), SEED, 'wallet 0 root is the seed itself')
  for (const i of [1, 2, 7]) assert.equal((await W.roleKey(root0, 'note', i)).publicKeyHex, today.note(SEED, i), `note key ${i}`)
  assert.equal((await W.roleKey(root0, 'creator')).publicKeyHex, today.creator(SEED))
  assert.equal((await W.roleKey(root0, 'referrer')).publicKeyHex, today.referrer(SEED))
  assert.equal((await W.roleKey(root0, 'nft')).publicKeyHex, today.nft(SEED))
  // Fixed vectors (docs/balances.md), so a reimplementation can check itself.
  const v = await W.walletPublicKeys(root0, { notes: 1 })
  const r1 = await W.walletRoot(SEED, 1)
  const v1 = await W.walletPublicKeys(r1, { notes: 1 })
  const vectors = { w0note1: v.notes[0], w0balance: v.balance, w1root: hex(r1), w1note1: v1.notes[0], w1balance: v1.balance }
  assert.equal(vectors.w0note1, today.note(SEED, 1))
  assert.equal(vectors.w1root, hex(sha(Buffer.from('XPAD-WALLET-V1'), Buffer.from(SEED, 'hex'), Buffer.from('1'))))
  assert.equal(vectors.w1note1, pkFrom(sha(Buffer.from('XPAD-NOTE-V1'), Buffer.from(vectors.w1root, 'hex'), Buffer.from('1'))))
  assert.equal(vectors.w0balance, pkFrom(sha(Buffer.from('XPAD-BALANCE-V1'), Buffer.from(SEED, 'hex'))))
  const doc = readFileSync(new URL('../docs/balances.md', import.meta.url), 'utf8')
  for (const [k, val] of Object.entries(vectors)) assert.ok(doc.includes(val), `docs/balances.md carries the ${k} vector ${val}`)
})

test('V-BAL1b derivation is deterministic, and wallets share no key', async () => {
  const seen = new Set()
  for (let i = 0; i < 4; i++) {
    const a = await W.walletPublicKeys(await W.walletRoot(SEED, i), { notes: 3 })
    const b = await W.walletPublicKeys(await W.walletRoot(unhex(SEED), i), { notes: 3 })
    assert.deepEqual(a, b, `wallet ${i} derives the same keys twice`)
    for (const k of [a.balance, a.creator, a.referrer, a.nft, ...a.notes]) {
      assert.ok(!seen.has(k), `wallet ${i} reuses a key of another wallet`)
      seen.add(k)
    }
  }
  await assert.rejects(W.walletRoot(SEED, -1))
  await assert.rejects(W.walletRoot('00', 1))
})

test('V-BAL1c the local list: create, name, colour, order, hide, switch, import; settings never carry a seed out', () => {
  const store = memStore({ [W.SEED_KEY]: SEED })
  const ws = new W.Wallets({ store })
  assert.deepEqual(ws.list().map((w) => w.id), ['w0'])
  const w1 = ws.create({ name: 'Trading' })
  const w2 = ws.create()
  assert.equal(w1.index, 1)
  assert.equal(w2.index, 2)
  ws.rename(w2.id, 'Project')
  ws.recolour(w2.id, '#123456')
  assert.throws(() => ws.recolour(w2.id, 'red'))
  ws.reorder([w2.id, 'w0'])
  assert.deepEqual(ws.list().map((w) => w.id), [w2.id, 'w0', w1.id])
  ws.setActive(w1.id)
  assert.throws(() => ws.hide(w1.id), /switch/)
  ws.hide(w2.id)
  assert.deepEqual(ws.list({ includeHidden: false }).map((w) => w.id), ['w0', w1.id])
  assert.throws(() => ws.setActive(w2.id), /unhide/)
  const other = crypto.randomBytes(32).toString('hex')
  const imp = ws.importAccount(other, { name: 'Old account' })
  assert.equal(imp.label, 'imported')
  assert.equal(imp.seed, undefined, 'the imported seed is never returned')
  assert.throws(() => ws.importAccount(other), /already imported/)
  assert.throws(() => ws.importAccount(SEED), /own recovery seed/)
  for (const w of ws.list()) assert.equal(w.seed, undefined)
})

test('V-BAL1d one backup restores every derived wallet; the browser builders produce ops the book accepts', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const a = new W.Wallets({ store: memStore({ [W.SEED_KEY]: SEED }) })
  const w1 = a.create()
  a.create() // wallet 2: never used
  const w3 = a.create()
  const h = BigInt(env.wallet.blockHeight + 200)
  // Wallets 1 and 3 get a balance through the browser builders.
  for (const w of [w1, w3]) {
    const root = await a.root(w.id)
    const op = await W.buildBalanceDeposit({ root, refundTo: 'SIM-refund', notAfterHeight: h })
    const d = await env.book.balances.submitDeposit(op)
    env.wallet.pay(env.db.prepare('SELECT address_index FROM bal_deposits WHERE id = ?').get(d.depositId).address_index, XMR)
  }
  env.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  await env.book.tick()
  const k1 = await a.keys(w1.id, 'balance')
  assert.equal(balanceOf(env, { pub: k1.publicKey }), XMR)
  // A browser buy and a browser transfer between wallets 1 and 3, cosigned locally.
  const root1 = await a.root(w1.id)
  const buy = await W.buildBalanceBuy({ root: root1, noteIndex: 1, assetId, spendAtomic: XMR / 10n, maxPricePerUnit: 10n ** 15n, notAfterHeight: h })
  const bought = await env.book.balances.submitBuy(buy.op)
  assert.equal(bought.ownerPk, buy.ownerPk)
  const k3 = await a.keys(w3.id, 'balance')
  const t = await W.buildTransfer({ kind: TRANSFER_KIND.XMR, from: k1, to: k3, amount: 1000n, notAfterHeight: h })
  await env.book.balances.submitTransfer(t)
  assert.equal(balanceOf(env, { pub: k3.publicKey }), XMR + 1000n)
  const sell = await W.buildBalanceSell({ root: root1, noteIndex: 1, note: { ownerPk: buy.ownerPk, rho: buy.rho, assetId, units: bought.unitsOut }, minProceeds: 1n, notAfterHeight: h })
  assert.ok((await env.book.balances.submitSell(sell)).creditedAtomic > 0n)
  const wd = await W.buildBalanceWithdraw({ root: await a.root(w3.id), amountAtomic: XMR / 2n, payoutTo: 'SIM-out', notAfterHeight: h })
  assert.equal((await env.book.balances.submitWithdraw(wd)).status, 'paid')

  // New device, seed only: the scan finds wallets 1 and 3 (2 was never used).
  const b = new W.Wallets({ store: memStore({ [W.SEED_KEY]: SEED }) })
  const probe = async (pub) => {
    const v = await env.book.balances.view(pub.balance)
    if (v.history.length > 0) return true
    return pub.notes.some((pk) => env.book.notesOf(pk).length > 0)
  }
  const restored = await b.restoreWallets({ probe })
  assert.deepEqual(restored.found, [1, 3])
  for (const w of [w1, w3]) {
    assert.equal((await b.keys(w.id, 'balance')).publicKeyHex, (await a.keys(w.id, 'balance')).publicKeyHex, `wallet ${w.index} restored with the same keys`)
  }
  void DEPOSIT_CONFIRMATIONS
})
