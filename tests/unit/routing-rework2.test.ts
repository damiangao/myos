// Second-round rework regressions (Reviewer P0/P1, 2026-12-19):
// genuine failing assertions first, offline only (temp dirs, injected
// clocks, synthetic registries, faux/HTTP fakes). English comments.
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, createProvider, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { streamSimple as oaiStreamSimple, stream as oaiStream } from '@earendil-works/pi-ai/api/openai-completions';
import { SqliteGovernor } from '../../src/route-core/sqlite-governor.ts';
import { parsePolicy, PolicyValidationError } from '../../src/route-core/policy.ts';
import { resolveRoute } from '../../src/route-core/resolve.ts';
import {
  resolveDelegateRoute, planDelegateRequests, preflightDelegateRequests, delegateSlotKey,
  conversationUsage, type DelegateRuntime, type DelegateRequest,
} from '../../src/harness/delegate.ts';
import {
  wrapModelsWithRouting, createRoutingModelsRegistry, runWithRoutingScope, resolveRoutingRoute,
  explainRoutingRoute, formatRouteExplain, selectRoutePriority, estimateCostFromDecision,
  providerReportedCost, getRoutingRuntime,
} from '../../src/harness/routing.ts';
import { registerBackgroundRoutingBinding, releaseBackgroundFirstLease, BackgroundDelegateTask } from '../../src/harness/background.ts';
import { createProductionDelegateRuntime } from '../../src/cli.ts';
import { openSession } from '../../src/harness/session.ts';
import type { Profile } from '../../src/harness/profile.ts';
import * as routing from '../../src/harness/routing.ts';
import * as delegate from '../../src/harness/delegate.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'routing-rework2-'));
const t0 = new Date('2026-12-21T12:00:00Z').getTime();

function httpModels() {
  const modelDef: any = {
    id: 'test-model', name: 'Test', api: 'openai-completions', provider: 'test-oai',
    baseUrl: 'https://example.invalid/v1', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
  };
  const provider = createProvider({
    id: 'test-oai', auth: { apiKey: { name: 'Test', resolve: async () => ({ auth: { apiKey: 'test-key' } }) } },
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
const mkGov = (path: string, now: () => number, lim: any) => new SqliteGovernor({ dbPath: path, limits: lim, now });

// ---------- P0-1: no process-global scope, no crosstalk, fail-closed miss ----------

test('P0-1 two scoped bindings on one model never cross-count; unscoped is main passthrough', async () => {
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200 }); };
  const { models, model } = httpModels();
  const gA = mkGov(join(tmp(), 'a.sqlite'), () => t0, { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const gB = mkGov(join(tmp(), 'b.sqlite'), () => t0, { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const registry = createRoutingModelsRegistry();
  registry.bindings.push(
    { decision: decision(), governor: gA, requestIdPrefix: 'job-a', limit: 'free', scopeId: 'job-a' } as any,
    { decision: decision(), governor: gB, requestIdPrefix: 'job-b', limit: 'free', scopeId: 'job-b' } as any,
  );
  const wrapped = wrapModelsWithRouting(models, registry);
  // Registering B last must not make an unscoped call count to B.
  const mainMsg: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'main' }] } as any, { apiKey: 't', fetch: fakeFetch });
  assert.equal(mainMsg.stopReason, 'stop');
  assert.equal(gA.snapshot({ limit: 'free' }).limits.free.dailyUsed, 0, 'unscoped main must not count to A');
  assert.equal(gB.snapshot({ limit: 'free' }).limits.free.dailyUsed, 0, 'unscoped main must not count to B (no global active scope)');
  await runWithRoutingScope('job-a', async () => {
    await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'a' }] } as any, { apiKey: 't', fetch: fakeFetch });
  });
  await runWithRoutingScope('job-b', async () => {
    await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'b' }] } as any, { apiKey: 't', fetch: fakeFetch });
  });
  assert.equal(gA.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'A counted once');
  assert.equal(gB.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'B counted once');
  gA.close(); gB.close();
});

test('P0-1 scoped miss on a model guarded for another scope fails closed (never counts elsewhere)', async () => {
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200 }); };
  const { models, model } = httpModels();
  const g = mkGov(join(tmp(), 'q.sqlite'), () => t0, { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const registry = createRoutingModelsRegistry();
  registry.bindings.push({ decision: decision(), governor: g, requestIdPrefix: 'job-b', limit: 'free', scopeId: 'job-b' } as any);
  const wrapped = wrapModelsWithRouting(models, registry);
  await assert.rejects(
    () => runWithRoutingScope('job-a', async () => {
      await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'a' }] } as any, { apiKey: 't', fetch: fakeFetch });
    }),
    /no binding for scope/,
  );
  assert.equal(sends, 0, 'denied send never reached the transport');
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 0, 'never counted to the other job');
  g.close();
});

// ---------- P0-2: first lease revalidates current window/quarantine ----------

test('P0-2 promote revalidates RPM: old lease cannot slip into a full minute', () => {
  let now = t0;
  const g = mkGov(join(tmp(), 'q.sqlite'), () => now, { burst: { provider: 'p', account: 'a', scope: 'account', rpm: 1, daily: 100, dailyResetTimezone: 'UTC' } });
  assert.equal(g.reserve({ requestId: 'A', limit: 'burst' }).granted, true, 'lease A claimed at t0');
  now += 61_000; // RPM window slides past A
  assert.equal(g.reserve({ requestId: 'B', limit: 'burst', dispatched: true }).granted, true, 'B fills current minute');
  assert.equal(g.reserve({ requestId: 'A', limit: 'burst', dispatched: true }).granted, false, 'promoting A in a full minute must deny');
  g.close();
});

test('P0-2 promote revalidates quarantine and resets timestamp to dispatch time', () => {
  let now = t0;
  const g = mkGov(join(tmp(), 'q.sqlite'), () => now, { free: { provider: 'p', account: 'a', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const a = g.reserve({ requestId: 'A', limit: 'free' });
  assert.equal(a.granted, true);
  // Quarantine the resource after the lease was claimed (e.g. a 429).
  const q = g.reserve({ requestId: 'Q', limit: 'free', dispatched: true });
  g.settle(q.reservation!.id, { status: 'sent-429', retryAfterMs: 60_000, resetAt: now + 60_000 });
  assert.equal(g.reserve({ requestId: 'A', limit: 'free', dispatched: true }).granted, false, 'promote inside quarantine must deny');
  now += 61_000;
  const promoted = g.reserve({ requestId: 'A', limit: 'free', dispatched: true });
  assert.equal(promoted.granted, true, 'promote after quarantine clears');
  assert.equal(promoted.reservation!.reservedAt, now, 'timestamp resets to dispatch time');
  assert.equal(promoted.reservation!.dispatched, true);
  g.close();
});

test('P0-2 promote excludes itself: the only lease still has its own slot', () => {
  let now = t0;
  const g = mkGov(join(tmp(), 'q.sqlite'), () => now, { only: { provider: 'p', account: 'a', scope: 'account', rpm: 1, daily: 1, dailyResetTimezone: 'UTC' } });
  assert.equal(g.reserve({ requestId: 'A', limit: 'only' }).granted, true);
  const promoted = g.reserve({ requestId: 'A', limit: 'only', dispatched: true });
  assert.equal(promoted.granted, true, 'self must not consume its own slot');
  g.close();
});

// ---------- P0-3: unsent claims stay on top of the baseline; override expires ----------

test('P0-3 unsent pre-observation claim stays counted on top of 49/50', () => {
  const g = mkGov(join(tmp(), 'q.sqlite'), () => t0, { free: { provider: 'openrouter', account: 'o-main', scope: 'account', rpm: 100, daily: 50, dailyResetTimezone: 'UTC' } });
  assert.equal(g.reserve({ requestId: 'A', limit: 'free' }).granted, true, 'unsent lease A (never sent, cannot be in the upstream count)');
  g.reconcileUpstream({ limit: 'free', dailyUsed: 49, dailyLimit: 50 });
  const snap = g.snapshot({ limit: 'free' });
  assert.equal(snap.limits.free.dailyUsed, 50, 'baseline 49 + unsent A = 50');
  assert.equal(g.reserve({ requestId: 'B', limit: 'free' }).granted, false, 'no second send under 49/50 + unsent A');
  // A itself is the single 50th send: its own slot must still be granted,
  // and no further send follows it (verified below).
  assert.equal(g.reserve({ requestId: 'A', limit: 'free', dispatched: true }).granted, true, 'A is the one allowed 50th send');
  assert.equal(g.reserve({ requestId: 'C', limit: 'free' }).granted, false, 'no further send after A consumes the 50th');
  g.close();
});

test('P0-3 sent pre-observation claims are reflected (no double count)', () => {
  const g = mkGov(join(tmp(), 'q.sqlite'), () => t0, { free: { provider: 'openrouter', account: 'o-main', scope: 'account', rpm: 100, daily: 50, dailyResetTimezone: 'UTC' } });
  g.reserve({ requestId: 'S1', limit: 'free', dispatched: true });
  g.reserve({ requestId: 'S2', limit: 'free', dispatched: true });
  const snap = g.reconcileUpstream({ limit: 'free', dailyUsed: 2, dailyLimit: 50 });
  assert.equal(snap.limits.free.dailyUsed, 2, 'sent claims are already inside the baseline');
  assert.equal(g.reserve({ requestId: 'N1', limit: 'free' }).granted, true, 'post-observation claims still get the remainder');
  g.close();
});

test('P0-3 observed limit override expires with its observation day', () => {
  let now = t0;
  const g = mkGov(join(tmp(), 'q.sqlite'), () => now, { free: { provider: 'openrouter', account: 'o-main', scope: 'account', rpm: 100, daily: 50, dailyResetTimezone: 'UTC' } });
  g.reconcileUpstream({ limit: 'free', dailyUsed: 0, dailyLimit: 1000 });
  // Same day the observed 1000 limit allows far beyond the configured 50.
  assert.equal(g.reserve({ requestId: 'wide-0', limit: 'free' }).granted, true);
  // Next day the stale override is gone: the configured 50 is back.
  now = new Date('2026-12-22T01:00:00Z').getTime();
  let granted = 0;
  for (let i = 0; i < 60; i++) {
    if (g.reserve({ requestId: `next-${i}`, limit: 'free' }).granted) granted += 1;
  }
  assert.equal(granted, 50, 'expired 1000 override must not keep admitting beyond the configured 50 next day');
  g.close();
});

// ---------- P0-4: roleless legacy delegation survives the production CLI runtime ----------

function profileWith(tierRoutes?: Record<string, string>): Profile {
  return {
    profile: 1, id: 'cli-rt',
    tiers: { weak: { provider: 'faux', model: 'weak-model', thinking: 'low' }, strong: { provider: 'faux', model: 'strong-model', thinking: 'high' }, local: null },
    judge: { provider: 'faux', model: 'strong-model' },
    roles: {},
    ...(tierRoutes ? { routing: { tierRoutes } } : {}),
  } as Profile;
}

test('P0-4 production CLI runtime lets roleless legacy delegation through (no tier binding)', () => {
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const profile = profileWith();
  const tierDefaults = { weak: { provider: 'faux', model: 'weak-model', thinking: 'low' }, strong: { provider: 'faux', model: 'strong-model', thinking: 'high' } };
  const rt = createProductionDelegateRuntime({
    profile, models, cwd: '/tmp', tierDefaults,
    resolveDelegateRoute: delegate.resolveDelegateRoute, routingMod: routing, resolveRoutingRoute: routing.resolveRoutingRoute,
  });
  const req: DelegateRequest = { task: 'x' };
  assert.equal(rt.validateRequest?.(req), undefined, 'roleless legacy must not be rejected for missing role');
  assert.deepEqual(preflightDelegateRequests([req], rt), []);
  const planned = planDelegateRequests([req], rt);
  assert.deepEqual(planned.errors, []);
  assert.equal(planned.plans[0]!.ref!.modelId, 'weak-model');
});

test('P0-4 production CLI runtime lets roleless legacy delegation through (with tier binding)', () => {
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  // Tier binding exists but must not turn a roleless legacy task into a role error.
  const profile = profileWith({ weak: 'worker-route' });
  const tierDefaults = { weak: { provider: 'faux', model: 'weak-model', thinking: 'low' }, strong: { provider: 'faux', model: 'strong-model', thinking: 'high' } };
  const rt = createProductionDelegateRuntime({
    profile, models, cwd: '/tmp', tierDefaults,
    resolveDelegateRoute: delegate.resolveDelegateRoute, routingMod: routing, resolveRoutingRoute: routing.resolveRoutingRoute,
  });
  const req: DelegateRequest = { task: 'x' };
  assert.equal(rt.validateRequest?.(req), undefined, 'roleless legacy passes even with a tier binding present');
  // A structured task without role is still rejected (role check preserved).
  assert.ok(preflightDelegateRequests([{ task: 't', id: 's1', structured: true } as DelegateRequest], rt).length > 0);
});

// ---------- P0-5: argument identity includes req.route ----------

test('P0-5 changing only req.route derives a different slot key and fingerprint', () => {
  const base: DelegateRequest = { task: 't', id: 'a', role: 'worker', structured: true, route: 'route-one' } as DelegateRequest;
  const changed: DelegateRequest = { ...base, route: 'route-two' };
  assert.notEqual(delegateSlotKey('parent', 'call', base, 0), delegateSlotKey('parent', 'call', changed, 0));
  assert.equal(delegateSlotKey('parent', 'call', base, 0), delegateSlotKey('parent', 'call', { ...base }, 0));
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp',
    resolveTier: () => undefined,
    resolveRoute: (req: DelegateRequest) => ({
      ok: true, provider: 'p', modelId: 'same-model', thinking: 'off', modelName: req.route,
      decision: decision({ model: 'same-model', provider: 'p', limit: undefined }),
    } as any),
  };
  const a = planDelegateRequests([base], rt);
  const b = planDelegateRequests([changed], rt);
  assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
  assert.notEqual(a.plans[0]!.fingerprint, b.plans[0]!.fingerprint, 'same physical model via different routes must still differ');
});

// ---------- P0-6: single precedence, conflict matrix, fail-closed exhaustion ----------

test('P0-6 precedence matrix: explicit model > explicit tier > per-task > role > tierRoute > static', () => {
  const pick = (input: any) => selectRoutePriority(input);
  assert.equal(pick({ explicitModel: 'm', tier: 'strong', tierExplicit: true, perTaskRoute: 'r1', roleRoute: 'r2', tierRoute: 'r3' }).kind, 'explicit-model');
  assert.equal(pick({ tier: 'strong', tierExplicit: true, perTaskRoute: 'r1', roleRoute: 'r2', tierRoute: 'r3' }).routeName, 'r3');
  assert.equal(pick({ tier: 'strong', tierExplicit: true, perTaskRoute: 'r1', roleRoute: 'r2' }).kind, 'explicit-tier-static');
  assert.equal(pick({ tier: 'weak', perTaskRoute: 'r1', roleRoute: 'r2', tierRoute: 'r3' }).routeName, 'r1');
  assert.equal(pick({ tier: 'weak', roleRoute: 'r2', tierRoute: 'r3' }).routeName, 'r2');
  assert.equal(pick({ tier: 'weak', tierRoute: 'r3' }).routeName, 'r3');
  assert.equal(pick({ tier: 'weak' }).kind, 'static');
  // A double-config role (model+route) yields its concrete model even when a tierRoute exists.
  assert.equal(pick({ tier: 'weak', roleRoute: 'r2', roleModel: 'weak-model', tierRoute: 'r3' }).kind, 'role-model-static');
});

test('P0-6 explicit tier beats per-task/role routes in resolveDelegateRoute', () => {
  const profile: Profile = {
    profile: 1, id: 'prio',
    tiers: { weak: { provider: 'p', model: 'weak-m' }, strong: { provider: 'p', model: 'strong-m' }, local: null },
    judge: { provider: 'p', model: 'j' },
    roles: { worker: { route: 'role-route', model: 'weak' } },
    routing: { tierRoutes: { strong: 'tier-route' } },
  } as Profile;
  const seen: string[] = [];
  const r = resolveDelegateRoute(
    { role: 'worker', tier: 'strong', tierExplicit: true, route: 'per-task-route' },
    { profile, routingResolve: (name: string) => { seen.push(name); return { ok: true, diagnostics: [], decision: decision({ route: name, model: 'tier-m' }) as any }; } },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(seen, ['tier-route'], 'explicit tier must resolve its tierRoute, not the per-task or role route');
});

test('P0-6 explicit tier without a tier route resolves statically and never the role route', () => {
  const profile: Profile = {
    profile: 1, id: 'prio2',
    tiers: { weak: { provider: 'p', model: 'weak-m' }, strong: { provider: 'p', model: 'strong-m' }, local: null },
    judge: { provider: 'p', model: 'j' },
    roles: { worker: { route: 'role-route' } },
    routing: {},
  } as Profile;
  let called = 0;
  const r = resolveDelegateRoute(
    { role: 'worker', tier: 'strong', tierExplicit: true, route: 'per-task-route' },
    { profile, routingResolve: () => { called += 1; return { ok: true, diagnostics: [], decision: decision({ route: 'x', model: 'routed-m' }) as any }; } },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(called, 0, 'explicit tier static must not resolve any route');
  if (r.ok) assert.equal(r.modelId, 'strong-m');
});

test('P0-6 free quota exhausted falls to the paid candidate (explicit spending boundary kept)', () => {
  const policy = parsePolicy(`
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, daily: 1 } }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: o, model: m/paid, price: { input: 0.10, output: 0.50 } }
routes: { worker-route: { candidates: [{ use: free-offer }, { use: paid-offer }] } }
`);
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, daily: 1 } }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: o, model: m/paid, price: { input: 0.10, output: 0.50 } }
routes: { worker-route: { candidates: [{ use: free-offer }, { use: paid-offer }] } }
`);
  const statePath = join(d, 'q.sqlite');
  // Exhaust free first.
  const g = mkGov(statePath, () => t0, { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 1, dailyResetTimezone: 'UTC' } });
  g.reserve({ requestId: 'take', limit: 'free', dispatched: true });
  g.close();
  const profile: Profile = {
    profile: 1, id: 'paid-fallback', tiers: { weak: { provider: 'openrouter', model: 'm/paid' }, strong: { provider: 'openrouter', model: 'm/paid' }, local: null },
    judge: { provider: 'openrouter', model: 'j' }, routing: { policyPath, statePath },
  } as Profile;
  const r = resolveRoutingRoute(profile, 'worker-route', { credentialAvailable: () => true, now: () => t0 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision?.offer, 'paid-offer', 'exhausted free falls to the declared paid candidate');
  assert.equal(r.decision?.price?.input, 0.10);
  // Sanity: pure selector agrees with the routed adapter on the same snapshot.
  const pure = resolveRoute(policy, 'worker-route', { now: new Date(t0), quota: { limits: { free: { dailyUsed: 1, dailyLimit: 1, exhausted: true } } } });
  assert.equal(pure.status, 'selected');
  if (pure.status === 'selected') assert.equal(pure.offer, 'paid-offer');
});

test('P0-6 configured route exhaustion fails closed (never static fallback)', () => {
  const profile: Profile = {
    profile: 1, id: 'exhaust',
    tiers: { weak: { provider: 'p', model: 'weak-m' }, strong: { provider: 'p', model: 'strong-m' }, local: null },
    judge: { provider: 'p', model: 'j' },
    roles: { worker: { route: 'worker-route' } },
    routing: {},
  } as Profile;
  const r = resolveDelegateRoute({ role: 'worker' }, {
    profile, routingResolve: () => ({ ok: false, error: 'route worker-route 没有可用候选：exhausted', diagnostics: [] }),
  });
  assert.equal(r.ok, false, 'exhausted configured route must fail closed');
  if (!r.ok) assert.equal(r.configuredRoute, true);
});

// ---------- P1: settle/unsent, lease release, cost provenance, explain, policy ----------

test('P1 settle unsent releases only undispatched claims; dispatched unsent stays retained', () => {
  const g = mkGov(join(tmp(), 'q.sqlite'), () => t0, { free: { provider: 'p', account: 'a', scope: 'account', rpm: 100, daily: 2, dailyResetTimezone: 'UTC' } });
  const u = g.reserve({ requestId: 'u', limit: 'free' });
  g.settle(u.reservation!.id, { status: 'unsent' });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 0, 'undispatched unsent releases');
  const d = g.reserve({ requestId: 'd', limit: 'free', dispatched: true });
  g.settle(d.reservation!.id, { status: 'unsent' });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'dispatched unsent must stay counted (retained unknown)');
  g.close();
});

test('P1 background first lease releases only when never dispatched', () => {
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
  const g = mkGov(statePath, () => t0, { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 50, dailyResetTimezone: 'UTC' } });
  g.reserve({ requestId: 'first:undispatched', limit: 'free' });
  g.reserve({ requestId: 'first:dispatched', limit: 'free', dispatched: true });
  g.close();
  releaseBackgroundFirstLease({ decision: decision({ firstRequestId: 'first:undispatched' }), policyPath, statePath } as any);
  releaseBackgroundFirstLease({ decision: decision({ firstRequestId: 'first:dispatched' }), policyPath, statePath } as any);
  const g2 = mkGov(statePath, () => t0, { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 50, dailyResetTimezone: 'UTC' } });
  assert.equal(g2.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'only the dispatched claim stays');
  g2.close();
});

test('P1 cost provenance: catalog aggregate is not provider-reported; no cost stays unknown', async () => {
  const usageFor = async (state: any) => conversationUsage({ snapshot: async () => state } as any, 1);
  const empty = await usageFor({ models: {}, tools: {} });
  assert.equal(empty?.cost?.total, undefined, 'no bucket cost must not become an initial zero');
  assert.equal(providerReportedCost(empty), undefined);
  const catalog = await usageFor({ models: { m: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.05 } } }, tools: {} });
  assert.equal(catalog?.cost?.total, 0.05);
  assert.equal(providerReportedCost(catalog), undefined, 'numeric total without totalFromProvider is not provider-reported');
  const reported = await usageFor({ models: { m: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.07, totalFromProvider: true } } }, tools: {} });
  assert.equal(providerReportedCost(reported), 0.07);
  const mixed = await usageFor({
    models: { m: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.07, totalFromProvider: true } } },
    tools: { t: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.05, totalFromProvider: false } } },
  });
  assert.equal(providerReportedCost(mixed), undefined, 'a mixed aggregate must not be labeled wholly provider');
  assert.equal(mixed?.cost?.providerTotal, 0.07, 'the provider portion is preserved separately');
});

test('P1 estimate: missing price for used tokens is unknown, not zero', () => {
  const meta = { route: 'r', offer: 'o', provider: 'p', account: 'a', model: 'm', thinking: 'off', price: { input: 0.3 }, priceFactor: 1, policyRev: 'rev', reasons: [] } as any;
  assert.equal(estimateCostFromDecision({ input: 100, output: 100 }, meta), undefined, 'output tokens with no output price are unknown');
  assert.equal(estimateCostFromDecision({ input: 100, output: 0 }, meta), 0.00003);
  assert.equal(estimateCostFromDecision({ input: 0, output: 0 }, meta), 0, 'zero usage with known price stays known zero');
});

test('P1 policy: numeric weekdays/windows give path diagnostics, not TypeError', () => {
  for (const doc of [
    'version: 1\naccounts: { a: { provider: p } }\nschedules: { s: { timezone: UTC, peak: { weekdays: 5, windows: ["01:00-04:00"] } } }\noffers: { o: { provider: p, account: a, model: m } }\nroutes: { r: { candidates: [{ use: o }] } }\n',
    'version: 1\naccounts: { a: { provider: p } }\nschedules: { s: { timezone: UTC, peak: { weekdays: [Mon], windows: 7 } } }\noffers: { o: { provider: p, account: a, model: m } }\nroutes: { r: { candidates: [{ use: o }] } }\n',
  ]) {
    assert.throws(() => parsePolicy(doc), (e: any) => e instanceof PolicyValidationError && e.issues.some((i: any) => /schedules\.s\.peak/.test(i.path)));
  }
});

test('P1 explain snapshot carries resetAt and offer health read-only', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, daily: 50, dailyResetTimezone: UTC } }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: o, model: m/paid, price: { input: 0.1, output: 0.5 } }
routes: { r: { candidates: [{ use: free-offer }, { use: paid-offer }] } }
`);
  const statePath = join(d, 'q.sqlite');
  const profile: Profile = {
    profile: 1, id: 'explain-health', tiers: { weak: { provider: 'openrouter', model: 'm/free' }, strong: { provider: 'openrouter', model: 'm/paid' }, local: null },
    judge: { provider: 'openrouter', model: 'j' }, routing: { policyPath, statePath },
  } as Profile;
  const g = mkGov(statePath, () => t0, { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 50, dailyResetTimezone: 'UTC' } });
  const r = g.reserve({ requestId: 'h1', limit: 'free', dispatched: true });
  g.settle(r.reservation!.id, { status: 'sent-5xx', healthCooldownMs: 5_000 });
  const snap = g.snapshot({ limit: 'free' });
  g.close();
  assert.equal(snap.limits.free.resetAt, new Date('2026-12-22T00:00:00Z').getTime(), 'next UTC midnight is the daily reset');
  assert.ok(snap.limits.free.health, 'snapshot carries offer/resource health');
  assert.equal(snap.limits.free.health!.cooldownUntil, t0 + 5_000);
  const explained = explainRoutingRoute(profile, 'r', { at: new Date(t0) });
  assert.equal(explained.candidates?.length, 2);
  assert.equal(explained.candidates?.[0]?.status, 'skipped');
  // At the ledger instant the 5s cooldown is active: free is skipped, paid wins.
  assert.equal(explained.result.decision?.offer, 'paid-offer');
  const text = formatRouteExplain({ route: 'r', result: explained.result, policy: explained.policy, candidates: explained.candidates, health: explained.health, at: new Date(t0) });
  assert.match(text, /free-offer/);
  assert.match(text, /paid-offer/);
  assert.match(text, /reset/);
  assert.match(text, /健康|health/);
  assert.match(text, /报价（估算）/);
});

// ---------- Acceptance: DST across transition, snapshot race, two hosts, replay ----------

test('P1 DST daily reset is correct across the spring-forward transition', () => {
  let now = new Date('2026-03-08T05:30:00Z').getTime(); // Mar 8 00:30 EST (after midnight, before transition)
  const g = mkGov(join(tmp(), 'q.sqlite'), () => now, { free: { provider: 'p', account: 'a', scope: 'account', rpm: 100, daily: 1, dailyResetTimezone: 'America/New_York' } });
  assert.equal(g.reserve({ requestId: 'd1', limit: 'free', dispatched: true }).granted, true);
  now = new Date('2026-03-08T06:30:00Z').getTime(); // Mar 8 01:30 EST (before 02:00 spring-forward)
  assert.equal(g.reserve({ requestId: 'd2', limit: 'free' }).granted, false, 'same NY day before the transition');
  now = new Date('2026-03-08T08:00:00Z').getTime(); // Mar 8 04:00 EDT (after the transition, same NY day)
  assert.equal(g.reserve({ requestId: 'd3', limit: 'free' }).granted, false, 'still the same NY day after the transition');
  now = new Date('2026-03-09T04:30:00Z').getTime(); // Mar 9 00:30 EDT (new NY day)
  assert.equal(g.reserve({ requestId: 'd4', limit: 'free' }).granted, true, 'new NY day after the transition resets');
  g.close();
});

test('P1 snapshot-then-race: a competitor winning after the snapshot denies the claimant', () => {
  const g = mkGov(join(tmp(), 'q.sqlite'), () => t0, { only: { provider: 'p', account: 'a', scope: 'account', rpm: 10, daily: 1, dailyResetTimezone: 'UTC' } });
  const before = g.snapshot({ limit: 'only' });
  assert.equal(before.limits.only.dailyRemaining, 1, 'snapshot shows one slot');
  assert.equal(g.reserve({ requestId: 'competitor', limit: 'only' }).granted, true, 'competitor wins the slot the snapshot showed');
  assert.equal(g.reserve({ requestId: 'claimant', limit: 'only' }).granted, false, 'admission is rechecked, not trusted from the snapshot');
  g.close();
});

test('P1 two mock hosts on the same ledger/clock resolve to the identical decision', () => {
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
  const mkProfile = (id: string): Profile => ({
    profile: 1, id, tiers: { weak: { provider: 'openrouter', model: 'm/free' }, strong: { provider: 'openrouter', model: 'm/paid' }, local: null },
    judge: { provider: 'openrouter', model: 'j' }, routing: { policyPath, statePath },
  } as Profile);
  // Two distinct host objects (separate runtime caches) sharing policy+ledger+clock.
  const hostA = resolveRoutingRoute(mkProfile('host-a'), 'r', { credentialAvailable: () => true, now: () => t0 });
  const hostB = resolveRoutingRoute(mkProfile('host-b'), 'r', { credentialAvailable: () => true, now: () => t0 });
  assert.equal(hostA.ok, true, hostA.error);
  assert.equal(hostB.ok, true, hostB.error);
  assert.deepEqual(hostA.decision, hostB.decision, 'two hosts, same inputs, same decision');
});

test('P1 changed-quota replay: stored decision wins after quota is exhausted', () => {
  const stored = {
    provider: 'faux', modelId: 'strong-model', thinking: 'high', modelName: 'worker-route',
    viaRoute: true, decision: decision({ provider: 'faux', model: 'strong-model', limit: undefined, offer: 'strong-offer' }),
  } as any;
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    // Fresh resolution now fails (quota changed after the binding was stored).
    resolveRoute: () => ({ ok: false, error: 'route worker-route 没有可用候选：quota exhausted' }),
  };
  const planned = planDelegateRequests([{ task: 't', id: 'a', role: 'worker', structured: true } as any], rt, { reuse: (_r, i) => (i === 0 ? stored : undefined) });
  assert.deepEqual(planned.errors, []);
  assert.equal(planned.plans[0]!.ref!.modelId, 'strong-model', 'replay reuses the stored physical model verbatim');
});

test('P1 background limited submit fails closed through the real task phase (no manual binding)', async () => {
  let submitted = 0;
  let terminal: any;
  const input: any = {
    jobId: 'bg-limited-1', parentHome: '/tmp', parentSessionId: 's', parentConversationId: 9,
    parentRunId: 'r', callId: 'c', slotKey: 'slot-key', itemId: 'a', index: 0,
    childConversationId: 42, prompt: 't', tier: 'weak', role: 'worker',
    requestedModel: 'test-oai/test-model', modelName: 'worker-route', thinking: 'off',
    route: 'test-oai/test-model@off', decision: decision(), policyPath: '/nope.yaml', statePath: '/nope.sqlite',
  };
  const runtime: any = {
    taskId: 3,
    snapshot: async (...args: any[]) => {
      if (args.length >= 4) return { childConversationId: 42 };
      return { model: { provider: 'test-oai', modelId: 'test-model' }, thinkingLevel: 'off' };
    },
    conversation: async () => ({ submit: async () => { submitted += 1; } }),
    commit: async (fn: any) => {
      const doc: any = { status: 'queued' };
      const tx: any = { doc: async () => doc, appendEntry: async () => ({ id: 5 }) };
      const out = await fn(tx);
      terminal = out?.outcome?.result ?? out;
      return out;
    },
  };
  await (BackgroundDelegateTask as any).definition.phases.submit({ input }, runtime, {});
  assert.equal(submitted, 0, 'limited background submit must never hand the child to the harness');
  assert.equal(terminal?.status, 'failed', 'limited background terminal is fail-closed');
  assert.match(terminal?.error ?? '', /有限额 background route 已拒绝/);
});

test('P1 limited background route registration is refused even with valid paths', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, daily: 50 } }
offers: { free-offer: { provider: openrouter, account: o, model: m/free, limit: free } }
routes: { r: { candidates: [{ use: free-offer }] } }
`);
  assert.equal(
    registerBackgroundRoutingBinding({ jobId: 'bg-x', slotKey: 's', decision: decision({ limit: 'free' }), policyPath, statePath: join(d, 'q.sqlite') } as any),
    false,
    'limited background registration is refused so no job can be dispatched unguarded',
  );
});

// ---------- Acceptance: real foreground/recipe guarded continuations ----------

test('P1 real foreground delegate tool continuation counts each provider request', { timeout: 30_000 }, async () => {
  let sends = 0;
  const toolCallBody = sse([{
    id: 'c', object: 'chat.completion.chunk', created: 0, model: 'test-model',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'report_progress', arguments: '{"text":"working"}' } }] }, finish_reason: 'tool_calls' }],
  }]);
  const textBody = sse([chunk({ content: 'child answer' }, 'stop')]);
  const fakeFetch = async () => {
    sends += 1;
    return new Response(sends === 1 ? toolCallBody : textBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const home = tmp(); const cwd = tmp();
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const http = httpModels();
  const models = http.models;
  models.setProvider(faux.provider);
  const profile: Profile = {
    profile: 1, id: 'fg-continuation',
    tiers: { weak: { provider: 'faux', model: 'weak-model', thinking: 'low' }, strong: { provider: 'faux', model: 'strong-model', thinking: 'high' }, local: null },
    judge: { provider: 'faux', model: 'strong-model' },
    roles: { worker: { route: 'worker-route' } },
  } as Profile;
  const tasks = [{ id: 'a', task: 'routed child task', role: 'worker' }];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate', { tasks }, { id: 'd1' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('parent done')]),
  ]);
  const governor = mkGov(join(tmp(), 'q.sqlite'), () => new Date('2026-12-21T12:00:00Z').getTime(),
    { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const { registerRoutingBinding, unregisterRoutingBinding } = routing;
  const rt: DelegateRuntime = {
    models, cwd,
    resolveTier: (tier: any) => ({ provider: 'faux', modelId: tier === 'strong' ? 'strong-model' : 'weak-model', thinking: 'low' }),
    resolveRoute: (req: any) => delegate.resolveDelegateRoute(req, {
      profile,
      routingResolve: (name: string) => ({
        ok: true, diagnostics: [],
        decision: { status: 'selected', route: name, offer: 'free-offer', provider: 'test-oai', providerId: 'test-oai', account: 'a1', model: 'test-model', thinking: 'off', priceFactor: 1, policyRev: 'rev-fg', candidateIndex: 0, limit: 'free', reasons: [{ kind: 'selected', code: 'selected', message: 'ok' }], warnings: [] } as any,
      }),
    }),
    withRoutingDecision: async (d: any, fn: any, ctx?: any) => {
      const binding: any = { decision: d, governor, requestIdPrefix: ctx?.slotKey ?? 'fg', limit: 'free', scopeId: ctx?.slotKey ?? 'fg' };
      registerRoutingBinding(binding);
      try { return await runWithRoutingScope(binding.scopeId, fn); } finally { unregisterRoutingBinding(binding); }
    },
  };
  let session: any;
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = fakeFetch;
  try {
    const s = await openSession({
      home, cwd, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    } as any);
    session = s;
    const asked = await s.ask('please delegate');
    assert.equal(asked.status, 'ok', asked.error);
    assert.equal(sends, 2, 'tool continuation is a second real guarded send');
    assert.equal(governor.snapshot({ limit: 'free' }).limits.free.dailyUsed, 2, 'continuation counted separately');
  } finally { (globalThis as any).fetch = realFetch; await session?.close(); governor.close(); }
});

test('P1 real foreground retry counts each HTTP attempt; interrupted send stays retained', { timeout: 30_000 }, async () => {
  let sends = 0;
  const fakeFetch = async () => {
    sends += 1;
    if (sends === 1) return new Response(JSON.stringify({ error: { message: 'boom', type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json' } });
    return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { models, model } = httpModels();
  const g = mkGov(join(tmp(), 'q.sqlite'), () => t0, { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 10, dailyResetTimezone: 'UTC' } });
  const registry = createRoutingModelsRegistry();
  registry.bindings.push({ decision: decision(), governor: g, requestIdPrefix: 'retry', limit: 'free' } as any);
  const wrapped = wrapModelsWithRouting(models, registry);
  const msg: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { apiKey: 't', fetch: fakeFetch, maxRetries: 2 });
  assert.equal(msg.stopReason, 'stop', 'retry after 500 succeeds');
  assert.equal(sends, 2, 'both HTTP attempts reached the transport');
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 2, 'each attempt counted once');
  // Interrupted send: transport throws after dispatch; the claim is retained
  // and a later retry mints a new claim on top (retained is never freed).
  let calls = 0;
  const throwingFetch = async () => { calls += 1; throw new Error('socket reset'); };
  const failedMsg: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { apiKey: 't', fetch: throwingFetch, maxRetries: 0 });
  assert.equal(failedMsg.stopReason, 'error', 'interrupted send surfaces as a failed message');
  assert.match(failedMsg.errorMessage ?? '', /socket reset|connection|fetch/i);
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 3, 'interrupted send retained');
  const ok: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { apiKey: 't', fetch: fakeFetch, maxRetries: 0 });
  assert.equal(ok.stopReason, 'stop');
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 4, 'retry after interruption adds a new claim; retained is not released');
  g.close();
});

test('P1 interleaved scoped children keep separate ledgers under Promise.all', async () => {
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200 }); };
  const { models, model } = httpModels();
  const gA = mkGov(join(tmp(), 'a.sqlite'), () => t0, { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const gB = mkGov(join(tmp(), 'b.sqlite'), () => t0, { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const registry = createRoutingModelsRegistry();
  registry.bindings.push(
    { decision: decision(), governor: gA, requestIdPrefix: 'A', limit: 'free', scopeId: 'A' } as any,
    { decision: decision(), governor: gB, requestIdPrefix: 'B', limit: 'free', scopeId: 'B' } as any,
  );
  const wrapped = wrapModelsWithRouting(models, registry);
  await Promise.all([
    runWithRoutingScope('A', async () => { await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'a' }] } as any, { apiKey: 't', fetch: fakeFetch }); }),
    runWithRoutingScope('B', async () => { await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'b' }] } as any, { apiKey: 't', fetch: fakeFetch }); }),
  ]);
  assert.equal(sends, 2);
  assert.equal(gA.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1);
  assert.equal(gB.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1);
  gA.close(); gB.close();
});

test('P1 upstream refresh is deduplicated across concurrent callers', async () => {
  let observes = 0;
  const g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'openrouter', account: 'o-main', scope: 'account', rpm: 100, daily: 50, dailyResetTimezone: 'UTC' } },
    now: () => t0,
    quotaSource: { observe: async () => { observes += 1; await new Promise((r) => setTimeout(r, 20)); return { dailyUsed: 55 }; } },
  });
  const [a, b] = await Promise.all([g.refresh('free'), g.refresh('free')]);
  assert.equal(observes, 1, 'concurrent refresh must share one upstream observation',);
  assert.equal(a.limits.free.dailyUsed, 55);
  assert.equal(b.limits.free.dailyUsed, 55);
  g.close();
});

test('P1 runtime cache is per-profile (two profiles do not share a governor)', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, daily: 50 } }
offers: { free-offer: { provider: openrouter, account: o, model: m/free, limit: free } }
routes: { r: { candidates: [{ use: free-offer }] } }
`);
  const mkProfile = (id: string): Profile => ({
    profile: 1, id, tiers: { weak: { provider: 'openrouter', model: 'm/free' }, strong: { provider: 'openrouter', model: 'm/free' }, local: null },
    judge: { provider: 'openrouter', model: 'j' }, routing: { policyPath, statePath: join(d, `${id}.sqlite`) },
  } as Profile);
  const ra = getRoutingRuntime(mkProfile('p-a'));
  const rb = getRoutingRuntime(mkProfile('p-b'));
  assert.notEqual(ra.governor, rb.governor, 'distinct profiles must not share a cached governor open');
  ra.governor.close(); rb.governor.close();
  assert.equal(existsSync(join(d, 'p-a.sqlite')), true);
});

test('P1 real recipe node with.route counts continuations per request', { timeout: 30_000 }, async () => {
  let sends = 0;
  const toolCallBody = sse([{
    id: 'c', object: 'chat.completion.chunk', created: 0, model: 'test-model',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }] }, finish_reason: 'tool_calls' }],
  }]);
  const textBody = sse([chunk({ content: 'recipe answer' }, 'stop')]);
  const fakeFetch = async () => {
    sends += 1;
    return new Response(sends === 1 ? toolCallBody : textBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const home = tmp(); const cwd = tmp();
  const http = httpModels();
  const models = http.models;
  const profile: Profile = {
    profile: 1, id: 'recipe-cont',
    tiers: { weak: { provider: 'test-oai', model: 'test-model' }, strong: { provider: 'test-oai', model: 'test-model' }, local: null },
    judge: { provider: 'test-oai', model: 'test-model' },
  } as Profile;
  await import('../../src/runtime/agent-impl.ts');
  const { get } = await import('../../src/runtime/impls.ts');
  const impl = get('agent.session@1')!;
  const governor = mkGov(join(tmp(), 'q.sqlite'), () => new Date('2026-12-21T12:00:00Z').getTime(),
    { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } });
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = fakeFetch;
  try {
    const out: any = await impl.run({
      state: {}, tier: undefined,
      with: { route: 'worker-route', prompt: 'read and answer' },
      ctx: {
        models, profile, home, cwd,
        routing: {
          resolve: (name: string) => ({
            ok: true,
            decision: {
              status: 'selected', route: name, offer: 'free-offer', provider: 'test-oai', account: 'a1',
              model: 'test-model', thinking: 'off', price: { input: 0.1, output: 0.5 }, priceFactor: 1,
              policyRev: 'rev-recipe', candidateIndex: 0, limit: 'free', reasons: [], warnings: [],
            },
          }),
          runtimeFor: () => ({ governor, policy: {} }),
        },
      },
    } as any);
    assert.equal(out.out, 'recipe answer');
    assert.equal(sends, 2, 'recipe tool continuation is a second guarded send');
    assert.equal(governor.snapshot({ limit: 'free' }).limits.free.dailyUsed, 2, 'both recipe sends counted');
    assert.equal(out.decision.offer, 'free-offer');
    assert.equal(out.cost_source, 'estimated', 'catalog/decision pricing is estimated, never provider-reported without evidence');
    assert.equal(typeof out.cost_estimated, 'number');
  } finally { (globalThis as any).fetch = realFetch; governor.close(); }
});

test('P1 recipe explicit node tier beats with.route (shared precedence)', { timeout: 30_000 }, async () => {
  // Decision comes from the tier route, not with.route: the resolver spy must see tier-route.
  let resolvedRoute = '';
  const home = tmp(); const cwd = tmp();
  const faux = fauxProvider({ models: [{ id: 'weak-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText('tier answer')])]);
  const profile: Profile = {
    profile: 1, id: 'recipe-prio',
    tiers: { weak: { provider: 'faux', model: 'weak-model' }, strong: { provider: 'faux', model: 'weak-model' }, local: null },
    judge: { provider: 'faux', model: 'weak-model' },
    routing: { tierRoutes: { strong: 'tier-route' } },
  } as Profile;
  await import('../../src/runtime/agent-impl.ts');
  const { get } = await import('../../src/runtime/impls.ts');
  const impl = get('agent.session@1')!;
  const governor = mkGov(join(home, 'q2.sqlite'), () => Date.now(), {});
  try {
    const out: any = await impl.run({
      state: {}, tier: 'strong', tierExplicit: true,
      with: { route: 'worker-route', prompt: 'x' },
      ctx: {
        models, profile, home, cwd,
        routing: {
          resolve: (name: string) => {
            resolvedRoute = name;
            return {
              ok: true,
              decision: {
                status: 'selected', route: name, offer: 'tier-offer', provider: 'faux', account: 'a',
                model: 'weak-model', thinking: 'off', priceFactor: 1,
                policyRev: 'rev-tier', candidateIndex: 0, reasons: [], warnings: [],
              },
            };
          },
          runtimeFor: () => ({ governor, policy: {} }),
        },
      },
    } as any);
    assert.equal(resolvedRoute, 'tier-route', 'explicit node tier resolves its tierRoute, not with.route');
    assert.equal(out.decision.route, 'tier-route');
  } finally { governor.close(); }
});

test('P1 background cancel releases an undispatched first lease, keeps a dispatched one', async () => {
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
  const g = mkGov(statePath, () => t0, { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 50, dailyResetTimezone: 'UTC' } });
  g.reserve({ requestId: 'first:cancel-undispatched', limit: 'free' });
  g.reserve({ requestId: 'first:cancel-dispatched', limit: 'free', dispatched: true });
  g.close();
  const runAbort = async (firstRequestId: string) => {
    const input: any = {
      jobId: 'bg-cancel', parentHome: '/tmp', parentSessionId: 's', parentConversationId: 9,
      parentRunId: 'r', callId: 'c', slotKey: 's', itemId: 'a', index: 0, childConversationId: 42,
      prompt: 'x', tier: 'weak', role: 'w', requestedModel: 'x', modelName: '', thinking: 'off', route: 'x',
      decision: decision({ firstRequestId }), policyPath, statePath,
    };
    const runtime: any = {
      taskId: 1,
      snapshot: async (...args: any[]) => {
        if (args.length >= 4) return { childConversationId: 42 };
        return { models: {}, tools: {} };
      },
      conversation: async () => ({ abort: async () => {} }),
      commit: async (fn: any) => fn({ doc: async () => ({}), appendEntry: async () => ({ id: 1 }) }),
    };
    await (BackgroundDelegateTask as any).definition.abort({ input }, runtime, {});
  };
  await runAbort('first:cancel-undispatched');
  await runAbort('first:cancel-dispatched');
  const g2 = mkGov(statePath, () => t0, { free: { provider: 'openrouter', account: 'o', scope: 'account', daily: 50, dailyResetTimezone: 'UTC' } });
  assert.equal(g2.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'cancel freed only the never-dispatched lease');
  g2.close();
});

test('P0-4 replay whose stored route was since deleted is not blocked by current route existence', () => {
  const stored = {
    provider: 'faux', modelId: 'strong-model', thinking: 'high', modelName: 'deleted-route',
    viaRoute: true, decision: decision({ provider: 'faux', model: 'strong-model', limit: undefined, offer: 'strong-offer' }),
  } as any;
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    resolveRoute: () => ({ ok: false, error: '未知 route：deleted-route' }),
    validateRoute: () => '未知 route：deleted-route',
    // Production CLI provides validateRequest (stubbed route check), so
    // preflight never runs fresh planning here.
    validateRequest: () => undefined,
  } as DelegateRuntime;
  const req = { task: 't', id: 'a', role: 'worker', structured: true, route: 'deleted-route' } as DelegateRequest;
  // Preflight never consults current route existence: it stays structural so
  // reserve can read stored bindings first. Fresh planning (below) still fails.
  assert.deepEqual(preflightDelegateRequests([req], rt), []);
  const replayed = planDelegateRequests([req], rt, { reuse: (_r, i) => (i === 0 ? stored : undefined) });
  assert.deepEqual(replayed.errors, []);
  assert.equal(replayed.plans[0]!.ref!.modelId, 'strong-model', 'stored decision reused verbatim despite the deleted route');
  const fresh = planDelegateRequests([req], rt);
  assert.equal(fresh.errors.length, 1, 'fresh use of a missing route still fails closed');
});
