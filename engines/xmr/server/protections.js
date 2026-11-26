// Account protections (tasks/account-login-security.md section 2, part B).
//
// An account is an ed25519 key. Protections are opt-in per key and enforced by
// the book on every op that can move value the book holds for that key:
//
//   second factor   once enabled, every payout or spend op, and every
//                   protection change, needs a fresh proof bound to that
//                   op's or request's own digest (docs/account-protections.md)
//   allowlist       payouts only to addresses that have been listed for 48 h
//   daily limit     rolling 24 h cap on atomic XMR paid out
//   freeze          blocks every payout and spend; queued payouts are held
//
// Strengthening is instant. Weakening (disable the second factor, switch the
// allowlist off, raise or clear the limit, unfreeze, unlink a key) waits out
// a delay and can be cancelled meanwhile. Every change and every withdrawal
// raises an alert. (Part A's email change has its own 2FA + 24 h + cancel
// link in server/accounts.js; it is not scheduled here.)
//
// Key linking. A user signs ops with many unlinkable keys (a fresh note key
// per order, plus creator, referrer and NFT keys); none of them is the
// account key. A key is put under an account by a link statement that BOTH
// keys sign (XPAD-LINK-V1, network-bound, single-use nonce). From then on
// every gate on that key resolves to the account's settings. Linking is
// instant; unlinking is a weakening change. New notes are linked from birth:
// the link rides in the x-xmrpad-account-link header of the request that
// posts the order, and is committed before the order is looked at. Op bytes
// never change.
//
// The whole module is behind XMRPAD_ACCOUNTS (off by default). Off, the book
// never constructs it and nothing here runs. On, a key that never turned a
// protection on behaves exactly as before: its payouts are only recorded (so
// a later freeze can hold them and a later limit can count them).
//
// The second factor itself is part A's (server/accounts.js): it is injected as
// `verifySecondFactor(accountPk, proof, boundDigestHex)`. Alerts go out through
// the injected `alert(accountPk, kind, details)` and are kept in-app here too.

import crypto from 'node:crypto'
import { HttpError } from './book.js'
import { ensureProtectionSchema, now as bookNow } from './db.js'
import { decodeAddress, base58Decode, base58Encode } from './moneroaddr.js'
import { isSolanaAddress } from './solana.js'
import { opDigest, publicKeyFromRaw, verifyOp } from './ops.js'
import { transaction } from './outbox.js'
import { OPCODE, hex } from '../shared/ops-codec.js'

const HOUR = 60 * 60 * 1000

export const PROTECTION_DEFAULTS = Object.freeze({
  /** A newly listed address becomes usable after this long. */
  addressDelayMs: 48 * HOUR,
  /** Every weakening change waits this long. */
  weakenDelayMs: 24 * HOUR,
  /** The daily limit's rolling window. */
  windowMs: 24 * HOUR,
})

/** Where the second-factor proof travels: a request header, never the op. */
export const SECOND_FACTOR_HEADER = 'x-xmrpad-second-factor'
/** Matches part A's parseFactor bound. Node's default header limit is 16 KB in total. */
export const MAX_PROOF_LEN = 16384
export const SECURITY_DOMAIN = 'XPAD-SECURITY-V1'
/** Link statements: one key put under an account, signed by both. */
export const LINK_DOMAIN = 'XPAD-LINK-V1'
/** Where a birth link travels beside an op that creates a key's first note. */
export const ACCOUNT_LINK_HEADER = 'x-xmrpad-account-link'
export const MAX_LINK_LEN = 1024

/** XMRPAD_ACCOUNTS=on|off. Anything else refuses to start. */
export function accountsEnabled(flag = process.env.XMRPAD_ACCOUNTS ?? 'off') {
  const f = String(flag).trim().toLowerCase()
  if (f === 'on') return true
  if (f === 'off' || f === '') return false
  throw new Error(`XMRPAD_ACCOUNTS must be on or off, got ${flag}`)
}

/**
 * Every opcode the codec knows, classified. A new opcode that is not listed
 * here makes test/protections-bypass.test.mjs fail until someone decides what
 * it is.
 *
 *   payout   names an address the book pays from value it holds for the key
 *   spend    moves value the book holds for the key without paying out
 *            (a swap or pool deposit can route value to whoever priced the
 *            pool; handing over the creator role gives future earnings away)
 *   inflow   brings new money in from outside; a refund goes back to the
 *            address signed in the same op that brought the money
 *   safe     moves nothing (delist, cancel, accept a role, bind a referrer)
 */
export const OP_CLASS = Object.freeze({
  [OPCODE.ORDER]: 'inflow',
  [OPCODE.EXIT]: 'payout',
  [OPCODE.CLAIM]: 'payout',
  [OPCODE.LP_ADD]: 'spend', // 'inflow' when it spends no note: see classifyOp
  [OPCODE.LP_REMOVE]: 'payout',
  [OPCODE.CREATOR_CLAIM]: 'payout',
  [OPCODE.CREATOR_TRANSFER_OFFER]: 'spend',
  [OPCODE.CREATOR_TRANSFER_ACCEPT]: 'safe',
  [OPCODE.CREATOR_TRANSFER_CANCEL]: 'safe',
  [OPCODE.REFERRAL_BIND]: 'safe',
  [OPCODE.REFERRAL_CLAIM]: 'payout',
  [OPCODE.ROUTE_ORDER]: 'inflow',
  [OPCODE.PAIR_SWAP]: 'spend',
  [OPCODE.PAIR_LP_ADD]: 'spend',
  [OPCODE.PAIR_LP_REMOVE]: 'spend',
  [OPCODE.CHAR_COLLECTION]: 'inflow',
  [OPCODE.CHAR_MINT]: 'inflow',
  [OPCODE.CHAR_LIST]: 'payout',
  [OPCODE.CHAR_DELIST]: 'safe',
  [OPCODE.CHAR_BUY]: 'inflow',
  [OPCODE.CHAR_REWARD_CLAIM]: 'payout',
  [OPCODE.CHAR_CREATOR_CLAIM]: 'payout',
  // Moves no money, but swapping a project's Telegram or website for a scam
  // one is how a hijacked creator key robs its buyers, so it is gated exactly
  // like a spend: refused when frozen, second factor when it is on.
  [OPCODE.LINKS_UPDATE]: 'spend',
  // In-app balances (server/balances.js, docs/balances.md). A deposit brings
  // money in; buying from a balance, selling a note into one and a transfer
  // move value the book holds for the key; a withdrawal pays it out.
  [OPCODE.BALANCE_DEPOSIT]: 'inflow',
  [OPCODE.BALANCE_BUY]: 'spend',
  [OPCODE.BALANCE_SELL]: 'spend',
  [OPCODE.BALANCE_WITHDRAW]: 'payout',
  [OPCODE.TRANSFER]: 'spend',
  // Pays a create fee (and the creator's first buy) from a balance: value the
  // book holds for the key is spent, nothing leaves the platform.
  [OPCODE.BALANCE_LAUNCH]: 'spend',
  // The auto-compound slider (server/autocompound.js). Moves nothing out, but
  // raising it on a Liquid NFT locks that NFT's future rewards into its
  // backing for ever, and on a pair position it decides what is withdrawn
  // into notes, so a hijacked key could lock or move value the owner never
  // agreed to: gated like a spend (refused when frozen, second factor on).
  [OPCODE.AUTOCOMPOUND_SET]: 'spend',
  // Placement must verify/guard its hashed signed execution, never mistake
  // the wrapper itself for the spend or for a harmless unguarded setting.
  [OPCODE.TERMINAL_ORDER]: 'delegated-spend',
  [OPCODE.TERMINAL_CANCEL]: 'safe',
})

export function classifyOp(parsed) {
  const cls = OP_CLASS[parsed.opcode]
  if (!cls) throw new Error(`opcode ${parsed.opcode} has no protection class`)
  if (parsed.opcode === OPCODE.LP_ADD && !(parsed.fields.noteValue > 0n)) return 'inflow'
  return cls
}

/** Claim-all tokens made by guardBatch; only these objects stand in for a proof. */
const batchProofs = new WeakSet()

const sha256hex = (...parts) => {
  const h = crypto.createHash('sha256')
  for (const p of parts) h.update(p)
  return h.digest('hex')
}

// ---------------------------------------------------------------- requests

const PK_RE = /^[0-9a-f]{64}$/
const NONCE_RE = /^[0-9a-f]{32,64}$/
const PARAM_KEY_RE = /^[a-z][a-zA-Z]{0,31}$/
const PARAM_VAL_RE = /^[\x21-\x7e]{0,255}$/

/**
 * Security actions. `factor`:
 *   always       a valid second-factor proof is required (enabling it)
 *   if-enabled   required once the key has turned the second factor on
 *   none         the account key's signature alone: the brakes (freeze,
 *                cancel a pending change, drop an address) and reading state.
 *                A user who lost the second factor must still be able to
 *                stop money leaving.
 */
export const ACTIONS = Object.freeze({
  state: { factor: 'none', params: [] },
  'enable-2fa': { factor: 'always', params: [] },
  'disable-2fa': { factor: 'if-enabled', params: [], weakens: true },
  'allowlist-on': { factor: 'if-enabled', params: [] },
  'allowlist-off': { factor: 'if-enabled', params: [], weakens: true },
  'address-add': { factor: 'if-enabled', params: ['address'] },
  'address-remove': { factor: 'none', params: ['id'] },
  'limit-set': { factor: 'if-enabled', params: ['atomic'] },
  'limit-clear': { factor: 'if-enabled', params: [], weakens: true },
  freeze: { factor: 'none', params: [] },
  unfreeze: { factor: 'if-enabled', params: [], weakens: true },
  'cancel-change': { factor: 'none', params: ['id'] },
  // Taking a key out from under the account. Linking is POST /api/security/link
  // (both keys sign; instant, a strengthening); unlinking weakens.
  unlink: { factor: 'if-enabled', params: ['key'], weakens: true },
  // Linked payout wallets (tasks/lp-ui-autocompound-wallets.md section 3): a
  // label per listed address and one default. Neither changes what may be
  // paid or when: the 48 h rule and the allowlist are untouched, and a
  // default must be an address whose wait is over. The default is where a
  // recovery pays the account's in-app balances (docs/balances.md).
  'address-label': { factor: 'if-enabled', params: ['id', 'label'], patterns: { label: /^[\x21-\x7e](?:[\x20-\x7e]{0,38}[\x21-\x7e])?$/ } },
  'address-default': { factor: 'if-enabled', params: ['id'] },
})

/**
 * The exact bytes a security request's key signs (after sha256): lines joined
 * by "\n", params sorted by key. The second-factor proof is bound to the same
 * digest, so a proof for one request is useless for any other.
 */
export function securityMessage({ network, accountPk, action, nonce, params = {} }) {
  const lines = [SECURITY_DOMAIN, String(network), accountPk, action, nonce]
  for (const k of Object.keys(params).sort()) lines.push(`${k}=${params[k]}`)
  return lines.join('\n')
}

export const securityDigest = (req) => sha256hex(Buffer.from(securityMessage(req), 'utf8'))

/** Sign a security request (tests, tools; the browser does the same with its key). */
export function signSecurityRequest({ network, accountPk, action, nonce, params = {} }, privateKey) {
  const digest = Buffer.from(securityDigest({ network, accountPk, action, nonce, params }), 'hex')
  return { accountPk, action, nonce, params, signature: crypto.sign(null, digest, privateKey).toString('hex') }
}

/**
 * A link statement's message: lines joined by "\n". Both the account key and
 * the linked key sign sha256(message). The domain line keeps it apart from op
 * signatures (sha256("XPAD-SIG-V1" || op)), security requests and logins; the
 * network line keeps a stagenet link off mainnet; the nonce is single-use per
 * account.
 */
export function linkMessage({ network, accountPk, key, nonce }) {
  return [LINK_DOMAIN, String(network), accountPk, key, nonce].join('\n')
}

export const linkDigest = (s) => sha256hex(Buffer.from(linkMessage(s), 'utf8'))

/** Sign a link statement with both keys (tests, tools; the browser mirrors it). */
export function signLink({ network, accountPk, key, nonce }, accountPrivateKey, keyPrivateKey) {
  const digest = Buffer.from(linkDigest({ network, accountPk, key, nonce }), 'hex')
  return {
    accountPk,
    key,
    nonce,
    accountSignature: crypto.sign(null, digest, accountPrivateKey).toString('hex'),
    keySignature: crypto.sign(null, digest, keyPrivateKey).toString('hex'),
  }
}

function parseLink(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'a link statement is a JSON object')
  const allowed = new Set(['accountPk', 'key', 'nonce', 'accountSignature', 'keySignature'])
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) throw new HttpError(400, `unknown field ${k}: a link statement carries accountPk, key, nonce, accountSignature and keySignature only`)
  }
  const accountPk = String(body.accountPk ?? '').toLowerCase()
  const key = String(body.key ?? '').toLowerCase()
  if (!PK_RE.test(accountPk) || !PK_RE.test(key)) throw new HttpError(400, 'accountPk and key must be 64-hex public keys')
  if (accountPk === key) throw new HttpError(400, 'an account key cannot be linked to itself')
  const nonce = String(body.nonce ?? '').toLowerCase()
  if (!NONCE_RE.test(nonce)) throw new HttpError(400, 'nonce must be 32 to 64 hex characters, fresh for every link')
  const accountSignature = String(body.accountSignature ?? '').toLowerCase()
  const keySignature = String(body.keySignature ?? '').toLowerCase()
  if (!/^[0-9a-f]{128}$/.test(accountSignature) || !/^[0-9a-f]{128}$/.test(keySignature)) throw new HttpError(400, 'signatures must be 128 hex characters')
  return { accountPk, key, nonce, accountSignature, keySignature }
}

function verifyLinkSignatures(l, network) {
  const digest = Buffer.from(linkDigest({ ...l, network }), 'hex')
  const ok = (pk, sig) => {
    try {
      return crypto.verify(null, digest, publicKeyFromRaw(Buffer.from(pk, 'hex')), Buffer.from(sig, 'hex'))
    } catch {
      return false
    }
  }
  // Both, always: the key's owner consents to being gated, and the account
  // consents to taking the key on. Neither can be linked by a stranger.
  if (!ok(l.accountPk, l.accountSignature)) throw new HttpError(403, 'the link is not signed by the account key')
  if (!ok(l.key, l.keySignature)) throw new HttpError(403, 'the link is not signed by the key being linked')
}

function parseRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'a security request is a JSON object')
  const allowed = new Set(['accountPk', 'action', 'nonce', 'params', 'signature'])
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) throw new HttpError(400, `unknown field ${k}: a security request carries accountPk, action, nonce, params and signature only`)
  }
  const accountPk = String(body.accountPk ?? '').toLowerCase()
  if (!PK_RE.test(accountPk)) throw new HttpError(400, 'accountPk must be a 64-hex public key')
  const action = String(body.action ?? '')
  const spec = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null
  if (!spec) throw new HttpError(400, `unknown security action ${action}`)
  const nonce = String(body.nonce ?? '').toLowerCase()
  if (!NONCE_RE.test(nonce)) throw new HttpError(400, 'nonce must be 32 to 64 hex characters, fresh for every request')
  const signature = String(body.signature ?? '').toLowerCase()
  if (!/^[0-9a-f]{128}$/.test(signature)) throw new HttpError(400, 'signature must be 128 hex characters')
  const raw = body.params ?? {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'params must be an object')
  const params = {}
  for (const [k, v] of Object.entries(raw)) {
    // Unknown keys are refused, not ignored: nothing a client sends can set a
    // time, a delay or a flag the server did not ask for.
    if (!spec.params.includes(k)) throw new HttpError(400, `${action} takes no parameter ${k}`)
    if (!PARAM_KEY_RE.test(k) || typeof v !== 'string' || !(spec.patterns?.[k] ?? PARAM_VAL_RE).test(v)) {
      throw new HttpError(400, `parameter ${k} must be a printable string without spaces`)
    }
    params[k] = v
  }
  for (const k of spec.params) if (!(k in params)) throw new HttpError(400, `${action} needs parameter ${k}`)
  return { accountPk, action, nonce, signature, params, spec }
}

function verifySignature(req, network) {
  const digest = Buffer.from(securityDigest({ ...req, network }), 'hex')
  let ok = false
  try {
    ok = crypto.verify(null, digest, publicKeyFromRaw(Buffer.from(req.accountPk, 'hex')), Buffer.from(req.signature, 'hex'))
  } catch {
    ok = false
  }
  if (!ok) throw new HttpError(403, 'the signature does not match the account key')
}

// ---------------------------------------------------------------- addresses

/**
 * One canonical form per destination, so the same address written another way
 * cannot skip the delay: surrounding whitespace is dropped, the base58 is
 * decoded and checksummed for this book's network and re-encoded (Monero's
 * block base58 has exactly one encoding per byte string). Anything else,
 * including invisible or look-alike characters, is refused.
 *
 * Integrated addresses and subaddresses are distinct entries: an integrated
 * address embeds a standard address plus a payment ID, and allowing one never
 * allows the other.
 *
 * `sol:<base58>` is a swap destination (server/swap.js, docs/onramp.md): the
 * Solana address an off-ramp swap pays. It is listed and waits 48 h exactly
 * like a Monero address; base58 has one canonical form per 32 bytes.
 */
export function normalizeAddress(address, { network, allowSimulated = false } = {}) {
  const a = String(address ?? '').trim()
  if (allowSimulated && /^SIM-[A-Za-z0-9-]{1,120}$/.test(a)) return { ok: true, address: a, kind: 'simulated' }
  if (a.startsWith('sol:')) return isSolanaAddress(a.slice(4)) ? { ok: true, address: a, kind: 'swap-dest' } : { ok: false, reason: 'not a Solana address' }
  const d = decodeAddress(a)
  if (!d.ok) return { ok: false, reason: d.reason }
  const want = network === 'regtest' ? 'mainnet' : network
  if (want && d.network !== want) return { ok: false, reason: `that is a ${d.network} address; this book runs on ${network}` }
  const canonical = base58Encode(base58Decode(a))
  if (canonical !== a) return { ok: false, reason: 'not a canonical Monero address' }
  return { ok: true, address: canonical, kind: d.kind }
}

const display = (a) => (a.length > 16 ? `${a.slice(0, 6)}...${a.slice(-6)}` : a)

export { ensureProtectionSchema }

// ---------------------------------------------------------------- the module

const refuseAll = async () => false

export class Protections {
  /**
   * `now` is the book's clock (db.js now). Nothing a request carries is ever
   * read as a time. `verifySecondFactor` and `alert` are part A's; until they
   * are attached no proof verifies, so no key can turn the second factor on
   * and every account behaves as before.
   */
  constructor(db, { now = bookNow, network = 'stagenet', allowSimulated = false, verifySecondFactor = null, alert = null, delays = {} } = {}) {
    this.db = db
    this.now = now
    this.network = network
    this.allowSimulated = allowSimulated
    this.delays = { ...PROTECTION_DEFAULTS, ...delays }
    this.verifySecondFactor = verifySecondFactor ?? refuseAll
    this.alertSink = alert
    ensureProtectionSchema(db)
    db.exec(`CREATE TABLE IF NOT EXISTS prot_spend_revisions (
      account_pk TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0
    )`)
    // Labels and the default payout address (address-label, address-default).
    const cols = new Set(db.prepare('PRAGMA table_info(prot_addresses)').all().map((c) => c.name))
    if (!cols.has('label')) db.exec("ALTER TABLE prot_addresses ADD COLUMN label TEXT NOT NULL DEFAULT ''")
    if (!cols.has('is_default')) db.exec('ALTER TABLE prot_addresses ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0')
  }

  /**
   * The account's default payout address, whole, or '' when it has none (or
   * the default was removed). Only ever an address whose 48 h wait is over.
   * Server-side use only (the recovery manifest); never sent to a client.
   */
  defaultPayoutAddress(pk) {
    const accountPk = this.#resolve(String(pk))
    const r = this.db
      .prepare("SELECT address FROM prot_addresses WHERE account_pk = ? AND status = 'listed' AND is_default = 1 AND active_at <= ? ORDER BY added_at DESC LIMIT 1")
      .get(accountPk, this.now())
    return r?.address ?? ''
  }

  /** Plug part A in (server/accounts.js). See docs/account-protections.md. */
  attach({ verifySecondFactor, alert, payoutAlias } = {}) {
    if (verifySecondFactor) this.verifySecondFactor = verifySecondFactor
    if (alert) this.alertSink = alert
    // server/swap.js: (address) => 'sol:<dest>' for an open off-ramp quote's
    // provider deposit address, else null. Server-side only.
    if (payoutAlias) this.payoutAlias = payoutAlias
  }

  // ---------------------------------------------------------------- reads

  #account(pk) {
    return this.db.prepare('SELECT * FROM prot_accounts WHERE account_pk = ?').get(pk) ?? null
  }

  #ensureAccount(pk) {
    const at = this.now()
    this.db.prepare('INSERT OR IGNORE INTO prot_accounts (account_pk, created_at, updated_at) VALUES (?, ?, ?)').run(pk, at, at)
    return this.#account(pk)
  }

  #set(pk, column, value) {
    // Columns are a fixed set named in this file, never from a request.
    transaction(this.db, () => {
      this.db.prepare(`UPDATE prot_accounts SET ${column} = ?, updated_at = ? WHERE account_pk = ?`).run(value, this.now(), pk)
      this.db.prepare(`INSERT INTO prot_spend_revisions (account_pk,revision) VALUES (?,1)
        ON CONFLICT(account_pk) DO UPDATE SET revision = revision + 1`).run(pk)
    })
  }

  #spendRevision(pk) {
    return this.db.prepare('SELECT CAST(revision AS TEXT) AS revision FROM prot_spend_revisions WHERE account_pk = ?').get(pk)?.revision ?? '0'
  }

  #linkOf(pk) {
    return this.db.prepare("SELECT account_pk FROM prot_links WHERE sub_pk = ? AND status = 'linked'").get(pk) ?? null
  }

  /**
   * The account whose settings gate `pk`: the account it is linked to, or the
   * key itself. A due unlink is applied first, so a key leaves its account at
   * the unlink's effective time and never before.
   */
  #resolve(pk) {
    const l = this.#linkOf(pk)
    if (!l) return pk
    this.#settle(l.account_pk)
    return this.#linkOf(pk)?.account_pk ?? pk
  }

  /**
   * The account that gates `pk` (the key itself when unlinked), and whether
   * that account has turned any protection on. For server/balances.js, which
   * keeps value moved by a protected key inside the same account.
   */
  accountOf(pk) {
    const accountPk = this.#resolve(String(pk))
    return { accountPk, protected: !!this.#account(accountPk) }
  }

  /** Listed addresses whose delay has passed. */
  #activeAddress(pk, address, at) {
    return !!this.db
      .prepare("SELECT 1 FROM prot_addresses WHERE account_pk = ? AND address = ? AND status = 'listed' AND active_at <= ?")
      .get(pk, address, at)
  }

  /**
   * Paid or owed in the rolling window: every recorded payout whose intent is
   * not cancelled, of the account and of every key linked to it (a payout
   * recorded under a key before it was linked still counts).
   */
  windowUsedAtomic(pk, at = this.now()) {
    let total = 0n
    for (const r of this.db
      .prepare(
        `SELECT p.amount_atomic FROM prot_payouts p
           LEFT JOIN payout_intents i ON i.kind = p.kind AND i.ref = p.ref
         WHERE (p.account_pk = ? OR p.account_pk IN (SELECT sub_pk FROM prot_links WHERE account_pk = ? AND status = 'linked'))
           AND p.created_at > ? AND (i.status IS NULL OR i.status != 'cancelled')`,
      )
      .all(pk, pk, at - this.delays.windowMs)) {
      total += BigInt(r.amount_atomic)
    }
    return total
  }

  /**
   * Apply this account's weakening changes whose delay has passed. Called on
   * every read and every check, so a change is in force from its effective
   * time on, and never before.
   */
  #settle(pk) {
    const at = this.now()
    const due = this.db
      .prepare("SELECT * FROM prot_changes WHERE account_pk = ? AND status = 'pending' AND effective_at <= ? ORDER BY effective_at ASC")
      .all(pk, at)
    for (const c of due) {
      const params = JSON.parse(c.params || '{}')
      if (c.action === 'unlink') {
        this.db
          .prepare("UPDATE prot_links SET status = 'unlinked', closed_at = ? WHERE sub_pk = ? AND account_pk = ? AND status = 'linked'")
          .run(at, String(params.key ?? ''), pk)
      } else if (c.action === 'disable-2fa') this.#set(pk, 'second_factor', 0)
      else if (c.action === 'allowlist-off') this.#set(pk, 'allowlist_on', 0)
      else if (c.action === 'limit-raise') this.#set(pk, 'limit_atomic', params.atomic ?? '')
      else if (c.action === 'unfreeze') {
        this.#set(pk, 'frozen', 0)
        this.#set(pk, 'frozen_at', 0)
      }
      this.db.prepare("UPDATE prot_changes SET status = 'applied', closed_at = ? WHERE id = ?").run(at, c.id)
      this.#event(pk, 'change-applied', { id: c.id, action: c.action })
    }
  }

  // ---------------------------------------------------------------- alerts

  /** `sink: false` keeps an event in-app only (a link made at every order would flood the mailbox). */
  #event(pk, kind, details = {}, { sink = true } = {}) {
    this.db
      .prepare('INSERT INTO prot_events (account_pk, kind, details, created_at) VALUES (?, ?, ?, ?)')
      .run(pk, kind, JSON.stringify(details, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), this.now())
    if (sink) this.#sink(pk, kind, details)
  }

  #sink(pk, kind, details) {
    if (!this.alertSink) return
    // An alert can never break a payout or a change.
    try {
      const out = this.alertSink(pk, kind, details)
      if (out && typeof out.catch === 'function') out.catch((err) => console.error('[xmrpad] alert failed:', err))
    } catch (err) {
      console.error('[xmrpad] alert failed:', err)
    }
  }

  // ---------------------------------------------------------------- second factor

  async #verifyFactor(pk, proof, digestHex) {
    if (typeof proof !== 'string' || proof.length === 0) {
      throw new HttpError(403, `second factor required: send a proof bound to this request's digest ${digestHex} in the ${SECOND_FACTOR_HEADER} header`)
    }
    if (proof.length > MAX_PROOF_LEN) throw new HttpError(400, 'the second-factor proof is too long')
    // Per account: a six-digit TOTP code is not unique across accounts, and a
    // book-wide key refused one account's valid code because another account
    // had once typed the same digits (V-PROT2c). Proofs only ever verify
    // against their own account's factor, so nothing is lost by scoping.
    const proofHash = sha256hex(Buffer.from(`${pk}\n${proof}`, 'utf8'))
    const seen = this.db.prepare('SELECT digest, account_pk FROM prot_proofs WHERE proof_hash = ?').get(proofHash)
    if (seen && (seen.digest !== digestHex || seen.account_pk !== pk)) {
      throw new HttpError(403, 'this second-factor proof was already used for a different request; make a fresh one')
    }
    let verdict
    try {
      verdict = await this.verifySecondFactor(pk, proof, digestHex)
    } catch (err) {
      throw new HttpError(503, 'the second factor could not be checked; try again shortly', String(err?.message ?? err))
    }
    if (!(verdict === true || verdict?.ok === true)) throw new HttpError(403, 'second factor rejected')
    this.db.prepare('INSERT OR IGNORE INTO prot_proofs (proof_hash, account_pk, digest, used_at) VALUES (?, ?, ?, ?)').run(proofHash, pk, digestHex, this.now())
  }

  // ---------------------------------------------------------------- ops

  /**
   * Before an op that moves value is processed, outside any lock: the cheap
   * refusals first (frozen, address not allowed), so a doomed op does not
   * burn a one-time code, then the second factor. Returns a guard the book
   * hands back to commitPayout/commitListing/assertSpend, which re-check under
   * the transaction, since the account may change while the op awaits.
   * Returns null for ops that move nothing the book holds.
   */
  async guardOp(parsed, secondFactor = null) {
    const cls = classifyOp(parsed)
    if (cls === 'delegated-spend') throw new HttpError(400, 'a terminal authorization must verify and guard its signed inner execution; the wrapper alone is insufficient')
    if (cls !== 'payout' && cls !== 'spend') return null
    const signerPk = hex(parsed.signerPk)
    // A linked key is gated by its account's settings, and the second factor
    // is the account's: the proof is checked against the account key.
    const accountPk = this.#resolve(signerPk)
    // The 32 bytes the op's key signed: the proof is bound to exactly this op.
    const digest = hex(opDigest(parsed.raw, parsed.bodyLen))
    const guard = { accountPk, signerPk, digest, opcode: parsed.opcode, cls, verified: false }
    this.#settle(accountPk)
    const acct = this.#account(accountPk)
    if (!acct) return guard
    this.#assertNotFrozen(acct)
    if (cls === 'payout' && acct.allowlist_on) this.#assertListed(accountPk, parsed.fields.payoutTo)
    if (acct.second_factor) {
      if (batchProofs.has(secondFactor)) {
        // Claim all: the factor was checked once, against the batch digest.
        if (secondFactor.accountPk !== accountPk || !secondFactor.opDigests.has(digest)) {
          throw new HttpError(403, 'second factor rejected: the claim-all proof does not cover this op')
        }
      } else await this.#verifyFactor(accountPk, secondFactor, digest)
      guard.verified = true
    }
    return guard
  }

  /**
   * Claim all (server/positions.js, docs/positions.md): the checks of
   * guardOp over a whole batch of claim ops, all or nothing, with ONE
   * second-factor proof bound to `batchDigest`. Frozen, allowlist and the
   * daily limit (against the batch total) first, so a doomed batch does not
   * burn a one-time code. The proof is recorded in the ledger against the
   * batch digest, so it is refused for any single op and any other batch.
   * Returns an in-process token that guardOp accepts as the proof of exactly
   * these ops; it cannot be sent over HTTP. Every op still passes guardOp and
   * the commit re-checks as if submitted alone.
   * `alreadyVerified`: a retry of a batch whose proof is already in the
   * ledger for this digest (the caller checked it with proofUsedFor).
   */
  async guardBatch(entries, secondFactor, batchDigest, { alreadyVerified = false } = {}) {
    const byAccount = new Map()
    const digests = new Set()
    for (const { parsed, amountAtomic } of entries) {
      if (classifyOp(parsed) !== 'payout') throw new HttpError(400, 'a claim-all batch carries claim ops only')
      const accountPk = this.#resolve(hex(parsed.signerPk))
      digests.add(hex(opDigest(parsed.raw, parsed.bodyLen)))
      if (!byAccount.has(accountPk)) byAccount.set(accountPk, [])
      byAccount.get(accountPk).push({ parsed, amount: BigInt(amountAtomic ?? 0) })
    }
    const factorAccounts = []
    for (const [accountPk, list] of byAccount) {
      this.#settle(accountPk)
      const acct = this.#account(accountPk)
      if (!acct) continue
      this.#assertNotFrozen(acct)
      if (acct.allowlist_on) for (const e of list) this.#assertListed(accountPk, e.parsed.fields.payoutTo)
      if (acct.limit_atomic !== '') {
        const limit = BigInt(acct.limit_atomic)
        const used = this.windowUsedAtomic(accountPk)
        const total = list.reduce((t, e) => t + e.amount, 0n)
        if (used + total > limit) {
          const room = limit > used ? limit - used : 0n
          throw new HttpError(403, `this would pass the account's daily withdrawal limit: ${room} of ${limit} atomic left in the last 24 h, this payout is ${total}`)
        }
      }
      if (acct.second_factor) factorAccounts.push(accountPk)
    }
    if (factorAccounts.length > 1) {
      throw new HttpError(400, 'one claim-all batch can carry the keys of one protected account only; claim for each account separately')
    }
    const accountPk = factorAccounts[0] ?? null
    if (accountPk && !alreadyVerified) await this.#verifyFactor(accountPk, secondFactor, batchDigest)
    const token = Object.freeze({ accountPk, batchDigest, opDigests: digests })
    batchProofs.add(token)
    return token
  }

  /** True when `proof` is in the ledger for `digest` under `accountPk` (a retry of the same claim-all batch). */
  proofUsedFor(accountPk, proof, digest) {
    if (typeof proof !== 'string' || proof.length === 0 || proof.length > MAX_PROOF_LEN) return false
    const proofHash = sha256hex(Buffer.from(`${accountPk}\n${proof}`, 'utf8'))
    const seen = this.db.prepare('SELECT digest, account_pk FROM prot_proofs WHERE proof_hash = ?').get(proofHash)
    return Boolean(seen && seen.digest === digest && seen.account_pk === accountPk)
  }

  #assertNotFrozen(acct) {
    if (acct.frozen) {
      throw new HttpError(403, 'this account is frozen: no withdrawal, claim or spend leaves it until it is unfrozen (second factor and a 24 h wait)')
    }
  }

  #assertListed(pk, address) {
    // A swap provider's per-swap XMR deposit address is checked as the
    // destination the user typed (`sol:<address>`), never as itself.
    const alias = this.payoutAlias?.(String(address ?? '').trim())
    if (alias) address = alias
    const n = normalizeAddress(address, { network: this.network, allowSimulated: this.allowSimulated })
    if (!n.ok || !this.#activeAddress(pk, n.address, this.now())) {
      throw new HttpError(403, 'this account only pays out to addresses on its allowlist that have finished their 48 h wait')
    }
  }

  /** Re-check everything synchronously, inside the transaction that commits the op. */
  #recheck(guard, address) {
    // The key may have been linked while the op awaited: then the account it
    // now belongs to decides, and a proof checked for another key counts for
    // nothing. (An unlink only lands at its effective time, under settle.)
    const now = guard.signerPk ? this.#resolve(guard.signerPk) : guard.accountPk
    if (guard.restingAccountPk !== undefined && now !== guard.restingAccountPk) throw new HttpError(403, 'account protection ownership changed; cancel and replace this terminal authorization')
    if (now !== guard.accountPk) {
      guard.accountPk = now
      guard.verified = false
    }
    this.#settle(guard.accountPk)
    if (guard.restingRevision !== undefined && this.#spendRevision(guard.accountPk) !== guard.restingRevision) throw new HttpError(403, 'account protections changed; cancel and replace this terminal authorization')
    const acct = this.#account(guard.accountPk)
    if (!acct) return null
    this.#assertNotFrozen(acct)
    if (acct.second_factor && !guard.verified) throw new HttpError(403, 'second factor required: this account turned it on while the op was in flight')
    if (address !== undefined && acct.allowlist_on) this.#assertListed(guard.accountPk, address)
    return acct
  }

  /**
   * Synchronous, inside the transaction that enqueues the payout. Refuses on
   * a frozen account, an unlisted address or a breached limit, and records
   * the payout against the account (every account while the flag is on, so a
   * later freeze can hold it). The limit is checked against everything paid
   * or owed in the window, this payout included, in the same synchronous
   * section that records it: two payouts cannot both pass on the same room.
   */
  commitPayout(guard, { kind, ref, address, amountAtomic }) {
    if (!guard) throw new Error('a payout op reached commit without a protection guard')
    const amount = BigInt(amountAtomic)
    const acct = this.#recheck(guard, address)
    if (acct && acct.limit_atomic !== '') {
      const limit = BigInt(acct.limit_atomic)
      const used = this.windowUsedAtomic(guard.accountPk)
      if (used + amount > limit) {
        const room = limit > used ? limit - used : 0n
        throw new HttpError(403, `this would pass the account's daily withdrawal limit: ${room} of ${limit} atomic left in the last 24 h, this payout is ${amount}`)
      }
    }
    this.db
      .prepare('INSERT INTO prot_payouts (kind, ref, account_pk, op_digest, address, amount_atomic, limited, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)')
      .run(kind, String(ref), guard.accountPk, guard.digest, String(address), String(amount), this.now())
    if (acct) {
      // After the enclosing transaction: a rollback leaves no row, and no alert.
      queueMicrotask(() => {
        if (this.db.prepare('SELECT 1 FROM prot_payouts WHERE kind = ? AND ref = ?').get(kind, String(ref))) {
          this.#event(guard.accountPk, 'withdrawal-requested', { kind, ref: String(ref), amountAtomic: String(amount), address: display(String(address)) })
        }
      })
    }
  }

  /** A listing names where a future sale pays: same gates, no amount yet. */
  commitListing(guard, address) {
    if (!guard) throw new Error('a listing reached commit without a protection guard')
    this.#recheck(guard, address)
  }

  /** A spend op (swap, pool deposit, role handover): freeze and second factor. */
  assertSpend(guard) {
    if (guard) this.#recheck(guard)
  }

  /** Persist only exact-spend authority, never the second-factor proof itself. */
  captureRestingGrant(parsed, guard) {
    const signerPk = hex(parsed.signerPk), digest = hex(opDigest(parsed.raw, parsed.bodyLen))
    if (classifyOp(parsed) !== 'spend' || !guard || guard.cls !== 'spend' || guard.signerPk !== signerPk || guard.digest !== digest || guard.opcode !== parsed.opcode) {
      throw new HttpError(403, 'the terminal placement has no exact-spend protection authorization')
    }
    this.assertSpend(guard)
    return { signerPk, digest, opcode: parsed.opcode, accountPk: guard.accountPk,
      verified: guard.verified === true, revision: this.#spendRevision(guard.accountPk) }
  }

  /** Only the terminal engine's in-process capability may restore this grant. */
  restoreRestingGuard(parsed, grant) {
    const signerPk = hex(parsed.signerPk), digest = hex(opDigest(parsed.raw, parsed.bodyLen))
    if (classifyOp(parsed) !== 'spend' || !grant || grant.signerPk !== signerPk || grant.digest !== digest || grant.opcode !== parsed.opcode) {
      throw new HttpError(403, 'the stored terminal protection authorization does not cover this exact spend')
    }
    const guard = { signerPk, digest, opcode: parsed.opcode, cls: 'spend', accountPk: grant.accountPk,
      verified: grant.verified === true, restingAccountPk: grant.accountPk, restingRevision: grant.revision }
    this.#recheck(guard)
    return guard
  }

  /**
   * A payout the key did not request in this op but is owed (a character sale
   * paying its seller). Recorded so a freeze holds it and the window counts
   * it; never refused, since the buyer's money is already in.
   */
  registerIncidental({ kind, ref, accountPk, address, amountAtomic }) {
    this.db
      .prepare('INSERT OR IGNORE INTO prot_payouts (kind, ref, account_pk, op_digest, address, amount_atomic, limited, created_at) VALUES (?, ?, ?, \'\', ?, ?, 0, ?)')
      .run(kind, String(ref), this.#resolve(String(accountPk)), String(address), String(BigInt(amountAtomic)), this.now())
  }

  /**
   * The outbox asks before every send: a frozen account's queued payouts wait.
   * Resolved through links at send time, so a payout queued under a key
   * before it was linked is held by its account's freeze too.
   */
  holdReason(kind, ref) {
    const p = this.db.prepare('SELECT account_pk FROM prot_payouts WHERE kind = ? AND ref = ?').get(kind, String(ref))
    if (!p) return null
    const pk = this.#resolve(p.account_pk)
    this.#settle(pk)
    const acct = this.#account(pk)
    return acct?.frozen ? 'held: the account is frozen; this payout stays queued and owed until it is unfrozen' : null
  }

  onPayoutSent(kind, ref, txid) {
    const p = this.db.prepare('SELECT account_pk, amount_atomic, address FROM prot_payouts WHERE kind = ? AND ref = ?').get(kind, String(ref))
    if (!p) return
    const pk = this.#resolve(p.account_pk)
    if (!this.#account(pk)) return
    this.#event(pk, 'withdrawal-sent', { kind, ref: String(ref), amountAtomic: p.amount_atomic, address: display(p.address), txid })
  }

  // ---------------------------------------------------------------- links

  /**
   * POST /api/security/link, or the x-xmrpad-account-link header beside an
   * order. Puts `key` under `accountPk`. Instant: from the moment this returns,
   * every payout and spend signed by `key` is gated by the account. Synchronous
   * (one transaction), so nothing can run between the check and the write.
   *
   * Refused: a key already linked to another account (moving it would be a
   * weakening: unlink first, which waits); a key with protections of its own
   * (they would be silently replaced); an account key that is itself linked.
   * Linking a key to the account it is already under is a no-op.
   */
  link(body) {
    const l = parseLink(body)
    verifyLinkSignatures(l, this.network)
    return transaction(this.db, () => {
      try {
        this.db.prepare('INSERT INTO prot_nonces (account_pk, nonce, used_at) VALUES (?, ?, ?)').run(l.accountPk, `link:${l.nonce}`, this.now())
      } catch (err) {
        if (/UNIQUE|constraint/i.test(String(err.message ?? err))) {
          // The identical statement again, while the key is still under this
          // account, changes nothing: answer it as done, so a client retrying
          // an order refused for a passing reason is not stuck. After an
          // unlink the spent nonce still refuses it.
          if (this.#linkOf(l.key)?.account_pk === l.accountPk) return { linked: true, already: true }
          throw new HttpError(409, 'this link was already used; sign a new one with a fresh nonce')
        }
        throw err
      }
      const cur = this.#linkOf(l.key)
      if (cur) {
        if (cur.account_pk === l.accountPk) return { linked: true, already: true }
        throw new HttpError(409, 'this key is already linked to another account; that account must unlink it first (second factor and a 24 h wait)')
      }
      if (this.#account(l.key)) throw new HttpError(409, 'this key has protections of its own; it cannot be put under an account')
      if (this.#linkOf(l.accountPk)) throw new HttpError(409, 'that account key is itself linked to an account')
      const at = this.now()
      this.#ensureAccount(l.accountPk)
      this.db
        .prepare(
          `INSERT INTO prot_links (sub_pk, account_pk, status, linked_at, closed_at) VALUES (?, ?, 'linked', ?, 0)
           ON CONFLICT(sub_pk) DO UPDATE SET account_pk = excluded.account_pk, status = 'linked', linked_at = excluded.linked_at, closed_at = 0`,
        )
        .run(l.key, l.accountPk, at)
      this.#event(l.accountPk, 'key-linked', { key: display(l.key) }, { sink: false })
      return { linked: true, already: false }
    })
  }

  /**
   * A link that travels with an op creating a key's first note (ORDER, a route
   * order, an XMR-only deposit, a character mint or buy). The op's own signer
   * must be the linked key. Runs before the op is processed: if the link is
   * refused, so is the op, and if the op is later refused the key simply stays
   * linked (a strengthening, harmless). The op bytes are never touched.
   */
  linkForOp(opBytes, headerValue, networkByte) {
    if (typeof headerValue !== 'string' || headerValue.length === 0) return null
    if (headerValue.length > MAX_LINK_LEN) throw new HttpError(400, 'the account link is too long')
    let body
    try {
      body = JSON.parse(headerValue)
    } catch {
      throw new HttpError(400, `the ${ACCOUNT_LINK_HEADER} header must be the JSON of a link statement`)
    }
    let parsed
    try {
      parsed = verifyOp(opBytes, networkByte)
    } catch (err) {
      throw new HttpError(400, String(err.message ?? err))
    }
    if (String(body?.key ?? '').toLowerCase() !== hex(parsed.signerPk)) {
      throw new HttpError(400, "the account link names a different key than the one that signed this op")
    }
    return this.link(body)
  }

  // ---------------------------------------------------------------- changes

  /** `perParams`: only a pending change with the same params is superseded (one unlink per key). */
  #schedule(pk, action, params = {}, { perParams = false } = {}) {
    const at = this.now()
    // A new request of the same kind replaces the old one with a full delay of
    // its own: re-requesting can never shorten a wait.
    if (perParams) {
      this.db
        .prepare("UPDATE prot_changes SET status = 'superseded', closed_at = ? WHERE account_pk = ? AND action = ? AND params = ? AND status = 'pending'")
        .run(at, pk, action, JSON.stringify(params))
    } else {
      this.db.prepare("UPDATE prot_changes SET status = 'superseded', closed_at = ? WHERE account_pk = ? AND action = ? AND status = 'pending'").run(at, pk, action)
    }
    const id = crypto.randomBytes(12).toString('hex')
    const effectiveAt = at + this.delays.weakenDelayMs
    this.db
      .prepare("INSERT INTO prot_changes (id, account_pk, action, params, status, requested_at, effective_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
      .run(id, pk, action, JSON.stringify(params), at, effectiveAt)
    this.#event(pk, 'change-requested', { id, action, effectiveAt })
    return { pending: true, changeId: id, action, effectiveAt }
  }

  #cancelPending(pk, actions, why) {
    const at = this.now()
    for (const a of actions) {
      const rows = this.db.prepare("SELECT id FROM prot_changes WHERE account_pk = ? AND action = ? AND status = 'pending'").all(pk, a)
      for (const r of rows) {
        this.db.prepare("UPDATE prot_changes SET status = 'cancelled', closed_at = ? WHERE id = ?").run(at, r.id)
        this.#event(pk, 'change-cancelled', { id: r.id, action: a, why })
      }
    }
  }

  /**
   * POST /api/security/*: one signed request. The key's signature always;
   * the second factor as ACTIONS says. Returns the state after the change.
   */
  async handle(body, secondFactor = null) {
    const req = parseRequest(body)
    verifySignature(req, this.network)
    const pk = req.accountPk
    // A linked key has no settings of its own: anything it asked for here
    // would be shadowed by its account's (or, worse, survive an unlink).
    if (this.#linkOf(pk)) throw new HttpError(409, "this key is linked to an account; its protections are the account's: sign with the account key")
    const digest = securityDigest({ ...req, network: this.network })
    if (this.db.prepare('SELECT 1 FROM prot_nonces WHERE account_pk = ? AND nonce = ?').get(pk, req.nonce)) {
      throw new HttpError(409, 'this request was already used; sign a new one with a fresh nonce')
    }
    this.#settle(pk)
    const before = this.#account(pk)
    const factor = req.spec.factor === 'always' || (req.spec.factor === 'if-enabled' && !!before?.second_factor)
    if (factor) await this.#verifyFactor(pk, secondFactor, digest)
    const result = transaction(this.db, () => {
      try {
        this.db.prepare('INSERT INTO prot_nonces (account_pk, nonce, used_at) VALUES (?, ?, ?)').run(pk, req.nonce, this.now())
      } catch (err) {
        if (/UNIQUE|constraint/i.test(String(err.message ?? err))) throw new HttpError(409, 'this request was already used; sign a new one with a fresh nonce')
        throw err
      }
      this.#settle(pk)
      if (req.action === 'state') return {}
      const acct = this.#ensureAccount(pk)
      if (req.spec.factor === 'if-enabled' && acct.second_factor && !factor) {
        throw new HttpError(403, 'second factor required: it was turned on while this request was in flight')
      }
      return this.#apply(pk, acct, req.action, req.params)
    })
    return { ...result, state: this.state(pk) }
  }

  #apply(pk, acct, action, params) {
    const at = this.now()
    switch (action) {
      case 'enable-2fa':
        this.#set(pk, 'second_factor', 1)
        this.#cancelPending(pk, ['disable-2fa'], 'second factor turned on again')
        this.#event(pk, 'security-change', { action })
        return { applied: true }
      case 'disable-2fa':
        if (!acct.second_factor) throw new HttpError(409, 'the second factor is not on')
        return this.#schedule(pk, 'disable-2fa')
      case 'allowlist-on':
        this.#set(pk, 'allowlist_on', 1)
        this.#cancelPending(pk, ['allowlist-off'], 'allowlist turned on again')
        this.#event(pk, 'security-change', { action })
        return { applied: true }
      case 'allowlist-off':
        if (!acct.allowlist_on) throw new HttpError(409, 'the allowlist is not on')
        return this.#schedule(pk, 'allowlist-off')
      case 'address-add': {
        const n = normalizeAddress(params.address, { network: this.network, allowSimulated: this.allowSimulated })
        if (!n.ok) throw new HttpError(400, `address refused: ${n.reason}`)
        const live = this.db.prepare("SELECT * FROM prot_addresses WHERE account_pk = ? AND address = ? AND status = 'listed'").get(pk, n.address)
        // Adding an address already listed keeps its own countdown: a re-add
        // never restarts, shortens or skips a wait.
        if (live) return { applied: false, addressId: live.id, activeAt: live.active_at, note: 'already listed' }
        const id = crypto.randomBytes(12).toString('hex')
        const activeAt = at + this.delays.addressDelayMs
        this.db
          .prepare("INSERT INTO prot_addresses (id, account_pk, address, kind, status, added_at, active_at) VALUES (?, ?, ?, ?, 'listed', ?, ?)")
          .run(id, pk, n.address, n.kind, at, activeAt)
        this.#event(pk, 'address-added', { id, address: display(n.address), kind: n.kind, activeAt })
        return { applied: true, addressId: id, activeAt }
      }
      case 'address-remove': {
        const r = this.db.prepare("SELECT * FROM prot_addresses WHERE id = ? AND account_pk = ? AND status = 'listed'").get(params.id, pk)
        if (!r) throw new HttpError(404, 'no such listed address on this account')
        this.db.prepare("UPDATE prot_addresses SET status = 'removed', closed_at = ? WHERE id = ?").run(at, r.id)
        this.#event(pk, 'address-removed', { id: r.id, address: display(r.address), wasActive: r.active_at <= at })
        return { applied: true }
      }
      case 'limit-set': {
        if (!/^(0|[1-9][0-9]{0,19})$/.test(params.atomic) || BigInt(params.atomic) > 0xffffffffffffffffn) {
          throw new HttpError(400, 'atomic must be a whole number of atomic units')
        }
        const next = BigInt(params.atomic)
        const cur = acct.limit_atomic === '' ? null : BigInt(acct.limit_atomic)
        if (cur === null || next <= cur) {
          this.#set(pk, 'limit_atomic', String(next))
          // A lower limit also drops any raise still waiting: strengthening wins.
          this.#cancelPending(pk, ['limit-raise'], 'limit lowered')
          this.#event(pk, 'security-change', { action, atomic: String(next) })
          return { applied: true, limitAtomic: String(next) }
        }
        return this.#schedule(pk, 'limit-raise', { atomic: String(next) })
      }
      case 'limit-clear':
        if (acct.limit_atomic === '') throw new HttpError(409, 'there is no limit to clear')
        return this.#schedule(pk, 'limit-raise', { atomic: '' })
      case 'freeze':
        this.#set(pk, 'frozen', 1)
        if (!acct.frozen) this.#set(pk, 'frozen_at', at)
        this.#cancelPending(pk, ['unfreeze'], 'frozen again')
        this.#event(pk, 'security-change', { action })
        return { applied: true }
      case 'unfreeze':
        if (!acct.frozen) throw new HttpError(409, 'the account is not frozen')
        return this.#schedule(pk, 'unfreeze')
      case 'cancel-change': {
        const c = this.db.prepare("SELECT * FROM prot_changes WHERE id = ? AND account_pk = ? AND status = 'pending'").get(params.id, pk)
        if (!c) throw new HttpError(404, 'no such pending change on this account')
        this.db.prepare("UPDATE prot_changes SET status = 'cancelled', closed_at = ? WHERE id = ?").run(at, c.id)
        this.#event(pk, 'change-cancelled', { id: c.id, action: c.action, why: 'cancelled by the account' })
        return { applied: true }
      }
      case 'address-label': {
        const r = this.db.prepare("SELECT * FROM prot_addresses WHERE id = ? AND account_pk = ? AND status = 'listed'").get(params.id, pk)
        if (!r) throw new HttpError(404, 'no such listed address on this account')
        this.db.prepare('UPDATE prot_addresses SET label = ? WHERE id = ?').run(params.label, r.id)
        this.#event(pk, 'security-change', { action, id: r.id, address: display(r.address) })
        return { applied: true }
      }
      case 'address-default': {
        const r = this.db.prepare("SELECT * FROM prot_addresses WHERE id = ? AND account_pk = ? AND status = 'listed'").get(params.id, pk)
        if (!r) throw new HttpError(404, 'no such listed address on this account')
        // Only an address whose wait is over: the default never shortens it.
        if (r.active_at > at) throw new HttpError(409, 'this address is still in its 48 h wait; it can be the default once it is active')
        if (r.kind === 'swap-dest') throw new HttpError(409, 'a Solana swap destination cannot be the default Monero payout address')
        this.db.prepare("UPDATE prot_addresses SET is_default = 0 WHERE account_pk = ? AND status = 'listed'").run(pk)
        this.db.prepare('UPDATE prot_addresses SET is_default = 1 WHERE id = ?').run(r.id)
        this.#event(pk, 'security-change', { action, id: r.id, address: display(r.address) })
        return { applied: true }
      }
      case 'unlink': {
        const key = String(params.key).toLowerCase()
        if (!PK_RE.test(key) || this.#linkOf(key)?.account_pk !== pk) throw new HttpError(404, 'no such key linked to this account')
        // The key stays linked, and gated, until the delay has passed.
        return this.#schedule(pk, 'unlink', { key }, { perParams: true })
      }
      default:
        throw new HttpError(400, `unknown security action ${action}`)
    }
  }

  /** What the security page shows. Addresses are shortened, never echoed whole. */
  state(pk) {
    this.#settle(pk)
    const at = this.now()
    const acct = this.#account(pk)
    const limit = acct && acct.limit_atomic !== '' ? BigInt(acct.limit_atomic) : null
    const used = this.windowUsedAtomic(pk, at)
    return {
      accountPk: pk,
      now: at,
      delays: { ...this.delays },
      protected: !!acct,
      secondFactor: !!acct?.second_factor,
      frozen: !!acct?.frozen,
      frozenAt: acct?.frozen_at || 0,
      allowlist: {
        enabled: !!acct?.allowlist_on,
        entries: this.db
          .prepare("SELECT id, address, kind, added_at, active_at, label, is_default FROM prot_addresses WHERE account_pk = ? AND status = 'listed' ORDER BY added_at ASC")
          .all(pk)
          .map((r) => ({
            id: r.id,
            address: display(r.address),
            kind: r.kind,
            label: r.label ?? '',
            isDefault: r.is_default === 1,
            status: r.active_at <= at ? 'active' : 'pending',
            addedAt: r.added_at,
            activeAt: r.active_at,
            remainingMs: Math.max(0, r.active_at - at),
          })),
      },
      limit: {
        atomic: limit === null ? null : String(limit),
        usedAtomic: String(used),
        remainingAtomic: limit === null ? null : String(limit > used ? limit - used : 0n),
        windowMs: this.delays.windowMs,
      },
      // Only ever returned to a request the account key signed: the links are
      // what the server knows about which keys belong together.
      links: this.db
        .prepare("SELECT sub_pk, linked_at FROM prot_links WHERE account_pk = ? AND status = 'linked' ORDER BY linked_at ASC, sub_pk ASC")
        .all(pk)
        .map((r) => ({ key: r.sub_pk, linkedAt: r.linked_at })),
      pending: this.db
        .prepare("SELECT id, action, params, requested_at, effective_at FROM prot_changes WHERE account_pk = ? AND status = 'pending' ORDER BY effective_at ASC")
        .all(pk)
        .map((c) => ({
          id: c.id,
          action: c.action,
          params: JSON.parse(c.params || '{}'),
          requestedAt: c.requested_at,
          effectiveAt: c.effective_at,
          remainingMs: Math.max(0, c.effective_at - at),
        })),
      events: this.db
        .prepare('SELECT kind, details, created_at FROM prot_events WHERE account_pk = ? ORDER BY id DESC LIMIT 50')
        .all(pk)
        .map((e) => ({ kind: e.kind, details: JSON.parse(e.details || '{}'), at: e.created_at })),
    }
  }

  /** Public policy: delays and whether the flag is on. No account data. */
  policy() {
    return {
      enabled: true,
      delays: { ...this.delays },
      header: SECOND_FACTOR_HEADER,
      domain: SECURITY_DOMAIN,
      network: this.network,
      actions: Object.fromEntries(Object.entries(ACTIONS).map(([k, v]) => [k, { factor: v.factor, params: v.params, weakens: !!v.weakens }])),
      link: { domain: LINK_DOMAIN, header: ACCOUNT_LINK_HEADER, route: '/api/security/link' },
    }
  }

  /** On the book's tick: apply due changes (so their alerts go out on time). */
  tick() {
    const pks = this.db.prepare("SELECT DISTINCT account_pk FROM prot_changes WHERE status = 'pending' AND effective_at <= ?").all(this.now())
    for (const { account_pk: pk } of pks) this.#settle(pk)
  }
}
