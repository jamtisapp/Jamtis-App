// Team-only allowlist, for a mainnet-like dry run where only the team may put
// money in. XMRPAD_ALLOWLIST_FILE names a JSON file:
//
//   { "keys": ["<64 hex ed25519 pubkey>", ...], "addresses": ["<monero address>", ...] }
//
// Unset means no restriction at all. Set, the rules are:
//
//   orders, liquidity deposits, dividend claims, creator claims
//                    the signing key must be listed, and a refund or payout
//                    address named in the op must be listed
//   market creation  identity.creator.pubkey must be present and listed
//   exits, liquidity withdrawals
//                    the key is NOT checked: a note or position the book
//                    already holds stays the holder's to sell, whatever later
//                    happens to the list. The payout address must be listed,
//                    so money can only leave to a team address; a holder whose
//                    address was dropped names another listed one.
//
// Refusals are 403 and say which rule failed. Health reports whether the list
// is on and how many entries it has, never the entries themselves.
//
// The file is read at boot (an unreadable or malformed file refuses to start)
// and re-read whenever its modification time changes. A bad edit at runtime
// keeps the last good list and is reported in health, so a typo can neither
// open the book to everyone nor lock holders out of their exits.

import fs from 'node:fs'
import { HttpError } from './book.js'
import { OPCODE } from '../shared/ops-codec.js'

const KEY_RE = /^[0-9a-f]{64}$/

/** Parse and validate the file's text. Throws with a reason on any defect. */
export function parseAllowlist(text, source = 'allowlist') {
  let doc
  try {
    doc = JSON.parse(text)
  } catch (err) {
    throw new Error(`${source} is not valid JSON: ${err.message}`)
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`${source} must be an object with "keys" and "addresses" arrays`)
  }
  const keys = doc.keys ?? []
  const addresses = doc.addresses ?? []
  if (!Array.isArray(keys) || !Array.isArray(addresses)) {
    throw new Error(`${source}: "keys" and "addresses" must be arrays`)
  }
  const keySet = new Set()
  for (const k of keys) {
    const v = typeof k === 'string' ? k.trim().toLowerCase() : ''
    if (!KEY_RE.test(v)) throw new Error(`${source}: every key must be 64 hex characters (an ed25519 public key)`)
    keySet.add(v)
  }
  const addressSet = new Set()
  for (const a of addresses) {
    const v = typeof a === 'string' ? a.trim() : ''
    if (v.length < 1 || v.length > 255) throw new Error(`${source}: every address must be a non-empty string`)
    addressSet.add(v)
  }
  return { keys: keySet, addresses: addressSet }
}

export class Allowlist {
  /** `file` empty or null: disabled, everything allowed. */
  constructor(file = '') {
    this.file = file || ''
    this.keys = new Set()
    this.addresses = new Set()
    this.internalAddress = null
    this.mtimeMs = null
    this.loadedAt = null
    this.reloadError = null
    if (this.file) this.#load({ boot: true })
  }

  /**
   * An allowlist held in force by the signed rules after its file was removed
   * from configuration: turning the list off raises risk, so it waits out the
   * rules notice period with the entries it last had. See server/rules.js.
   */
  static pinned({ keys = [], addresses = [] } = {}) {
    const list = new Allowlist('')
    list.pinnedByRules = true
    list.keys = new Set(keys)
    list.addresses = new Set(addresses)
    list.loadedAt = Date.now()
    return list
  }

  get enabled() {
    return this.file !== '' || this.pinnedByRules === true
  }

  #load({ boot = false } = {}) {
    try {
      const stat = fs.statSync(this.file)
      const parsed = parseAllowlist(fs.readFileSync(this.file, 'utf8'), `XMRPAD_ALLOWLIST_FILE (${this.file})`)
      this.keys = parsed.keys
      this.addresses = parsed.addresses
      this.mtimeMs = stat.mtimeMs
      this.loadedAt = Date.now()
      this.reloadError = null
    } catch (err) {
      if (boot) throw new Error(`refusing to start: ${err.message ?? err}`)
      this.reloadError = String(err.message ?? err)
    }
  }

  /** Re-read the file if it changed since the last load. */
  refresh() {
    if (!this.file) return
    let mtime
    try {
      mtime = fs.statSync(this.file).mtimeMs
    } catch (err) {
      this.reloadError = `cannot read the allowlist file; keeping the last good list (${err.message ?? err})`
      return
    }
    if (mtime !== this.mtimeMs) this.#load()
  }

  hasKey(pk) {
    return !this.enabled || this.keys.has(String(pk).toLowerCase())
  }

  hasAddress(address) {
    const value = String(address).trim()
    return !this.enabled || this.addresses.has(value) || Boolean(this.internalAddress?.(value))
  }

  assertKey(pk, what) {
    this.refresh()
    if (!this.hasKey(pk)) {
      throw new HttpError(403, `this book is in a team-only dry run: the key ${pk} is not on the allowlist, so it cannot ${what}`)
    }
  }

  assertAddress(address, what) {
    this.refresh()
    if (!this.hasAddress(address)) {
      throw new HttpError(403, `this book is in a team-only dry run: the ${what} address is not on the allowlist`)
    }
  }

  /**
   * Gate one verified op. `parsed` is verifyOp's output: the signer key and
   * the fields, including refundTo or payoutTo when the op has one.
   */
  assertOp(parsed) {
    if (!this.enabled) return
    const pk = Buffer.from(parsed.signerPk).toString('hex')
    const f = parsed.fields
    switch (parsed.opcode) {
      case OPCODE.ORDER:
        this.assertKey(pk, 'place orders')
        if (f.refundTo) this.assertAddress(f.refundTo, 'refund')
        return
      case OPCODE.LP_ADD:
        this.assertKey(pk, 'deposit liquidity')
        if (f.refundTo) this.assertAddress(f.refundTo, 'refund')
        return
      case OPCODE.CLAIM:
      case OPCODE.CREATOR_CLAIM:
      case OPCODE.REFERRAL_CLAIM:
        this.assertKey(pk, 'claim')
        this.assertAddress(f.payoutTo, 'payout')
        return
      case OPCODE.CREATOR_TRANSFER_OFFER:
        // The incoming key will be able to claim, so it must be on the list too.
        this.assertKey(pk, 'hand over a creator role')
        this.assertKey(Buffer.from(f.newCreatorPk).toString('hex'), 'receive a creator role')
        return
      case OPCODE.CREATOR_TRANSFER_ACCEPT:
        this.assertKey(pk, 'accept a creator role')
        return
      case OPCODE.ROUTE_ORDER:
        this.assertKey(pk, 'place orders')
        this.assertAddress(f.refundTo, 'refund')
        return
      case OPCODE.PAIR_SWAP:
      case OPCODE.PAIR_LP_ADD:
        this.assertKey(pk, 'trade in coin-coin pools')
        return
      case OPCODE.PAIR_LP_REMOVE:
        // Units come back as notes to the holder's own key; no address.
        return
      // Backed characters: opening a collection follows market creation (the
      // creator key listed), mint and buy follow orders, a listing names the
      // address the sale pays, claims follow claims. Delisting moves no money
      // and is never refused, like a withdrawal.
      case OPCODE.CHAR_COLLECTION:
        this.assertKey(pk, 'create collections')
        this.assertAddress(f.refundTo, 'refund')
        return
      case OPCODE.CHAR_MINT:
      case OPCODE.CHAR_BUY:
        this.assertKey(pk, 'place orders')
        this.assertAddress(f.refundTo, 'refund')
        return
      case OPCODE.CHAR_LIST:
        this.assertKey(pk, 'list characters')
        this.assertAddress(f.payoutTo, 'payout')
        return
      case OPCODE.CHAR_REWARD_CLAIM:
      case OPCODE.CHAR_CREATOR_CLAIM:
        this.assertKey(pk, 'claim')
        this.assertAddress(f.payoutTo, 'payout')
        return
      case OPCODE.CHAR_DELIST:
        return
      case OPCODE.LINKS_UPDATE:
        this.assertKey(pk, 'edit project links')
        return
      case OPCODE.EXIT:
      case OPCODE.LP_REMOVE:
        // The holder's own key always may: see the header.
        this.assertAddress(f.payoutTo, 'payout')
        return
      default:
        return
    }
  }

  /** Market creation names no signing key; the creator key in identity stands in. */
  assertCreator(identity) {
    if (!this.enabled) return
    const pk = identity?.creator?.pubkey
    if (typeof pk !== 'string' || !pk) {
      throw new HttpError(
        403,
        'this book is in a team-only dry run: creating a market needs identity.creator.pubkey set to a key on the allowlist',
      )
    }
    this.assertKey(pk.trim().toLowerCase(), 'create markets')
  }

  /** For /api/health: state and counts, never the entries. */
  status() {
    if (!this.enabled) return { enabled: false, note: 'XMRPAD_ALLOWLIST_FILE is unset: no allowlist, anyone may trade' }
    this.refresh()
    return {
      enabled: true,
      keys: this.keys.size,
      addresses: this.addresses.size,
      loadedAt: this.loadedAt,
      reloadError: this.reloadError,
      ...(this.pinnedByRules
        ? { pinnedByRules: 'XMRPAD_ALLOWLIST_FILE was removed, but turning the list off waits out the rules notice period; the last list stays in force until then' }
        : {}),
      note:
        'Team-only: orders, liquidity deposits, claims and market creation need a listed key; every refund and payout address must be listed. Exits and withdrawals are never refused for the key, only for an unlisted payout address.',
    }
  }
}
