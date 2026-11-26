// Rate limiting on a service that promises not to watch its users.
//
// Two properties matter and both are pinned here. The limiter must actually
// limit — the drill proved every order costs the operator a wallet subaddress
// and a database row, so an unthrottled flood is a bill. And the limiter must
// be the ONLY place the server tells clients apart, holding addresses as
// per-boot pseudonyms that never appear in any output, because "we rate limit"
// must never quietly become "we keep logs".

import test from 'node:test'
import assert from 'node:assert/strict'
import { RateLimiter, classify } from '../server/ratelimit.js'

const LIMITS = {
  expensive: { burst: 3, perMinute: 6 },
  write: { burst: 5, perMinute: 10 },
  read: { burst: 10, perMinute: 60 },
}

const asReq = (address, headers = {}) => ({ socket: { remoteAddress: address }, headers })

test('the burst spends, then requests are refused with a retry time', () => {
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  const req = asReq('203.0.113.7')
  for (let i = 0; i < 3; i++) assert.equal(rl.take(req, 'expensive').ok, true)
  const refused = rl.take(req, 'expensive')
  assert.equal(refused.ok, false)
  assert.ok(refused.retryAfterSec >= 1, 'a refusal always says when to come back')
})

test('tokens refill at the sustained rate', () => {
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  const req = asReq('203.0.113.7')
  for (let i = 0; i < 3; i++) rl.take(req, 'expensive')
  assert.equal(rl.take(req, 'expensive').ok, false)
  // 6/min = one token per 10s. Rewind the bucket's clock instead of sleeping.
  for (const b of rl.buckets.values()) b.at -= 10_000
  assert.equal(rl.take(req, 'expensive').ok, true, 'one token came back')
  assert.equal(rl.take(req, 'expensive').ok, false, 'exactly one')
})

test('addresses are isolated from each other', () => {
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  for (let i = 0; i < 3; i++) rl.take(asReq('203.0.113.7'), 'expensive')
  assert.equal(rl.take(asReq('203.0.113.7'), 'expensive').ok, false)
  assert.equal(rl.take(asReq('203.0.113.8'), 'expensive').ok, true, 'a neighbour is unaffected')
})

test('classes are isolated: exhausting orders does not block reads', () => {
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  const req = asReq('203.0.113.7')
  for (let i = 0; i < 4; i++) rl.take(req, 'expensive')
  assert.equal(rl.take(req, 'read').ok, true)
})

test('loopback is exempt only when the operator opts in, because the drill and the tools live there', () => {
  // Off by default (red team H4): behind a tunnel every client is loopback.
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false, loopbackExempt: true })
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    for (let i = 0; i < 50; i++) {
      assert.equal(rl.take(asReq(addr), 'expensive').ok, true, `${addr} must never be limited`)
    }
  }
})

test('x-forwarded-for is ignored unless the proxy is trusted', () => {
  // The header is attacker-controlled: without trust, forging a new address
  // per request must not mint fresh buckets.
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  for (let i = 0; i < 3; i++) {
    rl.take(asReq('203.0.113.7', { 'x-forwarded-for': `10.0.0.${i}` }), 'expensive')
  }
  const forged = asReq('203.0.113.7', { 'x-forwarded-for': '10.0.0.99' })
  assert.equal(rl.take(forged, 'expensive').ok, false, 'the socket address is what counts')
})

test('behind a trusted proxy, the forwarded client is what counts', () => {
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: true, loopbackExempt: true })
  // Our proxy APPENDS the address it saw, so the last entry is the client and
  // anything before it is whatever the client chose to send (red team H4).
  let forged = 0
  const viaProxy = (client) => asReq('127.0.0.1', { 'x-forwarded-for': `10.0.0.${forged++}, ${client}` })
  for (let i = 0; i < 3; i++) rl.take(viaProxy('203.0.113.7'), 'expensive')
  assert.equal(rl.take(viaProxy('203.0.113.7'), 'expensive').ok, false)
  assert.equal(rl.take(viaProxy('203.0.113.8'), 'expensive').ok, true)
  // With trust on, loopback sockets are proxy hops, not the operator's tools.
  assert.equal(
    rl.take(viaProxy('203.0.113.7'), 'expensive').ok,
    false,
    'loopback exemption must not apply to proxied clients',
  )
})

test('no raw address survives anywhere in the limiter', () => {
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  const address = '203.0.113.77'
  rl.take(asReq(address), 'expensive')
  const everything = JSON.stringify([...rl.buckets.entries()]) + JSON.stringify(rl.status())
  assert.ok(!everything.includes(address), 'the address must exist only as a pseudonym')
  // Dotted fragments only: pseudonyms are base64url, which has no dots, so a
  // dotted fragment can only come from the address. An earlier version
  // checked the bare '113' and failed whenever a random pseudonym happened
  // to contain those three characters.
  assert.ok(!everything.includes('.113.'), 'nor any fragment of it')
})

test('pseudonyms do not survive a restart, by construction', () => {
  // Same address, two boots, different bucket keys: yesterday's traffic is
  // unreadable today, even to the operator.
  const a = new RateLimiter({ limits: LIMITS, trustProxy: false })
  const b = new RateLimiter({ limits: LIMITS, trustProxy: false })
  a.take(asReq('203.0.113.7'), 'read')
  b.take(asReq('203.0.113.7'), 'read')
  assert.notDeepEqual([...a.buckets.keys()], [...b.buckets.keys()])
})

test('status reports the policy, never the participants', () => {
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  rl.take(asReq('203.0.113.7'), 'read')
  const s = JSON.stringify(rl.status())
  assert.ok(s.includes('limits'), 'the policy is public')
  assert.ok(!s.includes('203'), 'the participants are not')
})

test('a fully-refilled bucket is indistinguishable from an absent one', () => {
  // This is the invariant that makes the sweep safe to run at any moment:
  // dropping a full bucket cannot change any future verdict, so the map can
  // be pruned without a timer and without affecting anyone mid-limit.
  const rl = new RateLimiter({ limits: LIMITS, trustProxy: false })
  const req = asReq('203.0.113.1')
  for (let i = 0; i < 10; i++) rl.take(req, 'read') // drain the burst
  assert.equal(rl.take(req, 'read').ok, false)
  for (const b of rl.buckets.values()) b.at -= 3_600_000 // an hour passes
  assert.equal(rl.take(req, 'read').ok, true, 'admits as if never seen')
  // And the sweep itself: filling the map past the threshold prunes the full
  // bucket rather than growing without bound.
  const drained = asReq('203.0.113.2')
  for (let i = 0; i < 10; i++) rl.take(drained, 'read')
  for (const b of rl.buckets.values()) b.at -= 3_600_000
  rl.take(asReq('203.0.113.3'), 'read')
  assert.ok(rl.buckets.size <= 3, `map stays bounded, holds ${rl.buckets.size}`)
})

test('routes classify by what they cost the operator', () => {
  assert.equal(classify('/api/order', 'POST'), 'expensive', 'orders create subaddresses')
  assert.equal(classify('/api/market', 'POST'), 'expensive', 'markets do that and more')
  assert.equal(classify('/api/exit', 'POST'), 'write')
  assert.equal(classify('/api/dividends/claim', 'POST'), 'write')
  assert.equal(classify('/api/token', 'GET'), 'read')
  assert.equal(classify('/api/health', 'GET'), 'read')
})
