// Launchpad attribution rules. Pure, so the server and the tests share them.
// A pad key is `pump`, `launchlab:<slug>`, `dbc:<slug>`, `<slug>` for other launchpads, or `other`.

export const slug = (s) => String(s || '').toLowerCase().replace(/\.(fun|xyz|io|com)$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);

// Display names for keys whose label is not taken from the chain.
const LABELS = {
  pump: 'pump.fun', jamtis: 'jamtis', other: 'Other DEX',
  'launchlab:other': 'LaunchLab (other)', 'dbc:other': 'Meteora DBC (other)',
  'launchlab:bonk': 'bonk.fun', 'dbc:believe': 'Believe', 'dbc:bags': 'Bags', 'dbc:jup-studio': 'Jupiter Studio',
  'launchlab:stonkfun': 'StonkFun', 'launchlab:grainpad': 'Grainpad',
  moonshot: 'Moonshot', boop: 'Boop', heaven: 'Heaven', moonit: 'Moonit',
};
export function padLabel(key, fallback) { return LABELS[key] || fallback || key; }

// Jupiter Tokens v2 `launchpad` strings that are themselves a named platform.
const JUP_NAMED = {
  'pump.fun': 'pump', 'letsbonk.fun': 'launchlab:bonk', 'bonk.fun': 'launchlab:bonk', 'believe': 'dbc:believe', 'bags.fun': 'dbc:bags',
  // StonkFun is a LaunchLab platform (its PlatformConfig 6BwHHD… names itself "StonkFun"), so it shares that key.
  'jup-studio': 'dbc:jup-studio', 'moonshot': 'moonshot', 'boop.fun': 'boop', 'boop': 'boop', 'stonkfun': 'launchlab:stonkfun', 'heaven': 'heaven', 'moonit': 'moonit',
};

/**
 * @param {{mint:string, hasCurve?:boolean, launchlabPool?:boolean, launchlabPlatform?:string|null, jupLaunchpad?:string|null,
 *   jupPartner?:string|null, jupPlatformName?:string|null, dexIds?:string[]}} c
 * @returns {{key:string, label:string, source:string, confidence:'high'|'medium'|'low'}}
 */
export function padOf(c) {
  const out = (key, source, confidence, label) => ({ key, label: padLabel(key, label), source, confidence });
  if (c.hasCurve) return out('pump', 'chain:pump-curve', 'high');
  if (c.launchlabPool) {
    const name = c.launchlabPlatform;
    if (name) { const k = /bonk/i.test(name) ? 'launchlab:bonk' : 'launchlab:' + slug(name); return out(k, 'chain:launchlab-platform', 'high', name); }
    return out('launchlab:other', 'chain:launchlab', 'high');
  }
  const jl = String(c.jupLaunchpad || '').toLowerCase();
  if (jl) {
    if (JUP_NAMED[jl]) return out(JUP_NAMED[jl], 'jupiter', 'medium');
    if (jl === 'raydium-launchlab') {
      const name = c.jupPlatformName;
      if (name) { const k = /bonk/i.test(name) ? 'launchlab:bonk' : 'launchlab:' + slug(name); return out(k, 'jupiter+chain:launchlab-platform', 'medium', name); }
      return out('launchlab:other', 'jupiter', 'medium');
    }
    if (jl === 'met-dbc' || jl === 'meteora-dbc') return out('dbc:other', 'jupiter', 'medium');
    const k = slug(jl);
    if (k) return out(k, 'jupiter', 'medium', c.jupLaunchpad);
  }
  const ids = (c.dexIds || []).map((d) => String(d).toLowerCase());
  if (ids.some((d) => d === 'pump-fun' || d === 'pump.fun' || d === 'pumpfun')) return out('pump', 'dex_id', 'medium');
  if (ids.includes('raydium-launchlab')) return out('launchlab:other', 'dex_id', 'medium');
  if (ids.includes('meteora-dbc')) return out('dbc:other', 'dex_id', 'medium');
  if (ids.includes('stonkfun')) return out('launchlab:stonkfun', 'dex_id', 'medium');
  for (const d of ids) if (['moonshot', 'boop', 'heaven', 'moonit'].includes(d)) return out(d, 'dex_id', 'medium');
  if (/pump$/.test(c.mint)) return out('pump', 'suffix', 'low');
  if (/bonk$/.test(c.mint)) return out('launchlab:bonk', 'suffix', 'low');
  return out('other', 'none', 'low');
}
