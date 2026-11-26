/* The Solana terminal's rules, shared by the server (server/trenches.mjs), the
 * page (js/trenches.js) and the tests (test/trenches.test.mjs). Pure: no DOM,
 * no network. Money amounts are BigInt base units. */

export const WXMR_DECIMALS = 12;
export const DAY_MS = 86_400_000;
export const CLOSE_BPS = 5_000;
/** pump.fun's tokens for sale on a curve (793.1M of 1B, 6 decimals). Progress = sold / this. */
export const CURVE_SALE_UNITS = 793_100_000_000_000n;

/** Slippage, in basis points. Far below the 15% some terminals default to. */
export const SLIP = Object.freeze({ MIN: 50, DEFAULT: 200, WARN_ABOVE: 500, MAX: 1000 });
/** Price impact (percent) that needs an explicit "I understand", and the hard stop. */
export const IMPACT = Object.freeze({ WARN: 5, BLOCK: 15 });
export const DEFAULT_PRESETS = Object.freeze(['0.01', '0.025', '0.05', '0.1']);
export const DEFAULT_CONFIRM_ABOVE = '0.05';
export const MAX_QUICK_UNITS = 10n ** 12n; // 1 wXMR

/* One number style, the same as the Monero side (xmrpad trenches-core.js):
 * unit always printed, digits shrink as numbers grow, K/M/B, tiny prices as
 * 0.0₆126 (six zeros, then 126). Nothing is cut with "…"; missing is "—". */
const SUB = '₀₁₂₃₄₅₆₇₈₉';
const trim = (s) => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);
export function fmtNum(v) {
  if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
  const n = Number(v), a = Math.abs(n), sign = n < 0 ? '−' : '';
  if (a === 0) return '0';
  if (a >= 1e9) return `${sign}${trim((a / 1e9).toFixed(2))}B`;
  if (a >= 1e6) return `${sign}${trim((a / 1e6).toFixed(2))}M`;
  if (a >= 1e4) return `${sign}${trim((a / 1e3).toFixed(1))}K`;
  if (a >= 1000) return `${sign}${Math.round(a).toLocaleString('en-US')}`;
  if (a >= 100) return `${sign}${a.toFixed(0)}`;
  if (a >= 10) return `${sign}${trim(a.toFixed(1))}`;
  if (a >= 1) return `${sign}${trim(a.toFixed(2))}`;
  if (a >= 0.001) return `${sign}${trim(a.toPrecision(3))}`;
  let zeros = Math.ceil(-Math.log10(a)) - 1;
  let r = Math.round(a * 10 ** (zeros + 3));
  if (r >= 1000) { zeros -= 1; r = Math.round(r / 10); }
  return `${sign}0.0${[...String(zeros)].map((d) => SUB[d]).join('')}${String(r).replace(/0+$/, '') || '1'}`;
}
/** "$12.3K", "$0.0₅412"; "—" when unknown. */
export const fmtUsd = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : `${Number(v) < 0 ? '−' : ''}$${fmtNum(Math.abs(Number(v)))}`);
/** A change already in percent: "+12.3%", "−4%", "0%", "—". */
export function fmtPct(p) {
  if (p === null || p === undefined || !Number.isFinite(Number(p))) return '—';
  const n = Number(p), a = Math.abs(n);
  if (n === 0) return '0%';
  const s = a >= 100 ? a.toFixed(0) : a >= 10 ? trim(a.toFixed(1)) : trim(a.toFixed(2));
  return `${n > 0 ? '+' : '−'}${s}%`;
}
export function fmtDate(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}

export function clampSlippage(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n)) return SLIP.DEFAULT;
  return Math.min(SLIP.MAX, Math.max(SLIP.MIN, Math.round(n)));
}

/** "0.025" wXMR -> base units. Plain-words error for anything else. */
export function parseWxmr(input) {
  const raw = String(input ?? '').trim();
  const m = /^(\d{1,6})?(?:\.(\d{1,12}))?$/.exec(raw);
  if (!raw || !m || (m[1] === undefined && m[2] === undefined)) throw new Error('Type an amount in wXMR, like 0.025.');
  const v = BigInt(m[1] ?? '0') * 10n ** 12n + BigInt((m[2] ?? '').padEnd(12, '0'));
  if (v <= 0n) throw new Error('The amount must be more than 0.');
  return v;
}
export function formatUnits(v, decimals = WXMR_DECIMALS, digits = 6) {
  const n = BigInt(v ?? 0), base = 10n ** BigInt(decimals);
  const frac = (n % base).toString().padStart(decimals, '0').slice(0, digits).replace(/0+$/, '');
  return frac ? `${n / base}.${frac}` : `${n / base}`;
}
export function sanitizePresets(list) {
  if (!Array.isArray(list) || list.length !== 4) return [...DEFAULT_PRESETS];
  try {
    return list.map((v) => {
      const a = parseWxmr(v);
      if (a > MAX_QUICK_UNITS) throw new Error('cap');
      return formatUnits(a, 12, 12);
    });
  } catch {
    return [...DEFAULT_PRESETS];
  }
}

/** A pump.fun bonding-curve account: real token and quote reserves, and whether it completed. */
export function parseCurve(data) {
  if (!data || data.length < 49) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const realToken = view.getBigUint64(24, true);
  const realQuote = view.getBigUint64(32, true);
  const complete = data[48] === 1;
  const sold = realToken >= CURVE_SALE_UNITS ? 0n : CURVE_SALE_UNITS - realToken;
  const progressBps = complete ? 10_000 : Number((sold * 10_000n) / CURVE_SALE_UNITS);
  return { realToken, realQuote, complete, progressBps };
}

/** Coins into New / Close to the pool / Graduated (24h). Newest, closest, latest first. */
export function columns(coins, now = Date.now()) {
  const out = { fresh: [], close: [], graduated: [] };
  for (const c of coins ?? []) {
    if (c.stage === 'pool') {
      if (c.graduatedAt != null && now - c.graduatedAt <= DAY_MS) out.graduated.push(c);
      continue;
    }
    if ((c.progressBps ?? 0) >= CLOSE_BPS) out.close.push(c);
    else out.fresh.push(c);
  }
  out.fresh.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  out.close.sort((a, b) => (b.progressBps ?? 0) - (a.progressBps ?? 0));
  out.graduated.sort((a, b) => (b.graduatedAt ?? 0) - (a.graduatedAt ?? 0));
  return out;
}

/**
 * The rug-risk read for one coin: each check is good / warn / bad / unknown,
 * with the measured value and where it came from. Nothing is guessed: a
 * missing figure is 'unknown', never 'good'.
 */
export function risk(c) {
  const pct = (v) => (v == null ? null : Number(v));
  const level = (v, warn, bad) => (v == null ? 'unknown' : v >= bad ? 'bad' : v >= warn ? 'warn' : 'good');
  const dev = pct(c.devPct), top10 = pct(c.top10Pct), liq = pct(c.liqUsd);
  const checks = [
    { key: 'dev', label: 'Dev holds', value: dev == null ? 'unknown' : `${dev.toFixed(1)}%`, level: level(dev, 5, 20) },
    { key: 'top10', label: 'Top 10 hold', value: top10 == null ? 'unknown' : `${top10.toFixed(0)}%`, level: level(top10, 30, 50) },
    { key: 'liq', label: 'Liquidity', value: liq == null ? 'unknown' : `$${liq >= 1000 ? (liq / 1000).toFixed(1) + 'K' : liq.toFixed(0)}`, level: liq == null ? 'unknown' : liq < 1000 ? 'bad' : liq < 5000 ? 'warn' : 'good' },
    { key: 'mint', label: 'Mint authority', value: c.mintAuthorityDisabled == null ? 'unknown' : c.mintAuthorityDisabled ? 'revoked' : 'ACTIVE', level: c.mintAuthorityDisabled == null ? 'unknown' : c.mintAuthorityDisabled ? 'good' : 'bad' },
    { key: 'freeze', label: 'Freeze authority', value: c.freezeAuthorityDisabled == null ? 'unknown' : c.freezeAuthorityDisabled ? 'revoked' : 'ACTIVE', level: c.freezeAuthorityDisabled == null ? 'unknown' : c.freezeAuthorityDisabled ? 'good' : 'bad' },
    c.stage === 'curve'
      ? { key: 'lp', label: 'Liquidity pool', value: 'none yet: the curve holds it', level: 'good' }
      : { key: 'lp', label: 'LP tokens', value: 'lock or burn not checked here', level: 'unknown' },
  ];
  const worst = checks.some((x) => x.level === 'bad') ? 'bad' : checks.some((x) => x.level === 'warn') ? 'warn' : 'good';
  return { checks, worst };
}

/**
 * Before the wallet is asked to sign: may this quick buy go ahead, and does it
 * need the review first? `quote` is what the server built (Jupiter), after the
 * client checked it matches the request.
 */
export function buyGate({ amount, confirmAbove = parseWxmr(DEFAULT_CONFIRM_ABOVE), slippageBps, priceImpactPct = null, riskWorst = 'good', crash = null }) {
  const a = BigInt(amount);
  if (a <= 0n) return { ok: false, reason: 'Pick an amount above 0.' };
  if (a > MAX_QUICK_UNITS) return { ok: false, reason: 'Quick buys stop at 1 wXMR. Use the coin page for a bigger buy.' };
  const s = Number(slippageBps);
  if (!Number.isInteger(s) || s < SLIP.MIN || s > SLIP.MAX) return { ok: false, reason: `Slippage must be between ${SLIP.MIN / 100}% and ${SLIP.MAX / 100}%.` };
  const impact = priceImpactPct == null ? null : Number(priceImpactPct);
  if (impact != null && impact >= IMPACT.BLOCK) return { ok: false, reason: `This buy would move the price by ${impact.toFixed(1)}%. That is too much for a quick buy; try a smaller amount.` };
  const reasons = [];
  if (a > BigInt(confirmAbove)) reasons.push('amount');
  if (s > SLIP.WARN_ABOVE) reasons.push('slippage');
  if (impact != null && impact >= IMPACT.WARN) reasons.push('impact');
  if (riskWorst === 'bad') reasons.push('risk');
  if (crash) reasons.push('crash');
  return { ok: true, review: reasons.length > 0, reasons, ack: s > SLIP.WARN_ABOVE || (impact != null && impact >= IMPACT.WARN) || Boolean(crash) };
}

/* ---------------------------------------------------------------- crashed state
 * Same rule as the Monero side: 50% below the highest market cap of the last
 * 15 minutes is "crashed", 90% is "severe". Where our own snapshots do not
 * reach back yet, DexScreener's 5-minute and 1-hour price change stand in. A
 * graduated pool with under $100 of liquidity is "drained". The state adds a
 * review before buying; it never blocks a sale (we do not sell from here). */
export const CRASH = Object.freeze({ WINDOW_MS: 15 * 60_000, DROP_PCT: 50, SEVERE_PCT: 90, DRAINED_USD: 100 });

export function solCrash({ history = [], mcUsd = null, m5 = null, h1 = null, stage = 'curve', liqUsd = null, now = Date.now() }) {
  const level = (pct) => (pct >= CRASH.SEVERE_PCT ? 'severe' : 'crashed');
  if (stage === 'pool' && liqUsd != null && liqUsd < CRASH.DRAINED_USD && (mcUsd ?? 0) > 0) return { dropPct: null, minutes: null, level: 'severe', label: 'Pool drained', source: 'DexScreener liquidity' };
  let peak = null;
  for (const p of history) if (p.mc != null && now - p.at <= CRASH.WINDOW_MS && (!peak || p.mc > peak.mc)) peak = p;
  if (peak && mcUsd != null && peak.mc > 0 && mcUsd < peak.mc) {
    const dropPct = ((peak.mc - mcUsd) / peak.mc) * 100;
    if (dropPct >= CRASH.DROP_PCT) {
      const minutes = Math.max(1, Math.round((now - peak.at) / 60_000));
      return { dropPct, minutes, level: level(dropPct), label: `Fell ${Math.floor(dropPct)}% in ${minutes} min`, source: 'our market-cap snapshots' };
    }
  }
  for (const [chg, minutes] of [[m5, 5], [h1, 60]]) {
    if (chg != null && -chg >= CRASH.DROP_PCT) return { dropPct: -chg, minutes, level: level(-chg), label: `Fell ${Math.floor(-chg)}% in ${minutes} min`, source: 'DexScreener price change' };
  }
  return null;
}

/* ---------------------------------------------------------------- columns amounts, filters, watchlist, alerts */
export function columnAmount(prefs, col) {
  const i = prefs?.colSel?.[col];
  return prefs.presets[Number.isInteger(i) && i >= 0 && i < 4 ? i : prefs.sel ?? 0];
}
export const FILTER_FIELDS = Object.freeze({ minLiqUsd: [0, 1e9], maxTop10: [0, 100], maxDevPct: [0, 100], maxAgeMin: [0, 525_600], minHolders: [0, 1e9] });
export function cleanFilter(f) {
  const out = {};
  for (const [k, [lo, hi]] of Object.entries(FILTER_FIELDS)) {
    const v = Number(f?.[k]);
    if (f?.[k] !== undefined && f?.[k] !== '' && f?.[k] !== null && Number.isFinite(v)) out[k] = Math.min(hi, Math.max(lo, v));
  }
  for (const k of ['hasSocials', 'hideCrashed', 'hideReused', 'hideRisky']) if (f?.[k] === true) out[k] = true;
  if (typeof f?.name === 'string') out.name = f.name.replace(/[^\w .-]/g, '').slice(0, 24);
  return out;
}
export function passesFilter(c, f, now = Date.now()) {
  if (!f) return true;
  if (f.minLiqUsd !== undefined && (c.liqUsd ?? 0) < f.minLiqUsd) return false;
  if (f.maxTop10 !== undefined && c.top10Pct != null && c.top10Pct > f.maxTop10) return false;
  if (f.maxDevPct !== undefined && c.devPct != null && c.devPct > f.maxDevPct) return false;
  if (f.maxAgeMin !== undefined && c.createdAt && (now - c.createdAt) / 60_000 > f.maxAgeMin) return false;
  if (f.minHolders !== undefined && (c.holders ?? 0) < f.minHolders) return false;
  if (f.hasSocials && !Object.keys(c.links ?? {}).length) return false;
  if (f.hideCrashed && c.crash) return false;
  if (f.hideReused && c.reuse) return false;
  if (f.hideRisky && risk(c).worst === 'bad') return false;
  return true;
}
const b64 = { enc: (s) => (typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64')), dec: (s) => (typeof atob === 'function' ? atob(s) : Buffer.from(s, 'base64').toString('binary')) };
export const encodeFilter = (f) => b64.enc(JSON.stringify(cleanFilter(f))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function decodeFilter(s) {
  try { return cleanFilter(JSON.parse(b64.dec(String(s).replace(/-/g, '+').replace(/_/g, '/')))); } catch { return null; }
}
export const sanitizeIds = (list, max = 50) => (Array.isArray(list) ? [...new Set(list.filter((x) => typeof x === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x)))].slice(0, max) : []);
/** Alerts fire on a crossing only. Price levels in USD. */
export function fireAlerts(rules, prev, next) {
  const out = [];
  for (const r of rules ?? []) {
    const a = prev?.get(r.id), b = next?.get(r.id);
    if (!a || !b) continue;
    const sym = `$${b.symbol}`;
    if (r.kind === 'close' && (a.progressBps ?? 0) < 8_000 && (b.progressBps ?? 0) >= 8_000 && b.stage === 'curve') out.push({ id: r.id, kind: r.kind, text: `${sym} has sold 80% of its curve.` });
    if (r.kind === 'graduated' && a.stage === 'curve' && b.stage === 'pool') out.push({ id: r.id, kind: r.kind, text: `${sym} graduated to a pool.` });
    if (r.kind === 'above' && (a.priceUsd ?? 0) < r.level && (b.priceUsd ?? 0) >= r.level) out.push({ id: r.id, kind: r.kind, text: `${sym} is above ${fmtUsd(r.level)}.` });
    if (r.kind === 'below' && (a.priceUsd ?? Infinity) > r.level && (b.priceUsd ?? Infinity) <= r.level) out.push({ id: r.id, kind: r.kind, text: `${sym} is below ${fmtUsd(r.level)}.` });
    if (r.kind === 'crash' && !a.crash && b.crash) out.push({ id: r.id, kind: r.kind, text: `${sym}: ${b.crash.label}.` });
  }
  return out;
}
/** "Top 10 45% → 12%" (first sight → now). */
export const thenNow = (label, then, now) => `${label} ${then == null ? '?' : fmtNum(then)}% → ${now == null ? '?' : fmtNum(now)}%`;

/** Same keys as the Monero side, so one habit works on both. */
export function keyAction(e) {
  if (!e || e.ctrlKey || e.metaKey || e.altKey) return null;
  const tag = String(e.targetTag ?? '').toUpperCase();
  const typing = e.editable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (e.key === 'Escape') return { type: 'escape' };
  if (typing) return null;
  const map = { '/': { type: 'search' }, '?': { type: 'help' }, b: { type: 'buy' }, o: { type: 'open' }, r: { type: 'risk' },
    j: { type: 'move', dy: 1 }, ArrowDown: { type: 'move', dy: 1 }, k: { type: 'move', dy: -1 }, ArrowUp: { type: 'move', dy: -1 },
    h: { type: 'column', dx: -1 }, ArrowLeft: { type: 'column', dx: -1 }, l: { type: 'column', dx: 1 }, ArrowRight: { type: 'column', dx: 1 } };
  if (/^[1-4]$/.test(e.key)) return { type: 'preset', index: Number(e.key) - 1 };
  return map[e.key] ?? null;
}

export function matches(c, q) {
  const s = String(q ?? '').trim().toLowerCase().replace(/^\$/, '');
  if (!s) return true;
  return [c.symbol, c.name, c.mint].some((v) => String(v ?? '').toLowerCase().includes(s));
}

export function age(ms, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - Number(ms)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function moonPath(progress, r = 10) {
  const p = Math.min(1, Math.max(0, Number(progress) || 0));
  if (p <= 0.001) return '';
  if (p >= 0.999) return `M0,${-r}A${r},${r} 0 1 1 0,${r}A${r},${r} 0 1 1 0,${-r}Z`;
  const rx = Math.abs(1 - 2 * p) * r;
  return `M0,${-r}A${r},${r} 0 0 1 0,${r}A${rx.toFixed(3)},${r} 0 0 ${p < 0.5 ? 0 : 1} 0,${-r}Z`;
}
