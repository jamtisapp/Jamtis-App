import { PAIRS, getJson } from './term-data.js';
import { tradeParams, tokenIconSrc, dexLinks, selectDexPair } from './token-links.js';
import { wallet, watchDialogs } from './term-wallet.js';
import { ready, t, nf } from './i18n.js';
import './prefs.js';

await ready;
const $ = selector => document.querySelector(selector);
const params = tradeParams(location.search), pair = params && PAIRS[params.quote];
let coin = null, side = 'buy', loading = false, toastTimer;
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').hidden = true, 5000); }
const wal = wallet({ t, toast, onChange: ({ address }) => { $('#connect').textContent = address ? address.slice(0,4) + '…' + address.slice(-4) : t('wallet.connect'); } });
$('#connect').addEventListener('click', () => wal.toggle($('#connect')));
watchDialogs();
const number = (value, options) => value == null || !Number.isFinite(+value) ? '—' : nf(options).format(+value);
const usd = value => number(value, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2 });
let chartCheck = null, chartCheckedAt = 0;
function loadChart(force = false) {
  if (!coin || chartCheck || (!force && Date.now() - chartCheckedAt < 120_000)) return chartCheck;
  $('#chart-retry').hidden = true;
  chartCheck = (async () => {
    try {
      const pairs = await getJson('https://api.dexscreener.com/tokens/v1/solana/' + coin.mint, 12_000);
      const found = selectDexPair(pairs, coin.mint, pair.mint);
      const links = dexLinks(coin.mint, found?.pairAddress);
      $('#dex-link').href = links.page;
      $('#dex-chart').hidden = !found; $('#chart-state').hidden = !!found;
      if (found) {
        if ($('#dex-chart').getAttribute('src') !== links.embed) $('#dex-chart').src = links.embed;
      } else {
        $('#dex-chart').removeAttribute('src');
        $('#chart-message').textContent = `DexScreener has not indexed a ${pair.label} market for ${coin.symbol}. Trade controls remain available; chart history cannot be shown yet.`;
        $('#chart-retry').hidden = false;
      }
    } catch {
      if (!$('#dex-chart').getAttribute('src')) {
        $('#chart-state').hidden = false;
        $('#chart-message').textContent = 'Could not check DexScreener chart coverage. Retry or open the chart directly.';
        $('#chart-retry').hidden = false;
      }
    } finally { chartCheckedAt = Date.now(); chartCheck = null; }
  })();
  return chartCheck;
}
$('#chart-retry').addEventListener('click', () => loadChart(true));
function paintSide() {
  document.querySelectorAll('[data-side]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.side === side)));
  const unit = side === 'buy' ? 'SOL' : coin?.symbol || 'tokens';
  $('#amount-label').textContent = 'Amount in ' + unit; $('#amount-unit').textContent = unit;
  $('#amount-presets').hidden = side === 'sell';
  $('#review').textContent = side === 'buy' ? 'Review buy' : 'Review sell';
  $('#route').textContent = coin ? (side === 'buy' ? `SOL → ${pair.label} → ${coin.symbol}` : `${coin.symbol} → ${pair.label} → SOL`) : '';
  $('#trade-error').hidden = true;
}
document.querySelectorAll('[data-side]').forEach(button => button.addEventListener('click', () => { if (side === button.dataset.side) return; side = button.dataset.side; $('#amount').value = side === 'buy' ? '0.1' : ''; paintSide(); }));
$('#amount-presets').addEventListener('click', event => { const button = event.target.closest('[data-amount]'); if (button) $('#amount').value = button.dataset.amount; });
$('#trade-form').addEventListener('submit', async event => {
  event.preventDefault(); if (!coin || loading) return;
  const amount = $('#amount').value.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount) || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
    $('#trade-error').textContent = 'Enter an amount greater than zero.'; $('#trade-error').hidden = false; $('#amount').focus(); return;
  }
  loading = true; $('#review').disabled = true; $('#trade-error').hidden = true;
  try {
    const ui = await import('/js/transactions-ui.js');
    ui.openTrade({ mint: coin.mint, symbol: coin.symbol, side, amount, quoteMint: pair.mint, quoteLabel: pair.label });
  } catch (error) { $('#trade-error').textContent = 'Could not open the trade review. ' + error.message; $('#trade-error').hidden = false; }
  finally { loading = false; $('#review').disabled = false; }
});
async function load() {
  if (!params) { $('#name').textContent = 'Token not found'; $('#status').textContent = 'This trading link needs a valid token address and quote market. Return to Terminal to choose a token.'; $('#status').className = 'notice error'; return; }
  $('#retry').hidden = true;
  try {
    const data = await getJson('/api/census?' + new URLSearchParams({ quote: params.quote, mints: params.mint, limit: '1' }));
    const found = data.coins?.find(c => c.mint === params.mint && (!c.quoteMint || c.quoteMint === pair.mint));
    if (!found) throw new Error('This token is not listed in the selected quote market.');
    coin = found;
    document.title = `${coin.symbol} · Trade · jamtis`;
    $('#name').textContent = coin.name || coin.symbol; $('#symbol').textContent = `${coin.symbol} · ${pair.label} pair · Solana`;
    const image = new Image(); image.alt = ''; image.src = tokenIconSrc(coin); image.decoding = 'async';
    const fallback = () => $('#art').textContent = String(coin.symbol || '?').slice(0,2);
    image.onerror = fallback; image.onload = () => { if (image.naturalWidth <= 1) fallback(); };
    $('#art').replaceChildren(image);
    $('#explorer').href = 'https://solscan.io/token/' + coin.mint; $('#explorer').hidden = false;
    $('#price').textContent = number(coin.priceUsd, { style: 'currency', currency: 'USD', maximumSignificantDigits: 5 });
    $('#mcap').textContent = usd(coin.mcUsd); $('#liquidity').textContent = usd(coin.liqUsd); $('#volume').textContent = usd(coin.vol24Usd); $('#holders').textContent = number(coin.holders, { maximumFractionDigits: 0 });
    $('#change').textContent = coin.change24Pct == null ? '24h change unavailable' : number(coin.change24Pct / 100, { style: 'percent', signDisplay: 'always', maximumFractionDigits: 2 }) + ' · 24h';
    $('#change').className = coin.change24Pct == null ? '' : coin.change24Pct < 0 ? 'down' : 'up';
    if (!$('#dex-link').getAttribute('href')) $('#dex-link').href = dexLinks(coin.mint).page;
    $('#status').textContent = data.stale ? 'Market data is delayed. Review the current quote before signing.' : 'Solana mainnet · ' + pair.label + ' pair';
    $('#status').className = 'notice'; $('#workspace').hidden = false; paintSide(); loadChart();
  } catch (error) { $('#status').textContent = 'Market data unavailable. ' + error.message; $('#status').className = 'notice error'; $('#retry').hidden = false; }
}
if (pair) { document.body.dataset.m = pair.m; $('#back').href = $('#nav-terminal').href = 'terminal.html?quote=' + params.quote; }
$('#retry').addEventListener('click', load);
await load();
wal.connect({ silent: true });
setInterval(() => { if (coin && !document.hidden && !document.querySelector('dialog[open]')) load(); }, 30_000);
