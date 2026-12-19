// Card 1 resolver tests (offline): injected clock/quota/health/availability,
// ordered candidates, pins, inheritance and exhaustive no-candidate reasons.
import { test } from 'node:test';
import assert from 'node:assert';
import { parsePolicy } from '../../src/route-core/policy.ts';
import { resolveRoute } from '../../src/route-core/resolve.ts';
import { defaultPolicyPath, defaultStatePath } from '../../src/route-core/paths.ts';

const policy = parsePolicy(`
version: 1
accounts:
  a1: { provider: openrouter }
  a2: { provider: deepseek }
schedules:
  offpeak:
    timezone: UTC
    peak:
      weekdays: [Mon, Tue, Wed, Thu, Fri]
      windows: ["01:00-04:00", "06:00-10:00"]
limits:
  free:
    account: a1
    scope: account
    type: request-quota
    rpm: 20
    daily: 50
    dailyResetTimezone: UTC
offers:
  free-offer:
    provider: openrouter
    account: a1
    model: m/free
    thinking: max
    limit: free
    price: { input: 0, output: 0 }
  ds-offer:
    provider: deepseek
    account: a2
    model: deepseek-flash
    thinking: max
    price: { input: 0.30, output: 1.20 }
    discounts:
      - when: { schedule: offpeak }
        factor: 0.5
  paid-offer:
    provider: openrouter
    account: a1
    model: m/paid
    thinking: max
    price: { input: 0.10, output: 0.50 }
routes:
  worker:
    candidates:
      - { use: free-offer }
      - { use: ds-offer, when: { schedule: offpeak } }
      - { use: paid-offer }
`);

const offpeak = new Date('2026-12-21T20:00:00Z'); // Monday 20:00 UTC, outside peak
const peak = new Date('2026-12-21T02:00:00Z'); // Monday 02:00 UTC, inside peak

test('ordered selection: first available candidate wins, deterministic', () => {
  const r1 = resolveRoute(policy, 'worker', { now: offpeak });
  const r2 = resolveRoute(policy, 'worker', { now: offpeak });
  assert.equal(r1.status, 'selected');
  assert.deepEqual(r1, r2);
  if (r1.status === 'selected') {
    assert.equal(r1.offer, 'free-offer');
    assert.equal(r1.provider, 'openrouter');
    assert.equal(r1.model, 'm/free');
    assert.equal(r1.thinking, 'max');
    assert.equal(r1.policyRev, policy.policyRev);
    assert.ok(r1.reasons.some((x) => x.kind === 'selected'));
  }
});

test('schedule gate: peak time skips the gated candidate and applies no discount', () => {
  const r = resolveRoute(policy, 'worker', { now: peak, quota: { limits: { free: { exhausted: true, reason: 'daily 50/50' } } } });
  assert.equal(r.status, 'selected');
  if (r.status === 'selected') {
    assert.equal(r.offer, 'paid-offer');
    assert.ok(r.reasons.some((x) => x.code === 'quota-exhausted'));
    assert.ok(r.reasons.some((x) => x.code === 'schedule-inactive'));
  }
});

test('discount factor applies only when the schedule is active', () => {
  const off = resolveRoute(policy, 'worker', { now: offpeak, quota: { limits: { free: { dailyRemaining: 0 } } } });
  assert.equal(off.status, 'selected');
  if (off.status === 'selected') { assert.equal(off.offer, 'ds-offer'); assert.equal(off.priceFactor, 0.5); }
  const on = resolveRoute(policy, 'worker', { now: peak, quota: { limits: { free: { dailyRemaining: 0 } } } });
  assert.equal(on.status, 'selected');
  if (on.status === 'selected') { assert.equal(on.offer, 'paid-offer'); assert.equal(on.priceFactor, 1); }
});

test('quota, health and availability each skip with a structured reason', () => {
  const q = resolveRoute(policy, 'worker', { now: offpeak, quota: { limits: { free: { rpmRemaining: 0 } } } });
  if (q.status === 'selected') assert.ok(q.reasons.some((x) => x.code === 'quota-exhausted'));
  const h = resolveRoute(policy, 'worker', { now: offpeak, health: { 'free-offer': { cooldownUntil: offpeak.getTime() + 60000, reason: '429' } } });
  if (h.status === 'selected') assert.ok(h.reasons.some((x) => x.code === 'health-cooldown'));
  const a = resolveRoute(policy, 'worker', { now: offpeak, availability: { 'free-offer': false } });
  if (a.status === 'selected') assert.ok(a.reasons.some((x) => x.code === 'unavailable'));
});

test('no candidate returns exhaustive per-candidate reasons', () => {
  const r = resolveRoute(policy, 'worker', {
    now: peak,
    quota: { limits: { free: { exhausted: true } } },
    availability: { 'ds-offer': { available: false, reason: 'no credential' }, 'paid-offer': false },
  });
  assert.equal(r.status, 'no-candidate');
  if (r.status === 'no-candidate') {
    assert.equal(r.code, 'no-available-candidate');
    assert.equal(r.candidates.length, 3);
    assert.ok(r.candidates.every((c) => c.reasons.length >= 1));
  }
});

test('unknown route and unknown pinned offer are no-candidate, not throws', () => {
  assert.equal(resolveRoute(policy, 'ghost', { now: offpeak }).status, 'no-candidate');
  assert.equal(resolveRoute(policy, 'worker', { now: offpeak, pinned: { offer: 'ghost' } }).status, 'no-candidate');
});

test('pin selects its offer regardless of schedule and quota, thinking override applies', () => {
  const r = resolveRoute(policy, 'worker', { now: peak, pinned: { offer: 'ds-offer', thinking: 'low' }, quota: { limits: { free: { exhausted: true } } } });
  assert.equal(r.status, 'selected');
  if (r.status === 'selected') {
    assert.equal(r.offer, 'ds-offer');
    assert.equal(r.thinking, 'low');
    assert.ok(r.reasons.some((x) => x.kind === 'pinned'));
  }
  const bad = resolveRoute(policy, 'worker', { now: peak, pinned: { offer: 'ds-offer', thinking: 'ultra' as any } });
  assert.equal(bad.status, 'no-candidate');
});

test('limited offer with unproven transport is refused with a reason', () => {
  const p2 = parsePolicy(`
version: 1
accounts: { a1: { provider: bedrock } }
limits: { lim: { account: a1, scope: account, type: request-quota, daily: 10 } }
offers:
  b: { provider: bedrock, account: a1, model: m, limit: lim, transport: bedrock-converse-stream }
  c: { provider: bedrock, account: a1, model: m2 }
routes: { r: { candidates: [{ use: b }, { use: c }] } }
`);
  const r = resolveRoute(p2, 'r', { now: offpeak });
  assert.equal(r.status, 'selected');
  if (r.status === 'selected') {
    assert.equal(r.offer, 'c');
    assert.ok(r.reasons.some((x) => x.code === 'unproven-transport'));
  }
});

test('default paths honor XDG overrides and home fallbacks', () => {
  assert.equal(defaultPolicyPath({ HOME: '/h', XDG_CONFIG_HOME: '/x' }), '/x/model-router/policy.yaml');
  assert.equal(defaultPolicyPath({ HOME: '/h' }), '/h/.config/model-router/policy.yaml');
  assert.equal(defaultStatePath({ HOME: '/h', XDG_DATA_HOME: '/d' }), '/d/model-router/quota.sqlite');
  assert.equal(defaultStatePath({ HOME: '/h' }), '/h/.local/share/model-router/quota.sqlite');
});
