// SPDX-License-Identifier: MIT
/* Monerochanpad SDK. Zero runtime dependencies: it uses the platform's fetch.
 *
 *   import { MonerochanPad } from '@monerochanpad/sdk';
 *   const pad = new MonerochanPad({ baseUrl: 'https://<host>', apiKey });
 *   const coins = await pad.coins.list({ sort: 'mcap' });
 *
 * Building a transaction returns an unsigned build. Check it locally with
 * verify() from '@monerochanpad/sdk/verify' (needs @solana/web3.js, which you pass
 * in) before any wallet signs. The server never holds keys and never sends. */

export const API_PREFIX = '/api/v1';

/** Every route the SDK calls. Kept equal to the server's route table by a test. */
export const ROUTES = [
  ['GET', '/docs'], ['GET', '/openapi.json'], ['GET', '/params'], ['GET', '/coins'], ['GET', '/coins/{mint}'], ['GET', '/coins/{mint}/pools'],
  ['GET', '/coins/{mint}/trades'], ['GET', '/coins/{mint}/fees'], ['GET', '/coins/{mint}/quote'],
  ['GET', '/stats'], ['GET', '/leaderboards/{board}'],
  ['POST', '/launch/build'], ['POST', '/trade/build'], ['POST', '/claim/build'], ['POST', '/fees/push/build'],
  ['POST', '/keys'], ['POST', '/keys/list'], ['POST', '/keys/revoke'],
];

export class ApiError extends Error {
  constructor({ status, code, message, retryAfter = null }) {
    super(message);
    this.name = 'ApiError';
    /** HTTP status, or 0 when no response arrived. */
    this.status = status;
    /** Stable code from the API (invalid_param, rate_limited, refused, ...), or network / timeout. */
    this.code = code;
    /** Seconds, when the API sent Retry-After. */
    this.retryAfter = retryAfter;
  }
}

/** The exact text a wallet signs to manage API keys. Same as the server's keyMessage. */
export function keyMessage({ action, wallet, timestamp, nonce }) {
  return [
    'Monerochanpad API',
    `Action: ${action}`,
    `Wallet: ${wallet}`,
    `Timestamp: ${timestamp}`,
    `Nonce: ${nonce}`,
    'This signature only manages API keys. It cannot move funds.',
  ].join('\n');
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Base58 encode (Bitcoin alphabet). Encoding only; no secret ever passes through it. */
export function base58(bytes) {
  const b = Uint8Array.from(bytes);
  let zeros = 0;
  while (zeros < b.length && b[zeros] === 0) zeros++;
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  return '1'.repeat(zeros) + out;
}

function randomNonce() {
  const b = new Uint8Array(18);
  globalThis.crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const enc = encodeURIComponent;
function qs(q = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export class MonerochanPad {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl]  site origin, e.g. https://monerochanpad.example (the SDK adds /api/v1)
   * @param {string} [opts.apiKey]   optional mcp_… key; raises rate limits only
   * @param {typeof fetch} [opts.fetch]
   * @param {number} [opts.timeoutMs]
   */
  constructor({ baseUrl = '', apiKey, fetch: f = globalThis.fetch, timeoutMs = 20_000 } = {}) {
    if (typeof f !== 'function') throw new Error('No fetch available. Pass opts.fetch.');
    if (apiKey !== undefined && !/^mcp_[A-Za-z0-9_-]{43}$/.test(apiKey)) throw new Error('apiKey must look like mcp_…');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.apiKey = apiKey;
    this._fetch = f;
    this.timeoutMs = timeoutMs;

    this.coins = {
      list: (q) => this._get('/coins' + qs(q)),
      /** Every page of /coins, following `next`. */
      all: async function* all(q = {}) {
        let cursor;
        do {
          const page = await this._get('/coins' + qs({ ...q, cursor }));
          yield* page.data;
          cursor = page.next;
        } while (cursor);
      }.bind(this),
      get: (mint) => this._get(`/coins/${enc(mint)}`),
      pools: (mint) => this._get(`/coins/${enc(mint)}/pools`),
      trades: (mint, q) => this._get(`/coins/${enc(mint)}/trades` + qs(q)),
      fees: (mint) => this._get(`/coins/${enc(mint)}/fees`),
      quote: (mint, q) => this._get(`/coins/${enc(mint)}/quote` + qs(q)),
    };
    this.build = {
      launch: (body) => this._post('/launch/build', body),
      trade: (body) => this._post('/trade/build', body),
      claim: (body) => this._post('/claim/build', body),
      feesPush: (body) => this._post('/fees/push/build', body),
    };
    this.keys = {
      /**
       * Create an API key. `signMessage(bytes) -> Promise<Uint8Array>` is your wallet's
       * message signer (wallet-adapter signMessage, or nacl/noble with a Keypair).
       */
      create: async ({ wallet, signMessage, label }) => this._post('/keys', { ...(await this._signed('create-key', wallet, signMessage)), ...(label ? { label } : {}) }),
      list: async ({ wallet, signMessage }) => this._post('/keys/list', await this._signed('list-keys', wallet, signMessage)),
      revoke: async ({ wallet, signMessage, id }) => this._post('/keys/revoke', { ...(await this._signed(`revoke-key ${id}`, wallet, signMessage)), id }),
    };
  }

  params() { return this._get('/params'); }
  /** The OpenAPI 3.1 description of this API. (/docs is the same, as an HTML page.) */
  openapi() { return this._get('/openapi.json'); }
  stats() { return this._get('/stats'); }
  leaderboard(board) { return this._get(`/leaderboards/${enc(board)}`); }

  async _signed(action, wallet, signMessage) {
    if (typeof signMessage !== 'function') throw new Error('signMessage(bytes) is required.');
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const nonce = randomNonce();
    const sig = await signMessage(new TextEncoder().encode(keyMessage({ action, wallet, timestamp, nonce })));
    const bytes = sig?.signature ?? sig; // some wallets return { signature }
    if (!bytes || bytes.length !== 64) throw new Error('signMessage must return a 64-byte ed25519 signature.');
    return { wallet, timestamp, nonce, signature: base58(bytes) };
  }

  _get(path) { return this._request('GET', path); }
  _post(path, body) { return this._request('POST', path, body); }

  async _request(method, path, body) {
    const headers = { accept: 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await this._fetch(this.baseUrl + API_PREFIX + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new ApiError({ status: 0, code: timeout ? 'timeout' : 'network', message: timeout ? 'The API did not answer in time.' : 'Could not reach the API.' });
    }
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'));
      throw new ApiError({
        status: res.status,
        code: json?.error?.code ?? 'http_error',
        message: json?.error?.message ?? `The API answered ${res.status}.`,
        retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
      });
    }
    if (json === null) throw new ApiError({ status: res.status, code: 'bad_response', message: 'The API sent a response that is not JSON.' });
    return json;
  }
}
