// Handing a market's creator role to another key (server/creator-transfer.js).
//
// Owner spec: two signed steps (offer by the current creator, accept by the
// named key), a public 48h wait, cancellable by the current creator only,
// full append-only history. Earnings credited before the handover takes
// effect stay with the old key; later ones go to the new key. Fee terms never
// change.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { OpLog, entriesAfter, replayFresh, stateDigests, verifyChain } from '../server/oplog.js'
import {
  OPCODE,
  decodeOp,
  encodeCreatorClaimBody,
  encodeCreatorTransferBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import {
  CREATOR_TRANSFER_DELAY_MS,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  NETWORK_BYTE,
} from '../server/config.js'
import { countdown, handoverBanner, historyLines } from '../web/js/handover.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const FINAL_GAP = EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS
const HOUR = 3_600_000

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function launch() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const clock = { t: Date.now() }
  book.creatorFees.now = () => clock.t
  const creator = keypair()
  const created = await book.createMarket({
    name: 'Handover Coin',
    symbol: `HO${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    fees: { totalBuyBps: 500, splits: { creator: 10_000 } },
    identity: { creator: { label: 'maker', pubkey: hex(creator.pub) } },
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, clock, creator, assetId: created.assetId, created }
}

async function buy(f, atomic = 100_000_000_000n) {
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({ assetId: unhex(f.assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-refund' }),
    keys.priv,
  )
  const placed = await f.book.submitOrder(op)
  f.wallet.pay(f.book.orderStatus(placed.orderId).addressIndex, atomic)
  f.wallet.mine(DEPOSIT_CONFIRMATIONS)
  const before = f.book.creatorFees.owedAtomic(f.assetId)
  await f.book.settleOrders()
  assert.equal(f.book.orderStatus(placed.orderId).status, 'filled')
  return f.book.creatorFees.owedAtomic(f.assetId) - before
}

const CODES = {
  offer: OPCODE.CREATOR_TRANSFER_OFFER,
  accept: OPCODE.CREATOR_TRANSFER_ACCEPT,
  cancel: OPCODE.CREATOR_TRANSFER_CANCEL,
}

async function transferOp(f, kind, keys, subject, { notAfterHeight, nonce = crypto.randomBytes(32), assetId = f.assetId } = {}) {
  const height = await f.wallet.height()
  return signOp(
    encodeCreatorTransferBody(CODES[kind], {
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      subject: typeof subject === 'string' ? unhex(subject) : subject,
      nonce,
      notAfterHeight: notAfterHeight ?? BigInt(height + 50),
    }),
    keys.priv,
  )
}

const offer = async (f, from, to, opts) => f.book.submitCreatorTransfer(await transferOp(f, 'offer', from, to.pub, opts))
const accept = async (f, by, offerId, opts) => f.book.submitCreatorTransfer(await transferOp(f, 'accept', by, offerId, opts))
const cancel = async (f, by, offerId, opts) => f.book.submitCreatorTransfer(await transferOp(f, 'cancel', by, offerId, opts))

async function claimOp(f, keys) {
  const height = await f.wallet.height()
  return signOp(
    encodeCreatorClaimBody({
      assetId: unhex(f.assetId),
      ownerPk: keys.pub,
      nonce: crypto.randomBytes(32),
      minProceeds: 0n,
      notAfterHeight: BigInt(height + 50),
      payoutTo: `SIM-creator-${hex(keys.pub).slice(0, 8)}`,
    }),
    keys.priv,
  )
}

const status = (code, re) => (err) => err.status === code && (!re || re.test(err.message))

// ---------------------------------------------------------------- codec

test('the three transfer ops round-trip through the codec and carry a mandatory expiry', () => {
  const k = keypair()
  for (const kind of Object.keys(CODES)) {
    const op = signOp(
      encodeCreatorTransferBody(CODES[kind], {
        assetId: new Uint8Array(32).fill(1),
        ownerPk: k.pub,
        subject: new Uint8Array(32).fill(2),
        nonce: new Uint8Array(32).fill(3),
        notAfterHeight: 99n,
      }),
      k.priv,
    )
    const d = decodeOp(op, NETWORK_BYTE)
    assert.equal(d.opcode, CODES[kind])
    assert.equal(d.fields.notAfterHeight, 99n)
    assert.deepEqual([...d.signerPk], [...k.pub])
    assert.equal(hex(kind === 'offer' ? d.fields.newCreatorPk : d.fields.offerId), '02'.repeat(32))
  }
  assert.throws(
    () =>
      encodeCreatorTransferBody(CODES.offer, {
        assetId: new Uint8Array(32),
        ownerPk: k.pub,
        subject: new Uint8Array(32),
        nonce: new Uint8Array(32),
        notAfterHeight: 0n,
      }),
    /expiry/,
  )
  assert.equal(CREATOR_TRANSFER_DELAY_MS, 48 * HOUR, 'the delay is 48h unless a test network overrides it')
})

// ---------------------------------------------------------------- happy path

test('offer → accept → 48h → the role moves, and fee terms do not change', async () => {
  const f = await launch()
  const A = f.creator
  const B = keypair()
  const before = f.book.market(f.assetId)
  const feesBefore = JSON.stringify(f.book.decorate(before).fees, (_, v) => (typeof v === 'bigint' ? String(v) : v))

  const o = await offer(f, A, B)
  assert.equal(o.status, 'open')
  assert.equal(o.fromPk, hex(A.pub))
  assert.equal(o.toPk, hex(B.pub))
  let view = await f.book.creatorTransferView(f.assetId)
  assert.equal(view.activeCreatorPk, hex(A.pub))
  assert.equal(view.openOffer.offerId, o.offerId)

  const acceptedAt = f.clock.t
  const a = await accept(f, B, o.offerId)
  assert.equal(a.status, 'pending')
  assert.equal(a.effectiveAt, acceptedAt + 48 * HOUR)

  // During the wait nothing has moved, and the wait is public.
  f.clock.t = a.effectiveAt - 1
  view = await f.book.creatorTransferView(f.assetId)
  assert.equal(view.activeCreatorPk, hex(A.pub), 'the role stays put until the delay has passed')
  assert.equal(view.pending.offerId, o.offerId)
  assert.equal(view.pending.msRemaining, 1)
  assert.equal(f.book.activeCreatorPk(f.book.market(f.assetId)), hex(A.pub))

  f.clock.t = a.effectiveAt
  view = await f.book.creatorTransferView(f.assetId)
  assert.equal(view.activeCreatorPk, hex(B.pub), 'the role moves exactly at effectiveAt')
  assert.equal(view.originalCreatorPk, hex(A.pub))
  assert.equal(view.pending, null)
  assert.deepEqual(view.transfers.map((t) => t.status), ['effective'])
  assert.deepEqual(view.events.map((e) => e.kind), ['offer', 'accept'])
  // The signed ops are kept, so anyone can re-verify the history.
  for (const e of view.events) assert.doesNotThrow(() => decodeOp(unhex(e.op), NETWORK_BYTE))

  // Fee terms, the split and the launch identity are untouched; the fee
  // disclosure names the key now paid.
  const after = f.book.market(f.assetId)
  assert.equal(after.metadataHash, before.metadataHash)
  assert.deepEqual(after.feeSchedule, before.feeSchedule)
  assert.equal(after.identity.creator.pubkey, hex(A.pub), 'the launch record never changes')
  const feesAfter = f.book.decorate(after).fees
  assert.equal(feesAfter.creatorPk, hex(B.pub))
  assert.equal(
    JSON.stringify({ ...feesAfter, creatorPk: hex(A.pub) }, (_, v) => (typeof v === 'bigint' ? String(v) : v)),
    feesBefore,
  )

  // Now B is the creator: A can no longer offer, B can.
  const C = keypair()
  await assert.rejects(() => offer(f, A, C), status(403))
  const next = await offer(f, B, C)
  assert.equal(next.fromPk, hex(B.pub))
})

// ---------------------------------------------------------------- hijacks

test('an offer signed by anyone but the current creator is refused', async () => {
  const f = await launch()
  const stranger = keypair()
  await assert.rejects(() => offer(f, stranger, stranger), status(403, /current creator/))
  await assert.rejects(() => offer(f, stranger, keypair()), status(403))
  // Naming yourself is not a handover.
  await assert.rejects(() => offer(f, f.creator, f.creator), status(400))
  assert.equal(f.book.creatorTransfers.events(f.assetId).length, 0)
})

test('an accept signed by any key other than the named one is refused', async () => {
  const f = await launch()
  const B = keypair()
  const o = await offer(f, f.creator, B)
  await assert.rejects(() => accept(f, keypair(), o.offerId), status(403, /different key/))
  await assert.rejects(() => accept(f, f.creator, o.offerId), status(403), 'the creator cannot accept on the new key\'s behalf')
  assert.equal((await f.book.creatorTransferView(f.assetId)).openOffer.offerId, o.offerId, 'the offer is still open')
})

test('replayed offer, accept and cancel ops are refused', async () => {
  const f = await launch()
  const B = keypair()
  const offerOp = await transferOp(f, 'offer', f.creator, B.pub)
  const o = await f.book.submitCreatorTransfer(offerOp)
  await assert.rejects(() => f.book.submitCreatorTransfer(offerOp), status(409, /already been submitted/))

  const acceptOp = await transferOp(f, 'accept', B, o.offerId)
  await f.book.submitCreatorTransfer(acceptOp)
  await assert.rejects(() => f.book.submitCreatorTransfer(acceptOp), status(409, /already been submitted/))
  // A fresh accept of the same offer is refused too.
  await assert.rejects(() => accept(f, B, o.offerId), status(409, /already been accepted/))

  const cancelOp = await transferOp(f, 'cancel', f.creator, o.offerId)
  await f.book.submitCreatorTransfer(cancelOp)
  await assert.rejects(() => f.book.submitCreatorTransfer(cancelOp), status(409, /already been submitted/))

  // A nonce is single-use per key even inside a different op.
  const nonce = crypto.randomBytes(32)
  const o2 = await offer(f, f.creator, B, { nonce })
  await assert.rejects(() => cancel(f, f.creator, o2.offerId, { nonce }), status(409, /already been submitted/))
  assert.equal(f.book.creatorTransfers.events(f.assetId).length, 4)
})

test('an accept with no offer behind it, or an offer from another market, is refused', async () => {
  const f = await launch()
  const g = await launch()
  const B = keypair()
  await assert.rejects(() => accept(f, B, crypto.randomBytes(32)), status(404))
  const o = await offer(g, g.creator, B)
  await assert.rejects(() => accept(f, B, o.offerId), status(404), 'an offer on market G cannot be accepted on market F')
  assert.equal((await f.book.creatorTransferView(f.assetId)).activeCreatorPk, hex(f.creator.pub))
})

test('an accept after the creator cancelled the offer is refused', async () => {
  const f = await launch()
  const B = keypair()
  const o = await offer(f, f.creator, B)
  const c = await cancel(f, f.creator, o.offerId)
  assert.equal(c.was, 'open')
  await assert.rejects(() => accept(f, B, o.offerId), status(409, /cancelled/))
  const view = await f.book.creatorTransferView(f.assetId)
  assert.deepEqual(view.transfers.map((t) => t.status), ['cancelled'])
  assert.equal(view.openOffer, null)
})

test('an accept after the offer expired is refused, and a new offer may then be made', async () => {
  const f = await launch()
  const B = keypair()
  const h = await f.wallet.height()
  const o = await offer(f, f.creator, B, { notAfterHeight: BigInt(h + 3) })
  f.wallet.mine(4)
  await assert.rejects(() => accept(f, B, o.offerId), status(409, /expired/))
  assert.equal((await f.book.creatorTransferView(f.assetId)).transfers[0].status, 'expired')
  // An op whose own expiry is too far ahead is a standing authorisation.
  await assert.rejects(() => offer(f, f.creator, B, { notAfterHeight: BigInt(h + 10_000) }), status(409, /at most/))
  const again = await offer(f, f.creator, B)
  assert.equal(again.status, 'open')
})

test('only the current creator can cancel; the incoming key cannot, and a cancelled handover never takes effect', async () => {
  const f = await launch()
  const B = keypair()
  const o = await offer(f, f.creator, B)
  const a = await accept(f, B, o.offerId)
  await assert.rejects(() => cancel(f, B, o.offerId), status(403, /current creator/))
  await assert.rejects(() => cancel(f, keypair(), o.offerId), status(403))

  f.clock.t = a.effectiveAt - 1
  const c = await cancel(f, f.creator, o.offerId)
  assert.equal(c.was, 'pending')
  f.clock.t = a.effectiveAt + 10 * HOUR
  const view = await f.book.creatorTransferView(f.assetId)
  assert.equal(view.activeCreatorPk, hex(f.creator.pub), 'a cancelled handover never moves the role')
  assert.deepEqual(view.transfers.map((t) => t.status), ['cancelled'])

  // Once a handover has taken effect it cannot be cancelled by anyone.
  const o2 = await offer(f, f.creator, B)
  const a2 = await accept(f, B, o2.offerId)
  f.clock.t = a2.effectiveAt
  await assert.rejects(() => cancel(f, f.creator, o2.offerId), status(403))
  await assert.rejects(() => cancel(f, B, o2.offerId), status(409, /effective/))
})

test('a second offer is refused while one is open or a handover is pending', async () => {
  const f = await launch()
  const B = keypair()
  const C = keypair()
  const o = await offer(f, f.creator, B)
  await assert.rejects(() => offer(f, f.creator, C), status(409, /open offer/))
  await accept(f, B, o.offerId)
  await assert.rejects(() => offer(f, f.creator, C), status(409, /pending handover/))
  // Even the incoming key cannot start its own handover before it holds the role.
  await assert.rejects(() => offer(f, B, C), status(403))
})

// ---------------------------------------------------------------- earnings

test('earnings credited before effectiveAt stay with the old key; later ones go to the new key', async () => {
  const f = await launch()
  const A = f.creator
  const B = keypair()

  const first = await buy(f)
  const o = await offer(f, A, B)
  const a = await accept(f, B, o.offerId)
  f.clock.t += HOUR
  const during = await buy(f) // inside the wait: still A's
  assert.ok(first > 0n && during > 0n)

  // The incoming key cannot claim before the handover takes effect.
  f.wallet.mine(FINAL_GAP)
  await assert.rejects(async () => f.book.submitCreatorClaim(await claimOp(f, B)), status(403))

  f.clock.t = a.effectiveAt
  const later = await buy(f) // credited at effectiveAt: B's
  f.wallet.mine(FINAL_GAP)

  const earnings = await f.book.creatorEarnings(f.assetId)
  assert.equal(earnings.creatorPk, hex(B.pub))
  const byKey = Object.fromEntries(earnings.entitlements.map((e) => [e.ownerPk, e]))
  assert.equal(earnings.entitlements[0].ownerPk, hex(B.pub), 'the active creator is listed first')
  assert.equal(byKey[hex(A.pub)].role, 'former')
  assert.equal(byKey[hex(A.pub)].owedAtomic, first + during)
  assert.equal(byKey[hex(B.pub)].owedAtomic, later)
  assert.equal(earnings.owedAtomic, first + during + later)

  // The old key's balance is still a liability, book-wide and per market.
  assert.equal(f.book.creatorFees.totalOwedAtomic(), first + during + later)
  assert.equal(f.book.solvency(f.assetId).creatorOwedAtomic, first + during + later)

  // ...and in the recovery manifest, one row per key, signed.
  const rows = f.book
    .creatorEntitlements(f.book.market(f.assetId), await f.wallet.height())
    .filter((e) => e.owedAtomic > 0n)
    .map((e) => ({ ownerPk: e.pk, owedAtomic: e.owedAtomic, payoutAddress: '' }))
  const manifest = signManifest(
    buildManifest({
      network: 'stagenet',
      operatorPk: f.book.receipts.operatorPk,
      markets: f.book.markets(),
      notes: f.book.receipts.outstandingNotes(),
      creators: new Map([[f.assetId, rows]]),
    }),
    f.book.receipts.key,
  )
  const asset = manifest.assets.find((x) => x.assetId === f.assetId)
  assert.equal(asset.creator.ownerPk, hex(B.pub))
  assert.deepEqual(asset.otherCreators, [{ ownerPk: hex(A.pub), owedAtomic: String(first + during), payoutAddress: '' }])
  const check = verifyManifest(manifest)
  assert.equal(check.ok, true, check.problems.join('; '))
  assert.equal(BigInt(manifest.totals.owedAtomic), BigInt(asset.distributedAtomic) + first + during + later)
  const tampered = structuredClone(manifest)
  tampered.assets.find((x) => x.assetId === f.assetId).otherCreators[0].owedAtomic = String((first + during) * 2n)
  assert.equal(verifyManifest(tampered).signatureValid, false, 'the former creator row is covered by the signature')

  // Each key claims exactly its own portion, and nothing more.
  const paidA = await f.book.submitCreatorClaim(await claimOp(f, A))
  assert.equal(paidA.amountAtomic, first + during, 'the old key claims everything credited before the handover')
  await assert.rejects(async () => f.book.submitCreatorClaim(await claimOp(f, A)), status(409, /no creator earnings/))
  const paidB = await f.book.submitCreatorClaim(await claimOp(f, B))
  assert.equal(paidB.amountAtomic, later, 'the new key claims only what came after')
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId), 0n)

  // New earnings keep going to B only.
  const more = await buy(f)
  f.wallet.mine(FINAL_GAP)
  await assert.rejects(async () => f.book.submitCreatorClaim(await claimOp(f, A)), status(409))
  assert.equal((await f.book.submitCreatorClaim(await claimOp(f, B))).amountAtomic, more)
  // A stranger was never entitled.
  await assert.rejects(async () => f.book.submitCreatorClaim(await claimOp(f, keypair())), status(403))
})

test('the old creator may claim during the wait, and the boundary does not double-count', async () => {
  const f = await launch()
  const B = keypair()
  const first = await buy(f)
  const o = await offer(f, f.creator, B)
  const a = await accept(f, B, o.offerId)
  f.wallet.mine(FINAL_GAP)
  assert.equal((await f.book.submitCreatorClaim(await claimOp(f, f.creator))).amountAtomic, first)
  f.clock.t = a.effectiveAt
  const later = await buy(f)
  f.wallet.mine(FINAL_GAP)
  const e = await f.book.creatorEarnings(f.assetId)
  const sum = e.entitlements.reduce((t, x) => t + x.owedAtomic, 0n)
  assert.equal(sum, f.book.creatorFees.owedAtomic(f.assetId), 'per-key balances sum to the market liability')
  assert.equal(sum, later)
})

// ---------------------------------------------------------------- history

test('the transfer history is append-only, and the operations log adopts it and replays it', async () => {
  const f = await launch()
  const log = new OpLog(f.db)
  log.install()
  const B = keypair()
  const o = await offer(f, f.creator, B)
  await accept(f, B, o.offerId)
  await assert.rejects(async () => f.db.prepare("UPDATE creator_transfer_events SET to_pk = 'x'").run(), /append-only/)
  await assert.rejects(async () => f.db.prepare('DELETE FROM creator_transfer_events').run(), /append-only/)
  await assert.rejects(async () => f.db.prepare("UPDATE creator_transfer_events SET effective_at = 0 WHERE kind = 'accept'").run(), /append-only/)
  assert.equal(f.book.creatorTransfers.events(f.assetId).length, 2)

  const tracked = f.db.prepare('SELECT tbl FROM oplog_tables').all().map((r) => r.tbl)
  assert.ok(tracked.includes('creator_transfer_events'), 'the operations log tracks the transfer table')
  const kinds = new Set(f.db.prepare('SELECT kind FROM oplog').all().map((r) => r.kind))
  assert.ok(kinds.has('creator.transfer.offer') && kinds.has('creator.transfer.accept'), [...kinds].join(','))
  const entries = entriesAfter(f.db, 0)
  assert.equal(verifyChain(entries).ok, true)
  const rebuilt = replayFresh(entries)
  const names = ['creator_transfer_events', 'creator_inflows', 'creator_payouts']
  assert.deepEqual(stateDigests(rebuilt, names).digests, stateDigests(f.db, names).digests)
})

// ---------------------------------------------------------------- HTTP and page

test('HTTP: submit the ops, read the history, and the token page renders the handover', async () => {
  const { createServer } = await import('../server/index.js')
  const f = await launch()
  const server = createServer({ db: f.db, wallet: f.wallet, book: f.book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (op) =>
    (await fetch(`${base}/api/creator/transfer`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })).json()
  try {
    const B = keypair()
    const o = await post(await transferOp(f, 'offer', f.creator, B.pub))
    assert.equal(o.success, true, o.error)
    const bad = await post(await transferOp(f, 'accept', keypair(), o.data.offerId))
    assert.equal(bad.success, false)
    assert.match(bad.error, /different key/)
    const a = await post(await transferOp(f, 'accept', B, o.data.offerId))
    assert.equal(a.success, true, a.error)

    const view = (await (await fetch(`${base}/api/creator/transfers?asset=${f.assetId}`)).json()).data
    assert.equal(view.activeCreatorPk, hex(f.creator.pub))
    assert.equal(view.pending.toPk, hex(B.pub))
    assert.equal(view.events.length, 2)
    assert.equal((await fetch(`${base}/api/creator/transfers`)).status, 400, 'the asset is required')

    const page = await (await fetch(`${base}/token.html`)).text()
    assert.match(page, /id="creatortransfer"/)
    assert.match(page, /id="banner"/)
    assert.equal((await fetch(`${base}/js/handover.js`)).status, 200)
    assert.match(await (await fetch(`${base}/js/creator.js`)).text(), /handoverBanner/)

    // What the banner says, from the same view the page fetches.
    const banner = handoverBanner(view, Number(view.pending.effectiveAt) - (47 * HOUR + 59 * 60_000))
    assert.equal(banner.from, hex(f.creator.pub))
    assert.equal(banner.to, hex(B.pub))
    assert.match(banner.text, /handover pending/)
    assert.match(banner.text, new RegExp(`${hex(f.creator.pub).slice(0, 8)}.*→.*${hex(B.pub).slice(0, 8)}`))
    assert.match(banner.text, /1d 23h 59m/)
    assert.equal(handoverBanner({ ...view, pending: null }), null)
    assert.equal(countdown(-5), '0m 0s')
    assert.match(historyLines(view)[0].text, /accepted, waiting out the public delay/)
  } finally {
    server.close()
  }
})

// ---------------------------------------------------------------- override

test('the transfer delay is overridable on stagenet only', () => {
  const read = (env) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', "const c = await import('./server/config.js'); console.log(String(c.CREATOR_TRANSFER_DELAY_MS))"], {
      env: { ...process.env, XMRPAD_TEST_CREATOR_TRANSFER_DELAY_SECONDS: '', ...env },
      encoding: 'utf8',
    })
  assert.equal(read({ XMRPAD_NETWORK: 'stagenet' }).stdout.trim(), String(48 * HOUR))
  assert.equal(read({ XMRPAD_NETWORK: 'stagenet', XMRPAD_TEST_CREATOR_TRANSFER_DELAY_SECONDS: '60' }).stdout.trim(), '60000')
  const mainnet = read({ XMRPAD_NETWORK: 'mainnet', XMRPAD_TEST_CREATOR_TRANSFER_DELAY_SECONDS: '60' })
  assert.notEqual(mainnet.status, 0)
  assert.match(mainnet.stderr, /refused on mainnet/)
})
