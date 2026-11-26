import test from 'node:test';
import assert from 'node:assert/strict';
import { LOOKALIKES, isLookalike, PAD_TOKEN } from '../shared/fees.js';

test('lookalike list holds valid, unique mints that are never the pad token', () => {
  assert.ok(LOOKALIKES.length >= 2);
  const mints = LOOKALIKES.map((l) => l.mint);
  assert.equal(new Set(mints).size, mints.length);
  for (const l of LOOKALIKES) {
    assert.match(l.mint, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    assert.notEqual(l.mint, PAD_TOKEN.mint);
    assert.ok(l.name && l.where);
  }
  assert.ok(isLookalike('Db6fwWFB6BAhkSiRW1txGzvEnCVWokRQ1Pn95UqV9XMR'));
  assert.ok(isLookalike('39HqgQ18g9R33sUfKq1TjX4sbKrgTb4YntnBCFhURJvy'));
  assert.ok(!isLookalike(PAD_TOKEN.mint));
});
