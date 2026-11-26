/* Leaderboards. Ranked from the trades GeckoTerminal still returns, over a window
 * the page states. Where a number is an estimate rather than a fact, it says so. */

import { el, mountChrome, market, count } from './app.js';
import { scanTraders, pnlByWallet, pickPools, shortAddress, coinUrl, usd, whenText } from './social.js';
import { t, ago, number } from './i18n.js';
import { PAD_TOKEN } from '../shared/fees.js';

mountChrome('leaders.html');

const $ = (s, r = document) => r.querySelector(s);

const VIEWS = [
  ['pnl', 'PnL', 'Realised plus unrealised, from average cost inside the visible window.'],
  ['volume', 'Volume', 'Gross USD of every trade this wallet sent, inside the visible window.'],
  ['coins', 'Most coins', 'How many different wXMR-quoted coins the wallet traded.'],
  ['biggest', 'Biggest coin', 'The coin the wallet traded most USD of, and how much.'],
];

/* Social boards (launchers, $MONEROCHAN holders). They exist only
   when /api/social/status answers 200 with enabled:true; otherwise the page is the
   trade boards above and nothing else. */
const SOCIAL_VIEWS = [
  ['launchers', t('lb.tab.launchers'), t('lb.note.launchers')],
  ['holders', t('lb.tab.holders'), t('lb.note.holders')],
];
const SOCIAL = new Set(SOCIAL_VIEWS.map((v) => v[0]));
let social = false;
const allViews = () => (social ? [...VIEWS, ...SOCIAL_VIEWS] : VIEWS);

const params = new URLSearchParams(location.search);
const wanted = params.get('view') || params.get('tab');

let view = 'pnl';
let coins = [];
let rows = [];
let win = null;
let busy = false;
let loadError = null;
let started = false;

const launch = { data: null, loading: false, error: null };
const hold = { data: null, loading: false, error: null };

async function socialStatus() {
  try {
    const r = await fetch('/api/social/status', { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
    if (r.status !== 200) { r.body?.cancel().catch(() => {}); return false; }
    const d = await r.json();
    return d?.enabled === true;
  } catch {
    return false;
  }
}

function priceOf(mint) {
  const c = coins.find((x) => x.mint === mint);
  return c ? Number(c.price) : NaN;
}

function head() {
  return el('thead', {},
    el('tr', {},
      el('th', { scope: 'col' }, 'Wallet'),
      el('th', { scope: 'col', class: 'num' }, 'PnL'),
      el('th', { scope: 'col', class: 'num' }, 'Volume'),
      el('th', { scope: 'col', class: 'num' }, 'Trades'),
      el('th', { scope: 'col', class: 'num' }, 'Coins'),
      el('th', { scope: 'col' }, 'Biggest coin')
    )
  );
}

function body() {
  return el('tbody', {}, ...rows.slice(0, 50).map((r, i) =>
    el('tr', {},
      el('th', { scope: 'row' },
        el('span', { class: 'p-rank num' }, String(i + 1)),
        el('a', { class: 'p-wallet', href: 'profile.html?w=' + encodeURIComponent(r.wallet) }, shortAddress(r.wallet)),
        r.unbased > 0
          ? el('small', { class: 'p-flag', title: 'This wallet sold coins it bought before the window we can read. The proceeds are counted, the matching cost is not, so this PnL is a floor rather than a total.' }, 'partial')
          : r.unpriced > 0
            ? el('small', { class: 'p-flag', title: 'This wallet still holds a coin with no live DexScreener price, so no value is included for that position.' }, 'unpriced')
            : null
      ),
      el('td', { class: 'num ' + (r.pnl > 0 ? 'lp-positive' : r.pnl < 0 ? 'lp-negative' : 'p-dim') }, usd(r.pnl)),
      el('td', { class: 'num' }, usd(r.volume)),
      el('td', { class: 'num' }, count(r.trades)),
      el('td', { class: 'num' }, count(r.coins)),
      el('td', {}, r.top
        ? el('a', { href: coinUrl(r.top.mint) }, '$' + r.top.symbol.replace(/^\$/, ''),
            el('small', { class: 'p-dim' }, ' ' + usd(r.top.volume)))
        : el('span', { class: 'p-dim' }, '—'))
    )
  ));
}

function sorted() {
  const by = {
    volume: (a, b) => b.volume - a.volume,
    coins: (a, b) => b.coins - a.coins || b.volume - a.volume,
    biggest: (a, b) => (b.top?.volume || 0) - (a.top?.volume || 0),
  };
  if (view !== 'pnl') {
    rows.sort(by[view]);
    return;
  }
  /* A PnL number is only a PnL when the purchase is in the window. Rows with an
     unknown cost basis, or a coin with no live price, rank below every row whose
     PnL is fully accounted for. Ranking a bare sale of an older position at the
     top would be the most flattering lie this page could tell. */
  const clean = (r) => (r.unbased === 0 && r.unpriced === 0 ? 0 : 1);
  rows.sort((a, b) => clean(a) - clean(b) || b.pnl - a.pnl);
}

function paintTabs() {
  const bar = $('#views');
  bar.replaceChildren();
  for (const [id, label, title] of allViews()) {
    const b = el('button', { class: 'lp-tab', type: 'button', title, 'aria-pressed': String(id === view) }, label);
    b.addEventListener('click', () => {
      view = id;
      if (social) {
        // Shareable state for the social boards, so a rank can be linked.
        const u = new URL(location.href);
        if (SOCIAL.has(id)) u.searchParams.set('view', id); else u.searchParams.delete('view');
        if (u.href !== location.href) history.replaceState(null, '', u);
      }
      paintTabs();
      if (SOCIAL.has(id)) { openSocial(id); return; }
      paintTable();
      // A trade board opened after starting on a social board has not been read yet.
      if (!started) load();
    });
    bar.append(b);
  }
  const note = $('#viewnote');
  note.textContent = allViews().find((v) => v[0] === view)[2];
}

/* ---------- social boards (only reachable when /api/social/status is on) ---------- */

function openSocial(id) {
  if (id === 'launchers' && !launch.data && !launch.loading) { loadLaunchers(); return; }
  if (id === 'holders' && !hold.data && !hold.loading) { loadHolders(); return; }
  paintTable();
}

const retryButton = (fn) => el('button', { class: 'lp-button lp-button-soft', type: 'button', onClick: fn }, t('lb.retry'));
const legendItem = (label, body) => el('li', {}, el('b', {}, t(label)), ' — ', t(body));


async function loadLaunchers() {
  launch.loading = true;
  launch.error = null;
  paintLaunchers();
  try {
    const res = await fetch('/api/leaders/launchers', { headers: { accept: 'application/json' } });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error(data?.error || 'HTTP ' + res.status);
    launch.data = { ...data, rows: data.rows || [], unattributed: data.unattributed || [] };
  } catch (e) {
    launch.data = null;
    launch.error = String(e?.message || e);
  }
  launch.loading = false;
  paintLaunchers();
}

/* The server explains each uncredited coin in English. These are its exact reasons,
   mapped to translations; an unknown reason is shown as the server wrote it. */
const REASONS = {
  'No pump.fun bonding curve exists for this mint.': 'lb.why.noCurve', // i18n-allow
  'The curve creator is a program account, not a wallet.': 'lb.why.program', // i18n-allow
  'The curve creator is a program address, not a wallet.': 'lb.why.program', // i18n-allow
  'The coin PDA has no transaction history.': 'lb.why.noHistory', // i18n-allow
  'The first transaction on the coin PDA failed.': 'lb.why.firstFailed', // i18n-allow
  'The launch transaction could not be read.': 'lb.why.unreadable', // i18n-allow
  'The first transaction on the coin PDA does not name this mint.': 'lb.why.otherMint', // i18n-allow
  'Solana RPC did not return the launch transaction.': 'lb.why.rpc', // i18n-allow
};
const reasonText = (r) => (REASONS[r] ? t(REASONS[r]) : String(r || '—'));
const sym = (s) => '$' + String(s || '?').replace(/^\$/, '');

function paintLaunchers() {
  if (view !== 'launchers') return;
  const host = $('#board');
  host.replaceChildren();
  if (launch.loading) {
    host.append(el('div', { class: 'p-loading' }, t('lb.ln.loading')));
    return;
  }
  if (launch.error || !launch.data) {
    host.append(el('div', { class: 'p-empty' },
      el('strong', {}, t('lb.ln.fail')),
      el('p', {}, (launch.error || '') + ' ' + t('lb.ln.noCredit')),
      retryButton(loadLaunchers)
    ));
    return;
  }
  const d = launch.data;
  if (!d.rows.length) {
    host.append(el('div', { class: 'p-empty' },
      el('strong', {}, t('lb.ln.empty')),
      el('p', {}, t('lb.ln.emptyBody', { read: number(d.coinsRead || 0) }))
    ));
  } else {
    const table = el('table', { class: 'lp-table p-table' },
      el('thead', {}, el('tr', {},
        el('th', { scope: 'col' }, t('lb.col.launcher')),
        el('th', { scope: 'col', class: 'num' }, t('lb.col.coins')),
        el('th', { scope: 'col', class: 'num' }, t('lb.col.vol24')),
        el('th', { scope: 'col' }, t('lb.col.biggest'))
      )),
      el('tbody', {}, ...d.rows.slice(0, 50).map((r, i) =>
        el('tr', {},
          el('th', { scope: 'row' },
            el('span', { class: 'p-rank num' }, String(r.rank ?? i + 1)),
            el('a', { class: 'p-wallet', href: 'profile.html?w=' + encodeURIComponent(r.wallet) }, shortAddress(r.wallet)),
            r.padCoins > 0 ? el('small', { class: 'p-flag', title: t('lb.ln.padTitle') }, t('lb.ln.pad')) : null
          ),
          el('td', { class: 'num' }, number(r.coins || 0)),
          el('td', { class: 'num' }, usd(r.volume24hUsd)),
          el('td', {}, r.top
            ? el('a', { href: coinUrl(r.top.mint) }, sym(r.top.symbol))
            : el('span', { class: 'p-dim' }, '—'))
        )
      ))
    );
    host.append(el('div', { class: 'lp-table-wrap' }, table));
  }

  const at = d.fetchedAt ? new Date(d.fetchedAt) : null;
  host.append(el('p', { class: 'p-flagline' },
    t('lb.ln.flag', { read: number(d.coinsRead || 0), credited: number(Math.max(0, (d.coinsRead || 0) - d.unattributed.length)) }) +
    (at && !Number.isNaN(at.getTime()) ? ' ' + t('lb.ln.readAt', { when: ago(at) }) : '') +
    (d.stale ? ' ' + t('lb.ln.stale') : '')));

  if (d.unattributed.length) {
    host.append(el('details', { class: 'p-legend' },
      el('summary', {}, t('lb.ln.unattr', { n: number(d.unattributed.length) })),
      el('ul', {}, ...d.unattributed.map((u) =>
        el('li', {}, el('a', { href: coinUrl(u.mint) }, sym(u.symbol)), ' — ' + reasonText(u.reason))))
    ));
  }

  host.append(el('div', { class: 'p-legend' },
    el('h2', {}, t('lb.ln.legend')),
    el('ul', {},
      legendItem('lb.ln.l.wallet', 'lb.ln.l.walletBody'),
      legendItem('lb.ln.pad', 'lb.ln.l.padBody'),
      legendItem('lb.ln.l.none', 'lb.ln.l.noneBody'),
      legendItem('lb.ln.l.mcap', 'lb.ln.l.mcapBody')
    )
  ));
}

async function loadHolders() {
  hold.loading = true;
  hold.error = null;
  paintHolders();
  try {
    const { topHolders } = await import('./coin-panel.js');
    // The pair labels the curve or pool account, so it is never ranked as a holder.
    const list = coins.length ? coins : (await market()).coins || [];
    const c = list.find((x) => x.mint === PAD_TOKEN.mint);
    const r = await topHolders(PAD_TOKEN.mint, { pair: c?.pair, curved: c?.venue === 'pumpfun' });
    if (r.error) throw new Error(r.error);
    // getTokenLargestAccounts names token accounts, not owners. One batched read
    // resolves the owners; a row whose owner cannot be read keeps its account address.
    if (r.holders.length) {
      try {
        const res = await fetch('/api/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [r.holders.map((h) => h.account), { encoding: 'jsonParsed' }] }),
          signal: AbortSignal.timeout(20000),
        });
        const json = await res.json();
        (json?.result?.value || []).forEach((v, i) => {
          const owner = v?.data?.parsed?.info?.owner;
          if (owner && r.holders[i]) r.holders[i].owner = owner;
        });
      } catch { /* owners stay unknown; the account address is shown instead */ }
    }
    hold.data = { ...r, at: new Date() };
  } catch (e) {
    hold.data = null;
    hold.error = String(e?.message || e);
  }
  hold.loading = false;
  paintHolders();
}

async function paintHolders() {
  if (view !== 'holders') return;
  const host = $('#board');
  host.replaceChildren();
  if (hold.loading) {
    host.append(el('div', { class: 'p-loading' }, t('lb.hd.loading')));
    return;
  }
  if (hold.error || !hold.data) {
    host.append(el('div', { class: 'p-empty' },
      el('strong', {}, t('lb.hd.fail')),
      el('p', {}, (hold.error || t('lb.hd.noData')) + ' ' + t('lb.noEstimate')),
      retryButton(loadHolders)
    ));
    return;
  }
  const { amount } = await import('./coin-panel.js');
  if (view !== 'holders') return;
  const d = hold.data;
  const table = el('table', { class: 'lp-table p-table' },
    el('thead', {}, el('tr', {},
      el('th', { scope: 'col' }, t('lb.col.owner')),
      el('th', { scope: 'col', class: 'num' }, '$' + PAD_TOKEN.symbol),
      el('th', { scope: 'col', class: 'num' }, t('lb.col.share'))
    )),
    el('tbody', {}, ...d.holders.map((h, i) =>
      el('tr', {},
        el('th', { scope: 'row' },
          el('span', { class: 'p-rank num' }, String(i + 1)),
          h.owner
            ? el('a', { class: 'p-wallet', href: 'profile.html?w=' + encodeURIComponent(h.owner) }, shortAddress(h.owner))
            : el('span', { class: 'p-wallet', title: t('lb.hd.account', { account: h.account }) }, shortAddress(h.account)),
          h.label ? el('small', { class: 'p-flag', title: t('lb.hd.proven') }, h.label) : null
        ),
        el('td', { class: 'num' }, amount(h.amount)),
        el('td', { class: 'num' }, number(h.share, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%')
      )
    ))
  );
  host.append(el('div', { class: 'lp-table-wrap' }, table));
  host.append(el('p', { class: 'p-flagline' },
    t('lb.hd.flag', { shown: number(d.holders.length), supply: d.supplyUi == null ? '—' : amount(d.supplyUi), when: ago(d.at) })));
  host.append(el('div', { class: 'p-legend' },
    el('h2', {}, t('lb.hd.legend')),
    el('ul', {},
      legendItem('lb.hd.l.accounts', 'lb.hd.l.accountsBody'),
      legendItem('lb.hd.l.labels', 'lb.hd.l.labelsBody'),
      legendItem('lb.privacy', 'lb.hd.l.privacyBody')
    )
  ));
}

function paintTable() {
  if (view === 'launchers') { paintLaunchers(); return; }
  if (view === 'holders') { paintHolders(); return; }
  sorted();
  const host = $('#board');
  host.replaceChildren();

  if (busy) {
    host.append(el('div', { class: 'p-loading' }, 'Reading recent trades…'));
    return;
  }
  if (loadError) {
    host.append(el('div', { class: 'p-empty' },
      el('strong', {}, 'The trade feed did not answer'),
      el('p', {}, 'GeckoTerminal could not be read (' + loadError + '), so nobody can be ranked. Nothing is being estimated in their place.'),
      el('button', { class: 'lp-button lp-button-soft', onClick: load }, 'Try again')
    ));
    return;
  }
  if (!win) {
    host.append(el('div', { class: 'p-empty' },
      el('strong', {}, 'No leaderboard yet'),
      el('p', {}, 'No trades could be read, so nobody can be ranked. Nothing is being estimated in their place.'),
      el('button', { class: 'lp-button lp-button-soft', onClick: load }, 'Try again')
    ));
    return;
  }
  if (!rows.length) {
    host.append(el('div', { class: 'p-empty' },
      el('strong', {}, 'No wallets in this window'),
      el('p', {}, win.poolsAnswered === 0
        ? 'No pool could be read, so there is nothing to rank. It is not the case that nobody traded.'
        : 'The trades that were read do not name a sender we can rank.'),
      el('button', { class: 'lp-button lp-button-soft', onClick: load }, 'Read again')
    ));
    return;
  }

  const table = el('table', { class: 'lp-table p-table' }, head(), body());
  const wrap = el('div', { class: 'lp-table-wrap' }, table);
  host.append(wrap);

  host.append(el('p', { class: 'p-flagline' },
    'Ranked from ' + count(win.tradesRead) + ' trades across ' + win.poolsWithTrades + ' of the ' + coins.length +
    ' wXMR pools on this site' +
    (win.from && win.to ? ', between ' + whenText(win.from) + ' and ' + whenText(win.to) : '') +
    '. GeckoTerminal keeps only recent trades per pool, so this is the current window, not a season. Showing the top ' +
    Math.min(50, rows.length) + ' of ' + count(rows.length) + ' wallets seen.'));

  const notes = [];
  if (win.poolsEmpty.length) {
    notes.push(el('p', { class: 'p-note-soft' },
      win.poolsEmpty.length + ' of the ' + win.poolsAnswered + ' pools read returned no recent trades (' +
      win.poolsEmpty.map((s) => '$' + s).join(', ') + '). They are excluded, not counted as quiet.'));
  }
  if (win.failed.length) {
    notes.push(el('p', { class: 'p-warn' }, win.failed.length + ' pool read(s) failed: ' +
      win.failed.map((f) => '$' + f.symbol).join(', ') + '. Wallets that only traded those pools are missing from this ranking.'));
  }
  host.append(...notes);

  host.append(el('div', { class: 'p-legend' },
    el('h2', {}, 'How each column is worked out'),
    el('ul', {},
      el('li', {}, el('b', {}, 'PnL'), ' — average cost of the buys visible in the window, sold against what those buys returned, plus any position still open valued at the live DexScreener price. A coin with no live price is left out of the unrealised part, not guessed.'),
      el('li', {}, el('b', {}, 'partial'), ' — this wallet sold coins it bought before the window we can read. Those proceeds are counted with no matching cost, so its PnL is a floor, not a total. Those wallets rank below every fully accounted row on the PnL view.'),
      el('li', {}, el('b', {}, 'unpriced'), ' — this wallet still holds a coin with no live DexScreener price, so that position is left out of the unrealised term instead of being valued at a guess. It also ranks below fully accounted rows on the PnL view.'),
      el('li', {}, el('b', {}, 'Volume'), ' — the gross USD of every trade whose sender is this address, buys and sells both. It is not money in and out; it is turnover.'),
      el('li', {}, el('b', {}, 'Coins'), ' — distinct wXMR-quoted coins traded in the window. A dust trade and a large one count the same.'),
      el('li', {}, el('b', {}, 'Sender'), ' — the address that signed the transaction, as GeckoTerminal reports it. Routed or bundled trades can show an intermediary rather than the person who decided.'),
      el('li', {}, el('b', {}, 'Privacy'), ' — wXMR trades on Solana are public transactions. This ranking is a public ledger, not a private account list.')
    )
  ));
}

async function load() {
  if (busy) return;
  busy = true;
  started = true;
  loadError = null;
  paintTable();

  const m = await market();
  coins = m.coins;
  $('[data-mktsrc]').replaceChildren(
    el('span', { class: 'badge ' + (m.error ? 'badge--dead' : 'badge--live') }, m.error ? 'Market feed down' : 'Live'),
    el('span', { class: 'p-dim' },
      m.error
        ? 'DexScreener did not answer, so no coin can be priced and the PnL column is incomplete.'
        : 'DexScreener · ' + count(coins.length) + ' wXMR-quoted coins · ' + (m.fetchedAt ? whenText(m.fetchedAt) : ''))
  );

  const pools = pickPools(coins, 8);
  try {
    const got = await scanTraders(pools);
    win = got.window;
    rows = [...pnlByWallet(got.trades, priceOf).values()];
  } catch (err) {
    /* A throw here would leave the page blank, which reads as "no data".
       An explicit failure state is the honest version of the same thing. */
    win = { from: null, to: null, tradesRead: 0, poolsAnswered: 0, poolsWithTrades: 0, poolsEmpty: [], poolsTotal: pools.length, failed: [] };
    rows = [];
    loadError = String(err?.message || err);
  }
  busy = false;
  paintTabs();
  paintTable();
  // One refresh timer for the page's life. Starting a new one on every load stacked them,
  // so a page left open refreshed more and more often against GeckoTerminal's budget.
  if (!load.timer) load.timer = setInterval(() => { if (!document.hidden && !SOCIAL.has(view)) load(); }, 120000);
}

const statusRead = socialStatus();

async function boot() {
  // A link to a social board waits for the switch; when it is off, the default board opens.
  if (SOCIAL.has(wanted)) {
    social = await statusRead;
    if (social) view = wanted;
  }
  paintTabs();
  if (SOCIAL.has(view)) openSocial(view); else load();
  if (!social && await statusRead) { social = true; paintTabs(); }
}

boot();
