// Owner decision: the create fee is 0.01 XMR (lowered from 0.05 on 2026-10-29),
// waived for the owner allowlist (XMRPAD_OWNER_KEYS). Waived only with proof the
// launcher holds the key: a waiver signature, or the owner-terms signature an
// owner launch already carries. A referrer's 20% of a paid create fee is then 0.002 XMR.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { ownerTermsMessage, waiverMessage } from '../server/rules.js'
import { NETWORK_BYTE } from '../server/config.js'
import { hex, keypair } from './attack/helpers.mjs'

const XMR = 1_000_000_000_000n
const sym = (p) => `${p}${crypto.randomBytes(2).toString('hex').toUpperCase()}`

test('the default create fee is 0.01 XMR on every network unless a test override is set', () => {
  const r = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "const c = await import('./server/config.js'); console.log(String(c.FEES.createAtomic))"],
    { env: { ...process.env, XMRPAD_NETWORK: 'mainnet', XMRPAD_TEST_CREATE_FEE_ATOMIC: '' }, encoding: 'utf8' },
  )
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), String(XMR / 100n))
})

test('an owner key launches free with a waiver signature, even when not on the separate waiver list', async () => {
  const owner = keypair()
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [hex(owner.pub)] })
  const symbol = sym('OWN')
  const sig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol, name: 'Owner Free' }), owner.priv).toString('hex')
  const created = await book.createMarket({ name: 'Owner Free', symbol, identity: { creator: { pubkey: hex(owner.pub) } }, feeWaiverSig: sig })
  assert.equal(BigInt(created.dueAtomic ?? created.feeAtomic), 0n)
})

test('an owner launch with signed custom terms is also free, with no second signature', async () => {
  const owner = keypair()
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [hex(owner.pub)] })
  const symbol = sym('OWT')
  const terms = { platformBps: 0n, totalBuyBps: 100n, splits: { creator: 10_000n } }
  const sig = crypto.sign(null, ownerTermsMessage({ networkByte: NETWORK_BYTE, symbol, name: 'Owner Terms', ...terms }), owner.priv).toString('hex')
  const created = await book.createMarket({
    name: 'Owner Terms',
    symbol,
    identity: { creator: { pubkey: hex(owner.pub) } },
    fees: { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } },
    ownerTermsSig: sig,
  })
  assert.equal(BigInt(created.dueAtomic ?? created.feeAtomic), 0n)
})

test('anyone else pays 0.01 XMR, and a waiver signature from a key on neither list is refused', async () => {
  const owner = keypair()
  const stranger = keypair()
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [hex(owner.pub)] })
  const plain = await book.createMarket({ name: 'Paying', symbol: sym('PAY'), identity: { creator: { pubkey: hex(stranger.pub) } } })
  assert.equal(BigInt(plain.dueAtomic ?? plain.feeAtomic), book.createFeeAtomic)

  const symbol = sym('NOP')
  const sig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol, name: 'Not Owner' }), stranger.priv).toString('hex')
  await assert.rejects(
    book.createMarket({ name: 'Not Owner', symbol, identity: { creator: { pubkey: hex(stranger.pub) } }, feeWaiverSig: sig }),
    /not on the waiver list/,
  )
  // A copied owner pubkey with someone else's signature claims nothing either.
  const sym2 = sym('CPY')
  const forged = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol: sym2, name: 'Copied' }), stranger.priv).toString('hex')
  await assert.rejects(
    book.createMarket({ name: 'Copied', symbol: sym2, identity: { creator: { pubkey: hex(owner.pub) } }, feeWaiverSig: forged }),
    /does not verify/,
  )
})
