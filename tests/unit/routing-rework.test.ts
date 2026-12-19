// Phase 1 rework regressions (Reviewer P0/P1): offline failing assertions
// first, then fixes. Temp dirs, injected clocks, synthetic registries.
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { streamSimple as oaiStreamSimple, stream as oaiStream } from '@earendil-works/pi-ai/api/openai-completions';
import { SqliteGovernor } from '../../src/route-core/sqlite-governor.ts';
import { parsePolicy, PolicyValidationError } from '../../src/route-core/policy.ts';
import { resolveRoute } from '../../src/route-core/resolve.ts';
import { resolveDelegateRoute, planDelegateRequests, preflightDelegateRequests, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { wrapModelsWithRouting, createRoutingModelsRegistry, governorLimitsForPolicy, runWithRoutingScope, resolveRoutingRoute, explainRoutingRoute, formatRouteExplain, parseRetryAfterMs, sharedRoutingRegistry } from '../../src/harness/routing.ts';
import { registerBackgroundRoutingBinding, unregisterBackgroundRoutingBinding } from '../../src/harness/background.ts';
import type { Profile } from '../../src/harness/profile.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'routing-rework-'));
const t0 = new Date('2026-12-21T12:00:00Z').getTime();

function httpModels() {
  const modelDef: any = {
    id: 'test-model', name: 'Test', api: 'openai-completions', provider: 'test-oai',
    baseUrl: 'https://example.invalid/v1', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
  };
  const provider = createProvider({
    id: 'test-oai', auth: { apiKey: { name: 'Test', resolve: async () => ({ auth: {} }) } },
    models: [modelDef], api: { stream: oaiStream, streamSimple: oaiStreamSimple },
  } as any);
  const models = createModels();
  models.setProvider(provider);
  return { models, model: models.getModel('test-oai', 'test-model')! };
}
const sse = (chunks: any[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
const chunk = (delta: any, finish: string | null) => ({
  id: 'c', object: 'chat.completion.chunk', created: 0, model: 'test-model',
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const decision = (over: any = {}) => ({
  route: 'r', offer: 'o', provider: 'test-oai', account: 'a1', model: 'test-model',
  thinking: 'off', priceFactor: 1, policyRev: 'rev-1', limit: 'free', reasons: ['selected: ok'], ...over,
});

test('P0-1 governor: settled/retained/dispatched claim ids are not new send permission', () => {
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'p', account: 'a', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } },
    now: () => t0,
  });
  const a = g.reserve({ requestId: 'x', limit: 'free' });
  g.settle(a.reservation!.id, { status: 'sent-ok' });
  assert.equal(g.reserve({ requestId: 'x', limit: 'free' }).granted, false, 'settled id reused must deny');
  const b = g.reserve({ requestId: 'y', limit: 'free', dispatched: true });
  assert.equal(g.reserve({ requestId: 'y', limit: 'free' }).granted, false, 'dispatched id reused must deny');
  const c = g.reserve({ requestId: 'z', limit: 'free' });
  g.settle(c.reservation!.id, { status: 'unknown' });
  assert.equal(g.reserve({ requestId: 'z', limit: 'free' }).granted, false, 'retained id reused must deny');
  g.close();
});

test('P0-1 wrapper: rebuilt binding with same prefix still mints distinct per-send ids', async () => {
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200 }); };
  const { models, model } = httpModels();
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 2, dailyResetTimezone: 'UTC' } },
    now: () => t0,
  });
  // Three independent dispatches (rebuilt bindings) against daily=2: the
  // third send must be denied, the first two must each count once.
  for (let i = 0; i < 3; i++) {
    const registry = createRoutingModelsRegistry();
    registry.bindings.push({ decision: decision(), governor: g, requestIdPrefix: 'recipe:r:o', limit: 'free' } as any);
    const wrapped = wrapModelsWithRouting(models, registry);
    const msg: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { apiKey: 't', fetch: fakeFetch, maxRetries: 0 });
    if (i < 2) assert.equal(msg.stopReason, 'stop', `dispatch ${i} should send`);
    else assert.equal(msg.stopReason, 'error', 'third dispatch exceeds daily=2');
  }
  assert.equal(sends, 2);
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 2);
  g.close();
});

test('P0-3 upstream baseline: 49/50 upstream + 0 local admits exactly one more claim', () => {
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'openrouter', account: 'o-main', scope: 'account', rpm: 100, daily: 50, dailyResetTimezone: 'UTC' } },
    now: () => t0,
  });
  g.reconcileUpstream({ limit: 'free', dailyUsed: 49, dailyLimit: 50 });
  assert.equal(g.reserve({ requestId: 'n1', limit: 'free' }).granted, true);
  assert.equal(g.reserve({ requestId: 'n2', limit: 'free' }).granted, false, 'baseline 49 + 1 local = 50, second must deny');
  g.close();
});

test('P0-5 role with model+route always concrete wins, even without explicit task model', () => {
  const profile: Profile = {
    profile: 1, id: 'p',
    tiers: { weak: { provider: 'p', model: 'weak-m' }, strong: { provider: 'p', model: 'strong-m' }, local: null },
    judge: { provider: 'p', model: 'j' },
    roles: { worker: { model: 'weak', route: 'worker-route' } },
  } as Profile;
  let called = 0;
  const r = resolveDelegateRoute({ role: 'worker' }, {
    profile, routingResolve: () => { called += 1; return { ok: false, error: 'must not resolve', diagnostics: [] }; },
  });
  assert.equal(r.ok, true);
  assert.equal(called, 0, 'shadowed route must not be resolved or reserved');
  if (r.ok) assert.equal(r.modelId, 'weak-m');
});

test('P0-5 explicit tier without tier route uses static tier, not role route', () => {
  const profile: Profile = {
    profile: 1, id: 'p',
    tiers: { weak: { provider: 'p', model: 'weak-m' }, strong: { provider: 'p', model: 'strong-m' }, local: null },
    judge: { provider: 'p', model: 'j' },
    roles: { worker: { route: 'worker-route' } },
    routing: {},
  } as Profile;
  let called = 0;
  const r = resolveDelegateRoute({ role: 'worker', tier: 'strong', tierExplicit: true }, {
    profile, routingResolve: () => { called += 1; return { ok: true, diagnostics: [], decision: { status: 'selected', route: 'x', offer: 'o', provider: 'p', account: 'a', model: 'routed-m', thinking: 'off', priceFactor: 1, policyRev: 'rev', candidateIndex: 0, reasons: [], warnings: [] } as any }; },
  });
  assert.equal(r.ok, true);
  assert.equal(called, 0, 'explicit tier must not be overridden by role route');
  if (r.ok) assert.equal(r.modelId, 'strong-m');
});

test('P1 validation: discounts:[{}] and null candidate give path diagnostics, not crashes', () => {
  assert.throws(
    () => parsePolicy(`
version: 1
accounts: { a: { provider: p } }
offers: { o: { provider: p, account: a, model: m, discounts: [{}] } }
routes: { r: { candidates: [{ use: o }] } }
`),
    (e: any) => e instanceof PolicyValidationError && e.issues.some((i: any) => /discounts\[0\]/.test(i.path)),
  );
  assert.throws(
    () => parsePolicy(`
version: 1
accounts: { a: { provider: p } }
offers: { o: { provider: p, account: a, model: m } }
routes: { r: { candidates: [null] } }
`),
    (e: any) => e instanceof PolicyValidationError && e.issues.some((i: any) => /candidates\[0\]/.test(i.path)),
  );
});

test('P1 pin: pinned offer must be a route member and limited pins need proven transport', () => {
  const policy = parsePolicy(`
version: 1
accounts: { a1: { provider: openrouter } }
limits: { free: { account: a1, scope: account, type: request-quota, daily: 50 } }
offers:
  in-route: { provider: openrouter, account: a1, model: m/free, limit: free, transport: openai-completions }
  outsider: { provider: openrouter, account: a1, model: m/other, limit: free, transport: openai-completions }
routes: { r: { candidates: [{ use: in-route }] } }
`);
  const outsider = resolveRoute(policy, 'r', { now: new Date(t0), pinned: { offer: 'outsider' } });
  assert.equal(outsider.status, 'no-candidate', 'pin outside the route must fail');
  const noTransport = resolveRoute(policy, 'r', { now: new Date(t0), pinned: { offer: 'in-route' }, guardedTransports: { 'in-route': false } });
  assert.equal(noTransport.status, 'no-candidate', 'limited pin without proven transport must fail');
});

test('P1 openrouter free defaults key on provider rule semantics, not limit name', () => {
  const policy = parsePolicy(`
version: 1
accounts: { o: { provider: openrouter } }
limits: { my-limit: { account: o, scope: account, type: request-quota, source: openrouter-key } }
offers: { o1: { provider: openrouter, account: o, model: m:free, limit: my-limit } }
routes: { r: { candidates: [{ use: o1 }] } }
`);
  const limits = governorLimitsForPolicy(policy);
  assert.equal(limits['my-limit']!.rpm, 20);
  assert.equal(limits['my-limit']!.daily, 50);
});

test('P0-2 guard scoping: main/unscoped call is not counted, scoped child call is', async () => {
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200 }); };
  const { models, model } = httpModels();
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } },
    now: () => t0,
  });
  const registry = createRoutingModelsRegistry();
  registry.bindings.push({ decision: decision(), governor: g, requestIdPrefix: 'child-1', limit: 'free', scopeId: 'child-1' } as any);
  const wrapped = wrapModelsWithRouting(models, registry);
  const mainMsg: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'main' }] } as any, { apiKey: 't', fetch: fakeFetch });
  assert.equal(mainMsg.stopReason, 'stop');
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 0, 'unscoped main call must not be counted');
  await runWithRoutingScope('child-1', async () => {
    await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'child' }] } as any, { apiKey: 't', fetch: fakeFetch });
  });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'scoped child call must be counted');
  assert.equal(sends, 2);
  g.close();
});

test('P0-3 upstream baseline expires next day and is account-isolated', () => {
  let now = t0;
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: {
      free: { provider: 'openrouter', account: 'o-main', scope: 'account', rpm: 100, daily: 50, dailyResetTimezone: 'UTC' },
      free2: { provider: 'openrouter', account: 'o-other', scope: 'account', rpm: 100, daily: 50, dailyResetTimezone: 'UTC' },
    },
    now: () => now,
  });
  g.reconcileUpstream({ limit: 'free', dailyUsed: 49, dailyLimit: 50 });
  // Other account is unaffected by o's baseline.
  assert.equal(g.reserve({ requestId: 'other-1', limit: 'free2' }).granted, true);
  // Next UTC day the baseline is expired: local claims reset.
  now = new Date('2026-12-22T00:00:01Z').getTime();
  assert.equal(g.reserve({ requestId: 'next-day-1', limit: 'free' }).granted, true);
  assert.equal(g.reserve({ requestId: 'next-day-2', limit: 'free' }).granted, true);
  g.close();
});

test('P0-3 DST daily reset uses the configured timezone (America/New_York)', () => {
  // 2026-03-08 is the US DST spring-forward day; daily reset at NY midnight.
  let now = new Date('2026-03-08T04:30:00Z').getTime(); // 2026-03-07 23:30 EST
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'p', account: 'a', scope: 'account', rpm: 100, daily: 1, dailyResetTimezone: 'America/New_York' } },
    now: () => now,
  });
  assert.equal(g.reserve({ requestId: 'dst-1', limit: 'free' }).granted, true);
  assert.equal(g.reserve({ requestId: 'dst-2', limit: 'free' }).granted, false, 'same NY calendar day');
  now = new Date('2026-03-08T05:30:00Z').getTime(); // 2026-03-08 00:30 EST (still before spring forward at 02:00 local)
  assert.equal(g.reserve({ requestId: 'dst-3', limit: 'free' }).granted, true, 'new NY calendar day resets even across DST');
  g.close();
});

test('P0-4 first lease: losing the last slot tries the next candidate', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts:
  o: { provider: openrouter }
  x: { provider: other }
limits:
  free: { account: o, scope: account, type: request-quota, daily: 1 }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, transport: openai-completions }
  alt-offer: { provider: other, account: x, model: m/alt }
routes:
  r: { candidates: [{ use: free-offer }, { use: alt-offer }] }
`);
  const statePath = join(d, 'q.sqlite');
  const g = new SqliteGovernor({
    dbPath: statePath,
    limits: { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 1, dailyResetTimezone: 'UTC' } },
    now: () => t0,
  });
  g.reserve({ requestId: 'someone-else', limit: 'free' }); // take the only slot
  g.close();
  const profile: Profile = {
    profile: 1, id: 'lease-test',
    tiers: { weak: { provider: 'other', model: 'm/alt' }, strong: { provider: 'other', model: 'm/alt' }, local: null },
    judge: { provider: 'other', model: 'j' },
    routing: { policyPath, statePath },
  } as Profile;
  const r = resolveRoutingRoute(profile, 'r', { credentialAvailable: () => true, claimFirstLease: true, now: () => t0 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision?.offer, 'alt-offer', 'first-lease loser falls through to the next declared candidate');
  assert.equal(r.decision?.firstRequestId, undefined, 'unlimited winner needs no lease');
});

test('P0-4 first lease is claimed before commit and carries a unique identity', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts:
  o: { provider: openrouter }
limits:
  free: { account: o, scope: account, type: request-quota, daily: 50 }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, transport: openai-completions }
routes:
  r: { candidates: [{ use: free-offer }] }
`);
  const statePath = join(d, 'q.sqlite');
  const profile: Profile = {
    profile: 1, id: 'lease-test-2',
    tiers: { weak: { provider: 'openrouter', model: 'm/free' }, strong: { provider: 'openrouter', model: 'm/free' }, local: null },
    judge: { provider: 'openrouter', model: 'j' },
    routing: { policyPath, statePath },
  } as Profile;
  const r1 = resolveRoutingRoute(profile, 'r', { credentialAvailable: () => true, claimFirstLease: true, now: () => t0 });
  const r2 = resolveRoutingRoute(profile, 'r', { credentialAvailable: () => true, claimFirstLease: true, now: () => t0 });
  assert.equal(r1.ok, true); assert.equal(r2.ok, true);
  assert.ok(r1.decision?.firstRequestId && r2.decision?.firstRequestId);
  assert.notEqual(r1.decision!.firstRequestId, r2.decision!.firstRequestId, 'each fresh dispatch claims a distinct lease');
  assert.equal(r1.decision!.policyRev, r2.decision!.policyRev);
});

test('P0-6 multi-account: checked physical registration is carried into the decision', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts:
  o1: { provider: openrouter }
  o2: { provider: openrouter }
limits:
  f1: { account: o1, scope: account, type: request-quota, daily: 50 }
  f2: { account: o2, scope: account, type: request-quota, daily: 50 }
offers:
  a: { provider: openrouter, account: o1, model: m:free, limit: f1, transport: openai-completions }
  b: { provider: openrouter, account: o2, model: m:free, limit: f2, transport: openai-completions }
routes:
  r: { candidates: [{ use: a }, { use: b }] }
`);
  const statePath = join(d, 'q.sqlite');
  const models = createModels();
  const mkProvider = (id: string) => createProvider({
    id, auth: { apiKey: { name: 'T', resolve: async () => ({ auth: {} }) } },
    models: [{ id: 'm:free', name: 'M', api: 'openai-completions', provider: id, baseUrl: 'https://example.invalid/v1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 } as any],
    api: { stream: oaiStream, streamSimple: oaiStreamSimple },
  } as any);
  models.setProvider(mkProvider('or-1'));
  models.setProvider(mkProvider('or-2'));
  const profile: Profile = {
    profile: 1, id: 'multi-acct',
    tiers: { weak: { provider: 'or-1', model: 'm:free' }, strong: { provider: 'or-1', model: 'm:free' }, local: null },
    judge: { provider: 'or-1', model: 'j' },
    routing: { policyPath, statePath, accounts: { o1: 'or-1', o2: 'or-2' } },
  } as Profile;
  const r = resolveRoutingRoute(profile, 'r', { models, now: () => t0 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision?.provider, 'openrouter', 'policy provider preserved for accounting');
  assert.equal(r.decision?.providerId, 'or-1', 'checked physical registration carried into dispatch/replay/guard');
  // Ambiguous mapping (both aliases to one registration) is refused.
  const ambiguous: Profile = { ...profile, routing: { policyPath, statePath, accounts: { o1: 'or-1', o2: 'or-1' } } } as Profile;
  const r2 = resolveRoutingRoute(ambiguous, 'r', { models, now: () => t0 });
  assert.equal(r2.ok, false, 'shared registration for two accounts must not silently share credentials');
});

test('P1 429 Retry-After HTTP date parses and quarantines until the date', () => {
  const now = new Date('2026-12-21T12:00:00Z').getTime();
  assert.equal(parseRetryAfterMs('120', now), 120_000);
  const date = new Date(now + 90_000).toUTCString();
  assert.equal(parseRetryAfterMs(date, now), 90_000);
  assert.equal(parseRetryAfterMs('garbage', now), undefined);
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'p', account: 'a', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } },
    now: () => now,
  });
  const r = g.reserve({ requestId: 'ra', limit: 'free' });
  g.settle(r.reservation!.id, { status: 'sent-429', retryAfterMs: 90_000, resetAt: now + 90_000 });
  const snap = g.snapshot({ limit: 'free' });
  assert.equal(snap.limits.free.quarantineUntil, now + 90_000);
  g.close();
});

test('P1 DeepSeek discount is not assumed past the rule pack validUntil', () => {
  const policy = parsePolicy(`
version: 1
accounts: { d: { provider: deepseek } }
schedules:
  offpeak: { timezone: UTC, peak: { weekdays: [Mon], windows: ["01:00-04:00"] } }
offers:
  ds: { provider: deepseek, account: d, model: deepseek-flash, price: { input: 0.3, output: 1.2 }, discounts: [{ when: { schedule: offpeak }, factor: 0.5 }] }
routes: { r: { candidates: [{ use: ds }] } }
`);
  const inValidity = resolveRoute(policy, 'r', { now: new Date('2026-12-21T20:00:00Z') });
  if (inValidity.status === 'selected') assert.equal(inValidity.priceFactor, 0.5);
  const expired = resolveRoute(policy, 'r', { now: new Date('2027-06-01T20:00:00Z') });
  assert.equal(expired.status, 'selected');
  if (expired.status === 'selected') {
    assert.equal(expired.priceFactor, 1, 'expired pack means full price');
    assert.ok(expired.warnings.some((w) => /expired/.test(w)));
  }
});

test('P1 explain is side-effect free and shows ordered candidates plus quota/cooldown', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, daily: 50 } }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: o, model: m/paid, price: { input: 0.1, output: 0.5 } }
routes: { r: { candidates: [{ use: free-offer }, { use: paid-offer }] } }
`);
  const statePath = join(d, 'q.sqlite');
  const profile: Profile = {
    profile: 1, id: 'explain-rework',
    tiers: { weak: { provider: 'openrouter', model: 'm/free' }, strong: { provider: 'openrouter', model: 'm/paid' }, local: null },
    judge: { provider: 'openrouter', model: 'j' },
    routing: { policyPath, statePath },
  } as Profile;
  const before = explainRoutingRoute(profile, 'r', { at: new Date(t0) });
  // No ledger file yet: explain must not create one.
  assert.equal(existsSync(statePath), false, 'explain does not create the ledger');
  assert.equal(before.candidates?.length, 2);
  assert.equal(before.candidates?.[0]?.status, 'selected');
  assert.equal(before.candidates?.[1]?.status, 'remaining');
  // Now create a ledger with usage + quarantine, then explain read-only.
  const g = new SqliteGovernor({
    dbPath: statePath,
    limits: { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 50, dailyResetTimezone: 'UTC' } },
    now: () => t0,
  });
  const res = g.reserve({ requestId: 'e1', limit: 'free' });
  g.settle(res.reservation!.id, { status: 'sent-429', retryAfterMs: 60_000, resetAt: t0 + 60_000 });
  g.close();
  const after = explainRoutingRoute(profile, 'r', { at: new Date(t0) });
  const text = formatRouteExplain({ route: 'r', result: after.result, policy: after.policy, candidates: after.candidates, at: new Date(t0) });
  assert.match(text, /free-offer/);
  assert.match(text, /paid-offer/);
  assert.match(text, /daily 1\/50/);
  assert.match(text, /quarantine|cooldown/);
  assert.match(text, /报价（估算）|未知/);
});

test('P0-2 background guard registration fails closed without persisted paths', async () => {
  const base: any = {
    jobId: 'bg-1', slotKey: 'slot-1', decision: decision({ limit: 'free' }),
  };
  assert.equal(registerBackgroundRoutingBinding(base), false, 'limited route without paths must fail closed');
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, daily: 50 } }
offers: { free-offer: { provider: openrouter, account: o, model: m/free, limit: free } }
routes: { r: { candidates: [{ use: free-offer }] } }
`);
  const statePath = join(d, 'q.sqlite');
  // Limited background routes are refused even with persisted paths: the
  // harness-loop turn cannot carry a per-job ALS guard, so registration
  // would be uncounted/cross-counted. Unlimited jobs still register trivially.
  assert.equal(registerBackgroundRoutingBinding({ ...base, policyPath, statePath }), false, 'limited background route is refused even with paths');
  assert.equal(registerBackgroundRoutingBinding({ ...base, policyPath, statePath, decision: decision({ limit: undefined }) }), true, 'unlimited background job needs no guard and passes');
  assert.ok(!sharedRoutingRegistry.bindings.some((b: any) => b.scopeId === 'bg-1'), 'no scoped background binding is left registered');
  unregisterBackgroundRoutingBinding('bg-1');
  assert.ok(!sharedRoutingRegistry.bindings.some((b: any) => b.scopeId === 'bg-1'), 'unregister cleans the registration');
});

test('P0-4/P0-5 preflight is structural; configured-route exhaustion fails closed in planning', () => {
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp',
    resolveTier: () => ({ provider: 'p', modelId: 'static-m', thinking: 'off' }),
    resolveRoute: () => ({ ok: false, error: 'route r 没有可用候选：quota exhausted', configuredRoute: true }),
  };
  // Preflight must not consult dynamic quota: it passes structurally.
  assert.deepEqual(preflightDelegateRequests([{ task: 't', id: 'a', role: 'worker', structured: true } as any], rt), []);
  // Fresh planning, however, fails closed on a configured exhausted route.
  const planned = planDelegateRequests([{ task: 't', id: 'a', role: 'worker', structured: true } as any], rt);
  assert.equal(planned.errors.length, 1);
  // Legacy (unstructured) planning also fails closed, never static fallback.
  const legacy = planDelegateRequests([{ task: 't', role: 'worker' } as any], rt);
  assert.equal(legacy.errors.length, 1);
  assert.match(legacy.errors[0]!, /quota exhausted/);
});

test('two mock hosts produce identical decisions from the same inputs', () => {
  const policy = parsePolicy(`
version: 1
accounts: { a1: { provider: openrouter } }
limits: { free: { account: a1, scope: account, type: request-quota, daily: 50 } }
offers:
  free-offer: { provider: openrouter, account: a1, model: m/free, limit: free, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: a1, model: m/paid, price: { input: 0.1, output: 0.5 } }
routes: { r: { candidates: [{ use: free-offer }, { use: paid-offer }] } }
`);
  const input = { now: new Date(t0), quota: { limits: { free: { dailyUsed: 10, dailyLimit: 50 } } } };
  const hostA = resolveRoute(policy, 'r', input);
  const hostB = resolveRoute(policy, 'r', input);
  assert.deepEqual(hostA, hostB);
  assert.equal(hostA.status, 'selected');
});

test('crash/reopen: settled sends stay counted, undispatched leases expire', () => {
  let now = t0;
  const path = join(tmp(), 'q.sqlite');
  const limits = { free: { provider: 'p', account: 'a', scope: 'account' as const, rpm: 100, daily: 2, dailyResetTimezone: 'UTC' } };
  const g1 = new SqliteGovernor({ dbPath: path, limits, now: () => now });
  const sent = g1.reserve({ requestId: 'sent-1', limit: 'free', dispatched: true });
  g1.settle(sent.reservation!.id, { status: 'sent-ok' });
  const lease = g1.reserve({ requestId: 'lease-1', limit: 'free' });
  assert.equal(lease.granted, true);
  g1.close();
  // Reopen after a crash: the settled send is still counted, the
  // undispatched lease expires, and a new send gets a fresh identity.
  now += 10 * 60_000;
  const g2 = new SqliteGovernor({ dbPath: path, limits, now: () => now });
  assert.equal(g2.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1);
  assert.equal(g2.reserve({ requestId: 'sent-1', limit: 'free' }).granted, false, 'settled id cannot be reused after reopen');
  assert.equal(g2.reserve({ requestId: 'fresh-1', limit: 'free' }).granted, true);
  g2.close();
});
