// A Solana payment, built by hand: one transfer to a swap desk, nothing else.
//
// No Solana SDK is loaded. A legacy transaction is a short, fully specified
// byte layout (docs/solana-wallet-pay.md), so it is written here and checked
// against fixtures made with the reference implementation (test/fixtures/solana).
// The one thing not written here is curve math: whether a 32-byte value is a
// point on ed25519 (needed to derive token account addresses) comes from the
// vendored, hash-pinned @noble/ed25519.
//
// Pure module: no DOM, no storage, no network. Node runs it as-is in the tests.

import { Point } from '../vendor/noble-ed25519-3.2.0.js'

export const SYSTEM_PROGRAM = '11111111111111111111111111111111'
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

/** The coins this flow pays with, and how many decimals their base unit has. */
export const COINS = {
  SOL: { decimals: 9, symbol: 'SOL' },
  'USDC-SOL': { decimals: 6, symbol: 'USDC', mint: USDC_MINT },
}
const MINT_DECIMALS = { [USDC_MINT]: 6 }

const U64_MAX = (1n << 64n) - 1n

// ------------------------------------------------------------------ base58 (Bitcoin alphabet)

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]))

export function base58Encode(bytes) {
  const b = Uint8Array.from(bytes)
  let zeros = 0
  while (zeros < b.length && b[zeros] === 0) zeros++
  let n = 0n
  for (const x of b) n = (n << 8n) | BigInt(x)
  let out = ''
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out
    n /= 58n
  }
  return '1'.repeat(zeros) + out
}

export function base58Decode(text) {
  const s = String(text)
  let zeros = 0
  while (zeros < s.length && s[zeros] === '1') zeros++
  let n = 0n
  for (const c of s) {
    const v = INDEX.get(c)
    if (v === undefined) throw new Error(`not base58: "${c}"`)
    n = n * 58n + v
  }
  const body = []
  while (n > 0n) {
    body.unshift(Number(n & 0xffn))
    n >>= 8n
  }
  return Uint8Array.from([...new Array(zeros).fill(0), ...body])
}

/** A 32-byte Solana address from its base58 text; anything else throws. */
export function pubkey(text) {
  if (typeof text !== 'string' || text.length < 32 || text.length > 44) throw new Error('not a Solana address')
  const b = base58Decode(text)
  if (b.length !== 32) throw new Error('not a Solana address')
  return b
}

export const isAddress = (text) => {
  try {
    pubkey(text)
    return true
  } catch {
    return false
  }
}

// ------------------------------------------------------------------ compact-u16 ("shortvec")

export function compactU16(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`compact-u16 out of range: ${n}`)
  const out = []
  let v = n
  for (;;) {
    const byte = v & 0x7f
    v >>= 7
    if (v === 0) {
      out.push(byte)
      return Uint8Array.from(out)
    }
    out.push(byte | 0x80)
  }
}

/** Reads one compact-u16 at `at`; returns [value, bytesRead]. */
export function readCompactU16(bytes, at = 0) {
  let value = 0
  for (let i = 0; i < 3; i++) {
    const b = bytes[at + i]
    if (b === undefined) throw new Error('compact-u16 runs past the end')
    value |= (b & 0x7f) << (7 * i)
    if ((b & 0x80) === 0) {
      if (i > 0 && b === 0) throw new Error('compact-u16 is not minimal')
      if (value > 0xffff) throw new Error('compact-u16 out of range')
      return [value, i + 1]
    }
  }
  throw new Error('compact-u16 longer than 3 bytes')
}

// ------------------------------------------------------------------ amounts (no floats, ever)

/**
 * "0.25" with 9 decimals -> 250000000n. Accepts digits with one "." (or one
 * "," when there is no "."). Throws with a plain reason otherwise.
 */
export function parseUnits(input, decimals) {
  let s = String(input ?? '').trim().replace(/[\s_]/g, '')
  if (!s.includes('.') && (s.match(/,/g) ?? []).length === 1) s = s.replace(',', '.')
  if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') throw new Error('Type an amount, like 0.5')
  const [whole, frac = ''] = s.split('.')
  if (frac.length > decimals) throw new Error(`At most ${decimals} digits after the point`)
  const n = BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0')
  if (n > U64_MAX) throw new Error('That amount is too large')
  return n
}

/** 250000000n with 9 decimals -> "0.25" (trailing zeros cut, at most `max` decimals, rounded down). */
export function formatUnits(value, decimals, max = decimals) {
  const v = BigInt(value)
  const neg = v < 0n
  const a = neg ? -v : v
  const base = 10n ** BigInt(decimals)
  const whole = a / base
  let frac = (a % base).toString().padStart(decimals, '0').slice(0, max).replace(/0+$/, '')
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`
}

const u64le = (v) => {
  const n = BigInt(v)
  if (n < 0n || n > U64_MAX) throw new Error('amount does not fit in u64')
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, n, true)
  return out
}
const readU64le = (b, at) => new DataView(b.buffer, b.byteOffset + at, 8).getBigUint64(0, true)

// ------------------------------------------------------------------ instructions

const meta = (key, isSigner, isWritable) => ({ pubkey: typeof key === 'string' ? pubkey(key) : key, isSigner, isWritable })

/** System Program transfer: instruction 2, u32 LE index then u64 LE lamports. */
export function systemTransfer(from, to, lamports) {
  const data = new Uint8Array(12)
  data.set([2, 0, 0, 0], 0)
  data.set(u64le(lamports), 4)
  return { programId: pubkey(SYSTEM_PROGRAM), keys: [meta(from, true, true), meta(to, false, true)], data }
}

/** Memo program v2 with no signer accounts: the memo is the data, UTF-8. */
export function memoInstruction(text) {
  const data = new TextEncoder().encode(String(text))
  if (data.length === 0 || data.length > 566) throw new Error('memo must be 1 to 566 bytes')
  return { programId: pubkey(MEMO_PROGRAM), keys: [], data }
}

/** SPL Token TransferChecked: instruction 12, u64 LE amount, u8 decimals. */
export function tokenTransferChecked(source, mint, destination, owner, amount, decimals) {
  const data = new Uint8Array(10)
  data[0] = 12
  data.set(u64le(amount), 1)
  data[9] = decimals
  return { programId: pubkey(TOKEN_PROGRAM), keys: [meta(source, false, true), meta(mint, false, false), meta(destination, false, true), meta(owner, true, false)], data }
}

/** Associated Token Account program CreateIdempotent (instruction 1): no-op when it exists. */
export function createAtaIdempotent(payer, ata, owner, mint) {
  return {
    programId: pubkey(ATA_PROGRAM),
    keys: [meta(payer, true, true), meta(ata, false, true), meta(owner, false, false), meta(mint, false, false), meta(SYSTEM_PROGRAM, false, false), meta(TOKEN_PROGRAM, false, false)],
    data: Uint8Array.of(1),
  }
}

// ------------------------------------------------------------------ program addresses

/** Whether 32 bytes decode to a point on ed25519 (strict RFC 8032 decoding, as Solana's SDK does). */
export function isOnCurve(bytes) {
  try {
    Point.fromBytes(Uint8Array.from(bytes))
    return true
  } catch {
    return false
  }
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
const sha256 = async (bytes) => new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress')

/** findProgramAddress: the first bump from 255 down whose hash is off the curve. */
export async function findProgramAddress(seeds, programId) {
  const program = typeof programId === 'string' ? pubkey(programId) : programId
  for (const s of seeds) if (s.length > 32) throw new Error('a seed is longer than 32 bytes')
  for (let bump = 255; bump >= 0; bump--) {
    const h = await sha256(concat(...seeds, Uint8Array.of(bump), program, PDA_MARKER))
    if (!isOnCurve(h)) return { address: base58Encode(h), bump }
  }
  throw new Error('no program address found')
}

/** The associated token account of `owner` for `mint` (classic Token program). */
export async function associatedTokenAddress(owner, mint) {
  const o = pubkey(owner)
  // As the SPL library does by default: an owner that is itself a program
  // address cannot sign, so funds sent to its token account could be stuck.
  if (!isOnCurve(o)) throw new Error('the receiving address is not a wallet address')
  return (await findProgramAddress([o, pubkey(TOKEN_PROGRAM), pubkey(mint)], ATA_PROGRAM)).address
}

// ------------------------------------------------------------------ messages

/**
 * Account order as the reference SDK compiles it: the fee payer first, then
 * writable signers, read-only signers, writable others, read-only others, each
 * group in first-seen order (a program id is seen before its accounts).
 */
export function compileMessage({ payer, recentBlockhash, instructions }) {
  const keys = new Map()
  const see = (pk) => {
    const id = base58Encode(pk)
    if (!keys.has(id)) keys.set(id, { pubkey: pk, isSigner: false, isWritable: false })
    return keys.get(id)
  }
  const p = see(pubkey(payer))
  p.isSigner = true
  p.isWritable = true
  for (const ix of instructions) {
    see(ix.programId)
    for (const k of ix.keys) {
      const m = see(k.pubkey)
      m.isSigner ||= k.isSigner
      m.isWritable ||= k.isWritable
    }
  }
  const all = [...keys.values()]
  const ws = all.filter((k) => k.isSigner && k.isWritable)
  const rs = all.filter((k) => k.isSigner && !k.isWritable)
  const wn = all.filter((k) => !k.isSigner && k.isWritable)
  const rn = all.filter((k) => !k.isSigner && !k.isWritable)
  const ordered = [...ws, ...rs, ...wn, ...rn]
  if (ordered.length > 256) throw new Error('too many accounts')
  const index = new Map(ordered.map((k, i) => [base58Encode(k.pubkey), i]))
  return {
    header: { numRequiredSignatures: ws.length + rs.length, numReadonlySignedAccounts: rs.length, numReadonlyUnsignedAccounts: rn.length },
    accountKeys: ordered.map((k) => k.pubkey),
    recentBlockhash: pubkey(recentBlockhash),
    instructions: instructions.map((ix) => ({
      programIdIndex: index.get(base58Encode(ix.programId)),
      accounts: ix.keys.map((k) => index.get(base58Encode(k.pubkey))),
      data: ix.data,
    })),
  }
}

export function serializeMessage(m) {
  const parts = [
    Uint8Array.of(m.header.numRequiredSignatures, m.header.numReadonlySignedAccounts, m.header.numReadonlyUnsignedAccounts),
    compactU16(m.accountKeys.length),
    ...m.accountKeys,
    m.recentBlockhash,
    compactU16(m.instructions.length),
  ]
  for (const ix of m.instructions) {
    parts.push(Uint8Array.of(ix.programIdIndex), compactU16(ix.accounts.length), Uint8Array.from(ix.accounts), compactU16(ix.data.length), ix.data)
  }
  return concat(...parts)
}

/** The wire transaction a wallet signs: signature count, empty signature slots, then the message. */
export function unsignedTransaction(messageBytes, numSignatures) {
  return concat(compactU16(numSignatures), new Uint8Array(64 * numSignatures), messageBytes)
}

/** Reads a legacy wire transaction back: used to check our own bytes and in the tests. */
export function decodeTransaction(bytes) {
  const b = Uint8Array.from(bytes)
  let at = 0
  const take = (n) => {
    if (at + n > b.length) throw new Error('transaction runs past the end')
    const out = b.subarray(at, at + n)
    at += n
    return out
  }
  const cu = () => {
    const [v, n] = readCompactU16(b, at)
    at += n
    return v
  }
  const nsig = cu()
  const signatures = Array.from({ length: nsig }, () => take(64))
  const messageStart = at
  const [h0, h1, h2] = take(3)
  if (h0 & 0x80) throw new Error('versioned transactions are not used here')
  const accountKeys = Array.from({ length: cu() }, () => base58Encode(take(32)))
  const recentBlockhash = base58Encode(take(32))
  const instructions = Array.from({ length: cu() }, () => {
    const programIdIndex = take(1)[0]
    const accounts = [...take(cu())]
    const data = Uint8Array.from(take(cu()))
    return { programId: accountKeys[programIdIndex], programIdIndex, accounts: accounts.map((i) => accountKeys[i]), data }
  })
  if (at !== b.length) throw new Error('trailing bytes after the transaction')
  if (nsig !== h0) throw new Error('signature count does not match the header')
  return { signatures, header: { numRequiredSignatures: h0, numReadonlySignedAccounts: h1, numReadonlyUnsignedAccounts: h2 }, accountKeys, recentBlockhash, instructions, message: b.subarray(messageStart) }
}

/** What a decoded transaction pays, in one object: the check before any wallet sees it. */
export function describePayment(tx) {
  const out = { payer: tx.accountKeys[0], sol: [], token: [], createAta: [], memo: null, other: [] }
  for (const ix of tx.instructions) {
    const d = ix.data
    if (ix.programId === SYSTEM_PROGRAM && d.length === 12 && d[0] === 2 && d[1] === 0 && d[2] === 0 && d[3] === 0) {
      out.sol.push({ from: ix.accounts[0], to: ix.accounts[1], lamports: readU64le(d, 4) })
    } else if (ix.programId === TOKEN_PROGRAM && d.length === 10 && d[0] === 12) {
      out.token.push({ source: ix.accounts[0], mint: ix.accounts[1], destination: ix.accounts[2], owner: ix.accounts[3], amount: readU64le(d, 1), decimals: d[9] })
    } else if (ix.programId === ATA_PROGRAM && d.length === 1 && d[0] === 1) {
      out.createAta.push({ payer: ix.accounts[0], ata: ix.accounts[1], owner: ix.accounts[2], mint: ix.accounts[3] })
    } else if (ix.programId === MEMO_PROGRAM) {
      out.memo = new TextDecoder().decode(d)
    } else {
      out.other.push(ix.programId)
    }
  }
  return out
}

// ------------------------------------------------------------------ the payment

/**
 * The one transaction this flow ever asks a wallet to sign.
 *  coin: 'SOL' | 'USDC-SOL'; payer: the connected wallet; deposit: the swap
 *  desk's { depositAddress, depositAmount, depositAmountBase, mint, memo };
 *  destinationAtaExists: from /api/solana/token-account (USDC only).
 * Returns { transaction (wire bytes), message, summary }.
 */
export async function buildPayment({ coin, payer, deposit, recentBlockhash, destinationAtaExists = true }) {
  const c = COINS[coin]
  if (!c) throw new Error(`cannot pay with ${coin}`)
  const amount = BigInt(deposit.depositAmountBase)
  if (amount <= 0n) throw new Error('the amount to send is zero')
  // The decimal amount shown and the base-unit amount sent must agree exactly.
  if (deposit.depositAmount != null && parseUnits(deposit.depositAmount, c.decimals) !== amount) {
    throw new Error('the swap desk sent two different amounts; nothing was sent')
  }
  pubkey(deposit.depositAddress)
  if (deposit.depositAddress === payer) throw new Error('the deposit address is your own wallet; nothing was sent')
  const instructions = []
  let dest = null
  let source = null
  if (coin === 'SOL') {
    if (deposit.mint) throw new Error('a token was asked for on a SOL payment; nothing was sent')
    instructions.push(systemTransfer(payer, deposit.depositAddress, amount))
  } else {
    const mint = deposit.mint ?? c.mint
    if (mint !== c.mint || MINT_DECIMALS[mint] == null) throw new Error('that token is not USDC; nothing was sent')
    source = await associatedTokenAddress(payer, mint)
    dest = await associatedTokenAddress(deposit.depositAddress, mint)
    if (!destinationAtaExists) instructions.push(createAtaIdempotent(payer, dest, deposit.depositAddress, mint))
    instructions.push(tokenTransferChecked(source, mint, dest, payer, amount, MINT_DECIMALS[mint]))
  }
  if (deposit.memo != null && deposit.memo !== '') instructions.push(memoInstruction(deposit.memo))
  const compiled = compileMessage({ payer, recentBlockhash, instructions })
  const message = serializeMessage(compiled)
  const transaction = unsignedTransaction(message, compiled.header.numRequiredSignatures)
  const summary = checkPayment(transaction, { coin, payer, deposit })
  if (dest && (summary.token[0].destination !== dest || summary.token[0].source !== source)) throw new Error('refusing to sign: the USDC moves between the wrong accounts')
  return { transaction, message, summary }
}

/**
 * Decodes the bytes and refuses them unless they pay exactly the deposit:
 * one transfer, the right amount, the right place, only the payer signing.
 */
export function checkPayment(transaction, { coin, payer, deposit }) {
  const tx = decodeTransaction(transaction)
  const s = describePayment(tx)
  const amount = BigInt(deposit.depositAmountBase)
  const bad = (why) => {
    throw new Error(`refusing to sign: ${why}`)
  }
  if (s.payer !== payer || tx.header.numRequiredSignatures !== 1) bad('only your wallet may sign')
  if (s.other.length) bad('it calls an unexpected program')
  if ((deposit.memo ?? '') !== (s.memo ?? '')) bad('the memo does not match')
  if (coin === 'SOL') {
    if (s.sol.length !== 1 || s.token.length || s.createAta.length) bad('it is not exactly one SOL transfer')
    const t = s.sol[0]
    if (t.from !== payer || t.to !== deposit.depositAddress || t.lamports !== amount) bad('the SOL transfer does not match the deposit')
  } else {
    if (s.token.length !== 1 || s.sol.length || s.createAta.length > 1) bad('it is not exactly one USDC transfer')
    const t = s.token[0]
    if (t.owner !== payer || t.amount !== amount || t.mint !== (deposit.mint ?? USDC_MINT)) bad('the USDC transfer does not match the deposit')
    if (s.createAta[0] && (s.createAta[0].ata !== t.destination || s.createAta[0].owner !== deposit.depositAddress)) bad('the account it creates is not the deposit account')
  }
  return s
}
