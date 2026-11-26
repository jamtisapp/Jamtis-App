// The one place the Solana side's origin is set. The Monero|Solana switch in
// the top bar and the terminal both read it. Local dev points at the Solana
// side's dev server; production stays empty (the switch shows Solana as not
// linked) until the domain exists.
// TODO: set when jamtis domain is registered.
const PROD_SOL_ORIGIN = ''

export const SOL_ORIGIN = /^(localhost|127\.0\.0\.1)$/.test(globalThis.location?.hostname ?? '') ? 'http://127.0.0.1:5187' : PROD_SOL_ORIGIN
