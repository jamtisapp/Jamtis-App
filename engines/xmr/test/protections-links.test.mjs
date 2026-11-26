// Account protections: key linking (server/protections.js, docs/account-protections.md
// section 9). A user signs with many keys (a fresh note key per order, creator,
// referrer, NFT keys); the account key is none of them. A link statement both
// keys sign puts a key under an account, and every gate on that key then
// resolves to the account. Vectors V-LINK1..V-LINK8 in audit/vectors.md
// (V-LINK10..18, with the real part A, are in accounts-protections-e2e).

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { decodeOp, encodeExitBody, encodeOrderBody, unhex } from '../shared/ops-codec.js'
import { opDigest, signOp, spendMarkerFor } from '../server/ops.js'
import { ACTIONS, linkMessage, signLink } from '../server/protections.js'
import { NETWORK } from '../server/config.js'
import { NETWORK_BYTE, buy, makeMarket } from './attack/helpers.mjs'
import { HOUR, boundProof, enable2fa, hex, keypair, protBoot, rejects, sec } from './protections-helpers.mjs'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

const XMR = 1_000_000_000_000n
const nonce = () => crypto.randomBytes(16).toString('hex')

/** A link statement for `sub` under `account`, signed by both. */
export function linkOf(book, account, sub, over = {}) {
  const network = over.network ?? book.protections.network
  return signLink({ network, accountPk: hex(account.pub), key: hex(sub.pub), nonce: over.nonce ?? nonce() }, account.priv, sub.priv)
}

/** The proof part A would issue for this op, bound to the ACCOUNT that gates it. */
const proofFor = (accountKeys, op) => {
  const parsed = decodeOp(op, NETWORK_BYTE)
  return boundProof(hex(accountKeys.pub), hex(opDigest(parsed.raw, parsed.bodyLen)))
}

function exitOp(env, assetId, keys, note, payoutTo = 'SIM-link-exit') {
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: note.units,
      ownerPk: keys.pub,
      rho: note.rho,
      unitsToSell: note.units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(note.rho, keys.pub),
      notAfterHeight: BigInt(env.wallet.blockHeight + 1000),
      payoutTo,
    }),
    keys.priv,
  )
}

test('V-LINK1 a link needs both signatures, this network and a fresh nonce; nothing else is accepted', async () => {
  const { book } = protBoot()
  const p = book.protections
  const account = keypair()
  const sub = keypair()
  const stranger = keypair()
  const good = linkOf(book, account, sub)
  // Signed by the account but not by the key (or the other way round).
  await rejects(Promise.resolve().then(() => p.link({ ...good, keySignature: linkOf(book, account, stranger, { nonce: good.nonce }).keySignature })), /not signed by the key/)
  await rejects(Promise.resolve().then(() => p.link({ ...good, accountSignature: linkOf(book, stranger, sub, { nonce: good.nonce }).accountSignature })), /not signed by the account/)
  // Another network's statement does not verify here.
  const other = linkOf(book, account, sub, { network: NETWORK === 'mainnet' ? 'stagenet' : 'mainnet' })
  await rejects(Promise.resolve().then(() => p.link(other)), /not signed by the account/)
  await rejects(Promise.resolve().then(() => p.link({ ...good, extra: 1 })), /unknown field/)
  await rejects(Promise.resolve().then(() => p.link(linkOf(book, account, account))), /cannot be linked to itself/)
  assert.deepEqual(p.link(good), { linked: true, already: false })
  // Re-sending the identical statement while the key is still under this
  // account changes nothing, so it is answered as done. Found on stagenet: an
  // order refused for a passing reason (daemons briefly disagreeing) after its
  // birth link was stored made the client's honest retry fail with 409.
  assert.deepEqual(p.link(good), { linked: true, already: true })
  // A signature over anything else (here: another nonce) is not this link.
  await rejects(Promise.resolve().then(() => p.link({ ...good, nonce: nonce() })), /not signed by the account/)
  // The signed bytes start with their own domain, apart from ops and security requests.
  assert.ok(linkMessage({ network: NETWORK, accountPk: good.accountPk, key: good.key, nonce: good.nonce }).startsWith(`XPAD-LINK-V1\n${NETWORK}\n`))
  assert.deepEqual(p.state(hex(account.pub)).links.map((l) => l.key), [hex(sub.pub)])
})

test('V-LINK2 a linked key is gated by its account: no proof, a proof bound to the key itself, or to another op are refused; the account proof passes', async () => {
  const env = protBoot()
  const { assetId } = await makeMarket(env)
  const account = keypair()
  const sub = keypair()
  const note = await buy({ ...env, assetId, atomic: XMR, keys: sub })
  await enable2fa(env.book, account)
  env.book.protections.link(linkOf(env.book, account, sub))
  const op = exitOp(env, assetId, sub, note)
  await rejects(env.book.submitExit(op), /second factor required/)
  // A proof bound to the sub key (the old per-key rule) is not the account's.
  const parsed = decodeOp(op, NETWORK_BYTE)
  await rejects(env.book.submitExit(op, { secondFactor: boundProof(hex(sub.pub), hex(opDigest(parsed.raw, parsed.bodyLen))) }), /second factor rejected/)
  const another = exitOp(env, assetId, sub, { ...note, units: note.units - 1n })
  await rejects(env.book.submitExit(op, { secondFactor: proofFor(account, another) }), /second factor rejected/)
  const r = await env.book.submitExit(op, { secondFactor: proofFor(account, op) })
  assert.ok(r.exitId ?? r.id ?? r, 'exit accepted with the account proof')
  // The payout is recorded against the account, so its freeze and limit apply.
  assert.equal(env.db.prepare("SELECT account_pk FROM prot_payouts WHERE kind = 'exit'").get().account_pk, hex(account.pub))
})

test('V-LINK3 no fresh unprotected path: relink elsewhere, a key with its own settings, a linked account, and per-key settings on a linked key are refused', async () => {
  const { book } = protBoot()
  const p = book.protections
  const a = keypair()
  const z = keypair() // the attacker's own account
  const sub = keypair()
  await enable2fa(book, a)
  p.link(linkOf(book, a, sub))
  // The seed holder signs a link of the victim's key to an account they control.
  await rejects(Promise.resolve().then(() => p.link(linkOf(book, z, sub))), /already linked to another account/)
  // Re-linking to the same account is a no-op (and not a way to cancel anything).
  assert.deepEqual(p.link(linkOf(book, a, sub)), { linked: true, already: true })
  // The linked key cannot open settings of its own (it would shadow, or outlive, the account's).
  await rejects(sec(book, sub, 'state', {}, { proof: null }), /linked to an account/)
  await rejects(sec(book, sub, 'enable-2fa'), /linked to an account/)
  // A key with protections of its own cannot be put under an account.
  const own = keypair()
  await sec(book, own, 'freeze', {}, { proof: null })
  await rejects(Promise.resolve().then(() => p.link(linkOf(book, a, own))), /protections of its own/)
  // An account (it has settings) cannot be linked under another one; a linked key cannot be an account.
  await rejects(Promise.resolve().then(() => p.link(linkOf(book, z, a))), /protections of its own/)
  const sub2 = keypair()
  await rejects(Promise.resolve().then(() => p.link(linkOf(book, sub, sub2))), /itself linked/)
})

test('V-LINK4 unlink is a weakening: second factor, 24 h, cancelable, alerted; the key stays gated until then', async () => {
  const env = protBoot()
  const { book, clock, alerts } = env
  const { assetId } = await makeMarket(env)
  const a = keypair()
  const sub = keypair()
  const n1 = await buy({ ...env, assetId, atomic: XMR, keys: sub })
  const n2 = await buy({ ...env, assetId, atomic: XMR, keys: sub })
  await enable2fa(book, a)
  const statement = linkOf(book, a, sub)
  book.protections.link(statement)
  const key = hex(sub.pub)
  assert.equal(ACTIONS.unlink.weakens, true)
  await rejects(sec(book, a, 'unlink', { key }, { proof: null }), /second factor required/)
  await rejects(sec(book, a, 'unlink', { key: hex(keypair().pub) }), /no such key linked/)
  const u = await sec(book, a, 'unlink', { key })
  assert.equal(u.pending, true)
  assert.equal(u.effectiveAt, clock.t + 24 * HOUR)
  assert.ok(alerts.some((x) => x.kind === 'change-requested' && x.details.action === 'unlink'))
  clock.advance(24 * HOUR - 1)
  await rejects(book.submitExit(exitOp(env, assetId, sub, n1)), /second factor required/)
  // Cancel (a brake: the account key alone), and the key stays linked for good.
  await sec(book, a, 'cancel-change', { id: u.changeId }, { proof: null })
  clock.advance(48 * HOUR)
  await book.tick()
  await rejects(book.submitExit(exitOp(env, assetId, sub, n1)), /second factor required/)
  // Unlink again and let it run out: the key is back to its own (no) settings.
  const u2 = await sec(book, a, 'unlink', { key })
  // Unlinking one key never supersedes the pending unlink of another.
  const other = keypair()
  book.protections.link(linkOf(book, a, other))
  await sec(book, a, 'unlink', { key: hex(other.pub) })
  assert.equal(book.protections.state(hex(a.pub)).pending.filter((c) => c.action === 'unlink').length, 2)
  clock.advance(24 * HOUR)
  assert.ok(await book.submitExit(exitOp(env, assetId, sub, n2)))
  assert.deepEqual(book.protections.state(hex(a.pub)).links, [])
  assert.ok(u2.changeId)
  // Once unlinked, the old statement can never put the key back: its nonce is spent.
  await rejects(Promise.resolve().then(() => book.protections.link(statement)), /already used/)
  assert.deepEqual(book.protections.state(hex(a.pub)).links, [])
})

test('V-LINK5 freeze by the account key alone stops every linked key, holds payouts queued before the link, and limits count linked keys', async () => {
  const env = protBoot()
  const { book, wallet } = env
  const { assetId } = await makeMarket(env)
  const a = keypair()
  const s1 = keypair()
  const s2 = keypair()
  const n1 = await buy({ ...env, assetId, atomic: XMR, keys: s1 })
  const n2 = await buy({ ...env, assetId, atomic: XMR, keys: s2 })
  // s1 exits while unlinked and the wallet refuses: the payout stays queued
  // and owed, recorded under s1's own key.
  const realTransfer = wallet.transfer.bind(wallet)
  const realMany = wallet.transferMany.bind(wallet)
  wallet.transfer = async () => { throw new Error('not enough unlocked money (-37)') }
  wallet.transferMany = async () => { throw new Error('not enough unlocked money (-37)') }
  const queued = await book.submitExit(exitOp(env, assetId, s1, n1))
  assert.equal(queued.status, 'payout_failed')
  wallet.transfer = realTransfer
  wallet.transferMany = realMany
  book.protections.link(linkOf(book, a, s1))
  book.protections.link(linkOf(book, a, s2))
  await sec(book, a, 'freeze', {}, { proof: null })
  await rejects(book.submitExit(exitOp(env, assetId, s2, n2)), /frozen/)
  const row = env.db.prepare('SELECT kind, ref FROM prot_payouts WHERE account_pk = ?').get(hex(s1.pub))
  assert.ok(row, 'the early payout was recorded under the key')
  assert.match(String(book.protections.holdReason(row.kind, row.ref)), /frozen/)
  const sentBefore = wallet.sent.length
  const out = await book.retryPayouts()
  assert.deepEqual(out.map((r) => r.status), ['held'])
  assert.equal(wallet.sent.length, sentBefore, 'nothing left the wallet')
  // The window counts what linked keys were paid or owed before they were linked.
  assert.ok(book.protections.windowUsedAtomic(hex(a.pub)) > 0n)
})

test('V-LINK6 birth link: the op signer must be the linked key; a bad link refuses the op; old ops are byte-identical', async () => {
  const env = protBoot()
  const { book } = env
  const { assetId } = await makeMarket(env)
  const a = keypair()
  const sub = keypair()
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: sub.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), sub.priv)
  const before = Buffer.from(op).toString('hex')
  const wrongKey = JSON.stringify(linkOf(book, a, keypair()))
  assert.throws(() => book.protections.linkForOp(op, wrongKey, NETWORK_BYTE), /different key/)
  assert.throws(() => book.protections.linkForOp(op, '{not json', NETWORK_BYTE), /JSON of a link statement/)
  assert.throws(() => book.protections.linkForOp(op, 'x'.repeat(2000), NETWORK_BYTE), /too long/)
  assert.equal(book.protections.linkForOp(op, '', NETWORK_BYTE), null)
  assert.deepEqual(book.protections.linkForOp(op, JSON.stringify(linkOf(book, a, sub)), NETWORK_BYTE), { linked: true, already: false })
  // The op the book stores is exactly the op that was sent: a link changes no byte.
  const placed = await book.submitOrder(op)
  assert.equal(env.db.prepare('SELECT op_hex FROM orders WHERE id = ?').get(placed.orderId).op_hex, before)
})

test('V-LINK7 race: a key linked to a protected account while its op is in flight is refused at commit', async () => {
  const env = protBoot()
  const p = env.book.protections
  const a = keypair()
  const sub = keypair()
  await enable2fa(env.book, a)
  const op = signOp(
    encodeExitBody({ assetId: crypto.randomBytes(32), value: 5n, ownerPk: sub.pub, rho: crypto.randomBytes(32), unitsToSell: 5n, minProceeds: ANY_FLOOR, spendMarker: crypto.randomBytes(32), notAfterHeight: 10_000_000n, payoutTo: 'SIM-x' }),
    sub.priv,
  )
  const g = await p.guardOp(decodeOp(op, NETWORK_BYTE), null)
  assert.equal(g.accountPk, hex(sub.pub))
  p.link(linkOf(env.book, a, sub))
  assert.throws(() => p.commitPayout(g, { kind: 'exit', ref: 'race1', address: 'SIM-x', amountAtomic: 1n }), /second factor required/)
  assert.throws(() => p.assertSpend({ ...g, accountPk: hex(sub.pub), verified: false }), /second factor required/)
})

test('V-LINK8 unprotected keys are untouched: no link, no row, the guard is a no-op', async () => {
  const env = protBoot()
  const { assetId } = await makeMarket(env)
  const k = keypair()
  const note = await buy({ ...env, assetId, atomic: XMR, keys: k })
  assert.ok(await env.book.submitExit(exitOp(env, assetId, k, note)))
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM prot_links').get().n, 0)
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM prot_accounts').get().n, 0)
})
