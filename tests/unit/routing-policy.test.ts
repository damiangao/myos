// Card 1 policy tests (offline): strict validation, path-specific
// diagnostics, deterministic policyRev, inheritance and thinking checks.
import { test } from 'node:test';
import assert from 'node:assert';
import { parsePolicy, validatePolicy, PolicyValidationError } from '../../src/route-core/policy.ts';

const base = `
version: 1
timezone: Asia/Shanghai
accounts:
  openrouter-main: { provider: openrouter }
  deepseek-main: { provider: deepseek }
calendars:
  cn-2026:
    timezone: Asia/Shanghai
    validUntil: "2026-12-31"
    holidays: ["2026-10-01"]
schedules:
  deepseek-offpeak:
    timezone: UTC
    peak:
      weekdays: [Mon, Tue, Wed, Thu, Fri]
      windows: ["01:00-04:00", "06:00-10:00"]
      holidaysExcluded: cn-2026
limits:
  openrouter-free:
    account: openrouter-main
    scope: account
    type: request-quota
    rpm: 20
    daily: 50
    dailyResetTimezone: UTC
offers:
  ember-free:
    provider: openrouter
    account: openrouter-main
    model: meta/muse-ember-1.1:free
    thinking: max
    limit: openrouter-free
    price: { input: 0, output: 0 }
  deepseek-flash:
    provider: deepseek
    account: deepseek-main
    model: deepseek-flash
    thinking: max
    price: { input: 0.30, output: 1.20 }
    discounts:
      - when: { schedule: deepseek-offpeak }
        factor: 0.5
  ember-paid:
    provider: openrouter
    account: openrouter-main
    model: meta/muse-ember:floor
    thinking: max
    price: { input: 0.10, output: 0.50 }
routes:
  worker:
    candidates:
      - { use: ember-free }
      - { use: deepseek-flash, when: { schedule: deepseek-offpeak } }
      - { use: ember-paid }
  scout: { extends: worker }
`;

test('valid policy compiles with deterministic policyRev', () => {
  const a = parsePolicy(base);
  const b = parsePolicy(base);
  assert.equal(a.policyRev, b.policyRev);
  assert.match(a.policyRev, /^[0-9a-f]{64}$/);
  assert.equal(a.version, 1);
  assert.deepEqual(a.routes.worker!.candidates.map((c) => c.use), ['ember-free', 'deepseek-flash', 'ember-paid']);
  assert.deepEqual(a.routes.scout!.candidates.map((c) => c.use), ['ember-free', 'deepseek-flash', 'ember-paid']);
  assert.equal(a.offers['ember-free']!.account, 'openrouter-main');
  assert.equal(a.routes.worker!.candidates[1]!.when!.schedule, 'deepseek-offpeak');
});

test('validatePolicy on raw object compiles too', () => {
  const raw = { version: 1, accounts: {}, offers: {}, routes: {} };
  const compiled = validatePolicy(raw as any);
  assert.equal(compiled.version, 1);
  const bad = { version: 9, accounts: {}, offers: {}, routes: {} };
  assert.throws(() => validatePolicy(bad as any), PolicyValidationError);
});

test('unsupported version is rejected with path', () => {
  assert.throws(() => parsePolicy(base.replace('version: 1', 'version: 2')), (e: any) => {
    assert.ok(e instanceof PolicyValidationError);
    assert.ok(e.issues.some((i: any) => i.path === 'version'));
    return true;
  });
});

test('unknown offer reference reports exact path', () => {
  const y = base.replace('- { use: ember-free }', '- { use: ghost }');
  assert.throws(() => parsePolicy(y), (e: any) => e.issues.some((i: any) => i.path === 'routes.worker.candidates[0].use'));
});

test('account/provider mismatch reports exact path', () => {
  const y = base.replace('provider: deepseek\n    account: deepseek-main', 'provider: deepseek\n    account: openrouter-main');
  assert.throws(() => parsePolicy(y), (e: any) => e.issues.some((i: any) => i.path === 'offers.deepseek-flash.account'));
});

test('unknown account, limit, schedule references are rejected', () => {
  const badAccount = base.replace('account: deepseek-main', 'account: ghost');
  assert.throws(() => parsePolicy(badAccount), (e: any) => e.issues.some((i: any) => /offers\.deepseek-flash\.account/.test(i.path)));
  const badLimit = base.replace('limit: openrouter-free', 'limit: ghost');
  assert.throws(() => parsePolicy(badLimit), (e: any) => e.issues.some((i: any) => i.path === 'offers.ember-free.limit'));
  const badSched = base.replace(/when: \{ schedule: deepseek-offpeak \}/g, 'when: { schedule: ghost }');
  assert.throws(() => parsePolicy(badSched), (e: any) => e.issues.some((i: any) => i.path === 'routes.worker.candidates[1].when.schedule'));
});

test('invalid timezone and window are rejected', () => {
  assert.throws(() => parsePolicy(base.replace('timezone: UTC', 'timezone: Mars/Olympus')), (e: any) => e.issues.some((i: any) => i.path === 'schedules.deepseek-offpeak.timezone'));
  assert.throws(() => parsePolicy(base.replace('01:00-04:00', '25:00-04:00')), (e: any) => e.issues.some((i: any) => /windows/.test(i.path)));
  assert.throws(() => parsePolicy(base.replace('01:00-04:00', '04:00-01:00')), (e: any) => e.issues.some((i: any) => /windows/.test(i.path)));
});

test('invalid price, limit, thinking and empty route are rejected', () => {
  assert.throws(() => parsePolicy(base.replace('input: 0.30', 'input: -1')), (e: any) => e.issues.some((i: any) => i.path === 'offers.deepseek-flash.price.input'));
  assert.throws(() => parsePolicy(base.replace('rpm: 20', 'rpm: 0')), (e: any) => e.issues.some((i: any) => i.path === 'limits.openrouter-free.rpm'));
  assert.throws(() => parsePolicy(base.replace('daily: 50', 'daily: -3')), (e: any) => e.issues.some((i: any) => i.path === 'limits.openrouter-free.daily'));
  assert.throws(() => parsePolicy(base.replace('thinking: max\n    limit:', 'thinking: ultra\n    limit:')), (e: any) => e.issues.some((i: any) => i.path === 'offers.ember-free.thinking'));
  const empty = 'version: 1\naccounts: {}\noffers: {}\nroutes: { r: { candidates: [] } }\n';
  assert.throws(() => parsePolicy(empty), (e: any) => e.issues.some((i: any) => i.path === 'routes.r.candidates'));
});

test('inheritance cycle is rejected', () => {
  const y = 'version: 1\naccounts: { x: { provider: p } }\noffers: { a: { provider: p, account: x, model: m } }\nroutes: { r1: { extends: r2 }, r2: { extends: r1 } }\n';
  assert.throws(() => parsePolicy(y), (e: any) => e.issues.some((i: any) => /routes\.r[12]/.test(i.path) && /cycle|循环/.test(i.message + i.code)));
});

test('secret-bearing fields are rejected', () => {
  const y = base.replace('model: deepseek-flash', 'model: deepseek-flash\n    apiKey: sk-secret');
  assert.throws(() => parsePolicy(y), (e: any) => e.issues.some((i: any) => i.path === 'offers.deepseek-flash.apiKey'));
});

test('unknown top-level and offer fields are rejected (strict)', () => {
  assert.throws(() => parsePolicy(base + '\nunknownField: 1\n'), (e: any) => e.issues.some((i: any) => i.path === 'unknownField'));
  const y = base.replace('model: deepseek-flash', 'model: deepseek-flash\n    bogus: 1');
  assert.throws(() => parsePolicy(y), (e: any) => e.issues.some((i: any) => i.path === 'offers.deepseek-flash.bogus'));
});

test('capabilities restrict thinking levels', () => {
  assert.throws(() => parsePolicy(base, { thinkingLevels: ['off', 'low'] }), (e: any) => e.issues.some((i: any) => /thinking/.test(i.path)));
});

test('malformed yaml and non-object documents are rejected', () => {
  assert.throws(() => parsePolicy('version: [1,\n'), PolicyValidationError);
  assert.throws(() => parsePolicy('- just\n- a\n- list\n'), PolicyValidationError);
  assert.throws(() => parsePolicy(''), PolicyValidationError);
});
