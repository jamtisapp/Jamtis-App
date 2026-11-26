/* The Monero resources directory.
 *
 * data/resources.json is a crawl of the monerica.com directory plus a link
 * probe of every site in it: 1,451 entries, 18 categories, and for each one a
 * verdict from the last probe. Nothing here is generated or ranked by us.
 */

const FIELDS = ["n", "d", "c", "sc", "w", "o"];

let data = null;

export async function load(onProgress) {
  if (data) return data;
  onProgress?.("Fetching the directory");
  const res = await fetch("data/resources.json");
  if (!res.ok) throw new Error("directory " + res.status);
  onProgress?.("Indexing");
  data = await res.json();
  data.items.forEach((i) => { i._hay = FIELDS.map((f) => i[f] || "").join(" ").toLowerCase(); });
  return data;
}

export const byName = (a, b) => a.n.localeCompare(b.n);
export const byRecent = (a, b) => (b.at || 0) - (a.at || 0);

export function filter(items, { q = "", cat = "", kyc = "", only = "" } = {}) {
  const needle = q.trim().toLowerCase();
  return items.filter((i) => {
    if (cat && i.c !== cat) return false;
    if (kyc === "none" && i.k) return false;
    if (kyc === "stated" && !i.k) return false;
    if (kyc === "onion" && !i.o) return false;
    if (only === "down" && i.up !== false) return false;
    if (only === "up" && i.up !== true) return false;
    if (needle && !i._hay.includes(needle)) return false;
    return true;
  });
}

/** Simple ordered token match so "shield wallet" ranks the shield wallets first
 *  rather than returning every entry that mentions either word. */
export function rank(items, q) {
  const tokens = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return items;
  const scored = [];
  for (const i of items) {
    let score = 0;
    let all = true;
    for (const t of tokens) {
      const inName = i.n.toLowerCase().includes(t);
      const inCat = (i.c + " " + i.sc).toLowerCase().includes(t);
      const inDesc = (i.d || "").toLowerCase().includes(t);
      if (!inName && !inCat && !inDesc) { all = false; break; }
      score += inName ? 10 : inCat ? 5 : 1;
    }
    if (all) scored.push([i, score]);
  }
  scored.sort((a, b) => b[1] - a[1] || a[0].n.localeCompare(b[0].n));
  return scored.map((s) => s[0]);
}

export function counts(items) {
  const map = new Map();
  for (const i of items) map.set(i.c, (map.get(i.c) || 0) + 1);
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

export function shortKyc(k) {
  if (!k) return "No KYC stated";
  if (/^(No|Not Required|None)/i.test(k)) return k;
  if (/Required/i.test(k) && !/Not/i.test(k)) return k;
  return k;
}

export function probeAge(at) {
  if (!at) return "never checked";
  const days = Math.floor((Date.now() - at) / 86400000);
  if (days <= 0) return "checked today";
  if (days === 1) return "checked yesterday";
  return "checked " + days + "d ago";
}
