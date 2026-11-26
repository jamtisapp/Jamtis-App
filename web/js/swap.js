// Swap: jamtis's own card over the swap aggregator (engines/sol/server/swap,
// docs/SWAP-BACKEND.md). We ask every configured provider for a price, show the
// one that pays the most after every fee, and name the provider in text (never
// a logo): who runs it, whether it holds the funds, its KYC rating. You send
// from your own wallet to the deposit address shown; jamtis never holds coins.
// When no keyed provider serves a route (XMR needs ChangeNOW or Trocador keys),
// ChangeNOW's own widget is offered as a fallback, clearly marked as theirs.

import { t } from './i18n.js';
import { renderSVG } from '../vendor/uqr.js';

const ASSETS = [
  ['BTC', 'Bitcoin', 'Bitcoin', 35], ['SOL', 'Solana', 'Solana', 268], ['USDC', 'USD Coin', 'Solana', 212], ['ZEC', 'Zcash', 'Zcash', 44],
  ['NEAR', 'NEAR', 'NEAR', 160], ['XMR', 'Monero', 'Monero', 22], ['ETH', 'Ether', 'Ethereum', 232], ['LTC', 'Litecoin', 'Litecoin', 205],
].map(([id, name, net, hue]) => ({ id, name, net, hue }));
const A = Object.fromEntries(ASSETS.map((a) => [a.id, a]));
const STEPS = ['waiting', 'confirming', 'exchanging', 'sending', 'finished'];
const ENDS = new Set(['finished', 'refunded', 'failed', 'expired']);
const REFRESH = 10_000;
const RECENT = 'jamtis.swap.orders';
const CN = 'https://changenow.io/embeds/exchange-widget/v2/widget.html';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const tx = (k, vars, fb) => { const s = t(k, vars); return s === k ? (fb ?? k) : s; };
/** Decimal string trimmed to `max` fraction digits, no float rounding. */
const trim = (v, max = 8) => { const [w, f = ''] = String(v ?? '').split('.'); const g = f.slice(0, max).replace(/0+$/, ''); return g ? `${w}.${g}` : w; };
const pct = (bps) => (bps === null || bps === undefined ? null : `${(bps / 100).toFixed(2)}%`);
const glyph = (id) => `<span class="sw2-g" style="--h:${A[id].hue}" aria-hidden="true">${esc(id === 'USDC' ? '$' : id[0])}</span>`;
const recent = () => { try { const v = JSON.parse(localStorage.getItem(RECENT) || '[]'); return Array.isArray(v) ? v.filter((x) => x && /^[A-Za-z0-9_-]{16}$/.test(x.id)).slice(0, 5) : []; } catch { return []; } };
const remember = (o) => { try { localStorage.setItem(RECENT, JSON.stringify([{ id: o.id, from: o.from, to: o.to }, ...recent().filter((x) => x.id !== o.id)].slice(0, 5))); } catch {} };

async function api(path, body, signal) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal } : { signal });
  let j = null;
  try { j = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(j?.error || `HTTP ${r.status}`), { status: r.status, data: j });
  return j;
}

export function mountSwap(host, { toast = () => {} } = {}) {
  if (!host || host.dataset.mounted) return null;
  host.dataset.mounted = '1';
  const st = { from: 'SOL', to: 'XMR', amount: '1', mode: 'best', provider: '', fixed: false, providers: [], quote: null, err: null, busy: false, order: null, timer: 0, stimer: 0, ctl: null, fallback: false, linkId: null, picker: null };

  host.innerHTML = `
  <section class="surface sw2" aria-labelledby="sw2-h">
    <div class="sw2-top">
      <h2 class="eyebrow" id="sw2-h">${esc(tx('sw2.h', null, 'Swap'))}</h2>
      <div class="seg sw2-mode" role="group" aria-label="${esc(tx('sw2.modeL', null, 'Route choice'))}">
        <button type="button" data-mode="best">${esc(tx('sw2.best', null, 'Best rate'))}</button><button type="button" data-mode="onchain">${esc(tx('sw2.onchain', null, 'On-chain only'))}</button><button type="button" data-mode="provider">${esc(tx('sw2.pick', null, 'Pick provider'))}</button>
      </div>
      <label class="vh" for="sw2-prov">${esc(tx('sw2.provL', null, 'Provider'))}</label><select id="sw2-prov" class="inp sw2-prov" hidden></select>
      <div class="seg sw2-rate" role="group" aria-label="${esc(tx('sw2.rateL', null, 'Rate type'))}">
        <button type="button" data-fixed="0">${esc(tx('sw2.float', null, 'Floating'))}</button><button type="button" data-fixed="1">${esc(tx('sw2.fixed', null, 'Fixed'))}</button>
      </div>
    </div>
    <div class="sw2-leg">
      <label for="sw2-amt" class="sw2-lab">${esc(tx('sw2.send', null, 'You send'))}</label>
      <div class="sw2-row"><input id="sw2-amt" class="sw2-amt n" inputmode="decimal" autocomplete="off" spellcheck="false" value="1"><button type="button" class="sw2-asset" data-side="from" aria-haspopup="listbox" aria-expanded="false"></button></div>
    </div>
    <button type="button" class="sw2-flip" aria-label="${esc(tx('sw2.flip', null, 'Swap direction'))}"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M8 4v14M4 14l4 4 4-4M16 20V6M12 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
    <div class="sw2-leg">
      <span class="sw2-lab" id="sw2-recl">${esc(tx('sw2.recv', null, 'You receive'))}</span>
      <div class="sw2-row"><output class="sw2-out n" id="sw2-out" aria-labelledby="sw2-recl" aria-live="polite">—</output><button type="button" class="sw2-asset" data-side="to" aria-haspopup="listbox" aria-expanded="false"></button></div>
    </div>
    <div class="sw2-picker" role="listbox" hidden></div>
    <div class="sw2-q" aria-live="polite"></div>
  </section>
  <aside class="sw2-side">
    <div class="surface sw2-send"></div>
    <form class="surface sw2-check">
      <label class="eyebrow" for="sw2-cid">${esc(tx('sw2.check', null, 'Check a swap'))}</label>
      <div class="sx-in"><input class="inp" id="sw2-cid" placeholder="${esc(tx('sw2.idPh', null, 'jamtis swap ID'))}" autocomplete="off" spellcheck="false"><button class="btn ghost" type="submit">${esc(tx('sw2.open', null, 'Show status'))}</button></div>
      <div class="sw2-recent"></div>
    </form>
    <p class="note sx-foot">${esc(tx('sw2.foot', null, 'Unlinked on public chains, not anonymous. Providers see your swap; jamtis sends them your addresses only when you create it.'))} <a class="lnk" href="docs.html#swap">${esc(tx('sw.read', null, 'Read how Swap works'))}</a></p>
  </aside>`;

  const $ = (s) => host.querySelector(s);
  const amt = $('#sw2-amt'), out = $('#sw2-out'), qbox = $('.sw2-q'), send = $('.sw2-send'), picker = $('.sw2-picker'), prov = $('#sw2-prov');

  function paintTop() {
    for (const b of host.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === st.mode));
    for (const b of host.querySelectorAll('[data-fixed]')) { b.setAttribute('aria-pressed', String((b.dataset.fixed === '1') === st.fixed)); b.disabled = st.mode === 'onchain'; }
    prov.hidden = st.mode !== 'provider';
    for (const b of host.querySelectorAll('.sw2-asset')) {
      const id = st[b.dataset.side];
      b.innerHTML = `${glyph(id)}<span class="sw2-tk">${esc(id)}<small>${esc(A[id].net)}</small></span><svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;
      b.setAttribute('aria-label', tx('sw2.assetL', { side: b.dataset.side === 'from' ? tx('sw2.send', null, 'You send') : tx('sw2.recv', null, 'You receive'), a: `${id} (${A[id].net})` }, `${id} (${A[id].net})`));
    }
  }

  function paintProviders() {
    const opts = st.providers.map((p) => `<option value="${esc(p.id)}"${p.available ? '' : ' disabled'}>${esc(p.name)}${p.available ? (p.custody ? '' : ` · ${tx('sw2.onchainS', null, 'on-chain')}`) : ` · ${tx('sw2.unavail', null, 'not set up')}`}</option>`);
    prov.innerHTML = opts.join('');
    if (!st.provider || !st.providers.some((p) => p.id === st.provider && p.available)) st.provider = st.providers.find((p) => p.available)?.id || '';
    prov.value = st.provider;
  }

  function openPicker(btn) {
    const side = btn.dataset.side;
    if (st.picker === side) return closePicker();
    st.picker = side;
    for (const b of host.querySelectorAll('.sw2-asset')) b.setAttribute('aria-expanded', String(b === btn));
    picker.setAttribute('aria-label', side === 'from' ? tx('sw2.send', null, 'You send') : tx('sw2.recv', null, 'You receive'));
    picker.innerHTML = ASSETS.map((a) => `<button type="button" role="option" data-a="${a.id}" aria-selected="${a.id === st[side]}">${glyph(a.id)}<span class="sw2-tk">${a.id}<small>${esc(a.net)}</small></span></button>`).join('');
    picker.style.top = `${btn.offsetTop + btn.offsetHeight + 6}px`;
    picker.hidden = false;
    picker.querySelector('[aria-selected="true"]')?.focus();
  }
  function closePicker(focus) {
    if (!st.picker) return;
    const btn = host.querySelector(`.sw2-asset[data-side="${st.picker}"]`);
    st.picker = null; picker.hidden = true;
    for (const b of host.querySelectorAll('.sw2-asset')) b.setAttribute('aria-expanded', 'false');
    if (focus) btn?.focus();
  }
  picker.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]'); if (!b) return;
    const side = st.picker, other = side === 'from' ? 'to' : 'from';
    if (b.dataset.a === st[other]) st[other] = st[side];
    st[side] = b.dataset.a;
    closePicker(true); changed();
  });
  picker.addEventListener('keydown', (e) => {
    const items = [...picker.querySelectorAll('[data-a]')], i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); closePicker(true); }
    else if (['ArrowDown', 'ArrowRight'].includes(e.key)) { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (['ArrowUp', 'ArrowLeft'].includes(e.key)) { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
  document.addEventListener('click', (e) => { if (st.picker && !e.target.closest('.sw2-picker, .sw2-asset')) closePicker(); });
  for (const b of host.querySelectorAll('.sw2-asset')) b.addEventListener('click', () => openPicker(b));
  $('.sw2-flip').addEventListener('click', () => { [st.from, st.to] = [st.to, st.from]; changed(); });
  for (const b of host.querySelectorAll('[data-mode]')) b.addEventListener('click', () => { st.mode = b.dataset.mode; if (st.mode === 'onchain') st.fixed = false; changed(); });
  for (const b of host.querySelectorAll('[data-fixed]')) b.addEventListener('click', () => { st.fixed = b.dataset.fixed === '1'; changed(); });
  prov.addEventListener('change', () => { st.provider = prov.value; changed(); });
  let deb = 0;
  amt.addEventListener('input', () => {
    const v = amt.value.replace(',', '.').trim();
    st.amount = v; clearTimeout(deb); deb = setTimeout(changed, 400);
  });

  function changed() {
    st.quote = null; st.err = null; st.fallback = false;
    paintTop(); paintQuote(); paintSend();
    requestQuote();
  }

  const live = () => document.body.dataset.view === 'swap' && document.visibilityState === 'visible';
  function schedule() { clearTimeout(st.timer); st.timer = setTimeout(() => (live() ? requestQuote() : schedule()), REFRESH); }

  async function requestQuote() {
    clearTimeout(st.timer);
    st.ctl?.abort();
    if (!/^\d{1,20}(\.\d{1,24})?$/.test(st.amount) || Number(st.amount) <= 0) { st.err = tx('sw2.badAmt', null, 'Enter an amount like 1.5.'); paintQuote(); return; }
    const ctl = (st.ctl = new AbortController());
    st.busy = true; paintQuote();
    try {
      const q = await api('/api/swap/quote', { from: st.from, to: st.to, amount: st.amount, mode: st.mode, provider: st.mode === 'provider' ? st.provider : undefined, fixed: st.fixed }, ctl.signal);
      if (ctl !== st.ctl) return;
      st.quote = q; st.err = null;
    } catch (e) {
      if (e.name === 'AbortError') return;
      st.quote = null; st.err = e.message;
    } finally {
      if (ctl === st.ctl) { st.busy = false; paintQuote(); paintSend(); schedule(); }
    }
  }

  function why(q) {
    const s = q?.skipped || [];
    const min = s.filter((x) => x.code === 'below_min').map((x) => Number(x.min)).filter((n) => n > 0).sort((a, b) => a - b)[0];
    if (min) return tx('sw2.min', { min: trim(String(min)), a: st.from }, `Below the minimum. Send at least ${min} ${st.from}.`);
    const keyless = s.some((x) => x.code === 'unavailable');
    if (keyless && (st.from === 'XMR' || st.to === 'XMR')) return tx('sw2.noXmr', null, 'No provider for Monero routes is set up on this server yet (NEAR Intents has no XMR).');
    if (st.mode === 'onchain' && (st.from === 'XMR' || st.to === 'XMR')) return tx('sw2.noOnchainXmr', null, 'No on-chain route swaps Monero. Pick Best rate.');
    if (st.fixed) return tx('sw2.noFixed', null, 'No provider offers a fixed rate for this pair. Try Floating.');
    return tx('sw2.none', null, 'No provider can quote this right now. Try another amount in a moment.');
  }

  function routeLine(b) {
    const bits = [b.name];
    bits.push(b.custody ? tx('sw2.holds', null, 'holds funds during swap') : tx('sw2.settles', null, 'on-chain settlement'));
    if (b.desk) bits.push(tx('sw2.desk', { d: b.desk }, `exchange: ${b.desk}`));
    if (b.kyc) bits.push(tx('sw2.kyc', { r: b.kyc }, `KYC rating ${b.kyc}`));
    if (b.simulated) bits.push(tx('sw2.sim', null, 'simulated, test only'));
    return `${tx('sw2.route', null, 'Route')}: ${bits.join(' · ')}`;
  }

  function paintQuote() {
    const q = st.quote, b = q?.quotes?.[0];
    out.textContent = b ? trim(b.amountTo) : '—';
    out.classList.toggle('dim', !b || st.busy);
    if (st.err) { qbox.innerHTML = `<p class="sw2-msg bad" role="alert">${esc(st.err)}</p>`; return; }
    if (!q) { qbox.innerHTML = `<p class="sw2-msg">${esc(tx('sw2.asking', null, 'Asking providers…'))}</p>`; return; }
    if (!b) {
      // An open fallback widget is not reloaded by the 10 s quote refresh.
      if (st.fallback && qbox.querySelector('iframe') && qbox.dataset.fb === `${st.from}>${st.to}>${st.amount}`) return;
      qbox.dataset.fb = `${st.from}>${st.to}>${st.amount}`;
      const canWidget = st.from === 'XMR' || st.to === 'XMR';
      qbox.innerHTML = `<p class="sw2-msg">${esc(why(q))}</p>${canWidget ? `<div class="sw2-fb"><p class="note">${esc(tx('sw2.fbNote', null, 'Fallback: ChangeNOW\'s own widget. It runs on their site, sees your IP, and jamtis cannot show you the fee breakdown.'))}</p><button type="button" class="btn ghost sm" data-fb>${esc(st.fallback ? tx('sw2.fbHide', null, 'Hide widget') : tx('sw2.fbOpen', null, 'Use ChangeNOW\'s widget'))}</button>${st.fallback ? `<div class="sw-frame"></div>` : ''}</div>` : ''}`;
      if (st.fallback) mountWidget(qbox.querySelector('.sw-frame'));
      return;
    }
    const f = b.fees, rate = Number(b.amountTo) / Number(b.amountFrom);
    const row = (k, v, cls = '', title = '') => `<div class="${cls}"${title ? ` title="${esc(title)}"` : ''}><dt>${esc(k)}</dt><dd class="n">${esc(v)}</dd></div>`;
    const inRate = tx('sw2.inRate', null, 'in the rate');
    const others = q.quotes.slice(1, 3).map((x) => `${x.name} ${trim(x.amountTo, 6)}`).join(' · ');
    qbox.innerHTML = `
      <div class="sw2-rateline"><span class="n">1 ${esc(st.from)} ≈ ${esc(rate.toPrecision(6))} ${esc(st.to)}</span><span class="pill ${b.fixed ? 'acc' : ''}">${esc(b.fixed ? tx('sw2.fixedP', null, 'fixed') : tx('sw2.floatP', null, 'floating'))}</span>${b.etaMinutes ? `<span class="muted">~${esc(b.etaMinutes)} min</span>` : ''}<span class="sw2-tick muted">${st.busy ? esc(tx('sw2.updating', null, 'updating…')) : esc(tx('sw2.every', null, 'updates every 10 s'))}</span></div>
      <dl class="sw2-fees">
        ${row(tx('sw2.fProv', null, 'Provider spread + fee'), f.providerBps !== null ? pct(f.providerBps) : inRate)}
        ${row(tx('sw2.fNet', null, 'Network fee (payout)'), f.networkTo ? `${trim(f.networkTo)} ${st.to}${f.networkBps !== null ? ` · ${pct(f.networkBps)}` : ''}` : inRate)}
        ${row(tx('sw2.fOurs', null, 'jamtis fee'), pct(f.ourBps) || '0.00%')}
        ${row(tx('sw2.fAll', null, 'All-in vs market price'), f.allInBps !== null ? pct(f.allInBps) : '—', 'tot', tx('sw2.fAllT', null, 'Against a reference price (NEAR Intents token list; CoinGecko for XMR). Already taken out of "You receive".'))}
        ${b.minAmountTo ? row(tx('sw2.fMin', null, 'Guaranteed minimum, or refund'), `${trim(b.minAmountTo)} ${st.to}`) : ''}
      </dl>
      <p class="sw2-route">${esc(routeLine(b))}</p>
      ${others ? `<p class="sw2-alt">${esc(tx('sw2.also', null, 'Also quoted'))}: ${esc(others)}</p>` : ''}`;
  }

  qbox.addEventListener('click', (e) => { if (e.target.closest('[data-fb]')) { st.fallback = !st.fallback; paintQuote(); } });
  function mountWidget(box) {
    if (!box) return;
    const q = new URLSearchParams({ from: st.from === 'USDC' ? 'usdcsol' : st.from.toLowerCase(), to: st.to === 'USDC' ? 'usdcsol' : st.to.toLowerCase(), amount: st.amount, FAQ: 'false', logo: 'false', locales: 'false', lang: 'en-US', horizontal: 'false', darkMode: String(document.documentElement.dataset.theme !== 'light'), primaryColor: (getComputedStyle(document.body).getPropertyValue('--acc').trim() || '#ff6600').replace('#', '').slice(0, 6), toTheMoon: 'false' });
    if (st.linkId) q.set('link_id', st.linkId);
    const f = document.createElement('iframe');
    f.src = `${CN}?${q}`; f.title = tx('sw2.fbTitle', null, 'ChangeNOW swap widget (third party)');
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox');
    f.referrerPolicy = 'no-referrer'; f.loading = 'lazy';
    box.replaceChildren(f);
  }

  function paintSend() {
    if (st.order) return paintOrder();
    const b = st.quote?.quotes?.[0];
    const disc = !b ? '' : b.custody
      ? tx('sw2.discC', { p: b.name }, `${b.name} receives your deposit and sends the payout, so it holds your funds during the swap. It may ask for KYC, hold the swap for checks, or refund it to your refund address.`)
      : tx('sw2.discO', { p: b.name }, `${b.name} settles on-chain: solvers fill the swap; nobody keeps an account for you. If the guaranteed minimum can't be met before the deadline, it refunds to your refund address.`);
    const pair = `${st.from}>${st.to}`;
    // Quotes refresh every 10 s: update the text around the inputs, never the inputs being typed in.
    if (send.dataset.pair === pair && send.querySelector('#sw2-go')) {
      const p = send.querySelector('.sw2-disc');
      p.textContent = disc; p.hidden = !disc;
      send.querySelector('#sw2-go').disabled = !b;
      return;
    }
    // Keep a typed address only while it is still for the same asset.
    const [pf, pt] = (send.dataset.pair || '>').split('>');
    const d = pt === st.to ? send.querySelector('#sw2-dst')?.value ?? '' : '';
    const r = pf === st.from ? send.querySelector('#sw2-ref')?.value ?? '' : '';
    send.dataset.pair = pair;
    send.innerHTML = `
      <h2 class="eyebrow">${esc(tx('sw2.where', null, 'Where it goes'))}</h2>
      <div class="field"><label for="sw2-dst">${esc(tx('sw2.dst', { a: st.to, n: A[st.to].net }, `Your ${st.to} address (payout)`))}</label><input class="inp mono" id="sw2-dst" autocomplete="off" spellcheck="false" placeholder="${esc(st.to === 'XMR' ? '4… / 8…' : A[st.to].net)}"></div>
      <div class="field"><label for="sw2-ref">${esc(tx('sw2.ref', { a: st.from, n: A[st.from].net }, `Your ${st.from} refund address`))}</label><input class="inp mono" id="sw2-ref" autocomplete="off" spellcheck="false" placeholder="${esc(st.from === 'XMR' ? '4… / 8…' : A[st.from].net)}"></div>
      <p class="sw2-disc"${disc ? '' : ' hidden'}>${esc(disc)}</p>
      <p class="sw2-err bad" role="alert" hidden></p>
      <button type="button" class="btn primary block" id="sw2-go"${b ? '' : ' disabled'}>${esc(tx('sw2.create', null, 'Create swap'))}</button>
      <p class="note sw2-fine">${esc(tx('sw2.fine', null, 'Nothing is sent yet. Creating the swap gives you a deposit address; you send from your own wallet.'))}</p>`;
    send.querySelector('#sw2-dst').value = d; send.querySelector('#sw2-ref').value = r;
    send.querySelector('#sw2-go').addEventListener('click', create);
  }

  async function create() {
    const btn = send.querySelector('#sw2-go'), errEl = send.querySelector('.sw2-err');
    const destination = send.querySelector('#sw2-dst').value.trim(), refund = send.querySelector('#sw2-ref').value.trim();
    const fail = (m, el) => { errEl.textContent = m; errEl.hidden = false; el?.focus(); };
    if (!destination) return fail(tx('sw2.needDst', { a: st.to }, `Enter your ${st.to} payout address.`), send.querySelector('#sw2-dst'));
    if (!refund) return fail(tx('sw2.needRef', { a: st.from }, `Enter your ${st.from} refund address.`), send.querySelector('#sw2-ref'));
    btn.setAttribute('aria-busy', 'true'); errEl.hidden = true;
    try {
      const o = await api('/api/swap/create', { from: st.from, to: st.to, amount: st.amount, mode: st.mode, provider: st.mode === 'provider' ? st.provider : undefined, fixed: st.fixed, destination, refund });
      st.order = o; remember(o); paintRecent(); paintOrder(); pollStatus();
      if (matchMedia('(max-width: 1180px)').matches) send.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    } catch (e) {
      const d = e.data || {};
      fail(d.code === 'bad_destination' ? tx('sw2.badDst', { a: st.to }, e.message) : d.code === 'bad_refund' ? tx('sw2.badRef', { a: st.from }, e.message) : e.message, d.code === 'bad_destination' ? send.querySelector('#sw2-dst') : d.code === 'bad_refund' ? send.querySelector('#sw2-ref') : null);
      btn.removeAttribute('aria-busy');
    }
  }

  function paintOrder() {
    const o = st.order;
    const idx = STEPS.indexOf(o.status);
    const end = ENDS.has(o.status) && o.status !== 'finished' ? o.status : o.status === 'held' ? 'held' : null;
    let qr = '';
    try { if (!o.simulated) qr = renderSVG(o.depositAddress, { border: 2, pixelSize: 4 }); } catch {}
    const exp = o.expiresAt ? new Date(o.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    send.innerHTML = `
      <div class="sw2-oh"><h2 class="eyebrow">${esc(tx('sw2.sendNow', null, 'Send to start the swap'))}</h2><span class="sw2-id">${esc(tx('sw2.id', null, 'Swap ID'))} <code>${esc(o.id)}</code> <button type="button" class="copy" data-copy="${esc(o.id)}">${esc(tx('sw2.copy', null, 'Copy'))}</button></span></div>
      <p class="sw2-amtline">${esc(tx('sw2.sendExact', { v: trim(o.amountFrom), a: o.from }, `Send exactly ${trim(o.amountFrom)} ${o.from}`))} <span class="muted">(${esc(A[o.from].net)})</span> → <b class="n">≈ ${esc(trim(o.amountTo))} ${esc(o.to)}</b></p>
      <div class="sw2-dep">
        <div class="sw2-qr${qr ? '' : ' none'}" role="img" aria-label="${esc(tx('sw2.qrL', null, 'QR code of the deposit address'))}">${qr || esc(tx('sw2.noQr', null, 'Simulated: no QR'))}</div>
        <div class="sw2-depa"><span class="sw2-lab">${esc(tx('sw2.depTo', null, 'Deposit address'))}</span><code class="sw2-addr">${esc(o.depositAddress)}</code><button type="button" class="copy" data-copy="${esc(o.depositAddress)}">${esc(tx('sw2.copyAddr', null, 'Copy address'))}</button>
        ${o.depositMemo ? `<span class="sw2-lab">${esc(tx('sw2.memo', null, 'Memo / tag (required)'))}</span><code class="sw2-addr">${esc(o.depositMemo)}</code><button type="button" class="copy" data-copy="${esc(o.depositMemo)}">${esc(tx('sw2.copy', null, 'Copy'))}</button>` : ''}
        ${exp ? `<span class="muted sw2-exp">${esc(tx('sw2.until', { t: exp }, `Send before ${exp}`))}</span>` : ''}</div>
      </div>
      <ol class="sw2-tl" aria-label="${esc(tx('sw2.tl', null, 'Swap status'))}">${STEPS.map((s, i) => `<li class="${idx > i || o.status === 'finished' ? 'done' : idx === i && !end ? 'now' : ''}"${idx === i ? ' aria-current="step"' : ''}>${esc(tx(`sw2.s.${s}`, null, s))}</li>`).join('')}</ol>
      ${end ? `<p class="sw2-end ${end}" role="status">${esc(tx(`sw2.e.${end}`, { p: o.name }, end))}</p>` : ''}
      <p class="sw2-route">${esc(routeLine(o))}${o.ref ? ` · ${esc(tx('sw2.ref2', null, 'their ID'))} <code>${esc(o.ref.slice(0, 24))}</code>` : ''}</p>
      <div class="sw2-acts">${o.statusUrl && !o.simulated ? `<a class="btn ghost sm" href="${esc(o.statusUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${esc(tx('sw2.their', { p: o.name }, `${o.name} status page ↗`))}</a>` : ''}<button type="button" class="btn quiet sm" data-new>${esc(tx('sw2.another', null, 'New swap'))}</button></div>
      ${o.note ? `<p class="note">${esc(o.note)}</p>` : ''}`;
  }

  send.addEventListener('click', async (e) => {
    const c = e.target.closest('[data-copy]');
    if (c) { try { await navigator.clipboard.writeText(c.dataset.copy); toast(tx('sw2.copied', null, 'Copied')); } catch { toast(c.dataset.copy); } return; }
    if (e.target.closest('[data-new]')) { st.order = null; clearTimeout(st.stimer); paintSend(); }
  });

  async function pollStatus() {
    clearTimeout(st.stimer);
    const o = st.order; if (!o) return;
    if (live()) {
      try { const s = await api(`/api/swap/status/${encodeURIComponent(o.id)}`); if (st.order?.id === o.id) { st.order = s; paintOrder(); } } catch (e) { if (e.status === 404) { st.order = null; paintSend(); toast(e.message); return; } }
    }
    if (st.order && !ENDS.has(st.order.status)) st.stimer = setTimeout(pollStatus, REFRESH);
  }

  async function showId(id) {
    try { st.order = await api(`/api/swap/status/${encodeURIComponent(id)}`); paintOrder(); pollStatus(); } catch (e) { toast(e.message); }
  }
  $('.sw2-check').addEventListener('submit', (e) => {
    e.preventDefault();
    const id = $('#sw2-cid').value.trim();
    if (!/^[A-Za-z0-9_-]{16}$/.test(id)) { toast(tx('sw2.badId', null, 'A jamtis swap ID is 16 letters, digits, - or _.')); $('#sw2-cid').focus(); return; }
    showId(id);
  });
  function paintRecent() {
    const r = recent();
    $('.sw2-recent').innerHTML = r.length ? `<span class="muted">${esc(tx('sw2.recent', null, 'This device'))}:</span> ${r.map((x) => `<button type="button" class="chip" data-id="${esc(x.id)}">${esc(A[x.from] ? x.from : '?')} → ${esc(A[x.to] ? x.to : '?')}</button>`).join('')}` : '';
  }
  $('.sw2-recent').addEventListener('click', (e) => { const b = e.target.closest('[data-id]'); if (b) showId(b.dataset.id); });

  paintTop(); paintQuote(); paintSend(); paintRecent();
  api('/api/swap/providers').then((p) => { st.providers = p.providers || []; st.linkId = p.linkId || null; paintProviders(); }).catch(() => {});
  requestQuote();
  document.addEventListener('visibilitychange', () => { if (live()) requestQuote(); });
  return { resume() { requestQuote(); if (st.order) pollStatus(); } };
}
