// A local, SIMULATED book for looking at the terminal's trenches: a handful of
// coins at different stages, served on http://127.0.0.1:5190. Nothing here is
// real money and every page shows SIMULATED WALLET. Dev only; never deployed.
//
//   XMRPAD_BALANCES=on node tools/demo-terminal.mjs            # coins
//   XMRPAD_BALANCES=on node tools/demo-terminal.mjs --empty    # no coins (empty state)

import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { Directory, openDirectory } from '../server/directory.js'
import { createServer } from '../server/index.js'
import { encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'

setNetworkByte(NETWORK_BYTE)
const ATOMIC = 1_000_000_000_000n
const db = openDb(':memory:')
const wallet = new SimWallet()
const book = new Book(db, wallet)
const directory = new Directory(openDirectory(':memory:'))

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}
async function market(name, symbol, identity = {}) {
  const created = await book.createMarket({ name, symbol, identity })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return created.assetId
}
async function buy(assetId, xmr, keys = keypair()) {
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit: 1n << 62n, refundTo: '' }), keys.priv)
  const placed = await book.submitOrder(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, BigInt(Math.round(xmr * 1e6)) * 1_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
}
const ago = (assetId, ms) => {
  db.prepare('UPDATE markets SET created_at = ? WHERE asset_id = ?').run(Date.now() - ms, assetId)
  db.prepare('UPDATE fills SET created_at = created_at - ? WHERE asset_id = ?').run(Math.floor(ms / 2), assetId)
}

// Demo identities: invented for this local demo, shown under SIMULATED.
const DEMO_ID = {
  TRAIN: { tagline: 'All aboard the Wormhole Express', description: 'A demo coin for the local terminal. Nothing here is real money.', links: { x: '@nighttraindemo', website: 'https://example.com' }, creator: { label: 'Demo creator', pubkey: 'de'.repeat(32) } },
  BKEY: { tagline: 'Opens the brass door', description: 'Demo coin close to its pool.', links: { telegram: 't.me/brasskeydemo', website: 'https://example.com' }, creator: { label: 'Demo creator', pubkey: 'de'.repeat(32) } },
  FULL: { tagline: 'Graduated demo coin', description: 'Reached 10 XMR in its curve and moved into its pool.', links: { x: '@fullmoondemo', telegram: 't.me/fullmoondemo', website: 'https://example.org' } },
}

if (!process.argv.includes('--empty')) {
  const plan = [
    ['Lantern Cat', 'LCAT', [0.02, 0.05, 0.01], 40_000],
    ['Night Train', 'TRAIN', [0.3, 0.12, 0.08, 0.2], 6 * 60_000],
    ['Ring Signature', 'RING', [], 15_000],
    ['Stagenet Owl', 'OWL', [0.9, 0.4, 0.6], 2 * 3600_000],
    ['Galahad', 'GLHD', [2.1, 1.4, 0.9, 1.1], 9 * 3600_000],
    ['Crescent', 'CRES', [3.2, 2.1, 1.8], 26 * 3600_000],
    ['Brass Key', 'BKEY', [4.1, 3.3, 1.2], 3 * 3600_000],
    ['Wormhole Express', 'WORM', [6, 5.5], 30 * 3600_000],
    ['Full Moon', 'FULL', [7, 4.5], 20 * 3600_000],
  ]
  for (const [name, symbol, buys, age] of plan) {
    const id = await market(name, symbol, DEMO_ID[symbol] ?? {})
    const whale = keypair()
    for (const [i, x] of buys.entries()) await buy(id, x, i % 2 ? undefined : whale)
    ago(id, age)
  }
  // A crashed coin for the demo: one recent fill at 50x Lantern Cat's price, so
  // it reads "Fell 98% in 2 min" for the next 15 minutes (re-armed on restart).
  const lcat = db.prepare("SELECT asset_id FROM markets WHERE symbol = 'LCAT'").get().asset_id
  const spot = book.markets().find((m) => m.assetId === lcat).spotAtomic
  db.prepare("INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at) VALUES (?, 'sell', 'curve', '1', ?, ?, 1, ?)").run(lcat, String(spot * 50n), String(spot * 50n), Date.now() - 120_000)
}

const server = createServer({ db, wallet, book, directory })
server.listen(Number(process.env.PORT ?? 5190), '127.0.0.1', () => console.log('[demo] SIMULATED terminal book on http://127.0.0.1:' + server.address().port))
setInterval(() => book.tick().catch(() => {}), 5000)

// Dev-only funding tap on a second loopback port: pays simulated XMR into a
// subaddress this simulated wallet made (e.g. your balance deposit address),
// so a quick buy can be tried. GET /fund?address=…&xmr=1
import('node:http').then(({ createServer: http }) =>
  http(async (req, res) => {
    const u = new URL(req.url, 'http://x')
    const addr = u.searchParams.get('address')
    const idx = [...wallet.addresses].find(([, a]) => a === addr)?.[0]
    res.setHeader('access-control-allow-origin', '*')
    if (idx === undefined) return res.writeHead(404).end('unknown address')
    // ?mine=n leaves the payment at n confirmations (the funding sheet's progress bar); ?mine=more adds blocks only.
    const n = Number(u.searchParams.get('mine') ?? 20)
    if (u.searchParams.get('xmr') !== '0') wallet.pay(idx, BigInt(Math.round(Number(u.searchParams.get('xmr') ?? 1) * 1e6)) * 1_000_000n, { mine: false })
    if (n > 0) wallet.mine(n)
    await book.tick().catch(() => {})
    res.end('funded')
  }).listen(Number(process.env.PORT ?? 5190) + 1, '127.0.0.1'),
)
