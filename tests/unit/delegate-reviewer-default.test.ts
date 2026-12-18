/**
 * Shipped default profile reviewer routing (offline, faux provider):
 * a structured reviewer first dispatch without a per-item model routes to
 * the weak tier from profiles/default.yaml (never auto-upgraded to strong),
 * explicit overrides still win, custom profiles without a reviewer default
 * stay rejected, and the host runs a first reviewer child on weak.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import {
  planDelegateRequests, preflightDelegateRequests, resolveDelegateRoute,
  type DelegateRequest, type DelegateRuntime,
} from '../../src/harness/delegate.ts';
import { loadProfile, validateProfile, type Profile } from '../../src/harness/profile.ts';
import { readDelegates } from '../../src/harness/home.ts';

function loadDefaultProfile(): Profile {
  return loadProfile(new URL('../../profiles/default.yaml', import.meta.url).pathname);
}

// Offline runtime without a models registry check, like the real CLI route
// resolution: only configured-model resolution, no provider availability.
function offlineRuntime(profile: Profile): DelegateRuntime {
  return {
    models: undefined as never,
    cwd: process.cwd(),
    resolveTier: () => undefined,
    resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
  };
}

function textOfMessage(m: any): string {
  if (typeof m?.content === 'string') return m.content;
  return Array.isArray(m?.content)
    ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('')
    : '';
}

test('shipped default profile routes the first structured reviewer dispatch to weak', () => {
  const profile = loadDefaultProfile();
  assert.equal(profile.roles?.reviewer?.model, 'weak');
  assert.deepEqual(Object.keys(profile.roles ?? {}), ['reviewer'], 'only the reviewer default is shipped');
  assert.equal(validateProfile(profile).filter((p) => p.code === 'role').length, 0);

  const resolved = resolveDelegateRoute({ role: 'reviewer' }, { profile });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  if (resolved.ok) {
    assert.equal(resolved.modelName, 'weak');
    assert.equal(resolved.provider, profile.tiers.weak!.provider);
    assert.equal(resolved.modelId, profile.tiers.weak!.model);
    assert.notEqual(resolved.modelId, profile.tiers.strong!.model, 'reviewer must not auto-upgrade to strong');
    // No role thinking is shipped, so the weak tier default thinking applies.
    assert.equal(resolved.thinking, profile.tiers.weak!.thinking);
  }

  const rt = offlineRuntime(profile);
  const request: DelegateRequest = { id: 'review', task: 'review the change', role: 'reviewer', structured: true };
  assert.deepEqual(preflightDelegateRequests([request], rt), []);
  const planned = planDelegateRequests([request], rt);
  assert.deepEqual(planned.errors, []);
  assert.equal(planned.plans[0]!.tier, 'weak');
  assert.equal(planned.plans[0]!.ref?.modelName, 'weak');
});

test('explicit model still wins and a custom profile without the reviewer default stays rejected', () => {
  const profile = loadDefaultProfile();
  // Explicit overrides keep winning over the shipped role default.
  const strong = resolveDelegateRoute({ role: 'reviewer', model: 'strong' }, { profile });
  assert.equal(strong.ok, true, JSON.stringify(strong));
  if (strong.ok) assert.equal(strong.modelId, profile.tiers.strong!.model);
  const strongLow = resolveDelegateRoute({ role: 'reviewer', model: 'strong', thinking: 'low' }, { profile });
  assert.equal(strongLow.ok, true, JSON.stringify(strongLow));
  if (strongLow.ok) assert.equal(strongLow.thinking, 'low');

  // A custom profile that does not ship the reviewer default is still
  // rejected instead of silently falling back to some tier.
  for (const custom of [{ ...profile, roles: undefined }, { ...profile, roles: {} }] as Profile[]) {
    const missing = resolveDelegateRoute({ role: 'reviewer' }, { profile: custom });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /未配置默认模型/);
    assert.ok(preflightDelegateRequests([{ id: 'r', task: 't', role: 'reviewer', structured: true }], offlineRuntime(custom)).length > 0);
  }
  // Unknown roles and unconfigured models still fail closed.
  const unknown = resolveDelegateRoute({ role: 'ghost' }, { profile });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.error, /未知角色/);
  const ghost = resolveDelegateRoute({ role: 'reviewer', model: 'not-configured' }, { profile });
  assert.equal(ghost.ok, false);
  if (!ghost.ok) assert.match(ghost.error, /未配置的模型/);
  // Ordinary structured scout stays strict under the default profile; the
  // workflow weak fallback is a separate path and is untouched here.
  assert.ok(preflightDelegateRequests([{ id: 's', task: 't', role: 'scout', structured: true }], offlineRuntime(profile))
    .some((e) => /未配置默认模型/.test(e)));
});

test('real host dispatches a first reviewer without an explicit model on weak', { timeout: 30_000 }, async () => {
  // Faux tiers with the same semantics as the shipped default: roles
  // reviewer -> weak, so the host test proves the fixed first-dispatch path
  // end to end (the shipped yaml itself is asserted in the tests above).
  const profile: Profile = {
    profile: 1,
    id: 'reviewer-default-host',
    tiers: {
      weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
      strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
      local: null,
    },
    judge: { provider: 'faux', model: 'strong-model' },
    roles: { reviewer: { model: 'weak' } },
  };
  const dir = mkdtempSync(join(tmpdir(), 'delegate-reviewer-default-'));
  const home = join(dir, 'data');
  const faux = fauxProvider({ models: [
    { id: 'weak-model', reasoning: true },
    { id: 'strong-model', reasoning: true },
  ] });
  const models = createModels();
  models.setProvider(faux.provider);
  const rt: DelegateRuntime = {
    models,
    cwd: dir,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req) => resolveDelegateRoute(req, { profile, models }),
  };
  const seenModels: string[] = [];
  const factory = async (ctx: any, _opts: any, _state: any, model: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? textOfMessage(users[users.length - 1]) : '';
    const toolResults = msgs.filter((m) => m?.role === 'toolResult');
    if (lastUser.includes('REVIEW_FIRST_DISPATCH_TASK')) {
      seenModels.push(String(model?.id ?? '?'));
      return fauxAssistantMessage([fauxText('REVIEW_VERDICT: PASS\nREVIEW_CONCLUSION: first dispatch review passed')]);
    }
    if (toolResults.some((t) => t?.toolName === 'delegate')) {
      return fauxAssistantMessage([fauxText('REVIEW_HOST_DONE')]);
    }
    return fauxAssistantMessage([fauxToolCall('delegate', {
      // No model/thinking on purpose: this is the first dispatch that used
      // to fail under the shipped default profile.
      tasks: [{ id: 'review', task: 'REVIEW_FIRST_DISPATCH_TASK review the change', role: 'reviewer' }],
    }, { id: 'd1' })], { stopReason: 'toolUse' });
  };
  faux.setResponses(Array.from({ length: 8 }, () => factory));
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    const r = await session.ask('review it');
    assert.equal(r.status, 'ok', r.error);
    assert.equal(r.answer, 'REVIEW_HOST_DONE');
    assert.deepEqual(seenModels, ['weak-model'], 'reviewer child must run on weak, not strong');

    const delegateResult = r.events.filter((e) => e.type === 'tool.result')
      .find((e) => (e.payload as any).name === 'delegate');
    assert.ok(delegateResult, 'delegate tool result must exist');
    const delegateText = String((delegateResult.payload as any).text);
    assert.ok(delegateText.includes('role=reviewer'));
    assert.ok(delegateText.includes('REVIEW_VERDICT: PASS'));
    assert.equal(readDelegates(home).length, 1, 'exactly one reviewer child exists');

    // The structured progress carries the reviewer child's actual weak model and verdict.
    const reviewProgress = r.events.filter((e) => e.type === 'task.progress'
      && (e.payload as any).id === 'review');
    assert.ok(reviewProgress.some((e) => (e.payload as any).role === 'reviewer'
      && (e.payload as any).model === 'faux/weak-model'
      && (e.payload as any).terminal === 'ok'
      && String((e.payload as any).text ?? '').includes('REVIEW_VERDICT: PASS')),
      JSON.stringify(reviewProgress.map((e) => e.payload)));
  } finally {
    await session?.close().catch(() => {});
  }
});
