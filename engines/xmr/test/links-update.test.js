// LINKS_UPDATE: a market's creator replaces its links after launch
// (server/project-links.js, docs/project-links.md).
//
// Written from the position of whoever holds a stolen creator key, or no
// creator key at all, and wants buyers to follow a scam Telegram link
// without anyone noticing: sign as someone else, replay an old update,
// smuggle a non-canonical or script link, churn the history, rewrite it,
// change the art, or slip past the account's second factor or freeze.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  OPCODE,
  decodeOp,
  encodeCharDelistBody,
  encodeClaimBody,
  encodeCreatorClaimBody,
  encodeCreatorTransferAcceptBody,
  encodeCreatorTransferCancelBody,
  encodeCreatorTransferBody,
  encodeCreatorTransferOfferBody,
  encodeExitBody,
  encodeLinksUpdateBody,
  encodeOrderBody,
  encodeReferralBindBody,
  encodeReferralClaimBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, signOp, verifyOp } from '../server/ops.js'
import { classifyOp } from '../server/protections.js'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { OpLog } from '../server/oplog.js'
import { CREATOR_TRANSFER_DELAY_MS, DEPOSIT_CONFIRMATIONS, NETWORK_BYTE } from '../server/config.js'
import { LINKS_UPDATE_MAX_PER_WINDOW, LINKS_UPDATE_WINDOW_MS } from '../server/project-links.js'
import { keypair } from './attack/helpers.mjs'
import { HOUR, enable2fa, opAuth, opProof, protBoot, rejects, sec } from './protections-helpers.mjs'

setNetworkByte(NETWORK_BYTE)

const b32 = () => crypto.randomBytes(32)
const LAUNCH = { website: 'https://example.test', x: 'https://x.com/realproject', telegram: 'https://t.me/realproject' }
const SCAM = { website: 'https://example.test', x: 'https://x.com/realproject', telegram: 'https://t.me/scamproject' }

async function launch({ book, wallet } = {}) {
  if (!book) {
    const db = openDb(':memory:')
    wallet = new SimWallet()
    book = new Book(db, wallet)
  }
  const clock = { t: Date.now() }
  book.creatorFees.now = () => clock.t
  const creator = keypair()
  const created = await book.createMarket({
    name: 'Links Coin',
    symbol: `LK${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    identity: {
      creator: { label: 'maker', pubkey: hex(creator.pub) },
      logo: { url: 'https://example.test/logo.png', sha256: 'ab'.repeat(32) },
      links: { website: 'https://example.test', x: '@RealProject', telegram: 't.me/RealProject' },
    },
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db: book.db, wallet, book, clock, creator, assetId: created.assetId, created }
}

async function linksOp(f, keys, links, { nonce = b32(), notAfterHeight, assetId = f.assetId } = {}) {
  const h = await f.wallet.height()
  return signOp(encodeLinksUpdateBody({ assetId: unhex(assetId), ownerPk: keys.pub, nonce, notAfterHeight: notAfterHeight ?? BigInt(h + 50), links }), keys.priv)
}

// ---------------------------------------------------------------- codec

test('LINKS_UPDATE round-trips, needs an expiry, and refuses truncated or padded bodies', () => {
  const k = keypair()
  const links = { website: 'https://example.test/a', x: '', telegram: 'https://t.me/abcde', github: 'https://github.com/o/r' }
  const op = signOp(encodeLinksUpdateBody({ assetId: b32(), ownerPk: k.pub, nonce: b32(), notAfterHeight: 10n, links }), k.priv)
  const p = verifyOp(op, NETWORK_BYTE)
  assert.equal(p.opcode, OPCODE.LINKS_UPDATE)
  assert.deepEqual(p.fields.links, links)
  assert.equal(hex(p.signerPk), hex(k.pub))
  assert.throws(() => encodeLinksUpdateBody({ assetId: b32(), ownerPk: k.pub, nonce: b32(), notAfterHeight: 0n, links }), /expiry/)
  assert.throws(() => encodeLinksUpdateBody({ assetId: b32(), ownerPk: k.pub, nonce: b32(), notAfterHeight: 1n, links: { website: 'a'.repeat(256) } }), /255 bytes/)

  const body = op.subarray(7, op.length - 64)
  const reframe = (b) => Uint8Array.from([...op.subarray(0, 7), ...b, ...new Uint8Array(64)])
  assert.throws(() => decodeOp(reframe(body.subarray(0, body.length - 1)), NETWORK_BYTE), /length is wrong|truncated/)
  assert.throws(() => decodeOp(reframe(Uint8Array.from([...body, 0])), NETWORK_BYTE), /trailing bytes/)
  assert.throws(() => decodeOp(reframe(body.subarray(0, 105)), NETWORK_BYTE), /truncated/)
  const zero = Uint8Array.from(body)
  zero.fill(0, 96, 104)
  assert.throws(() => decodeOp(reframe(zero), NETWORK_BYTE), /expiry/)
  assert.equal(classifyOp(p), 'spend', 'gated like a spend by account protections')
})

test('backward compatibility: every existing op encodes and signs to exactly the bytes it did before LINKS_UPDATE existed', () => {
  // Golden sha256 of the signed op bytes, computed with shared/ops-codec.js
  // as it was before this change (fixed key, fixed inputs; ed25519 is
  // deterministic). Any drift in an existing layout fails here.
  const GOLDEN = {
    order: '42617e9ed0d56e66b7adb1ed3a02ad0ab334bb56d7c2d2c1dcfb19b458e0fde4',
    exit: 'ae957bc82007b16186ad06491a9c23ff059d8575a97b164177e7d1b1a29ec2c6',
    claim: '51444a056a4bf5c727a56cfbf99fc4d526f02876928529dfc6073914a427b0c4',
    creatorClaim: 'ea9f9958db84b1729e89a474d2b6f03abfb2a6e70a39ba269f147792256da824',
    offer: '63b6266bda1bfcf9a9e55198eb0bb130b21a03e083500244d4d9251e5a0cc5d1',
    accept: '391ce003645fb91088426295f52a6692fe209f949d4608868d7cc9df41a16543',
    cancel: '24083f54d3784933d12e14f1caf1fc83b3ce2091dac68c6de616c97cf6468fd7',
    referralBind: 'dd395ee0eb464ba629041d918312ca4855f0712829f2620e983f15e0a20b2b90',
    referralClaim: 'ccccbbee2e37de0e5a056a7540030fb8395cc8190d87c7f89f29ce855d261d4b',
    charDelist: 'd8a9ef92ccdbd6b7b36507c6877edfeeb6d686660049584e1d759819ea7382fa',
  }
  setNetworkByte(2)
  try {
    const b = (n) => new Uint8Array(32).fill(n)
    const priv = privateKeyFromSeed(Buffer.alloc(32, 7))
    const pk = b(9)
    const H = 3_000_100n
    const cases = {
      order: encodeOrderBody({ assetId: b(1), buyerPk: pk, rho: b(2), maxPricePerUnit: 5n, refundTo: 'SIM-r' }),
      exit: encodeExitBody({ assetId: b(1), value: 5n, ownerPk: pk, rho: b(2), unitsToSell: 5n, minProceeds: 1n, spendMarker: b(3), notAfterHeight: H, payoutTo: 'SIM-p' }),
      claim: encodeClaimBody({ assetId: b(1), ownerPk: pk, nonce: b(4), minProceeds: 0n, notAfterHeight: H, payoutTo: 'SIM-p' }),
      creatorClaim: encodeCreatorClaimBody({ assetId: b(1), ownerPk: pk, nonce: b(4), minProceeds: 0n, notAfterHeight: H, payoutTo: 'SIM-p' }),
      offer: encodeCreatorTransferOfferBody({ assetId: b(1), ownerPk: pk, newCreatorPk: b(5), nonce: b(4), notAfterHeight: H }),
      accept: encodeCreatorTransferAcceptBody({ assetId: b(1), ownerPk: pk, offerId: b(5), nonce: b(4), notAfterHeight: H }),
      cancel: encodeCreatorTransferCancelBody({ assetId: b(1), ownerPk: pk, offerId: b(5), nonce: b(4), notAfterHeight: H }),
      referralBind: encodeReferralBindBody({ referredPk: pk, referrerPk: b(5), nonce: b(4), notAfterHeight: H }),
      referralClaim: encodeReferralClaimBody({ ownerPk: pk, nonce: b(4), minProceeds: 0n, notAfterHeight: H, payoutTo: 'SIM-p' }),
      charDelist: encodeCharDelistBody({ ownerPk: pk, listingId: b(5), nonce: b(4), notAfterHeight: H }),
    }
    for (const [name, enc] of Object.entries(cases)) {
      const op = signOp(enc, priv)
      assert.equal(crypto.createHash('sha256').update(op).digest('hex'), GOLDEN[name], `${name} bytes changed`)
      // And the decoder reads the old bytes exactly as before: same opcode, same signer.
      assert.notEqual(decodeOp(op, 2).opcode, OPCODE.LINKS_UPDATE)
    }
    // A real old-format op with a real key still verifies.
    const k = keypair()
    const offer = signOp(encodeCreatorTransferBody(OPCODE.CREATOR_TRANSFER_OFFER, { assetId: b(1), ownerPk: k.pub, subject: b(5), nonce: b(4), notAfterHeight: H }), k.priv)
    assert.equal(verifyOp(offer, 2).opcode, OPCODE.CREATOR_TRANSFER_OFFER)
  } finally {
    setNetworkByte(NETWORK_BYTE)
  }
})

// ---------------------------------------------------------------- book

test('V-LINKS8 the creator replaces the links; history is public; the launch identity, its hash and the art never change', async () => {
  const f = await launch()
  const before = f.book.market(f.assetId)
  assert.deepEqual(before.identity.links, LAUNCH, 'launch links stored canonical')
  assert.deepEqual(f.book.decorate(before).links, LAUNCH)
  assert.equal(f.book.decorate(before).linksChangedAt, null)

  f.clock.t += 1000
  const r = await f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM))
  assert.deepEqual(r.links, SCAM)
  assert.deepEqual(r.previous, LAUNCH)

  const after = f.book.market(f.assetId)
  assert.deepEqual(after.identity, before.identity, 'the launch identity is the commitment and is never rewritten')
  assert.equal(after.metadataHash, before.metadataHash, 'receipts keep committing to the launch identity')
  assert.equal(after.identity.logo.sha256, 'ab'.repeat(32), 'art stays locked')
  const d = f.book.decorate(after)
  assert.deepEqual(d.links, SCAM)
  assert.equal(d.linksChangedAt, f.clock.t)
  assert.equal(d.linksChanges, 1)

  const v = f.book.linksView(f.assetId)
  assert.deepEqual(v.launchLinks, LAUNCH)
  assert.equal(v.linkHistory.length, 1)
  const h = v.linkHistory[0]
  assert.deepEqual(h.old, LAUNCH)
  assert.deepEqual(h.new, SCAM)
  assert.equal(h.at, f.clock.t)
  assert.match(h.opDigest, /^[0-9a-f]{64}$/)
  // Anyone can re-verify the signed op behind each change.
  const parsed = verifyOp(unhex(h.op), NETWORK_BYTE)
  assert.deepEqual(parsed.fields.links, { ...SCAM, github: '' })
  assert.equal(hex(parsed.signerPk), hex(f.creator.pub))
})

test('V-LINKS9 only the current creator role may sign; strangers, replays, expired and far-future ops are refused', async () => {
  const f = await launch()
  const stranger = keypair()
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, stranger, SCAM)), (e) => e.status === 403 && /creator role/.test(e.message))
  const op = await linksOp(f, f.creator, SCAM)
  await f.book.submitLinksUpdate(op)
  await assert.rejects(f.book.submitLinksUpdate(op), (e) => e.status === 409 && /already been submitted/.test(e.message))
  const nonce = b32()
  await f.book.submitLinksUpdate(await linksOp(f, f.creator, LAUNCH, { nonce }))
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM, { nonce })), /already been submitted/)
  const h = BigInt(await f.wallet.height())
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM, { notAfterHeight: h - 1n })), /expired/)
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM, { notAfterHeight: h + 10_000n })), /at most 720 blocks/)
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM, { assetId: 'ee'.repeat(32) })), (e) => e.status === 404)
  // Another market's creator cannot sign for this one.
  const g = await launch({ book: f.book, wallet: f.wallet })
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, g.creator, SCAM)), /creator role/)
})

test('V-LINKS10 non-canonical, script and lookalike links cannot be signed in', async () => {
  const f = await launch()
  for (const links of [
    { telegram: '@scamproject' },
    { x: 'https://twitter.com/realproject' },
    { website: 'javascript:alert(1)' },
    { website: 'https://xn--pypal-4ve.com' },
    { website: 'https://user@example.test' },
    { website: 'https://127.0.0.1' },
    { telegram: 'https://t.me/sc\u0430mproject' },
  ]) {
    await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, links)), (e) => e.status === 400, JSON.stringify(links))
  }
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, LAUNCH)), /nothing changed/)
  assert.equal(f.book.linksView(f.assetId).linkHistory.length, 0)
  // Clearing every link is a change, and allowed.
  const r = await f.book.submitLinksUpdate(await linksOp(f, f.creator, {}))
  assert.deepEqual(r.links, {})
})

test('V-LINKS11 rate limit: at most 3 changes per market in 24 h', async () => {
  const f = await launch()
  assert.equal(LINKS_UPDATE_MAX_PER_WINDOW, 3)
  for (let i = 0; i < LINKS_UPDATE_MAX_PER_WINDOW; i++) {
    f.clock.t += 1000
    await f.book.submitLinksUpdate(await linksOp(f, f.creator, { website: `https://example.test/${i}` }))
  }
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM)), (e) => e.status === 429)
  f.clock.t += LINKS_UPDATE_WINDOW_MS - 3000
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM)), (e) => e.status === 429)
  f.clock.t += 1001
  await f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM))
  assert.equal(f.book.linksView(f.assetId).linkHistory.length, 4)
})

test('V-LINKS12 after a creator handover only the NEW creator may change links', async () => {
  const f = await launch()
  const B = keypair()
  const h = await f.wallet.height()
  const tr = (kind, keys, subject) =>
    f.book.submitCreatorTransfer(
      signOp(encodeCreatorTransferBody(kind, { assetId: unhex(f.assetId), ownerPk: keys.pub, subject, nonce: b32(), notAfterHeight: BigInt(h + 50) }), keys.priv),
    )
  const o = await tr(OPCODE.CREATOR_TRANSFER_OFFER, f.creator, B.pub)
  await tr(OPCODE.CREATOR_TRANSFER_ACCEPT, B, unhex(o.offerId))
  // Pending: the old creator still holds the role.
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, B, SCAM)), /creator role/)
  f.clock.t += CREATOR_TRANSFER_DELAY_MS
  await assert.rejects(f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM)), /creator role/)
  const r = await f.book.submitLinksUpdate(await linksOp(f, B, SCAM))
  assert.deepEqual(r.links, SCAM)
})

test('a market that published no creator key has links nobody can change', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Keyless', symbol: 'KEYLS', identity: { links: { website: 'https://example.test' } } })
  const k = keypair()
  const op = signOp(encodeLinksUpdateBody({ assetId: unhex(created.assetId), ownerPk: k.pub, nonce: b32(), notAfterHeight: BigInt((await wallet.height()) + 10), links: SCAM }), k.priv)
  await assert.rejects(book.submitLinksUpdate(op), (e) => e.status === 409 && /no creator key/.test(e.message))
})

test('V-LINKS13 the history is append-only and the operations log tracks it', async () => {
  const f = await launch()
  new OpLog(f.db).install()
  await f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM))
  assert.throws(() => f.db.prepare("UPDATE market_link_events SET new_json = '{}'").run(), /append-only/)
  assert.throws(() => f.db.prepare('DELETE FROM market_link_events').run(), /append-only/)
  const tracked = f.db.prepare('SELECT tbl FROM oplog_tables').all().map((r) => r.tbl)
  assert.ok(tracked.includes('market_link_events'))
  assert.ok(f.db.prepare("SELECT 1 FROM oplog WHERE kind = 'links.update.create'").get())
})

// ---------------------------------------------------------------- protections

async function protectedLaunch() {
  const env = protBoot()
  const f = await launch(env)
  return { ...env, ...f }
}

test('V-LINKS14 a creator key with the second factor on needs it for a links change; a proof for another op is refused', async () => {
  const f = await protectedLaunch()
  await enable2fa(f.book, f.creator)
  const op = await linksOp(f, f.creator, SCAM)
  await rejects(f.book.submitLinksUpdate(op), /second factor required/)
  const other = await linksOp(f, f.creator, SCAM)
  await rejects(f.book.submitLinksUpdate(op, { secondFactor: opProof(other) }), /second factor rejected/)
  assert.equal(f.book.linksView(f.assetId).linkHistory.length, 0)
  const r = await f.book.submitLinksUpdate(op, opAuth(op))
  assert.deepEqual(r.links, SCAM)
})

test('V-LINKS15 a frozen account cannot change links, even with a valid second factor; a linked creator key is gated by its account', async () => {
  const f = await protectedLaunch()
  await enable2fa(f.book, f.creator)
  await sec(f.book, f.creator, 'freeze', {}, { proof: null })
  const op = await linksOp(f, f.creator, SCAM)
  await rejects(f.book.submitLinksUpdate(op, opAuth(op)), /frozen/)

  // Creator key linked under an account with 2FA: the account's proof is what counts.
  const g = await launch({ book: f.book, wallet: f.wallet })
  const account = keypair()
  await enable2fa(f.book, account)
  const { signLink } = await import('../server/protections.js')
  const statement = signLink({ network: f.book.protections.network, accountPk: hex(account.pub), key: hex(g.creator.pub), nonce: crypto.randomBytes(16).toString('hex') }, account.priv, g.creator.priv)
  f.book.protections.link(statement)
  const op2 = await linksOp(g, g.creator, SCAM)
  await rejects(f.book.submitLinksUpdate(op2), /second factor required/)
  const parsed = decodeOp(op2, NETWORK_BYTE)
  const { boundProof } = await import('./protections-helpers.mjs')
  const { opDigest } = await import('../server/ops.js')
  const accountProof = boundProof(hex(account.pub), hex(opDigest(parsed.raw, parsed.bodyLen)))
  assert.deepEqual((await f.book.submitLinksUpdate(op2, { secondFactor: accountProof })).links, SCAM)
})

// ---------------------------------------------------------------- page words

test('the project page says when links changed and lists every change', async () => {
  const { changedLine, historyLines, hostOf, ago } = await import('../web/js/links-view.js')
  const f = await launch()
  assert.match(changedLine(f.book.linksView(f.assetId)).text, /never been changed/)
  await f.book.submitLinksUpdate(await linksOp(f, f.creator, SCAM))
  const v = f.book.linksView(f.assetId)
  const line = changedLine(v, f.clock.t + 3 * HOUR)
  assert.equal(line.recent, true)
  assert.match(line.text, /^Links changed 3 hours ago \(1 change since launch\)\. A recent change/)
  assert.equal(changedLine(v, f.clock.t + 80 * HOUR).recent, false)
  const [h] = historyLines(v)
  assert.match(h.text, /Telegram: t\.me\/realproject → t\.me\/scamproject$/)
  assert.equal(hostOf('https://t.me/scamproject'), 't.me')
  assert.equal(ago(59_000), 'just now')
  assert.equal(ago(2 * 86_400_000), '2 days ago')
})

// ---------------------------------------------------------------- HTTP

test('HTTP: POST /api/token/links, the market reads carry current links and history, and /shared/links.js is served', async () => {
  const { createServer } = await import('../server/index.js')
  const f = await launch()
  const server = createServer({ db: f.db, wallet: f.wallet, book: f.book, directory: null, limiter: { take: () => ({ ok: true }) } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const post = async (op) => (await fetch(`${base}/api/token/links`, { method: 'POST', body: hex(op) })).json()
    const bad = await post(await linksOp(f, keypair(), SCAM))
    assert.equal(bad.success, false)
    assert.match(bad.error, /creator role/)
    const good = await post(await linksOp(f, f.creator, SCAM))
    assert.equal(good.success, true, good.error)

    const token = (await (await fetch(`${base}/api/token?asset=${f.assetId}`)).json()).data
    assert.deepEqual(token.links, SCAM)
    assert.deepEqual(token.identity.links, LAUNCH)
    assert.equal(token.linksChanges, 1)
    assert.equal(token.linkHistory.length, 1)
    assert.deepEqual(token.linkHistory[0].old, LAUNCH)
    const list = (await (await fetch(`${base}/api/tokens`)).json()).data
    assert.deepEqual(list.find((m) => m.assetId === f.assetId).links, SCAM, 'the list the World stall card reads carries the links')
    const view = (await (await fetch(`${base}/api/token/links?asset=${f.assetId}`)).json()).data
    assert.equal(view.linkHistory.length, 1)

    const js = await fetch(`${base}/shared/links.js`)
    assert.equal(js.status, 200)
    assert.match(js.headers.get('content-type'), /javascript/)
    assert.match(await js.text(), /export function canonicalLink/)
  } finally {
    server.close()
  }
})
