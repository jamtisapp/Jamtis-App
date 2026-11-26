import test from 'node:test';
import assert from 'node:assert/strict';
import { tradeHref, tradeParams, dexLinks, tokenIconSrc, selectDexPair } from '../../../web/js/token-links.js';
import { toCard, PAIRS } from '../../../web/js/term-data.js';
import { securityHeaders } from '../tools/security-headers.mjs';
const mint = '13GRfM9TUp4xv8H9Z8ephoGrXU1F59ems6YRNa3HkuLe';
const pool = '2ENJrU2BG5m7v6LpR1kPazEiTYPt4Zte69qgVG1UCaAS';

test('terminal routes round-trip exact mint and quote for every supported market', () => {
  for (const quote of Object.keys(PAIRS)) {
    const href = tradeHref(mint, quote);
    assert.deepEqual(tradeParams(new URL(href, 'https://jamtis.example/').search), { mint, quote });
    const card = toCard({ mint, symbol: 'SAME', name: 'Same ticker', icon: null }, PAIRS[quote]);
    assert.equal(card.quoteMint, PAIRS[quote].mint);
    assert.equal(card.icon, '/api/token-icon?mint=' + mint);
  }
});
test('invalid addresses and unsupported quotes cannot become routes or embedded hosts', () => {
  for (const m of ['javascript:alert(1)', '../../evil', 'https://evil.example', '<img>', '', null]) {
    assert.equal(tradeHref(m, 'wxmr'), null);
    assert.equal(tokenIconSrc({ mint: m }), null);
    assert.equal(dexLinks(m, null), null);
  }
  for (const quote of ['sol', 'near', 'xmr', '', null]) assert.equal(tradeHref(mint, quote), null);
  assert.equal(tradeParams('?mint=' + mint), null);
  assert.equal(tradeParams('?mint=nope&quote=zec'), null);
});
test('DexScreener embeds use the selected pair, fall back to the mint, and stay on its exact host', () => {
  assert.equal(dexLinks(mint, pool).page, 'https://dexscreener.com/solana/' + pool);
  const urls = dexLinks(mint, 'https://evil.example/path');
  assert.equal(urls.page, 'https://dexscreener.com/solana/' + mint);
  const embed = new URL(urls.embed);
  assert.equal(embed.origin, 'https://dexscreener.com');
  assert.equal(embed.searchParams.get('embed'), '1');
  const csp = securityHeaders()['content-security-policy'];
  assert.match(csp, /frame-src https:\/\/changenow\.io https:\/\/dexscreener\.com;/);
  assert.match(csp, /script-src 'self';/);
});

test('chart resolution cannot cross tokens, chains, or quote currencies', () => {
  const base = { chainId: 'solana', pairAddress: pool, baseToken: { address: mint }, quoteToken: { address: PAIRS.wxmr.mint }, liquidity: { usd: 10 } };
  const wrongQuote = { ...base, quoteToken: { address: PAIRS.zec.mint }, liquidity: { usd: 999999 } };
  const wrongToken = { ...base, baseToken: { address: pool } };
  const wrongChain = { ...base, chainId: 'ethereum' };
  assert.equal(selectDexPair([wrongQuote, wrongToken, wrongChain, base], mint, PAIRS.wxmr.mint), base);
  assert.equal(selectDexPair([wrongQuote], mint, PAIRS.wxmr.mint), null);
  assert.equal(selectDexPair([], mint, PAIRS.wxmr.mint), null);
  assert.throws(() => selectDexPair({}, mint, PAIRS.wxmr.mint), /Unexpected/);
});
