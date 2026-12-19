// Card 6 explain tests (offline): side-effect-free explanations, paid choices
// visible, credentials explicitly unchecked, shared formatter for CLI/TUI.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Profile } from '../../src/harness/profile.ts';
import { explainRoutingRoute, formatRouteExplain } from '../../src/harness/routing.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'routing-explain-'));

const policyYaml = `
version: 1
accounts:
  o: { provider: openrouter }
  d: { provider: deepseek }
limits:
  free: { account: o, scope: account, type: request-quota, rpm: 20, daily: 50 }
offers:
  free-offer: { provider: openrouter, account: o, model: m/free, limit: free, price: { input: 0, output: 0 } }
  paid-offer: { provider: openrouter, account: o, model: m/paid, price: { input: 0.10, output: 0.50 } }
routes:
  worker-route: { candidates: [{ use: free-offer }, { use: paid-offer }] }
`;

function setup() {
  const d = tmp();
  const policyPath = join(d, 'policy.yaml');
  const statePath = join(d, 'quota.sqlite');
  writeFileSync(policyPath, policyYaml);
  const profile: Profile = {
    profile: 1, id: 'explain-test',
    tiers: { weak: { provider: 'openrouter', model: 'm/free' }, strong: { provider: 'openrouter', model: 'm/paid' }, local: null },
    judge: { provider: 'openrouter', model: 'judge-x' },
    roles: { worker: { route: 'worker-route' } },
    routing: { policyPath, statePath },
  } as Profile;
  return { profile, statePath };
}

test('explain shows selection, price and unchecked credentials without side effects', () => {
  const { profile, statePath } = setup();
  const { result, policy } = explainRoutingRoute(profile, 'worker-route', { at: new Date('2026-12-21T12:00:00Z') });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.decision?.offer, 'free-offer');
  const text = formatRouteExplain({ route: 'worker-route', result, policy, at: new Date('2026-12-21T12:00:00Z') });
  assert.match(text, /free-offer/);
  assert.match(text, /✓|选中/);
  assert.match(text, /未检查/);
  assert.match(text, /policyRev/);
  assert.equal(existsSync(statePath), false, 'explain never opens/creates the ledger');
});

test('explain of an unknown route and of an unconfigured profile are explicit', () => {
  const { profile } = setup();
  const unknown = explainRoutingRoute(profile, 'ghost');
  assert.equal(unknown.result.ok, false);
  assert.match(unknown.result.error ?? '', /未知 route/);
  const bare: Profile = {
    profile: 1, id: 'bare',
    tiers: { weak: { provider: 'p', model: 'm' }, strong: { provider: 'p', model: 'm2' }, local: null },
    judge: { provider: 'p', model: 'j' },
  } as Profile;
  const missing = explainRoutingRoute(bare, 'worker-route');
  assert.equal(missing.result.ok, false, 'no policy file means an explicit failure, not a silent default');
});

test('explain formatter is shared shape for CLI and TUI (paid fallback visible)', () => {
  const { profile } = setup();
  const { result, policy } = explainRoutingRoute(profile, 'worker-route', { at: new Date('2026-12-21T12:00:00Z') });
  const text = formatRouteExplain({ route: 'worker-route', result, policy });
  assert.match(text, /free-offer/);
  assert.match(text, /估算/);
});
