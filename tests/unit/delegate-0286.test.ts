/**
 * 0286 review fixes for 0285 (offline, faux provider, real durable + SQLite):
 * Goal rejection clearing is sequential and keyed by stable id plus the
 * original-task fingerprint (routing and deliverables may change on retry);
 * an explicit weak tier survives normalization and is never overridden by a
 * role default; background finalize validates every guide's own answer and
 * keeps the failing guide's answer entry as the failure reference.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import {
  normalizeDelegateArgs, planDelegateRequests, resolveDelegateRoute, type DelegateRuntime,
} from '../../src/harness/delegate.ts';
import { auditGoalDelegation } from '../../src/harness/goal.ts';
import { delegateCallTaskMeta, delegateTaskFingerprint, liveEntryToolEvents, newTools } from '../../src/harness/stream.ts';
import { toolEventsFrom } from '../../src/harness/transcript.ts';
import type { Profile } from '../../src/harness/profile.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1,
  id: 'review-0286-test',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  models: {
    muse: { provider: 'faux', model: 'muse-model', thinking: 'medium' },
    plain: { provider: 'faux', model: 'plain-model', thinking: 'off' },
  },
  roles: {
    scout: { model: 'weak', thinking: 'low', prompt: '先定位事实，再给最短结论。' },
    reviewer: { model: 'strong', thinking: 'high' },
    designer: { model: 'muse', thinking: 'medium' },
  },
};

function testModels() {
  const faux = fauxProvider({ models: [
    { id: 'weak-model', reasoning: true },
    { id: 'strong-model', reasoning: true },
    { id: 'muse-model', reasoning: true },
    { id: 'plain-model', reasoning: false },
  ] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

function testRuntime(models: ReturnType<typeof testModels>['models'], cwd: string): DelegateRuntime {
  return {
    models,
    cwd,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req) => resolveDelegateRoute(req, { profile, models }),
  };
}

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

// ---------------------------------------------------------------------------
// Goal audit: sequential (id, original-task fingerprint) correction
// ---------------------------------------------------------------------------

const delegateCall = (callId: string, tasks: unknown[]) => ({
  type: 'tool.called',
  payload: { name: 'delegate', call_id: callId, args: JSON.stringify({ tasks }) },
});
const delegateResult = (callId: string, text: string, isError = false) => ({
  type: 'tool.result',
  payload: { name: 'delegate', call_id: callId, is_error: isError, text },
});
const terminal = (callId: string, id: string, index: number, phase = 'ok') => ({
  type: 'task.progress',
  payload: { kind: 'task', id, index, callId, phase, terminal: phase },
});
const rejection = (callId: string, task: unknown) => [
  delegateCall(callId, [task]),
  delegateResult(callId, '未知角色或参数无效', true),
];
const success = (callId: string, task: unknown, id = 'search') => [
  delegateCall(callId, [task]),
  delegateResult(callId, `#1 完成 · id=${id} · role=scout · weak · m · thinking=low · 终态=ok\n${id} done`),
  terminal(callId, id, 0),
];

test('Goal audit: a success before a rejection does not clear it; a later correction does', () => {
  const task = { id: 'search', task: 'find the bug', role: 'scout' };
  // Success first, rejection second: the earlier success must not erase the
  // later rejection (the old set-difference cleared it either way).
  const before = auditGoalDelegation([...success('d1', task), ...rejection('d2', task)]);
  assert.deepEqual(before.rejectedIds, ['search'], 'earlier success must not clear a later rejection');
  assert.equal(before.unverified, true);
  assert.equal(before.failed, false);

  // The same rejection followed by a correction clears it.
  const after = auditGoalDelegation([...rejection('d1', task), ...success('d2', task)]);
  assert.deepEqual(after.rejectedIds, []);
  assert.equal(after.unverified, false);

  // Rejection, correction, then a fresh rejection: only the last one is pending.
  const again = auditGoalDelegation([...rejection('d1', task), ...success('d2', task), ...rejection('d3', task)]);
  assert.deepEqual(again.rejectedIds, ['search'], 'a rejection after the correction is a new pending rejection');
  assert.equal(again.unverified, true);
});

test('Goal audit: same id with a different task text does not clear; routing and deliverables may change', () => {
  const original = { id: 'search', task: 'find the bug', role: 'ghost' };
  // Same stable id, different original task: not the same task, clears nothing.
  const swapped = auditGoalDelegation([
    ...rejection('d1', original),
    ...success('d2', { id: 'search', task: 'write the docs instead', role: 'scout' }),
  ]);
  assert.deepEqual(swapped.rejectedIds, ['search'], 'same id but different task text must not clear the rejection');
  assert.equal(swapped.unverified, true);

  // Same task text, retry adjusts routing (role/model/thinking) and adds
  // deliverables: this is the same task and clears the rejection.
  const retried = auditGoalDelegation([
    ...rejection('d1', original),
    ...success('d2', {
      id: 'search', task: 'find the bug', role: 'scout', model: 'muse', thinking: 'medium',
      deliverables: ['report.md'],
    }),
  ]);
  assert.deepEqual(retried.rejectedIds, [], 'routing change plus added deliverables on the same task text clears');
  assert.equal(retried.unverified, false);

  // Changing forbidden constraints is not routing or deliverables: the
  // fingerprint changes and nothing is cleared.
  const forbiddenChanged = auditGoalDelegation([
    ...rejection('d1', original),
    ...success('d2', { id: 'search', task: 'find the bug', role: 'scout', forbidden: ['README.md'] }),
  ]);
  assert.deepEqual(forbiddenChanged.rejectedIds, ['search'], 'changed forbidden constraints are a different task fingerprint');
});

test('Goal audit: a correction without a recorded fingerprint clears nothing; recorded fingerprints clear', () => {
  // Truncated args with recorded ids but no fingerprints: identity is
  // unverifiable, so the rejection stays pending (conservative).
  const noFingerprint = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: 'truncated', task_count: 1, task_ids: ['search'] } },
    delegateResult('d1', '参数无效', true),
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd2', args: 'truncated', task_count: 1, task_ids: ['search'] } },
    delegateResult('d2', '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done'),
    terminal('d2', 'search', 0),
  ]);
  assert.deepEqual(noFingerprint.rejectedIds, ['search'], 'without fingerprints the same task cannot be proven');

  const fingerprint = delegateTaskFingerprint({ id: 'search', task: 'find the bug', role: 'scout' });
  const recorded = (callId: string, text: string, isError: boolean) => ({
    type: 'tool.called',
    payload: {
      name: 'delegate', call_id: callId, args: 'truncated',
      task_count: 1, task_ids: ['search'], task_fingerprints: [fingerprint],
    },
  });
  const withFingerprint = auditGoalDelegation([
    recorded('d1', '参数无效', true),
    delegateResult('d1', '参数无效', true),
    recorded('d2', '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done', false),
    delegateResult('d2', '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done'),
    terminal('d2', 'search', 0),
  ]);
  assert.deepEqual(withFingerprint.rejectedIds, [], 'recorded fingerprints carry the correction through truncated args');
  assert.equal(withFingerprint.unverified, false);
});

test('delegateTaskFingerprint: routing and deliverables excluded, task text and forbidden included', () => {
  const base = delegateTaskFingerprint({ id: 'a', task: 'do it', role: 'scout', model: 'weak', thinking: 'low' });
  const rerouted = delegateTaskFingerprint({
    id: 'a', task: 'do it', role: 'reviewer', model: 'strong', thinking: 'high', deliverables: ['x.md'],
  });
  assert.equal(rerouted, base, 'role/model/thinking/deliverables changes keep the fingerprint');
  assert.equal(delegateTaskFingerprint('do it'), base, 'legacy string and structured forms of the same task match');
  assert.notEqual(delegateTaskFingerprint({ id: 'a', task: 'do something else', role: 'scout' }), base);
  assert.notEqual(delegateTaskFingerprint({ id: 'a', task: 'do it', role: 'scout', forbidden: ['y'] }), base);
  assert.equal(delegateTaskFingerprint({ id: 'b', task: 'do it', role: 'scout' }), base, 'the stable id is the identity key, not part of the content fingerprint');
});

test('delegate meta plumbing: fingerprints ride beside truncated args on every live/rescan path', () => {
  const tasks = ['a', 'b', 'c'].map((id) => ({ id, task: `long task ${id} ${'x'.repeat(200)}`, role: 'scout' }));
  assert.ok(JSON.stringify({ tasks }).length > 500);
  const meta = delegateCallTaskMeta({ tasks })!;
  assert.equal(meta.taskFingerprints.length, 3);
  assert.equal(new Set(meta.taskFingerprints).size, 3, 'distinct tasks, distinct fingerprints');

  const entries = [
    { id: 'e1', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'd1', name: 'delegate', arguments: { tasks } }] }] },
    { id: 'e2', model: [{ role: 'toolResult', toolCallId: 'd1', toolName: 'delegate', isError: false, content: [{ type: 'text', text: 'ok' }] }] },
  ];
  const rescan = toolEventsFrom(entries).find((e) => e.kind === 'call')!;
  assert.equal(rescan.kind, 'call');
  if (rescan.kind === 'call') {
    assert.equal(rescan.args.length, 500, 'UI args stay truncated');
    assert.deepEqual(rescan.taskFingerprints, meta.taskFingerprints);
  }
  const live = liveEntryToolEvents(entries).find((e) => e.kind === 'call')!;
  assert.equal(live.kind, 'call');
  if (live.kind === 'call') assert.deepEqual(live.taskFingerprints, meta.taskFingerprints);
  const fromLiveTools = newTools({ tools: [{ callId: 'd1', name: 'delegate', args: { tasks } }] }, new Set());
  assert.deepEqual(fromLiveTools[0]!.taskFingerprints, meta.taskFingerprints);
});

// ---------------------------------------------------------------------------
// Explicit weak tier: preserved through normalization, never overridden
// by a role default; implicit tier still lets the role route.
// ---------------------------------------------------------------------------

test('explicit weak tier survives normalization and is not overridden by a strong role default', () => {
  const { models } = testModels();
  const rt = testRuntime(models, tmpdir());

  const explicitWeak = normalizeDelegateArgs({ tier: 'weak', role: 'reviewer', tasks: ['legacy review task'] });
  assert.equal(explicitWeak.error, undefined);
  assert.equal(explicitWeak.requests[0]!.tier, 'weak');
  assert.equal(explicitWeak.requests[0]!.tierExplicit, true, 'explicit weak is recorded as explicit');
  const weakPlan = planDelegateRequests(explicitWeak.requests, rt);
  assert.deepEqual(weakPlan.errors, []);
  assert.equal(weakPlan.plans[0]!.ref?.modelId, 'weak-model', 'explicit weak keeps the weak route');
  assert.equal(weakPlan.plans[0]!.tier, 'weak');

  const implicit = normalizeDelegateArgs({ role: 'reviewer', tasks: ['legacy review task'] });
  assert.equal(implicit.requests[0]!.tierExplicit, false, 'an absent tier stays implicit');
  const implicitPlan = planDelegateRequests(implicit.requests, rt);
  assert.equal(implicitPlan.plans[0]!.ref?.modelId, 'strong-model', 'implicit tier lets the reviewer role route win');
  assert.equal(implicitPlan.plans[0]!.tier, 'strong');

  const explicitStrong = normalizeDelegateArgs({ tier: 'strong', role: 'scout', tasks: ['legacy scout task'] });
  assert.equal(explicitStrong.requests[0]!.tierExplicit, true);
  const strongPlan = planDelegateRequests(explicitStrong.requests, rt);
  assert.equal(strongPlan.plans[0]!.ref?.modelId, 'strong-model', 'explicit strong keeps winning over a weak role default');
  assert.equal(strongPlan.plans[0]!.tier, 'strong');
});

test('direct callers: a present tier is explicit unless tierExplicit records otherwise', () => {
  const { models } = testModels();
  const rt = testRuntime(models, tmpdir());

  const directWeak = planDelegateRequests([{ task: 'legacy review', role: 'reviewer', tier: 'weak' }], rt);
  assert.equal(directWeak.plans[0]!.ref?.modelId, 'weak-model', 'a direct tier: weak is an explicit choice');

  const recordedImplicit = planDelegateRequests(
    [{ task: 'legacy review', role: 'reviewer', tier: 'weak', tierExplicit: false }], rt,
  );
  assert.equal(recordedImplicit.plans[0]!.ref?.modelId, 'strong-model', 'tierExplicit: false lets the role route win');

  const recordedExplicit = planDelegateRequests(
    [{ task: 'legacy review', role: 'reviewer', tier: 'weak', tierExplicit: true }], rt,
  );
  assert.equal(recordedExplicit.plans[0]!.ref?.modelId, 'weak-model');
});

// ---------------------------------------------------------------------------
// Background: every guide's own answer is validated; the failing guide's
// answer entry stays as the failure reference.
// ---------------------------------------------------------------------------

function bgSetup(home = mkdtempSync(join(tmpdir(), 'myos-0286-bg-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-0286-bg-cwd-'));
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const rt: DelegateRuntime = {
    models, cwd,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
  };
  return { home, cwd, faux, models, rt, model: { provider: 'faux', modelId: 'weak-model' } };
}

async function openBg(fx: ReturnType<typeof bgSetup>): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home: fx.home, cwd: fx.cwd, models: fx.models, model: fx.model,
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt: fx.rt }) },
  });
  session = s;
  return s;
}

async function waitForJob(session: HarnessSession, predicate: (job: any) => boolean, label: string): Promise<any> {
  let last: any[] = [];
  for (let i = 0; i < 300; i++) {
    last = await session.backgroundDelegates();
    const hit = last.find(predicate);
    if (hit) return hit;
    await sleep(25);
  }
  throw new Error(`job did not satisfy ${label}: ${JSON.stringify(last.map((j) => ({ status: j.status, error: j.error, resultText: j.resultText })))}`);
}

/**
 * Two guides before the gated primary settles: firstGuideAnswer and
 * secondGuideAnswer are the follow-up answers for guide #1 and guide #2.
 */
async function runTwoGuides(
  fx: ReturnType<typeof bgSetup>,
  firstGuideAnswer: () => any,
  secondGuideAnswer: () => any,
) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let primaryCalls = 0;
  let firstCalls = 0;
  let secondCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('MULTI0286_SECOND_DIRECTIVE')) {
      secondCalls += 1;
      return secondGuideAnswer();
    }
    if (lastUser.includes('MULTI0286_FIRST_DIRECTIVE')) {
      firstCalls += 1;
      return firstGuideAnswer();
    }
    if (lastUser.includes('MULTI0286_CHILD')) {
      primaryCalls += 1;
      await gate;
      return fauxAssistantMessage([fauxText('MULTI0286_OLD_ANSWER')]);
    }
    if (lastUser.includes('MULTI0286_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'multiprobe', task: 'MULTI0286_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('MULTI0286_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openBg(fx);
  try {
    const r = await s.ask('MULTI0286_MAIN');
    assert.equal(r.answer, 'MULTI0286_STARTED');
    for (let i = 0; i < 200 && primaryCalls < 1; i++) await sleep(20);
    assert.ok(primaryCalls >= 1, 'child primary request started');
    const running = (await s.backgroundDelegates())[0]!;
    assert.equal(running.status, 'running');
    const first = await s.backgroundGuide(running.jobId, 'MULTI0286_FIRST_DIRECTIVE');
    assert.equal(first.ok, true, first.text);
    const second = await s.backgroundGuide(running.jobId, 'MULTI0286_SECOND_DIRECTIVE');
    assert.equal(second.ok, true, second.text);
    release();
    const done = await waitForJob(s, (j) => j.status === 'failed' || j.status === 'ok', 'two-guide job terminal');
    return { done, firstCalls, secondCalls };
  } finally {
    release();
    await s.close().catch(() => {});
  }
}

test('background finalize: an early empty guided answer fails even when a later guide answers well', { timeout: 40_000 }, async () => {
  const fx = bgSetup();
  const { done, firstCalls, secondCalls } = await runTwoGuides(
    fx,
    () => fauxAssistantMessage([fauxText('   ')], { stopReason: 'stop' }),
    () => fauxAssistantMessage([fauxText('MULTI0286_SECOND_GOOD')]),
  );
  assert.equal(done.status, 'failed', JSON.stringify(done));
  assert.match(done.error ?? '', /引导 #1 的子运行未完成/, 'the first failing guide is reported, not masked by the second');
  assert.match(done.error ?? '', /为空或仅空白/);
  assert.notEqual(done.resultText, 'MULTI0286_SECOND_GOOD', 'the later good answer must not become the result');
  assert.notEqual(done.resultText, 'MULTI0286_OLD_ANSWER');
  assert.ok(Number(done.resultRef?.answerEntryId) > 0, 'the failing guide keeps its answer entry as the failure reference');
  assert.equal(firstCalls, 1, 'first guide follow-up ran exactly once');
  assert.equal(secondCalls, 1, 'second guide follow-up ran exactly once');
});

test('background finalize: a later truncated guided answer fails and keeps its failure reference', { timeout: 40_000 }, async () => {
  const fx = bgSetup();
  const { done, firstCalls, secondCalls } = await runTwoGuides(
    fx,
    () => fauxAssistantMessage([fauxText('MULTI0286_FIRST_GOOD')]),
    () => fauxAssistantMessage([fauxText('MULTI0286_SECOND_PARTIAL')], { stopReason: 'length' }),
  );
  assert.equal(done.status, 'failed', JSON.stringify(done));
  assert.match(done.error ?? '', /引导 #2 的子运行未完成/);
  assert.match(done.error ?? '', /stopReason=length/);
  assert.match(done.error ?? '', /MULTI0286_SECOND_PARTIAL/);
  assert.notEqual(done.resultText, 'MULTI0286_FIRST_GOOD', 'the earlier good guide must not become the result');
  assert.ok(Number(done.resultRef?.answerEntryId) > 0, 'the failing guide keeps its answer entry as the failure reference');
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1);
});
