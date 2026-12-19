// Pi /routes diagnostics rendering (offline): selected reasons must not be
// labeled as skips, and fallback wording must reflect the target's cost.
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { parsePolicy } from '../../src/route-core/policy.ts';
import { CooldownStore } from '../../src/pi-route/cooldown.ts';
import { decisionForBranch, renderDiagnostics, renderPinnedDiagnostics } from '../../src/pi-route/diagnostics.ts';

const policy = parsePolicy(readFileSync(new URL('../fixtures/pi-routing/policy.yaml', import.meta.url), 'utf8'));
const now = new Date('2026-12-10T12:00:00Z');

function baseInput(overrides: object = {}) {
  return {
    policy,
    routeName: 'code',
    currentModel: 'route/code',
    currentThinking: 'high',
    cooldown: new CooldownStore(),
    now,
    consent: false,
    limitNotes: [],
    ...overrides,
  };
}

test('selected reason is rendered as selected, not skipped', () => {
  const out = renderDiagnostics(baseInput({
    lastDecision: {
      route: 'code', offer: 'fake-b', model: 'fake/b', thinking: 'low',
      policyRev: policy.policyRev, candidateIndex: 1,
      reasons: [
        { kind: 'skipped', offer: 'fake-a', code: 'unavailable', message: 'physical model fake/a is not in the Pi catalog' },
        { kind: 'selected', offer: 'fake-b', code: 'selected', message: 'selected fake-b (fake/b)' },
      ],
      warnings: [],
      failoverFrom: 'fake/a',
    },
  }));
  assert.match(out, /selected: fake-b/);
  assert.match(out, /skip: fake-a/);
  assert.doesNotMatch(out, /skip: fake-b selected/);
});

test('paid fallback is labeled paid only for a paid target', () => {
  const paid = renderDiagnostics(baseInput({
    lastDecision: {
      route: 'code', offer: 'fake-b', model: 'fake/b', thinking: 'low',
      policyRev: policy.policyRev, candidateIndex: 1,
      reasons: [{ kind: 'selected', offer: 'fake-b', code: 'selected', message: 'selected fake-b' }],
      warnings: [], failoverFrom: 'fake/a',
    },
  }));
  assert.match(paid, /paid fallback/);
  assert.doesNotMatch(paid, /free fallback/);
});

test('free fallback is labeled free, not paid', () => {
  const free = renderDiagnostics(baseInput({
    routeName: 'narrate',
    consent: true,
    lastDecision: {
      route: 'narrate', offer: 'fake-free-c', model: 'fake/c:free', thinking: 'off',
      policyRev: policy.policyRev, candidateIndex: 0,
      reasons: [{ kind: 'selected', offer: 'fake-free-c', code: 'selected', message: 'selected fake-free-c' }],
      warnings: [], failoverFrom: 'fake/b',
    },
  }));
  assert.match(free, /free fallback/);
  assert.doesNotMatch(free, /paid fallback/);
});

test('decisionForBranch only shows a decision belonging to this branch', () => {
  const decision = {
    route: 'code', offer: 'fake-b', model: 'fake/b', thinking: 'low',
    policyRev: policy.policyRev, candidateIndex: 1,
    reasons: [], warnings: [], failoverFrom: 'fake/a',
  };
  const branch = {
    version: 1 as const, route: 'code', offer: 'fake-b', candidateIndex: 1,
    provider: 'fake', modelId: 'b', thinking: 'low', policyRev: policy.policyRev,
    retried: true, explicitThinking: false, failoverFrom: 'fake/a',
  };
  assert.equal(decisionForBranch(decision, branch), decision);
  // A branch with no routing state must show no decision at all.
  assert.equal(decisionForBranch(decision, undefined), undefined);
  // A different dispatch (offer or model) must not reuse the explanation.
  assert.equal(decisionForBranch(decision, { ...branch, offer: 'fake-a', modelId: 'a', failoverFrom: undefined }), undefined);
  // A direct pick of the same model without failover must not reuse the
  // failover explanation.
  assert.equal(decisionForBranch(decision, { ...branch, failoverFrom: undefined }), undefined);
  // A missing cached decision stays missing even with branch state.
  assert.equal(decisionForBranch(undefined, branch), undefined);
});

test('current thinking level is shown from the session selection', () => {
  const out = renderDiagnostics(baseInput({ currentThinking: 'low' }));
  assert.match(out, /thinking=low/);
});

test('decisionForBranch also requires thinking, policy and position to match', () => {
  const decision = {
    route: 'code', offer: 'fake-b', model: 'fake/b', thinking: 'low',
    policyRev: policy.policyRev, candidateIndex: 1,
    reasons: [], warnings: [],
  };
  const branch = {
    version: 1 as const, route: 'code', offer: 'fake-b', candidateIndex: 1,
    provider: 'fake', modelId: 'b', thinking: 'low', policyRev: policy.policyRev,
    retried: false, explicitThinking: false,
  };
  assert.equal(decisionForBranch(decision, branch), decision);
  // Same physical model with a different thinking level belongs to a
  // different dispatch and must not reuse the explanation.
  assert.equal(decisionForBranch(decision, { ...branch, thinking: 'high' }), undefined);
  assert.equal(decisionForBranch(decision, { ...branch, policyRev: 'rev-2' }), undefined);
  assert.equal(decisionForBranch(decision, { ...branch, candidateIndex: 0 }), undefined);
});

test('renderPinnedDiagnostics shows the pinned model and actual dispatch without a route decision', () => {
  const before = renderPinnedDiagnostics({ currentModel: 'fake/a', currentThinking: 'high', lastDispatch: undefined });
  assert.match(before, /pinned: fake\/a thinking=high/);
  assert.match(before, /last dispatch: none yet/);
  assert.doesNotMatch(before, /decision:/);
  const after = renderPinnedDiagnostics({ currentModel: 'fake/a', currentThinking: 'high', lastDispatch: 'fake/a thinking=high' });
  assert.match(after, /last dispatch: fake\/a thinking=high/);
  assert.doesNotMatch(after, /decision:/);
  assert.doesNotMatch(after, /failoverFrom/);
});
