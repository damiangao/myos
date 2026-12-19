// Pi local cooldown tests (offline): Retry-After parsing, idempotent
// recording, expiry, and isolation between physical models.
import { test } from 'node:test';
import assert from 'node:assert';
import { DEFAULT_COOLDOWN_MS, DEFAULT_COOLDOWN_ENV, defaultCooldownMs, parseRetryAfter, retryAfterMsFromHeaders, CooldownStore } from '../../src/pi-route/cooldown.ts';

test('defaultCooldownMs honors a positive integer override only', () => {
  assert.equal(defaultCooldownMs({}), DEFAULT_COOLDOWN_MS);
  assert.equal(defaultCooldownMs({ [DEFAULT_COOLDOWN_ENV]: '3000' }), 3000);
  assert.equal(defaultCooldownMs({ [DEFAULT_COOLDOWN_ENV]: '0' }), DEFAULT_COOLDOWN_MS);
  assert.equal(defaultCooldownMs({ [DEFAULT_COOLDOWN_ENV]: 'abc' }), DEFAULT_COOLDOWN_MS);
});

const NOW = Date.parse('2026-12-10T12:00:00Z');

test('parseRetryAfter reads seconds', () => {
  assert.equal(parseRetryAfter('3', NOW), 3000);
  assert.equal(parseRetryAfter(' 0 ', NOW), 0);
});

test('parseRetryAfter reads HTTP dates', () => {
  assert.equal(parseRetryAfter(new Date(NOW + 9000).toUTCString(), NOW), 9000);
  assert.equal(parseRetryAfter(new Date(NOW - 1000).toUTCString(), NOW), 0);
});

test('parseRetryAfter rejects invalid values', () => {
  assert.equal(parseRetryAfter(undefined, NOW), undefined);
  assert.equal(parseRetryAfter('soon', NOW), undefined);
  assert.equal(parseRetryAfter('-5', NOW), undefined);
  assert.equal(parseRetryAfter('1.5', NOW), undefined);
});

test('record and isCooling honor explicit and default durations', () => {
  const store = new CooldownStore();
  store.record('fake/a', NOW, 5000);
  assert.equal(store.remainingMs('fake/a', NOW), 5000);
  assert.equal(store.isCooling('fake/a', NOW + 4999), true);
  assert.equal(store.remainingMs('fake/b', NOW), 0);
  assert.equal(store.isCooling('fake/b', NOW), false);
  store.record('fake/b', NOW);
  assert.equal(store.remainingMs('fake/b', NOW), DEFAULT_COOLDOWN_MS);
  // Expiry probing must come after remainingMs checks: expired entries drop out.
  assert.equal(store.isCooling('fake/a', NOW + 5000), false);
});

test('recording the same 429 twice does not shorten the window', () => {
  const store = new CooldownStore();
  store.record('fake/a', NOW, 30000);
  store.record('fake/a', NOW, 30000);
  assert.equal(store.remainingMs('fake/a', NOW), 30000);
});

test('a later default signal never shortens a longer window', () => {
  const store = new CooldownStore();
  store.record('fake/a', NOW, 120000);
  store.record('fake/a', NOW + 5000, 60000);
  assert.equal(store.remainingMs('fake/a', NOW + 5000), 115000);
});

test('unrelated models are not cooled', () => {
  const store = new CooldownStore();
  store.record('fake/a', NOW, 10000);
  assert.equal(store.isCooling('fake/b', NOW), false);
  assert.equal(store.isCooling('fake/a', NOW), true);
});

test('retryAfterMsFromHeaders reads retry-after case-insensitively', () => {
  assert.equal(retryAfterMsFromHeaders({ 'retry-after': '3' }, NOW), 3000);
  assert.equal(retryAfterMsFromHeaders({ 'Retry-After': '5' }, NOW), 5000);
  assert.equal(retryAfterMsFromHeaders({}, NOW), undefined);
  assert.equal(retryAfterMsFromHeaders({ 'retry-after': 'soon' }, NOW), undefined);
});

test('expired entries drop out of entries listing', () => {
  const store = new CooldownStore();
  store.record('fake/a', NOW, 1000);
  assert.equal(store.entries(NOW).length, 1);
  assert.equal(store.entries(NOW + 1000).length, 0);
});

// R2: header seconds beyond the JavaScript Date range must be rejected so
// the caller falls back to the configured default instead of storing an
// unrepresentable deadline that breaks health building for every route.
test('parseRetryAfter rejects seconds beyond the Date range', () => {
  // 9999999999999 seconds * 1000 exceeds the maximum Date value.
  assert.equal(parseRetryAfter('9999999999999', NOW), undefined);
  assert.equal(parseRetryAfter('999999999999999999999', NOW), undefined);
  // A large but representable value still parses.
  assert.equal(parseRetryAfter('3600', NOW), 3600000);
});

test('defaultCooldownMs rejects values beyond the Date range and non-integers', () => {
  assert.equal(defaultCooldownMs({ [DEFAULT_COOLDOWN_ENV]: '99999999999999999' }), DEFAULT_COOLDOWN_MS);
  assert.equal(defaultCooldownMs({ [DEFAULT_COOLDOWN_ENV]: '3.5' }), DEFAULT_COOLDOWN_MS);
  assert.equal(defaultCooldownMs({ [DEFAULT_COOLDOWN_ENV]: '-5000' }), DEFAULT_COOLDOWN_MS);
  assert.equal(defaultCooldownMs({ [DEFAULT_COOLDOWN_ENV]: '10000' }), 10000);
});

test('CooldownStore constructor falls back to the built-in default for invalid durations', () => {
  for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 1.5, 99999999999999999]) {
    const store = new CooldownStore(bad);
    store.record('fake/a', NOW);
    assert.equal(store.remainingMs('fake/a', NOW), DEFAULT_COOLDOWN_MS, `constructor(${String(bad)}) must fall back to the default`);
  }
});

test('record falls back to the configured default for invalid explicit durations', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 99999999999999999]) {
    const store = new CooldownStore(5000);
    store.record('fake/a', NOW, bad);
    assert.equal(store.remainingMs('fake/a', NOW), 5000, `retryAfterMs=${String(bad)} must fall back to the configured default`);
  }
});

test('record with a zero duration is valid and does not cool', () => {
  const store = new CooldownStore(5000);
  store.record('fake/a', NOW, 0);
  assert.equal(store.remainingMs('fake/a', NOW), 0);
  assert.equal(store.isCooling('fake/a', NOW), false);
});

// R2: a duration that is representable on its own can still overflow when
// added to a normal clock. Recording must try the explicit duration, then
// the configured default, then the built-in default, and only drop the
// record when even the built-in default cannot be represented.
test('record falls back past an overflowing duration to the configured then built-in default', () => {
  const MAX_DATE_MS = 8640000000000000;
  // Explicit duration equal to the maximum Date value: NOW + duration
  // overflows, so the configured 5s default must be used instead.
  const explicitOverflow = new CooldownStore(5000);
  explicitOverflow.record('fake/a', NOW, MAX_DATE_MS);
  assert.equal(explicitOverflow.remainingMs('fake/a', NOW), 5000);
  // A configured default equal to the maximum Date value overflows the
  // same way, so the built-in 60s default must be used instead.
  const configuredOverflow = new CooldownStore(MAX_DATE_MS);
  configuredOverflow.record('fake/a', NOW);
  assert.equal(configuredOverflow.remainingMs('fake/a', NOW), DEFAULT_COOLDOWN_MS);
  // The same configured overflow reached through an explicit (invalid
  // for this clock) duration still lands on the built-in default.
  const invalidExplicit = new CooldownStore(MAX_DATE_MS);
  invalidExplicit.record('fake/a', NOW, Number.NaN);
  assert.equal(invalidExplicit.remainingMs('fake/a', NOW), DEFAULT_COOLDOWN_MS);
  // Only when even the built-in default cannot be represented (clock at
  // the maximum Date value) may the record be dropped.
  const atMaximum = new CooldownStore(5000);
  atMaximum.record('fake/a', MAX_DATE_MS, 1000);
  assert.equal(atMaximum.remainingMs('fake/a', MAX_DATE_MS), 0);
  assert.equal(atMaximum.entries(MAX_DATE_MS).length, 0);
});

test('record never stores an unrepresentable deadline', () => {
  const MAX_DATE_MS = 8640000000000000;
  const store = new CooldownStore();
  // A deadline just past the Date maximum must be dropped, not stored.
  store.record('fake/a', MAX_DATE_MS - 1000);
  assert.equal(store.remainingMs('fake/a', MAX_DATE_MS - 1000), 0);
  assert.equal(store.entries(MAX_DATE_MS - 1000).length, 0);
  // An invalid clock must not produce a NaN deadline either.
  store.record('fake/b', Number.NaN);
  assert.equal(store.remainingMs('fake/b', NOW), 0);
  assert.equal(store.entries(NOW).length, 0);
});
