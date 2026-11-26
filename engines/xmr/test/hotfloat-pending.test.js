// Found by the mainnet-PoC stagenet rehearsal: a pool launch's seed became
// spendable before its market went live. At that moment nothing was owed
// against it, so the hot-float splitter read it as surplus and paid a split's
// network fee out of it. Once the market activated, the book owed the whole
// seed and held the seed less that fee: reconcile froze new money (correctly)
// on a 0.0001147 sXMR shortfall. Money that has only just arrived is never
// surplus, whatever the book has or has not settled yet.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { waiverMessage } from '../server/rules.js'
import { NETWORK_BYTE, DEPOSIT_CONFIRMATIONS } from '../server/config.js'
import { hex, keypair } from './attack/helpers.mjs'

const XMR = 1_000_000_000_000n

async function poolLaunch() {
  const owner = keypair()
  const wallet = new SimWallet({ locking: true, feeAtomic: 30_000_000n, feePerOutputAtomic: 2_000_000n })
  const book = new Book(openDb(':memory:'), wallet, null, null, {
    ownerKeys: [hex(owner.pub)],
    hotFloat: { target: 24, outputAtomic: 4_000_000_000n },
  })
  const symbol = `PL${crypto.randomBytes(2).toString('hex').toUpperCase()}`
  const sig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol, name: 'Pool Launch' }), owner.priv).toString('hex')
  const created = await book.createMarket({
    name: 'Pool Launch',
    symbol,
    identity: { creator: { pubkey: hex(owner.pub) } },
    modes: { venue: 'pool' },
    seedAtomic: XMR / 10n,
    feeWaiverSig: sig,
  })
  assert.equal(BigInt(created.dueAtomic), XMR / 10n, 'waived: the seed alone is due')
  return { wallet, book, created }
}

const sends = async (wallet) => (await wallet.outgoingTransfers()).length

test('a seed that is spendable but not yet settled is not surplus: no split is paid from it', async () => {
  const { wallet, book, created } = await poolLaunch()
  wallet.pay(created.feeAddrIndex, BigInt(created.dueAtomic))
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  // The window the rehearsal hit: the seed's output is spendable, the market
  // is not live yet, so the book owes nothing against it.
  assert.notEqual(book.market(created.assetId).status, 'active')
  const r = await book.hotFloat.maintain()
  assert.equal(await sends(wallet), 0, `no split may spend unsettled money (got ${JSON.stringify(r?.action)})`)

  // And the book is whole once the market activates.
  await book.tick()
  assert.equal(book.market(created.assetId).status, 'active')
  const s = await book.safety.liveSolvency(book)
  assert.equal(s.solvent, true, `wallet ${s.heldAtomic} vs owed ${s.requiredAtomic}`)
})

test('money settled long ago does count as surplus, so the splitter still works on a funded book', async () => {
  const { wallet, book, created } = await poolLaunch()
  wallet.pay(created.feeAddrIndex, BigInt(created.dueAtomic))
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  // An operator float, old enough to be settled beyond doubt.
  const float = await wallet.createSubaddress('operator-float')
  wallet.pay(float.addressIndex, XMR / 5n)
  wallet.mine(DEPOSIT_CONFIRMATIONS + 10)
  await book.hotFloat.maintain()
  assert.ok((await sends(wallet)) > 0, 'a split runs once there is settled surplus to pay its fee from')
  await book.tick()
  const s = await book.safety.liveSolvency(book)
  assert.equal(s.solvent, true)
})
