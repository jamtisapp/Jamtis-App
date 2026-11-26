// Proof of reserves.
//
// The liability root (receipts.js) commits to what the book OWES. This file is
// the other half: a Monero reserve proof showing what the wallet HOLDS, signed
// over a message that names the liability root it is meant to cover. Together
// they let anyone check, without trusting this server, that the coins exist
// and roughly cover the debts.
//
// It fails closed. If the wallet cannot sign, the route says so with a 503 and
// the reason. It never returns a placeholder that could be mistaken for a
// proof, and it never caches one it did not get.

export const RESERVE_MESSAGE_PREFIX = 'XPAD-RESERVE-PROOF-V1'
/** get_reserve_proof walks every unspent output, so it is not called per request. */
export const RESERVE_PROOF_TTL_MS = 10 * 60_000
/** A wallet that just failed is not asked again on every page load. */
export const RESERVE_FAILURE_TTL_MS = 30_000

/** `detail` is the wallet's own error: kept in the message for the operator's
 *  log, left out of `publicMessage`, which is what the HTTP route sends. */
export class ReservesUnavailable extends Error {
  constructor(reason, detail = '') {
    super(`no reserve proof is available right now: ${reason}${detail ? ` (${detail})` : ''}`)
    this.publicMessage = `no reserve proof is available right now: ${reason}`
    this.detail = detail
    this.status = 503
  }
}

/**
 * The exact string the wallet signs. No whitespace anywhere: monero-wallet-cli
 * splits its command line on spaces, so a message with a space in it could not
 * be passed to check_reserve_proof as a single argument.
 */
export function reserveMessage({ network, height, liabilityRoot, liabilitiesAtomic, generatedAt }) {
  return [
    RESERVE_MESSAGE_PREFIX,
    `network=${network}`,
    `height=${height}`,
    `liability_root=${liabilityRoot?.root ?? 'none'}`,
    `liability_root_height=${liabilityRoot?.height ?? 'none'}`,
    `liability_leaves=${liabilityRoot?.leafCount ?? 0}`,
    `liabilities_atomic=${liabilitiesAtomic}`,
    `generated_at=${new Date(generatedAt).toISOString()}`,
  ].join(';')
}

/** How a stranger checks the proof. Placeholders, so the signature is not sent twice. */
export function verifyInstructions(network) {
  const flag = network === 'mainnet' ? '' : ` --${network}`
  return {
    rpc: {
      method: 'check_reserve_proof',
      request: {
        jsonrpc: '2.0',
        id: '0',
        method: 'check_reserve_proof',
        params: { address: '<address>', message: '<message>', signature: '<signature>' },
      },
      note: 'Call it on any monero-wallet-rpc you run yourself, connected to a daemon on the same network. The wallet can be a throwaway: checking needs no keys of ours.',
    },
    cli: [
      `Start monero-wallet-cli${flag} with any wallet of your own, connected to a ${network} daemon.`,
      'Save the signature, exactly as published, into a file, for example reserve.sig.',
      'Run: check_reserve_proof <address> reserve.sig <message>',
    ],
    readingTheResult:
      'good=true means the signature is valid for that address and message. "total" is the XMR the proof covers and "spent" is how much of it has been spent since the proof was made. What is still held is total minus spent.',
  }
}

export const RESERVE_CAVEATS = [
  'A reserve proof shows the wallet controlled at least the proven amount when it was made. It says nothing about the moment after: the operator can spend it the next block. check_reserve_proof reports "spent" so a stale proof is visible.',
  'The height in the message is our statement, not something the signature binds to the chain. What the chain does bind is which outputs were proven and whether they are spent now.',
  'It proves a lower bound only. A wallet can always hold more than it proves; it cannot prove more than it holds.',
  'The proof reveals the wallet\'s total balance and the key images of the proven outputs, so anyone holding it can see when those outputs are later spent. That is the privacy price of publishing it.',
  'The balance shown beside it is account 0 as the wallet reports it. The proof covers every account, so the "total" from check_reserve_proof is the authoritative figure.',
  'Liabilities are this server\'s own sum. The liability root lets a holder check their own note is counted; it cannot show that nothing was left out of the XMR total.',
]

export class ReserveReporter {
  #cache = null
  #failure = null
  #inflight = null

  constructor({ ttlMs = RESERVE_PROOF_TTL_MS, failureTtlMs = RESERVE_FAILURE_TTL_MS, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs
    this.failureTtlMs = failureTtlMs
    this.now = now
  }

  /** The cached report, or a fresh one. Throws ReservesUnavailable when the wallet cannot sign. */
  async report({ wallet, book }) {
    const t = this.now()
    if (this.#cache && t < this.#cache.expiresAt && !(await this.#moved({ wallet, book }))) {
      return { ...this.#cache.report, cached: true }
    }
    if (this.#failure && t < this.#failure.until) throw this.#failure.error
    if (!this.#inflight) {
      this.#inflight = this.#build({ wallet, book, at: t })
        .then((report) => {
          this.#cache = { report, expiresAt: report.expiresAt }
          this.#failure = null
          return report
        })
        .catch((err) => {
          if (err instanceof ReservesUnavailable) this.#failure = { error: err, until: this.now() + this.failureTtlMs }
          throw err
        })
        .finally(() => {
          this.#inflight = null
        })
    }
    return { ...(await this.#inflight), cached: false }
  }

  /**
   * Whether the money behind the cached proof has moved since it was signed.
   * A proof names specific outputs; once a payout spends them, the cached
   * proof still verifies but proves nothing is held (the stagenet guardrail
   * dry run showed good=true with spent equal to total). So the cache only
   * stands while the balance, the liabilities and the published root are all
   * exactly what it signed. Any read failure counts as moved: the rebuild then
   * fails closed with the real reason.
   */
  async #moved({ wallet, book }) {
    const cached = this.#cache.report
    try {
      const info = await wallet.info()
      if (BigInt(info.balanceAtomic ?? 0n) !== BigInt(cached.balanceAtomic)) return true
      if (BigInt(book.liabilitiesAtomic()) !== BigInt(cached.liabilitiesAtomic)) return true
      const root = book.receipts?.latestRoot?.() ?? null
      if ((root?.root ?? null) !== (cached.liabilityRoot?.root ?? null)) return true
      return false
    } catch {
      return true
    }
  }

  /** Drop the cached proof, so the next read signs again. */
  invalidate() {
    this.#cache = null
    this.#failure = null
  }

  async #build({ wallet, book, at }) {
    if (typeof wallet?.reserveProof !== 'function') {
      throw new ReservesUnavailable('this wallet backend cannot produce reserve proofs')
    }
    let info
    try {
      info = await wallet.info()
    } catch (err) {
      throw new ReservesUnavailable('the wallet could not be read', String(err.message ?? err))
    }
    if (!info?.primaryAddress) throw new ReservesUnavailable('the wallet did not report its primary address')

    // While a payout of ours is unconfirmed, the wallet's money sits partly in
    // its change, and a reserve proof can only name outputs that have
    // confirmed: the proof would verify yet prove less than is held (on the
    // stagenet dry run, 0 held beside covered=true). Publish nothing until they
    // confirm, and say so.
    if (typeof wallet.outgoingTransfers === 'function') {
      let pending
      try {
        pending = (await wallet.outgoingTransfers({ minHeight: Math.max(0, Number(info.height ?? 0) - 100) })).filter((t) => t.pending)
      } catch (err) {
        throw new ReservesUnavailable("the wallet's pending payouts could not be read", String(err.message ?? err))
      }
      if (pending.length > 0) {
        throw new ReservesUnavailable(
          `${pending.length} payout${pending.length === 1 ? ' is' : 's are'} waiting to confirm; their change cannot be proven until then, so no reserve proof is published (retry in a few blocks)`,
        )
      }
    }

    const root = book.receipts?.latestRoot?.() ?? null
    const liabilitiesAtomic = BigInt(book.liabilitiesAtomic())
    const message = reserveMessage({
      network: info.network,
      height: info.height,
      liabilityRoot: root,
      liabilitiesAtomic,
      generatedAt: at,
    })

    let proof
    try {
      proof = await wallet.reserveProof({ message })
    } catch (err) {
      throw new ReservesUnavailable('the wallet did not sign a reserve proof', String(err.message ?? err))
    }
    if (!proof || typeof proof.signature !== 'string' || !proof.signature) {
      throw new ReservesUnavailable('the wallet returned an empty reserve proof')
    }
    const simulated = info.simulated === true || proof.simulated === true
    // A placeholder from the simulator must never be served as a real proof.
    if (!simulated && proof.signature.startsWith('SIM-')) {
      throw new ReservesUnavailable('the wallet returned a simulated proof while claiming to be real')
    }

    const balanceAtomic = BigInt(info.balanceAtomic ?? 0n)
    return {
      network: info.network,
      simulated,
      address: info.primaryAddress,
      height: info.height,
      message,
      signature: proof.signature,
      balanceAtomic,
      unlockedAtomic: BigInt(info.unlockedAtomic ?? 0n),
      liabilitiesAtomic,
      surplusAtomic: balanceAtomic - liabilitiesAtomic,
      covered: balanceAtomic >= liabilitiesAtomic,
      // Backed characters' part of liabilitiesAtomic (locked backing, creator
      // and collector balances, held sale proceeds), shown for checking; the
      // signed total above already includes it. Absent on a book without them.
      ...(book.characters?.schema ? { characterLiabilities: book.characters.liabilityParts() } : {}),
      liabilityRoot: root
        ? {
            root: root.root,
            leafCount: root.leafCount,
            totalUnits: root.totalUnits,
            height: root.height,
            publishedAt: root.publishedAt,
            operatorPk: root.operatorPk,
            signature: root.signature,
            signatureValid: book.receipts.verifyRootSignature?.(root) === true,
          }
        : null,
      generatedAt: at,
      expiresAt: at + this.ttlMs,
      verify: verifyInstructions(info.network),
      caveats: RESERVE_CAVEATS,
    }
  }
}

const reporters = new WeakMap()

/** One cache per wallet, so two servers in one process never share a proof. */
export function reporterFor(wallet) {
  let r = reporters.get(wallet)
  if (!r) {
    r = new ReserveReporter()
    reporters.set(wallet, r)
  }
  return r
}
