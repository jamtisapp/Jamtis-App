// Home: the "Listed right now" card. Counts come from the same live market lists the app uses;
// if the server can't be reached the card says so instead of showing a number.
import { fetchMarkets } from './data.js';
import { t, ready, lang, nf } from './i18n.js';

await ready;
const ids = { xmr: '#hs-xmr', near: '#hs-near', zec: '#hs-zec' };
const res = await Promise.allSettled(Object.keys(ids).map((m) => fetchMarkets(m)));
let ok = 0;
Object.keys(ids).forEach((m, i) => {
  const r = res[i];
  if (r.status === 'fulfilled') { ok++; document.querySelector(ids[m]).textContent = nf().format(r.value.rows.length); }
});
const pill = document.querySelector('#hs-pill');
if (ok) {
  pill.className = 'pill live'; pill.textContent = t('pr.live');
  document.querySelector('#hs-asof').textContent = t('hs.asOf', { t: new Date().toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }) });
} else {
  pill.className = 'pill'; pill.textContent = t('hs.off');
}
