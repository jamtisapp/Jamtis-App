// Token identity and fee schedules.
//
// Written from the position of a creator trying to cheat: swap the logo after
// launch, smuggle a script link, hide a fee, or leave basis points unaccounted
// for so money lands somewhere nobody declared.

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  feeSentence,
  identityHash,
  normaliseIdentity,
  safeLink,
  validateFeeSchedule,
} from '../server/identity.js'
import { FEES, MAX_TOTAL_BUY_BPS } from '../server/config.js'

const sample = (over = {}) => ({
  tagline: 'The first token on Monero',
  description: 'A test market.',
  logo: { url: 'https://example.test/logo.png', sha256: 'ab'.repeat(32) },
  banner: { url: 'https://example.test/banner.png', sha256: 'cd'.repeat(32) },
  links: { website: 'https://example.test', x: 'https://x.com/example' },
  creator: { label: 'someone', pubkey: 'ef'.repeat(32) },
  ...over,
})

test('identity normalises to a fixed shape and drops unknown fields', () => {
  const out = normaliseIdentity({ ...sample(), evil: '<script>', links: { website: 'https://ok.test', bogus: 'https://x.test' } })
  assert.equal(out.evil, undefined, 'unknown fields must not survive')
  assert.equal(out.links.bogus, undefined, 'unknown link keys must not survive')
  assert.equal(out.links.website, 'https://ok.test')
})

test('only http, https and onion links are accepted', () => {
  assert.equal(safeLink('https://ok.test/page', 'x'), 'https://ok.test/page')
  assert.equal(safeLink('abcdefghijklmnop.onion/thing', 'x'), 'abcdefghijklmnop.onion/thing')
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,<script>',
    '/relative/path',
    'vbscript:msgbox',
    'https://ok.test/ onload="x"',
  ]) {
    assert.throws(() => safeLink(bad, 'link'), /must be an http/, `${bad} must be refused`)
  }
})

test('control characters cannot be smuggled into text fields', () => {
  assert.throws(() => normaliseIdentity({ tagline: 'legit\u0000hidden' }), /control characters/)
  assert.throws(() => normaliseIdentity({ description: 'a\u001bb' }), /control characters/)
})

test('oversized fields are refused rather than silently truncated', () => {
  assert.throws(() => normaliseIdentity({ description: 'x'.repeat(601) }), /longer than 600/)
  assert.throws(() => normaliseIdentity({ tagline: 'x'.repeat(121) }), /longer than 120/)
})

test('an image hash must look like a hash', () => {
  assert.throws(
    () => normaliseIdentity({ logo: { url: 'https://ok.test/a.png', sha256: 'nope' } }),
    /64 hex characters/,
  )
})

// ---------------------------------------------------------------- the commitment

test('the identity hash changes when ANYTHING a buyer relied on changes', () => {
  const base = normaliseIdentity(sample())
  const before = identityHash(base)

  const changes = [
    { tagline: 'Something else' },
    { description: 'Different text' },
    { logo: { url: 'https://example.test/other.png', sha256: 'ab'.repeat(32) } },
    { logo: { url: 'https://example.test/logo.png', sha256: '11'.repeat(32) } },
    { banner: { url: 'https://example.test/other.png', sha256: 'cd'.repeat(32) } },
    { links: { website: 'https://evil.test' } },
    { creator: { label: 'someone else', pubkey: 'ef'.repeat(32) } },
  ]
  for (const change of changes) {
    const after = identityHash(normaliseIdentity({ ...sample(), ...change }))
    assert.notEqual(after, before, `changing ${Object.keys(change)[0]} must change the hash`)
  }
})

test('the same identity always hashes the same, regardless of key order', () => {
  const a = normaliseIdentity(sample())
  const b = normaliseIdentity({
    creator: sample().creator,
    links: { x: 'https://x.com/example', website: 'https://example.test' },
    banner: sample().banner,
    logo: sample().logo,
    description: 'A test market.',
    tagline: 'The first token on Monero',
  })
  assert.equal(identityHash(a), identityHash(b))
})

test('fields cannot be shuffled between each other', () => {
  // Length-prefixed encoding: moving a character across a field boundary must
  // produce a different commitment.
  const a = identityHash(normaliseIdentity({ tagline: 'AB', description: 'CD' }))
  const b = identityHash(normaliseIdentity({ tagline: 'A', description: 'BCD' }))
  assert.notEqual(a, b)
})

test('the fee schedule and hooks are inside the same commitment', () => {
  const identity = normaliseIdentity(sample())
  const plain = identityHash(identity)
  const withFees = identityHash(identity, { totalBuyBps: 500, splits: { creator: 10000 } })
  const otherFees = identityHash(identity, { totalBuyBps: 900, splits: { creator: 10000 } })
  const withHooks = identityHash(identity, null, [{ point: 'afterFill', hook: 'rewards', config: { bps: 100 } }])

  assert.notEqual(plain, withFees, 'a fee schedule must be committed to')
  assert.notEqual(withFees, otherFees, 'changing the fee must change the commitment')
  assert.notEqual(plain, withHooks, 'a hook declaration must be committed to')
})

// ---------------------------------------------------------------- fee schedules

const limits = { platformBps: FEES.buyBps, maxTotalBps: MAX_TOTAL_BUY_BPS }

test('the platform floor cannot be undercut', () => {
  assert.throws(
    () => validateFeeSchedule({ totalBuyBps: 50, splits: {} }, limits),
    /cannot be below the platform fee/,
  )
})

test('the ceiling stops a tax token', () => {
  assert.throws(
    () => validateFeeSchedule({ totalBuyBps: 3000, splits: { creator: 10000 } }, limits),
    /cannot exceed 5%/,
  )
})

test('splits must account for every basis point', () => {
  // Split names are creator and rewards only (owner decision 2026-10-14);
  // the old tests used 'dev', 'buyback' and 'pool', which are refused now.
  assert.throws(
    () => validateFeeSchedule({ totalBuyBps: 500, splits: { creator: 4000, rewards: 1000 } }, limits),
    /sum to exactly 10000/,
  )
  assert.throws(
    () => validateFeeSchedule({ totalBuyBps: 500, splits: { creator: 9000, rewards: 2000 } }, limits),
    /sum to exactly 10000/,
  )
  const ok = validateFeeSchedule(
    { totalBuyBps: 500, splits: { creator: 6000, rewards: 4000 } },
    limits,
  )
  assert.equal(ok.creatorBps, 400n)
  assert.equal(ok.platformBps, FEES.buyBps)
})

test('only creator and rewards are accepted; pool and buyback are refused as unsupported', () => {
  assert.throws(
    () => validateFeeSchedule({ totalBuyBps: 200, splits: { creator: 5000, buyback: 5000 } }, limits),
    /buyback split is not supported/,
  )
  assert.throws(
    () => validateFeeSchedule({ totalBuyBps: 200, splits: { creator: 5000, pool: 5000 } }, limits),
    /pool split is not supported.*only to creator \(your balance\) and rewards \(holder rewards\)/,
  )
  for (const name of ['dev', 'marketing', 'burn', 'Creator', 'liquidity']) {
    assert.throws(
      () => validateFeeSchedule({ totalBuyBps: 200, splits: { [name]: 10_000 } }, limits),
      /not a split this book can pay.*only to creator \(your balance\) and rewards/,
      name,
    )
  }
  for (const name of ['creator', 'rewards']) {
    assert.equal(validateFeeSchedule({ totalBuyBps: 200, splits: { [name]: 10_000 } }, limits).creatorBps, 100n)
  }
})

test('a creator fee with nowhere to go is refused', () => {
  assert.throws(
    () => validateFeeSchedule({ totalBuyBps: 500, splits: {} }, limits),
    /must declare where it goes/,
  )
})

test('a market with no creator fee is valid and needs no splits', () => {
  const ok = validateFeeSchedule({ totalBuyBps: Number(FEES.buyBps), splits: {} }, limits)
  assert.equal(ok.creatorBps, 0n)
  assert.deepEqual(ok.splits, {})
})

test('the buyer is told the split in a sentence, not a tooltip', () => {
  const schedule = validateFeeSchedule(
    { totalBuyBps: 500, splits: { creator: 6000, rewards: 4000 } },
    limits,
  )
  const sentence = feeSentence(schedule)
  assert.match(sentence, /^You pay 5% on every buy and every sell\./)
  assert.match(sentence, /1% to the platform/)
  assert.match(sentence, /1\.6% to holder rewards/)
  assert.match(sentence, /2\.4% to the creator/)
  assert.ok(!/pool/.test(sentence), 'no part of a fee goes to the pool')
  // A schedule stored before pool was removed reads as what it now does.
  const legacy = feeSentence({ totalBuyBps: 500n, platformBps: 100n, splits: { pool: 5000n, rewards: 5000n } })
  assert.match(legacy, /2% to the creator, 2% to holder rewards/)
  assert.ok(!/dividend/i.test(sentence), 'users are told "holder rewards", never "dividends"')
  assert.ok(!sentence.includes('bps'), 'a buyer does not think in basis points')
})
