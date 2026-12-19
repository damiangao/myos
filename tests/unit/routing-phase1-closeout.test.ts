// Phase 1 closeout regressions (offline): scoped to the user-approved
// narrowed acceptance. These cover the real remaining defects only:
// quota reconciliation races, legacy replay identity, lease compensation,
// health identity, cost provenance, explain completeness and fail-closed
// limited background/recovery paths. No cross-crash per-HTTP proof is
// claimed or tested here.
import { test } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteGovernor } from '../../src/route-core/sqlite-governor.ts';
import { resourceKey, type GovernorLimits } from '../../src/route-core/governor.ts';
import { LiveDoc } from '@earendil-works/pi-durable';
import {
  delegateSlotKey, delegateSlotKeyAlternate, DelegateSlotsDoc, planDelegateRequests, preflightDelegateRequests,
  reserveDelegateSlots, resolveDelegateRoute, runBoundDelegateSlot, runDelegate, conversationUsage, type DelegateRequest, type DelegateRuntime,
} from '../../src/harness/delegate.ts';
import { BackgroundDelegateTask, releaseBackgroundFirstLease } from '../../src/harness/background.ts';
import {
  explainRoutingRoute, formatRouteExplain, providerReportedCost, estimateCostFromDecision,
  resolveRoutingRoute, type RoutingDecisionMeta,
} from '../../src/harness/routing.ts';
import type { Profile } from '../../src/harness/profile.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'routing-closeout-'));
const t0 = new Date('2026-12-21T12:00:00Z').getTime();
const dayMs = 24 * 3600_000;

function gov(path: string, now: () => number, limits: GovernorLimits, extra: object = {}) {
  return new SqliteGovernor({ dbPath: path, limits, now, ...extra });
}
const freeLimits = (daily = 50): GovernorLimits => ({
  free: { provider: 'openrouter', account: 'o-main', scope: 'account', rpm: 100, daily, dailyResetTimezone: 'UTC' },
});

// ---------- A2: quota reconciliation ----------

test('A2 refresh race: a claim dispatched during the probe stays unreflected', async () => {
  let g: SqliteGovernor | undefined;
  g = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: freeLimits(50),
    now: () => t0,
    quotaSource: {
      observe: async () => {
        // Dispatch A while the (stale) observation is in flight.
        g!.reserve({ requestId: 'A', limit: 'free', dispatched: true });
        return { dailyUsed: 49 };
      },
    },
  });
  await g.refresh('free');
  // Baseline 49 + A (dispatched after the captured boundary) = 50: B denied.
  const denied = g.reserve({ requestId: 'B', limit: 'free', dispatched: true });
  assert.equal(denied.granted, false, 'B must not be granted on top of a stale baseline that hides A');
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 50);
  g.close();
});

test('A2 partial observation does not resurrect an expired limit override', () => {
  let now = t0;
  const g = gov(join(tmp(), 'q.sqlite'), () => now, freeLimits(50));
  g.reconcileUpstream({ limit: 'free', dailyLimit: 1000, dailyUsed: 0 });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyLimit, 1000);
  now += dayMs; // next day: the override belongs to the previous observation day
  g.reconcileUpstream({ limit: 'free', dailyUsed: 10 }); // usage-only, no limit
  const snap = g.snapshot({ limit: 'free' }).limits.free;
  assert.equal(snap.dailyLimit, 50, 'expired 1000 override must fall back to the configured 50');
  assert.equal(snap.dailyUsed, 10);
  g.close();
});

test('A2 remaining-only observation (including zero) normalizes against the applicable limit', () => {
  const g = gov(join(tmp(), 'q.sqlite'), () => t0, freeLimits(50));
  g.reconcileUpstream({ limit: 'free', dailyRemaining: 10 });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 40, 'remaining 10 of 50 means used 40');
  g.reconcileUpstream({ limit: 'free', dailyRemaining: 0 });
  const snap = g.snapshot({ limit: 'free' }).limits.free;
  assert.equal(snap.dailyUsed, 50, 'remaining 0 means exhausted, not ignored');
  assert.equal(g.reserve({ requestId: 'x', limit: 'free' }).granted, false);
  g.close();
});

// ---------- A3: replay compatibility ----------

function legacySlotKey(parentRequestId: string, callId: string, req: DelegateRequest, index: number): string {
  const background = req.background === true ? true : null;
  const payload = [req.task, req.tier ?? null, req.tierExplicit ?? null, req.role ?? null, req.id ?? null, req.deliverables ?? null, req.forbidden ?? null, req.model ?? null, req.thinking ?? null, background];
  return `delegate:${parentRequestId}:${callId}:${index}:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`;
}

function legacyFingerprint(req: DelegateRequest, ref: { provider: string; modelId: string; thinking?: string }): string {
  return createHash('sha256').update(JSON.stringify({
    task: req.task,
    tier: req.tier ?? null,
    tierExplicit: (req as any).tierExplicit ?? null,
    role: req.role ?? null,
    id: req.id ?? null,
    deliverables: (req as any).deliverables ?? null,
    forbidden: (req as any).forbidden ?? null,
    model: req.model ?? null,
    thinking: req.thinking ?? null,
    requestedRoute: req.route ?? null,
    background: req.background === true,
    route: `${ref.provider}/${ref.modelId}@${ref.thinking ?? 'off'}`,
  })).digest('hex');
}

test('A3 routeless slot identity keeps its legacy form while fingerprint is a new digest with legacy fallback; explicit route changes identity', () => {
  const req = { task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest;
  assert.equal(delegateSlotKey('p', 'c', req, 0), legacySlotKey('p', 'c', req, 0), 'no-route identity is unchanged');
  const alternate = delegateSlotKeyAlternate('p', 'c', req, 0);
  assert.ok(alternate && alternate !== delegateSlotKey('p', 'c', req, 0), 'interim identity is a distinct fallback');
  const routedA = { ...req, route: 'route-a' } as DelegateRequest;
  const routedB = { ...req, route: 'route-b' } as DelegateRequest;
  assert.notEqual(delegateSlotKey('p', 'c', routedA, 0), delegateSlotKey('p', 'c', routedB, 0), 'explicit route change derives a new slot');
  assert.notEqual(delegateSlotKey('p', 'c', routedA, 0), delegateSlotKey('p', 'c', req, 0), 'adding a route never reuses a routeless binding');
  assert.equal(delegateSlotKeyAlternate('p', 'c', routedA, 0), undefined, 'no fallback for explicit routes');
  // Fingerprint (not just the slot key): the routeless planned slot uses a
  // new digest, not the legacy digest byte-for-byte; a stored legacy
  // fingerprint still verifies via the legacy fallback (proved in the
  // stored-binding lookup test below), and a requested route is part of
  // the digest even when both routes resolve to the same physical model.
  const rtAny: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    resolveRoute: () => ({ ok: true, provider: 'p', modelId: 'm', thinking: 'off', modelName: 'weak' }),
  } as DelegateRuntime;
  const plannedRouteless = planDelegateRequests([req], rtAny);
  const ref = plannedRouteless.plans[0]!.ref!;
  // The routeless slot key is byte-identical to the legacy form (above),
  // while the routeless fingerprint omits the requestedRoute field and so
  // is a different digest; a stored legacy fingerprint still verifies via
  // the legacy fallback (proved in the stored-binding lookup test below).
  assert.notEqual(plannedRouteless.plans[0]!.fingerprint, legacyFingerprint(req, ref), 'routeless fingerprint omits requestedRoute (legacy bindings verify via fallback)');
  const plannedRouted = planDelegateRequests([routedA], rtAny);
  assert.notEqual(plannedRouted.plans[0]!.fingerprint, plannedRouteless.plans[0]!.fingerprint, 'route is part of the fingerprint even with the same physical model');
});

test('A3 stored-binding lookup finds a binding written under the alternate key and verifies its fingerprint', async () => {
  const req = { task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest;
  const rtStatic: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    resolveRoute: () => ({ ok: true, provider: 'p', modelId: 'm', thinking: 'off', modelName: 'weak' }),
  } as DelegateRuntime;
  const planned = planDelegateRequests([req], rtStatic);
  const planSeed = planned.plans[0]!;
  const parentRequestId = 'run-1';
  const callId = 'call-1';
  const primary = delegateSlotKey(parentRequestId, callId, req, 0);
  const alternate = delegateSlotKeyAlternate(parentRequestId, callId, req, 0)!;
  assert.notEqual(primary, alternate);
  // Stored under the LEGACY fingerprint (with requestedRoute:null): the
  // reserve path must still verify it through the legacy fallback, proving
  // old fingerprints survive the current digest format.
  const binding = {
    childConversationId: 42, route: planSeed.routeLabel, fingerprint: legacyFingerprint(req, planSeed.ref!),
    provider: 'p', model: 'm', thinking: 'off', structured: true, index: 0,
  };
  const backing = { used: 1, slots: { [alternate]: 42 }, bindings: { [alternate]: binding } };
  const tx: any = {
    doc: async (family: any) => {
      if (family === DelegateSlotsDoc) return JSON.parse(JSON.stringify(backing));
      if (family === LiveDoc) return { run: { inputs: [11] } };
      return {};
    },
    submission: async () => ({ requestId: parentRequestId }),
    createConversation: async () => { throw new Error('must not create: the stored binding must be reused'); },
  };
  const api: any = { conversationId: 9, callId, taskId: 5, commit: async (fn: any) => fn(tx) };
  const reserved = await reserveDelegateSlots({ api, requests: [req], rt: rtStatic, context: {} });
  assert.equal(reserved.kind, 'ready', 'stored binding under the alternate key is found and reused');
  if (reserved.kind === 'ready') {
    assert.equal(reserved.plans[0]!.slotKey, alternate, 'lookup resolves to the alternate slot key');
    assert.equal(reserved.plans[0]!.childConversationId, 42);
  }
});

test('A3 routed roles keep roleDef.prompt', () => {
  const profile = {
    profile: 1, id: 'p',
    tiers: { weak: { provider: 'p', model: 'm' }, strong: { provider: 'p', model: 'm2' }, local: null },
    judge: { provider: 'p', model: 'j' },
    roles: { worker: { route: 'r1', prompt: '  custom role instructions  ' } },
  } as Profile;
  const resolved = resolveDelegateRoute({ role: 'worker' }, {
    profile,
    routingResolve: (name: string) => ({
      ok: true, diagnostics: [],
      decision: { status: 'selected', route: name, offer: 'o', provider: 'p', account: 'a', model: 'm', thinking: 'off', priceFactor: 1, policyRev: 'rev', candidateIndex: 0, reasons: [], warnings: [] } as any,
    }),
  });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  if (resolved.ok) assert.equal(resolved.prompt, 'custom role instructions', 'routed resolution preserves the role prompt');
});

test('A3 preflight stays pure: leases claimed by planning are released', () => {
  const released: string[] = [];
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    resolveRoute: () => ({
      ok: true, provider: 'p', modelId: 'm', thinking: 'off', modelName: 'r1', viaRoute: true,
      decision: { firstRequestId: 'first:preflight' } as RoutingDecisionMeta,
    }),
    releaseRoutingLease: (d) => { if (d?.firstRequestId) released.push(d.firstRequestId); },
  } as DelegateRuntime;
  const errors = preflightDelegateRequests([{ task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest], rt);
  assert.deepEqual(errors, []);
  assert.deepEqual(released, ['first:preflight'], 'the preflight-claimed lease is compensated, leaving no net claim');
});

// ---------- A1/A4: fail-closed and lease compensation on delegate paths ----------

function fakeChildHarness(settled: any, counter?: { submits: number }) {
  const conv: any = {
    id: 7,
    submit: async () => {
      if (counter) counter.submits += 1;
      return { wait: async () => settled };
    },
    abort: async () => {},
  };
  return {
    harness: {
      createConversation: async () => conv,
      snapshot: async () => undefined,
      commit: async () => undefined,
    } as any,
    conv,
  };
}

function limitedRt(governor: SqliteGovernor, opts: { withHook?: boolean } = {}): DelegateRuntime {
  const decision = {
    route: 'r1', offer: 'o', provider: 'p', account: 'a', model: 'm', thinking: 'off',
    priceFactor: 1, policyRev: 'rev', limit: 'free', firstRequestId: 'first:1', reasons: [],
  } as RoutingDecisionMeta;
  return {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    resolveRoute: () => ({ ok: true, provider: 'p', modelId: 'm', thinking: 'off', modelName: 'r1', viaRoute: true, decision }),
    releaseRoutingLease: (d) => { if (d?.firstRequestId) governor.settle(`res-${d.firstRequestId}`, { status: 'unsent' }); },
    ...(opts.withHook === false ? {} : { withRoutingDecision: async (_d: any, fn: any) => fn() }),
  } as DelegateRuntime;
}

test('A1 limited decision without an enforcement hook fails closed with zero submits', async () => {
  const governor = gov(join(tmp(), 'q.sqlite'), () => t0, freeLimits(10));
  governor.reserve({ requestId: 'first:1', limit: 'free' });
  const counter = { submits: 0 };
  const { harness } = fakeChildHarness({ status: 'done', answer: 1 }, counter);
  const out = await runDelegate({ task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest, limitedRt(governor, { withHook: false }), { harness, context: {} });
  assert.equal(out.status, 'failed');
  assert.equal(counter.submits, 0, 'no child turn is submitted without a guard');
  governor.close();
});

test('A4 non-throwing failed child result releases an undispatched first lease', async () => {
  const governor = gov(join(tmp(), 'q.sqlite'), () => t0, freeLimits(10));
  governor.reserve({ requestId: 'first:1', limit: 'free' });
  const { harness } = fakeChildHarness({ status: 'failed', detail: 'boom' });
  const out = await runDelegate({ task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest, limitedRt(governor), { harness, context: {} });
  assert.equal(out.status, 'failed');
  assert.equal(governor.snapshot({ limit: 'free' }).limits.free.dailyUsed, 0, 'undispatched lease is compensated on a failed result');
  governor.close();
});

test('A4 dispatched first lease is never freed by failure compensation', async () => {
  const governor = gov(join(tmp(), 'q.sqlite'), () => t0, freeLimits(10));
  governor.reserve({ requestId: 'first:1', limit: 'free', dispatched: true });
  const { harness } = fakeChildHarness({ status: 'failed', detail: 'boom' });
  const out = await runDelegate({ task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest, limitedRt(governor), { harness, context: {} });
  assert.equal(out.status, 'failed');
  assert.equal(governor.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'a dispatched claim stays counted');
  governor.close();
});

// ---------- A1: background finalize recovery refusal ----------

test('A1 background finalize refuses a persisted limited job terminally with zero sends', async () => {
  const terminals: any[] = [];
  const runtime: any = {
    taskId: 3,
    snapshot: async (...args: any[]) => (args.length >= 4 ? { childConversationId: 42 } : undefined),
    conversation: async () => { throw new Error('must not open the child conversation'); },
    readSignal: async () => { throw new Error('must not read the settled signal'); },
    commit: async (fn: any) => fn({
      doc: async () => ({}),
      appendEntry: async () => ({ id: 1 }),
    }),
  };
  const input: any = {
    jobId: 'bg-limited', parentHome: '/tmp', parentSessionId: 's', parentConversationId: 9,
    parentRunId: 'r', callId: 'c', slotKey: 's', itemId: 'a', index: 0, childConversationId: 42,
    prompt: 'x', tier: 'weak', role: 'w', requestedModel: 'x', modelName: '', thinking: 'off', route: 'x',
    decision: { limit: 'free' },
  };
  const origCommit = runtime.commit;
  runtime.commit = async (fn: any, ctx: any) => {
    const out = await origCommit(fn, ctx);
    if (out?.outcome?.result) terminals.push(out.outcome.result);
    return out;
  };
  await (BackgroundDelegateTask as any).definition.phases.finalize({ input }, runtime, {});
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].status, 'failed');
  assert.match(terminals[0].error ?? '', /有限额/);
  // The terminal commit also compensates an undispatched lease path (no-op here).
  assert.equal(releaseBackgroundFirstLease({ decision: {} } as any), undefined);
});

// ---------- A6: health resource identity ----------

test('A6 key-scoped health cooling skips the offer in production resolution and explain agrees', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  const statePath = join(d, 'q.sqlite');
  writeFileSync(policyPath, `
version: 1
accounts: { k: { provider: openrouter } }
limits: { keyed: { account: k, scope: key, type: request-quota, daily: 50 } }
offers:
  free-offer: { provider: openrouter, account: k, model: m/free, limit: keyed, transport: openai-completions, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: k, model: m/paid, price: { input: 0.1, output: 0.5 } }
routes: { r: { candidates: [{ use: free-offer }, { use: paid-offer }] } }
`);
  const profile = {
    profile: 1, id: 'health-test',
    tiers: { weak: { provider: 'openrouter', model: 'm/paid' }, strong: { provider: 'openrouter', model: 'm/paid' }, local: null },
    judge: { provider: 'openrouter', model: 'j' },
    roles: { worker: { route: 'r' } },
    routing: { policyPath, statePath },
  } as Profile;
  const limits: GovernorLimits = { keyed: { provider: 'openrouter', account: 'k', scope: 'key', daily: 50, dailyResetTimezone: 'UTC' } };
  const g = gov(statePath, () => t0, limits);
  g.recordHealth(resourceKey(limits.keyed!, 'keyed'), { cooldownMs: 60_000, status: 'cooling', reason: '5xx' });
  g.close();
  const models: any = { getModel: () => ({ api: 'openai-completions' }) };
  const resolved = resolveRoutingRoute(profile, 'r', { models, credentialAvailable: () => true, now: () => t0 });
  assert.equal(resolved.ok, true, resolved.error);
  assert.equal(resolved.decision?.offer, 'paid-offer', 'cooling key-scoped offer is skipped, not selected');
  const explained = explainRoutingRoute(profile, 'r', { at: new Date(t0) });
  // Explain itself must select the paid offer (not merely mention it as
  // skipped): the structured candidates mark paid selected and free
  // skipped, and the formatted output marks paid-offer as the selection.
  assert.equal(explained.result.decision?.offer, 'paid-offer', 'explain selects the paid offer');
  assert.equal(explained.candidates?.find((c) => c.offer === 'paid-offer')?.status, 'selected');
  assert.equal(explained.candidates?.find((c) => c.offer === 'free-offer')?.status, 'skipped');
  const text = formatRouteExplain({ route: 'r', result: explained.result, policy: explained.policy, candidates: explained.candidates, health: explained.health });
  assert.match(text, /free-offer/);
  assert.match(text, /选中 paid-offer/, 'formatted explain shows the paid offer as selected');
  assert.match(text, /✓|选中|skipped|健康|cooling/i);
});

// ---------- A7: cost provenance ----------

test('A7 provider-reported zero stays provider evidence; mixed aggregate keeps both portions', async () => {
  const usageFor = async (state: any) => conversationUsage({ snapshot: async () => state } as any, 1);
  const zero = await usageFor({ models: { m: { input: 10, output: 10, totalTokens: 20, cost: { total: 0, totalFromProvider: true } } }, tools: {} });
  assert.equal(providerReportedCost(zero), 0, 'an explicitly reported $0 is provider-reported');
  assert.equal(zero?.cost?.total, 0);
  const mixed = await usageFor({
    models: { m: { input: 10, output: 10, totalTokens: 20, cost: { total: 0.07, totalFromProvider: true } } },
    tools: { t: { input: 10, output: 10, totalTokens: 20, cost: { total: 0.05 } } },
  });
  assert.ok(Math.abs((mixed?.cost?.total ?? -1) - 0.12) < 1e-9, 'the full aggregate is preserved');
  assert.equal(mixed?.cost?.providerTotal, 0.07);
  assert.ok(Math.abs((mixed?.cost?.estimatedTotal ?? -1) - 0.05) < 1e-9);
  assert.equal(providerReportedCost(mixed), undefined, 'the mixed total is not wholly provider-reported');
  // Decision estimate applies the factor exactly once.
  const meta = { route: 'r', offer: 'o', provider: 'p', account: 'a', model: 'm', thinking: 'off', price: { input: 1, output: 1 }, priceFactor: 0.5, policyRev: 'rev', reasons: [] } as RoutingDecisionMeta;
  assert.equal(estimateCostFromDecision({ input: 1_000_000, output: 0 }, meta), 0.5, 'factor applied once');
  assert.equal(estimateCostFromDecision({ input: 10, output: 10 }, { ...meta, price: { input: 1 } }), undefined, 'missing price for used tokens is unknown, not zero');
});

// ---------- A8: explain completeness and read-only behavior ----------

test('A8 explain shows candidates, quota, cooldown, reset and health without writing the ledger', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  const statePath = join(d, 'q.sqlite');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
limits: { free: { account: o, scope: account, type: request-quota, rpm: 20, daily: 50 } }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: o, model: m/paid, price: { input: 0.10, output: 0.50 } }
routes: { worker-route: { candidates: [{ use: free-offer }, { use: paid-offer }] } }
`);
  const profile = {
    profile: 1, id: 'explain-full',
    tiers: { weak: { provider: 'openrouter', model: 'm/paid' }, strong: { provider: 'openrouter', model: 'm/paid' }, local: null },
    judge: { provider: 'openrouter', model: 'j' },
    roles: { worker: { route: 'worker-route' } },
    routing: { policyPath, statePath },
  } as Profile;
  const explainLimits: GovernorLimits = { free: { provider: 'openrouter', account: 'o', scope: 'account', rpm: 20, daily: 50, dailyResetTimezone: 'UTC' } };
  const g = gov(statePath, () => t0, explainLimits);
  g.reserve({ requestId: 'r1', limit: 'free', dispatched: true });
  g.quarantine('free', t0 + 30_000, '429');
  g.recordHealth(resourceKey(explainLimits.free!, 'free'), { cooldownMs: 10_000, status: 'cooling', reason: '5xx' });
  g.close();
  const before = readFileSync(statePath);
  const explained = explainRoutingRoute(profile, 'worker-route', { at: new Date(t0) });
  const text = formatRouteExplain({ route: 'worker-route', result: explained.result, policy: explained.policy, candidates: explained.candidates, health: explained.health, at: new Date(t0) });
  assert.match(text, /free-offer/);
  assert.match(text, /paid-offer/);
  assert.match(text, /候选/);
  assert.match(text, /daily 1\/50/);
  assert.match(text, /reset/);
  assert.match(text, /健康|cooling/);
  assert.match(text, /未检查/);
  assert.ok(readFileSync(statePath).equals(before), 'explain does not modify the ledger bytes');
  assert.equal(existsSync(statePath), true);
});

test('A8 malformed policy in explain fails with a path diagnostic, not a raw TypeError', () => {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, 'version: 1\naccounts: { o: { provider: openrouter } }\noffers: { bad: { provider: openrouter, account: o, model: m, discounts: [{}] } }\nroutes: { r: { candidates: [{ use: bad }] } }\n');
  const profile = {
    profile: 1, id: 'explain-bad',
    tiers: { weak: { provider: 'p', model: 'm' }, strong: { provider: 'p', model: 'm' }, local: null },
    judge: { provider: 'p', model: 'j' },
    roles: { worker: { route: 'r' } },
    routing: { policyPath, statePath: join(d, 'q.sqlite') },
  } as Profile;
  const explained = explainRoutingRoute(profile, 'r');
  assert.equal(explained.result.ok, false);
  assert.match(explained.result.error ?? '', /offers\.bad\.discounts/);
  assert.doesNotMatch(explained.result.error ?? '', /TypeError/);
});

// ---------- P1-1: limit-only observation must not absorb counted sends ----------

test('P1 limit-only upstream observation keeps the previous usage boundary', () => {
  const g = gov(join(tmp(), 'q.sqlite'), () => t0, freeLimits(50));
  g.reconcileUpstream({ limit: 'free', dailyUsed: 49, dailyLimit: 50 });
  assert.equal(g.reserve({ requestId: 'A', limit: 'free', dispatched: true }).granted, true);
  // Partial observation: limit only, no usage/remaining. It must update the
  // limit without advancing the usage boundary over the counted send A.
  g.reconcileUpstream({ limit: 'free', dailyLimit: 50 });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 50, 'A stays on top of the 49 baseline');
  assert.equal(g.reserve({ requestId: 'B', limit: 'free', dispatched: true }).granted, false, 'B must not be admitted by a limit-only observation hiding A');
  g.close();
});

// ---------- P1-2 / A7: actual delegate outcome cost (not only the helper) ----------

function costDecision(over: Partial<RoutingDecisionMeta> = {}): RoutingDecisionMeta {
  return {
    route: 'r1', offer: 'o', provider: 'p', account: 'a', model: 'm', thinking: 'off',
    price: { input: 0.3, output: 1.2 }, priceFactor: 0.5, policyRev: 'rev', reasons: [], ...over,
  } as RoutingDecisionMeta;
}

async function costOutcome(decision: RoutingDecisionMeta, usageState: any) {
  const conv: any = {
    id: 55,
    submit: async () => ({ wait: async () => ({ status: 'done', answer: 9 }) }),
    abort: async () => {},
    commit: async (fn: any) => fn({
      entry: async () => ({ model: [{ provider: 'p', model: 'm', stopReason: 'stop', content: [{ type: 'text', text: 'answer' }], usage: { input: 1, output: 1 } }] }),
    }),
  };
  const harness: any = {
    createConversation: async () => conv,
    snapshot: async () => usageState,
    commit: async () => undefined,
  };
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    resolveRoute: () => ({ ok: true, provider: 'p', modelId: 'm', thinking: 'off', modelName: 'r1', viaRoute: true, decision }),
    ...(decision.limit ? { withRoutingDecision: async (_d: any, fn: any) => fn() } : {}),
  } as DelegateRuntime;
  return runDelegate({ task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest, rt, { harness, context: {} });
}

test('P1 delegate outcome applies decision pricing once instead of the catalog total', async () => {
  // Catalog total 1.5 for 1M/1M tokens, but the routed offer prices the same
  // usage at (0.3+1.2)*0.5 = 0.75. The outcome must report the decision
  // estimate (with the factor), not the undiscounted catalog total.
  const out = await costOutcome(costDecision(), {
    models: { m: { input: 1_000_000, output: 1_000_000, totalTokens: 2_000_000, cost: { total: 1.5 } } }, tools: {},
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.cost, 0.75, 'delegate outcome cost is the decision estimate with factor applied once');
  assert.equal(out.cost_source, 'estimated');
  assert.equal(out.cost_estimated, 0.75, 'the decision estimate is surfaced as cost_estimated');
});

test('P1 delegate outcome does not let a catalog zero mask a missing offer price', async () => {
  // Output price missing while output tokens were used: the decision
  // estimate is unknown, so a catalog 0 must not turn it into a known zero.
  const out = await costOutcome(costDecision({ price: { input: 1 } }), {
    models: { m: { input: 10, output: 10, totalTokens: 20, cost: { total: 0 } } }, tools: {},
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.cost, undefined, 'missing price stays unknown even when the catalog total is 0');
  assert.equal(out.cost_source, 'unknown');
  assert.equal(out.cost_estimated, undefined);
});

test('P1 delegate outcome reprices estimated model usage and keeps estimated tool usage separate', async () => {
  // Model bucket: 1M/1M catalog 1.5 (estimated), tool bucket: 1M input
  // catalog 0.05 (estimated). The routed model reprices to 0.75 while the
  // tool keeps its own 0.05: merging the buckets would price the tool
  // tokens at decision rates and report 0.90 instead of 0.80.
  const out = await costOutcome(costDecision(), {
    models: { m: { input: 1_000_000, output: 1_000_000, totalTokens: 2_000_000, cost: { total: 1.5 } } },
    tools: { t: { input: 1_000_000, output: 0, totalTokens: 1_000_000, cost: { total: 0.05 } } },
  });
  assert.equal(out.status, 'ok');
  assert.ok(Math.abs((out.cost ?? -1) - 0.8) < 1e-9, 'cost is the repriced model 0.75 plus the tool estimate 0.05');
  assert.equal(out.cost_source, 'estimated');
  assert.ok(Math.abs((out.cost_estimated ?? -1) - 0.8) < 1e-9, 'both portions are estimated');
  assert.equal((out.usage as any)?.toolUsage?.cost?.total, 0.05, 'the tool bucket keeps its own provenance in the usage');
});

test('P1 delegate outcome reprices estimated model usage beside provider-reported tool usage', async () => {
  // Provider-reported tool 0.05 plus estimated model usage: the model
  // bucket reprices to 0.75 (the undiscounted catalog 1.5 must not
  // survive through the mixed-aggregate path), and the provider tool
  // portion stays provider evidence inside the estimated total.
  const out = await costOutcome(costDecision(), {
    models: { m: { input: 1_000_000, output: 1_000_000, totalTokens: 2_000_000, cost: { total: 1.5 } } },
    tools: { t: { input: 1_000_000, output: 0, totalTokens: 1_000_000, cost: { total: 0.05, totalFromProvider: true } } },
  });
  assert.equal(out.status, 'ok');
  assert.ok(Math.abs((out.cost ?? -1) - 0.8) < 1e-9, 'cost is the repriced model 0.75 plus the provider tool 0.05');
  assert.equal(out.cost_source, 'estimated', 'a total containing an estimated model portion is not labeled provider');
  assert.ok(Math.abs((out.cost_estimated ?? -1) - 0.75) < 1e-9, 'only the repriced model portion is estimated');
  assert.equal((out.usage as any)?.cost?.providerTotal, 0.05, 'the provider tool portion stays in the usage components');
});

test('P1 delegate outcome preserves provider evidence and mixed components', async () => {
  const provider = await costOutcome(costDecision(), {
    models: { m: { input: 1_000_000, output: 1_000_000, totalTokens: 2_000_000, cost: { total: 2, totalFromProvider: true } } }, tools: {},
  });
  assert.equal(provider.cost, 2, 'provider-reported total wins over the decision estimate');
  assert.equal(provider.cost_source, 'provider');
  assert.equal(provider.cost_estimated, undefined, 'an all-provider total has no estimated portion');
  const mixed = await costOutcome(costDecision(), {
    models: { m: { input: 10, output: 10, totalTokens: 20, cost: { total: 0.07, totalFromProvider: true } } },
    tools: { t: { input: 10, output: 10, totalTokens: 20, cost: { total: 0.05 } } },
  });
  assert.ok(Math.abs((mixed.cost ?? -1) - 0.12) < 1e-9, 'mixed total is the provider plus estimated aggregate');
  assert.equal(mixed.cost_source, 'estimated', 'a mixed aggregate is never labeled provider-reported');
  assert.equal(mixed.cost_estimated, 0.05, 'the estimated portion stays identifiable');
  assert.equal((mixed.usage as any)?.cost?.providerTotal, 0.07, 'the provider portion stays in the usage components');
});

// ---------- P1-3: interrupted limited foreground submission is refused ----------

function boundSlotHarness(existing: any, settled: any) {
  const counters = { submits: 0, waits: 0, aborts: 0 };
  const conv: any = {
    id: 77,
    agent: async () => ({ model: { provider: 'p', modelId: 'm' }, thinkingLevel: 'off' }),
    submit: async () => { counters.submits += 1; return { wait: async () => settled }; },
    abort: async () => { counters.aborts += 1; },
    commit: async (fn: any) => fn({
      entry: async () => ({ model: [{ provider: 'p', model: 'm', stopReason: 'stop', content: [{ type: 'text', text: 'done answer' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] }),
    }),
  };
  const harness: any = {
    conversation: async () => conv,
    commit: async (fn: any) => fn({ submissionByRequest: async () => existing }),
    submission: async () => ({ wait: async () => { counters.waits += 1; return settled; } }),
    snapshot: async () => undefined,
  };
  return { harness, counters };
}

function boundSlotPlan(limit?: string) {
  const decision = costDecision({ ...(limit ? { limit } : {}) });
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp', resolveTier: () => undefined,
    resolveRoute: () => ({ ok: true, provider: 'p', modelId: 'm', thinking: 'off', modelName: 'r1', viaRoute: true, decision }),
    withRoutingDecision: async (_d: any, fn: any) => fn(),
    releaseRoutingLease: () => {},
  } as DelegateRuntime;
  const planned = planDelegateRequests([{ task: 't', id: 'a', role: 'worker', structured: true } as DelegateRequest], rt);
  const plan: any = { ...planned.plans[0], slotKey: 'delegate:parent:call:0:slot' };
  return { rt, plan };
}

async function runBound(limit: string | undefined, existing: any, settled: any) {
  const { harness, counters } = boundSlotHarness(existing, settled);
  const { rt, plan } = boundSlotPlan(limit);
  const out = await runBoundDelegateSlot({
    harness, rt, plan, slotKey: plan.slotKey, childConversationId: 77,
    parent: { sessionId: 'parent-1', conversationId: 7 }, context: {} as any,
  });
  return { out, counters };
}

test('P1 interrupted limited foreground submission is refused with zero new sends', async () => {
  for (const status of ['queued', 'placed']) {
    const { out, counters } = await runBound('free', { id: 7, status }, { status: 'done', answer: 3 });
    assert.equal(out.status, 'failed', `${status} limited work is refused, not resumed`);
    assert.match(out.error ?? '', /有限额/);
    assert.match(out.error ?? '', /拒绝|未发送/);
    assert.equal(counters.submits, 0, 'no new child turn is submitted');
    assert.equal(counters.waits, 0, 'the existing submission is not waited/resumed');
    assert.ok(counters.aborts >= 1, 'the child conversation is aborted so the scheduler does not run it later');
  }
});

test('P1 completed limited foreground replay is retained; unlimited and settled-terminal paths are unchanged', async () => {
  const done = await runBound('free', { id: 7, status: 'done' }, { status: 'done', answer: 3 });
  assert.equal(done.out.status, 'ok', 'a completed limited replay still returns its answer');
  assert.equal(done.out.text, 'done answer');
  assert.equal(done.counters.submits, 0);
  assert.equal(done.counters.waits, 1, 'a settled submission is waited on (it returns immediately)');
  const unanswered = await runBound('free', { id: 7, status: 'unanswered' }, { status: 'unanswered', reason: 'aborted' });
  assert.equal(unanswered.out.status, 'failed', 'a settled unanswered submission stays a terminal failure');
  assert.equal(unanswered.counters.waits, 1, 'settled-terminal is waited on without new sends');
  assert.equal(unanswered.counters.submits, 0);
  const unlimited = await runBound(undefined, { id: 7, status: 'queued' }, { status: 'done', answer: 3 });
  assert.equal(unlimited.out.status, 'ok', 'unlimited incomplete work still resumes as before');
  assert.equal(unlimited.counters.waits, 1);
});
