/* Wallet profile: what this address holds, what it traded, what it launched.
 * Every figure comes from a named source and the page says which one. */

import { el, mountChrome, market, count } from './app.js';
import { icon, notice } from './shell.js';
import { WXMR } from './data.js';
import {
  isAddress, shortAddress, accountUrl, txUrl, coinUrl,
  portfolio, solBalance, scanActivity, pickPools,
  usd, amountText, agoText, whenText,
} from './social.js';

mountChrome('profile.html');

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const params = new URLSearchParams(location.search);
const requested = (params.get('w') || params.get('wallet') || '').trim();
const wallet = isAddress(requested) ? requested : '';

let tab = 'portfolio';
let coins = [];
let marketError = null;
let fetchedAt = null;

const TABS = [
  ['portfolio', 'Portfolio'],
  ['activity', 'Activity'],
  ['launched', 'Launched'],
];

/* ---------- header ---------- */

function paintHeader() {
  const host = $('[data-who]');
  host.replaceChildren();

  if (!wallet) {
    host.append(
      el('div', { class: 'p-empty' },
        el('strong', {}, 'No wallet address'),
        el('p', {}, 'Open a profile with a Solana address, for example profile.html?w= followed by the address.'),
        el('p', { class: 'p-dim' }, 'A trade on the leaderboard links straight to a profile, so this path normally arrives with an address already in it.')
      )
    );
    $('[data-addrbar]').hidden = true;
    return;
  }

  const copy = el('button', { class: 'p-copy', type: 'button', 'aria-label': 'Copy full wallet address' }, 'Copy address');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(wallet);
      notice('Address copied.');
    } catch {
      notice('The browser blocked the clipboard. Select the address and copy it by hand.');
    }
  });

  host.append(
    el('div', { class: 'p-who' },
      el('span', { class: 'p-avatar', 'aria-hidden': 'true' }, wallet.slice(0, 2)),
      el('div', { class: 'p-who-main' },
        el('h1', { class: 'p-addr' }, shortAddress(wallet)),
        el('p', { class: 'p-sub' }, 'Public Solana address. Every balance and trade on this page is a public transaction.'),
        el('div', { class: 'p-who-actions' },
          copy,
          el('a', { class: 'lp-button lp-button-soft', href: accountUrl(wallet), target: '_blank', rel: 'noopener noreferrer' },
            'Solscan', icon('arrow'))
        )
      )
    )
  );

  const bar = $('[data-addrbar]');
  bar.hidden = false;
  bar.replaceChildren(el('code', { class: 'p-addr-full' }, wallet));
}

/* ---------- portfolio ---------- */

function holdingRow(h) {
  /* wXMR has no DexScreener price of its own here, and its holding row must not
     link to a coin page that does not exist for the quote token. */
  const tag = el('span', { class: 'p-hold-id' },
    el('span', { class: 'p-hold-ticker' }, '$' + h.symbol.replace(/^\$/, '')),
    el('span', { class: 'p-hold-name' }, h.name)
  );
  const fig = el('span', { class: 'p-hold-fig' },
    el('b', {}, amountText(h.amount)),
    el('small', {}, h.value == null ? 'No USD price for wXMR on this page' : usd(h.value))
  );
  if (!h.coin) {
    return el('div', { class: 'p-hold p-hold--plain' }, tag, fig);
  }
  const row = el('a', { class: 'p-hold', href: coinUrl(h.mint) });
  row.append(tag, fig);
  return row;
}

function paintPortfolio() {
  const host = $('[data-panel]');
  host.replaceChildren();

  if (!wallet) return;
  host.setAttribute('aria-busy', 'true');
  const status = el('p', { class: 'p-loading', role: 'status' }, 'Reading token accounts from Solana…');
  host.append(status);

  (async () => {
  /* Sequential on purpose: a burst of RPC reads gets the proxy to shed load, and
     a coin with no balance read is worse than a slower page. */
    let sol = { status: 'fulfilled', value: null };
    try {
      sol = { status: 'fulfilled', value: await solBalance(wallet) };
    } catch (err) {
      sol = { status: 'rejected', reason: err };
    }
    let pf;
    try {
      pf = {
        status: 'fulfilled',
        value: await portfolio(wallet, coins, {
          onProgress: (done, total) => {
            status.textContent = 'Read ' + done + ' of ' + total + ' token balances from Solana…';
          },
        }),
      };
    } catch (err) {
      pf = { status: 'rejected', reason: err };
    }

    host.replaceChildren();
    host.setAttribute('aria-busy', 'false');

    if (sol.status === 'rejected') {
      host.append(el('p', { class: 'p-error' }, 'SOL balance unavailable: ' + String(sol.reason?.message || sol.reason)));
    } else {
      host.append(el('div', { class: 'p-balances' },
        el('div', { class: 'p-balance' },
          el('small', {}, 'SOL'),
          el('b', {}, sol.value.toFixed(4)),
          el('span', { class: 'p-dim' }, 'network fees for Solana')
        ),
        el('div', { class: 'p-balance' },
          el('small', {}, 'wXMR coins held'),
          el('b', {}, count(pf.status === 'fulfilled' ? pf.value.held.filter((h) => h.symbol !== 'wXMR').length : 0)),
          el('span', { class: 'p-dim' }, 'quoted in wXMR')
        ),
        el('div', { class: 'p-balance' },
          el('small', {}, 'Tokens checked'),
          el('b', {}, count(pf.status === 'fulfilled' ? pf.value.checked : 0)),
          el('span', { class: 'p-dim' }, 'one RPC read each')
        )
      ));
    }

    if (pf.status === 'rejected') {
      host.append(el('p', { class: 'p-error' }, 'Holdings could not be read: ' + String(pf.reason?.message || pf.reason)));
      return;
    }

    const { held, checked, failed, throttled } = pf.value;
    const total = held.reduce((s, h) => s + (h.value || 0), 0);
    const wXmr = held.find((h) => h.symbol === 'wXMR');

    host.append(el('div', { class: 'p-sum' },
      el('div', {},
        el('small', {}, 'Holdings priced at the live rate'),
        el('b', {}, usd(total))
      ),
      el('div', {},
        el('small', {}, 'wXMR balance'),
        el('b', {}, wXmr ? amountText(wXmr.amount) : '0')
      ),
      el('div', {},
        el('small', {}, 'Tokens with a balance'),
        el('b', {}, count(held.length))
      )
    ));

    if (!held.length) {
      host.append(el('div', { class: 'p-empty' },
        el('strong', {}, 'Nothing here'),
        el('p', {}, 'This wallet holds none of the ' + checked + ' tokens this page can price: ' + count(coins.length) + ' wXMR-quoted coins plus wXMR itself.'),
        el('p', { class: 'p-dim' }, 'It may still hold other Solana tokens. This page only reads the coins quoted in wXMR, because that is the only set with a live price to value them against.')
      ));
    } else {
      host.append(el('div', { class: 'p-holds' }, ...held.map(holdingRow)));
    }

    if (failed.length || throttled) {
      const names = failed.map((f) => '$' + f.symbol.replace(/^\$/, ''));
      host.append(el('p', { class: 'p-warn' },
        (failed.length ? failed.length + ' of ' + checked + ' balance reads failed (' + names.join(', ') + '). ' : '') +
        (throttled ? 'This site’s read budget for the current minute is spent, so the remaining coins were not checked at all. ' : '') +
        'Unread coins are missing from the list rather than shown as zero.',
        throttled ? el('button', { class: 'lp-button lp-button-soft', type: 'button', onClick: () => paintPortfolio() }, 'Read the rest') : null
      ));
    }

    host.append(el('p', { class: 'p-source' },
      'Balances from Solana RPC via this site’s /api/rpc (getTokenAccountsByOwner, one read per mint, getBalance for SOL). Prices from DexScreener' +
      (fetchedAt ? ' · market read ' + whenText(fetchedAt) : '') +
      '. A coin with no live DexScreener price is listed without a value instead of being guessed.'));
  })();
}

/* ---------- activity ---------- */

const sideLabel = (s) => (s === 'buy' ? 'Bought' : 'Sold');

function tradeRow(t) {
  return el('a', { class: 'p-trade', href: txUrl(t.tx), target: '_blank', rel: 'noopener noreferrer' },
    el('span', { class: 'p-trade-side ' + t.side }, sideLabel(t.side)),
    el('span', { class: 'p-trade-id' },
      el('b', {}, '$' + t.symbol.replace(/^\$/, '')),
      el('small', {}, agoText(t.at) + ' · ' + whenText(t.at))
    ),
    el('span', { class: 'p-trade-price' },
      el('strong', { class: t.side === 'buy' ? 'lp-positive' : 'lp-negative' }, usd(t.usd)),
      el('small', {}, Number.isFinite(t.coinQty) && t.coinQty > 0 ? amountText(t.coinQty) + ' $' + t.symbol.replace(/^\$/, '') : '')
    )
  );
}

function paintActivity() {
  const host = $('[data-panel]');
  host.replaceChildren();
  if (!wallet) return;
  host.setAttribute('aria-busy', 'true');

  /* Pools that already have liquidity and are not a bonding curve go first:
     GeckoTerminal indexes those, and it answers with zero rows for the curve. */
  const first = pickPools(coins, 6);
  const rest = coins.filter((c) => !first.includes(c));

  (async () => {
    const scanned = await scanActivity(wallet, first);
    host.replaceChildren();
    host.setAttribute('aria-busy', 'false');

    paintActivityRows(host, scanned.rows, scanned.window, coins.length);

    if (rest.length) {
      const label = 'Look in the other ' + rest.length + ' wXMR pool' + (rest.length === 1 ? '' : 's');
      const more = el('button', { class: 'lp-button lp-button-soft', type: 'button' }, label);
      more.addEventListener('click', async () => {
        more.disabled = true;
        more.textContent = 'Reading ' + rest.length + ' more pools…';
        const extra = await scanActivity(wallet, rest);
        host.replaceChildren();
        const merged = [...scanned.rows, ...extra.rows].sort((a, b) => b.at - a.at);
        paintActivityRows(host, merged, {
          ...scanned.window,
          from: earlier(scanned.window.from, extra.window.from),
          to: later(scanned.window.to, extra.window.to),
          tradesRead: scanned.window.tradesRead + extra.window.tradesRead,
          rowsFound: merged.length,
          poolsAnswered: scanned.window.poolsAnswered + extra.window.poolsAnswered,
          poolsWithTrades: scanned.window.poolsWithTrades + extra.window.poolsWithTrades,
          poolsEmpty: [...scanned.window.poolsEmpty, ...extra.window.poolsEmpty],
          poolsTotal: coins.length,
          failed: [...scanned.window.failed, ...extra.window.failed],
        }, coins.length);
      });
      host.append(more);
    }
  })();
}

const earlier = (a, b) => (a && b ? (a < b ? a : b) : a || b);
const later = (a, b) => (a && b ? (a > b ? a : b) : a || b);

function paintActivityRows(host, rows, w, poolsTotal) {
  const emptyNote = w.poolsEmpty.length
    ? el('p', {}, w.poolsEmpty.length + ' of the ' + w.poolsAnswered + ' pools read returned no recent trades (' +
        w.poolsEmpty.map((s) => '$' + s).join(', ') + '), so they contribute nothing here.')
    : null;

  host.append(el('div', { class: 'p-note' },
    el('strong', {}, 'This activity list is a window, not a history.'),
    el('p', {}, 'GeckoTerminal returns only the most recent trades per pool, so this covers the ' +
      count(w.tradesRead) + ' trades it still holds across ' + w.poolsWithTrades + ' of the ' + poolsTotal +
      ' wXMR pools on this site' +
      (w.from && w.to ? ', between ' + whenText(w.from) + ' and ' + whenText(w.to) : '') +
      '. Trades older than that, or in pools it does not index, are not counted here.'),
    emptyNote,
    w.failed.length ? el('p', { class: 'p-warn' },
      w.failed.length + ' pool read(s) failed: ' + w.failed.map((f) => '$' + f.symbol).join(', ') + '. Those pools are missing from this list, not treated as empty.') : null,
    el('p', { class: 'p-dim' }, 'wXMR trades on Solana are public transactions. There is nothing private about them to hide.')
  ));

  if (!rows.length) {
    host.append(el('div', { class: 'p-empty' },
      el('strong', {}, 'No trades in that window'),
      el('p', {}, w.tradesRead
        ? 'This wallet is not the sender on any of the ' + count(w.tradesRead) + ' recent trades GeckoTerminal still returns for those pools.'
        : 'No pool returned recent trades to search, so there was nothing to match this wallet against.'),
      el('p', { class: 'p-dim' }, 'That is not proof it never traded here. It means no trace of it survives in the window we can read.')
    ));
    return;
  }

  const gross = rows.reduce((s, r) => s + r.usd, 0);
  const coins = new Set(rows.map((r) => r.mint)).size;

  const buysOnly = rows.filter((r) => r.side === 'buy').length;
  host.append(el('div', { class: 'p-sum' },
    el('div', {}, el('small', {}, 'Trades in window'), el('b', {}, count(rows.length))),
    el('div', {}, el('small', {}, 'Bought / sold'), el('b', {}, buysOnly + ' / ' + (rows.length - buysOnly))),
    el('div', {}, el('small', {}, 'Coins touched'), el('b', {}, count(coins))),
    el('div', {}, el('small', {}, 'Gross USD'), el('b', {}, usd(gross)))
  ));

  host.append(el('div', { class: 'p-trades' }, ...rows.slice(0, 60).map(tradeRow)));
  if (rows.length > 60) {
    host.append(el('p', { class: 'p-source' }, 'Showing the 60 most recent of ' + count(rows.length) + ' matching trades.'));
  }
  host.append(el('p', { class: 'p-source' }, 'Trades from GeckoTerminal, read through this site’s /api/gt proxy. Sender address and signature are as reported there; each row links to Solscan.'));
}

/* ---------- launched ---------- */

function paintLaunched() {
  const host = $('[data-panel]');
  host.replaceChildren();
  if (!wallet) return;

  host.append(el('div', { class: 'p-empty' },
    el('strong', {}, 'No launches recorded'),
    el('p', {}, 'This page cannot yet prove that a coin was launched through this pad, so it does not claim any. Every coin on this site today was launched elsewhere.'),
    el('p', { class: 'p-dim' }, 'The launchpad program is not deployed, so there is no creator record on chain to check this address against. When it is, this tab will read the bonding curve creator field for each coin and show the ones that match.'),
    el('p', { class: 'p-dim' }, 'A wallet address on its own is not proof of authorship: anyone can point a page at any address.'),
    el('a', { class: 'lp-button lp-button-soft', href: 'plant.html' }, 'Create a coin')
  ));
}

/* ---------- shell ---------- */

function paintTabs() {
  const bar = $('[data-tabs]');
  bar.replaceChildren();
  for (const [id, label] of TABS) {
    const b = el('button', { class: 'lp-tab', type: 'button', 'aria-pressed': String(id === tab) }, label);
    b.addEventListener('click', () => {
      tab = id;
      paintTabs();
      render();
    });
    bar.append(b);
  }
}

function render() {
  document.title = (wallet ? shortAddress(wallet) : 'Profile') + ' — jamtis · Solana';
  if (tab === 'portfolio') paintPortfolio();
  else if (tab === 'activity') paintActivity();
  else paintLaunched();
}

async function load() {
  paintHeader();
  if (!wallet) {
    paintTabs();
    render();
    return;
  }

  $('[data-panel]').replaceChildren(el('div', { class: 'p-loading' }, 'Reading the wX market…'));
  const m = await market();
  coins = m.coins;
  marketError = m.error;
  fetchedAt = m.fetchedAt;

  $('[data-mktsrc]').replaceChildren(
    el('span', { class: 'badge ' + (m.error ? 'badge--dead' : 'badge--live') }, m.error ? 'Market feed down' : 'Live'),
    el('span', { class: 'p-dim' },
      m.error
        ? 'DexScreener did not answer. Holdings still show, but no coin can be priced.'
        : 'DexScreener · ' + count(coins.length) + ' wXMR-quoted coins' + (fetchedAt ? ' · ' + whenText(fetchedAt) : ''))
  );

  paintTabs();
  render();
}

/* Holdings are not re-read on a timer. Each pass costs one RPC read per known
   coin, and this site’s proxy answers a burst with 502s and then 429s, so an
   automatic refresh spends the read budget to redraw numbers that have not
   moved. The portfolio refreshes when the tab is opened or the reader asks. */
let refreshTimer = null;
function startTimers() {
  if (refreshTimer) return;
  refreshTimer = setInterval(async () => {
    /* Only the trade tape is worth re-reading on its own. It costs the trade
       feed, not the site's RPC read budget, and /api/gt caches for 45 s. */
    if (document.hidden || tab !== 'activity') return;
    const m = await market();
    if (!m.coins.length) return;
    coins = m.coins;
    render();
  }, 120000);
}

paintTabs();
load().then(startTimers);
