/**
 * Fixed physical role bindings (offline, faux provider): a role configured
 * with an explicit physical provider/model is shielded from the implicit
 * tier peak/valley route, fails closed when unavailable instead of quietly
 * falling back to weak on the legacy shorthand path, and is explained
 * accurately by the shared diagnostics helpers. Ordinary non-physical
 * roles, explicit overrides, judge and replay behavior stay unchanged.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import {
  planDelegateRequests, preflightDelegateRequests, resolveDelegateRoute, type DelegateRuntime,
} from '../../src/harness/delegate.ts';
import { isPhysicalModelName, loadProfile, type Profile } from '../../src/harness/profile.ts';
import {
  explainRoutingRoute, fixedRoleBindings, formatFixedRoleExplain, formatRouteExplain, hasNamedPolicyBinding, resolveNamedExplain, routeBindingLabels, selectRoutePriority,
} from '../../src/harness/routing.ts';
import { createProductionDelegateRuntime, handleRoutesCommand } from '../../src/cli.ts';
import * as routingMod from '../../src/harness/routing.ts';
import * as delegateMod from '../../src/harness/delegate.ts';
import { parsePolicy } from '../../src/route-core/policy.ts';

function loadDefaultProfile(): Profile {
  return loadProfile(new URL('../../profiles/default.yaml', import.meta.url).pathname);
}

function fauxModels(ids: string[]) {
  const faux = fauxProvider({ models: ids.map((id) => ({ id, reasoning: true })) });
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

function decisionFor(route: string, model: string, provider = 'p') {
  return {
    status: 'selected', route, offer: 'o', provider, account: 'a', model,
    thinking: 'off', priceFactor: 1, policyRev: 'rev', candidateIndex: 0,
    reasons: [], warnings: [],
  } as any;
}

function shieldedProfile(): Profile {
  return {
    profile: 1, id: 'shielded',
    tiers: {
      weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
      strong: { provider: 'faux', model: 'strong-model', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high'] },
      local: null,
    },
    judge: { provider: 'faux', model: 'judge-model' },
    roles: {
      reviewer: { model: 'faux/strong-model', thinking: 'high' },
      worker: { model: 'weak' },
    },
    routing: { tierRoutes: { weak: 'worker-route' } },
  } as Profile;
}

test('physical role model shields the implicit tier route; ordinary role does not', () => {
  const profile = shieldedProfile();
  let routed = 0;
  const shielded = resolveDelegateRoute({ role: 'reviewer', tier: 'weak', tierExplicit: false }, {
    profile,
    routingResolve: (name) => { routed += 1; return { ok: true, diagnostics: [], decision: decisionFor(name, 'routed-model') }; },
  });
  assert.equal(shielded.ok, true, JSON.stringify(shielded));
  assert.equal(routed, 0, 'tier peak/valley route must not be resolved for a physical role binding');
  if (shielded.ok) {
    assert.equal(shielded.provider, 'faux');
    assert.equal(shielded.modelId, 'strong-model');
    assert.equal(shielded.thinking, 'high');
    assert.ok((shielded.diagnostics ?? []).some((d) => /shadowed-route/.test(d) && /worker-route/.test(d)));
  }

  // Ordinary tier-alias role keeps the existing tierRoute behavior.
  let ordinaryRouted = 0;
  const ordinary = resolveDelegateRoute({ role: 'worker', tier: 'weak', tierExplicit: false }, {
    profile,
    routingResolve: (name) => { ordinaryRouted += 1; return { ok: true, diagnostics: [], decision: decisionFor(name, 'routed-model') }; },
  });
  assert.equal(ordinary.ok, true, JSON.stringify(ordinary));
  assert.equal(ordinaryRouted, 1, 'non-physical role still honors the implicit tier route');
  if (ordinary.ok) assert.equal(ordinary.viaRoute, true);

  // Shared priority selector agrees: physical beats tierRoute, alias does not.
  assert.equal(selectRoutePriority({ tier: 'weak', roleModel: 'faux/strong-model', roleModelPhysical: true, tierRoute: 'worker-route' }).routeName, undefined);
  assert.equal(selectRoutePriority({ tier: 'weak', roleModel: 'weak', tierRoute: 'worker-route' }).routeName, 'worker-route');
});

test('explicit model, tier, route and thinking still beat the fixed role', () => {
  const profile = shieldedProfile();
  const byModel = resolveDelegateRoute({ role: 'reviewer', model: 'weak' }, { profile });
  assert.equal(byModel.ok, true);
  if (byModel.ok) assert.equal(byModel.modelId, 'weak-model');

  const byTier = resolveDelegateRoute({ role: 'reviewer', tier: 'weak', tierExplicit: true }, {
    profile,
    routingResolve: (name) => ({ ok: true, diagnostics: [], decision: decisionFor(name, 'tier-model') }),
  });
  assert.equal(byTier.ok, true, JSON.stringify(byTier));
  if (byTier.ok) assert.equal(byTier.modelId, 'tier-model');

  const byRoute = resolveDelegateRoute({ role: 'reviewer', route: 'worker-route' }, {
    profile,
    routingResolve: (name) => ({ ok: true, diagnostics: [], decision: decisionFor(name, 'route-model') }),
  });
  assert.equal(byRoute.ok, true, JSON.stringify(byRoute));
  if (byRoute.ok) assert.equal(byRoute.modelId, 'route-model');

  const byThinking = resolveDelegateRoute({ role: 'reviewer', thinking: 'low' }, { profile });
  assert.equal(byThinking.ok, true);
  if (byThinking.ok) assert.equal(byThinking.thinking, 'low');
});

test('unavailable fixed model fails closed on structured and shorthand paths', () => {
  const profile = loadDefaultProfile();
  // Registry without the Astra registration: missing credential / not registered.
  const models = fauxModels(['weak-model']);
  const structured = resolveDelegateRoute({ role: 'reviewer' }, { profile, models });
  assert.equal(structured.ok, false);
  if (!structured.ok) assert.match(structured.error, /nexus-codex\/gpt-6\.3-astra/);

  const rt: DelegateRuntime = {
    models: models as never,
    cwd: process.cwd(),
    resolveTier: () => ({ provider: 'faux', modelId: 'weak-model', thinking: 'low' }),
    resolveRoute: (req) => resolveDelegateRoute(req, { profile, models }),
  };
  for (const role of ['reviewer', 'review']) {
    const legacy = planDelegateRequests([{ task: 'review it', role }], rt);
    assert.ok(legacy.errors.length > 0, `shorthand ${role} must fail closed, not fall back to weak: ${JSON.stringify(legacy.plans)}`);
    assert.match(legacy.errors.join('\n'), /nexus-codex\/gpt-6\.3-astra/);
    assert.equal(legacy.plans[0]!.ref?.modelId, undefined, 'no weak ref may be planned for the fixed role');
  }
});

test('fixed role diagnostics name the physical model and never claim tier routing', () => {
  const profile = loadDefaultProfile();
  const fixed = fixedRoleBindings(profile);
  assert.deepEqual(fixed.map((f) => f.role).sort(), ['review', 'reviewer']);
  for (const f of fixed) {
    assert.equal(f.provider, 'nexus-codex');
    assert.equal(f.modelId, 'gpt-6.3-astra');
    assert.equal(f.thinking, 'high');
  }
  const text = formatFixedRoleExplain(profile, 'reviewer');
  assert.ok(text);
  assert.match(text!, /reviewer/);
  assert.match(text!, /nexus-codex\/gpt-6\.3-astra/);
  assert.match(text!, /high/);
  assert.match(text!, /固定|fixed/i);
  assert.match(text!, /未检查/);
  // A fixed role and a same-named policy route are different query targets:
  // the fixed binding wins for role queries, the policy route for route queries.
  assert.match(text!, /同名.*route|same-named/i);
  assert.equal(formatFixedRoleExplain(profile, 'ghost'), undefined);
});

test('judge stays concrete and the peak/valley example needs no free Ember', () => {
  const profile = loadDefaultProfile();
  assert.equal(profile.judge.provider, 'nexus-codex');
  assert.equal(profile.judge.model, 'gpt-6.3-astra');
  assert.equal(profile.judge.thinking, 'low');
  assert.deepEqual(Object.keys(profile.roles ?? {}).sort(), ['review', 'reviewer']);

  const example = readFileSync(new URL('../../examples/model-routing/policy.yaml', import.meta.url), 'utf8');
  const policy = parsePolicy(example);
  const peakValley = policy.routes['work-peak-valley'];
  assert.ok(peakValley, 'example must ship a portable peak/valley route');
  const offers = peakValley.candidates.map((c) => policy.offers[c.use]!);
  assert.ok(offers.every((o) => !/:free$/i.test(o.model)), 'peak/valley example must not rely on a free Ember candidate');
  assert.ok(peakValley.candidates.some((c) => c.when?.schedule), 'peak/valley example must gate a candidate by schedule');
  assert.ok(offers.length >= 2, 'peak/valley example needs an off-peak candidate plus a paid fallback');
});

test('slash named alias is not physical; only a true direct binding is shielded', () => {
  const profile: Profile = {
    profile: 1, id: 'alias-kind',
    tiers: {
      weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
      strong: { provider: 'faux', model: 'strong-model', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high'] },
      local: null,
    },
    judge: { provider: 'faux', model: 'judge-model' },
    models: {
      'team/worker': { provider: 'faux', model: 'alias-model', thinking: 'low' },
      plain: { provider: 'faux', model: 'plain-model', thinking: 'low' },
    },
    roles: {
      slashAlias: { model: 'team/worker' },
      plainAlias: { model: 'plain' },
      direct: { model: 'faux/strong-model', thinking: 'high' },
    },
    routing: { tierRoutes: { weak: 'worker-route' } },
  } as Profile;

  // Physical means the direct provider/model form, not tier/named aliases,
  // even when an alias key itself contains a slash.
  assert.equal(isPhysicalModelName(profile, 'team/worker'), false);
  assert.equal(isPhysicalModelName(profile, 'plain'), false);
  assert.equal(isPhysicalModelName(profile, 'weak'), false);
  assert.equal(isPhysicalModelName(profile, 'faux/strong-model'), true);
  assert.equal(isPhysicalModelName(profile, 'other/unregistered'), true, 'an unconfigured direct name is still physical and must fail closed');

  for (const [role, alias] of [['slashAlias', 'team/worker'], ['plainAlias', 'plain']] as const) {
    let routed = 0;
    const resolved = resolveDelegateRoute({ role, tier: 'weak', tierExplicit: false }, {
      profile,
      routingResolve: (name) => { routed += 1; return { ok: true, diagnostics: [], decision: decisionFor(name, 'routed-model') }; },
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(routed, 1, `named alias ${alias} must keep ordinary tier peak/valley routing`);
    if (resolved.ok) assert.equal(resolved.viaRoute, true);
  }

  let directRouted = 0;
  const direct = resolveDelegateRoute({ role: 'direct', tier: 'weak', tierExplicit: false }, {
    profile,
    routingResolve: (name) => { directRouted += 1; return { ok: true, diagnostics: [], decision: decisionFor(name, 'routed-model') }; },
  });
  assert.equal(direct.ok, true, JSON.stringify(direct));
  assert.equal(directRouted, 0, 'a true direct binding is shielded from the tier route');
  if (direct.ok) assert.equal(direct.modelId, 'strong-model');

  // Diagnostics agree: only the true direct role is a fixed binding.
  assert.deepEqual(fixedRoleBindings(profile).map((f) => f.role), ['direct']);
  assert.equal(formatFixedRoleExplain(profile, 'slashAlias'), undefined);
  assert.ok(formatFixedRoleExplain(profile, 'direct'));

  // An unconfigured direct role fails closed on both execution paths.
  const ghostProfile = { ...profile, roles: { ghost: { model: 'other/unregistered' } } } as Profile;
  const ghost = resolveDelegateRoute({ role: 'ghost' }, { profile: ghostProfile });
  assert.equal(ghost.ok, false);
  if (!ghost.ok) {
    assert.match(ghost.error, /未配置的模型/);
    assert.equal((ghost as any).fixedRole, true);
  }
  const rt: DelegateRuntime = {
    models: undefined as never, cwd: process.cwd(),
    resolveTier: () => ({ provider: 'faux', modelId: 'weak-model', thinking: 'low' }),
    resolveRoute: (req) => resolveDelegateRoute(req, { profile: ghostProfile }),
  };
  const legacy = planDelegateRequests([{ task: 'do it', role: 'ghost' }], rt);
  assert.ok(legacy.errors.length > 0, 'shorthand unconfigured direct must fail closed');
  assert.equal(legacy.plans[0]!.ref?.modelId, undefined);
});

test('explicit static tier keeps its tier thinking on both paths; manual thinking wins', () => {
  const profile = loadDefaultProfile();
  // weak tier default is max, strong tier default is low in profiles/default.yaml.
  for (const role of ['reviewer', 'review']) {
    for (const [tier, expected] of [['weak', 'max'], ['strong', 'low']] as const) {
      const structured = resolveDelegateRoute({ role, tier, tierExplicit: true }, { profile });
      assert.equal(structured.ok, true, JSON.stringify(structured));
      if (structured.ok) assert.equal(structured.thinking, expected, `structured explicit ${tier} must use tier thinking, not fixed high`);

      const rt: DelegateRuntime = {
        models: undefined as never, cwd: process.cwd(),
        resolveTier: (t) => {
          const ref = profile.tiers[t as 'weak' | 'strong'];
          return ref ? { provider: ref.provider, modelId: ref.model, thinking: ref.thinking ?? 'off' } : undefined;
        },
        resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
      };
      const legacy = planDelegateRequests([{ task: 'review it', role, tier, tierExplicit: true }], rt);
      assert.deepEqual(legacy.errors, []);
      assert.equal(legacy.plans[0]!.ref?.thinking, expected, `shorthand explicit ${tier} must agree with structured`);
    }
    const manual = resolveDelegateRoute({ role, tier: 'weak', tierExplicit: true, thinking: 'low' }, { profile });
    assert.equal(manual.ok, true, JSON.stringify(manual));
    if (manual.ok) assert.equal(manual.thinking, 'low', 'a legal manual thinking level still wins');
  }
});

test('route binding list marks a role route shadowed by a fixed physical model', () => {
  const profile = shieldedProfile();
  // shieldedProfile has reviewer as a fixed physical model without a role
  // route, and worker as an ordinary tier alias: neither may appear as a
  // shadowed role route, and the fixed binding itself must be listed.
  let labels = routeBindingLabels(profile);
  assert.ok(labels.some((l) => /reviewer.*固定物理模型/.test(l)));
  assert.ok(!labels.some((l) => /shadowed/.test(l)));

  const both = { ...profile, roles: { reviewer: { model: 'faux/strong-model', thinking: 'high', route: 'worker-route' }, worker: { model: 'weak', route: 'worker-route' } } } as Profile;
  const bothWithOnlyRoute = { ...both, roles: { ...(both as any).roles, onlyRoute: { route: 'worker-route' } } } as Profile;
  labels = routeBindingLabels(bothWithOnlyRoute);
  assert.ok(labels.some((l) => /^role reviewer -> 固定物理模型/.test(l)));
  // Any model+route role is shadowed by its own concrete model per
  // selectRoutePriority, not only physical ones.
  assert.ok(labels.some((l) => /role reviewer -> route worker-route \(shadowed/.test(l)), JSON.stringify(labels));
  assert.ok(labels.some((l) => /role worker -> route worker-route \(shadowed/.test(l)), 'ordinary alias model+route must also be shadowed');
  assert.ok(labels.some((l) => /^role onlyRoute -> route worker-route$/.test(l)), 'a route-only role stays an effective binding');
});

test('delivered example policy parses whole and contains no free offer', () => {
  const example = readFileSync(new URL('../../examples/model-routing/policy.yaml', import.meta.url), 'utf8');
  const policy = parsePolicy(example);
  // The whole file must be self-contained: every route candidate resolves.
  for (const [routeName, route] of Object.entries(policy.routes)) {
    for (const candidate of route.candidates) {
      assert.ok(policy.offers[candidate.use], `route ${routeName} references unknown offer ${candidate.use}`);
      if (candidate.when?.schedule) assert.ok((policy.schedules as any)[candidate.when.schedule], `route ${routeName} references unknown schedule ${candidate.when.schedule}`);
    }
  }
  for (const [offerName, offer] of Object.entries(policy.offers)) {
    assert.ok(!/:free$/i.test(offer.model), `example offer ${offerName} must not be a free model`);
    assert.ok(!(offer.price && offer.price.input === 0 && (offer.price.output === 0 || offer.price.output === undefined)), `example offer ${offerName} must not be zero-priced`);
  }
  assert.ok(!example.includes('ember-free'), 'example must not reference the retired free Ember offer');
});

test('production runtime keeps direct fixed role after strong tier override via original registration', () => {
  const profile: Profile = {
    profile: 1, id: 'override-direct',
    tiers: {
      weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
      strong: { provider: 'faux', model: 'astra-model', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high'] },
      local: null,
    },
    judge: { provider: 'faux', model: 'judge-model' },
    models: {
      alt: { provider: 'faux', model: 'alt-model', thinking: 'low' },
      'team/worker': { provider: 'faux', model: 'slash-alias-model', thinking: 'low' },
    },
    roles: {
      reviewer: { model: 'faux/astra-model', thinking: 'high' },
      worker: { model: 'weak' },
      slashAlias: { model: 'team/worker' },
    },
    routing: { tierRoutes: { weak: 'worker-route' } },
  } as Profile;
  const models = fauxModels(['weak-model', 'astra-model', 'alt-model', 'judge-model', 'slash-alias-model', 'routed-model']);
  // User override: strong now points at the alt named model, not astra.
  const tierDefaults = {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'alt-model', thinking: 'low' },
  };
  let routedCalls: string[] = [];
  const mockResolve = (_profile: any, name: string) => {
    routedCalls.push(name);
    return { ok: true, diagnostics: [], decision: decisionFor(name, 'routed-model') };
  };
  const rt = createProductionDelegateRuntime({
    profile, models, cwd: process.cwd(), tierDefaults,
    resolveDelegateRoute: delegateMod.resolveDelegateRoute, routingMod: routingMod as any, resolveRoutingRoute: mockResolve as any,
  } as any);
  // Preflight and execution must both succeed for the fixed direct role.
  assert.equal(rt.validateRequest?.({ role: 'reviewer', id: 'r1', task: 't', structured: true } as any), undefined, 'preflight must accept the fixed direct role after override');
  assert.deepEqual(preflightDelegateRequests([{ role: 'reviewer', id: 'r1', task: 't', structured: true } as any], rt), []);
  routedCalls = [];
  const fixed = rt.resolveRoute?.({ role: 'reviewer', id: 'r1', task: 't', structured: true } as any) as any;
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  assert.equal(fixed.provider, 'faux');
  assert.equal(fixed.modelId, 'astra-model', 'fixed direct role must keep its original physical model after tier override');
  assert.equal(fixed.thinking, 'high');
  assert.deepEqual(routedCalls, [], 'fixed direct role must not resolve the tier peak/valley route');
  // Shorthand planning through the same production runtime agrees.
  const planned = planDelegateRequests([{ task: 'review it', role: 'reviewer' } as any], rt);
  assert.deepEqual(planned.errors, []);
  assert.equal(planned.plans[0]!.ref?.modelId, 'astra-model');
  assert.equal(planned.plans[0]!.ref?.thinking, 'high');
  // Ordinary alias still honors the peak/valley tier route.
  routedCalls = [];
  const ordinary = rt.resolveRoute?.({ role: 'worker', tier: 'weak', tierExplicit: false } as any) as any;
  assert.equal(ordinary.ok, true, JSON.stringify(ordinary));
  assert.deepEqual(routedCalls, ['worker-route']);
  assert.equal(ordinary.viaRoute, true);
  // Slash named alias is not physical and also honors the tier route.
  routedCalls = [];
  const slash = rt.resolveRoute?.({ role: 'slashAlias', tier: 'weak', tierExplicit: false } as any) as any;
  assert.equal(slash.ok, true, JSON.stringify(slash));
  assert.deepEqual(routedCalls, ['worker-route'], 'slash alias must keep ordinary tier routing after override');
  assert.equal(slash.viaRoute, true);
  // Explicit model still wins over the fixed role and tier aliases use the effective tier.
  const byWeak = rt.resolveRoute?.({ role: 'reviewer', model: 'weak' } as any) as any;
  assert.equal(byWeak.ok, true, JSON.stringify(byWeak));
  assert.equal(byWeak.modelId, 'weak-model');
  const byStrong = rt.resolveRoute?.({ role: 'reviewer', model: 'strong' } as any) as any;
  assert.equal(byStrong.ok, true, JSON.stringify(byStrong));
  assert.equal(byStrong.modelId, 'alt-model', 'explicit strong must follow the effective override, not the original astra');
  const byTier = rt.resolveRoute?.({ role: 'reviewer', tier: 'strong', tierExplicit: true } as any) as any;
  assert.equal(byTier.ok, true, JSON.stringify(byTier));
  assert.equal(byTier.modelId, 'alt-model', 'explicit tier must follow the effective override');
});

test('same-name policy route query via policy: prefix; bare name prefers fixed role', async (t) => {
  const parser: any = (routingMod as any).parseExplainQuery ?? (routingMod as any).resolveExplainQuery;
  assert.equal(typeof parser, 'function', 'a shared explain-query parser must exist so CLI and TUI can reach a policy route that shares a fixed role name');
  const dir = mkdtempSync(join(tmpdir(), 'fixed-role-same-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyPath = join(dir, 'policy.yaml');
  const statePath = join(dir, 'quota.sqlite');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
offers: { paid-offer: { provider: openrouter, account: o, model: m/paid, price: { input: 0.1, output: 0.5 } } }
routes: { reviewer: { candidates: [{ use: paid-offer }] } }
`);
  const profile = loadDefaultProfile() as Profile;
  const sameNameProfile: Profile = {
    ...profile,
    roles: { reviewer: { model: 'nexus-codex/gpt-6.3-astra', thinking: 'high' } },
    routing: { policyPath, statePath },
  } as Profile;
  const resolveTarget: any = (routingMod as any).resolveExplainQuery ?? parser;
  assert.equal(typeof resolveTarget, 'function');
  const bareTarget = resolveTarget(sameNameProfile, 'reviewer');
  const policyTarget = resolveTarget(sameNameProfile, 'policy:reviewer');
  assert.equal(bareTarget.kind, 'fixed-role', 'bare name must prefer the fixed role');
  assert.equal(policyTarget.kind, 'policy-route', 'policy: prefix must select the policy route');
  assert.equal(policyTarget.name, 'reviewer');
  // Actual explain results differ and the policy explain is read-only.
  const fixedText = formatFixedRoleExplain(sameNameProfile, bareTarget.name);
  assert.ok(fixedText && /nexus-codex\/gpt-6\.3-astra/.test(fixedText));
  const { result, policy } = explainRoutingRoute(sameNameProfile, policyTarget.name, { at: new Date('2026-12-21T12:00:00Z') });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.decision?.offer, 'paid-offer');
  const policyText = formatRouteExplain({ route: policyTarget.name, result, policy, at: new Date('2026-12-21T12:00:00Z') });
  assert.match(policyText, /paid-offer/);
  assert.match(policyText, /未检查/);
  assert.equal(existsSync(statePath), false, 'policy explain must not create the ledger (read-only)');
  // The fixed explain must describe the policy: query form, not claim bare name reaches the policy route.
  assert.match(fixedText!, /policy:reviewer|policy:<name>|policy: 限定/);
});

test('cli route explain reaches the default policy for an explicit policy: query', (t) => {
  // Real CLI entry with an isolated default XDG policy location and the
  // shipped default profile (no roles.*.route, tierRoutes or policyPath).
  // Bare reviewer must explain the fixed role, explicit policy:reviewer
  // must explain the default-location policy route, bare ghost keeps the
  // old unconfigured exit, and no explain creates the quota ledger.
  const base = mkdtempSync(join(tmpdir(), 'fixed-role-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const xdgConfig = join(base, 'xdg-config');
  const xdgData = join(base, 'xdg-data');
  for (const dir of [join(base, 'home'), xdgConfig, xdgData, join(base, 'myos-home'), join(base, 'pi'), join(xdgConfig, 'model-router')]) {
    mkdirSync(dir, { recursive: true });
  }
  const policyPath = join(xdgConfig, 'model-router', 'policy.yaml');
  const ledgerPath = join(xdgData, 'model-router', 'quota.sqlite');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
offers: { paid-offer: { provider: openrouter, account: o, model: meta/muse-ember:floor, price: { input: 0.1, output: 0.5 } } }
routes: { reviewer: { candidates: [{ use: paid-offer }] } }
`);
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  // Minimal offline environment: synthetic credentials only, no telemetry.
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: join(base, 'home'),
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    MYOS_HOME: join(base, 'myos-home'),
    PI_CODING_AGENT_DIR: join(base, 'pi'),
    PI_OFFLINE: '1',
    MYOS_OTEL_ENABLED: '0',
    OTEL_SDK_DISABLED: 'true',
    MYOS_NEXUS_KEY: 'synthetic-offline',
    OPENROUTER_API_KEY: 'synthetic-offline',
    DEEPSEEK_API_KEY: 'synthetic-offline',
  };
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: base, env, encoding: 'utf8', timeout: 15000 });

  const bare = run(['route', 'explain', 'reviewer']);
  assert.equal(bare.status, 0, bare.stdout + bare.stderr);
  assert.match(bare.stdout, /nexus-codex\/gpt-6\.3-astra/);
  assert.match(bare.stdout, /thinking=high/);

  const explicit = run(['route', 'explain', 'policy:reviewer']);
  assert.equal(explicit.status, 0, explicit.stdout + explicit.stderr);
  assert.match(explicit.stdout, /paid-offer/);
  assert.match(explicit.stdout, /meta\/muse-ember:floor/);
  assert.doesNotMatch(explicit.stdout, /固定物理模型/);
  assert.match(explicit.stdout, /未检查/);

  const unknown = run(['route', 'explain', 'policy:ghost']);
  assert.equal(unknown.status, 1, unknown.stdout + unknown.stderr);
  assert.match(unknown.stdout, /未知 route：ghost/);

  const bareGhost = run(['route', 'explain', 'ghost']);
  assert.equal(bareGhost.status, 3, bareGhost.stdout + bareGhost.stderr);
  assert.match(bareGhost.stdout, /未配置路由绑定/);

  assert.equal(existsSync(ledgerPath), false, 'cli explain must not create the ledger (read-only)');

  // Explicit policyPath profile keeps working through the same CLI entry.
  const explicitProfilePath = join(base, 'profile.yaml');
  const explicitStatePath = join(base, 'explicit-quota.sqlite');
  writeFileSync(explicitProfilePath, JSON.stringify({
    ...loadDefaultProfile(),
    routing: { policyPath, statePath: explicitStatePath },
  }));
  const viaExplicit = run(['route', 'explain', 'policy:reviewer', '--profile', explicitProfilePath]);
  assert.equal(viaExplicit.status, 0, viaExplicit.stdout + viaExplicit.stderr);
  assert.match(viaExplicit.stdout, /paid-offer/);
  assert.equal(existsSync(explicitStatePath), false, 'cli explain with an explicit path must not create the ledger');

  // A missing default policy file is a failure for an explicit query,
  // while the bare unconfigured exit is unchanged.
  rmSync(policyPath);
  const missing = run(['route', 'explain', 'policy:reviewer']);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /路由策略加载失败/);
  const bareAfterMissing = run(['route', 'explain', 'ghost']);
  assert.equal(bareAfterMissing.status, 3, bareAfterMissing.stdout + bareAfterMissing.stderr);
  assert.match(bareAfterMissing.stdout, /未配置路由绑定/);
  assert.equal(existsSync(ledgerPath), false, 'a failed cli explain must not create the ledger');
});

test('named policy binding recognition covers policy path, role routes and tier routes', () => {
  // The shared explicit-binding check must see each explicit form in
  // isolation, and must not mistake a fixed role alone for one.
  const base = loadDefaultProfile();
  const policyOnly = { ...base, roles: {}, routing: { policyPath: '/tmp/policy.yaml' } } as Profile;
  assert.equal(hasNamedPolicyBinding(policyOnly), true, 'explicit policyPath alone counts as a named binding');
  const roleRouteOnly = { ...base, roles: { helper: { route: 'work' } }, routing: {} } as Profile;
  assert.equal(hasNamedPolicyBinding(roleRouteOnly), true, 'a role route alone counts as a named binding');
  const tierRouteOnly = { ...base, roles: {}, routing: { tierRoutes: { weak: 'work' } } } as Profile;
  assert.equal(hasNamedPolicyBinding(tierRouteOnly), true, 'a tier route alone counts as a named binding');
  const empty = { ...base, roles: {}, routing: {} } as Profile;
  assert.equal(hasNamedPolicyBinding(empty), false, 'no explicit binding means no named binding');
  assert.equal(hasNamedPolicyBinding(base), false, 'fixed roles alone do not count as an explicit named binding');
});

test('shared named explain reaches a policyPath-only profile on both entries', (t) => {
  // Only an explicit policyPath: no roles and no tierRoutes. The binding
  // list is empty, yet a named query must still reach the policy on both
  // the CLI and the TUI entries; only the no-argument listing uses the
  // list check.
  const dir = mkdtempSync(join(tmpdir(), 'named-query-policy-only-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyPath = join(dir, 'policy.yaml');
  const statePath = join(dir, 'quota.sqlite');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
offers: { paid-offer: { provider: openrouter, account: o, model: meta/muse-ember:floor, price: { input: 0.1, output: 0.5 } } }
routes: { work: { candidates: [{ use: paid-offer }] } }
`);
  const profile = { ...loadDefaultProfile(), roles: {}, routing: { policyPath, statePath } } as Profile;
  assert.deepEqual(routeBindingLabels(profile), [], 'policyPath-only profile has an empty binding list');
  for (const entry of ['cli', 'tui'] as const) {
    const bare = resolveNamedExplain(profile, 'work', { entry });
    assert.deepEqual(bare, { kind: 'policy-route', name: 'work' }, `${entry} bare work must reach the policy even with an empty list`);
    const explicit = resolveNamedExplain(profile, 'policy:work', { entry });
    assert.deepEqual(explicit, { kind: 'policy-route', name: 'work' }, `${entry} explicit policy:work must reach the policy`);
  }
  // A reachable name that is absent from the loaded policy is unknown,
  // never unconfigured; a missing file is a load failure, never unconfigured.
  const ghost = resolveNamedExplain(profile, 'ghost', { entry: 'cli' });
  assert.equal(ghost.kind, 'policy-route', 'an absent route in a reachable policy must not collapse to unconfigured');
  const { result } = explainRoutingRoute(profile, 'work', { at: new Date('2026-12-21T12:00:00Z') });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.decision?.offer, 'paid-offer');
  const unknown = explainRoutingRoute(profile, 'ghost', { at: new Date('2026-12-21T12:00:00Z') });
  assert.equal(unknown.result.ok, false);
  assert.match(unknown.result.error ?? '', /未知 route：ghost/);
  rmSync(policyPath);
  const missing = explainRoutingRoute(profile, 'work', { at: new Date('2026-12-21T12:00:00Z') });
  assert.equal(missing.result.ok, false);
  assert.match(missing.result.error ?? '', /路由策略加载失败/);
  assert.equal(existsSync(statePath), false, 'explain must not create the ledger');
  // A fixed role that shares the policy route name still wins for a bare
  // name, while the explicit form still targets the policy route.
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
offers: { paid-offer: { provider: openrouter, account: o, model: meta/muse-ember:floor, price: { input: 0.1, output: 0.5 } } }
routes: { work: { candidates: [{ use: paid-offer }] } }
`);
  const sameName = { ...profile, roles: { work: { model: 'nexus-codex/gpt-6.3-astra', thinking: 'high' } } } as Profile;
  assert.equal(resolveNamedExplain(sameName, 'work', { entry: 'tui' }).kind, 'fixed-role');
  assert.equal(resolveNamedExplain(sameName, 'policy:work', { entry: 'tui' }).kind, 'policy-route');
  // The legacy entry difference stays explicit: with no explicit binding
  // the CLI reports unconfigured while the TUI still reaches the default
  // policy when its listing is non-empty (fixed roles only here).
  const fixedOnly = loadDefaultProfile();
  assert.equal(resolveNamedExplain(fixedOnly, 'ghost', { entry: 'cli' }).kind, 'unconfigured');
  assert.equal(resolveNamedExplain(fixedOnly, 'ghost', { entry: 'tui' }).kind, 'policy-route');
  const empty = { ...fixedOnly, roles: {}, routing: {} } as Profile;
  assert.equal(resolveNamedExplain(empty, 'ghost', { entry: 'cli' }).kind, 'unconfigured');
  assert.equal(resolveNamedExplain(empty, 'ghost', { entry: 'tui' }).kind, 'unconfigured');
});

test('actual TUI entry explains a policyPath-only bare name without the empty-list guard', async (t) => {
  // handleRoutesCommand is the fullscreen entry itself: the routes callback
  // delegates to it, so this captures the real TUI regression offline.
  const dir = mkdtempSync(join(tmpdir(), 'named-query-tui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyPath = join(dir, 'policy.yaml');
  const statePath = join(dir, 'quota.sqlite');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
offers: { paid-offer: { provider: openrouter, account: o, model: meta/muse-ember:floor, price: { input: 0.1, output: 0.5 } } }
routes: { work: { candidates: [{ use: paid-offer }] } }
`);
  const profile = { ...loadDefaultProfile(), roles: {}, routing: { policyPath, statePath } } as Profile;
  const bare = await handleRoutesCommand(profile, 'work');
  assert.match(bare, /route work/);
  assert.match(bare, /paid-offer/);
  assert.match(bare, /meta\/muse-ember:floor/);
  assert.match(bare, /未检查/);
  assert.doesNotMatch(bare, /未配置 route 绑定/);
  const explicit = await handleRoutesCommand(profile, 'policy:work');
  assert.match(explicit, /paid-offer/);
  assert.doesNotMatch(explicit, /未配置 route 绑定/);
  // Reachable but absent route and missing file stay distinct from unconfigured.
  const ghost = await handleRoutesCommand(profile, 'ghost');
  assert.match(ghost, /未知 route：ghost/);
  assert.doesNotMatch(ghost, /未配置 route 绑定/);
  // No-argument listing still uses the list check.
  const listing = await handleRoutesCommand(profile);
  assert.match(listing, /未配置 route 绑定/);
  rmSync(policyPath);
  const missing = await handleRoutesCommand(profile, 'work');
  assert.match(missing, /路由策略加载失败/);
  assert.doesNotMatch(missing, /未配置 route 绑定/);
  assert.equal(existsSync(statePath), false, 'TUI explain must not create the ledger');
  // Same-name fixed role still wins for a bare name on this entry.
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
offers: { paid-offer: { provider: openrouter, account: o, model: meta/muse-ember:floor, price: { input: 0.1, output: 0.5 } } }
routes: { work: { candidates: [{ use: paid-offer }] } }
`);
  const sameName = { ...profile, roles: { work: { model: 'nexus-codex/gpt-6.3-astra', thinking: 'high' } } } as Profile;
  const fixed = await handleRoutesCommand(sameName, 'work');
  assert.match(fixed, /nexus-codex\/gpt-6\.3-astra/);
  const viaPolicy = await handleRoutesCommand(sameName, 'policy:work');
  assert.match(viaPolicy, /paid-offer/);
  assert.equal(existsSync(statePath), false, 'TUI explain must not create the ledger');
});

test('cli route explain reaches a policyPath-only bare name and keeps the old exits', async (t) => {
  // Real CLI entry with an isolated environment and a profile that only
  // sets routing.policyPath; compared against the actual TUI entry.
  const base = mkdtempSync(join(tmpdir(), 'named-query-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const xdgConfig = join(base, 'xdg-config');
  const xdgData = join(base, 'xdg-data');
  for (const dir of [join(base, 'home'), xdgConfig, xdgData, join(base, 'myos-home'), join(base, 'pi')]) {
    mkdirSync(dir, { recursive: true });
  }
  const policyPath = join(base, 'policy.yaml');
  const statePath = join(base, 'quota.sqlite');
  writeFileSync(policyPath, `
version: 1
accounts: { o: { provider: openrouter } }
offers: { paid-offer: { provider: openrouter, account: o, model: meta/muse-ember:floor, price: { input: 0.1, output: 0.5 } } }
routes: { work: { candidates: [{ use: paid-offer }] } }
`);
  const profilePath = join(base, 'profile.yaml');
  const profile = { ...loadDefaultProfile(), roles: {}, routing: { policyPath, statePath } } as Profile;
  writeFileSync(profilePath, JSON.stringify(profile));
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: join(base, 'home'),
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    MYOS_HOME: join(base, 'myos-home'),
    PI_CODING_AGENT_DIR: join(base, 'pi'),
    PI_OFFLINE: '1',
    MYOS_OTEL_ENABLED: '0',
    OTEL_SDK_DISABLED: 'true',
    MYOS_NEXUS_KEY: 'synthetic-offline',
    OPENROUTER_API_KEY: 'synthetic-offline',
    DEEPSEEK_API_KEY: 'synthetic-offline',
  };
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: base, env, encoding: 'utf8', timeout: 15000 });
  const bare = run(['route', 'explain', 'work', '--profile', profilePath]);
  assert.equal(bare.status, 0, bare.stdout + bare.stderr);
  assert.match(bare.stdout, /paid-offer/);
  assert.match(bare.stdout, /meta\/muse-ember:floor/);
  assert.match(bare.stdout, /未检查/);
  const explicit = run(['route', 'explain', 'policy:work', '--profile', profilePath]);
  assert.equal(explicit.status, 0, explicit.stdout + explicit.stderr);
  assert.match(explicit.stdout, /paid-offer/);
  const at = run(['route', 'explain', 'work', '--at', '2026-12-21T12:00:00.000Z', '--profile', profilePath]);
  assert.equal(at.status, 0, at.stdout + at.stderr);
  assert.match(at.stdout, /2026-12-21T12:00:00\.000Z/);
  assert.match(at.stdout, /paid-offer/);
  // CLI and the actual TUI entry agree on the paid candidate.
  const tuiBare = await handleRoutesCommand(profile, 'work');
  assert.match(tuiBare, /paid-offer/);
  assert.match(tuiBare, /meta\/muse-ember:floor/);
  assert.equal(existsSync(statePath), false, 'cli and TUI explain must not create the ledger');
  // Reachable but absent route and missing file are failures, never the
  // no-binding exit; the no-binding ordinary bare exit is unchanged.
  const ghost = run(['route', 'explain', 'ghost', '--profile', profilePath]);
  assert.equal(ghost.status, 1, ghost.stdout + ghost.stderr);
  assert.match(ghost.stdout, /未知 route：ghost/);
  rmSync(policyPath);
  const missing = run(['route', 'explain', 'work', '--profile', profilePath]);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /路由策略加载失败/);
  assert.equal(existsSync(statePath), false, 'a failed cli explain must not create the ledger');
});
