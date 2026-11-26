// Server-authoritative resting terminal orders. Default OFF. Signed inner
// payloads remain private and permanently subject to their revocable wrapper.
import crypto from 'node:crypto'
import { OPCODE, TERMINAL_TRIGGER } from '../shared/ops-codec.js'
import { NETWORK, NETWORK_BYTE } from './config.js'
import { hex, opDigest, verifyOp } from './ops.js'
import { spotPrice } from './curve.js'
import { signBalanceReceipt, verifyBalanceReceipt } from './balances.js'
import { withLock } from './mutex.js'
import { transaction } from './outbox.js'

const positive = (value, name) => {
  const n = BigInt(value ?? 0)
  if (n <= 0n) throw new Error(`${name} must be positive`)
  return n
}

/**
 * Server-authoritative stop-LIMIT semantics. Quotes must be from actual
 * terminal balance settlement, with no withdrawal/network deductions.
 * Exact cross products avoid rounding an above-limit buy down into a fill.
 */
export function terminalDecision({ side, triggerKind, triggerPriceAtomic, maximumPriceAtomic,
  minProceedsAtomic, units, spotAtomic, triggered = false, quote }) {
  if (!Object.values(TERMINAL_TRIGGER).includes(triggerKind)) throw new Error('unknown terminal trigger kind')
  if (side !== 'buy' && side !== 'sell') throw new Error('unknown terminal order side')
  if (BigInt(quote?.terminalBps ?? 0) !== 100n) throw new Error('a terminal execution requires the separately signed 1% terminal fee')
  const price = positive(triggerPriceAtomic, 'trigger price')
  if (side === 'buy') {
    if (triggerKind !== TERMINAL_TRIGGER.LIMIT) throw new Error('stop-loss and take-profit orders are sell-only')
    const maximum = positive(maximumPriceAtomic, 'maximum execution price')
    const out = BigInt(quote.unitsOut ?? 0), spent = BigInt(quote.spentAtomic ?? 0)
    const eligible = out > 0n && spent > 0n && spent <= price * out && spent <= maximum * out
    return { triggered: false, eligible, reason: eligible ? '' : 'the all-in buy price is above the signed limit or no units can be bought' }
  }
  const quantity = positive(units, 'sell quantity'), minimum = positive(minProceedsAtomic, 'minimum execution proceeds')
  const net = BigInt(quote.netAtomic ?? 0)
  if (triggerKind === TERMINAL_TRIGGER.LIMIT) {
    const eligible = net > 0n && net >= minimum && net >= price * quantity
    return { triggered: false, eligible, reason: eligible ? '' : 'the trading-net sell proceeds are below the signed limit' }
  }
  const spot = BigInt(spotAtomic ?? 0)
  if (spot < 0n) throw new Error('market trigger price must not be negative')
  const latched = triggered === true || (triggerKind === TERMINAL_TRIGGER.STOP_LOSS ? spot <= price : spot >= price)
  const eligible = latched && net > 0n && net >= minimum
  return { triggered: latched, eligible, reason: eligible ? '' :
    latched ? 'triggered; the signed minimum trading-net proceeds are not met' : 'the signed market-price trigger has not been reached' }
}

const active = r => r && (r.state === 'open' || r.state === 'triggered')
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const fail = (status, message) => { throw Object.assign(new Error(message), { status }) }
const raw = value => {
  if (value instanceof Uint8Array) return value
  if (typeof value !== 'string' || value.length > 8192 || !/^(?:[0-9a-f]{2})+$/i.test(value)) fail(400, 'a terminal authorization must be bounded hex bytes')
  return Buffer.from(value, 'hex')
}

export const TERMINAL_ORDER_MAX_BLOCKS = 720
export function terminalOrdersEnabled(flag = process.env.XMRPAD_TERMINAL_ORDERS ?? 'off') {
  if (flag === 'on') return true
  if (flag === 'off' || flag === '') return false
  throw new Error('XMRPAD_TERMINAL_ORDERS must be on or off')
}

export class TerminalOrders {
  #capabilities = new Map()

  constructor(book, { enabled = terminalOrdersEnabled(), perOwner = 32, total = 2048, cycle = 32 } = {}) {
    this.book = book
    this.db = book.db
    this.enabled = enabled
    this.limits = { perOwner, total, cycle }
    if (typeof enabled !== 'boolean' || [perOwner,total,cycle].some(n => !Number.isSafeInteger(n) || n <= 0) || perOwner > 2048 || total > 2048 || cycle > 64) throw new Error('terminal order limits must be positive bounded integers')
    if (enabled && !book.balances) throw new Error('terminal resting orders require in-app balances')
    if (enabled && NETWORK === 'mainnet' && process.env.XMRPAD_TERMINAL_ORDERS_MAINNET !== 'i-understand') throw new Error('mainnet terminal resting orders require explicit owner acknowledgement')
    this.schema = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'terminal_orders' AND type = 'table'").get()
    if (enabled) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS terminal_orders (
        id TEXT PRIMARY KEY, owner_pk TEXT NOT NULL, nonce TEXT NOT NULL,
        execution_hash TEXT NOT NULL UNIQUE, asset_id TEXT NOT NULL, side TEXT NOT NULL,
        trigger_kind INTEGER NOT NULL, trigger_price TEXT NOT NULL, expires_height INTEGER NOT NULL,
        op_hex TEXT NOT NULL, execution_op_hex TEXT NOT NULL, grant_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', reason TEXT NOT NULL DEFAULT '',
        trigger_height INTEGER NOT NULL DEFAULT 0, trigger_spot TEXT NOT NULL DEFAULT '0',
        last_attempt_height INTEGER NOT NULL DEFAULT -1, created_height INTEGER NOT NULL,
        filled_height INTEGER NOT NULL DEFAULT 0, trade_id TEXT NOT NULL DEFAULT '',
        receipt TEXT NOT NULL, fill_receipt TEXT NOT NULL DEFAULT '',
        UNIQUE(owner_pk, nonce)
      );
      CREATE INDEX IF NOT EXISTS terminal_orders_pending ON terminal_orders(state,last_attempt_height,id);
      CREATE TRIGGER IF NOT EXISTS terminal_orders_no_delete BEFORE DELETE ON terminal_orders
        BEGIN SELECT RAISE(ABORT,'terminal execution authorizations are permanent'); END;
      CREATE TRIGGER IF NOT EXISTS terminal_orders_state_monotonic BEFORE UPDATE OF state ON terminal_orders
        WHEN NEW.state NOT IN ('open','triggered','filled','cancelled','expired')
          OR (OLD.state IN ('filled','cancelled','expired') AND NEW.state != OLD.state)
          OR (OLD.state = 'triggered' AND NEW.state = 'open')
        BEGIN SELECT RAISE(ABORT,'final terminal states cannot be resurrected'); END;
      CREATE TRIGGER IF NOT EXISTS terminal_orders_terms_immutable BEFORE UPDATE OF
        owner_pk,nonce,execution_hash,asset_id,side,trigger_kind,trigger_price,expires_height,op_hex,execution_op_hex,grant_json,receipt ON terminal_orders
        BEGIN SELECT RAISE(ABORT,'signed terminal terms are immutable'); END;
      CREATE TABLE IF NOT EXISTS terminal_cancels (
        owner_pk TEXT NOT NULL, nonce TEXT NOT NULL, order_id TEXT NOT NULL,
        digest TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL, op_hex TEXT NOT NULL DEFAULT '', PRIMARY KEY(owner_pk,nonce)
      );
      CREATE TRIGGER IF NOT EXISTS terminal_cancels_no_delete BEFORE DELETE ON terminal_cancels
        BEGIN SELECT RAISE(ABORT,'terminal cancellation nonces are permanent'); END;
      CREATE TRIGGER IF NOT EXISTS terminal_cancels_no_update BEFORE UPDATE ON terminal_cancels
        BEGIN SELECT RAISE(ABORT,'terminal cancellations are append-only'); END;`)
      this.schema = true
      if (!this.db.prepare('PRAGMA table_info(terminal_cancels)').all().some(c=>c.name==='op_hex')) this.db.exec("ALTER TABLE terminal_cancels ADD COLUMN op_hex TEXT NOT NULL DEFAULT ''")
    }
  }

  policy() {
    return { enabled: this.enabled, readable: this.schema, maxExpiryBlocks: TERMINAL_ORDER_MAX_BLOCKS, ...this.limits,
      terminalBps: this.book.terminalBpsFor('terminal'), funding: 'not-reserved', stopExecution: 'stop-limit' }
  }

  #verify(bytes, opcode) {
    let parsed
    try { parsed = verifyOp(raw(bytes), NETWORK_BYTE) } catch (err) { fail(400, String(err.message ?? err)) }
    if (opcode !== undefined && parsed.opcode !== opcode) fail(400, 'that is not the requested terminal operation')
    return parsed
  }

  #expiry(expiry, height) {
    if (BigInt(expiry) < BigInt(height)) fail(409, 'this terminal authorization has expired')
    if (BigInt(expiry) > BigInt(height) + BigInt(TERMINAL_ORDER_MAX_BLOCKS)) fail(400, 'a terminal authorization expiry is at most 720 blocks ahead')
  }

  #view(r) {
    if (!r) return null
    return { orderId: r.id, ownerPk: r.owner_pk, assetId: r.asset_id, side: r.side,
      triggerKind: r.trigger_kind, triggerPriceAtomic: r.trigger_price, notAfterHeight: r.expires_height,
      status: r.state, reason: r.reason, triggerHeight: r.trigger_height, createdHeight: r.created_height,
      filledHeight: r.filled_height, tradeId: r.trade_id, receipt: JSON.parse(r.receipt),
      fillReceipt: r.fill_receipt ? JSON.parse(r.fill_receipt) : null }
  }

  get(id) { return this.schema ? this.#view(this.db.prepare('SELECT * FROM terminal_orders WHERE id = ?').get(String(id))) : null }
  list(owner) {
    if (!/^[0-9a-f]{64}$/i.test(String(owner))) fail(400, 'owner must be a 64-hex public key')
    return { ...this.policy(), orders: this.schema ? this.db.prepare("SELECT * FROM terminal_orders WHERE owner_pk = ? ORDER BY CASE WHEN state IN ('open','triggered') THEN 0 ELSE 1 END,created_height DESC,id DESC LIMIT 100").all(String(owner).toLowerCase()).map(r => this.#view(r)) : [] }
  }

  #structure(outer, inner) {
    const f = outer.fields, e = inner.fields
    if (![OPCODE.BALANCE_BUY, OPCODE.BALANCE_SELL].includes(inner.opcode)) fail(400, 'terminal execution must be a balance buy or balance sell')
    if (hex(outer.signerPk) !== hex(inner.signerPk)) fail(400, 'the order and execution must have the same owner signer')
    if (hex(f.executionHash) !== hash(inner.raw)) fail(400, 'the execution hash differs from the signed order')
    if (f.notAfterHeight !== e.notAfterHeight) fail(400, 'the wrapper and execution expiry must match')
    if (e.venue !== 'terminal') fail(400, 'resting execution must sign terminal venue')
    const side = inner.opcode === OPCODE.BALANCE_BUY ? 'buy' : 'sell'
    if (side === 'buy') {
      if (f.triggerKind !== TERMINAL_TRIGGER.LIMIT) fail(400, 'stop-loss and take-profit are sell-only')
      if (!(e.maxPricePerUnit > 0n)) fail(400, 'a terminal buy requires a positive maximum price limit')
      if (f.triggerPriceAtomic !== e.maxPricePerUnit) fail(400, 'a limit buy trigger must match its signed maximum execution price')
    } else if (!(e.minProceeds > 0n)) fail(400, 'a terminal sell requires a positive minimum net execution limit')
    return { side, owner: hex(outer.signerPk), asset: hex(e.assetId), executionHash: hash(inner.raw) }
  }

  async place(body, auth = {}) {
    if (!this.enabled) fail(404, 'terminal resting orders are switched off')
    const outer = this.#verify(body?.op, OPCODE.TERMINAL_ORDER), inner = this.#verify(body?.executionOp)
    const parsed = this.#structure(outer, inner), height = Number(await this.book.wallet.height())
    this.#expiry(outer.fields.notAfterHeight, height)
    if (this.book.terminalBpsFor('terminal') !== 100n) fail(409, 'the signed 1% terminal fee must be active before placing resting orders')
    if (this.db.prepare('SELECT 1 FROM terminal_orders WHERE execution_hash = ?').get(parsed.executionHash)) fail(409, 'this execution is already registered to a resting order')
    const prepared = await this.book.balances.prepareRestingExecution(inner.raw, auth)
    const orderId = hex(opDigest(outer.raw, outer.bodyLen))
    return transaction(this.db, () => {
      const count = owner => owner
        ? this.db.prepare("SELECT COUNT(*) AS n FROM terminal_orders WHERE owner_pk = ? AND state IN ('open','triggered')").get(owner).n
        : this.db.prepare("SELECT COUNT(*) AS n FROM terminal_orders WHERE state IN ('open','triggered')").get().n
      if (count(parsed.owner) >= this.limits.perOwner || count() >= this.limits.total) fail(429, 'the terminal open-order limit is reached; cancel an order first')
      const grant = this.book.protections?.captureRestingGrant(prepared.parsed, prepared.guard) ?? null
      const grantJson = JSON.stringify(grant)
      const receipt = signBalanceReceipt({ kind: 'terminal-order-accepted', network: NETWORK, orderId,
        ownerPk: parsed.owner, executionHash: parsed.executionHash, assetId: parsed.asset, side: parsed.side,
        triggerKind: String(outer.fields.triggerKind), triggerPriceAtomic: String(outer.fields.triggerPriceAtomic),
        notAfterHeight: String(outer.fields.notAfterHeight), terminalBps: '100', authorizationHash: hash(grantJson), height: String(height) }, this.book.receipts.key)
      try {
        this.db.prepare(`INSERT INTO terminal_orders
          (id,owner_pk,nonce,execution_hash,asset_id,side,trigger_kind,trigger_price,expires_height,op_hex,execution_op_hex,grant_json,created_height,receipt)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orderId,parsed.owner,hex(outer.fields.nonce),parsed.executionHash,parsed.asset,parsed.side,
          outer.fields.triggerKind,String(outer.fields.triggerPriceAtomic),Number(outer.fields.notAfterHeight),hex(outer.raw),hex(inner.raw),grantJson,height,JSON.stringify(receipt))
      } catch (err) { if (/UNIQUE|constraint/i.test(err.message)) fail(409, 'this terminal order or nonce was already registered'); throw err }
      return this.get(orderId)
    })
  }

  async cancel(bytes) {
    if (!this.schema) fail(404, 'no terminal orders exist on this book')
    const p = this.#verify(bytes, OPCODE.TERMINAL_CANCEL), f = p.fields
    const height = Number(await this.book.wallet.height()), owner = hex(f.ownerPk), id = hex(f.orderId)
    this.#expiry(f.notAfterHeight, height)
    return withLock(`terminal-order:${id}`, () => transaction(this.db, () => {
      const r = this.db.prepare('SELECT * FROM terminal_orders WHERE id = ?').get(id)
      if (!r) fail(404, 'no such terminal order')
      if (r.owner_pk !== owner) fail(403, 'only the order owner can cancel it')
      if (r.state === 'cancelled') return this.get(id)
      if (!active(r)) fail(409, `this order is already ${r.state}`)
      const receipt = signBalanceReceipt({ kind: 'terminal-order-cancelled', network: NETWORK, orderId: id,
        ownerPk: owner, cancellationDigest: hex(opDigest(p.raw,p.bodyLen)), height: String(height) }, this.book.receipts.key)
      try { this.db.prepare('INSERT INTO terminal_cancels (owner_pk,nonce,order_id,digest,receipt,op_hex) VALUES (?,?,?,?,?,?)').run(owner,hex(f.nonce),id,receipt.cancellationDigest,JSON.stringify(receipt),hex(p.raw)) }
      catch (err) { if (/UNIQUE|constraint/i.test(err.message)) fail(409, 'this cancellation nonce was already used'); throw err }
      this.db.prepare("UPDATE terminal_orders SET state = 'cancelled',reason = '' WHERE id = ? AND state IN ('open','triggered')").run(id)
      return { ...this.get(id), cancellationReceipt: receipt }
    }))
  }

  // A registered payload is a revocable authorization, not a free-standing
  // manual trade. The capability is an unexported Symbol and never comes from HTTP.
  async guardExecution(parsed, token) {
    if (!this.schema) return undefined
    const executionHash = hash(parsed.raw), r = this.db.prepare('SELECT * FROM terminal_orders WHERE execution_hash = ?').get(executionHash)
    if (!r) return undefined
    const cap = this.#capabilities.get(executionHash)
    if (!this.enabled || !cap || cap.token !== token || cap.id !== r.id || !active(r)) fail(403, 'a resting terminal order can execute only through its active server authorization')
    if (!this.book.protections) return null
    return cap.grant ? this.book.protections.restoreRestingGuard(parsed, cap.grant) : this.book.protections.guardOp(parsed, null)
  }

  #signedRow(r) {
    const outer = this.#verify(r.op_hex, OPCODE.TERMINAL_ORDER), inner = this.#verify(r.execution_op_hex)
    const p = this.#structure(outer,inner), accepted = JSON.parse(r.receipt)
    if (!verifyBalanceReceipt(accepted) || accepted.operatorPk !== this.book.receipts.operatorPk || accepted.orderId !== r.id ||
      hex(opDigest(outer.raw,outer.bodyLen)) !== r.id || p.owner !== r.owner_pk || p.asset !== r.asset_id || p.side !== r.side ||
      outer.fields.triggerKind !== r.trigger_kind || String(outer.fields.triggerPriceAtomic) !== r.trigger_price ||
      Number(outer.fields.notAfterHeight) !== r.expires_height || p.executionHash !== r.execution_hash ||
      accepted.authorizationHash !== hash(r.grant_json)) fail(409, 'the stored terminal order differs from its signed authorization')
    return { outer, inner, grant: JSON.parse(r.grant_json) }
  }

  #decision(r, inner, quote, spot) {
    return terminalDecision({ side: r.side, triggerKind: r.trigger_kind, triggerPriceAtomic: r.trigger_price,
      maximumPriceAtomic: inner.fields.maxPricePerUnit, minProceedsAtomic: inner.fields.minProceeds,
      units: inner.fields.value, spotAtomic: spot, triggered: r.state === 'triggered', quote })
  }

  // Called synchronously INSIDE the balance settlement's transaction. Failure
  // rolls back its money movement, nonce, note, ordinary receipt and this state.
  commitExecution(parsed, token, { tradeId, quote, height, receipt }) {
    if (!this.schema) return
    const executionHash = hash(parsed.raw), r = this.db.prepare('SELECT * FROM terminal_orders WHERE execution_hash = ?').get(executionHash)
    if (!r) return
    const cap = this.#capabilities.get(executionHash)
    if (!this.enabled || !cap || cap.token !== token || !active(r)) fail(409, 'the resting terminal order was revoked before its fill committed')
    if (height > r.expires_height) fail(409, 'the terminal order expired before its fill committed')
    if (!receipt) fail(409, 'the terminal execution requires its ordinary signed trade receipt')
    const { inner } = this.#signedRow(r)
    const decision = this.#decision(r,inner,quote,r.trigger_spot === '0' ? 1n : BigInt(r.trigger_spot))
    if (!decision.eligible) fail(409, decision.reason)
    const fillReceipt = signBalanceReceipt({ kind: 'terminal-order-filled', network: NETWORK, orderId: r.id,
      ownerPk: r.owner_pk, executionHash, tradeId, side: r.side, height: String(height), triggerHeight: String(r.trigger_height),
      terminalBps: String(quote.terminalBps), terminalFeeAtomic: String(quote.terminalFeeAtomic),
      spentAtomic: String(quote.spentAtomic ?? 0n), creditedAtomic: String(quote.netAtomic ?? 0n),
      executionReceiptHash: hash(JSON.stringify(receipt)) }, this.book.receipts.key)
    const updated = this.db.prepare("UPDATE terminal_orders SET state = 'filled',reason = '',filled_height = ?,trade_id = ?,fill_receipt = ? WHERE id = ? AND state IN ('open','triggered')").run(height,tradeId,JSON.stringify(fillReceipt),r.id)
    if (updated.changes !== 1) fail(409, 'the terminal order changed before settlement')
  }

  async runCycle() {
    if (!this.enabled) return null
    const height = Number(await this.book.wallet.height())
    this.db.prepare("UPDATE terminal_orders SET state = 'expired',reason = 'signed expiry reached' WHERE state IN ('open','triggered') AND expires_height < ?").run(height)
    const rows = this.db.prepare("SELECT id FROM terminal_orders WHERE state IN ('open','triggered') AND last_attempt_height < ? ORDER BY last_attempt_height,id LIMIT ?").all(height,this.limits.cycle)
    const results = []
    for (const { id } of rows) results.push(await withLock(`terminal-order:${id}`, async () => {
      let r = this.db.prepare('SELECT * FROM terminal_orders WHERE id = ?').get(id)
      if (!active(r) || r.last_attempt_height >= height) return this.get(id)
      this.db.prepare("UPDATE terminal_orders SET last_attempt_height = ? WHERE id = ? AND state IN ('open','triggered')").run(height,id)
      let executionHash
      try {
        const { inner, grant } = this.#signedRow(r), m = this.book.market(r.asset_id,height)
        if (!m || m.frozen || m.status !== 'active') fail(409, 'the project is unavailable or frozen')
        const quote = this.book.balances.quoteRestingExecution(inner,m)
        const spot = spotPrice(m), decision = this.#decision(r,inner,quote,spot)
        if (decision.triggered && r.state !== 'triggered') {
          this.db.prepare("UPDATE terminal_orders SET state = 'triggered',trigger_height = ?,trigger_spot = ? WHERE id = ? AND state = 'open'").run(height,String(spot),id)
          r = this.db.prepare('SELECT * FROM terminal_orders WHERE id = ?').get(id)
        }
        if (!decision.eligible) fail(409, decision.reason)
        executionHash = r.execution_hash
        const token = Symbol('terminal-execution')
        this.#capabilities.set(executionHash,{token,id,grant})
        await (r.side === 'buy' ? this.book.balances.submitBuy(inner.raw,{terminalExecution:token}) : this.book.balances.submitSell(inner.raw,{terminalExecution:token}))
      } catch (err) {
        this.db.prepare("UPDATE terminal_orders SET reason = ? WHERE id = ? AND state IN ('open','triggered')").run(String(err.message ?? err),id)
      } finally { if (executionHash) this.#capabilities.delete(executionHash) }
      return this.get(id)
    }))
    return results
  }
}
