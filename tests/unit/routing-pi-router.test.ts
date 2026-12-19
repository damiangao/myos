// Pi routing decision tests (offline): four request reasons, cooldown,
// consent gate, and thinking precedence. All registry/clock inputs are faked.
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { STATUS_CODES } from 'node:http';
import { parsePolicy } from '../../src/route-core/policy.ts';
import { CooldownStore } from '../../src/pi-route/cooldown.ts';
import { classifyFailure, clampThinking, decideRoute, NoCandidateError, observeAssistantMessageForCooldown, retryAfterMsForMessage, type PiRouteState, type PhysicalModel } from '../../src/pi-route/router.ts';
import { decisionForBranch } from '../../src/pi-route/diagnostics.ts';
import { buildHealth } from '../../src/pi-route/policy-adapter.ts';
import { retryAfterMsFromHeaders } from '../../src/pi-route/cooldown.ts';

const policy = parsePolicy(readFileSync(new URL('../fixtures/pi-routing/policy.yaml', import.meta.url), 'utf8'));
const MAP = { off: 'off', low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };

function model(id: string): PhysicalModel {
  return { provider: 'fake', id, reasoning: true, thinkingLevelMap: { ...MAP } };
}

const ALL = new Set(['a', 'b', 'c', 'c:free']);
function registry(available = ALL) {
  return {
    find: (provider: string, id: string) => (available.has(id) ? model(id) : undefined),
    hasAuth: (_provider: string, _id: string) => true,
  };
}

const T0 = Date.parse('2026-12-10T12:00:00Z');
const now = new Date(T0);
const noConsent = (_route: string) => false;
const granted = (_route: string) => true;

function baseState(overrides: Partial<PiRouteState> = {}): PiRouteState {
  return {
    version: 1, route: 'code', offer: 'fake-a', candidateIndex: 0,
    provider: 'fake', modelId: 'a', thinking: 'high', policyRev: policy.policyRev,
    retried: false, explicitThinking: false, ...overrides,
  };
}

test('user picks the first admissible candidate in order', () => {
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(out.model.id, 'a');
  assert.equal(out.thinkingLevel, 'high');
  assert.equal(out.state?.offer, 'fake-a');
  assert.equal(out.decision.candidateIndex, 0);
});

test('user skips unregistered and unauthenticated models with reasons', () => {
  const noA = { find: (p: string, id: string) => (id === 'b' || id === 'c' ? model(id) : undefined), hasAuth: () => true };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: noA,
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(out.model.id, 'b');
  assert.ok(out.decision.reasons.some((r) => r.code === 'unavailable'));
});

test('schedule gate: offpeak candidate skipped during peak', () => {
  // Peak window includes 01:00-04:00 and 06:00-10:00 UTC; 07:00 UTC is peak.
  const out = decideRoute({
    policy, routeName: 'schedule-gated', now: new Date('2026-12-10T07:00:00Z'),
    registry: registry(), cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(out.model.id, 'b');
  assert.ok(out.decision.reasons.some((r) => r.code === 'schedule-inactive'));
});

test('no candidate fails loudly with per-candidate reasons', () => {
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: { find: () => undefined, hasAuth: () => false },
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'user', thinkingLevel: 'off' },
    }),
    (e: unknown) => e instanceof NoCandidateError && e.candidates.length === 3,
  );
});

test('unknown route fails loudly', () => {
  assert.throws(
    () => decideRoute({
      policy, routeName: 'nope', now, registry: registry(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'user', thinkingLevel: 'off' },
    }),
    NoCandidateError,
  );
});

test('free candidate skipped without consent, allowed with consent', () => {
  const denied = decideRoute({
    policy, routeName: 'narrate', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(denied.model.id, 'b');
  assert.ok(denied.decision.reasons.some((r) => r.code === 'unavailable' && r.message.includes('free-consent-required')));
  const allowed = decideRoute({
    policy, routeName: 'narrate', now, registry: registry(),
    cooldown: new CooldownStore(), consent: granted,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(allowed.model.id, 'c:free');
});

test('cooldown skips the limited model until expiry', () => {
  const cooldown = new CooldownStore();
  cooldown.record('fake/a', T0, 60000);
  const cooled = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(cooled.model.id, 'b');
  const recovered = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 60000), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(recovered.model.id, 'a');
});

test('continuation sticks across schedule boundaries', () => {
  // State chose fake-a (offpeak-gated for schedule-gated route); continuation
  // resumes at peak time and must stay on a.
  const out = decideRoute({
    policy, routeName: 'schedule-gated', now: new Date('2026-12-10T07:00:00Z'),
    registry: registry(), cooldown: new CooldownStore(), consent: granted,
    request: { reason: 'continuation', thinkingLevel: 'off', state: baseState({ route: 'schedule-gated' }) },
  });
  assert.equal(out.model.id, 'a');
  assert.equal(out.thinkingLevel, 'high');
});

test('continuation fails loudly when consent is revoked for a free model', () => {
  const state = baseState({ route: 'narrate', offer: 'fake-free-c', modelId: 'c:free', candidateIndex: 0, thinking: 'off' });
  assert.throws(
    () => decideRoute({
      policy, routeName: 'narrate', now, registry: registry(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'continuation', thinkingLevel: 'off', state },
    }),
    NoCandidateError,
  );
});

test('retry on 429 advances once, records cooldown, and stays sticky after success', () => {
  const cooldown = new CooldownStore();
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'b');
  assert.equal(out.state?.retried, true);
  assert.equal(out.state?.failoverFrom, 'fake/a');
  assert.equal(cooldown.isCooling('fake/a', T0), true);
  // A duplicate retry notification for the original failure must fail
  // explicitly instead of re-dispatching either the old or the new model.
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now: new Date(T0 + 1), registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: out.state, failed },
    }),
    NoCandidateError,
    'duplicate failure must not re-dispatch a model',
  );
  // A second failure of the fallback model itself must not fail over again.
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now: new Date(T0 + 1), registry: registry(),
      cooldown, consent: noConsent,
      request: {
        reason: 'retry', thinkingLevel: 'off', state: out.state,
        failed: { model: model('b'), thinkingLevel: 'low', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } },
      },
    }),
    NoCandidateError,
    'only one failover per request chain',
  );
  // A follow-up continuation request after the failover success stays on b.
  const cont = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 2), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'continuation', thinkingLevel: 'off', state: { ...out.state!, offer: 'fake-b', candidateIndex: 1, modelId: 'b', thinking: 'low' } as PiRouteState },
  });
  assert.equal(cont.model.id, 'b');
});

test('retry on a plain server error does not switch models', () => {
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '500 internal error' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'a');
  assert.equal(out.state?.retried, false);
});

test('retry without a failed record never invents a fallback', () => {
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState() },
    }),
    NoCandidateError,
  );
});

test('classifyFailure distinguishes 429, overflow, abort, partial, limits, other', () => {
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'rate_limit_error: please slow down' }), 'rate-limit');
  // Spaced wording has no numeric status code and must still be rate-limit.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'rate limit exceeded' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'Rate Limit: slow down' }), 'rate-limit');
  // Explicit status contexts count as rate-limit.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'status 429 returned' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP 429: too busy' }), 'rate-limit');
  // A bare number inside an identifier or a non-limit status is not a 429.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '503 service unavailable (request id: 429)' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'error 500 upstream, request-429-retry later' }), 'other');
  // Explicit non-limit causes win even when an id happens to contain 429.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '401 unauthorized (request id: 429)' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '403 forbidden: region not allowed, id 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'prompt too long, maximum context length exceeded' }), 'overflow');
  assert.equal(classifyFailure({ stopReason: 'aborted' }), 'aborted');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'insufficient_quota' }), 'non-retryable-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '500 server error' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 too many', content: [{ type: 'text', text: 'half done' }] }), 'partial');
  // Host-retryable is not the same as router-switchable: plain overload and
  // capacity wording must never trigger a paid fallback.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '503 Service temporarily unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'model is at capacity' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'provider overloaded' }), 'other');
  // A response-header field name is not a rate-limit failure cause, and an
  // explicit non-429 status wins over stray limit wording in the same text.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '503 service unavailable; x-ratelimit-remaining: 42' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'x-ratelimit-remaining: 42' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '500 rate limit exceeded' }), 'other');
});

test('a retry arriving after the short header window does not re-record the default cooldown', () => {
  const cooldown = new CooldownStore(60000);
  // message_end observed the 429 with Retry-After 1s.
  const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, 1000, T0);
  assert.equal(key, 'fake/a');
  // The host waited longer than the 1s window before issuing retry.
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } };
  const out = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 2000), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'b');
  assert.equal(cooldown.remainingMs('fake/a', T0 + 2000), 0, 'same failure event must not be re-cooled with the 60s default');
  // Expiry recovery: a fresh turn after the header window re-selects a.
  const recovered = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 2000), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(recovered.model.id, 'a');
  // A genuinely new failure after recovery cools again (message_end path).
  observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, undefined, T0 + 2000);
  assert.equal(cooldown.isCooling('fake/a', T0 + 2000), true);
});

test('provider alias: decision model uses the actual registry provider, not the logical offer provider', () => {
  const out = decideRoute({
    policy, routeName: 'alias-code', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  // Registry returns provider "fake" for lookup alias "alias"; the
  // decision record must name the physical identity branch state uses.
  assert.equal(out.decision.model, 'fake/a');
  assert.equal(out.state?.provider, 'fake');
  assert.equal(decisionForBranch(out.decision, out.state), out.decision, '/routes must keep the failover/skip explanation for aliased offers');
});

test('retry rejects a failed model that does not match branch state', () => {
  const cooldown = new CooldownStore();
  const failed = { model: { provider: 'fake', id: 'x', thinkingLevelMap: { ...MAP } } as unknown as PhysicalModel, thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } };
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
    }),
    NoCandidateError,
  );
  assert.equal(cooldown.isCooling('fake/x', T0), false);
});

test('retry rejects an undeclared failed model even without branch state', () => {
  const failed = { model: { provider: 'fake', id: 'x', thinkingLevelMap: { ...MAP } } as unknown as PhysicalModel, thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '500 internal error' } };
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', failed },
    }),
    NoCandidateError,
  );
});

test('retry without branch state never invents a fallback', () => {
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } };
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', failed },
    }),
    NoCandidateError,
  );
});

test('retried free dispatch is blocked when consent was revoked', () => {
  const state = baseState({ route: 'narrate', offer: 'fake-free-c', modelId: 'c:free', candidateIndex: 0, thinking: 'off' });
  const failed = { model: model('c:free'), thinkingLevel: 'off', message: { stopReason: 'error', errorMessage: '500 internal error' } };
  assert.throws(
    () => decideRoute({
      policy, routeName: 'narrate', now, registry: registry(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state, failed },
    }),
    NoCandidateError,
  );
});

test('rate-limited free dispatch advances past a revoked free candidate', () => {
  const state = baseState({ route: 'narrate', offer: 'fake-free-c', modelId: 'c:free', candidateIndex: 0, thinking: 'off' });
  const failed = { model: model('c:free'), thinkingLevel: 'off', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } };
  const out = decideRoute({
    policy, routeName: 'narrate', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state, failed },
  });
  assert.equal(out.model.id, 'b');
});

test('continuation after failover preserves the paid-fallback explanation', () => {
  const cooldown = new CooldownStore();
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.state?.failoverFrom, 'fake/a');
  const cont = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 2), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'continuation', thinkingLevel: 'off', state: out.state },
  });
  assert.equal(cont.model.id, 'b');
  assert.equal(cont.decision.failoverFrom, 'fake/a', 'the failover budget must survive the tool continuation for /routes');
  // The branched state must keep both markers so the diagnostics gate below matches.
  assert.equal(cont.state?.failoverFrom, 'fake/a');
  assert.equal(cont.state?.retried, true);
});

test('retry rejects when the branch candidate identity no longer matches', () => {
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } };
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState({ candidateIndex: 1, offer: 'fake-b', modelId: 'b' }), failed },
    }),
    NoCandidateError,
  );
});

test('non-reasoning physical models clamp thinking to off like the host', () => {
  const plain: PhysicalModel = { provider: 'fake', id: 'a', reasoning: false };
  const out = clampThinking(plain, 'high', 'high');
  assert.equal(out.level, 'off');
  assert.equal(out.clamped, true);
});

test('continuation prefers the actual dispatched thinking over stale state', () => {
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: {
      reason: 'continuation', thinkingLevel: 'off', state: baseState(),
      previous: { model: model('a'), thinkingLevel: 'off' },
    },
  });
  assert.equal(out.model.id, 'a');
  assert.equal(out.thinkingLevel, 'off');
  assert.equal(out.state?.thinking, 'off');
});

test('direct reuses a legal previous model without producing state', () => {
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'direct', thinkingLevel: 'off', previous: { model: model('b'), thinkingLevel: 'low' } },
  });
  assert.equal(out.model.id, 'b');
  assert.equal(out.state, undefined);
});

test('direct fails loudly when nothing is usable', () => {
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: { find: () => undefined, hasAuth: () => false },
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'direct', thinkingLevel: 'off', previous: { model: model('a'), thinkingLevel: 'high' } },
    }),
    NoCandidateError,
  );
});

test('explicit user thinking overrides the offer default', () => {
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent, explicitThinking: true,
    request: { reason: 'user', thinkingLevel: 'low' },
  });
  assert.equal(out.thinkingLevel, 'low');
});

test('default off is not treated as an explicit thinking override', () => {
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown: new CooldownStore(), consent: noConsent, explicitThinking: false,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(out.thinkingLevel, 'high');
});

test('message-end observation cools a verified 429 with its Retry-After', () => {
  const cooldown = new CooldownStore(60000);
  const key = observeAssistantMessageForCooldown(
    cooldown,
    { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' },
    1000,
    T0,
  );
  assert.equal(key, 'fake/a');
  assert.equal(cooldown.remainingMs('fake/a', T0), 1000, 'header duration must win over the 60s default');
  assert.equal(cooldown.remainingMs('fake/b', T0), 0, 'unrelated models must not cool');
});

test('message-end observation never cools non-limit, partial, or unattributed messages', () => {
  const cooldown = new CooldownStore();
  assert.equal(observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '503 unavailable', provider: 'fake', model: 'a' }, undefined, T0), undefined);
  assert.equal(observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', content: [{ type: 'text', text: 'half' }], provider: 'fake', model: 'a' }, undefined, T0), undefined);
  assert.equal(observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'route', model: 'code' }, undefined, T0), undefined);
  assert.equal(observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded' }, undefined, T0), undefined);
  assert.equal(cooldown.entries(T0).length, 0);
});

test('pending Retry-After is only usable for a fresh 429 response', () => {
  assert.equal(retryAfterMsForMessage({ status: 429, retryAfterMs: 2000, atMs: T0 }, T0 + 100), 2000);
  assert.equal(retryAfterMsForMessage({ status: 200, retryAfterMs: 2000, atMs: T0 }, T0 + 100), undefined);
  assert.equal(retryAfterMsForMessage({ status: 429, retryAfterMs: undefined, atMs: T0 }, T0 + 100), undefined);
  assert.equal(retryAfterMsForMessage({ status: 429, retryAfterMs: 2000, atMs: T0 }, T0 + 30_001), undefined);
  assert.equal(retryAfterMsForMessage(undefined, T0), undefined);
});

test('unsupported thinking levels clamp to a supported level with a note', () => {
  const clamped = clampThinking(model('a'), 'xhigh', 'high');
  assert.equal(clamped.level, 'high');
  assert.equal(clamped.clamped, true);
  const kept = clampThinking(model('a'), 'low', 'high');
  assert.equal(kept.level, 'low');
  assert.equal(kept.clamped, false);
});

// R1: any explicit non-429 status wins over a 429-looking fragment in the
// same text, so a mixed 503/429 failure must never trigger a paid fallback.
test('classifyFailure rejects mixed 429 and non-429 statuses', () => {
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '503 Service temporarily unavailable; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; status 503 returned' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'previously error 429 occurred; now status 503 unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'error 429 followed by HTTP 500' }), 'other');
  // Pure 429 signals stay rate-limit.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'status 429 returned' }), 'rate-limit');
});

// R1 reverse order: the non-429 status stands at the start of a later
// segment, with no status/http/error/code prefix of its own. Any segment
// separator form must still be recognized as an explicit non-429 status.
test('classifyFailure rejects a separator-led non-429 status after a 429 segment', () => {
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; 503 Service temporarily unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429, 503 Service temporarily unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429 | 503 Service temporarily unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429\n503 Service temporarily unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429 - 503 Service temporarily unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'rate limit exceeded; 503 Service temporarily unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 503 Service temporarily unavailable' }), 'other');
  // A bare identifier after a separator is not a segment status: the
  // existing identifier protections still apply.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 rate limit exceeded (request id: 429)' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'x-ratelimit-remaining: 42' }), 'other');
});

test('retry with a reverse mixed 429/503 failure keeps the model and cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: 'upstream error 429; 503 Service temporarily unavailable' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'a', 'reverse mixed-status failure must not switch candidates');
  assert.equal(cooldown.entries(T0).length, 0, 'reverse mixed-status failure must not cool any model');
  const fresh = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(fresh.model.id, 'a');
});

test('message-end observation with a reverse mixed 429/503 failure cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: 'upstream error 429; 503 Service temporarily unavailable', provider: 'fake', model: 'a' }, undefined, T0);
  assert.equal(key, undefined);
  assert.equal(cooldown.entries(T0).length, 0);
});

// Protocol status lines carry an explicit HTTP status context that bare
// segment parsing misses: the version between HTTP and the code is the
// status context, in either order, for HTTP/1.1 and HTTP/2 alike.
test('classifyFailure recognises HTTP protocol status lines in either order', () => {
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/1.1 503 Service Unavailable; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/2 503 Service Unavailable; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; HTTP/1.1 503 Service Unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; HTTP/2 503 Service Unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/1.1 429 Too Many Requests' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/2 429 Too Many Requests' }), 'rate-limit');
  // A protocol status line is a status context on its own, even bare.
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/1.1 429' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/2 429' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/1.1 503 Service Unavailable' }), 'other');
});

// A quantity description uses the same digits in a different context:
// a number followed by a counting unit and a per-time rate is an amount,
// not a status, and an identifier number is not a status either. Only a
// genuine segment status after such a quantity may still block failover.
test('classifyFailure does not treat a quantity or identifier number as a status', () => {
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100 requests per minute' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; 100 requests per minute' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'HTTP/1.1 429 Too Many Requests; 100 requests per minute' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100 per minute' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 503 requests per minute' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; request id: 503' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100 requests per minute; 503 Service Unavailable' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '503 Service Unavailable; 100 requests per minute' }), 'other');
});

test('retry with a protocol-version mixed 503/429 failure keeps the model and cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: 'HTTP/1.1 503 Service Unavailable; upstream error 429' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'a', 'protocol mixed-status failure must not switch candidates');
  assert.equal(cooldown.entries(T0).length, 0, 'protocol mixed-status failure must not cool any model');
  const fresh = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(fresh.model.id, 'a');
});

test('retry with a reversed HTTP/2 mixed 429/503 failure keeps the model and cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: 'upstream error 429; HTTP/2 503 Service Unavailable' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'a', 'reversed HTTP/2 mixed-status failure must not switch candidates');
  assert.equal(cooldown.entries(T0).length, 0, 'reversed HTTP/2 mixed-status failure must not cool any model');
});

test('retry with a 429 quantity description switches once and cools the failed model', () => {
  const cooldown = new CooldownStore(60000);
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 Too Many Requests; 100 requests per minute' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'b', 'a quantity description must not block a genuine 429 failover');
  assert.equal(cooldown.isCooling('fake/a', T0), true, 'a genuine 429 with a quantity description must cool the failed model');
  const fresh = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(fresh.model.id, 'b');
});

test('message-end observation with a protocol mixed failure cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: 'HTTP/1.1 503 Service Unavailable; upstream error 429', provider: 'fake', model: 'a' }, undefined, T0);
  assert.equal(key, undefined);
  assert.equal(cooldown.entries(T0).length, 0);
});

test('message-end observation with a 429 quantity description cools the failed model', () => {
  const cooldown = new CooldownStore(60000);
  const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 Too Many Requests; 100 requests per minute', provider: 'fake', model: 'a' }, undefined, T0);
  assert.equal(key, 'fake/a');
  assert.equal(cooldown.remainingMs('fake/a', T0), 60000);
});

// A standard reason phrase ("Request Timeout") starts with the same
// word as the counting unit ("requests"): the phrase must win, so a
// 408 status mixed with a 429 segment is not a rate limit in either
// order. A quantity rendering of the same digits ("408 requests per
// minute") is not a status and leaves a bare 429 as rate-limit. A
// non-standard phrase ("503 Service temporarily unavailable") keeps
// its existing segment handling in the same mixed shape.
test('classifyFailure treats standard reason phrases as status context ahead of quantity', () => {
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '408 Request Timeout; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; 408 Request Timeout' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '408 request timeout; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '408 Request-Timeout; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '431 Request Header Fields Too Large; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; 431 Request Header Fields Too Large' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '408 requests per minute; upstream error 429' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; 408 requests per minute' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '503 Service temporarily unavailable; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100 requests per minute' }), 'rate-limit');
});

// Every standard non-429 code/phrase pair mixed with a 429 segment
// must classify as other in either order; a quantity rendering of
// the same digits is an amount and leaves the 429 as rate-limit.
test('classifyFailure rejects every standard non-429 reason phrase mixed with 429', () => {
  for (const [rawCode, phrase] of Object.entries(STATUS_CODES)) {
    if (!phrase) continue;
    const code = Number(rawCode);
    if (code === 429 || !Number.isInteger(code)) continue;
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `${code} ${phrase}; upstream error 429` }), 'other', `${code} ${phrase} forward`);
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `upstream error 429; ${code} ${phrase}` }), 'other', `${code} ${phrase} reverse`);
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `${code} requests per minute; upstream error 429` }), 'rate-limit', `${code} requests per minute forward`);
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `upstream error 429; ${code} requests per minute` }), 'rate-limit', `${code} requests per minute reverse`);
  }
});

test('retry with a 408 Request Timeout mixed failure keeps the model and cools nothing', () => {
  for (const errorMessage of ['408 Request Timeout; upstream error 429', 'upstream error 429; 408 Request Timeout']) {
    const cooldown = new CooldownStore(60000);
    const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage } };
    const out = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
    });
    assert.equal(out.model.id, 'a', `408 mixed failure must not switch candidates: ${errorMessage}`);
    assert.equal(cooldown.entries(T0).length, 0, `408 mixed failure must not cool any model: ${errorMessage}`);
    const fresh = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'user', thinkingLevel: 'off' },
    });
    assert.equal(fresh.model.id, 'a', `fresh turn after 408 mixed failure still prefers a: ${errorMessage}`);
  }
});

// A percent quantity ("100%") followed by the word "Continue" in
// the next segment must not become HTTP 100: the standard phrase
// match is anchored in the original text of its own segment and
// can never span the percent sign, punctuation, or the segment
// separator, in either order. A non-standard "Request timed out"
// description is neither an explicit counting unit nor a rate,
// so the explicit 408 status it names stands in either order. A
// genuine standard phrase ("100 Continue") still counts as a
// status, and percent, slash-rate, decimal, and plural-count
// renderings of the same digits stay amounts.
test('classifyFailure keeps a percent quantity and a non-standard Request description in their own segments', () => {
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100%; continue after 60 seconds' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '100%; continue after 60 seconds; 429 Too Many Requests' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100%' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100/min' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100.5' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100 requests' }), 'rate-limit');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '429 Too Many Requests; 100 Continue' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '408 Request timed out; upstream error 429' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: 'upstream error 429; 408 Request timed out' }), 'other');
  assert.equal(classifyFailure({ stopReason: 'error', errorMessage: '408 Request timed out' }), 'other');
});

test('retry with a percent-quantity 429 mixed failure switches once and cools the failed model', () => {
  for (const errorMessage of ['429 Too Many Requests; 100%; continue after 60 seconds', '100%; continue after 60 seconds; 429 Too Many Requests']) {
    const cooldown = new CooldownStore(60000);
    const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage } };
    const out = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
    });
    assert.equal(out.model.id, 'b', `percent-quantity 429 must fail over once: ${errorMessage}`);
    assert.equal(cooldown.isCooling('fake/a', T0), true, `percent-quantity 429 must cool the failed model: ${errorMessage}`);
    const fresh = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'user', thinkingLevel: 'off' },
    });
    assert.equal(fresh.model.id, 'b', `fresh turn after percent-quantity 429 still avoids a: ${errorMessage}`);
  }
});

test('retry with a Request timed out mixed failure keeps the model and cools nothing', () => {
  for (const errorMessage of ['408 Request timed out; upstream error 429', 'upstream error 429; 408 Request timed out']) {
    const cooldown = new CooldownStore(60000);
    const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage } };
    const out = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
    });
    assert.equal(out.model.id, 'a', `timed-out mixed failure must not switch candidates: ${errorMessage}`);
    assert.equal(cooldown.entries(T0).length, 0, `timed-out mixed failure must not cool any model: ${errorMessage}`);
    const fresh = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'user', thinkingLevel: 'off' },
    });
    assert.equal(fresh.model.id, 'a', `fresh turn after timed-out mixed failure still prefers a: ${errorMessage}`);
  }
});

test('message-end observation with a percent-quantity 429 mixed failure cools the failed model', () => {
  for (const errorMessage of ['429 Too Many Requests; 100%; continue after 60 seconds', '100%; continue after 60 seconds; 429 Too Many Requests']) {
    const cooldown = new CooldownStore(60000);
    const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage, provider: 'fake', model: 'a' }, undefined, T0);
    assert.equal(key, 'fake/a', `percent-quantity observation must cool: ${errorMessage}`);
    assert.equal(cooldown.remainingMs('fake/a', T0), 60000, `percent-quantity observation window: ${errorMessage}`);
  }
});

test('message-end observation with a Request timed out mixed failure cools nothing', () => {
  for (const errorMessage of ['408 Request timed out; upstream error 429', 'upstream error 429; 408 Request timed out']) {
    const cooldown = new CooldownStore(60000);
    const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage, provider: 'fake', model: 'a' }, undefined, T0);
    assert.equal(key, undefined, `timed-out observation must not cool: ${errorMessage}`);
    assert.equal(cooldown.entries(T0).length, 0, `timed-out observation must not record a window: ${errorMessage}`);
  }
});

test('message-end observation with a 408 mixed failure cools nothing', () => {
  for (const errorMessage of ['408 Request Timeout; upstream error 429', 'upstream error 429; 408 Request Timeout']) {
    const cooldown = new CooldownStore(60000);
    const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage, provider: 'fake', model: 'a' }, undefined, T0);
    assert.equal(key, undefined, `408 mixed observation must not cool: ${errorMessage}`);
    assert.equal(cooldown.entries(T0).length, 0, `408 mixed observation must not record a window: ${errorMessage}`);
  }
});

// A complete rate expression is a quantity in either order: an
// explicit counting unit (singular, plural, or common abbreviation)
// joined by "per" or "/" to an explicit time unit, with optional
// spacing, in any case, or the same rate with no counting unit.
// A bare singular "Request" is never quantity evidence on its own,
// and an arbitrary word is never a counting or time unit.
test('classifyFailure treats a unified slash or per rate as a quantity in either order', () => {
  const rates = [
    '100 req/min', '100 reqs/min', '100 request/min', '100 requests/min', '100 REQ/MIN', '100 Req/Min',
    '100 req / min', '100 req/minutes', '100 req per minute', '100 request per minute', '100 requests per minute',
    '100 req-per-minute', '100 token/s', '100 tokens/s', '100 token/sec', '100 tokens per second',
    '100 token per second', '100 TOKEN/S', '100 token /s', '100 tokens / second', '100 tokens-per-second',
    '100 calls per hour', '100 messages / minute', '100 attempts per day', '100 users/hr',
    '100/min', '100 / min', '100/s', '100 per minute', '100 per second', '100 per hour',
  ];
  for (const rate of rates) {
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `429 Too Many Requests; ${rate}` }), 'rate-limit', `${rate} forward`);
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `${rate}; 429 Too Many Requests` }), 'rate-limit', `${rate} reverse`);
  }
});

test('classifyFailure does not treat an arbitrary word as a counting or time unit', () => {
  const nonRates = [
    '100 foo/min', '100 bananas/s', '100 widgets per minute', '100 req per fortnight', '100 req/xyz',
    '100 token per parsec', '100 req per minutesx', '100 request',
  ];
  for (const text of nonRates) {
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `429 Too Many Requests; ${text}` }), 'other', `${text} forward`);
    assert.equal(classifyFailure({ stopReason: 'error', errorMessage: `${text}; 429 Too Many Requests` }), 'other', `${text} reverse`);
  }
});

test('retry with a slash or per rate quantity switches once and cools the failed model', () => {
  for (const errorMessage of ['429 Too Many Requests; 100 req/min', '100 token/s; 429 Too Many Requests', '429 Too Many Requests; 100 tokens per second', '100 req per minute; 429 Too Many Requests']) {
    const cooldown = new CooldownStore(60000);
    const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage } };
    const out = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
    });
    assert.equal(out.model.id, 'b', `slash/per rate 429 must fail over once: ${errorMessage}`);
    assert.equal(cooldown.isCooling('fake/a', T0), true, `slash/per rate 429 must cool the failed model: ${errorMessage}`);
    const fresh = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'user', thinkingLevel: 'off' },
    });
    assert.equal(fresh.model.id, 'b', `fresh turn after slash/per rate 429 still avoids a: ${errorMessage}`);
  }
});

test('message-end observation with a slash or per rate quantity cools the failed model', () => {
  for (const errorMessage of ['429 Too Many Requests; 100 req/min', '100 token/s; 429 Too Many Requests']) {
    const cooldown = new CooldownStore(60000);
    const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage, provider: 'fake', model: 'a' }, undefined, T0);
    assert.equal(key, 'fake/a', `slash/per rate observation must cool: ${errorMessage}`);
    assert.equal(cooldown.remainingMs('fake/a', T0), 60000, `slash/per rate observation window: ${errorMessage}`);
  }
});

test('retry with an arbitrary-word rate keeps the model and cools nothing', () => {
  for (const errorMessage of ['429 Too Many Requests; 100 foo/min', '100 widgets per minute; 429 Too Many Requests']) {
    const cooldown = new CooldownStore(60000);
    const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage } };
    const out = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
    });
    assert.equal(out.model.id, 'a', `arbitrary-word rate must not switch candidates: ${errorMessage}`);
    assert.equal(cooldown.entries(T0).length, 0, `arbitrary-word rate must not cool any model: ${errorMessage}`);
    const fresh = decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'user', thinkingLevel: 'off' },
    });
    assert.equal(fresh.model.id, 'a', `fresh turn after arbitrary-word rate still prefers a: ${errorMessage}`);
  }
});

test('message-end observation with an arbitrary-word rate cools nothing', () => {
  for (const errorMessage of ['429 Too Many Requests; 100 foo/min', '100 widgets per minute; 429 Too Many Requests']) {
    const cooldown = new CooldownStore(60000);
    const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage, provider: 'fake', model: 'a' }, undefined, T0);
    assert.equal(key, undefined, `arbitrary-word rate observation must not cool: ${errorMessage}`);
    assert.equal(cooldown.entries(T0).length, 0, `arbitrary-word rate observation must not record a window: ${errorMessage}`);
  }
});

// R4: a retry whose failed message itself carries the virtual API id
// must be rejected before classification, cooling, or re-dispatch, even
// when the failed model record names a physical model.
test('retry rejects a virtual failed-message identity even for a physical failed model', () => {
  const cooldown = new CooldownStore(60000);
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded', api: 'pi-virtual' } };
  assert.throws(
    () => decideRoute({
      policy, routeName: 'code', now, registry: registry(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
    }),
    NoCandidateError,
    'virtual message identity must not enter the fallback path',
  );
  assert.equal(cooldown.entries(T0).length, 0, 'virtual message identity must not cool a physical model');
});

test('retry with a mixed 503/429 failure keeps the model and cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '503 Service temporarily unavailable; upstream error 429' } };
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'a', 'mixed-status failure must not switch candidates');
  assert.equal(cooldown.entries(T0).length, 0, 'mixed-status failure must not cool any model');
  // A fresh turn still prefers a: no paid candidate was consumed.
  const fresh = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(fresh.model.id, 'a');
});

test('message-end observation with a mixed 503/429 failure cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '503 Service temporarily unavailable; upstream error 429', provider: 'fake', model: 'a' }, undefined, T0);
  assert.equal(key, undefined);
  assert.equal(cooldown.entries(T0).length, 0);
});

// R2: an abnormal Retry-After header must fall back to the configured
// default (cooling the failed model for the default window) without
// breaking health building for unrelated routes.
test('abnormal Retry-After header cools with the default and does not break other routes', () => {
  const cooldown = new CooldownStore(60000);
  // 9999999999999 seconds cannot be represented as a Date deadline, so
  // header parsing yields no usable duration and observation falls back
  // to the configured default.
  const headerMs = retryAfterMsFromHeaders({ 'retry-after': '9999999999999' }, T0);
  assert.equal(headerMs, undefined);
  const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, headerMs, T0);
  assert.equal(key, 'fake/a');
  // Header-derived duration is rejected upstream; observation without a
  // usable header cools with the 60s default.
  assert.equal(cooldown.remainingMs('fake/a', T0), 60000);
  // Health building must not throw and must still describe cooling.
  const health = buildHealth(policy, cooldown, new Date(T0));
  assert.equal(health['fake-a']?.status, 'cooldown');
  // An unrelated route still resolves through the same cooldown store.
  const out = decideRoute({
    policy, routeName: 'code', now, registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(out.model.id, 'b');
});

test('buildHealth skips unrepresentable deadlines instead of throwing', () => {
  const cooldown = new CooldownStore(60000);
  // Poison the store with the old unvalidated header value pattern via a
  // direct huge duration: after the fix this falls back to the default,
  // so health must still build without a RangeError.
  cooldown.record('fake/a', T0, 9999999999999000);
  assert.doesNotThrow(() => buildHealth(policy, cooldown, new Date(T0)));
  const health = buildHealth(policy, cooldown, new Date(T0));
  assert.equal(health['fake-a']?.status, 'cooldown');
  assert.equal(cooldown.remainingMs('fake/a', T0), 60000);
});

// R3: a duplicate finished-message notification for the same failure must
// not extend the cooldown, before or after the window expires.
test('duplicate message-end notification for the same failure does not extend cooldown', () => {
  const cooldown = new CooldownStore(60000);
  const first = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, 1000, T0);
  assert.equal(first, 'fake/a');
  assert.equal(cooldown.remainingMs('fake/a', T0), 1000);
  // Duplicate notification arrives without a header while still cooling.
  const dupInside = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, undefined, T0 + 500);
  assert.equal(dupInside, 'fake/a');
  assert.equal(cooldown.remainingMs('fake/a', T0 + 500), 500, 'duplicate inside the window must not inflate to the 60s default');
  // Duplicate notification arrives after the window already expired.
  const dupAfter = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, undefined, T0 + 2000);
  assert.equal(dupAfter, 'fake/a');
  assert.equal(cooldown.remainingMs('fake/a', T0 + 2000), 0, 'duplicate after expiry must not re-record');
});

test('a real re-dispatch clears the observation so a new failure cools again', () => {
  const cooldown = new CooldownStore(60000);
  observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, 1000, T0);
  // A fresh user turn after expiry re-dispatches a.
  const fresh = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 2000), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(fresh.model.id, 'a');
  // The new dispatch's failure can be observed anew with the default.
  observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, undefined, T0 + 2000);
  assert.equal(cooldown.remainingMs('fake/a', T0 + 2000), 60000);
  assert.equal(cooldown.isCooling('fake/a', T0 + 2000), true);
});

test('same-model re-dispatch on retry clears the observation for the next failure', () => {
  const cooldown = new CooldownStore(60000);
  observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, 1000, T0);
  assert.equal(cooldown.hasObserved('fake/a'), true);
  // Host retries a non-limit failure: the router re-dispatches a itself.
  const failed = { model: model('a'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '500 internal error' } };
  const out = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 1500), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'retry', thinkingLevel: 'off', state: baseState(), failed },
  });
  assert.equal(out.model.id, 'a');
  // That re-dispatch is a new dispatch: its later 429 must be observable.
  observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, undefined, T0 + 1500);
  assert.equal(cooldown.remainingMs('fake/a', T0 + 1500), 60000);
});

test('dispatching another model does not clear the failed model observation', () => {
  const cooldown = new CooldownStore(60000);
  observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, 1000, T0);
  // A fresh turn while a is cooling dispatches b, not a.
  const fresh = decideRoute({
    policy, routeName: 'code', now: new Date(T0 + 100), registry: registry(),
    cooldown, consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(fresh.model.id, 'b');
  // A duplicate notification for a must still be deduplicated.
  observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'a' }, undefined, T0 + 100);
  assert.equal(cooldown.remainingMs('fake/a', T0 + 100), 900);
});

// R4: a virtual model sharing a provider with physical models must never
// be selected. Identity is the host API value (pi-virtual), not the
// provider name.
function virtualModel(id: string): PhysicalModel {
  return { provider: 'fake', id, api: 'pi-virtual', reasoning: true, thinkingLevelMap: { ...MAP } } as PhysicalModel;
}

function registryWithVirtual() {
  return {
    find: (provider: string, id: string) => (id === 'v' ? virtualModel(id) : (ALL.has(id) ? model(id) : undefined)),
    hasAuth: (_provider: string, _id: string) => true,
  };
}

test('user skips a virtual candidate sharing the provider and picks the physical fallback', () => {
  const out = decideRoute({
    policy, routeName: 'virtual-shared', now, registry: registryWithVirtual(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'user', thinkingLevel: 'off' },
  });
  assert.equal(out.model.id, 'b');
  assert.equal(out.state?.offer, 'fake-b');
  assert.equal(out.model.api, undefined, 'dispatched model must be physical');
});

test('continuation with a virtual previous is rejected', () => {
  const state = baseState({ route: 'virtual-shared', offer: 'fake-virtual-v', candidateIndex: 0, provider: 'fake', modelId: 'v' });
  assert.throws(
    () => decideRoute({
      policy, routeName: 'virtual-shared', now, registry: registryWithVirtual(),
      cooldown: new CooldownStore(), consent: noConsent,
      request: { reason: 'continuation', thinkingLevel: 'off', state, previous: { model: virtualModel('v'), thinkingLevel: 'high' } },
    }),
    NoCandidateError,
  );
});

test('retry with a virtual failed model is rejected without cooling or switching', () => {
  const cooldown = new CooldownStore(60000);
  const state = baseState({ route: 'virtual-shared', offer: 'fake-virtual-v', candidateIndex: 0, provider: 'fake', modelId: 'v' });
  assert.throws(
    () => decideRoute({
      policy, routeName: 'virtual-shared', now, registry: registryWithVirtual(),
      cooldown, consent: noConsent,
      request: { reason: 'retry', thinkingLevel: 'off', state, failed: { model: virtualModel('v'), thinkingLevel: 'high', message: { stopReason: 'error', errorMessage: '429 rate limit exceeded' } } },
    }),
    NoCandidateError,
  );
  assert.equal(cooldown.entries(T0).length, 0, 'virtual failure must not cool a physical model');
});

test('direct with a virtual previous does not reuse it and re-selects physically', () => {
  const out = decideRoute({
    policy, routeName: 'virtual-shared', now, registry: registryWithVirtual(),
    cooldown: new CooldownStore(), consent: noConsent,
    request: { reason: 'direct', thinkingLevel: 'off', previous: { model: virtualModel('v'), thinkingLevel: 'high' } },
  });
  assert.equal(out.model.id, 'b');
  assert.equal(out.state, undefined);
});

test('message-end observation for a virtual model cools nothing', () => {
  const cooldown = new CooldownStore(60000);
  const key = observeAssistantMessageForCooldown(cooldown, { stopReason: 'error', errorMessage: '429 rate limit exceeded', provider: 'fake', model: 'v', api: 'pi-virtual' } as Parameters<typeof observeAssistantMessageForCooldown>[1], undefined, T0);
  assert.equal(key, undefined);
  assert.equal(cooldown.entries(T0).length, 0);
});

// R5: branch decision cache must match thinking, policy revision and
// candidate position as well as offer, model and failover origin.
test('decisionForBranch rejects thinking, policy and position mismatches', () => {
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
  assert.equal(decisionForBranch(decision, { ...branch, thinking: 'high' }), undefined, 'different thinking must not reuse the decision');
  assert.equal(decisionForBranch(decision, { ...branch, policyRev: 'rev-2' }), undefined, 'different policy revision must not reuse the decision');
  assert.equal(decisionForBranch(decision, { ...branch, candidateIndex: 0 }), undefined, 'different candidate position must not reuse the decision');
});
