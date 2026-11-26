#!/usr/bin/env node
// Chaos runner — attack-suite step 4. Loops forever over random interleavings
// of user actions, attacks and crashes against a file-backed sim book, checks
// the money invariants after EVERY step, and writes any failure as a
// self-contained replay seed to audit/findings/<timestamp>-<seed>-<round>.json
//
// Usage:
//   node tools/attack-loop.mjs --seed 1234 --rounds 50      # bounded run
//   node tools/attack-loop.mjs --seed 1234                  # forever (Ctrl+C)
//   node tools/attack-loop.mjs --seed 1234 --rounds 1 --repro audit/findings/x.json
//   node tools/attack-loop.mjs --seed 1234 --strategy buy-flood --rounds 100
//   node tools/attack-loop.mjs --seed 1234 --strategy cycle --rounds 500
//   node tools/attack-loop.mjs --minimize audit/findings/x.json
//   node tools/attack-loop.mjs --seed 1234 --strategy cycle --minutes 5 --stats   # time-boxed, op mix printed
//
// Strategies bias the random op mix per round to concentrate one attack
// surface: mixed (the classic blend), buy-flood, sell-squeeze, lp-churn
// (graduate then churn LPs near the boundary), refund-spam, fees-referral
// (bind/trade/claim referrals with payout faults and escrow failures),
// creator-handover (creator claims across role handovers, accept/cancel
// races), mempool (0-conf payments mined or dropped). `cycle` rotates
// through them all by round number, so one long run sweeps every surface.
//
// Every round stands up a fresh book+wallet, so a finding is already
// seed-minimal at the ROUND level. --minimize then shrinks it at the OP
// level: it replays the seed with an op cap, finding the shortest op prefix
// that still fails (only attempted for early rounds; a finding at round N
// needs rounds 1..N of RNG state, so late findings are reported as-is).
//
// Sim mode only. No real Monero is ever touched: SimWallet in process, fake
// daemon on loopback. Nothing here needs a faucet or a node.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { DaemonClient, FEE_PER_BYTE_MAX, FEE_PER_BYTE_MIN } from '../server/daemon.js'
import { ReorgWatch } from '../server/reorg.js'
import { checkInvariants, feeTerms, summarize } from '../audit/invariants.mjs'
import { buy, fakeDaemon, graduate, hex, keypair, lpAdd, lpRemove, makeMarket, prng, sell, signOp, unhex } from '../test/attack/helpers.mjs'
import { XMR, coin, makePair, pairLpAdd, pairLpRemove, route as pairRoute, unitSwap } from '../test/attack/pair-helpers.mjs'
import { buyLimit } from '../test/limits.mjs'
import {
  OPCODE,
  encodeCreatorClaimBody,
  encodeCreatorTransferBody,
  encodeOrderBody,
  encodeReferralBindBody,
  encodeReferralClaimBody,
} from '../shared/ops-codec.js'

const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? dflt : args[i + 1]
}
const SEED = Number(opt('seed', Date.now() % 1e9))
const ROUNDS = opt('rounds', null) === null ? Infinity : Number(opt('rounds'))
const REPRO = opt('repro', null)
const MINIMIZE = opt('minimize', null)
const STRATEGY = opt('strategy', 'mixed')
const OPCAP = Number(opt('op-cap', Infinity))
const FINDINGS = path.resolve('audit/findings')
fs.mkdirSync(FINDINGS, { recursive: true })

const STRATEGIES = {
  // The classic everything blend.
  mixed: ['create', 'create', 'buy', 'buy', 'buy', 'sell', 'graduate', 'lpAdd', 'lpRemove',
    'refundFlood', 'dust', 'daemonLie', 'daemonHeal', 'tick', 'tick', 'crash', 'mine'],
  // Hammer one market with buys until it graduates or the cap bites.
  'buy-flood': ['buy', 'buy', 'buy', 'create', 'mine', 'tick'],
  // Buy then sell against one market; reserve-pressure cycle.
  'sell-squeeze': ['buy', 'buy', 'sell', 'sell', 'mine', 'tick'],
  // Graduate, then churn LP adds and removes at the pool boundary.
  'lp-churn': ['graduate', 'lpAdd', 'lpRemove', 'lpAdd', 'lpRemove', 'mine', 'tick'],
  // Under-minimum flood and dust against one market's subaddresses.
  'refund-spam': ['refundFlood', 'refundFlood', 'dust', 'dust', 'mine', 'tick'],
  // XMR referrals: bind fresh keys, trade with them, claim, with payout
  // faults, crashes and escrow failures in between (V-RF*).
  'fees-referral': ['bind', 'bind', 'buy', 'sell', 'refClaim', 'refClaim', 'escrowMarket', 'escrowSettle', 'payoutFault', 'crash', 'mine', 'tick'],
  // Creator fees and role handovers: creator markets, claims by every key
  // that held the role, handovers mid-stream, escrow failure (V-CT*).
  'creator-handover': ['creatorMarket', 'buy', 'buy', 'creatorClaim', 'creatorClaim', 'handover', 'escrowMarket', 'escrowSettle', 'payoutFault', 'crash', 'mine', 'tick'],
  // 0-conf money: mempool payments that are later mined or dropped (V-MP*).
  mempool: ['mempool', 'mempool', 'buy', 'sell', 'mine', 'tick', 'crash'],
  // Coin-coin pools (V-PAIR*): three graduated coins, pairs A-B and B-C, then
  // liquidity in and out, XMR routes (some set to refund), unit swaps, freezes
  // and crashes. Its book runs with XMRPAD pair pools on and a 2 XMR graduation.
  pairs: ['pairLp', 'pairRoute', 'pairRoute', 'pairSwap', 'pairSwap', 'pairLpRemove', 'pairFreeze', 'sell', 'mine', 'tick', 'crash'],
}
// The new surfaces join the classic blend too.
STRATEGIES.mixed.push('bind', 'refClaim', 'creatorMarket', 'creatorClaim', 'handover', 'escrowMarket', 'escrowSettle', 'mempool', 'payoutFault')
const CYCLE = Object.keys(STRATEGIES)

let rnd = prng(SEED)
const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
const chance = (p) => rnd() < p

/** One round = one book, one chain, a random history, then a full check. */
async function round(roundNo, { opCap = OPCAP } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-chaos-'))
  const log = []
  const ctx = { dbs: [] }
  // One clock per round for creator inflows and handovers, so a handover's
  // 48h wait can be crossed without sleeping, and survives a crash.
  const clock = { t: Date.now() }
  const pairMode = (STRATEGY === 'cycle' ? CYCLE[(roundNo - 1) % CYCLE.length] : STRATEGY) === 'pairs'
  const openBook = () => {
    const db = openDb(path.join(dir, 'book.db'))
    const wallet = sharedWallet ?? new SimWallet()
    const book = new Book(db, wallet, null, null, pairMode ? { pairPools: true, graduationReserveAtomic: 2n * XMR } : {})
    book.creatorFees.now = () => clock.t
    ctx.dbs.push(db)
    return { db, wallet, book }
  }
  // Fee terms each market locked at creation (I13): recorded the first time
  // the market is seen, compared after every op.
  const feeLock = new Map()
  const referrers = [keypair(), keypair(), keypair()]
  const creatorMarkets = [] // { assetId, holder: keys of the current role holder, past: [keys] }
  const escrows = []
  let fault = null // 'refuse' | 'lose' for the next wallet send
  // A claim the book refuses because it cannot cover it right now (503,
  // "does not currently hold enough") is the solvency guard working, not a
  // finding. Anything else that is not a 4xx still is.
  const soft = (p) =>
    p.catch((e) => {
      if (e?.status === 503 && /hold enough|paused/.test(String(e.message))) return null
      throw e
    })
  const faultyWallet = (w) => {
    if (w.faultWrapped) return
    w.faultWrapped = true
    for (const name of ['transfer', 'transferMany']) {
      const real = w[name].bind(w)
      w[name] = async (a) => {
        const f = fault
        fault = null
        if (f === 'refuse') throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
        const out = await real(a)
        if (f === 'lose') throw new Error('ECONNRESET (chaos: sent, response lost)')
        return out
      }
    }
  }

  let sharedWallet = null
  let { db, wallet, book } = openBook()
  faultyWallet(wallet)
  let markets = [] // assetIds
  let notes = [] // sellable notes
  let lps = [] // [assetId, keys, lpRho]
  const pairCoins = [] // three graduated coins, pairs strategy only
  const pairIds = [] // { pairId, x, y }
  const pairLps = [] // { pairId, keys, lpRho }
  let daemon = null

  const op = async (name, fn) => {
    log.push({ op: name, at: Date.now() })
    try {
      await fn()
    } catch (err) {
      // Expected refusals are the defence WORKING: a 4xx HttpError with a
      // sentence. Those are recorded as refused ops, invariant-checked like
      // everything else, and never count as findings. Anything else (a crash,
      // a 500, an invariant break) is a finding.
      const status = err?.status
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        log[log.length - 1].refused = String(err.message ?? err).slice(0, 120)
      } else {
        err.opLog = log
        throw err
      }
    }
    fault = null
    const v = checkInvariants(db, { book, outbox: book.outbox, feeLock })
    for (const [id, terms] of feeTerms(db)) if (!feeLock.has(id)) feeLock.set(id, terms)
    if (v.length > 0) {
      const err = new Error(`invariant failure after ${name}: ${summarize(v)}`)
      err.violations = v
      err.opLog = log
      throw err
    }
  }

  try {
    const strategy = STRATEGY === 'cycle' ? CYCLE[(roundNo - 1) % CYCLE.length] : STRATEGY
    const ops = STRATEGIES[strategy]
    // A biased strategy with no market to bias toward is a no-op round (the
    // first cycle run logged "0 markets" for every lp-churn and refund-spam
    // round). Give it its target up front; lp-churn's target starts graduated
    // so the churn hits the pool rather than bouncing off the curve.
    if (strategy === 'pairs') {
      await op('seed-pairs', async () => {
        for (let i = 0; i < 3; i++) {
          const c = await coin({ book, wallet }, { creatorBps: BigInt(Math.floor(rnd() * 6)) * 100n })
          pairCoins.push(c.assetId)
          markets.push(c.assetId)
        }
        for (const [x, y] of [[pairCoins[0], pairCoins[1]], [pairCoins[1], pairCoins[2]]]) {
          const req = await makePair({ book, wallet }, x, y)
          pairIds.push({ pairId: req.pairId, x, y })
          // Seed depth from a provider who never withdraws, so routes have a pool.
          const k = keypair()
          const nx = await buy({ book, wallet, assetId: x, atomic: XMR, keys: k })
          const ny = await buy({ book, wallet, assetId: y, atomic: XMR, keys: k })
          const [na, nb] = x < y ? [nx, ny] : [ny, nx]
          await pairLpAdd({ book, wallet }, { pairId: req.pairId, keys: k, noteA: na, noteB: nb })
        }
      })
    } else if (strategy !== 'mixed') {
      await op('seed-market', async () => {
        const creator = keypair()
        const m = await makeMarket(
          { book, wallet },
          strategy === 'creator-handover' ? { fees: { totalBuyBps: 500, splits: { creator: 5_000, rewards: 5_000 } }, identity: { creator: { pubkey: hex(creator.pub) } } } : {},
        )
        if (strategy === 'creator-handover') creatorMarkets.push({ assetId: m.assetId, holder: creator, past: [] })
        markets.push(m.assetId)
        if (strategy === 'lp-churn') await graduate({ book, wallet, assetId: m.assetId })
      })
    }
    let opsRun = 0
    while (opsRun < 8 + Math.floor(rnd() * 24) && opsRun < opCap) {
      const action = pick(ops)
      opsRun++
      // Biased strategies concentrate on ONE market so a surface gets deep,
      // not just broad, coverage. Mixed keeps the old random pick.
      const biasedTarget =
        strategy === 'mixed' ? null : strategy === 'creator-handover' && creatorMarkets.length > 0 ? pick(creatorMarkets).assetId : markets[0] ?? null
      await op(action, async () => {
        switch (action) {
          case 'create': {
            const m = await makeMarket({ book, wallet })
            markets.push(m.assetId)
            break
          }
          case 'buy': {
            if (markets.length === 0) {
              const m = await makeMarket({ book, wallet })
              markets.push(m.assetId)
              break
            }
            const assetId = biasedTarget ?? pick(markets)
            if (book.market(assetId)?.frozen) break
            const atomic = 500_000_000_000n + BigInt(Math.floor(rnd() * 45)) * 100_000_000_000n // 0.5–5 XMR
            const r = await buy({ book, wallet, assetId, atomic, refundTo: chance(0.7) ? 'SIM-chaos-refund' : '' })
            if (r.units > 0n) notes.push({ assetId, keys: r.keys, rho: r.rho, units: r.units })
            break
          }
          case 'sell': {
            if (notes.length === 0) break
            const n = notes.splice(Math.floor(rnd() * notes.length), 1)[0]
            await sell({ book, wallet, assetId: n.assetId, keys: n.keys, rho: n.rho, units: n.units, value: n.units })
            break
          }
          case 'graduate': {
            if (markets.length === 0) break
            const assetId = biasedTarget ?? pick(markets)
            if (!book.market(assetId).graduated) await graduate({ book, wallet, assetId }).catch(() => {})
            break
          }
          case 'lpAdd': {
            const grad = markets.filter((m) => book.market(m).graduated)
            if (grad.length === 0) break
            const biasedGrad = biasedTarget && book.market(biasedTarget).graduated ? biasedTarget : null
            const assetId = biasedGrad ?? pick(grad)
            const r = await lpAdd({ book, wallet, assetId, atomic: 1_000_000_000_000n + BigInt(Math.floor(rnd() * 3)) * 1_000_000_000_000n })
            lps.push({ assetId, keys: r.keys, lpRho: r.lpRho })
            break
          }
          case 'lpRemove': {
            if (lps.length === 0) break
            const lp = lps.splice(Math.floor(rnd() * lps.length), 1)[0]
            const row = db
              .prepare('SELECT shares FROM lp_positions WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?')
              .get(lp.assetId, Buffer.from(lp.keys.pub).toString('hex'), Buffer.from(lp.lpRho).toString('hex'))
            if (!row) break
            await lpRemove({ book, wallet, assetId: lp.assetId, keys: lp.keys, lpRho: lp.lpRho, shares: BigInt(row.shares), zapOut: chance(0.5) })
            break
          }
          case 'refundFlood': {
            if (markets.length === 0) break
            const assetId = biasedTarget ?? pick(markets)
            const { encodeOrderBody, unhex } = await import('../shared/ops-codec.js')
            const { keypair, signOp } = await import('../test/attack/helpers.mjs')
            for (let k = 0; k < 5; k++) {
              const keys = keypair()
              const opBytes = signOp(
                encodeOrderBody({
                  assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32),
                  maxPricePerUnit: 1n, refundTo: 'SIM-flood-refund',
                }),
                keys.priv,
              )
              const placed = await book.submitOrder(opBytes).catch(() => null)
              if (!placed) continue
              wallet.pay(book.orderStatus(placed.orderId).addressIndex, 1_000_000_000_000n)
            }
            wallet.mine(10)
            await book.settleOrders()
            break
          }
          case 'dust': {
            if (markets.length === 0) break
            const assetId = biasedTarget ?? pick(markets)
            const b = await buy({ book, wallet, assetId, atomic: 1_000n, refundTo: 'SIM-dust' }).catch(() => null)
            void b
            break
          }
          case 'daemonLie': {
            daemon = await fakeDaemon({
              get_fee_estimate: () => ({ fee: String(chance(0.5) ? FEE_PER_BYTE_MIN : FEE_PER_BYTE_MAX) }),
              get_block_count: () => ({ count: Math.max(1, wallet.blockHeight + (chance(0.5) ? -3 : 5)) + 1 }),
              get_block_header_by_height: ({ height }) => ({
                block_header: { hash: ((height % 251) + 1).toString(16).padStart(64, '0') },
              }),
              get_info: () => ({ nettype: 'fakechain' }),
            })
            const client = new DaemonClient({ url: daemon.url })
            book.daemon = client
            book.reorgWatch = new ReorgWatch(db, client)
            break
          }
          case 'daemonHeal': {
            await daemon?.close().catch(() => {})
            daemon = null
            book.daemon = new DaemonClient({ url: 'http://127.0.0.1:9/json_rpc', timeoutMs: 50 }) // dead: stale/null fallbacks
            book.reorgWatch = new ReorgWatch(db, book.daemon)
            break
          }
          case 'bind': {
            // A fresh key binds to one of the round's referrers, then buys.
            if (markets.length === 0) break
            const assetId = biasedTarget ?? pick(markets)
            if (book.market(assetId)?.frozen || book.market(assetId)?.status !== 'active') break
            const k = keypair()
            const ref = pick(referrers)
            await book.submitReferralBind(
              signOp(
                encodeReferralBindBody({ referredPk: k.pub, referrerPk: ref.pub, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(wallet.blockHeight + 50) }),
                k.priv,
              ),
            )
            const atomic = 500_000_000_000n + BigInt(Math.floor(rnd() * 30)) * 100_000_000_000n
            const r = await buy({ book, wallet, assetId, atomic, keys: k, refundTo: 'SIM-chaos-ref-refund' })
            if (r.units > 0n) notes.push({ assetId, keys: k, rho: r.rho, units: r.units })
            break
          }
          case 'refClaim': {
            const ref = pick(referrers)
            await soft(book.submitReferralClaim(
              signOp(
                encodeReferralClaimBody({ ownerPk: ref.pub, nonce: crypto.randomBytes(32), minProceeds: chance(0.5) ? 1n : 0n, notAfterHeight: BigInt(wallet.blockHeight + 50), payoutTo: `SIM-chaos-ref-${hex(ref.pub).slice(0, 6)}` }),
                ref.priv,
              ),
            ))
            break
          }
          case 'creatorMarket': {
            const creator = keypair()
            const splits = chance(0.5) ? { creator: 10_000 } : { creator: 5_000, rewards: 5_000 }
            const escrow = chance(0.3)
            const m = await makeMarket(
              { book, wallet },
              {
                fees: { totalBuyBps: 100 + Math.floor(rnd() * 401), splits },
                identity: { creator: { pubkey: hex(creator.pub) } },
                ...(escrow ? { modes: { settlement: 'escrow' }, escrow: { goalUnits: 200_000n, deadlineBlocks: 20 + Math.floor(rnd() * 40) } } : {}),
              },
            )
            markets.push(m.assetId)
            creatorMarkets.push({ assetId: m.assetId, holder: creator, past: [] })
            if (escrow) escrows.push(m.assetId)
            break
          }
          case 'creatorClaim': {
            if (creatorMarkets.length === 0) break
            const cm = pick(creatorMarkets)
            // The current holder, a former holder, or a stranger.
            const keys = chance(0.6) || cm.past.length === 0 ? cm.holder : chance(0.8) ? pick(cm.past) : keypair()
            await soft(book.submitCreatorClaim(
              signOp(
                encodeCreatorClaimBody({ assetId: unhex(cm.assetId), ownerPk: keys.pub, nonce: crypto.randomBytes(32), minProceeds: 1n, notAfterHeight: BigInt(wallet.blockHeight + 50), payoutTo: `SIM-chaos-cr-${hex(keys.pub).slice(0, 6)}` }),
                keys.priv,
              ),
            ))
            break
          }
          case 'handover': {
            if (creatorMarkets.length === 0) break
            const cm = pick(creatorMarkets)
            const to = keypair()
            const t = (code, keys, subject) =>
              book.submitCreatorTransfer(
                signOp(
                  encodeCreatorTransferBody(code, { assetId: unhex(cm.assetId), ownerPk: keys.pub, subject, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(wallet.blockHeight + 50) }),
                  keys.priv,
                ),
              )
            const o = await t(OPCODE.CREATOR_TRANSFER_OFFER, cm.holder, to.pub)
            if (chance(0.2)) {
              await t(OPCODE.CREATOR_TRANSFER_CANCEL, cm.holder, unhex(o.offerId))
              break
            }
            // Accept and cancel raced, sometimes.
            const race = chance(0.3)
            const results = await Promise.allSettled([
              t(OPCODE.CREATOR_TRANSFER_ACCEPT, to, unhex(o.offerId)),
              ...(race ? [t(OPCODE.CREATOR_TRANSFER_CANCEL, cm.holder, unhex(o.offerId))] : []),
            ])
            const cancelled = race && results[1].status === 'fulfilled'
            if (results[0].status === 'fulfilled' && !cancelled && chance(0.8)) {
              clock.t += book.creatorTransfers.delayMs + 1
              cm.past.push(cm.holder)
              cm.holder = to
            }
            break
          }
          case 'escrowMarket': {
            const m = await makeMarket({ book, wallet }, { modes: { settlement: 'escrow' }, escrow: { goalUnits: 200_000n, deadlineBlocks: 20 + Math.floor(rnd() * 40) } })
            markets.push(m.assetId)
            escrows.push(m.assetId)
            break
          }
          case 'escrowSettle': {
            if (escrows.length === 0) break
            wallet.mine(10 + Math.floor(rnd() * 60))
            await book.settleEscrow()
            break
          }
          case 'mempool': {
            // A 0-conf payment to a fresh order; dropped half the time.
            if (markets.length === 0) break
            const assetId = biasedTarget ?? pick(markets)
            const k = keypair()
            const amount = 500_000_000_000n + BigInt(Math.floor(rnd() * 40)) * 100_000_000_000n
            // The quote plus 5% (docs/slippage.md).
            const placed = await book.submitOrder(
              signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho: crypto.randomBytes(32), maxPricePerUnit: buyLimit(book, assetId, amount), refundTo: 'SIM-chaos-mp' }), k.priv),
            )
            const txid = wallet.pay(book.orderStatus(placed.orderId).addressIndex, amount, { mine: false })
            await book.settleOrders()
            await book.tick()
            if (chance(0.5)) wallet.dropMempool(txid)
            break
          }
          case 'payoutFault': {
            // The next wallet send is refused (locked funds) or sent with its
            // response lost; then something that sends.
            fault = chance(0.5) ? 'refuse' : 'lose'
            if (notes.length > 0 && chance(0.6)) {
              const n = notes.splice(Math.floor(rnd() * notes.length), 1)[0]
              await sell({ book, wallet, assetId: n.assetId, keys: n.keys, rho: n.rho, units: n.units, value: n.units }).catch((e) => {
                if (!(e?.status >= 400 && e?.status < 600)) throw e
              })
            } else {
              const ref = pick(referrers)
              await book
                .submitReferralClaim(
                  signOp(
                    encodeReferralClaimBody({ ownerPk: ref.pub, nonce: crypto.randomBytes(32), minProceeds: 1n, notAfterHeight: BigInt(wallet.blockHeight + 50), payoutTo: `SIM-chaos-ref-${hex(ref.pub).slice(0, 6)}` }),
                    ref.priv,
                  ),
                )
                .catch((e) => {
                  if (!(e?.status >= 400 && e?.status < 600)) throw e
                })
            }
            await book.tick()
            // An unused send fault may hit a refund created AFTER this tick's
            // resolve pass. Exercise the ordinary next recovery tick before
            // accepting new money. No persistent deficit/refusal is suppressed.
            // Characterization: chaos-payout-recovery.test.js; seed 20261022/115.
            if (db.prepare("SELECT 1 FROM payout_intents WHERE status IN ('sending', 'uncertain') LIMIT 1").get()) await book.tick()
            break
          }
          case 'pairLp': {
            if (pairIds.length === 0) break
            const { pairId, x, y } = pick(pairIds)
            if (book.market(x).frozen || book.market(y).frozen) break
            const k = keypair()
            const nx = await buy({ book, wallet, assetId: x, atomic: XMR / 10n + BigInt(Math.floor(rnd() * 10)) * (XMR / 10n), keys: k })
            const ny = await buy({ book, wallet, assetId: y, atomic: XMR / 10n + BigInt(Math.floor(rnd() * 10)) * (XMR / 10n), keys: k })
            const [na, nb] = x < y ? [nx, ny] : [ny, nx]
            const r = await pairLpAdd({ book, wallet }, { pairId, keys: k, noteA: na, noteB: nb, minShares: chance(0.1) ? 10n ** 18n : undefined })
            pairLps.push({ pairId, keys: k, lpRho: r.lpRho })
            break
          }
          case 'pairRoute': {
            if (pairCoins.length < 3) break
            const [a, b, c] = pairCoins
            const assets = pick([[a, b], [a, b, c], [c, b, a], [b, c], [b, a], [c, b]])
            const r = await pairRoute({ book, wallet }, {
              assets,
              atomic: XMR / 20n + BigInt(Math.floor(rnd() * 30)) * (XMR / 20n),
              // Sometimes a limit no route can meet: it must refund in full.
              // Otherwise the quote less 5% (the helper's default).
              minUnitsOut: chance(0.25) ? 10n ** 15n : undefined,
            })
            if (r.result?.status === 'filled') notes.push({ assetId: r.result.assetOut, keys: r.keys, rho: r.rho, units: r.result.unitsOut })
            break
          }
          case 'pairSwap': {
            const mine = notes.filter((n) => pairCoins.includes(n.assetId))
            if (mine.length === 0 || pairCoins.length < 3) break
            const n = mine[Math.floor(rnd() * mine.length)]
            const [a, b, c] = pairCoins
            const paths = { [a]: [[a, b], [a, b, c]], [b]: [[b, a], [b, c]], [c]: [[c, b], [c, b, a]] }
            const assets = pick(paths[n.assetId])
            notes.splice(notes.indexOf(n), 1)
            const r = await unitSwap({ book, wallet }, { keys: n.keys, note: n, assets, minUnitsOut: chance(0.1) ? 10n ** 15n : undefined }).catch((e) => {
              notes.push(n) // refused: the note is still the holder's
              throw e
            })
            notes.push(r.note)
            break
          }
          case 'pairLpRemove': {
            if (pairLps.length === 0) break
            const lp = pairLps[Math.floor(rnd() * pairLps.length)]
            const row = db.prepare('SELECT shares FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(hex(lp.keys.pub), hex(lp.lpRho))
            if (!row || BigInt(row.shares) === 0n) {
              pairLps.splice(pairLps.indexOf(lp), 1)
              break
            }
            const all = BigInt(row.shares)
            const shares = chance(0.5) ? all : 1n + (all * BigInt(Math.floor(rnd() * 90))) / 100n
            const r = await pairLpRemove({ book, wallet }, { pairId: lp.pairId, keys: lp.keys, lpRho: lp.lpRho, shares })
            const p = book.pairs.get(lp.pairId)
            if (r.unitsA > 0n) notes.push({ assetId: p.assetA, keys: lp.keys, rho: r.newRhoA, units: r.unitsA })
            if (r.unitsB > 0n) notes.push({ assetId: p.assetB, keys: lp.keys, rho: r.newRhoB, units: r.unitsB })
            break
          }
          case 'pairFreeze': {
            if (pairCoins.length === 0) break
            const id = pick(pairCoins)
            book.applyOpsAction({ action: book.market(id).frozen ? 'unfreeze' : 'freeze', assetId: id, reason: 'chaos' })
            break
          }
          case 'tick': {
            await book.tick()
            if (chance(0.3)) await Promise.allSettled([book.tick(), book.tick()]) // tick storm
            break
          }
          case 'mine': {
            wallet.mine(1 + Math.floor(rnd() * 6))
            break
          }
          case 'crash': {
            // The process dies; a new one opens the same DB with the chain's
            // memory (the sim wallet object stands in for the chain).
            sharedWallet = wallet
            const re = openBook()
            db = re.db
            book = re.book
            wallet = sharedWallet // the chain outlives the process
            await book.resolvePayouts()
            await book.tick()
            break
          }
        }
      })
    }
    // End-of-round: a final full pass plus a solvency read.
    await book.tick()
    const v = checkInvariants(db, { book, outbox: book.outbox, feeLock })
    if (v.length > 0) {
      const err = new Error(`end-of-round invariants: ${summarize(v)}`)
      err.violations = v
      err.opLog = log
      throw err
    }
    for (const o of log) {
      const s = (opStats[o.op] ??= { ran: 0, refused: 0, why: {} })
      s.ran++
      if (o.refused) {
        s.refused++
        const k = o.refused.slice(0, 50)
        s.why[k] = (s.why[k] ?? 0) + 1
      }
    }
    return { ok: true, markets: markets.length, ops: log.length }
  } finally {
    await daemon?.close().catch(() => {})
    for (const d of ctx.dbs) {
      try { d.close() } catch {}
    }
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

function writeFinding(roundNo, err) {
  const file = path.join(FINDINGS, `${Date.now()}-seed${SEED}-round${roundNo}.json`)
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        seed: SEED,
        round: roundNo,
        at: new Date().toISOString(),
        error: String(err.message ?? err),
        violations: err.violations ?? null,
        opLog: (err.opLog ?? []).map((o) => o.op),
        replay: `node tools/attack-loop.mjs --seed ${SEED} --rounds ${roundNo} --repro ${path.relative(process.cwd(), file)}`,
      },
      null,
      2,
    ),
  )
  return file
}

let failures = 0
let roundsRun = 0
/** Per op: how often it ran and how often the book refused it (and why). */
const opStats = {}
const STATS = args.includes('--stats')
const t0 = Date.now()

/**
 * Replay a seed with an op cap; true when round `targetRound` still fails.
 * Rounds 1..targetRound-1 run exactly as the original did (their failures
 * throw mid-round and consume the same RNG draws), so the target round's op
 * sequence is reproduced bit-for-bit from the seed alone.
 */
async function stillFails(seed, targetRound, opCap) {
  rnd = prng(seed)
  let targetFailed = false
  for (let r = 1; r <= targetRound; r++) {
    try {
      await round(r, { opCap })
    } catch {
      if (r === targetRound) targetFailed = true
      // Earlier-round failures reproduce the original RNG trajectory; keep going.
    }
  }
  return targetFailed
}

if (MINIMIZE) {
  const finding = JSON.parse(fs.readFileSync(MINIMIZE, 'utf8'))
  const seed = finding.seed
  const round = finding.round
  const ops = (finding.opLog ?? []).length
  console.log(`[attack-loop] minimizing finding: seed=${seed} round=${round} ops=${ops}`)
  if (round > 50) {
    console.log('[attack-loop] round too far in for cheap minimization; the finding is already round-minimal')
    process.exit(0)
  }
  let minimal = ops
  for (let cap = 1; cap < ops; cap++) {
    process.stdout.write(`[minimize] op-cap ${cap}...`)
    const fails = await stillFails(seed, round, cap)
    console.log(fails ? ' STILL FAILS' : ' clean')
    if (fails) {
      minimal = cap
      break
    }
  }
  console.log(`[attack-loop] smallest failing op prefix: ${minimal} of ${ops} ops (seed ${seed}, round ${round})`)
  process.exit(0)
}

console.log(`[attack-loop] seed=${SEED} rounds=${ROUNDS === Infinity ? 'forever' : ROUNDS} strategy=${STRATEGY} findings->${FINDINGS}`)
const DEADLINE = opt('minutes', null) === null ? Infinity : t0 + Number(opt('minutes')) * 60_000
for (let r = 1; r <= ROUNDS && Date.now() < DEADLINE; r++) {
  roundsRun = r
  try {
    const res = await round(r)
    if (r % 10 === 0) {
      console.log(`[attack-loop] round ${r} ok (${res.markets} markets, ${res.ops} ops) elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s failures=${failures}`)
    }
  } catch (err) {
    failures++
    const file = writeFinding(r, err)
    console.error(`[attack-loop] ROUND ${r} FAILED: ${err.message}`)
    console.error(`[attack-loop] seed saved -> ${file}`)
    if (REPRO) break
  }
}
console.log(`[attack-loop] done seed=${SEED} rounds=${roundsRun} failures=${failures} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`)
console.log(
  `[attack-loop] ops ${Object.entries(opStats)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, s]) => `${k}=${s.ran}${s.refused ? `(${s.refused} refused)` : ''}`)
    .join(' ')}`,
)
if (STATS) console.log(JSON.stringify(Object.fromEntries(Object.entries(opStats).map(([k, s]) => [k, s.why])), null, 1))
process.exit(failures > 0 ? 1 : 0)
