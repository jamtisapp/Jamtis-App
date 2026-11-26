// Address-based links only: tickers are not unique token identities.
export const validMint = value => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
const QUOTES = new Set(['wxmr', 'zec', 'wnear']);
export function tradeHref(mint, quote) {
  return validMint(mint) && QUOTES.has(quote) ? 'trade.html?' + new URLSearchParams({ quote, mint }) : null;
}
export function tradeParams(search) {
  const params = new URLSearchParams(search), mint = params.get('mint'), quote = params.get('quote');
  return tradeHref(mint, quote) ? { mint, quote } : null;
}
export function tokenIconSrc(coin) {
  return validMint(coin.mint) && !coin.sample ? '/api/token-icon?' + new URLSearchParams({ mint: coin.mint, ...(coin.icon ? { u: coin.icon } : {}) }) : null;
}
export function dexLinks(mint, pair) {
  const address = validMint(pair) ? pair : mint;
  if (!validMint(address)) return null;
  const page = 'https://dexscreener.com/solana/' + address;
  return { page, embed: page + '?embed=1&theme=dark&chartTheme=dark&trades=0&info=0&loadChartSettings=0' };
}

export function selectDexPair(pairs, mint, quoteMint) {
  if (!Array.isArray(pairs)) throw new Error('Unexpected chart data.');
  return pairs.filter(p => p.chainId === 'solana' && p.baseToken?.address === mint && p.quoteToken?.address === quoteMint && validMint(p.pairAddress))
    .sort((a, b) => (Number(b.liquidity?.usd) || 0) - (Number(a.liquidity?.usd) || 0))[0] || null;
}
