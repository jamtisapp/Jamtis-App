// Coin page: "Fees on this coin". Read-only: the creator fee pump stores for the coin,
// where the pad's program sends it, where it applies, and what the launch wallet holds.
import { t, number } from './i18n.js';
import { launchSplit, devHoldingBps, PROGRAM_VERSION, PUMP_FEES } from '../shared/builder.js';

const mint = new URLSearchParams(location.search).get('mint');
const pct = (bps) => number(bps / 100, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%';
const short = (a) => a.slice(0, 4) + '…' + a.slice(-4);
function node(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids.filter((k) => k != null));
  return n;
}
const link = (addr) => node('a', { href: 'https://solscan.io/account/' + addr, target: '_blank', rel: 'noopener' }, short(addr));

async function render() {
  if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return;
  const card = node('section', { class: 'bt-coin', 'aria-labelledby': 'bt-coin-title' }, node('h2', { id: 'bt-coin-title' }, t('bt.coinTitle')));
  const status = node('p', { class: 'lp-subtle' }, t('bt.coinReading'));
  card.append(status);
  const anchor = document.querySelector('[data-panel="holders"]')?.parentElement;
  if (anchor) anchor.after(card); else (document.querySelector('main') || document.body).append(card);
  let f;
  try { f = await (await import('../dist/transactions.js')).readCoinFees(mint); } catch { status.textContent = t('bt.coinError'); return; }
  if (!f) { status.textContent = t('bt.coinNotPump'); return; }
  status.remove();
  const own = f.creatorFeeBps > 0;
  card.append(node('p', {}, node('strong', {}, own ? t('bt.coinFee', { pct: pct(f.creatorFeeBps) }) : t('bt.coinSchedule', { pct: pct(PUMP_FEES.scheduleCreatorBps) }))));
  card.append(node('p', { class: 'lp-subtle' }, t('bt.taxWhere')));
  if (f.padCoin && own && f.creatorFeeBps >= 1 && f.creatorFeeBps <= 300) {
    const s = launchSplit(f.creatorFeeBps, { program: PROGRAM_VERSION });
    card.append(node('p', {}, t('bt.coinSplit', { creator: pct(s.deployer), liq: pct(s.liquidity), buy: pct(s.buyback), pad: pct(s.platform) }), ' ', link(f.payee)));
  } else {
    const who = node('span', {}); who.append(link(f.creator));
    card.append(node('p', {}, t('bt.coinNotPad'), ' ', who));
  }
  if (f.launchWallet && f.supply) {
    const bps = devHoldingBps(f.devBalance || '0', f.supply);
    card.append(node('p', {}, t('bt.devWallet', { pct: pct(bps) }), ' ', link(f.launchWallet)));
  } else if (f.padCoin) card.append(node('p', { class: 'lp-subtle' }, t('bt.devUnknown')));
}
render();
