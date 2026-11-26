/* status.html: renders /api/status (server/status.mjs), /api/fees/status and the
 * PumpSwap pool from /api/pad/stats. Every value shown comes from one of those reads;
 * a failed read renders its reason, never a placeholder number. */
import { el } from './app.js';
import { t, tNodes, ago, number } from './i18n.js';

const solscan = (addr, kind = 'account') => `https://solscan.io/${kind}/${addr}`;
const short = (a) => a.slice(0, 4) + '…' + a.slice(-4);
const link = (addr, kind) => el('a', { href: solscan(addr, kind), target: '_blank', rel: 'noopener noreferrer' }, el('code', {}, short(addr)), ' ', t('status.open'));
const pct = (bps) => number(bps / 100, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%';

async function getJson(path) {
  const r = await fetch(path, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

function kv(rows) {
  const dl = el('dl', { class: 'lg-kv' });
  for (const [k, v, sub] of rows) dl.append(el('div', {}, el('dt', {}, k), el('dd', { class: 'num-cell' }, v, sub ? el('small', {}, sub) : null)));
  return dl;
}
function fail(host, reason) {
  host.replaceChildren(el('div', { class: 'lg-fail' }, el('p', { style: 'margin:0' }, t('status.fail')), el('code', {}, String(reason || 'unknown'))));
}
const src = (text) => el('p', { class: 'lg-src' }, text);
const block = (name) => document.querySelector(`[data-block="${name}"]`);
const ok = (yes, text) => el('span', { class: 'st-flag ' + (yes ? 'st-flag--ok' : 'st-flag--warn') }, text);

function renderToken(s, pad) {
  const host = block('token');
  if (!s.padToken) return fail(host, s.errors.padToken);
  const p = s.padToken;
  const none = (v, yesText) => (v === null ? [ok(true, t('status.none')), yesText] : [ok(false, t('status.v.present', { key: short(v) })), null]);
  const [mintV, mintS] = none(p.mintAuthority, t('status.v.mintAuthNone'));
  const [frzV, frzS] = none(p.freezeAuthority, t('status.v.freezeAuthNone'));
  const metaFixed = p.metadataUpdateAuthority === null && p.metadataPointerAuthority === null;
  const pool = (pad?.pools || []).find((x) => x.dex === 'pumpswap');
  const rows = [
    [t('status.k.mint'), link(p.mint, 'token'), p.name + ' · $' + p.symbol],
    [t('status.k.tokenProgram'), 'Token-2022', p.tokenProgram],
    [t('status.k.mintAuth'), mintV, mintS],
    [t('status.k.freezeAuth'), frzV, frzS],
    [t('status.k.metaAuth'), ok(metaFixed, metaFixed ? t('status.revoked') : t('status.v.present', { key: short(p.metadataUpdateAuthority || p.metadataPointerAuthority || '?') })), metaFixed ? t('status.v.metaAuthNone') : null],
    [t('status.k.supply'), number(Number(p.supply) / 10 ** p.decimals, { maximumFractionDigits: 0 }), t('status.v.supplyNote')],
  ];
  if (s.curve) rows.push([t('status.k.curve'), link(s.curve.address), s.curve.complete ? t('status.v.graduated') : t('status.v.notGraduated')]);
  if (pool) rows.push([t('status.k.pool'), link(pool.address), t('status.v.poolNote')]);
  host.replaceChildren(kv(rows), src('getAccountInfo (jsonParsed) on the mint · getAccountInfo on the bonding curve · pool list from /api/pad/stats'));
}

function renderProgram(s) {
  const host = block('program');
  if (!s.program) return fail(host, s.errors.program);
  const g = s.program;
  const authNote = g.upgradeAuthority === null ? t('status.v.upgradeNone') : g.authorityIsTreasuryVault ? t('status.v.upgradeIsVault') : t('status.v.upgradeOther');
  const rows = [
    [t('status.k.programId'), link(g.id), 'ProgramData ' + short(g.programData)],
    [t('status.k.upgradeAuth'), g.upgradeAuthority ? link(g.upgradeAuthority) : ok(true, t('status.none')), authNote],
    [t('status.k.lastDeploy'), number(g.lastDeploySlot)],
  ];
  const c = s.config;
  if (c) {
    rows.push(
      [t('status.k.admin'), link(c.admin), c.admin === s.multisig?.vault ? t('status.v.adminIsVault') : null],
      [t('status.k.split'), t('status.v.split', { deployer: pct(c.splitBps.deployer), liquidity: pct(c.splitBps.liquidity), buyback: pct(c.splitBps.buyback), platform: pct(c.splitBps.platform) })],
      [t('status.k.pending'), c.pending ? t('status.v.pending', { when: new Date(c.pending.effectiveAt).toLocaleString() }) : t('status.v.pendingNone')],
      [t('status.k.wallets'), el('span', {}, ...tNodes('status.v.wallets', { liquidity: link(c.wallets.liquidity), buyback: link(c.wallets.buyback), platform: link(c.wallets.platform) }))],
    );
  }
  host.replaceChildren(...[kv(rows), c ? null : el('div', { class: 'lg-fail' }, t('status.fail'), ' ', el('code', {}, s.errors.config || ''))].filter(Boolean), src('getAccountInfo on the program, its ProgramData account and the config PDA ' + (c ? short(c.address) : '')));
}

function renderMultisig(s) {
  const host = block('multisig');
  if (!s.multisig) return fail(host, s.errors.multisig);
  const m = s.multisig;
  const rows = [
    [t('status.k.multisig'), link(m.address), 'Squads v4'],
    [t('status.k.vault'), link(m.vault)],
    [t('status.k.threshold'), t('status.v.threshold', { threshold: m.threshold, members: m.members.length })],
    [t('status.k.timelock'), m.timeLockSeconds === 0 ? ok(false, t('status.v.timelock0')) : t('status.v.timelock', { hours: number(m.timeLockSeconds / 3600, { maximumFractionDigits: 1 }) })],
    [t('status.k.configAuth'), m.configAuthority ? ok(false, t('status.v.configAuthSet', { key: short(m.configAuthority) })) : ok(true, t('status.v.configAuthNone'))],
    [t('status.k.members'), el('span', { class: 'st-list' }, ...m.members.map((x) => link(x.key)))],
  ];
  host.replaceChildren(kv(rows), src('getAccountInfo on the Squads multisig account, decoded against the Squads v4 layout'));
}

function renderCoins(s) {
  const host = block('coins');
  if (!s.coins) return fail(host, s.errors.coins);
  const rows = [[t('status.k.coinCount'), number(s.coins.length), s.coins.length ? null : t('status.v.coinsNone')]];
  for (const c of s.coins) rows.push([el('a', { href: 'coin.html?mint=' + encodeURIComponent(c.mint) }, el('code', {}, short(c.mint))), link(c.mint, 'token'), 'record ' + short(c.record)]);
  host.replaceChildren(kv(rows), src('getProgramAccounts on the fee splitter: every account except the config is one coin record'));
}

/* Who is paid $MONEROCHAN's creator fee. Two reads: pump.fun's creator on the bonding
   curve (/api/status) and whether a fee-sharing config exists (/api/fees/status). Today
   there is none, so the fee goes to the launch wallet and the page says exactly that. */
function renderFeeShare(f, err, s) {
  const host = block('feeshare');
  const creator = s?.curve?.creator;
  if (!f && !creator) return fail(host, err);
  const rows = [];
  if (f?.sharing) {
    rows.push([t('status.k.sharing'), ok(true, t('status.v.sharingOk')), link(f.treasury)]);
    rows.push([t('status.k.sharingAdmin'), f.adminRevoked ? ok(true, t('status.v.sharingLocked')) : ok(false, t('status.v.sharingOpen'))]);
  } else if (f) {
    rows.push([t('status.k.sharing'), ok(false, t('status.v.toLauncher'))]);
  }
  if (creator) rows.push([t('status.k.creator'), link(creator), t('status.v.creatorNote')]);
  const kids = [kv(rows)];
  if (!f) kids.push(el('div', { class: 'lg-fail' }, t('status.fail'), ' ', el('code', {}, String(err || ''))));
  kids.push(el('p', {}, t('status.v.sharingNote')), src('pump.fun bonding curve creator (bytes 49-80) via /api/status · fee-sharing config via /api/fees/status'));
  host.replaceChildren(...kids);
}

/* Volume through every pad coin plus $MONEROCHAN (server/pad-volume.mjs), never price. */
function renderVolume(pad, err) {
  const host = block('volume');
  if (!pad) return fail(host, err);
  const all = pad.padVolumeAllTime, day = pad.padVolume24h;
  if (!all && !day) {
    host.replaceChildren(el('p', {}, pad.padVolumePending ? t('status.v.volPending') : t('status.fail')));
    if (pad.padVolumePending) setTimeout(() => fetch('/api/pad/stats').then((r) => r.json()).then((p) => renderVolume(p)).catch(() => {}), 20000);
    return;
  }
  const usdText = (n) => number(n, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const rows = [];
  if (all) rows.push([t('status.k.volAll'), usdText(all.usd), t('status.v.volAllNote', { coins: all.coins, pools: all.poolsRead, date: all.since ? new Date(all.since).toLocaleDateString() : '—' })]);
  if (all?.partial) rows.push(['', ok(false, t('status.v.volPartial', { read: all.poolsRead, seen: all.poolsSeen }))]);
  if (day) rows.push([t('status.k.vol24'), usdText(day.usd), t('status.v.trades24', { trades: number(day.trades) })]);
  host.replaceChildren(kv(rows), src(all?.source || day?.source || ''));
}

function renderTrust(s) {
  const fill = (key, text) => { const n = document.querySelector(`[data-trust="${key}"]`); if (n) n.textContent = text; };
  const m = s.multisig;
  if (m) {
    const lock = m.timeLockSeconds === 0 ? t('status.t.lock0') : t('status.v.timelock', { hours: number(m.timeLockSeconds / 3600, { maximumFractionDigits: 1 }) });
    fill('upgrade', t('status.t.upgrade.body', { threshold: m.threshold, members: m.members.length, timelock: lock }));
  }
}

async function boot() {
  const read = document.querySelector('[data-read]');
  const [st, fees, pad] = await Promise.allSettled([getJson('/api/status'), getJson('/api/fees/status'), getJson('/api/pad/stats')]);
  if (st.status !== 'fulfilled') {
    read.replaceChildren(el('span', { class: 'badge badge--dead' }, t('status.read.partial')), el('span', {}, t('status.read.down')));
    for (const b of ['token', 'program', 'multisig', 'coins']) fail(block(b), st.reason?.message);
  } else {
    const s = st.value;
    const failed = Object.keys(s.errors || {}).length;
    read.replaceChildren(
      el('span', { class: 'badge ' + (failed ? 'badge--dead' : 'badge--live') }, failed ? t('status.read.partial') : t('status.read.ok')),
      el('b', {}, t('status.read.at', { ago: ago(new Date(s.at)) })),
      el('span', {}, failed ? t('status.read.partialNote', { n: failed }) : t('status.read.okNote')),
    );
    renderToken(s, pad.status === 'fulfilled' ? pad.value : null);
    renderProgram(s);
    renderMultisig(s);
    renderCoins(s);
    renderTrust(s);
  }
  renderFeeShare(fees.status === 'fulfilled' ? fees.value : null, fees.reason?.message, st.status === 'fulfilled' ? st.value : null);
  renderVolume(pad.status === 'fulfilled' ? pad.value : null, pad.reason?.message);
}

boot();
