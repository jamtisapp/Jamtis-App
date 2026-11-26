// V-SIG — launch authorisations (owner custom terms, create-fee waivers) are
// signed over (network, symbol, name[, terms]) only. Nothing in the message
// names one launch, so the same bytes authorise every later launch with that
// symbol and name. Symbol exclusivity holds a replay off only while the
// first market is live; once its unpaid claim expires (24h) or it ends, a
// copy of the signature launches again under the owner's terms without the
// owner. The identity's other fields (links, description) are not signed, so
// the copy can carry the replayer's own.
//
//   V-SIG1  owner-terms signature replayed after the first claim expired
//   V-SIG2  waiver signature replayed after the first claim expired
//   V-SIG3  a refused attempt does not burn the authorisation (an owner whose
//           launch was refused early may send the same signature again)

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../../server/db.js'
import { Book } from '../../server/book.js'
import { SimWallet } from '../../server/wallet.js'
import { BOOT_CONFIG, ownerTermsMessage, rulesFrom, waiverMessage } from '../../server/rules.js'
import { CREATE_FEE_TTL_MS, FEES } from '../../server/config.js'
import { NETWORK_BYTE, hex, keypair } from './helpers.mjs'

const sym = (p) => `${p}${crypto.randomBytes(2).toString('hex').toUpperCase()}`

/** Run `fn` with the wall clock moved `ms` ahead. */
async function later(ms, fn) {
  const real = Date.now
  Date.now = () => real() + ms
  try {
    return await fn()
  } finally {
    Date.now = real
  }
}

test('V-SIG1 an owner-terms signature launches once; a copy cannot relaunch after the claim expires', async (t) => {
  const bps = FEES.buyBps
  t.after(() => (FEES.buyBps = bps))
  const owner = keypair()
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [hex(owner.pub)] })
  const symbol = sym('OWN')
  const terms = { platformBps: 0n, totalBuyBps: 100n, splits: { creator: 10_000n } }
  const sig = crypto.sign(null, ownerTermsMessage({ networkByte: NETWORK_BYTE, symbol, name: 'Owner Coin', ...terms }), owner.priv).toString('hex')
  const body = (identity) => ({
    name: 'Owner Coin',
    symbol,
    identity,
    fees: { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } },
    ownerTermsSig: sig,
  })
  const first = await book.createMarket(body({ creator: { pubkey: hex(owner.pub) } }))
  assert.equal(book.market(first.assetId).platformBps, 0n)

  // The owner never pays; 24h later the symbol is free again. A copy of the
  // request, with the copier's own description, is sent.
  const replay = await later(CREATE_FEE_TTL_MS + 3_600_000, () =>
    book
      .createMarket(body({ creator: { pubkey: hex(owner.pub) }, description: 'not the owner' }))
      .then((m) => ({ ok: true, m }), (e) => ({ ok: false, e })),
  )
  assert.equal(replay.ok, false, 'a replayed owner-terms signature must not launch a second market')
  assert.equal(replay.e.status, 409)
  assert.match(replay.e.message, /already/)
  assert.equal(book.db.prepare('SELECT COUNT(*) AS n FROM markets WHERE platform_bps = ?').get('0').n, 1)
})

test('V-SIG2 a waiver signature waives one create fee; a copy cannot launch again for free', async (t) => {
  const bps = FEES.buyBps
  t.after(() => (FEES.buyBps = bps))
  const creator = keypair()
  const pk = hex(creator.pub)
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, {
    rulesOptions: { notify: null, config: rulesFrom({ ...BOOT_CONFIG, createFeeWaivers: [pk] }) },
  })
  const symbol = sym('WVR')
  const sig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol, name: 'Free Coin' }), creator.priv).toString('hex')
  const first = await book.createMarket({ name: 'Free Coin', symbol, identity: { creator: { pubkey: pk } }, feeWaiverSig: sig })
  assert.equal(first.feeWaived, true)

  const replay = await later(CREATE_FEE_TTL_MS + 3_600_000, () =>
    book
      .createMarket({ name: 'Free Coin', symbol, identity: { creator: { pubkey: pk }, description: 'copied' }, feeWaiverSig: sig })
      .then((m) => ({ ok: true, m }), (e) => ({ ok: false, e })),
  )
  assert.equal(replay.ok, false, 'a replayed waiver must not waive a second create fee')
  assert.equal(replay.e.status, 409)
  assert.equal(book.db.prepare("SELECT COUNT(*) AS n FROM markets WHERE fee_required = '0'").get().n, 1)
})

test('V-SIG3 a launch refused before it was created does not use up its authorisation', async (t) => {
  const bps = FEES.buyBps
  t.after(() => (FEES.buyBps = bps))
  const owner = keypair()
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [hex(owner.pub)] })
  const symbol = sym('RTY')
  const terms = { platformBps: 0n, totalBuyBps: 100n, splits: { creator: 10_000n } }
  const sig = crypto.sign(null, ownerTermsMessage({ networkByte: NETWORK_BYTE, symbol, name: 'Retry Coin', ...terms }), owner.priv).toString('hex')
  const req = (over = {}) =>
    book.createMarket({
      name: 'Retry Coin',
      symbol,
      identity: { creator: { pubkey: hex(owner.pub) } },
      fees: { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } },
      ownerTermsSig: sig,
      ...over,
    })
  // Refused on an unrelated field, after the signature verified.
  await assert.rejects(req({ modes: { venue: 'nonsense' } }), (e) => e.status === 400)
  const ok = await req()
  assert.equal(book.market(ok.assetId).platformBps, 0n)
})
