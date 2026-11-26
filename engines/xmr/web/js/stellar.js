// "Stellar class": a one-word read of a project's last 24 hours, in the
// galaxy's own words. Computed only from this book's trades (/api/pressure),
// never invented: no trades means "Protostar", not a guess.

export const CLASSES = {
  protostar: { name: 'Protostar', hint: 'No trades in the last 24 hours yet.' },
  supernova: { name: 'Supernova', hint: 'Up 50% or more in 24 hours, with more buying than selling.' },
  ignition: { name: 'Ignition', hint: 'Up 10% or more in 24 hours.' },
  accreting: { name: 'Accreting', hint: 'More XMR bought than sold in 24 hours.' },
  mainSequence: { name: 'Main sequence', hint: 'Steady: price within 5% over 24 hours.' },
  cooling: { name: 'Cooling', hint: 'Down 5% to 20% in 24 hours.' },
  collapsing: { name: 'Collapsing', hint: 'Down 20% or more in 24 hours.' },
}

/** p: the /api/pressure response for the 24h window. */
export function stellarClass(p) {
  const trades = Number(p?.buys ?? 0) + Number(p?.sells ?? 0)
  if (!p || trades === 0) return CLASSES.protostar
  const change = p.changeBps === null || p.changeBps === undefined ? 0 : Number(p.changeBps)
  const buyHeavy = BigInt(p.buyVolumeAtomic ?? 0) > BigInt(p.sellVolumeAtomic ?? 0)
  if (change >= 5000 && buyHeavy) return CLASSES.supernova
  if (change >= 1000) return CLASSES.ignition
  if (change <= -2000) return CLASSES.collapsing
  if (change <= -500) return CLASSES.cooling
  if (buyHeavy && change > 0) return CLASSES.accreting
  return CLASSES.mainSequence
}
