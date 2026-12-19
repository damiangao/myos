// Card 4 profile/adapter tests (offline): precedence, shadowed routes,
// fail-closed configured routes, judge family checks, credential ambiguity.
// Credential availability is injected; no real auth is read.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { validateProfile, familyOf, type Profile } from '../../src/harness/profile.ts';
import { resolveDelegateRoute } from '../../src/harness/delegate.ts';
import {
  resolveRoutingRoute, ambiguousAccounts, judgeFamilyViolations, decisionMeta, estimateCostFromDecision,
} from '../../src/harness/routing.ts';
import { parsePolicy } from '../../src/route-core/policy.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'routing-bind-'));

function profileWith(over: Partial<Profile> = {}): Profile {
  return {
    profile: 1, id: 'test',
    tiers: {
      weak: { provider: 'openrouter', model: 'm/free' },
      strong: { provider: 'nexus', model: 'gpt-astra' },
      local: null,
    },
    judge: { provider: 'nexus', model: 'gpt-judge' },
    models: { opus: { provider: 'nexus', model: 'claude-opus' } },
    roles: { worker: { model: 'weak' } },
    ...over,
  } as Profile;
}

const policyYaml = `
version: 1
accounts:
  o-main: { provider: openrouter }
  d-main: { provider: deepseek }
limits:
  free: { account: o-main, scope: account, type: request-quota, rpm: 20, daily: 50 }
offers:
  free-offer: { provider: openrouter, account: o-main, model: m/free, thinking: max, limit: free, price: { input: 0, output: 0 } }
  ds-offer: { provider: deepseek, account: d-main, model: deepseek-flash, thinking: max, price: { input: 0.3, output: 1.2 } }
  paid-offer: { provider: openrouter, account: o-main, model: m/paid, thinking: max, price: { input: 0.1, output: 0.5 } }
routes:
  worker-route: { candidates: [{ use: free-offer }, { use: ds-offer }, { use: paid-offer }] }
  judge-unsafe: { candidates: [{ use: paid-offer }] }
`;

function routedProfile(policyPath: string, statePath: string, over: Partial<Profile> = {}): Profile {
  return profileWith({
    roles: { worker: { route: 'worker-route' }, shadowed: { model: 'weak', route: 'worker-route' } },
    routing: { policyPath, statePath },
    ...over,
  });
}

function setup(over: Partial<Profile> = {}) {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  writeFileSync(policyPath, policyYaml);
  const statePath = join(d, 'quota.sqlite');
  const p = routedProfile(policyPath, statePath, over);
  return { p, policyPath, statePath };
}

test('validateProfile: route-only role needs no model; model+route warns shadowed-route', () => {
  const p = profileWith({ roles: { r: { route: 'x' }, s: { model: 'weak', route: 'x' } } });
  const problems = validateProfile(p);
  assert.ok(!problems.some((x) => /缺少 model/.test(x.message) && /角色 r/.test(x.message)));
  assert.ok(problems.some((x) => x.code === 'shadowed-route' && x.severity === 'warn'));
  const bad = profileWith({ roles: { r: { route: '  ' } } });
  assert.ok(validateProfile(bad).some((x) => /route/.test(x.message)));
  const badTier = profileWith({ routing: { tierRoutes: { weak: '' } as any } });
  assert.ok(validateProfile(badTier).some((x) => x.code === 'routing'));
});

test('explicit model wins over route with a shadowed-route diagnostic (no resolution)', () => {
  const { p } = setup();
  let resolved = 0;
  const r = resolveDelegateRoute({ role: 'shadowed', model: 'strong' }, {
    profile: p, routingResolve: () => { resolved += 1; return { ok: false, error: 'must not be called', diagnostics: [] }; },
  });
  assert.equal(r.ok, true);
  assert.equal(resolved, 0, 'shadowed route is not resolved');
  if (r.ok) {
    assert.equal(r.modelId, 'gpt-astra');
    assert.ok((r.diagnostics ?? []).some((d) => /shadowed-route/.test(d)));
  }
});

test('route-only role resolves through the injected routing resolver', () => {
  const { p } = setup();
  const r = resolveDelegateRoute({ role: 'worker' }, {
    profile: p,
    routingResolve: (name, thinking) => {
      assert.equal(name, 'worker-route');
      return {
        ok: true, diagnostics: [],
        decision: {
          status: 'selected', route: name, offer: 'ds-offer', provider: 'deepseek', account: 'd-main',
          model: 'deepseek-flash', thinking: 'max', price: { input: 0.3, output: 1.2 }, priceFactor: 0.5,
          policyRev: 'rev', candidateIndex: 1, reasons: [{ kind: 'selected', code: 'selected', message: 'ok' }], warnings: [],
        } as any,
      };
    },
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.viaRoute, true);
    assert.equal(r.modelId, 'deepseek-flash');
    assert.equal(r.decision?.priceFactor, 0.5);
  }
});

test('explicit thinking overrides the routed model default', () => {
  const { p } = setup();
  const r = resolveDelegateRoute({ role: 'worker', thinking: 'low' }, {
    profile: p,
    routingResolve: (_n, thinking) => ({
      ok: true, diagnostics: [],
      decision: {
        status: 'selected', route: 'worker-route', offer: 'free-offer', provider: 'openrouter', account: 'o-main',
        model: 'm/free', thinking: thinking ?? 'max', priceFactor: 1, policyRev: 'rev', candidateIndex: 0,
        reasons: [], warnings: [],
      } as any,
    }),
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.thinking, 'low');
});

test('configured route that is exhausted fails closed with an actionable error', () => {
  const { p } = setup();
  const r = resolveDelegateRoute({ role: 'worker' }, {
    profile: p, routingResolve: () => ({ ok: false, error: 'route worker-route 没有可用候选：free-offer [daily quota exhausted]', diagnostics: [] }),
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /没有可用候选/);
});

test('unconfigured profile keeps legacy concrete behavior (no policy load)', () => {
  const p = profileWith();
  const r = resolveDelegateRoute({ role: 'worker' }, { profile: p });
  assert.equal(r.ok, true);
  if (r.ok) { assert.equal(r.viaRoute, undefined); assert.equal(r.modelId, 'm/free'); }
});

test('adapter: resolveRoutingRoute selects physically and records quota snapshot', () => {
  const { p } = setup();
  const r = resolveRoutingRoute(p, 'worker-route', { credentialAvailable: () => true, now: () => new Date('2026-12-21T12:00:00Z').getTime() });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision?.offer, 'free-offer');
  assert.ok(r.quota?.limits.free);
  assert.equal(r.quota!.limits.free.dailyRemaining, 50);
});

test('adapter: credential unavailability skips to the next candidate', () => {
  const { p } = setup();
  const r = resolveRoutingRoute(p, 'worker-route', { credentialAvailable: (alias) => alias !== 'o-main', now: () => new Date('2026-12-21T12:00:00Z').getTime() });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision?.offer, 'ds-offer', 'openrouter account unavailable, deepseek is next');
});

test('adapter: configured route exhaustion is an error, never a silent fallback', () => {
  const { p } = setup();
  const r = resolveRoutingRoute(p, 'worker-route', { credentialAvailable: () => false, now: () => new Date('2026-12-21T12:00:00Z').getTime() });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /没有可用候选/);
});

test('judge family check expands every candidate of the route', () => {
  const { p } = setup();
  const policy = parsePolicy(policyYaml);
  // judge is gpt (openai family); paid-offer is m/paid (openrouter family) -> safe.
  assert.deepEqual(judgeFamilyViolations(p, policy, 'worker-route'), []);
  // A route whose candidate is a gpt model must be rejected against the gpt judge.
  const y = policyYaml.replace('model: m/paid', 'model: gpt-4o');
  const policy2 = parsePolicy(y);
  const violations = judgeFamilyViolations(p, policy2, 'worker-route');
  assert.equal(violations.length, 1);
  assert.match(violations[0]!, /paid-offer/);
  const r = resolveRoutingRoute(p, 'worker-route', { credentialAvailable: () => true, now: () => Date.now() });
  // p still points at the original policy file; violations use the loaded policy.
  assert.equal(r.ok, true);
});

test('judge/judge_calibrate stay concrete: routing a judge role is not offered', () => {
  const p = profileWith({ roles: { judge: { model: 'opus' } } });
  const r = resolveDelegateRoute({ role: 'judge' }, { profile: p });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.viaRoute, undefined);
});

test('same-provider credential ambiguity is rejected, distinct registrations pass', () => {
  const policy = parsePolicy(`
version: 1
accounts:
  o1: { provider: openrouter }
  o2: { provider: openrouter }
offers:
  a: { provider: openrouter, account: o1, model: m1 }
  b: { provider: openrouter, account: o2, model: m2 }
routes: { r: { candidates: [{ use: a }, { use: b }] } }
`);
  const ambiguous = profileWith();
  assert.equal(ambiguousAccounts(ambiguous, policy).size, 2, 'two aliases, one provider id: ambiguous');
  const disambiguated = profileWith({ routing: { accounts: { o1: 'openrouter-1', o2: 'openrouter-2' } } });
  assert.equal(ambiguousAccounts(disambiguated, policy).size, 0, 'distinct registrations disambiguate');
  // Different providers are never collapsed just because model ids match.
  assert.notEqual(familyOf({ provider: 'openrouter', model: 'x' }), familyOf({ provider: 'deepseek', model: 'x' }));
});

test('decision metadata and estimated cost: missing price is unknown, not zero', () => {
  const meta = decisionMeta({
    status: 'selected', route: 'r', offer: 'o', provider: 'p', account: 'a', model: 'm', thinking: 'max',
    priceFactor: 0.5, policyRev: 'rev', candidateIndex: 0, reasons: [{ kind: 'selected', code: 'selected', message: 'x' }], warnings: [],
  } as any);
  assert.equal(meta.price, undefined);
  assert.equal(estimateCostFromDecision({ input: 1_000_000, output: 0 }, meta), undefined);
  const priced = { ...meta, price: { input: 0.3, output: 1.2 } };
  assert.equal(estimateCostFromDecision({ input: 1_000_000, output: 1_000_000 }, priced), 0.75);
});

test('explicit tier selects its tier route over the role route', () => {
  const { p } = setup({ routing: { policyPath: '', statePath: '', tierRoutes: { weak: 'tier-route' } } as any });
  const seen: string[] = [];
  const r = resolveDelegateRoute({ role: 'worker', tier: 'weak', tierExplicit: true }, {
    profile: p,
    routingResolve: (name) => {
      seen.push(name);
      return { ok: true, diagnostics: [], decision: { status: 'selected', route: name, offer: 'x', provider: 'p', account: 'a', model: 'm', thinking: 'off', priceFactor: 1, policyRev: 'rev', candidateIndex: 0, reasons: [], warnings: [] } as any };
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ['tier-route']);
});
