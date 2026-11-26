// The agents.
//
// This is the ONLY part of the simulation that is a model rather than a
// measurement, and it is kept in one file so that boundary is impossible to
// lose track of. Everything an agent does is expressed as an intent:
//
//     { kind: 'buy',  atomic }      send this much XMR to a fresh order
//     { kind: 'sell', note }        exit this note
//     null                          do nothing this tick
//
// The world turns an intent into a REAL signed op against the REAL book. No
// agent knows what a price is, what a fee is, or how a curve works; it can only
// ask the engine for a quote. So every number in a result comes from the
// engine, and only the DECISION to trade comes from here.
//
// Each archetype states the belief it encodes, because a belief written down is
// a belief that can be argued with.

import { chance, sizeAtomic, uniform } from './rng.js'

const XMR = 1_000_000_000_000n

/** Percentage move of the agent's holdings against what it paid, in bps. */
const unrealisedBps = (view) => {
  if (view.paidAtomic === 0n || view.holdingsValueAtomic === 0n) return 0n
  return ((view.holdingsValueAtomic - view.costBasisAtomic) * 10_000n) / (view.costBasisAtomic || 1n)
}

/** Drawdown from the best spot price this agent has seen, in bps. */
const drawdownBps = (view) => {
  if (view.peakSpotAtomic === 0n) return 0n
  return ((view.peakSpotAtomic - view.spotAtomic) * 10_000n) / view.peakSpotAtomic
}

export const ARCHETYPES = {
  /**
   * Small, frequent, price-insensitive-ish buys. The bulk of any launch, and
   * the population whose behaviour the platform fee is actually charged to.
   */
  retail: {
    share: 0.45,
    make: (rng) => ({
      buyRate: uniform(rng, 0.01, 0.04),
      sellRate: uniform(rng, 0.01, 0.03),
      takeProfitBps: BigInt(Math.round(uniform(rng, 2_000, 6_000))),
      stopLossBps: BigInt(Math.round(uniform(rng, 3_000, 6_000))),
      minXmr: 0.005,
      maxXmr: 0.3,
    }),
    decide(view, s, rng) {
      const move = unrealisedBps(view)
      if (view.notes.length > 0 && chance(rng, s.sellRate)) {
        if (move >= s.takeProfitBps || move <= -s.stopLossBps) {
          return { kind: 'sell', note: view.notes[0] }
        }
      }
      if (chance(rng, s.buyRate)) {
        return { kind: 'buy', atomic: sizeAtomic(rng, s.minXmr, s.maxXmr) }
      }
      return null
    },
  },

  /**
   * Few, large, patient. A whale matters because a linear curve gives it a
   * worse average price than everyone who came before, and because its exit is
   * the largest single draw the reserve ever has to cover.
   */
  whale: {
    share: 0.05,
    make: (rng) => ({
      buyRate: uniform(rng, 0.002, 0.008),
      patienceTicks: Math.round(uniform(rng, 200, 900)),
      takeProfitBps: BigInt(Math.round(uniform(rng, 4_000, 12_000))),
      minXmr: 0.4,
      maxXmr: 3,
    }),
    decide(view, s, rng) {
      if (view.notes.length > 0) {
        const aged = view.tick - view.lastBuyTick > s.patienceTicks
        if (aged || unrealisedBps(view) >= s.takeProfitBps) {
          return { kind: 'sell', note: view.notes[0] }
        }
      }
      if (chance(rng, s.buyRate)) {
        return { kind: 'buy', atomic: sizeAtomic(rng, s.minXmr, s.maxXmr) }
      }
      return null
    },
  },

  /**
   * Buys in the opening minutes and leaves on the first move. This is the
   * archetype sealed-bid windows exist to neutralise, so its profit relative to
   * retail is the measurement that says whether they work.
   */
  sniper: {
    share: 0.1,
    make: (rng) => ({
      windowTicks: Math.round(uniform(rng, 5, 40)),
      buyRate: uniform(rng, 0.3, 0.8),
      exitBps: BigInt(Math.round(uniform(rng, 500, 2_500))),
      holdTicks: Math.round(uniform(rng, 10, 80)),
      minXmr: 0.05,
      maxXmr: 0.8,
    }),
    decide(view, s, rng) {
      if (view.notes.length > 0) {
        const held = view.tick - view.lastBuyTick
        if (unrealisedBps(view) >= s.exitBps || held > s.holdTicks) {
          return { kind: 'sell', note: view.notes[0] }
        }
        return null
      }
      if (view.tick <= s.windowTicks && chance(rng, s.buyRate)) {
        return { kind: 'buy', atomic: sizeAtomic(rng, s.minXmr, s.maxXmr) }
      }
      return null
    },
  },

  /**
   * Round-trips constantly and cares about nothing except cost. The fee canary:
   * if a fee change alters behaviour anywhere, it alters it here first.
   */
  flipper: {
    share: 0.15,
    make: (rng) => ({
      buyRate: uniform(rng, 0.05, 0.2),
      holdTicks: Math.round(uniform(rng, 2, 20)),
      minXmr: 0.01,
      maxXmr: 0.25,
    }),
    decide(view, s, rng) {
      if (view.notes.length > 0) {
        if (view.tick - view.lastBuyTick >= s.holdTicks) {
          return { kind: 'sell', note: view.notes[0] }
        }
        return null
      }
      if (chance(rng, s.buyRate)) {
        return { kind: 'buy', atomic: sizeAtomic(rng, s.minXmr, s.maxXmr) }
      }
      return null
    },
  },

  /**
   * Plays the reward system rather than the market: one buy a day to hold a
   * streak, a referral chain underneath, and no interest in price. Exists to
   * price the discount schedule, which is revenue we choose to give away.
   */
  farmer: {
    share: 0.1,
    make: (rng) => ({
      buysPerDay: 1,
      minXmr: 0.001,
      maxXmr: 0.02,
      dumpAfterDays: Math.round(uniform(rng, 5, 25)),
    }),
    decide(view, s, rng) {
      if (view.day >= s.dumpAfterDays && view.notes.length > 0) {
        return { kind: 'sell', note: view.notes[0] }
      }
      if (view.day > view.lastBuyDay) {
        return { kind: 'buy', atomic: sizeAtomic(rng, s.minXmr, s.maxXmr) }
      }
      return null
    },
  },

  /**
   * Buys into strength and sells into weakness. Supplies the reflexivity a
   * static demand model lacks: without it, no run ever produces a bank run.
   */
  momentum: {
    share: 0.1,
    make: (rng) => ({
      buyRate: uniform(rng, 0.05, 0.2),
      rallyBps: BigInt(Math.round(uniform(rng, 300, 1_500))),
      panicBps: BigInt(Math.round(uniform(rng, 1_000, 3_000))),
      minXmr: 0.01,
      maxXmr: 0.5,
    }),
    decide(view, s, rng) {
      if (view.notes.length > 0 && drawdownBps(view) >= s.panicBps) {
        return { kind: 'sell', note: view.notes[0] }
      }
      if (view.rallyBps >= s.rallyBps && chance(rng, s.buyRate)) {
        return { kind: 'buy', atomic: sizeAtomic(rng, s.minXmr, s.maxXmr) }
      }
      return null
    },
  },

  /**
   * Buys once and never sells. Measures how much of the reserve is structurally
   * locked, which is the number that decides whether a float is needed.
   */
  holder: {
    share: 0.05,
    make: (rng) => ({
      minXmr: 0.02,
      maxXmr: 0.6,
      enterByTick: Math.round(uniform(rng, 10, 400)),
    }),
    decide(view, s, rng) {
      if (view.notes.length === 0 && view.tick >= s.enterByTick && chance(rng, 0.2)) {
        return { kind: 'buy', atomic: sizeAtomic(rng, s.minXmr, s.maxXmr) }
      }
      return null
    },
  },
}

/**
 * Build a population. `mix` overrides the default shares, so an experiment can
 * ask "what does a launch made entirely of snipers look like" without inventing
 * a new agent type.
 */
export function buildPopulation({ count, rng, mix = {} }) {
  const shares = Object.fromEntries(
    Object.entries(ARCHETYPES).map(([name, a]) => [name, mix[name] ?? a.share]),
  )
  const total = Object.values(shares).reduce((s, v) => s + v, 0)
  const roster = []
  for (const [name, share] of Object.entries(shares)) {
    const n = Math.round((share / total) * count)
    for (let i = 0; i < n; i++) roster.push(name)
  }
  while (roster.length < count) roster.push('retail')
  return roster.slice(0, count).map((name, i) => ({
    index: i,
    archetype: name,
    state: ARCHETYPES[name].make(rng),
  }))
}

export const MIN_SENSIBLE_BUY = XMR / 1_000n
