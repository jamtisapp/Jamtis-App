// TRANSFER: XMR, notes, pool positions and characters between keys
// (server/balances.js, docs/balances.md sections 4-5). Replay, forgery,
// isolation, the own-account perimeter, transfers to other users, and the
// character royalty rule. Vectors V-BAL2, V-BAL9..V-BAL12.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { makeMarket, buy } from './attack/helpers.mjs'
import { makeCollection, mint, PRICE, list } from './attack/characters-helpers.mjs'
import { protBoot, enable2fa, opAuth, sec } from './protections-helpers.mjs'
import { signLink } from '../server/protections.js'
import { NETWORK } from '../server/config.js'
import { setNetworkByte } from '../shared/ops-codec.js'
import {
  XMR,
  b32,
  balBoot,
  balanceOf,
  deposit,
  hex,
  keypair,
  pkOf,
  rejects,
  sellOp,
  transferOp,
  TRANSFER_KIND,
  NETWORK_BYTE,
} from './balances-helpers.mjs'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { verifyBalanceReceipt } from '../server/balances.js'

const clean = (env) => assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))

function link(book, account, key) {
  return book.protections.link(signLink({ network: book.protections.network, accountPk: pkOf(account), key: pkOf(key), nonce: crypto.randomBytes(16).toString('hex') }, account.priv, key.priv))
}

test('V-BAL9 XMR moves between two balances only when both keys sign; replays and forgeries are refused', async () => {
  const env = balBoot()
  const a = keypair()
  const b = keypair()
  const mallory = keypair()
  await deposit(env, a, XMR)
  const op = transferOp(env, { from: a, to: b, amount: XMR / 4n })
  const r = await env.book.balances.submitTransfer(op)
  assert.equal(balanceOf(env, a), (3n * XMR) / 4n)
  assert.equal(balanceOf(env, b), XMR / 4n)
  assert.ok(verifyBalanceReceipt(r.receipts.in) && verifyBalanceReceipt(r.receipts.out))
  // Replay of the same op.
  await rejects(env.book.balances.submitTransfer(op), /already (applied|used)/)
  // Cosigned by the wrong key (mallory pretends to be b's consent).
  await rejects(env.book.balances.submitTransfer(transferOp(env, { from: a, to: b, amount: 1n, cosignAs: mallory })), /did not cosign/)
  // Signed by the wrong sender: mallory signs a transfer out of a's balance.
  const forged = transferOp(env, { from: a, to: mallory, amount: 1n })
  forged.set(crypto.randomBytes(64), forged.length - 64)
  await rejects(env.book.balances.submitTransfer(forged), /signature/)
  // A byte flipped inside the cosigned region invalidates the cosignature.
  const flipped = transferOp(env, { from: a, to: b, amount: 3n })
  flipped[7 + 162 + 7] ^= 1 // amount's last byte
  await rejects(env.book.balances.submitTransfer(flipped), /signature|cosign/)
  // More than the balance holds.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { from: a, to: b, amount: 2n * XMR })), /can leave this balance now/)
  // Cross-network: a stagenet transfer replayed on another network's book.
  setNetworkByte(NETWORK_BYTE === 3 ? 2 : 3)
  const other = transferOp(env, { from: a, to: b, amount: 1n })
  setNetworkByte(NETWORK_BYTE)
  await rejects(env.book.balances.submitTransfer(other), /network/)
  // An expiry beyond the cap is refused.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { from: a, to: b, amount: 1n, notAfterHeight: BigInt(env.wallet.blockHeight + 100_000) })), /at most/)
  // To the same key: refused at decode.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { from: a, to: a, amount: 1n })), /different key/)
  clean(env)
})

test('V-BAL2 cross-wallet isolation: one wallet key cannot spend, sell or withdraw another wallet\'s balance or notes; public views never name the other wallet', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const w0 = keypair()
  const w1 = keypair()
  await deposit(env, w0, XMR)
  // w1 tries to move w0's XMR by naming w0 as sender and signing with its own key.
  const e = transferOp(env, { from: w0, to: w1, amount: 1n })
  const bad = transferOp(env, { from: w1, to: w0, amount: 1n })
  // Splice: w0's body with w1's signature fails.
  const spliced = Uint8Array.from(e)
  spliced.set(bad.subarray(bad.length - 64), spliced.length - 64)
  await rejects(env.book.balances.submitTransfer(spliced), /signature/)
  assert.equal(balanceOf(env, w0), XMR)
  // w1 tries to sell w0's note into its own balance.
  const note = await buy({ ...env, assetId, atomic: XMR, keys: w0 })
  const forged = sellOp(env, { owner: w0, bal: w1, assetId, rho: note.rho, units: note.units })
  forged.set(crypto.randomBytes(64), forged.length - 64)
  await rejects(env.book.balances.submitSell(forged), /signature/)
  // A transfer from w0 to w1 is applied, and w0's public view never names w1.
  await env.book.balances.submitTransfer(transferOp(env, { from: w0, to: w1, amount: XMR / 2n }))
  const v0 = JSON.stringify(await env.book.balances.view(pkOf(w0)), (k, v) => (typeof v === 'bigint' ? String(v) : v))
  const v1 = JSON.stringify(await env.book.balances.view(pkOf(w1)), (k, v) => (typeof v === 'bigint' ? String(v) : v))
  assert.ok(!v0.includes(pkOf(w1)), "w0's public view names w1")
  assert.ok(!v1.includes(pkOf(w0)), "w1's public view names w0")
  // Receipts name only their own owner.
  for (const r of env.book.balances.receiptsOf(pkOf(w1))) assert.ok(!JSON.stringify(r).includes(pkOf(w0)), "a receipt of w1 names w0")
  for (const r of env.book.balances.receiptsOf(pkOf(w0))) assert.ok(!JSON.stringify(r).includes(pkOf(w1)), "a receipt of w0 names w1")
  clean(env)
})

test('V-BAL10 a note moves whole to a fresh key and identifier; the old one is spent once; pool positions move by shares', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const from = keypair()
  const to = keypair()
  const n = await buy({ ...env, assetId, atomic: XMR, keys: from })
  const newRho = b32()
  // Part of a note: refused (a note moves whole).
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NOTE, from, to, subject: assetId, ref: n.rho, newRef: newRho, amount: n.units - 1n })), /moves whole/)
  const op = transferOp(env, { kind: TRANSFER_KIND.NOTE, from, to, subject: assetId, ref: n.rho, newRef: newRho, amount: n.units, recoveryTo: 'SIM-recover-me' })
  const r = await env.book.balances.submitTransfer(op)
  assert.equal(r.units, n.units)
  assert.equal(env.db.prepare('SELECT spent FROM notes WHERE owner_pk = ? AND rho = ?').get(pkOf(from), hex(n.rho)).spent, 1)
  assert.equal(BigInt(env.db.prepare('SELECT units FROM notes WHERE owner_pk = ? AND rho = ? AND spent = 0').get(pkOf(to), hex(newRho)).units), n.units)
  await rejects(env.book.balances.submitTransfer(op), /already/)
  // Moving it back with a different op still needs the old note: spent.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NOTE, from, to, subject: assetId, ref: n.rho, newRef: b32(), amount: n.units })), /already spent/)
  // The new holder can sell it (its order's deposit is final).
  const bal = keypair()
  const s = await env.book.balances.submitSell(sellOp(env, { owner: to, bal, assetId, rho: newRho, units: n.units }))
  assert.ok(s.creditedAtomic > 0n)

  // A pool position (row inserted directly: the add/remove flows are the
  // book's own and are covered by the LP suites).
  const lpRho = hex(b32())
  env.db.prepare("INSERT INTO lp_positions (asset_id, owner_pk, lp_rho, shares, order_id, created_at, updated_at) VALUES (?, ?, ?, '1000', 'x', 0, 0)").run(assetId, pkOf(from), lpRho)
  const newLp = b32()
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.LP, from, to, subject: assetId, ref: lpRho, newRef: newLp, amount: 1001n })), /holds 1000 shares/)
  await env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.LP, from, to, subject: assetId, ref: lpRho, newRef: newLp, amount: 400n }))
  assert.equal(env.db.prepare('SELECT shares FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?').get(pkOf(from), lpRho).shares, '600')
  assert.equal(env.db.prepare('SELECT shares, order_id FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?').get(pkOf(to), hex(newLp)).order_id, 'x', 'the funding travels with the shares')
  // The locked opening depth has no key and can never be named.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.LP, from: keypair(), to, subject: assetId, ref: lpRho, newRef: b32(), amount: 1n })), /no liquidity position/)
})

test('V-BAL11 the own-account perimeter: a protected key can move value only to keys under the same account; to other users needs the flag and a second factor', async () => {
  const env = protBoot({ book: { balances: true, balancesOptions: { transfersToOthers: false } } })
  const account = keypair()
  const w0 = keypair()
  const w1 = keypair()
  const stranger = keypair()
  link(env.book, account, w0)
  await deposit(env, w0, XMR)
  // w1 is not under the account: refused even though both keys signed.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { from: w0, to: w1, amount: 1000n })), /not under this account/)
  link(env.book, account, w1)
  await env.book.balances.submitTransfer(transferOp(env, { from: w0, to: w1, amount: 1000n }))
  assert.equal(balanceOf(env, w1), 1000n)
  // To another user: switched off by default.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { from: w0, to: stranger, amount: 1000n, toOther: true })), /switched off/)

  const on = protBoot({ book: { balances: true, balancesOptions: { transfersToOthers: true } } })
  const acct2 = keypair()
  const k = keypair()
  link(on.book, acct2, k)
  await deposit(on, k, XMR)
  // On, but no second factor on the account: refused.
  await rejects(on.book.balances.submitTransfer(transferOp(on, { from: k, to: stranger, amount: 1000n, toOther: true })), /second factor/)
  await enable2fa(on.book, acct2)
  const op = transferOp(on, { from: k, to: stranger, amount: 1000n, toOther: true })
  await rejects(on.book.balances.submitTransfer(op), /second factor required/)
  const proof = `proof:${pkOf(acct2)}:${hex((await import('../server/ops.js')).opDigest(op, op.length - 7 - 64))}`
  await on.book.balances.submitTransfer(op, { secondFactor: proof })
  assert.equal(balanceOf(on, stranger), 1000n)
  // Frozen: nothing moves, own wallets included.
  await sec(on.book, acct2, 'freeze', {}, { proof: null })
  const k2 = keypair()
  link(on.book, acct2, k2)
  await rejects(on.book.balances.submitTransfer(transferOp(on, { from: k, to: k2, amount: 1n })), /frozen/)
})

test('V-BAL12 characters: a transfer pays the royalty on the last price from a cosigning balance, unless both keys are under one protected account; it is rate-limited and moves the backing with it', async () => {
  const env = protBoot({ book: { balances: true, backedCharacters: true } })
  const col = await makeCollection(env, { royaltyBps: 300n, collectorBps: 100n })
  const h = await mint(env, { collectionId: col.collectionId })
  const to = keypair()
  const payer = keypair()
  const quote = env.book.balances.nftTransferQuote(h.characterId)
  assert.equal(quote.lastPriceAtomic, PRICE)
  assert.equal(quote.royaltyAtomic, (PRICE * 300n) / 10_000n)
  // No payer: refused with the amount due.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NFT, from: h.keys, to, subject: h.characterId })), /pays a royalty/)
  // A payer that did not cosign: refused.
  await deposit(env, payer, XMR)
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NFT, from: h.keys, to, payer, payerCosignAs: keypair(), subject: h.characterId })), /did not cosign/)
  // A listed character cannot move.
  const listed = await list(env, { keys: h.keys, characterId: h.characterId, price: PRICE * 2n })
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NFT, from: h.keys, to, payer, subject: h.characterId })), /delist/)
  await env.book.characters.submitDelist((await import('./attack/characters-helpers.mjs')).delistOp(env, { keys: h.keys, listingId: listed.listingId }))
  const creatorBefore = env.book.characters.collection(col.collectionId).creatorEarned
  const r = await env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NFT, from: h.keys, to, payer, subject: h.characterId, recoveryTo: 'SIM-nft-home' }))
  assert.equal(r.royaltyAtomic, quote.royaltyAtomic)
  assert.equal(env.book.characters.collection(col.collectionId).creatorEarned - creatorBefore, quote.royaltyAtomic)
  assert.equal(balanceOf(env, payer), XMR - quote.royaltyAtomic)
  assert.equal(env.book.characters.character(h.characterId).ownerPk, pkOf(to))
  // A recovery pays the new holder where the transfer said, never the sender's mint refund address.
  const leaf = { assetId: col.collectionId, ownerPk: pkOf(to), rho: `char:${h.characterId}` }
  assert.equal(env.book.balances.manifestAddress(leaf).address, 'SIM-nft-home')
  // Rate limit: the same character cannot move again within the window.
  await rejects(env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NFT, from: to, to: keypair(), payer, subject: h.characterId })), /moved in the last/)

  // Same protected account: no royalty.
  const account = keypair()
  const h2 = await mint(env, { collectionId: col.collectionId })
  const to2 = keypair()
  link(env.book, account, h2.keys)
  link(env.book, account, to2)
  const r2 = await env.book.balances.submitTransfer(transferOp(env, { kind: TRANSFER_KIND.NFT, from: h2.keys, to: to2, subject: h2.characterId }))
  assert.equal(r2.royaltyAtomic, 0n)
  assert.equal(r2.royaltyWaived, true)
  assert.equal(env.book.balances.manifestAddress({ assetId: col.collectionId, ownerPk: pkOf(to2), rho: `char:${h2.characterId}` }).address, '', 'no recovery address given: listed empty, not the sender\'s')
  clean(env)
})

test('V-BAL12b a buy from a protected balance cannot mint a note key outside its account; the birth link fixes it', async () => {
  const env = protBoot({ book: { balances: true } })
  const { assetId } = await makeMarket(env)
  const account = keypair()
  const bal = keypair()
  link(env.book, account, bal)
  await deposit(env, bal, XMR)
  const { buyOp } = await import('./balances-helpers.mjs')
  const b = buyOp(env, { bal, assetId, spend: XMR / 10n })
  await rejects(env.book.balances.submitBuy(b.op), /not under this account/)
  const body = signLink({ network: env.book.protections.network, accountPk: pkOf(account), key: pkOf(b.note), nonce: crypto.randomBytes(16).toString('hex') }, account.priv, b.note.priv)
  const r = await env.book.balances.submitBuy(b.op, { accountLink: JSON.stringify(body) })
  assert.ok(r.unitsOut > 0n)
  assert.equal(env.book.protections.accountOf(pkOf(b.note)).accountPk, pkOf(account), 'the new note key is under the account from birth')
  // A link naming another key is refused before anything is spent.
  const b2 = buyOp(env, { bal, assetId, spend: XMR / 10n })
  const wrong = signLink({ network: env.book.protections.network, accountPk: pkOf(account), key: pkOf(keypair()), nonce: crypto.randomBytes(16).toString('hex') }, account.priv, keypair().priv)
  await rejects(env.book.balances.submitBuy(b2.op, { accountLink: JSON.stringify(wrong) }), /different key/)
  void opAuth
  void NETWORK
})
