// The harness.
//
// This file owns one rule, and the value of everything in `sim/` depends on it:
//
//     THE SIMULATION NEVER COMPUTES A PRICE, A FEE, OR A BALANCE.
//
// It creates a real `Book` over a real `node:sqlite` database and a real
// `SimWallet`, signs real ops with real ed25519 keys, and pays real subaddresses
// with simulated Monero. Every monetary number that comes out of a run was
// produced by `server/`. If you ever find yourself reaching for a formula in
// here, import it from `server/curve.js` instead — a simulation that
// reimplements the engine measures nothing but its own consistency.
//
// What this file DOES decide: when an agent acts, how much it sends, and
// whether it walks away because trading got too expensive. Those are the model,
// and they are labelled as such in every report.

import crypto from 'node:crypto'
import { openDb } from '../../server/db.js'
import { Book } from '../../server/book.js'
import { BOOT_CONFIG, rulesFrom } from '../../server/rules.js'
import { SimWallet } from '../../server/wallet.js'
import {
  DEPOSIT_CONFIRMATIONS,
  FEES,
  MIN_BUY_ATOMIC,
  NETWORK,
  NETWORK_BYTE,
} from '../../server/config.js'
import { quoteBuy, quoteSell, spotPrice } from '../../server/curve.js'
import { TIERS } from '../../server/rewards.js'
import {
  encodeExitBody,
  encodeOrderBody,
  encodeReferralBindBody,
  hex,
  setNetworkByte,
  unhex,
} from '../../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../../server/ops.js'
import { ARCHETYPES, buildPopulation } from './agents.js'
import { makeRng } from './rng.js'
import { VirtualClock } from './clock.js'

setNetworkByte(NETWORK_BYTE)

const BLOCKS_PER_DAY = 720 // two-minute blocks

export class World {
  constructor(options = {}) {
    const {
      seed = 1,
      agents = 120,
      mix = {},
      ticks = 1_440,
      blocksPerTick = 5,
      market = {},
      fees = {},
      tiers = null,
      elasticity = {},
      referralShare = 0.5,
      sampleEvery = 20,
      label = 'run',
      // Every holder heads for the door from this tick onwards. This is the
      // bank run, and it is not a special code path in the engine: it is the
      // ordinary exit path, taken by everybody at once.
      panicFromTick = null,
    } = options

    this.options = options
    this.label = label
    this.seed = seed
    this.ticks = ticks
    this.blocksPerTick = blocksPerTick
    this.sampleEvery = sampleEvery
    this.marketConfig = market
    this.feeOverrides = fees
    this.tierOverrides = tiers
    this.referralShare = referralShare
    this.panicFromTick = panicFromTick
    /**
     * What the engine said the order would fill at when it was SENT, against
     * what it actually filled at three confirmations later. This is the price
     * of settlement latency, and it is the number that decides whether
     * per-order buyers are systematically worse off than instant ones.
     */
    this.slippage = []
    /**
     * Every round-trip cost the engine quoted when an agent was deciding. The
     * platform fee is only one part of this, and on a linear curve it is usually
     * the small part, so keeping the whole figure is what stops a fee result
     * being read as though the fee were the only thing a buyer pays.
     */
    this.costSamples = []
    /**
     * The marginal price either side of graduation.
     *
     * The average price of a fill is not the price of a unit: a fill that takes
     * the last hundred units off the curve averages below the curve's final
     * price, and the pool's first fill averages above its opening one. Comparing
     * those two averages therefore invents a jump that no buyer experienced.
     * `spotPrice()` is the engine's own answer to "what does the next single
     * unit cost", so the seam is measured with it, one tick either side.
     */
    this.seam = null
    this.previousSpotAtomic = 0n
    this.wasGraduated = false

    // The one behavioural assumption, stated as numbers so it can be swept.
    //
    //   toleranceBps  round-trip cost a buyer shrugs off entirely
    //   spreadBps     cost above tolerance at which every buyer has walked
    //
    // Cost itself is never assumed: it is quoted from the engine for the exact
    // size the agent intended to send.
    this.elasticity = {
      toleranceBps: 300n,
      spreadBps: 1_500n,
      ...Object.fromEntries(
        Object.entries(elasticity).map(([k, v]) => [k, BigInt(v)]),
      ),
    }

    this.rng = makeRng(seed)
    this.clock = new VirtualClock(Date.UTC(2025, 0, 1))
    this.population = buildPopulation({ count: agents, rng: this.rng, mix })

    this.tick = 0
    this.samples = []
    this.counters = {
      buysIntended: 0,
      buysAbandoned: 0,
      buysPlaced: 0,
      buysRefusedByBook: 0,
      ordersFilled: 0,
      ordersRefunded: 0,
      ordersRefundBlocked: 0,
      ordersExpired: 0,
      sellsAttempted: 0,
      sellsPaid: 0,
      sellsRefused: 0,
      solvencyBreaches: 0,
      walletBreaches: 0,
    }
    this.refusals = new Map()
    this.restore = []
  }

  // ---------------------------------------------------------------- setup

  #override() {
    // Sweeping a constant means changing the constant the ENGINE reads, not
    // passing a different number into a copy of the engine. `FEES` is a plain
    // object and `curve.js` reads it per call, so one assignment here is felt
    // everywhere the product would feel it.
    for (const [key, value] of Object.entries(this.feeOverrides)) {
      if (!(key in FEES)) throw new Error(`there is no fee called ${key}`)
      this.restore.push([FEES, key, FEES[key]])
      FEES[key] = BigInt(value)
    }
    if (this.tierOverrides) {
      for (const tier of TIERS) {
        if (this.tierOverrides[tier.name] === undefined) continue
        this.restore.push([tier, 'feeDiscountPct', tier.feeDiscountPct])
        tier.feeDiscountPct = BigInt(this.tierOverrides[tier.name])
      }
    }
  }

  #restore() {
    for (const [target, key, value] of this.restore.reverse()) target[key] = value
    this.restore = []
  }

  async open() {
    this.#override()
    this.clock.install()

    this.db = openDb(':memory:')
    this.wallet = new SimWallet()
    // The book enforces the ACTIVE signed rules (server/rules.js), not raw
    // config, so a swept fee must reach it as this book's rules too.
    this.book = new Book(this.db, this.wallet, null, null, {
      rulesOptions: {
        config: rulesFrom({
          ...BOOT_CONFIG,
          platformBps: FEES.buyBps,
          createFeeAtomic: FEES.createAtomic,
          exitFallbackAtomic: FEES.exitAtomic,
          exitFloorAtomic: FEES.exitFloorAtomic,
          exitCeilingAtomic: FEES.exitAtomic * 40n,
        }),
      },
    })

    // Prepared once. A statement re-prepared inside a tick loop is the one way
    // a simulation of a few thousand ticks becomes a simulation you never run.
    this.stmtNotes = this.db.prepare(
      'SELECT owner_pk, id, rho, units FROM notes WHERE asset_id = ? AND spent = 0',
    )

    const {
      name = 'Sim Coin',
      symbol = 'SIM',
      curve = {},
      modes = {},
      escrow = {},
      sealed = {},
      seedAtomic,
    } = this.marketConfig

    const created = await this.book.createMarket({
      name,
      symbol,
      curve,
      modes,
      escrow,
      sealed,
      seedAtomic,
    })
    this.assetId = created.assetId
    this.created = created

    this.wallet.pay(created.feeAddrIndex, created.dueAtomic)
    this.wallet.mine(DEPOSIT_CONFIRMATIONS)
    this.clock.advanceBlocks(DEPOSIT_CONFIRMATIONS)
    await this.book.tick()

    const market = this.book.market(this.assetId)
    if (market.status !== 'active') {
      throw new Error(`the market did not activate: status is ${market.status}`)
    }

    await this.#makeAgents()
    return this
  }

  async #makeAgents() {
    this.agents = []
    for (const spec of this.population) {
      const seed = new Uint8Array(
        crypto.createHash('sha256').update(`xmrpad-sim:${this.seed}:${spec.index}`).digest(),
      )
      const priv = privateKeyFromSeed(seed)
      const pub = rawPublicKey(crypto.createPublicKey(priv))
      this.agents.push({
        ...spec,
        priv,
        pub,
        pk: hex(pub),
        // Each agent owns one address. Everything the book ever pays them —
        // change, refunds, exit proceeds — lands here, and the wallet's own
        // send log is what we count. The simulation never adds up money itself.
        address: `SIM-${NETWORK}-agent-${spec.index}`,
        pending: new Map(), // orderId -> atomic sent
        notes: new Map(), // rho -> { units, spentAtomic, boughtTick }
        paidAtomic: 0n,
        lastBuyTick: -1,
        lastBuyDay: -1,
        peakSpotAtomic: 0n,
        fills: 0,
        exits: 0,
      })
    }

    // Referrals. A share of agents bind to a referrer, which is exactly how a
    // farmed referral graph looks: a handful of roots, everybody else beneath.
    const roots = this.agents.slice(0, Math.max(1, Math.floor(this.agents.length * 0.05)))
    for (const agent of this.agents) {
      if (roots.includes(agent)) continue
      if (this.rng() > this.referralShare) continue
      const referrer = roots[Math.floor(this.rng() * roots.length) % roots.length]
      try {
        // A signed REFERRAL_BIND by the agent's own key (server/referral.js),
        // recorded synchronously: setup runs before any agent has traded.
        const nonce = crypto.randomBytes(32)
        const notAfterHeight = BigInt(this.wallet.blockHeight + 100)
        const op = signOp(
          encodeReferralBindBody({ referredPk: agent.pub, referrerPk: referrer.pub, nonce, notAfterHeight }),
          agent.priv,
        )
        this.book.referrals.bind({
          referredPk: agent.pk,
          referrerPk: referrer.pk,
          nonce: hex(nonce),
          notAfterHeight,
          height: this.wallet.blockHeight,
          digest: crypto.createHash('sha256').update(op).digest('hex'),
          opHex: hex(op),
          hasTraded: this.book.keyHasTraded(agent.pk),
        })
      } catch {
        // A refused binding is the anti-farming rule doing its job.
      }
    }
  }

  // ---------------------------------------------------------------- run

  /**
   * Deliberately does NOT clean up. Measuring a finished run means quoting the
   * engine against the state it ended in, and a quote uses the swept fee
   * constants, so the overrides and the database have to outlive the loop.
   * `summarise()` reads, then `close()` puts the process back as it found it.
   */
  async run() {
    for (let i = 0; i < this.ticks; i++) await this.step()
    return this
  }

  close() {
    this.clock.restore()
    this.#restore()
    try {
      this.db?.close()
    } catch {
      // A closed database on the way out is not a result.
    }
  }

  async step() {
    this.tick++
    this.wallet.mine(this.blocksPerTick)
    this.clock.advanceBlocks(this.blocksPerTick)

    // The engine's own watcher pass: confirmations, sealed windows, escrow
    // outcomes, liability root. Nothing in the simulation duplicates it.
    await this.book.tick()

    const market = this.book.market(this.assetId)
    this.#reconcile(market)

    const held = this.#holdings()
    const spot = spotPrice(market)
    const rallyBps = this.#rallyBps(spot)
    const day = Math.floor((this.tick * this.blocksPerTick) / BLOCKS_PER_DAY)

    for (const agent of this.agents) {
      if (spot > agent.peakSpotAtomic) agent.peakSpotAtomic = spot
      const view = this.#view(agent, market, held, spot, rallyBps, day)
      const panicking = this.panicFromTick !== null && this.tick >= this.panicFromTick
      const intent = panicking
        ? view.notes.length > 0
          ? { kind: 'sell', note: view.notes[0] }
          : null
        : ARCHETYPES[agent.archetype].decide(view, agent.state, this.rng)
      if (!intent) continue
      if (intent.kind === 'buy') await this.#buy(agent, market, intent.atomic)
      else if (intent.kind === 'sell') await this.#sell(agent, intent.note)
    }

    if (!this.wasGraduated && market.graduated) {
      this.wasGraduated = true
      const after = spotPrice(this.book.market(this.assetId))
      this.seam = {
        tick: this.tick,
        beforeAtomic: this.previousSpotAtomic,
        afterAtomic: after,
        jumpBps:
          this.previousSpotAtomic > 0n
            ? ((after - this.previousSpotAtomic) * 10_000n) / this.previousSpotAtomic
            : null,
      }
    }
    this.previousSpotAtomic = spotPrice(this.book.market(this.assetId))

    if (this.tick % this.sampleEvery === 0 || this.tick === this.ticks) this.#sample()
  }

  // ---------------------------------------------------------------- views

  /** Every unspent note in the book, grouped by owner. One query per tick. */
  #holdings() {
    const byOwner = new Map()
    for (const row of this.stmtNotes.all(this.assetId)) {
      const list = byOwner.get(row.owner_pk) ?? []
      list.push({ id: row.id, rho: row.rho, units: BigInt(row.units) })
      byOwner.set(row.owner_pk, list)
    }
    return byOwner
  }

  #rallyBps(spot) {
    const back = this.samples.at(-1)
    if (!back || back.spotAtomic === 0n) return 0n
    return ((spot - back.spotAtomic) * 10_000n) / back.spotAtomic
  }

  #view(agent, market, held, spot, rallyBps, day) {
    const notes = (held.get(agent.pk) ?? []).map((n) => ({
      ...n,
      cost: agent.notes.get(n.rho)?.spentAtomic ?? 0n,
    }))
    const units = notes.reduce((sum, n) => sum + n.units, 0n)
    const costBasisAtomic = notes.reduce((sum, n) => sum + n.cost, 0n)

    // What the holdings are worth is asked of the engine, never estimated.
    let holdingsValueAtomic = 0n
    if (units > 0n) {
      try {
        const q = quoteSell(market, units)
        holdingsValueAtomic = q.payable ? q.payoutAtomic : 0n
      } catch {
        holdingsValueAtomic = 0n
      }
    }

    return {
      tick: this.tick,
      day,
      notes,
      spotAtomic: spot,
      rallyBps,
      peakSpotAtomic: agent.peakSpotAtomic,
      paidAtomic: agent.paidAtomic,
      costBasisAtomic,
      holdingsValueAtomic,
      lastBuyTick: agent.lastBuyTick,
      lastBuyDay: agent.lastBuyDay,
    }
  }

  // ---------------------------------------------------------------- actions

  /**
   * The abandonment rule. The COST is measured: the engine is asked what this
   * exact buy would fill at, and then what selling the resulting units straight
   * back would pay. The REACTION is the assumption, and it is linear between
   * two published numbers rather than hidden in a curve nobody can see.
   */
  #roundTripCostBps(market, atomic, buy) {
    try {
      if (!buy || buy.unitsOut <= 0n) return null
      const after = {
        ...market,
        sold: market.graduated ? market.sold : market.sold + buy.unitsOut,
        reserveAtomic: buy.nextReserveAtomic,
        poolUnits: market.graduated ? buy.nextReserveUnits : market.poolUnits,
      }
      const back = quoteSell(after, buy.unitsOut)
      const out = back.payable ? back.payoutAtomic : 0n
      if (buy.spentAtomic === 0n) return null
      return ((buy.spentAtomic - out) * 10_000n) / buy.spentAtomic
    } catch {
      return null
    }
  }

  async #buy(agent, market, atomic) {
    if (atomic < MIN_BUY_ATOMIC) return
    this.counters.buysIntended++

    // The quote the buyer would have been shown at the moment they decided.
    // It is a quote, not a promise — the UI says so — and keeping it is how the
    // cost of that honesty gets measured instead of asserted.
    let intended = null
    try {
      intended = quoteBuy(market, atomic)
    } catch {
      intended = null
    }

    const costBps = this.#roundTripCostBps(market, atomic, intended)
    if (costBps !== null) {
      this.costSamples.push(costBps)
      const over = costBps - this.elasticity.toleranceBps
      if (over > 0n) {
        const p = Number(over) / Number(this.elasticity.spreadBps)
        if (this.rng() < Math.min(1, p)) {
          this.counters.buysAbandoned++
          return
        }
      }
    }

    const rho = new Uint8Array(
      crypto.createHash('sha256')
        .update(`rho:${this.seed}:${agent.index}:${this.tick}:${agent.fills}`)
        .digest(),
    )
    let placed
    try {
      placed = await this.book.submitOrder(
        signOp(
          encodeOrderBody({
            assetId: unhex(this.assetId),
            buyerPk: agent.pub,
            rho,
            // Every order must carry a limit (docs/slippage.md). Simulated
            // agents accept any price, so they state the widest one openly.
            maxPricePerUnit: 2n ** 64n - 1n,
            refundTo: agent.address,
          }),
          agent.priv,
        ),
      )
    } catch (err) {
      this.counters.buysRefusedByBook++
      this.#note(`order refused: ${err.message}`)
      return
    }

    // Paying the subaddress is what places the order. The fill happens later,
    // when the watcher sees enough confirmations — which is precisely the
    // latency a per-order buyer actually lives with, so it is not shortcut.
    const order = this.book.orderStatus(placed.orderId)
    this.wallet.pay(order.addressIndex, atomic)
    agent.pending.set(placed.orderId, {
      atomic,
      rho: hex(rho),
      tick: this.tick,
      quotedUnits: intended?.unitsOut ?? null,
      quotedPricePerUnit:
        intended && intended.unitsOut > 0n ? intended.spentAtomic / intended.unitsOut : null,
    })
    agent.paidAtomic += atomic
    agent.lastBuyTick = this.tick
    agent.lastBuyDay = Math.floor((this.tick * this.blocksPerTick) / BLOCKS_PER_DAY)
    this.counters.buysPlaced++
  }

  async #sell(agent, note) {
    if (!note) return
    this.counters.sellsAttempted++
    const rhoBytes = unhex(note.rho)
    try {
      const exit = await this.book.submitExit(
        signOp(
          encodeExitBody({
            assetId: unhex(this.assetId),
            value: note.units,
            ownerPk: agent.pub,
            rho: rhoBytes,
            unitsToSell: note.units,
            // The smallest floor the book accepts: an agent takes any price.
            minProceeds: 1n,
            spendMarker: spendMarkerFor(rhoBytes, agent.pub),
            notAfterHeight: 0n,
            payoutTo: agent.address,
          }),
          agent.priv,
        ),
      )
      if (exit.status === 'paid') this.counters.sellsPaid++
      agent.exits++
      agent.notes.delete(note.rho)
    } catch (err) {
      this.counters.sellsRefused++
      this.#note(`exit refused: ${err.message}`)
    }
  }

  /** Bring agent bookkeeping back in line with what the book actually did. */
  #reconcile() {
    for (const agent of this.agents) {
      for (const [orderId, sent] of [...agent.pending]) {
        const order = this.book.orderStatus(orderId)
        if (order.status === 'awaiting_payment' || order.status === 'bid_locked') continue
        agent.pending.delete(orderId)
        if (order.status === 'filled') {
          this.counters.ordersFilled++
          agent.fills++
          if (sent.quotedPricePerUnit && order.unitsFilled > 0n) {
            const actual = order.spentAtomic / order.unitsFilled
            this.slippage.push({
              tick: this.tick,
              waitedTicks: this.tick - sent.tick,
              quotedPricePerUnit: sent.quotedPricePerUnit,
              filledPricePerUnit: actual,
              bps: ((actual - sent.quotedPricePerUnit) * 10_000n) / sent.quotedPricePerUnit,
              quotedUnits: sent.quotedUnits,
              filledUnits: order.unitsFilled,
              atomic: sent.atomic,
            })
          }
          agent.notes.set(order.rho, {
            units: order.unitsFilled,
            spentAtomic: order.spentAtomic,
            boughtTick: sent.tick,
          })
        } else if (order.status === 'refunded') this.counters.ordersRefunded++
        else if (order.status === 'refund_blocked') this.counters.ordersRefundBlocked++
        else if (order.status === 'expired') this.counters.ordersExpired++
      }
    }
  }

  #note(reason) {
    const key = reason.slice(0, 120)
    this.refusals.set(key, (this.refusals.get(key) ?? 0) + 1)
  }

  // ---------------------------------------------------------------- sampling

  #sample() {
    const market = this.book.market(this.assetId)
    const solvency = this.book.solvency(this.assetId)
    if (!solvency.solvent) this.counters.solvencyBreaches++

    // The wallet must always hold at least what the book says it owes. This is
    // the same check `/api/solvency` publishes, run against a wallet that has
    // actually moved money, every sample, for the whole run.
    const walletBalance = [...this.wallet.incoming.values()]
      .flat()
      .reduce((sum, t) => sum + t.amount, 0n) -
      this.wallet.sent.reduce((sum, t) => sum + t.amount, 0n)
    if (walletBalance < solvency.walletShouldHoldAtLeastAtomic) this.counters.walletBreaches++

    this.samples.push({
      tick: this.tick,
      height: this.wallet.blockHeight,
      spotAtomic: spotPrice(market),
      sold: market.sold,
      reserveAtomic: market.reserveAtomic,
      escrowAtomic: market.escrowAtomic,
      feesAtomic: market.feesAtomic,
      residueAtomic: market.residueAtomic,
      graduated: market.graduated,
      outstandingUnits: solvency.outstandingUnits,
      collectiveExitAtomic: solvency.collectiveExitAtomic,
      shortfallAtomic: solvency.shortfallAtomic,
      walletBalanceAtomic: walletBalance,
      walletShouldHoldAtomic: solvency.walletShouldHoldAtLeastAtomic,
    })
  }

  /** Money the wallet actually sent to an agent. The book's own record. */
  receivedBy(agent) {
    return this.wallet.sent
      .filter((s) => s.address === agent.address)
      .reduce((sum, s) => sum + s.amount, 0n)
  }
}
