// HTTP shell. Node's own http server, no framework, no dependencies.

import http from 'node:http'
import crypto from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DB_PATH,
  OWNER_BALANCE_PK,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  DEFAULT_CREATOR_BPS,
  FEES,
  MAX_CREATOR_BPS,
  MAX_TOTAL_BUY_BPS,
  MIN_BUY_ATOMIC,
  SYMBOL_EXCLUSIVE,
  UNPAID_MARKETS_PER_CLIENT,
  NETWORK,
  NETWORK_BYTE,
  PORT,
  TOKENS_PER_UNIT,
  WALLET_MODE,
  WATCH_INTERVAL_MS,
  CURVE_DEFAULTS,
  MODES,
  DEFAULT_MODES,
  LISTEN_HOST,
  ONRAMP,
  REFUNDS_PER_MARKET_PER_HEIGHT,
  SEALED_DEFAULTS,
  SWAP_WIDGET,
} from './config.js'
import { OnRamp, makeSwapProvider } from './onramp.js'
import { swapDeskFromEnv } from './swap.js'
import { POINTS_PER_MILLI_XMR, TIERS } from './rewards.js'
import { buildManifest, describeGuardians, matchesPublic, publicManifest, signManifest, verifyManifest } from './guardians.js'
import { openDb } from './db.js'
import { RateLimiter, classify } from './ratelimit.js'
import { Book, HttpError, moneroUri } from './book.js'
import { makeWallet } from './wallet.js'
import { nettypeGate } from './safety.js'
import { ReservesUnavailable, reporterFor } from './reserves.js'
import { Directory, DirectoryError, OVERRIDABLE_FIELDS, openDirectory } from './directory.js'
import { probeBatch } from './probe.js'
import { platformBpsFor, quoteBuy, quoteSell, spotPrice } from './curve.js'
import { INTERVAL_IDS, aggregate, candleWindow, summarise } from './ohlc.js'
import { unhex } from '../shared/ops-codec.js'
import { accountsFromEnv } from './accounts.js'
import { ACCOUNT_LINK_HEADER, SECOND_FACTOR_HEADER } from './protections.js'
import { positionsRoute } from './positions.js'
import { socialFromEnv } from './social.js'
import { projectHolders } from './holders.js'
import { Media, MediaError } from './media.js'
import { MOONERO_SOURCES, PriceFeed, SOL_SOURCES } from './price.js'
import { trenchesView } from './trenches.js'

// One shared quote cache: at most one upstream fetch a minute, whoever asks.
const xmrUsd = new PriceFeed({ ttlMs: 60_000 })
// The terminal ticker (XMR, SOL, $MOONERO). Fetched here so the page itself
// never calls a third party; each figure names its sources.
const defaultTicker = {
  xmr: xmrUsd,
  sol: new PriceFeed({ ttlMs: 60_000, sources: SOL_SOURCES, range: { min: 1, max: 10_000 } }),
  moonero: new PriceFeed({ ttlMs: 60_000, sources: MOONERO_SOURCES, range: { min: 1e-12, max: 1_000 } }),
}

const trenchCache = new WeakMap()

/** The trenches view for a book, shared for 1.5 s by every reader (poll or stream). */
export function cachedTrenches(book, now = Date.now()) {
  const hit = trenchCache.get(book)
  if (hit && now - hit.at < 1_500) return hit.view
  const view = trenchesView(book, { now })
  trenchCache.set(book, { at: now, view })
  return view
}

/* Server-sent events for the terminal. One timer per book however many
 * clients listen; each event is the full view (small: one row per coin), sent
 * only when it differs from the last one. At most 300 listeners per book. */
const trenchHubs = new WeakMap()
export const TRENCH_STREAM = Object.freeze({ TICK_MS: 1_500, HEARTBEAT_MS: 15_000, MAX_CLIENTS: 300 })
function streamTrenches(req, res, book) {
  let hub = trenchHubs.get(book)
  if (!hub) trenchHubs.set(book, (hub = { clients: new Set(), last: '', timer: null, beat: 0 }))
  if (hub.clients.size >= TRENCH_STREAM.MAX_CLIENTS) {
    send(res, 503, { success: false, error: 'too many live listeners; poll /api/trenches instead' })
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' })
  res.write('retry: 3000\n\n')
  if (hub.last) res.write(`data: ${hub.last}\n\n`)
  hub.clients.add(res)
  const tick = () => {
    let body
    try {
      body = JSON.stringify({ success: true, data: cachedTrenches(book) }, jsonReplacer)
    } catch {
      return
    }
    const changed = body.replace(/"generatedAt":\d+/, '') !== hub.last.replace(/"generatedAt":\d+/, '')
    hub.beat += TRENCH_STREAM.TICK_MS
    for (const c of hub.clients) {
      if (changed) c.write(`data: ${body}\n\n`)
      // A named event, so the page knows its unchanged view is still current.
      else if (hub.beat >= TRENCH_STREAM.HEARTBEAT_MS) c.write('event: ping\ndata: {}\n\n')
    }
    if (changed) hub.last = body
    if (hub.beat >= TRENCH_STREAM.HEARTBEAT_MS) hub.beat = 0
  }
  if (!hub.last) tick()
  hub.timer ??= setInterval(tick, TRENCH_STREAM.TICK_MS)
  hub.timer.unref?.()
  req.on('close', () => {
    hub.clients.delete(res)
    if (!hub.clients.size) {
      clearInterval(hub.timer)
      hub.timer = null
      hub.last = ''
    }
  })
}

/** One ticker entry: a fresh price with its sources, or null with the reason. */
export async function tickerEntry(feed, { now = Date.now(), maxAgeMs = 10 * 60_000 } = {}) {
  const q = await feed.get()
  const fresh = Boolean(q?.available) && now - q.at < maxAgeMs
  return {
    usd: fresh ? q.usd : null,
    at: q?.at ?? 0,
    available: fresh,
    sources: fresh ? (q.sources ?? []).map((s) => s.name) : [],
  }
}

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const WEB_ROOT = join(ROOT, 'web')
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
}
/** The only files outside web/ the browser may load: the shared op codec and
 *  the shared link rules (one validator for the form and the book). */
const SHARED_FILES = new Map([
  ['/shared/ops-codec.js', join(ROOT, 'shared', 'ops-codec.js')],
  ['/shared/links.js', join(ROOT, 'shared', 'links.js')],
  ['/shared/slippage.js', join(ROOT, 'shared', 'slippage.js')],
  ['/shared/referral-alias.js', join(ROOT, 'shared', 'referral-alias.js')],
])
/** The standalone verifier users download and run with node. Named one by
 *  one: `.mjs` is not a served extension, so nothing else under web/ with it
 *  is reachable. */
const DOWNLOAD_FILES = new Map([['/verify.mjs', join(WEB_ROOT, 'verify.mjs')]])
/** One path segment: no dot-led names, no encodings, separators, drive or
 *  stream colons, short-name tildes, spaces or trailing dots. */
const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/

/** BigInt is not JSON, and rounding money into a Number is not an option. */
const jsonReplacer = (_key, value) => (typeof value === 'bigint' ? value.toString() : value)

export function createServer({ db, wallet, book, directory, onramp = null, limiter = new RateLimiter(), accounts = null, social = null, swaps = null, media = null, ticker = defaultTicker }) {
  if (book && media) book.media = media
  // Unpaid market claims per client pseudonym (red team M5). Memory only.
  const unpaidClaims = new Map()
  // Part A's second factor and alerts drive part B's gates. Only when both
  // exist (XMRPAD_ACCOUNTS on and the accounts service configured); without
  // part A the protections keep refusing every proof, so no key can turn the
  // second factor on. Email change is part A's own (docs/accounts.md).
  if (accounts && book?.protections) {
    accounts.payoutFactorRequired = (accountPk) => book.protections.state(accountPk).secondFactor
    book.protections.attach({
      verifySecondFactor: (accountPk, proof, digestHex) => accounts.verifySecondFactor(accountPk, proof, digestHex),
      alert: (accountPk, kind, details) => accounts.alert(accountPk, kind, details),
    })
  }
  return http.createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff')
    // A fixed base: the Host header is the client's to write, and an invalid
    // one made new URL() throw outside any handler.
    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      send(res, 400, { success: false, error: 'bad request' })
      return
    }
    try {
      if (url.pathname.startsWith('/api/')) {
        // Rate limiting guards the API only. Static files are one disk read
        // behind a cache; the API is wallet calls and database writes.
        const verdict = limiter.take(req, classify(url.pathname, req.method ?? 'GET'))
        if (!verdict.ok) {
          res.setHeader('retry-after', String(verdict.retryAfterSec))
          send(res, 429, {
            success: false,
            error: `rate limited; retry in ${verdict.retryAfterSec}s`,
          })
          return
        }
        // Live trenches: one shared computation per book every 1.5 s (the same
        // cache /api/trenches uses), pushed only when it changed.
        if (url.pathname === '/api/trenches/stream' && (req.method ?? 'GET') === 'GET') {
          streamTrenches(req, res, book)
          return
        }
        // ===== BEGIN /api/account/* (account logins and sessions, part A; server/accounts.js) =====
        //
        // Behind XMRPAD_ACCOUNTS: with it off `accounts` is null and every
        // path here is the same 404 as any unknown route. The module answers
        // in JSON only and checks Origin, the session cookie and the CSRF
        // header itself (docs/accounts.md).
        if (url.pathname === '/api/account' || url.pathname.startsWith('/api/account/')) {
          if (!accounts) throw new HttpError(404, `no route for ${req.method ?? 'GET'} ${url.pathname}`)
          const out = await accounts.handle(req, url, { limiter })
          for (const [name, value] of Object.entries(out.headers)) res.setHeader(name, value)
          send(res, out.status, out.body)
          return
        }
        // ===== END /api/account/* =====
        // ===== BEGIN social: /api/u/* /api/chat/* (profiles + chat on the universe server; server/social.js) =====
        //
        // Behind XMRPAD_SOCIAL: with it off `social` is null and every path
        // here is the same 404 as any unknown route. Forwards four request
        // headers and nothing that identifies the connection. /api/social/*
        // and /api/dm/* (frens, DMs) stay the ordinary 404 until DMs ship.
        if (social?.matches(url.pathname)) {
          await social.forward(req, res, url)
          return
        }
        // ===== END social =====
        if (url.pathname === '/api/media' && req.method === 'POST') {
          if (!media) throw new HttpError(404, 'this server does not store pictures')
          let body
          try {
            body = JSON.parse((await readBody(req, 700_000)).toString('utf8') || '{}')
          } catch (err) {
            if (err instanceof HttpError) throw err
            throw new HttpError(400, 'request body is not valid JSON')
          }
          const b64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : ''
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new HttpError(400, 'the picture must be sent as base64')
          let stored
          try {
            stored = media.storeContent({
              kind: String(body.kind ?? ''),
              bytes: Buffer.from(b64, 'base64'),
              declaredType: typeof body.type === 'string' ? body.type : '',
            })
          } catch (err) {
            if (err instanceof MediaError) throw new HttpError(err.status, err.message)
            throw err
          }
          send(res, 200, { success: true, data: { url: stored.url, sha256: stored.sha256, type: stored.type, width: stored.width, height: stored.height, bytes: stored.bytes } })
          return
        }
        const result = await route(req, res, url, { db, wallet, book, directory, onramp, limiter, unpaidClaims, accounts, swaps, ticker })
        if (result !== undefined) send(res, 200, { success: true, data: result })
        return
      }
      // The signed rules document, unwrapped so it can be saved and verified
      // as is (tools/verify-rules.mjs). ?version=N returns that version alone.
      if (url.pathname === '/rules.json') {
        send(res, 200, rulesDocument(book, url))
        return
      }
      if (url.pathname.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = media?.readContent(url.pathname.slice('/media/'.length))
        if (!file) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end('not found')
          return
        }
        // The name is the hash of the bytes, so the file never changes.
        res.writeHead(200, {
          'content-type': file.type,
          'content-length': file.bytes.length,
          'cache-control': 'public, max-age=31536000, immutable',
          'content-security-policy': "default-src 'none'; sandbox",
          'cross-origin-resource-policy': 'same-origin',
        })
        res.end(req.method === 'HEAD' ? undefined : file.bytes)
        return
      }
      // social (XMRPAD_SOCIAL): /u/@handle is the profile page; off, both are a 404
      const socialPage = social?.page(url)
      if (socialPage?.redirect) {
        res.writeHead(302, { location: socialPage.redirect, 'cache-control': 'no-store' })
        res.end()
        return
      }
      await serveStatic(req, res, socialPage?.serve ?? (url.pathname === '/rules' ? '/rules.html' : url.pathname), social)
    } catch (err) {
      if (res.headersSent) {
        console.error(`[xmrpad] ${req.method} ${url.pathname} failed after the response began:`, err)
        res.destroy()
        return
      }
      sendError(req, res, url, err)
    }
  })
}

/**
 * Authored errors (HttpError, DirectoryError) carry a message written for the
 * user and go out as they are. Anything else is a bug or an environment
 * failure whose message can carry file paths, SQL or node addresses: the
 * client gets a generic line and a request id, and the detail goes to the log
 * under the same id. Every 5xx is logged with its id and any private detail.
 */
function sendError(req, res, url, err) {
  const authored = err instanceof HttpError || err instanceof DirectoryError
  const status = authored ? err.status : 500
  if (status < 500) {
    send(res, status, { success: false, error: String(err.message ?? err) })
    return
  }
  const requestId = crypto.randomBytes(8).toString('hex')
  console.error(
    `[xmrpad] ${requestId} ${req.method} ${url.pathname} -> ${status}${err?.detail ? ` (${err.detail})` : ''}:`,
    err,
  )
  send(res, status, {
    success: false,
    error: authored ? String(err.message ?? err) : 'internal error; quote the request id if you report it',
    requestId,
  })
}

// `db` must be destructured here. It was missing, so /api/recovery-manifest —
// the guardians' entire input if the operator disappears — threw "db is not
// defined" on every call and had never once worked. Found by the red team;
// test/wiring.test.js now calls the route over HTTP so it cannot regress.
async function route(req, res, url, { db, wallet, book, directory, onramp, limiter, unpaidClaims = new Map(), accounts = null, swaps = null, ticker = defaultTicker }) {
  const p = url.pathname
  const method = req.method ?? 'GET'

  // One-tap SOL/USDC swaps and the Solana RPC proxy (server/swap.js,
  // docs/onramp.md). Off (XMRPAD_ONRAMP not trocador|exolix|mock): `swaps` is
  // null and these paths are the ordinary 404.
  if (swaps?.matches(p)) {
    return swaps.route(p, method, url, {
      req,
      limiter,
      readJson: () => readJson(req),
      opAuth: () => opAuth(req),
      requireOperator: () => requireOperator(req),
    })
  }

  // ---------- directory ----------
  //
  // A mirror of the Monerica directory with a correction layer on top. Entries
  // keep a link to the page they came from; nothing here claims to be original
  // research, and nothing a visitor submits is applied until it is reviewed.

  if (p === '/api/directory' && method === 'GET') {
    const entries = directory.list({
      q: url.searchParams.get('q') ?? '',
      category: url.searchParams.get('category') ?? '',
      onlyLive: url.searchParams.get('live') === '1',
      onlyStale: url.searchParams.get('stale') === '1',
      limit: clampInt(url.searchParams.get('limit'), 60, 1, 200),
      offset: clampInt(url.searchParams.get('offset'), 0, 0, 1e6),
    })
    return { entries, counts: directory.counts(), attribution: ATTRIBUTION }
  }

  if (p === '/api/directory/entry' && method === 'GET') {
    const entry = directory.entry(required(url, 'slug'))
    if (!entry) throw new HttpError(404, 'no such directory entry')
    return {
      entry,
      // The public sees accepted corrections without who sent them; the
      // operator sees the whole queue for this entry.
      corrections: isOperator(req)
        ? directory.submissions({ status: '', slug: entry.slug, limit: 50 })
        : directory.publicCorrections({ slug: entry.slug, limit: 50 }),
      editableFields: OVERRIDABLE_FIELDS,
      attribution: ATTRIBUTION,
    }
  }

  if (p === '/api/directory/categories' && method === 'GET') return directory.categories()

  if (p === '/api/directory/submission' && method === 'POST') {
    const body = await readJson(req)
    return directory.submit({
      slug: body.slug,
      field: body.field,
      newValue: body.newValue,
      evidenceUrl: body.evidenceUrl,
      note: body.note,
      submitter: body.submitter,
    })
  }

  if (p === '/api/directory/submissions' && method === 'GET') {
    // Unreviewed corrections and submitter names are the operator's
    // (audit/leak-audit.md, owner decision 4). The public gets accepted
    // corrections only, without submitter, note or reviewer.
    const slug = url.searchParams.get('slug') ?? ''
    const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500)
    const status = url.searchParams.get('status')
    if (isOperator(req)) return directory.submissions({ status: status ?? 'pending', slug, limit })
    if (status !== null && status !== 'accepted') {
      throw new HttpError(401, 'only accepted corrections are public; the review queue needs the operator token')
    }
    return directory.publicCorrections({ slug, limit })
  }

  if (p === '/api/directory/review' && method === 'POST') {
    requireOperator(req)
    const body = await readJson(req)
    return directory.review({
      id: body.id,
      decision: body.decision,
      reviewer: body.reviewer,
      reviewNote: body.reviewNote,
    })
  }

  // Operator only: move kept platform fees into the operator's own balance.
  if (p === '/api/ops/earnings/sweep' && method === 'POST') {
    requireOperator(req)
    return book.balances.sweepPlatformEarnings({ ownerPk: OWNER_BALANCE_PK })
  }

  if (p === '/api/directory/probe' && method === 'POST') {
    requireOperator(req)
    const body = await readJson(req)
    return probeBatch(directory, { limit: clampInt(body.limit, 10, 1, 50) })
  }

  if (p === '/api/health' && method === 'GET') {
    // Fail closed (503): a health read that cannot see the wallet or, for a
    // real wallet, the daemon must not answer with reassuring numbers.
    // Two views (audit/leak-audit.md): the public one carries what the web UI
    // reads and the trust headline; the operator one (x-operator-token) adds
    // node URLs, wallet balances, the ops log, payout queues and the rest.
    const operator = isOperator(req)
    let info
    try {
      info = await wallet.info()
    } catch (err) {
      throw new HttpError(503, 'health unknown: the wallet cannot be read', String(err.message ?? err))
    }
    const solvency = await book.safety.liveSolvency(book)
    const liabilitiesNow = book.liabilitiesAtomic()
    const full = {
      ok: true,
      /** Book-wide: wallet (+ vault) against everything owed, read live.
       *  solvent:false means new money is refused and exits stay open. */
      solvency,
      /** Halt state, deposit and liability caps, the nettype gate result and
       *  the two-daemon quorum. See server/safety.js. */
      safety: book.safety.status({ liabilitiesAtomic: liabilitiesNow }),
      /** The ops log, snapshots and the last reconciliation; every failing
       *  check is also a freeze under safety.freezes. See server/reconcile.js. */
      recovery: book.recovery?.status() ?? null,
      network: NETWORK,
      networkByte: NETWORK_BYTE,
      wallet: info,
      simulated: info.simulated === true,
      confirmationsRequired: book.depositConfirmations,
      /** A note can be sold only once the deposit behind it has this many
       *  confirmations: the guard against a deposit being reorganised away
       *  after it was paid out. Monero targets two-minute blocks. */
      exitFinalityConfirmations: book.exitFinality,
      depositToSellable: {
        blocks: book.exitFinality,
        approxMinutes: book.exitFinality * 2,
        note: `A buy fills after ${book.depositConfirmations} confirmations and becomes sellable after ${book.exitFinality}.`,
      },
      /** The static floor. The figure in force is minBuy below, which is
       *  derived from live fees; this stays for old clients. */
      minBuyAtomic: MIN_BUY_ATOMIC,
      minBuy: (() => {
        const q = book.minBuyQuote()
        return { atomic: q.atomic, basis: q.basis, note: q.note }
      })(),
      tokensPerUnit: TOKENS_PER_UNIT,
      // createAtomic as the active signed rules charge it (server/rules.js).
      fees: { ...FEES, createAtomic: book.createFeeAtomic ?? FEES.createAtomic },
      /** The creator-fee ceiling (fees-6pct): a creator may add up to
       *  maxCreatorBps on top of the platform fee, maxTotalBuyBps in all. */
      maxTotalBuyBps: book.maxTotalBps ?? MAX_TOTAL_BUY_BPS,
      maxCreatorBps: book.creatorMaxBps ?? MAX_CREATOR_BPS,
      /** The LP cut a market created now locks for its pool trades (always
       *  0: liquidity providers earn no fee share), and the creator part a
       *  pool trade can charge under the ceiling (5% at standard terms). */
      poolLpBps: book.poolLpBps ?? 0n,
      maxPoolCreatorBps: (book.maxTotalBps ?? MAX_TOTAL_BUY_BPS) - FEES.buyBps - (book.poolLpBps ?? 0n),
      /** The dynamic LP fee a market created now locks for its pool trades
       *  (docs/liquidity-pool-fees.md "Launchpad pools"), from the ACTIVE
       *  signed rules; null while they do not carry it. The creator picks
       *  one of baseTiersBps as `fees.lpBaseFeeBps` (default defaultBaseBps). */
      poolLpFee: book.activeRules?.poolLpFee ?? null,
      /** The signed rules in force and any change waiting out its notice. GET /rules.json. */
      rules: book.rulesStatus(),
      // 'test' during a declared public test phase: pages say rules and limits can change at any time.
      phase: book.activeRules?.phase?.mode === 'test' ? 'test' : 'live',
      /** fees.buyBps is the platform fee on EVERY trade, buy and sell, curve
       *  and pool. The standard launch adds defaultCreatorBps for the creator. */
      platformBps: FEES.buyBps,
      /** The terminal fee in force: on top of the pad fee, only on trades signed with venue 'terminal'. */
      terminalBps: book.terminalBps ?? 0n,
      defaultCreatorBps: book.defaultCreatorBps ?? DEFAULT_CREATOR_BPS,
      feeSplitNames: ['creator', 'rewards'],
      /** Whether a live market's ticker blocks re-registration. Disclosed so
       *  a creator learns the rules before paying, not from a 409. */
      symbolExclusive: SYMBOL_EXCLUSIVE,
      /** The policy, never the participants: no addresses, no counts. */
      rateLimit: limiter.status(),
      /**
       * The exit fee actually in force, and what it is derived from.
       *
       * `fees.exitAtomic` above is only the last-resort constant. Reporting it
       * as though it were the charge is how the hostile drill kept flagging a
       * loss after the meter had been fixed: it was reading the fallback, not
       * the price. Anything asking what an exit costs must read this.
       */
      exitFee: book.exitFeeHealth(),
      daemon: book.daemon.status(),
      /** Every payout owed but not yet delivered (exits, refunds, change,
       *  dividend claims), from the outbox. `retryable` settle on a later
       *  tick; `needsReview` may already have been sent (a lost wallet
       *  response, or a crash mid-send) and are never resent automatically. */
      unpaidPayouts: (() => {
        const u = book.unpaidPayouts()
        return { ...u, owedAtomic: String(u.owedAtomic) }
      })(),
      /** Payout throughput (docs/payouts.md): queue depth by status, time
       *  from debt to paid (p50/p90/p99/max and the last 50, with batch
       *  size), whether same-tick payouts are batched, and the hot float's
       *  output count against its split target. */
      payouts: book.payoutMetrics(),
      /** The checkpoint trail and the last incident, if one ever happened.
       *  A frozen market also says so on its own token read. */
      reorg: book.reorgWatch.status(),
      /** Where the reserve lives. "NO VAULT" in this field is the honest
       *  admission that the operator can spend everything alone. */
      custody: book.custody.status({
        hotBalanceAtomic: info.unlockedAtomic ?? null,
        liabilitiesAtomic: book.liabilitiesAtomic(),
      }),
      curveDefaults: CURVE_DEFAULTS,
      /** Every market graduates when its curve reserve reaches this; a new
       *  market's graduateAt is derived from it and cannot be chosen. */
      graduationReserveAtomic: book.graduationReserveAtomic,
      /** Each market's fees are fixed at creation and never change for it;
       *  platformBps above is what a market created now locks in. */
      feesLockedAtCreation: true,
      modes: MODES,
      defaultModes: DEFAULT_MODES,
      /** Sealed-bid rules (red team A8): the window floor, that every sealed
       *  bid must carry a price limit, and the refund cap that also bounds
       *  how many excluded bids are refunded per block. */
      sealed: { ...SEALED_DEFAULTS, refundsPerMarketPerHeight: REFUNDS_PER_MARKET_PER_HEIGHT },
      operatorPk: book.receipts.operatorPk,
      /** Liquid NFTs (docs/backed-characters.md): on and in force under the
       *  signed rules, which already publish characters.mode. */
      liquidNfts: { enabled: book.characters.enabled },
      /** Optional logins (passkey, email + password + TOTP); docs/accounts.md. */
      accounts: accounts?.status() ?? { enabled: false, mailEnabled: false },
      onramp: onramp
        ? { enabled: true, ...onramp.disclosure() }
        : { enabled: false, note: 'This book takes Monero only. Buyers must arrive holding XMR.' },
      /** The third-party "swap from SOL" box (docs/onramp.md Phase 1): the
       *  affiliate id is already public in the iframe's URL. */
      swapWidget: { provider: SWAP_WIDGET.provider, linkId: SWAP_WIDGET.linkId },
      rewards: {
        tiers: TIERS,
        pointsPerMilliXmr: POINTS_PER_MILLI_XMR,
        redeemable: false,
        note: 'Points set your fee discount and tier. They are never redeemable for Monero.',
      },
      /** XMR referral payouts (docs/fees.md): the shares a market created now locks. */
      referrals: {
        platformShareBps: book.referralPlatformShareBps,
        createShareBps: book.referralCreateShareBps,
        owedAtomic: String(book.referrals.totalOwedAtomic()),
        note: "Paid in XMR out of the platform's cut, never added to what a trader pays. Bound per key with a signed REFERRAL_BIND before the key's first trade.",
      },
    }
    return operator ? full : publicHealth(full)
  }

  // ---------- receipts and published liabilities ----------
  //
  // What a holder keeps if this server disappears. A receipt is signed by the
  // operator and names the Monero transaction that paid for the position; the
  // liability root commits to every outstanding note so the total owed cannot
  // be rewritten after the fact.

  if (p === '/api/receipt' && method === 'GET') {
    const receipt = book.receipts.forNote(required(url, 'owner'), required(url, 'rho'))
    if (!receipt) throw new HttpError(404, 'no receipt exists for that note')
    return receipt
  }

  if (p === '/api/receipts' && method === 'GET') {
    return book.receipts.forOwner(required(url, 'owner'))
  }

  if (p === '/api/rules' && method === 'GET') return rulesDocument(book, url)

  if (p === '/api/rules/history' && method === 'GET') {
    return { operatorPk: book.rules.operatorPk, history: book.rules.history() }
  }

  if (p === '/api/rules/pending' && method === 'GET') {
    return { activeVersion: book.rules.active()?.version ?? null, pending: book.rules.pendingView() }
  }

  if (p === '/api/liability-root' && method === 'GET') {
    const latest = book.receipts.latestRoot()
    if (!latest) throw new HttpError(404, 'no liability root has been published yet')
    const history = book.receipts.verifyHistory()
    return {
      ...latest,
      signatureValid: book.receipts.verifyRootSignature(latest),
      /** Every published root re-checked: signatures valid, and each V2 root
       *  names the one before it. A break means history was edited. */
      chainValid: history.ok,
      chain: history,
      note: 'Every outstanding note is hashed into this root. Ask for a proof that yours is in it, and check the reserve covers the total. From version 2 each root is signed together with prevRoot, the root published before it.',
    }
  }

  /**
   * The recovery manifest: who is owed what, with proofs, signed.
   *
   * Published openly rather than held for an emergency. A recovery plan nobody
   * has ever seen is a promise; one anybody can download and check today is a
   * commitment. It also means the format gets exercised in normal operation
   * instead of being discovered broken on the worst day.
   */
  if ((p === '/api/recovery-manifest' || p === '/api/recovery-manifest/guardian') && method === 'GET') {
    // Two signed copies of one build (server/guardians.js): the public one
    // publishes each payout address only as a row-bound hash; the guardian
    // copy, with the real addresses, is operator-only and is what guardians
    // pay from.
    const guardian = p === '/api/recovery-manifest/guardian'
    if (guardian) requireOperator(req)
    const notes = book.receipts.outstandingNotes()
    const addresses = new Map()
    for (const note of notes) {
      // In-app balances, and anything that arrived by transfer with a
      // recovery address (server/balances.js). null: not one of those.
      const moved = book.balances?.manifestAddress(note) ?? null
      if (moved) {
        addresses.set(moved.key, moved.address)
        continue
      }
      // A character's leaf is `char:<characterId>`; its address is the
      // refund address of the order that delivered it to its holder.
      if (note.rho.startsWith('char:')) {
        addresses.set(`${note.ownerPk}:${note.rho}`, book.characters.addressFor(note.rho.slice(5)))
        continue
      }
      // A liquidity position's leaf is `lp:<lpRho>`; its address is the one
      // given on the deposit that opened it.
      const rho = note.rho.startsWith('lp:') ? note.rho.slice(3) : note.rho
      const order = db
        .prepare('SELECT refund_to FROM orders WHERE buyer_pk = ? AND rho = ?')
        .get(note.ownerPk, rho)
      // buildManifest looks a provider up by `<ownerPk>:<lpRho>`, without the
      // `lp:` prefix; keyed by the leaf's rho it found nothing, and every
      // provider was listed with no payout address.
      addresses.set(`${note.ownerPk}:${rho}`, order?.refund_to ?? '')
    }
    const asset = url.searchParams.get('asset')
    const markets = book.markets().filter((m) => !asset || m.assetId === asset)
    // A creator's unclaimed fee balance is owed like any holder's position,
    // so a recovery pays it too: one row per key that is owed, the active
    // creator first. After a role handover the previous key keeps what was
    // credited before it took effect, so it can have a row of its own.
    const creators = new Map()
    const manifestHeight = await wallet.height()
    for (const m of markets) {
      const rows = book
        .creatorEntitlements(m, manifestHeight)
        .filter((e) => e.owedAtomic > 0n)
        .map((e) => ({ ownerPk: e.pk, owedAtomic: e.owedAtomic, payoutAddress: book.creatorFees.lastAddress(m.assetId, e.pk) }))
      if (rows.length) creators.set(m.assetId, rows)
    }
    const built = buildManifest({
      network: NETWORK,
      operatorPk: book.receipts.operatorPk,
      markets,
      notes: asset ? notes.filter((n) => n.assetId === asset) : notes,
      addresses,
      creators,
      // Book-wide, so only on a whole-book manifest.
      referrers: asset ? [] : book.referrals.owedRows(),
      // Character balances (creator, collector, held sale proceeds, residue):
      // book-wide rows, so only on a whole-book manifest.
      characterBalances: asset ? [] : book.characters.manifestBalances(),
      height: await wallet.height(),
      // The reason is signed with the operator key, so only the operator
      // writes it: an open ?reason= let anybody obtain a signed manifest
      // carrying their own text ("operator gone, send XMR to ...").
      reason: (isOperator(req) && url.searchParams.get('reason')) || 'published routinely',
    })
    const pub = signManifest(publicManifest(built), book.receipts.key)
    const note = 'Verify this against a liability root the operator published earlier. A manifest that only agrees with itself proves nothing.'
    if (!guardian) {
      return {
        manifest: pub,
        check: verifyManifest(pub),
        note: `${note} Payout addresses are published hashed (see manifest.addressCommitment); guardians hold the signed copy with the real addresses.`,
      }
    }
    const copy = signManifest(built, book.receipts.key)
    return {
      manifest: copy,
      check: verifyManifest(copy),
      publicManifest: pub,
      matchesPublic: matchesPublic(copy, pub),
      note: `${note} This is the guardian copy: it carries real payout addresses. Pay only from this copy, never from the public one, and do not publish it.`,
    }
  }

  if (p === '/api/guardians' && method === 'GET') {
    const configured = process.env.XMRPAD_GUARDIANS
    if (!configured) {
      return {
        configured: false,
        scheme: 'none',
        warning:
          'No guardian set is configured. The reserve is held by the operator alone, so if the operator disappears the money cannot be recovered by anybody else. Recovery manifests are still published, but nobody else can act on them.',
      }
    }
    let parsed
    try {
      parsed = JSON.parse(configured)
    } catch {
      throw new HttpError(500, 'the guardian configuration on this server is not valid JSON')
    }
    return { configured: true, ...describeGuardians(parsed) }
  }

  if (p === '/api/liability-history' && method === 'GET') {
    return book.receipts.rootHistory(clampInt(url.searchParams.get('limit'), 50, 1, 500))
  }

  if (p === '/api/liability-proof' && method === 'GET') {
    const proof = book.receipts.proofFor(required(url, 'owner'), required(url, 'rho'))
    if (!proof) throw new HttpError(404, 'that note is not in the current outstanding set')
    return proof
  }

  // ---------- dividends ----------
  //
  // Pull, not push. Pushing a dividend costs a Monero network fee per holder,
  // which for a small holder exceeds the dividend itself.

  // Shown to users as "holder rewards". The /api/rewards/holder-* paths are
  // aliases of the original /api/dividends* routes, which keep working.
  if ((p === '/api/dividends' || p === '/api/rewards/holder-summary') && method === 'GET') {
    const assetId = required(url, 'asset')
    const summary = book.dividends.summary(assetId)
    return {
      ...summary,
      paused: book.dividends.isPaused(assetId),
      claimFloorAtomic: book.exitFeeQuote().atomic,
    }
  }

  if ((p === '/api/dividends/position' || p === '/api/rewards/holder-position') && method === 'GET') {
    const assetId = required(url, 'asset')
    const owner = required(url, 'owner')
    const share = book.dividends.share(assetId, owner)
    const claimable = book.dividends.claimable(assetId, owner)
    const floor = book.exitFeeQuote().atomic
    return {
      assetId,
      ownerPk: owner,
      units: share.units,
      accumulatedAtomic: book.dividends.accumulated(assetId, owner),
      claimedAtomic: share.claimed,
      claimableAtomic: claimable,
      claimFloorAtomic: floor,
      worthClaiming: claimable >= floor,
      note:
        claimable > 0n && claimable < floor
          ? 'This is currently worth less than the Monero network fee to send it. It keeps accruing; claim once it is worth the transaction.'
          : '',
    }
  }

  if ((p === '/api/dividends/claim' || p === '/api/rewards/holder-claim') && method === 'POST') {
    return book.submitClaim(await readOpBytes(req), opAuth(req))
  }

  // ---------- creator earnings ----------
  //
  // A creator fee's non-rewards splits accrue to the market's creator key and
  // are taken with a signed CREATOR_CLAIM op. Public read: the balance is a
  // liability of the book, so anyone may check it.

  if (p === '/api/creator' && method === 'GET') {
    return book.creatorEarnings(required(url, 'asset'))
  }

  if (p === '/api/creator/claim' && method === 'POST') {
    return book.submitCreatorClaim(await readOpBytes(req), opAuth(req))
  }

  // Handing the creator role to another key: a signed offer, a signed accept,
  // a public 48h wait, cancellable by the current creator. One route for the
  // three ops; the opcode says which.
  if (p === '/api/creator/transfer' && method === 'POST') {
    return book.submitCreatorTransfer(await readOpBytes(req), opAuth(req))
  }

  if (p === '/api/creator/transfers' && method === 'GET') {
    return book.creatorTransferView(required(url, 'asset'))
  }

  // ---------- rewards ----------
  //
  // Points set a fee discount and a tier. They are never redeemable for Monero,
  // which is why no route here pays anything out.

  if (p === '/api/rewards' && method === 'GET') {
    // With ?asset=, the fee figures use that market's own locked platform fee.
    const asset = url.searchParams.get('asset')
    const market = asset ? book.market(asset) : null
    if (asset && !market) throw new HttpError(404, 'no such market')
    return book.rewards.profile(required(url, 'owner'), market ? { platformBps: platformBpsFor(market) } : {})
  }

  if (p === '/api/rewards/history' && method === 'GET') {
    return book.rewards.history(required(url, 'owner'), clampInt(url.searchParams.get('limit'), 50, 1, 200))
  }

  if (p === '/api/rewards/leaderboard' && method === 'GET') {
    return book.rewards.leaderboard(clampInt(url.searchParams.get('limit'), 20, 1, 100))
  }

  // The unsigned binding is retired (self-audit V-REF1: anyone could bind any
  // key to their code). Points and XMR payouts now both read the signed
  // REFERRAL_BIND bindings below.
  if (p === '/api/rewards/referral' && method === 'POST') {
    throw new HttpError(
      410,
      'unsigned referral binding is retired: sign a REFERRAL_BIND op with the referred key and POST it to /api/referral/bind',
    )
  }

  // ---------- XMR referral payouts ----------
  //
  // A key binds itself to a referrer with a signed REFERRAL_BIND op, once,
  // before its first trade. Its referrer then earns a share of the platform
  // part of every trade it signs, out of the platform's cut, claimable in XMR
  // with a signed REFERRAL_CLAIM op. Public reads: these are book liabilities.

  if (p === '/api/referral/bind' && method === 'POST') {
    return book.submitReferralBind(await readOpBytes(req))
  }

  if (p === '/api/referral/claim' && method === 'POST') {
    return book.submitReferralClaim(await readOpBytes(req), opAuth(req))
  }

  if (p === '/api/referral/dashboard' && method === 'GET') {
    return book.referralDashboard(required(url, 'referrer'))
  }

  if (p === '/api/referral/alias/availability' && method === 'GET') {
    return { available: book.rewards.aliases.available(required(url, 'alias')), note: 'Availability is not a reservation. Your chosen code is permanent.' }
  }

  if (p === '/api/referral/alias' && method === 'POST') {
    const body = await readJson(req)
    const height = Number(await wallet.height())
    try { return book.rewards.aliases.create(body, { height }) }
    catch (err) { if (err.status) throw new HttpError(err.status, err.message); throw err }
  }

  if (p === '/api/referral/code' && method === 'GET') {
    const code = required(url, 'code')
    const referrerPk = book.rewards.ownerOfCode(code)
    if (!referrerPk) throw new HttpError(404, 'no such referral code')
    return { code: code.trim(), referrerPk }
  }

  if (p === '/api/referral/binding' && method === 'GET') {
    const key = required(url, 'key')
    return { key, binding: book.referrals.binding(key), traded: book.keyHasTraded(key) }
  }

  if (p === '/api/tokens' && method === 'GET') return book.markets()

  if (p === '/api/token' && method === 'GET') {
    const market = book.market(required(url, 'asset'))
    if (!market) throw new HttpError(404, 'no such market')
    return { ...book.decorate(market), linkHistory: book.linksView(market.assetId).linkHistory }
  }

  // Buy/sell pressure for one window, plus all-time volume: counts and XMR
  // summed from the same fills the tape shows. Trade counts, not trader
  // counts: every buy uses a fresh key, so "buyers" cannot be counted honestly.
  if (p === '/api/pressure' && method === 'GET') {
    const assetId = required(url, 'asset')
    if (!book.market(assetId)) throw new HttpError(404, 'no such market')
    const windows = { '5m': 300_000, '1h': 3_600_000, '6h': 21_600_000, '24h': 86_400_000 }
    const window = url.searchParams.get('window') ?? '24h'
    if (!Object.hasOwn(windows, window)) throw new HttpError(400, `window must be one of ${Object.keys(windows).join(', ')}`)
    const since = Date.now() - windows[window]
    const rows = book.db
      .prepare("SELECT kind, atomic, price_per_unit, created_at FROM fills WHERE asset_id = ? AND kind IN ('buy', 'sell') ORDER BY created_at ASC, id ASC")
      .all(assetId)
    let buys = 0, sells = 0, buyAtomic = 0n, sellAtomic = 0n, totalAtomic = 0n, totalTrades = 0
    let openPrice = null, closePrice = null, before = null
    for (const r of rows) {
      const a = BigInt(r.atomic)
      totalAtomic += a
      totalTrades++
      if (r.created_at < since) {
        before = BigInt(r.price_per_unit)
        continue
      }
      openPrice ??= before ?? BigInt(r.price_per_unit)
      closePrice = BigInt(r.price_per_unit)
      if (r.kind === 'buy') { buys++; buyAtomic += a } else { sells++; sellAtomic += a }
    }
    const changeBps = openPrice && closePrice !== null && openPrice > 0n ? ((closePrice - openPrice) * 10_000n) / openPrice : null
    return {
      assetId,
      window,
      windows: Object.keys(windows),
      buys,
      sells,
      buyVolumeAtomic: buyAtomic,
      sellVolumeAtomic: sellAtomic,
      volumeAtomic: buyAtomic + sellAtomic,
      changeBps,
      totalVolumeAtomic: totalAtomic,
      totalTrades,
    }
  }

  // XMR/USD for the market-cap figures. The server fetches (server/price.js),
  // never the browser; a stale or missing quote says so instead of guessing.
  if (p === '/api/xmrusd' && method === 'GET') {
    const q = await xmrUsd.get()
    const fresh = q.available && Date.now() - q.at < 10 * 60_000
    return { usd: fresh ? q.usd : null, at: q.at, available: fresh, sources: (q.sources ?? []).map((s) => s.name) }
  }

  // Platform-wide volume: all-time, 7 days, 24 hours and 1 hour, summed from
  // every buy and sell fill in the book (the same rows every tape shows).
  if (p === '/api/platform' && method === 'GET') {
    const now = Date.now()
    const windows = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 }
    const out = { total: { volumeAtomic: 0n, trades: 0 } }
    for (const k of Object.keys(windows)) out[k] = { volumeAtomic: 0n, trades: 0, buys: 0, sells: 0 }
    for (const r of book.db.prepare("SELECT kind, atomic, created_at FROM fills WHERE kind IN ('buy', 'sell')").iterate()) {
      const a = BigInt(r.atomic)
      out.total.volumeAtomic += a
      out.total.trades++
      for (const [k, ms] of Object.entries(windows)) {
        if (r.created_at < now - ms) continue
        out[k].volumeAtomic += a
        out[k].trades++
        if (r.kind === 'buy') out[k].buys++
        else out[k].sells++
      }
    }
    const markets = book.db.prepare("SELECT COUNT(*) AS n FROM markets WHERE status = 'active'").get().n
    return { ...out, liveProjects: markets, at: now }
  }

  // Sell depth: how many units can be sold at once before the average price
  // falls 2%, 5% and 10% below spot. Read from the same quote the sell box
  // uses, so it is what a seller would actually get, before fees.
  if (p === '/api/depth' && method === 'GET') {
    const market = book.market(required(url, 'asset'))
    if (!market) throw new HttpError(404, 'no such market')
    const spot = spotPrice(market)
    const pool = market.venueMode === 'pool' || market.graduated
    const hi = BigInt((pool ? market.poolUnits : market.sold) ?? 0)
    const gross = (units) => {
      try {
        return BigInt(quoteSell(market, units, 0n).grossAtomic)
      } catch {
        return null
      }
    }
    const within = (units, bps) => {
      const g = gross(units)
      if (g === null || units === 0n || spot === 0n) return false
      // average price >= spot * (1 - bps)
      return g * 10_000n >= units * spot * (10_000n - bps)
    }
    const levels = [200n, 500n, 1000n].map((bps) => {
      let lo = 0n
      let top = hi
      if (top > 0n && within(top, bps)) lo = top
      else {
        while (top - lo > 1n) {
          const mid = (lo + top) / 2n
          if (within(mid, bps)) lo = mid
          else top = mid
        }
      }
      return { impactBps: bps, units: lo, grossAtomic: lo > 0n ? (gross(lo) ?? 0n) : 0n }
    })
    return { assetId: market.assetId, spotAtomic: spot, venue: pool ? 'pool' : 'curve', sellableUnits: hi, levels }
  }

  if (p === '/api/holders' && method === 'GET') {
    const market = book.market(required(url, 'asset'))
    if (!market) throw new HttpError(404, 'no such market')
    return projectHolders(book.db, market, {
      limit: clampInt(url.searchParams.get('limit'), 50, 1, 100),
      offset: clampInt(url.searchParams.get('offset'), 0, 0, 1_000_000),
    })
  }

  // A market's links after launch: the public record, and a signed change by
  // the creator role (LINKS_UPDATE), gated by account protections.
  if (p === '/api/token/links' && method === 'GET') {
    return book.linksView(required(url, 'asset'))
  }

  if (p === '/api/token/links' && method === 'POST') {
    return book.submitLinksUpdate(await readOpBytes(req), opAuth(req))
  }

  if (p === '/api/fills' && method === 'GET') {
    return book.fills(
      required(url, 'asset'),
      clampInt(url.searchParams.get('limit'), 100, 1, 1000),
      clampInt(url.searchParams.get('offset'), 0, 0, 1e9),
    )
  }

  // ---------- candles and tape ----------
  //
  // The chart reads these two and nothing else. Both are derived from the same
  // `fills` rows the tape shows, so a candle can always be traced back to the
  // trades that made it; neither route invents a price.

  if (p === '/api/candles' && method === 'GET') {
    const assetId = required(url, 'asset')
    if (!book.market(assetId)) throw new HttpError(404, 'no such market')
    const interval = url.searchParams.get('interval') ?? '1h'
    // `to` lets the chart page backwards without a second endpoint. It defaults
    // to now, and a client asking for the future gets the present.
    const to = Math.min(Date.now(), clampInt(url.searchParams.get('to'), Date.now(), 0, 8.64e15))
    let window
    try {
      window = candleWindow({ interval, limit: clampInt(url.searchParams.get('limit'), 200, 1, 1000), now: to })
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }
    const rows = book.db
      .prepare(
        'SELECT units, atomic, price_per_unit, created_at FROM fills' +
          ' WHERE asset_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at ASC, id ASC',
      )
      .all(assetId, window.from, window.to + window.step)
    // The close carried in from before the window. Without it a market whose
    // last trade is older than the window would draw as if it had no price.
    const prior = book.db
      .prepare(
        'SELECT price_per_unit FROM fills WHERE asset_id = ? AND created_at < ?' +
          ' ORDER BY created_at DESC, id DESC LIMIT 1',
      )
      .get(assetId, window.from)
    const candles = aggregate(rows, {
      interval,
      from: window.from,
      to: window.to,
      priorClose: prior ? BigInt(prior.price_per_unit) : null,
    })
    return {
      assetId,
      interval,
      intervals: INTERVAL_IDS,
      stepMs: window.step,
      from: window.from,
      to: window.to,
      candles,
      summary: summarise(candles),
    }
  }

  // One request behind the terminal's market selector. Volume, price change and
  // holder count per market are a grouped read of tables this server already
  // owns, so there is no indexer to run and nothing to reconstruct: a screener
  // over an off-chain ledger is a SELECT.
  //
  // Sorting is left to the client on purpose. The payload is one row per market
  // and the browser already has it, so re-sorting it over the network would
  // trade a free operation for a round trip.
  // The terminal's three columns (server/trenches.js). Read-only.
  // Every open terminal polls this every 5 s, and it reads every unspent note,
  // so one read is shared for 1.5 s per book.
  if (p === '/api/trenches' && method === 'GET') return cachedTrenches(book)

  // XMR, SOL and $MOONERO for the terminal ticker, each with its sources.
  if (p === '/api/ticker' && method === 'GET') {
    const [xmrQ, solQ, mooneroQ] = await Promise.all([tickerEntry(ticker.xmr), tickerEntry(ticker.sol), tickerEntry(ticker.moonero)])
    return { xmr: xmrQ, sol: solQ, moonero: mooneroQ }
  }

  if (p === '/api/screener' && method === 'GET') {
    const windowMs = clampInt(url.searchParams.get('windowMs'), 86_400_000, 60_000, 30 * 86_400_000)
    const now = Date.now()
    const w = candleWindow({ interval: '1h', limit: Math.ceil(windowMs / 3_600_000), now })
    const markets = book.markets()

    // Holders are distinct owners of an unspent note. A holder who sold every
    // note is not a holder, which is why `spent = 0` is part of the count.
    const holderRows = book.db
      .prepare('SELECT asset_id, COUNT(DISTINCT owner_pk) AS holders FROM notes WHERE spent = 0 GROUP BY asset_id')
      .all()
    const holders = new Map(holderRows.map((r) => [r.asset_id, Number(r.holders)]))

    const recent = book.db
      .prepare(
        'SELECT asset_id, units, atomic, price_per_unit, created_at FROM fills' +
          ' WHERE created_at >= ? ORDER BY asset_id, created_at ASC, id ASC',
      )
      .all(w.from)
    const byAsset = new Map()
    for (const row of recent) {
      const list = byAsset.get(row.asset_id)
      if (list) list.push(row)
      else byAsset.set(row.asset_id, [row])
    }

    const priorStmt = book.db.prepare(
      'SELECT price_per_unit FROM fills WHERE asset_id = ? AND created_at < ?' +
        ' ORDER BY created_at DESC, id DESC LIMIT 1',
    )
    const lastStmt = book.db.prepare(
      'SELECT created_at, price_per_unit FROM fills WHERE asset_id = ? ORDER BY id DESC LIMIT 1',
    )
    const totalStmt = book.db.prepare('SELECT COUNT(*) AS n FROM fills WHERE asset_id = ?')

    const rows = markets.map((m) => {
      const prior = priorStmt.get(m.assetId, w.from)
      const summary = summarise(
        aggregate(byAsset.get(m.assetId) ?? [], {
          interval: '1h',
          from: w.from,
          to: w.to,
          priorClose: prior ? BigInt(prior.price_per_unit) : null,
        }),
      )
      const last = lastStmt.get(m.assetId)
      const traded = summary.trades > 0
      return {
        assetId: m.assetId,
        symbol: m.symbol,
        name: m.name,
        status: m.status,
        outcome: m.outcome,
        frozen: m.frozen,
        // How many live lookalikes share this ticker. The list is where a
        // buyer PICKS a market, so the count belongs here; assetIds are one
        // click away on the token view.
        symbolClashCount: (m.symbolClashes ?? []).length,
        venueMode: m.venueMode,
        settlementMode: m.settlementMode,
        fillMode: m.fillMode,
        graduated: m.graduated,
        spotAtomic: m.spotAtomic,
        marketCapAtomic: m.marketCapAtomic,
        circulatingUnits: m.circulatingUnits,
        supply: m.supply,
        reserveAtomic: m.reserveAtomic,
        poolUnits: m.poolUnits,
        escrowAtomic: m.escrowAtomic,
        graduationProgressBps: m.graduationProgressBps,
        holders: holders.get(m.assetId) ?? 0,
        // A market with no trades in the window reports nulls, not zeros that
        // would sort as if the price had held flat.
        trades: summary.trades,
        volumeAtomic: summary.volumeAtomic,
        volumeUnits: summary.volumeUnits,
        changeBps: traded ? summary.changeBps : null,
        highAtomic: traded ? summary.high : null,
        lowAtomic: traded ? summary.low : null,
        tradesAllTime: Number(totalStmt.get(m.assetId)?.n ?? 0),
        lastTradeAt: last?.created_at ?? null,
        lastTradePriceAtomic: last ? BigInt(last.price_per_unit) : null,
        createdAt: m.createdAt,
      }
    })

    return { generatedAt: now, windowMs: w.to - w.from + w.step, markets: rows }
  }

  if (p === '/api/tape' && method === 'GET') {
    const assetId = required(url, 'asset')
    if (!book.market(assetId)) throw new HttpError(404, 'no such market')
    return {
      assetId,
      fills: book.fills(assetId, clampInt(url.searchParams.get('limit'), 50, 1, 500)),
    }
  }

  if (p === '/api/solvency' && method === 'GET') {
    // Book-wide figures first, read live; 503 if the wallet balance, the
    // daemon (real wallet) or a configured vault cannot be read. Without
    // ?asset= this is the book-wide answer alone.
    const live = await book.safety.liveSolvency(book)
    const asset = url.searchParams.get('asset')
    if (!asset) return live
    const market = book.solvency(asset)
    return {
      ...market,
      // A market whose own reserve covers its exits is still not safe to hold
      // if the wallet behind every market is short. Both must hold.
      marketSolvent: market.solvent,
      solvent: market.solvent && live.solvent,
      book: live,
    }
  }

  // Proof of reserves: a monero-wallet-rpc reserve proof signed over a message
  // naming the current height and the published liability root. Cached ten
  // minutes (server/reserves.js). Fails closed: a wallet that cannot sign is a
  // 503 with the reason, never a placeholder.
  if (p === '/api/reserves' && method === 'GET') {
    try {
      return await reporterFor(wallet).report({ wallet, book })
    } catch (err) {
      if (err instanceof ReservesUnavailable) throw new HttpError(503, err.publicMessage ?? err.message, err.detail)
      throw err
    }
  }

  if (p === '/api/spend-markers' && method === 'GET') return { markers: book.spendMarkers() }

  if (p === '/api/withdrawal/quote' && method === 'GET') {
    try {
      return book.withdrawals.quote(BigInt(required(url, 'atomic')), { legacyNetworkCharged: url.searchParams.get('claim') !== '1' })
    } catch (err) { throw new HttpError(400, String(err.message ?? err)) }
  }

  if (p === '/api/notes' && method === 'GET') return book.notesOf(required(url, 'owner'))

  if (p === '/api/quote' && method === 'GET') {
    const market = book.market(required(url, 'asset'))
    if (!market) throw new HttpError(404, 'no such market')
    const side = url.searchParams.get('side') ?? 'buy'
    // venue=terminal quotes what a terminal trade settles at: the pad fee plus
    // the terminal fee, returned separately (docs/fees.md, "Terminal fee").
    const orderVenue = url.searchParams.get('venue') ?? 'pad'
    if (orderVenue !== 'pad' && orderVenue !== 'terminal') throw new HttpError(400, "venue must be 'pad' or 'terminal'")
    const terminalBps = book.terminalBpsFor(orderVenue)
    try {
      if (side === 'buy') {
        const atomic = BigInt(required(url, 'atomic'))
        return { side, orderVenue, spotAtomic: spotPrice(market), ...quoteBuy(market, atomic, { terminalBps }) }
      }
      const units = BigInt(required(url, 'units'))
      // Quote with the fee an exit will actually be charged, so the number a
      // seller is shown is the number they get.
      return {
        side,
        orderVenue,
        spotAtomic: spotPrice(market),
        ...quoteSell(market, units, book.exitFeeQuote().atomic, { terminalBps, withdrawalBps: book.withdrawals.bps }),
      }
    } catch (err) {
      throw new HttpError(400, String(err.message ?? err))
    }
  }

  if (p === '/api/market' && method === 'POST') {
    const body = await readJson(req)
    // At most UNPAID_MARKETS_PER_CLIENT unpaid claims per client (red team
    // M5): an unpaid claim is free for a day and holds its ticker. Keyed on the
    // limiter's per-boot pseudonym, never an address, and kept in memory only.
    const who = limiter.clientKey(req)
    const mine = who ? (unpaidClaims.get(who) ?? new Set()) : null
    if (mine) {
      for (const assetId of mine) {
        if (book.market(assetId)?.status !== 'awaiting_fee') mine.delete(assetId)
      }
      if (mine.size >= UNPAID_MARKETS_PER_CLIENT) {
        throw new HttpError(
          429,
          `you already have ${mine.size} market(s) waiting for their creation fee; pay or let one expire before claiming another`,
        )
      }
    }
    const created = await book.createMarket({
      name: body.name,
      symbol: body.symbol,
      curve: body.curve,
      modes: body.modes,
      escrow: body.escrow,
      sealed: body.sealed,
      seedAtomic: body.seedAtomic,
      // Identity (including the creator key a creator fee is paid to) and the
      // fee schedule. Both are validated and hashed by createMarket.
      identity: body.identity ?? {},
      fees: body.fees ?? null,
      // A signature by a waived creator key (rules.js waiverMessage), if any.
      feeWaiverSig: typeof body.feeWaiverSig === 'string' ? body.feeWaiverSig : '',
      // An owner-list creator key's signature over custom platform terms
      // (rules.js ownerTermsMessage), if any.
      ownerTermsSig: typeof body.ownerTermsSig === 'string' ? body.ownerTermsSig : '',
    })
    if (mine) {
      mine.add(created.assetId)
      unpaidClaims.set(who, mine)
    }
    return created
  }

  if (p === '/api/order' && method === 'POST') return book.submitOrder(await readBirthOp(req, book))

  if (p.startsWith('/api/order/') && method === 'GET') {
    // Red team H5. This read has no ownership check: the order id is the only
    // credential, and it is 128 random bits (book.js id()), so it cannot be
    // guessed and is known only to the buyer who placed the order. Even so,
    // an id leaks (a shared screenshot, a log, a browser history), so the
    // response carries status only and nothing that links the order to a
    // person: no buyer key, no note identifier, no deposit subaddress, no
    // funding txid, no refund address. The buyer already holds every one of
    // those; they signed them into the order or were handed them by POST
    // /api/order. An allow-list, not a deny-list, so a column added to orders
    // later is private until someone decides otherwise.
    let orderId
    try {
      orderId = decodeURIComponent(p.slice('/api/order/'.length))
    } catch {
      throw new HttpError(400, 'that order id is not valid')
    }
    const order = book.orderStatus(orderId)
    return publicOrderView(order)
  }

  if (p === '/api/exit' && method === 'POST') return book.submitExit(await readOpBytes(req), opAuth(req))

  // ---------- liquidity (Uniswap v2 style pool shares, server/amm.js) ----------
  if (p === '/api/pool' && method === 'GET') return book.pool(required(url, 'asset'))
  if (p === '/api/lp/positions' && method === 'GET') return book.lpPositionsOf(required(url, 'owner'))
  if (p === '/api/lp/proof' && method === 'GET') {
    const proof = book.lpProof(required(url, 'asset'), required(url, 'owner'), required(url, 'lp'))
    if (!proof) throw new HttpError(404, 'no liquidity position of yours matches that identifier')
    return proof
  }
  if (p === '/api/lp/quote' && method === 'GET') {
    const assetId = required(url, 'asset')
    const side = url.searchParams.get('side') ?? 'add'
    try {
      if (side === 'add') {
        return book.quoteLpAdd(assetId, BigInt(required(url, 'atomic')), BigInt(url.searchParams.get('units') ?? '0'))
      }
      return book.quoteLpRemove(assetId, BigInt(required(url, 'shares')), url.searchParams.get('zap') === '1')
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw new HttpError(400, String(err.message ?? err))
    }
  }
  if (p === '/api/lp/add' && method === 'POST') return book.submitLpAdd(await readBirthOp(req, book), opAuth(req))
  if (p === '/api/lp/remove' && method === 'POST') return book.submitLpRemove(await readOpBytes(req), opAuth(req))

  // ---------- coin-coin pools (server/pairs.js, docs/pairs.md) ----------
  // Every route answers 404 on a book without pairs; withdrawals and reads
  // keep working on a book that had them and switched the flag off.
  if (p.startsWith('/api/pair')) {
    const big = (name) => {
      const v = url.searchParams.get(name)
      if (v === null || v === '') return null
      if (!/^\d+$/.test(v)) throw new HttpError(400, `${name} must be a whole number`)
      return BigInt(v)
    }
    const assetsParam = () => required(url, 'assets').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    if (p === '/api/pairs' && method === 'GET') {
      if (!book.pairPools && !book.pairs.schema) throw new HttpError(404, 'coin-coin pools are not enabled on this book')
      return { enabled: book.pairs.enabled, createFeeAtomic: book.pairs.enabled ? book.pairs.createFeeAtomic() : null, pairs: book.pairs.list() }
    }
    if (p === '/api/pair' && method === 'GET') {
      const id = url.searchParams.get('pair')
      if (id) return book.pairs.publicView(id)
      const pair = book.pairs.schema ? book.pairs.between(required(url, 'a'), required(url, 'b')) : null
      if (!pair) throw new HttpError(404, 'no such pair')
      return book.pairs.view(pair)
    }
    if (p === '/api/pair/create' && method === 'POST') {
      const body = await readJson(req)
      // Same per-client cap on unpaid requests as market creation.
      const who = limiter.clientKey(req)
      const key = who ? `pair:${who}` : null
      const mine = key ? (unpaidClaims.get(key) ?? new Set()) : null
      if (mine) {
        for (const id of mine) {
          let status = ''
          try {
            status = book.pairs.pairRequest(id).status
          } catch {}
          if (status !== 'awaiting_fee') mine.delete(id)
        }
        if (mine.size >= UNPAID_MARKETS_PER_CLIENT) {
          throw new HttpError(429, `you already have ${mine.size} pair request(s) waiting for their fee; pay or let one expire first`)
        }
      }
      const created = await book.pairs.requestPair({ assetA: body?.assetA, assetB: body?.assetB, refundTo: body?.refundTo, baseFeeBps: body?.baseFeeBps ?? null })
      if (mine) {
        mine.add(created.requestId)
        unpaidClaims.set(key, mine)
      }
      return created
    }
    if (p.startsWith('/api/pair/request/') && method === 'GET') {
      // Status only: no refund address and no fee subaddress.
      return book.pairs.pairRequest(decodeURIComponent(p.slice('/api/pair/request/'.length)))
    }
    if (p === '/api/pair/quote' && method === 'GET') {
      return book.pairs.quoteRoute({ assets: assetsParam(), atomic: big('atomic'), units: big('units') })
    }
    if (p === '/api/pair/route' && method === 'POST') return book.pairs.submitRoute(await readBirthOp(req, book))
    if (p === '/api/pair/swap' && method === 'POST') return book.pairs.submitSwap(await readOpBytes(req), opAuth(req))
    if (p === '/api/pair/lp/quote' && method === 'GET') {
      const pairId = required(url, 'pair')
      if ((url.searchParams.get('side') ?? 'add') === 'add') {
        return book.pairs.quoteLpAdd(pairId, big('a') ?? 0n, big('b') ?? 0n)
      }
      return book.pairs.quoteLpRemove(pairId, big('shares') ?? 0n)
    }
    if (p === '/api/pair/lp/add' && method === 'POST') return book.pairs.submitLpAdd(await readOpBytes(req), opAuth(req))
    if (p === '/api/pair/lp/remove' && method === 'POST') return book.pairs.submitLpRemove(await readOpBytes(req), opAuth(req))
    if (p === '/api/pair/positions' && method === 'GET') return book.pairs.positionsOf(required(url, 'owner'))
    if (p === '/api/pair/receipt' && method === 'GET') return book.pairs.receiptFor(required(url, 'ref'))
    if (p === '/api/pair/proof' && method === 'GET') {
      const proof = book.pairs.proof(required(url, 'owner'), required(url, 'lp'))
      if (!proof) throw new HttpError(404, 'no pair position of yours matches that identifier')
      return proof
    }
  }

  // ---------- backed characters (server/characters.js, docs/backed-characters.md) ----------
  // Every route answers 404 on a book without them. Reads, delistings and
  // claims keep working on a book that had them and switched the flag off.
  if (p === '/api/collections' || p.startsWith('/api/collection/') || p.startsWith('/api/character')) {
    const chars = book.characters
    chars.assertReadable()
    if (p === '/api/collections' && method === 'GET') {
      return { enabled: chars.enabled, limits: chars.enabled ? chars.limits() : null, collections: chars.list() }
    }
    if (p === '/api/collection/create' && method === 'POST') {
      const body = await readJson(req)
      return chars.createCollection({ op: String(body?.op ?? ''), art: body?.art, imageBase64: body?.imageBase64 ?? null })
    }
    const collArt = /^\/api\/collection\/([0-9a-f]{64})\/art$/.exec(p)
    if (collArt && method === 'GET') {
      const art = chars.art(collArt[1])
      res.writeHead(200, { 'content-type': art.mime, 'cache-control': 'public, max-age=3600', 'content-length': art.bytes.length })
      res.end(art.bytes)
      return undefined
    }
    const coll = /^\/api\/collection\/([0-9a-f]{64})$/.exec(p)
    if (coll && method === 'GET') return chars.publicCollection(coll[1])
    const owner = () => {
      const v = required(url, 'owner').toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(v)) throw new HttpError(400, 'owner must be a 64-hex public key')
      return v
    }
    if (p === '/api/characters' && method === 'GET') return chars.holdings(owner())
    if (p === '/api/character/receipts' && method === 'GET') return chars.receiptsOf(owner())
    if (p === '/api/character/mint' && method === 'POST') return chars.submitMint(await readBirthOp(req, book))
    if (p === '/api/character/buy' && method === 'POST') return chars.submitBuy(await readBirthOp(req, book))
    if (p === '/api/character/list' && method === 'POST') return chars.submitList(await readOpBytes(req), opAuth(req))
    if (p === '/api/character/delist' && method === 'POST') return chars.submitDelist(await readOpBytes(req))
    if (p === '/api/character/claim' && method === 'POST') return chars.submitRewardClaim(await readOpBytes(req), opAuth(req))
    if (p === '/api/character/creator-claim' && method === 'POST') return chars.submitCreatorClaim(await readOpBytes(req), opAuth(req))
    const ord = /^\/api\/character\/order\/([0-9a-f]{32})$/.exec(p)
    if (ord && method === 'GET') {
      // Status only: no refund address.
      const { refundTo, ...rest } = chars.orderStatus(ord[1])
      return rest
    }
    const listing = /^\/api\/character\/listing\/([0-9a-f]{64})$/.exec(p)
    if (listing && method === 'GET') {
      const l = chars.listing(listing[1])
      if (!l) throw new HttpError(404, 'no such listing')
      return chars.listingView(l)
    }
    const proof = /^\/api\/character\/([0-9a-f]{64})\/proof$/.exec(p)
    if (proof && method === 'GET') return chars.proof(proof[1])
    const one = /^\/api\/character\/([0-9a-f]{64})$/.exec(p)
    if (one && method === 'GET') return chars.characterView(one[1])
    throw new HttpError(404, 'no such character route')
  }

  // ===== BEGIN /api/security/* (account protections, part B; server/protections.js) =====
  //
  // Every request is signed by the account key (CSRF cannot forge one) and
  // single-use by its nonce; the second factor, when the account needs it,
  // rides in the x-xmrpad-second-factor header bound to the request digest.
  // 404 with XMRPAD_ACCOUNTS off. Part A's /api/account/* block is separate.
  if (p.startsWith('/api/security')) {
    if (!book.protections) throw new HttpError(404, 'account protections are not enabled on this book')
    if (p === '/api/security/policy' && method === 'GET') return book.protections.policy()
    if ((p === '/api/security/state' || p === '/api/security/change') && method === 'POST') {
      const body = await readJson(req)
      if (p === '/api/security/state' && body?.action !== 'state') throw new HttpError(400, 'POST /api/security/state takes action "state"')
      if (p === '/api/security/change' && body?.action === 'state') throw new HttpError(400, 'read state at /api/security/state')
      return book.protections.handle(body, opAuth(req).secondFactor)
    }
    // Put a key under an account: both keys sign, no second factor (it only
    // ever adds gates). Unlinking is the `unlink` change above.
    if (p === '/api/security/link' && method === 'POST') return book.protections.link(await readJson(req))
    throw new HttpError(404, 'no such security route')
  }
  // ===== END /api/security/* =====

  // Auto-compound sliders (server/autocompound.js, docs/auto-compound.md).
  if (p === '/api/autocompound/set' || p === '/api/autocompound') {
    if (!book.autocompound) throw new HttpError(404, 'auto-compound needs coin-coin pools or Liquid NFTs on this book')
    if (p === '/api/autocompound/set' && method === 'POST') return book.autocompound.submitSet(await readOpBytes(req), opAuth(req))
    if (p === '/api/autocompound' && method === 'GET') return book.autocompound.historyOf(required(url, 'owner'))
    throw new HttpError(404, 'no such auto-compound route')
  }

  // Positions across every pool, and Claim all (server/positions.js, docs/positions.md).
  if (p === '/api/positions' || p === '/api/claims/batch') {
    return positionsRoute(p, method, url, { book, readJson: () => readJson(req), secondFactor: opAuth(req).secondFactor })
  }

  if (p === '/api/terminal/orders/policy' && method === 'GET') return book.terminalOrders.policy()
  if (p === '/api/terminal/orders' && method === 'GET') return book.terminalOrders.list(required(url,'owner'))
  if (p === '/api/terminal/orders' && method === 'POST') {
    const link = req.headers['x-xmrpad-account-link']
    return book.terminalOrders.place(await readJson(req), { ...opAuth(req), accountLink: typeof link === 'string' && link.length > 0 ? link : null })
  }
  if (p === '/api/terminal/orders/cancel' && method === 'POST') return book.terminalOrders.cancel(await readOpBytes(req))

  // ===== BEGIN /api/balance* (in-app balances and transfers; server/balances.js, docs/balances.md) =====
  // 404 with XMRPAD_BALANCES off.
  if (p === '/api/balance' || p.startsWith('/api/balance/')) {
    if (!book.balances) throw new HttpError(404, 'in-app balances are not enabled on this book')
    const link = req.headers['x-xmrpad-account-link']
    return book.balances.route(p, method, url, {
      readOpBytes: () => readOpBytes(req),
      auth: opAuth(req),
      accountLink: typeof link === 'string' && link.length > 0 ? link : null,
    })
  }
  // ===== END /api/balance* =====

  // ---------- operator actions ----------
  //
  // Signed with the receipts key, single-use, audited. The verify-and-spend
  // and the state change are two steps on purpose: a bad signature must be
  // refused before anything reads the market at all.
  if (p === '/api/ops/action' && method === 'POST') {
    const body = await readJson(req)
    let consumed
    try {
      consumed = book.opsActions.consume(body)
    } catch (err) {
      throw new HttpError(403, String(err.message ?? err))
    }
    return book.applyOpsAction(consumed)
  }
  if (p === '/api/ops/actions' && method === 'GET') {
    return book.opsActions.list()
  }

  // ---------- the on-ramp ----------
  //
  // A buyer holding no Monero, which after the delistings is most of them, asks
  // a swap provider to pay their order's subaddress for them. None of these
  // routes move an order's money or change what it signed: the order still owns
  // the address, and the address is still the order. They only record who was
  // asked to pay it and how that is going.

  if (p.startsWith('/api/onramp')) {
    if (!onramp) {
      throw new HttpError(
        404,
        'this book has no on-ramp; it takes Monero only, so a buyer must arrive holding XMR',
      )
    }

    if (p === '/api/onramp' && method === 'GET') {
      return { assets: onramp.assets(), ...onramp.disclosure() }
    }

    if (p === '/api/onramp/quote' && method === 'GET') {
      return onramp.quote({
        fromAsset: required(url, 'from').toUpperCase(),
        fromAmount: required(url, 'amount'),
      })
    }

    if (p === '/api/onramp/swap' && method === 'POST') {
      const body = await readJson(req)
      return onramp.create({
        orderId: String(body.orderId ?? ''),
        fromAsset: String(body.from ?? '').toUpperCase(),
        fromAmount: String(body.amount ?? ''),
        refundAddress: String(body.refundAddress ?? ''),
      })
    }

    if (p === '/api/onramp/swap' && method === 'GET') {
      const orderId = url.searchParams.get('order')
      if (orderId) return { swaps: onramp.forOrder(orderId) }
      return onramp.swap(required(url, 'id'))
    }

    // Simulation controls, present only when the provider is the fake one. They
    // stand in for a buyer paying a swap desk and for that desk making progress.
    if (p.startsWith('/api/onramp/sim/')) {
    if (!onramp.provider.simulated) throw new HttpError(404, 'the swap provider is not simulated')
    // A simulated delivery credits an order's subaddress: the same free mint
    // as /api/sim/pay, so the same operator gate (red team M12).
    requireOperator(req)
    const body = method === 'POST' ? await readJson(req) : {}
      const swap = onramp.swap(String(body.swapId ?? ''))
      if (p === '/api/onramp/sim/deposit') {
        onramp.provider.deposit(swap.providerRef, body.amount ? BigInt(body.amount) : null)
      } else if (p === '/api/onramp/sim/advance') {
        onramp.provider.advance(swap.providerRef, Number(body.steps ?? 1))
      } else if (p === '/api/onramp/sim/fail') {
        onramp.provider.fail(swap.providerRef)
      } else {
        throw new HttpError(404, `no route for ${method} ${p}`)
      }
      const touched = await onramp.tick()
      // A simulated delivery credits the order's subaddress but no chain exists
      // to confirm it, so mine for it here exactly as /api/sim/pay does.
      if (touched.some((t) => t.status === 'delivered')) wallet.mine(DEPOSIT_CONFIRMATIONS)
      return { swap: onramp.swap(swap.id), touched }
    }
  }

  if (p === '/api/tick' && method === 'POST') {
    // Operator only: the watcher already ticks on its own, a tick is wallet
    // and daemon calls on demand, and its result lists every order it moved.
    requireOperator(req)
    // The on-ramp is polled first so a swap that just delivered is seen by the
    // order settler in the same sweep instead of one tick later.
    const swaps = onramp ? await onramp.tick() : []
    return { ...(await book.tick()), swaps }
  }

  // Simulation controls. Present only when the wallet is the fake one.
  if (p.startsWith('/api/sim/')) {
    if (WALLET_MODE !== 'sim') throw new HttpError(404, 'simulation controls are off')
    // A simulated wallet is still a mint: /api/sim/pay credits any subaddress,
    // including another buyer's order. Operator only, even in sim mode
    // (red team M12), so a deployment that forgot XMRPAD_WALLET=rpc does not
    // hand everyone a free mint.
    requireOperator(req)
    const body = method === 'POST' ? await readJson(req) : {}
    if (p === '/api/sim/pay') {
      const index = body.addressIndex
      if (!Number.isSafeInteger(index) || index < 0 || !wallet.addresses?.has(index)) {
        throw new HttpError(400, 'addressIndex must be the index of a subaddress this wallet created')
      }
      let atomic
      try {
        atomic = BigInt(body.atomic)
      } catch {
        throw new HttpError(400, 'atomic must be a whole number of atomic units')
      }
      if (atomic <= 0n) throw new HttpError(400, 'atomic must be positive')
      // { mempool: true } leaves the payment unconfirmed, to watch the 0-conf
      // display; the default mines it to DEPOSIT_CONFIRMATIONS at once.
      if (body.mempool === true) {
        const txid = wallet.pay(index, atomic, { mine: false })
        return { txid, height: await wallet.height(), mempool: true }
      }
      const txid = wallet.pay(index, atomic)
      wallet.mine(DEPOSIT_CONFIRMATIONS)
      return { txid, height: await wallet.height() }
    }
    if (p === '/api/sim/mine') return { height: wallet.mine(Number(body.blocks ?? 1)) }
    if (p === '/api/sim/address') {
      const market = book.market(required(url, 'asset'))
      return { feeAddrIndex: market?.feeAddrIndex ?? null }
    }
  }

  throw new HttpError(404, `no route for ${method} ${p}`)
}

export const ATTRIBUTION = {
  source: 'Monerica',
  url: 'https://monerica.com',
  note: 'Directory entries are mirrored from Monerica, with community corrections and independent liveness checks layered on top. Every entry links back to its source page.',
}

/**
 * Reviewing corrections and triggering probes are operator actions. They need
 * XMRPAD_OPERATOR_TOKEN to be set and presented; if it is unset, they are simply
 * unavailable rather than open to everyone.
 */
function requireOperator(req) {
  const expected = process.env.XMRPAD_OPERATOR_TOKEN ?? ''
  if (!expected) {
    throw new HttpError(
      503,
      'operator actions are disabled because XMRPAD_OPERATOR_TOKEN is not set on this server',
    )
  }
  const given = String(req.headers['x-operator-token'] ?? '')
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  // Constant-time compare, and length is checked separately because timingSafeEqual
  // throws on a length mismatch.
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new HttpError(401, 'that operator token is not valid')
  }
}

/**
 * Whether this request carries the operator token. No header: false. A header
 * on a server with no token configured: false (nothing to be operator of). A
 * wrong token: 401, so a mistyped token is not mistaken for a quiet server.
 */
function isOperator(req) {
  const given = req.headers['x-operator-token']
  if (!given || !process.env.XMRPAD_OPERATOR_TOKEN) return false
  requireOperator(req)
  return true
}

/** The env switch's reason names a variable; the public sees what it means. */
function publicHalt(h) {
  if (!h?.halted) return h
  return h.source === 'env' ? { ...h, reason: 'halted by the operator at startup; lifted only by a restart' } : h
}

const pick = (obj, keys) => {
  if (!obj || typeof obj !== 'object') return obj ?? null
  const out = {}
  for (const k of keys) if (k in obj) out[k] = obj[k]
  return out
}

/**
 * The public /api/health (audit/leak-audit.md). Kept: every field web/js
 * reads, the fee and limit terms a user is charged under, and the trust
 * headline (solvent or not, money in and out open or not, the two daemons
 * agreeing, the nettype gate passing, the custody model). Left to the
 * operator view: node URLs, wallet address and balances (the address is
 * published with the reserve proof, where it is needed), the ops log and
 * snapshot state, payout queues and timings, reorg checkpoints, rate-limit
 * policy and every free-text note naming configuration.
 */
function publicHealth(h) {
  const s = h.safety ?? {}
  return {
    ok: h.ok,
    solvency: pick(h.solvency, [
      'solvent', 'heldAtomic', 'liabilitiesAtomic', 'escrowHeldAtomic', 'requiredAtomic',
      'shortfallAtomic', 'simulated', 'checkedAt', 'warning',
    ]),
    safety: {
      halt: pick(publicHalt(s.halt), ['halted', 'reason', 'since']),
      caps: pick(s.caps, ['maxOrderAtomic', 'maxBookLiabilitiesAtomic', 'maxMarketLiabilitiesAtomic', 'marketsAtCap', 'note']),
      allowlist: pick(s.allowlist, ['enabled', 'keys', 'addresses']),
      newMoneyIn: s.halt?.source === 'env' ? 'the book is halted; exits, refunds and withdrawals still work' : s.newMoneyIn,
      moneyOut: s.moneyOut,
      nodeQuorum: { configured: s.nodeQuorum?.configured ?? false, agree: s.nodeQuorum?.agree ?? null },
      nettypeOk: s.nettypeGate ? s.nettypeGate.ok === true || Boolean(s.nettypeGate.skipped) : null,
    },
    network: h.network,
    networkByte: h.networkByte,
    wallet: pick(h.wallet, ['height', 'synced']),
    simulated: h.simulated,
    confirmationsRequired: h.confirmationsRequired,
    exitFinalityConfirmations: h.exitFinalityConfirmations,
    depositToSellable: h.depositToSellable,
    minBuyAtomic: h.minBuyAtomic,
    minBuy: h.minBuy,
    tokensPerUnit: h.tokensPerUnit,
    fees: h.fees,
    maxTotalBuyBps: h.maxTotalBuyBps,
    maxCreatorBps: h.maxCreatorBps,
    poolLpBps: h.poolLpBps,
    maxPoolCreatorBps: h.maxPoolCreatorBps,
    rules: h.rules,
    phase: h.phase,
    platformBps: h.platformBps,
    terminalBps: h.terminalBps,
    defaultCreatorBps: h.defaultCreatorBps,
    feeSplitNames: h.feeSplitNames,
    symbolExclusive: h.symbolExclusive,
    exitFee: pick(h.exitFee, ['atomic', 'tier', 'basis', 'floorAtomic', 'note']),
    // The vault address is already public in the signed rules; the sync date
    // is a timestamp the operator signed. Neither is a balance.
    custody: pick(h.custody, ['enabled', 'model', 'vaultAddress', 'lastMultisigSync']),
    curveDefaults: h.curveDefaults,
    graduationReserveAtomic: h.graduationReserveAtomic,
    feesLockedAtCreation: h.feesLockedAtCreation,
    modes: h.modes,
    defaultModes: h.defaultModes,
    sealed: h.sealed,
    operatorPk: h.operatorPk,
    liquidNfts: h.liquidNfts,
    accounts: pick(h.accounts, ['enabled', 'mailEnabled']),
    onramp: h.onramp,
    swapWidget: h.swapWidget,
    rewards: h.rewards,
    referrals: pick(h.referrals, ['platformShareBps', 'createShareBps', 'note']),
  }
}

const required = (url, name) => {
  const v = url.searchParams.get(name)
  if (!v) throw new HttpError(400, `the ${name} parameter is required`)
  return v
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw ?? fallback)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

async function readBody(req, limit = 1_000_000) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'request body is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req) {
  const raw = (await readBody(req)).toString('utf8')
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'request body is not valid JSON')
  }
}

async function readOpBytes(req) {
  const raw = (await readBody(req)).toString('utf8').trim()
  try {
    return unhex(raw)
  } catch {
    throw new HttpError(400, 'an op must be sent as a hex string')
  }
}

/** Account protections: the second-factor proof travels beside a money-out
 *  op in the x-xmrpad-second-factor header, never inside the signed op, so op
 *  bytes, signatures and receipts are unchanged (docs/account-protections.md). */
function opAuth(req) {
  const v = req.headers[SECOND_FACTOR_HEADER]
  return { secondFactor: typeof v === 'string' && v.length > 0 ? v : null }
}

/** Read an op that may create a key's first note, and commit the key's
 *  account link (x-xmrpad-account-link) before the op is looked at, so a
 *  note whose request said "this belongs to account A" is gated from its
 *  first moment. No header: nothing happens, exactly as before. A header on
 *  a book without protections is refused rather than ignored: the client
 *  believes the note will be protected, and it would not be. */
async function readBirthOp(req, book) {
  const op = await readOpBytes(req)
  const v = req.headers[ACCOUNT_LINK_HEADER]
  if (typeof v === 'string' && v.length > 0) {
    if (!book.protections) throw new HttpError(400, 'this book does not link keys to accounts; the op was not sent, so nothing was paid')
    book.protections.linkForOp(op, v, NETWORK_BYTE)
  }
  return op
}

/** GET /rules.json and /api/rules. Counts of the allowlist are live and
 *  unsigned (they change when its file is edited); entries are never shown. */
function rulesDocument(book, url) {
  const v = url.searchParams.get('version')
  if (v !== null) {
    const record = book.rules.version(v)
    if (!record) throw new HttpError(404, `no rules version ${v}`)
    return record
  }
  const list = book.safety.allowlist.status()
  return book.rules.document(Date.now(), {
    allowlist: { enabled: list.enabled, keys: list.keys ?? 0, addresses: list.addresses ?? 0 },
    halt: publicHalt(book.safety.halt()),
    note: 'halt is a kill switch on new money only. It is not a rule and is never delayed: stopping money in protects users. Exits keep working while halted.',
  })
}

function send(res, status, payload) {
  const body = JSON.stringify(payload, jsonReplacer)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Maps a URL path to a file the browser may load, or null. An allow-list, not
 * a clean-up: web/ files with a served extension, plus SHARED_FILES. Every
 * segment must be a plain name, so encoded or backslashed dots, dotfiles,
 * drive letters, NTFS streams, 8.3 short names, backups (~ .bak .orig) and
 * source maps are refused before the disk is touched. Pure, for the tests.
 */
export function resolveStatic(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null
  if (pathname === '/') pathname = '/index.html'
  if (SHARED_FILES.has(pathname)) return SHARED_FILES.get(pathname)
  if (DOWNLOAD_FILES.has(pathname)) return DOWNLOAD_FILES.get(pathname)
  if (pathname.startsWith('/shared/')) return null
  const rel = pathname.startsWith('/web/') ? pathname.slice('/web'.length) : pathname
  const segments = rel.slice(1).split('/')
  if (!segments.every((s) => SAFE_SEGMENT.test(s) && !s.endsWith('.'))) return null
  if (!Object.hasOwn(MIME, extname(segments.at(-1)))) return null
  // web/characters holds an internal builder (unbuilt, commented JS that no
  // public page uses) next to its built assets. Only the built assets leave:
  // PNG parts, and the parts manifests (served with raw-art paths stripped).
  if (segments[0] === 'characters') {
    const ext = extname(segments.at(-1))
    const isManifest = ext === '.json' && segments[1] === 'parts' && segments.length === 3
    if (ext !== '.png' && !isManifest) return null
  }
  const target = join(WEB_ROOT, ...segments)
  return target.startsWith(WEB_ROOT + sep) ? target : null
}

let realRoots = null

/**
 * A characters manifest without its `source` fields, which name the raw art
 * files the parts were cut from. Everything a page needs to draw a character
 * stays. Unparseable input is refused rather than served as written.
 */
export function stripRawArtPaths(bytes) {
  const drop = (v) => {
    if (Array.isArray(v)) return v.map(drop)
    if (v && typeof v === 'object') {
      const out = {}
      for (const [k, val] of Object.entries(v)) if (k !== 'source') out[k] = drop(val)
      return out
    }
    return v
  }
  return JSON.stringify(drop(JSON.parse(String(bytes))))
}

async function serveStatic(req, res, pathname, social = null) {
  const notFound = () => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('not found')
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' })
    res.end('method not allowed')
    return
  }
  const target = resolveStatic(pathname)
  if (!target) return notFound()
  // the profile page exists only with social on
  if (!social && target.toLowerCase() === join(WEB_ROOT, 'u.html').toLowerCase()) return notFound()
  try {
    // A symlink inside web/ must not lead out of it.
    realRoots ??= {
      web: (await realpath(WEB_ROOT)) + sep,
      shared: new Set(await Promise.all([...SHARED_FILES.values()].map((f) => realpath(f).catch(() => f)))),
    }
    const real = await realpath(target)
    if (!real.startsWith(realRoots.web) && !realRoots.shared.has(real)) return notFound()
    let file = await readFile(real)
    if (real.startsWith(join(realRoots.web, 'characters')) && extname(real) === '.json') file = Buffer.from(stripRawArtPaths(file))
    if (social && extname(target) === '.html') file = social.inject(file, pathname === '/' ? '/index.html' : pathname)
    // no-cache plus a content tag: the browser keeps its copy and asks each
    // time; an unchanged file answers 304 with no body, a deploy is seen at once.
    const etag = `"${crypto.createHash('sha256').update(file).digest('base64url').slice(0, 27)}"`
    const headers = { 'content-type': MIME[extname(target)] ?? 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', etag }
    if (String(req.headers['if-none-match'] ?? '').split(/\s*,\s*/).includes(etag)) {
      res.writeHead(304, { 'cache-control': 'no-cache', etag })
      res.end()
      return
    }
    res.writeHead(200, headers)
    res.end(req.method === 'HEAD' ? undefined : file)
  } catch {
    notFound()
  }
}

export function startWatcher(book, intervalMs = WATCH_INTERVAL_MS, onramp = null, swaps = null) {
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      if (onramp) {
        // Before the order settler, so a delivered swap fills in this sweep.
        for (const s of await onramp.tick()) {
          console.log(`[xmrpad] swap ${s.swapId?.slice(0, 8)} -> ${s.status}${s.reason ? `: ${s.reason}` : ''}`)
        }
      }
      const { fees, orders } = await book.tick()
      for (const f of fees) console.log(`[xmrpad] market ${f.assetId.slice(0, 8)} activated`)
      for (const o of orders) {
        if (o.status !== 'confirming') {
          console.log(`[xmrpad] order ${o.orderId?.slice(0, 8)} -> ${o.status}${o.reason ? `: ${o.reason}` : ''}`)
        }
      }
      // One-tap swaps reconcile after the book has credited this pass's deposits.
      if (swaps) for (const s of await swaps.tick()) console.log(`[xmrpad] ramp swap ${s.swapId.slice(0, 8)} ${s.from} -> ${s.state}`)
    } catch (err) {
      console.error('[xmrpad] watcher:', err.message ?? err)
    } finally {
      running = false
    }
  }, intervalMs)
  timer.unref?.()
  return timer
}

/** Hourly: move kept platform fees into the operator balance (no-op without a key). */
export function startEarningsSweep(book, { intervalMs = 60 * 60 * 1000 } = {}) {
  if (!OWNER_BALANCE_PK) return null
  const run = async () => {
    try {
      const r = await book.balances.sweepPlatformEarnings({ ownerPk: OWNER_BALANCE_PK })
      if (r.movedAtomic > 0n) console.log(`[xmrpad] earnings sweep moved ${r.movedAtomic} atomic`)
    } catch (err) {
      console.error('[xmrpad] earnings sweep:', err.message ?? err)
    }
  }
  const timer = setInterval(run, intervalMs)
  timer.unref?.()
  setTimeout(run, 60_000).unref?.()
  return timer
}

/**
 * Trickles through the directory checking whether listed sites still respond.
 * Small batches on a long interval: this is bookkeeping, not a scanner.
 */
export function startProber(directory, { intervalMs = 15 * 60 * 1000, limit = 8 } = {}) {
  if (process.env.XMRPAD_PROBE === 'off') return null
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      const results = await probeBatch(directory, { limit })
      const bad = results.filter((r) => !r.ok).length
      if (results.length) {
        console.log(`[xmrpad] probed ${results.length} listed site(s), ${bad} not responding`)
      }
    } catch (err) {
      console.error('[xmrpad] prober:', err.message ?? err)
    } finally {
      running = false
    }
  }, intervalMs)
  timer.unref?.()
  return timer
}

/**
 * The fields GET /api/order/<id> may return without proof of ownership (red
 * team H5): progress and amounts only. Everything here is what the web
 * clients poll for (web/js/trade.js, terminal.js, pool.js read status,
 * reason, receivedAtomic, unitsFilled, spentAtomic, clearingPrice, lpShares
 * and, in simulation, addressIndex). addressIndex is the wallet's internal
 * counter, not an address: it cannot be turned into one without the view key.
 */
const PUBLIC_ORDER_FIELDS = [
  'id',
  'assetId',
  'kind',
  'status',
  'reason',
  'createdHeight',
  'expiresHeight',
  'confirmations',
  'receivedAtomic',
  'minAtomic',
  'maxPrice',
  'unitsFilled',
  'spentAtomic',
  'clearingPrice',
  'refundAtomic',
  'addressIndex',
  'lpShares',
  'lpNoteUnits',
  'lpMinShares',
  'createdAt',
  'filledAt',
  // Deposit progress (book.orderStatus): what the wallet shows on the order's
  // address, mempool included, and the plain-words state. Display only and
  // amounts only: no txid, no address. seenAtomic is what was seen, never
  // what was credited; receivedAtomic stays the settled figure.
  'seenAtomic',
  'seenAt',
  'mempool',
  'seenDropped',
  'confirmationsRequired',
  'sellableAt',
  'progress',
]

export function publicOrderView(order) {
  const view = {}
  for (const key of PUBLIC_ORDER_FIELDS) if (key in order) view[key] = order[key]
  // Whether a refund address was given, never the address itself.
  view.hasRefundAddress = Boolean(order.refundTo)
  return view
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const db = openDb(DB_PATH)
  const wallet = makeWallet()
  const book = new Book(db, wallet)
  // Nettype gate, before anything reads or moves money: the wallet and every
  // configured daemon must report XMRPAD_NETWORK, or the process exits.
  try {
    book.safety.nettype = await nettypeGate({
      wallet,
      daemons: [book.daemon, book.safety.quorum.secondary],
      network: NETWORK,
    })
    console.log(
      book.safety.nettype.skipped
        ? `[xmrpad] nettype gate skipped: ${book.safety.nettype.skipped}`
        : `[xmrpad] nettype gate: wallet and ${book.safety.nettype.daemons.length} daemon(s) are on ${NETWORK}`,
    )
  } catch (err) {
    console.error(`[xmrpad] ${err.message ?? err}`)
    process.exit(1)
  }
  // A previous process may have stopped mid-send. Settle those from the
  // wallet's history before anything else moves money; the tick repeats this.
  book
    .resolvePayouts()
    .then((r) => r.length && console.log(`[xmrpad] resolved ${r.length} interrupted payout(s) at startup`))
    .catch((err) => console.error('[xmrpad] startup payout resolution failed:', err.message ?? err))
  const directory = new Directory(openDirectory(process.env.XMRPAD_DIRECTORY_DB ?? 'data/directory.db'))
  const provider = makeSwapProvider()
  // Ownership is not optional in production: without this, anyone holding an
  // order id can attach a swap to it, take its single live-swap slot, and
  // keep re-arming its expiry (red team M10; attack suite V-ONRAMP1).
  const onramp = provider ? new OnRamp(book, provider, { requireOwnerSig: true }) : null
  // One-tap SOL/USDC swaps (XMRPAD_ONRAMP=trocador|mock; null otherwise).
  const swaps = swapDeskFromEnv(book)
  if (swaps) console.log(`[xmrpad] swaps on: provider=${swaps.provider.id}${swaps.solana.configured ? '' : ' (no XMRPAD_SOLANA_RPC: the Solana proxy answers 503)'}`)
  // Optional logins (XMRPAD_ACCOUNTS=on; null when off or misconfigured).
  const accounts = accountsFromEnv()
  if (accounts) console.log(`[xmrpad] accounts on: rpId=${accounts.rpId} mail=${accounts.mailer.mode}`)
  // Optional profiles + chat (XMRPAD_SOCIAL=on; null when off or misconfigured).
  const social = socialFromEnv(process.env, { roomExists: (assetId) => Boolean(book.market(assetId)) })
  if (social) console.log('[xmrpad] social on: profiles and chat via the universe server')
  const media = new Media({ dir: process.env.XMRPAD_MEDIA_DIR ?? join(resolve(DB_PATH), '..', 'media') })
  const server = createServer({ db, wallet, book, directory, onramp, accounts, social, swaps, media })
  server.listen(PORT, LISTEN_HOST, () => {
    console.log(`[xmrpad] listening on http://${LISTEN_HOST.includes(':') ? `[${LISTEN_HOST}]` : LISTEN_HOST}:${PORT}`)
    console.log(`[xmrpad] network=${NETWORK} wallet=${WALLET_MODE} db=${DB_PATH}`)
    console.log(
      onramp
        ? `[xmrpad] on-ramp=${ONRAMP.mode} provider=${provider.name}: buyers can pay an order in ${onramp.assets().length} other coins`
        : '[xmrpad] on-ramp off: buyers must arrive holding XMR',
    )
    if (WALLET_MODE === 'sim') {
      console.log('[xmrpad] SIMULATED WALLET: no real Monero moves. Set XMRPAD_WALLET=rpc for stagenet.')
    }
  })
  startWatcher(book, WATCH_INTERVAL_MS, onramp, swaps)
  // The exit fee's live estimate, independent of the watcher's pass.
  book.startFeeRefresh()
  startProber(directory)
  startEarningsSweep(book)
  wallet
    .info()
    .then((i) => console.log(`[xmrpad] wallet height ${i.height}, primary ${i.primaryAddress}`))
    .catch((err) => console.error('[xmrpad] wallet unreachable:', err.message ?? err))
}

export { moneroUri }
