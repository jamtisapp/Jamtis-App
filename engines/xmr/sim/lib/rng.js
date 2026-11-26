// Seeded randomness, so every result in this directory can be reproduced by
// quoting its seed. Nothing here touches money: the RNG chooses WHEN an agent
// acts and HOW MUCH it sends, and the engine decides everything that follows.
//
// mulberry32 is used rather than Math.random because a measurement nobody can
// re-run is an anecdote.

export function makeRng(seed) {
  let a = seed >>> 0
  return function rng() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const uniform = (rng, lo, hi) => lo + rng() * (hi - lo)

export const chance = (rng, p) => rng() < p

export const pick = (rng, list) => list[Math.floor(rng() * list.length) % list.length]

/**
 * A buy size drawn log-uniformly between two XMR amounts, returned in atomic
 * units. Log-uniform because real order books are not flat: there are many more
 * 0.01 XMR buyers than 1 XMR buyers, and a linear draw would invent whales.
 */
export function sizeAtomic(rng, minXmr, maxXmr) {
  const lo = Math.log(minXmr)
  const hi = Math.log(maxXmr)
  const xmr = Math.exp(uniform(rng, lo, hi))
  // Float only ever touches the DRAW. It is converted to an integer number of
  // atomic units here and never appears again.
  return BigInt(Math.round(xmr * 1e12))
}

/** Deterministic 32-byte seed for agent n of run `seed`. */
export async function keySeed(seed, n) {
  const { createHash } = await import('node:crypto')
  return new Uint8Array(createHash('sha256').update(`xmrpad-sim:${seed}:${n}`).digest())
}
