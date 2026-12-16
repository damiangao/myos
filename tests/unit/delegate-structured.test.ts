/**
 * Structured delegate foreground core (offline, faux provider): per-item
 * stable IDs, role defaults from profile, explicit model/thinking routing,
 * validation/rejection, public progress with explicit terminal states,
 * read-only children, and out-of-order result pairing.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import {
  normalizeDelegateArgs, preflightDelegateRequests, resolveDelegateRoute,
  type DelegateRequest, type DelegateRuntime,
} from '../../src/harness/delegate.ts';
import { validateProfile, type Profile } from '../../src/harness/profile.ts';
import { readDelegates } from '../../src/harness/home.ts';
import { auditGoalDelegation, type GoalRoundTicket } from '../../src/harness/goal.ts';
import { delegateCallTaskMeta } from '../../src/harness/stream.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function testProfile(): Profile {
  return {
    profile: 1,
    id: 'roles-test',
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
}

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

function testRuntime(models: ReturnType<typeof testModels>['models'], cwd: string, profile: Profile): DelegateRuntime {
  return {
    models,
    cwd,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req: DelegateRequest) => resolveDelegateRoute(req, { profile, models }),
  };
}

function eventsOf(home: string): any[] {
  return readdirSync(join(home, 'events'))
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(home, 'events', f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

function textOfMessage(m: any): string {
  if (typeof m?.content === 'string') return m.content;
  return Array.isArray(m?.content)
    ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('')
    : '';
}

test('structured route resolution: role defaults, explicit overrides, and validation', () => {
  const profile = testProfile();
  const { models } = testModels();
  assert.deepEqual(resolveDelegateRoute({ role: 'reviewer' }, { profile, models }), {
    ok: true, provider: 'faux', modelId: 'strong-model', thinking: 'high', modelName: 'strong',
  });
  assert.deepEqual(resolveDelegateRoute({ role: 'designer' }, { profile, models }), {
    ok: true, provider: 'faux', modelId: 'muse-model', thinking: 'medium', modelName: 'muse',
  });
  assert.deepEqual(resolveDelegateRoute({ role: 'scout', model: 'strong', thinking: 'medium' }, { profile, models }), {
    ok: true, provider: 'faux', modelId: 'strong-model', thinking: 'medium', modelName: 'strong',
    prompt: '先定位事实，再给最短结论。',
  });
  // Explicit model without thinking uses that model's configured default thinking.
  const explicit = resolveDelegateRoute({ role: 'scout', model: 'strong' }, { profile, models });
  assert.equal(explicit.ok, true);
  if (explicit.ok) assert.equal(explicit.thinking, 'high');
  const missingRole = resolveDelegateRoute({}, { profile, models });
  assert.equal(missingRole.ok, false);
  const unknown = resolveDelegateRoute({ role: 'ghost' }, { profile, models });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.error, /未知角色/);
  const badModel = resolveDelegateRoute({ role: 'scout', model: 'not-configured' }, { profile, models });
  assert.equal(badModel.ok, false);
  if (!badModel.ok) assert.match(badModel.error, /未配置的模型/);
  const badThinking = resolveDelegateRoute({ role: 'scout', thinking: 'ultra' }, { profile, models });
  assert.equal(badThinking.ok, false);
  if (!badThinking.ok) assert.match(badThinking.error, /思考档位无效/);
  const noDefault: Profile = { ...profile, roles: { ...profile.roles, bare: { model: '' } } };
  const bare = resolveDelegateRoute({ role: 'bare' }, { profile: noDefault, models });
  assert.equal(bare.ok, false);
  if (!bare.ok) assert.match(bare.error, /未配置默认模型/);
  // A non-reasoning model supports only `off`; an explicit or role-default thinking level must be rejected.
  const plainHigh = resolveDelegateRoute({ role: 'scout', model: 'plain', thinking: 'high' }, { profile, models });
  assert.equal(plainHigh.ok, false);
  if (!plainHigh.ok) assert.match(plainHigh.error, /不受模型 faux\/plain-model 支持/);
  const plainRole = resolveDelegateRoute({ role: 'plain_high' }, {
    profile: { ...profile, roles: { ...profile.roles, plain_high: { model: 'plain', thinking: 'high' } } }, models,
  });
  assert.equal(plainRole.ok, false);
  if (!plainRole.ok) assert.match(plainRole.error, /不受模型 faux\/plain-model 支持/);
  const plainOff = resolveDelegateRoute({ role: 'scout', model: 'plain', thinking: 'off' }, { profile, models });
  assert.equal(plainOff.ok, true);
  if (plainOff.ok) assert.equal(plainOff.thinking, 'off');
});

test('profile role validation rejects missing model, unconfigured model and invalid thinking', () => {
  const good = testProfile();
  assert.equal(validateProfile(good).filter((p) => p.code === 'role').length, 0);
  const missing = { ...good, roles: { scout: { model: '' } } };
  assert.ok(validateProfile(missing).some((p) => p.code === 'role' && /缺少 model/.test(p.message)));
  const unconfigured = { ...good, roles: { scout: { model: 'ghost' } } };
  assert.ok(validateProfile(unconfigured).some((p) => p.code === 'role' && /未配置的模型/.test(p.message)));
  const badThinking = { ...good, roles: { scout: { model: 'weak', thinking: 'ultra' as any } } };
  assert.ok(validateProfile(badThinking).some((p) => p.code === 'role' && /thinking 无效/.test(p.message)));
});

test('structured task normalization rejects missing ids/tasks/roles, duplicates and bad field types', () => {
  const ok = normalizeDelegateArgs({ tasks: [
    { id: 'a', task: 'scan A', deliverables: ['paths'], forbidden: 'spec/**', role: 'scout', model: 'weak', thinking: 'low' },
    { id: 'b', task: 'review B', deliverables: ['findings'], forbidden: ['README.md'], role: 'reviewer' },
  ] });
  assert.equal(ok.error, undefined);
  assert.equal(ok.requests.length, 2);
  assert.deepEqual(ok.requests[0], {
    task: 'scan A', tier: 'weak', tierExplicit: false, role: 'scout', id: 'a', structured: true,
    deliverables: ['paths'], forbidden: ['spec/**'], model: 'weak', thinking: 'low',
  });
  assert.equal(normalizeDelegateArgs({ tasks: [{ task: 'x', role: 'scout' }] }).error?.includes('id'), true);
  assert.equal(normalizeDelegateArgs({ tasks: [{ id: 'a', role: 'scout' }] }).error?.includes('task'), true);
  assert.equal(normalizeDelegateArgs({ tasks: [{ id: 'a', task: 'x' }] }).error?.includes('role'), true);
  assert.equal(normalizeDelegateArgs({ tasks: [
    { id: 'dup', task: 'x', role: 'scout' }, { id: 'dup', task: 'y', role: 'scout' },
  ] }).error?.includes('重复'), true);
  assert.equal(normalizeDelegateArgs({ tasks: [{ id: 'a', task: 'x', role: 'scout', deliverables: 7 }] }).error?.includes('deliverables'), true);
  const { models } = testModels();
  const errors = preflightDelegateRequests(ok.requests, testRuntime(models, tmpdir(), testProfile()));
  assert.deepEqual(errors, []);
});

test('structured parallel delegate: per-item routes, progress, out-of-order pairing, read-only children and parent writes', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const seenModels: { model: string; user: string }[] = [];
  const callLog: { model: string; role: string; user: string; toolResult: string }[] = [];
  const childToolResults: { name: string; text: string; isError: boolean }[] = [];
  const factory = async (ctx: any, _opts: any, _state: any, model: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? textOfMessage(users[users.length - 1]) : '';
    const toolResults = msgs.filter((m) => m?.role === 'toolResult');
    seenModels.push({ model: model?.id ?? '?', user: lastUser });
    if (lastUser === 'go structured') {
      if (!toolResults.some((t) => t?.toolName === 'delegate')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          tasks: [
            { id: 'task_a', task: 'TASK_A locate entry', deliverables: ['entry paths'], forbidden: ['AGENTS.md'], role: 'scout' },
            { id: 'task_b', task: 'TASK_B review diff', deliverables: ['findings'], forbidden: ['spec/**'], role: 'reviewer' },
          ],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      // Parent turn continues after the batch result with a real main-session write.
      if (!toolResults.some((t) => t?.toolName === 'write')) {
        return fauxAssistantMessage([fauxToolCall('write', { path: 'parent.txt', content: 'PARENT-WRITE\n' }, { id: 'pw1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('PARENT_DONE')]);
    }
    if (lastUser.includes('TASK_A')) {
      if (!toolResults.some((t) => t?.toolName === 'report_progress')) {
        callLog.push({ model: model?.id ?? '?', role: 'task_a', user: lastUser, toolResult: 'first' });
        // Slow child A: attempt forbidden tools and report progress in one round.
        await sleep(80);
        return fauxAssistantMessage([
          fauxToolCall('write', { path: 'AGENTS.md', content: 'NO' }, { id: 'bad-write' }),
          fauxToolCall('bash', { command: 'echo hi' }, { id: 'bad-bash' }),
          fauxToolCall('delegate', { task: 'nested' }, { id: 'bad-delegate' }),
          fauxToolCall('report_progress', { text: 'A 已定位入口' }, { id: 'pa' }),
        ], { stopReason: 'toolUse' });
      }
      callLog.push({ model: model?.id ?? '?', role: 'task_a', user: lastUser, toolResult: 'after-tools' });
      for (const t of toolResults) {
        childToolResults.push({ name: String(t.toolName ?? ''), text: textOfMessage(t), isError: Boolean(t.isError) });
      }
      return fauxAssistantMessage([fauxText('CHILD-A-OK')]);
    }
    if (lastUser.includes('TASK_B')) {
      if (!toolResults.some((t) => t?.toolName === 'report_progress')) {
        callLog.push({ model: model?.id ?? '?', role: 'task_b', user: lastUser, toolResult: 'first' });
        // Fast child B finishes first even though it is the second slot.
        await sleep(10);
        return fauxAssistantMessage([fauxToolCall('report_progress', { text: 'B 已核对差异' }, { id: 'pb' })], { stopReason: 'toolUse' });
      }
      callLog.push({ model: model?.id ?? '?', role: 'task_b', user: lastUser, toolResult: 'after-tools' });
      return fauxAssistantMessage([fauxText('CHILD-B-OK')]);
    }
    return fauxAssistantMessage([fauxText('unexpected')]);
  };
  faux.setResponses(Array.from({ length: 12 }, () => factory));
  let session: HarnessSession | undefined;
  const progress: any[] = [];
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    const r = await session.ask('go structured', { onProgress: (p) => progress.push(p) });
    assert.equal(r.status, 'ok', r.error);
    assert.equal(r.answer, 'PARENT_DONE');
    assert.equal(readFileSync(join(dir, 'parent.txt'), 'utf8'), 'PARENT-WRITE\n', 'main session write still works');
    assert.equal(faux.state.callCount, 7, `expected parent1 + 2 children x2 + parent write + final = 7 calls, got ${faux.state.callCount}`);

    // Actual model routing: scout -> weak-model, reviewer -> strong-model, regardless of completion order.
    const entriesA = callLog.filter((c) => c.role === 'task_a');
    const entriesB = callLog.filter((c) => c.role === 'task_b');
    assert.ok(entriesA.length >= 1 && entriesB.length >= 1);
    assert.ok(entriesA.every((c) => c.model === 'weak-model'), JSON.stringify(entriesA));
    assert.ok(entriesB.every((c) => c.model === 'strong-model'), JSON.stringify(entriesB));
    assert.ok(entriesA.some((c) => c.toolResult === 'first') && entriesB.some((c) => c.toolResult === 'first'));

    // Child prompt carries stable id, deliverables, forbidden items and role; read-only tools stay blocked.
    const taskAUser = entriesA[0]!.user;
    assert.ok(taskAUser.includes('id=task_a'));
    assert.ok(taskAUser.includes('TASK_A locate entry'));
    assert.ok(taskAUser.includes('交付物') && taskAUser.includes('entry paths'));
    assert.ok(taskAUser.includes('禁改项') && taskAUser.includes('AGENTS.md'));
    assert.ok(taskAUser.includes('角色：scout'));
    const afterTools = entriesA.find((c) => c.toolResult === 'after-tools');
    assert.ok(afterTools, 'child A got its tool results and continued');
    assert.match(afterTools!.user, /AGENTS\.md/);
    for (const blocked of ['write', 'bash', 'delegate']) {
      const hit = childToolResults.find((t) => t.name === blocked);
      assert.ok(hit, `child attempted ${blocked}`);
      assert.match(hit!.text, /is not available/, `${blocked} must stay unavailable to the read-only child`);
    }
    const progressResult = childToolResults.find((t) => t.name === 'report_progress');
    assert.ok(progressResult && !progressResult.isError && /已上报进展/.test(progressResult.text), 'report_progress is available to children');
    const toolResults = r.events.filter((e) => e.type === 'tool.result');
    const delegateResult = toolResults.find((e) => (e.payload as any).name === 'delegate');
    assert.ok(delegateResult);
    const delegateText = String((delegateResult.payload as any).text);
    assert.ok(delegateText.includes('id=task_a') && delegateText.includes('id=task_b'));
    assert.ok(delegateText.includes('role=scout') && delegateText.includes('role=reviewer'));
    assert.ok(delegateText.includes('thinking=low') && delegateText.includes('thinking=high'));
    assert.ok(delegateText.includes('终态=ok'));
    // Slot order is stable while each item stays paired to its own child answer.
    assert.ok(delegateText.indexOf('id=task_a') < delegateText.indexOf('id=task_b'));
    assert.ok(delegateText.includes('CHILD-A-OK') && delegateText.includes('CHILD-B-OK'));
    assert.equal(readDelegates(home).length, 2, 'exactly two child conversations exist');

    // Public progress is visible live and in the event log, with explicit terminal states.
    const taskProgress = progress.filter((p) => p.kind === 'task');
    assert.ok(taskProgress.some((p) => p.id === 'task_a' && p.phase === 'progress' && p.text === 'A 已定位入口'));
    assert.ok(taskProgress.some((p) => p.id === 'task_b' && p.phase === 'progress' && p.text === 'B 已核对差异'));
    for (const id of ['task_a', 'task_b']) {
      const item = taskProgress.filter((p) => p.id === id);
      assert.ok(item.some((p) => p.phase === 'running' && p.role && p.model && p.thinking));
      assert.ok(item.some((p) => p.phase === 'ok' && p.terminal === 'ok'));
    }
    const progressEvents = eventsOf(home).filter((e) => e.type === 'task.progress');
    assert.ok(progressEvents.some((e) => e.payload.id === 'task_a' && e.payload.phase === 'progress' && e.payload.text === 'A 已定位入口'));
    assert.ok(progressEvents.some((e) => e.payload.id === 'task_b' && e.payload.phase === 'ok' && e.payload.terminal === 'ok'));
  } finally {
    await session?.close().catch(() => {});
  }
});

test('invalid structured tasks are rejected before any child is created or charged', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-reject-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const errors: string[] = [];
  const factory = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const toolResults = msgs.filter((m) => m?.role === 'toolResult');
    if (!toolResults.length) {
      return fauxAssistantMessage([
        fauxToolCall('delegate', { tasks: [
          { id: 'dup', task: 'one', role: 'scout', model: 'non-configured' },
          { id: 'dup', task: 'two', role: 'ghost' },
        ] }, { id: 'bad' }),
      ], { stopReason: 'toolUse' });
    }
    const result = toolResults[toolResults.length - 1];
    errors.push(textOfMessage(result));
    return fauxAssistantMessage([fauxText('SEEN_ERROR')]);
  };
  faux.setResponses([factory, factory]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    const r = await session.ask('reject me');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'SEEN_ERROR');
    assert.equal(faux.state.callCount, 2, 'only parent request + follow-up: no child request');
    assert.equal(readDelegates(home).length, 0, 'no child created');
    const toolResult = r.events.find((e) => e.type === 'tool.result');
    assert.equal((toolResult?.payload as any).is_error, true);
    assert.match(String((toolResult?.payload as any).text), /重复的任务 ID|未配置的模型|未知角色/);
    const slotEvents = eventsOf(home).filter((e) => e.type === 'run.started' && e.payload?.via === 'delegate');
    assert.equal(slotEvents.length, 0, 'rejected call records no delegate run');
    assert.ok(errors.some((t) => /重复|未配置|未知角色/.test(t)));
  } finally {
    await session?.close().catch(() => {});
  }
});

test('Goal audit pairs structured result ids and treats failure/interruption as blocking', () => {
  const call = {
    type: 'tool.called', payload: {
      name: 'delegate', call_id: 'd1',
      args: JSON.stringify({ tasks: [
        { id: 'search', task: 's', role: 'scout' },
        { id: 'review', task: 'r', role: 'reviewer' },
      ] }),
    },
  };
  const ok = auditGoalDelegation([
    call,
    { type: 'tool.result', payload: {
      name: 'delegate', call_id: 'd1', is_error: false,
      text: '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done\n\n#2 完成 · id=review · role=reviewer · weak · m · thinking=high · 终态=ok\nreview done',
    } },
  ]);
  assert.equal(ok.addDelegates, 2);
  assert.equal(ok.unresolved, false);
  assert.equal(ok.failed, false);
  assert.equal(ok.unverified, false);
  assert.deepEqual(ok.completedIds, ['search', 'review']);
  assert.deepEqual(ok.failedIds, []);
  // A long result is stored as a blob without inline text; structured terminal progress still verifies it.
  const blobOk = auditGoalDelegation([
    call,
    { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, blob: 'abcd', truncated: true, bytes: 5000 } },
    { type: 'task.progress', payload: { kind: 'task', id: 'search', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok' } },
    { type: 'task.progress', payload: { kind: 'task', id: 'review', index: 1, callId: 'd1', phase: 'ok', terminal: 'ok' } },
  ]);
  assert.equal(blobOk.unresolved, false);
  assert.equal(blobOk.failed, false);
  assert.equal(blobOk.unverified, false);
  assert.deepEqual(blobOk.completedIds, ['search', 'review']);
  assert.deepEqual(blobOk.failedIds, []);
  const blobFailed = auditGoalDelegation([
    call,
    { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, blob: 'wxyz', truncated: true, bytes: 5000 } },
    { type: 'task.progress', payload: { kind: 'task', id: 'search', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok' } },
    { type: 'task.progress', payload: { kind: 'task', id: 'review', index: 1, callId: 'd1', phase: 'timeout', terminal: 'timeout' } },
  ]);
  assert.equal(blobFailed.failed, true);
  assert.equal(blobFailed.unverified, false);
  assert.deepEqual(blobFailed.completedIds, ['search']);
  assert.deepEqual(blobFailed.failedIds, ['review']);
  const failed = auditGoalDelegation([
    call,
    { type: 'tool.result', payload: {
      name: 'delegate', call_id: 'd1', is_error: false,
      text: '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done\n\n#2 失败 · id=review · role=reviewer · weak · m · thinking=high · 终态=aborted\n失败原因：父轮次已中断',
    } },
  ]);
  assert.equal(failed.failed, true);
  assert.equal(failed.unverified, false);
  assert.deepEqual(failed.completedIds, ['search']);
  assert.deepEqual(failed.failedIds, ['review']);
  const unresolved = auditGoalDelegation([call]);
  assert.equal(unresolved.unresolved, true);
  assert.equal(unresolved.addDelegates, 2);
});

test('Goal audit: truncated long delegate args never pass as one task; recorded ids are checked per call', () => {
  const tasks = ['search', 'review', 'design'].map((id) => ({ id, task: `long ${id} ${'x'.repeat(200)}`, role: 'scout' }));
  const truncatedArgs = JSON.stringify({ tasks }).slice(0, 500);
  assert.ok(JSON.stringify({ tasks }).length > 500);
  const result = { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, blob: 'abcd', truncated: true, bytes: 5000 } };
  const terminal = (id: string, index: number) => ({ type: 'task.progress', payload: { kind: 'task', id, index, callId: 'd1', phase: 'ok', terminal: 'ok' } });
  // No independent record: the truncated args cannot be parsed, so even a
  // present terminal must stay unverified instead of being read as 1 of 1.
  const unknown = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: truncatedArgs } },
    result, terminal('search', 0),
  ]);
  assert.equal(unknown.unverified, true, 'unparseable truncated args must not be released as a single task');
  // Independent record present, but only one of three terminals: missing ids block.
  const missing = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: truncatedArgs, task_count: 3, task_ids: ['search', 'review', 'design'] } },
    result, terminal('search', 0),
  ]);
  assert.equal(missing.unverified, true);
  assert.equal(missing.addDelegates, 3, 'recorded total, not the truncated args, drives the delegate count');
  // Same terminal count, wrong identity: a duplicated id must not stand in for the missing one.
  const wrongId = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: truncatedArgs, task_count: 3, task_ids: ['search', 'review', 'design'] } },
    result, terminal('search', 0), terminal('search', 1), terminal('design', 2),
  ]);
  assert.equal(wrongId.unverified, true, 'per-id terminal check must catch a duplicated id');
  const complete = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: truncatedArgs, task_count: 3, task_ids: ['search', 'review', 'design'] } },
    result, terminal('search', 0), terminal('review', 1), terminal('design', 2),
  ]);
  assert.equal(complete.unverified, false);
  assert.equal(complete.failed, false);
  assert.deepEqual(complete.completedIds.sort(), ['design', 'review', 'search']);
});

test('mixed slot collision is rejected and skipped blanks match execution in one parser', () => {
  // A legacy string task synthesizes slot-1, so a structured task with the
  // same custom id is a duplicate, not a second task identity.
  const collision = normalizeDelegateArgs({ tasks: ['first task', { id: 'slot-1', task: 'second', role: 'scout' }] });
  assert.equal(collision.requests.length, 0);
  assert.equal(collision.error?.includes('重复的任务 ID'), true, `collision must be rejected: ${collision.error}`);
  // The reverse order collides too: slot-2 seals the second legacy task.
  const reverse = normalizeDelegateArgs({ tasks: [{ id: 'slot-2', task: 'first', role: 'scout' }, 'second task'] });
  assert.equal(reverse.requests.length, 0);
  assert.equal(reverse.error?.includes('重复的任务 ID'), true, `reverse collision must be rejected: ${reverse.error}`);
  // Direct callers bypassing normalize hit the same check in plan/preflight.
  const { models } = testModels();
  const rt = testRuntime(models, tmpdir(), testProfile());
  const direct: DelegateRequest[] = [
    { task: 'first' },
    { task: 'second', role: 'scout', id: 'slot-1', structured: true },
  ];
  assert.ok(preflightDelegateRequests(direct, rt).some((e) => e.includes('重复的任务 ID')), 'preflight must reject slot collision for direct requests');
  // Blank strings never execute: the recorded ids number only the kept tasks.
  const blankArgs = { tasks: ['', '   ', 'real one', { id: 'a', task: 'x', role: 'scout' }, ''] };
  const normalized = normalizeDelegateArgs(blankArgs);
  assert.equal(normalized.error, undefined);
  assert.equal(normalized.requests.length, 2);
  assert.deepEqual(normalized.requests.map((r) => r.task), ['real one', 'x']);
  const blankMeta = delegateCallTaskMeta(blankArgs)!;
  assert.equal(blankMeta.taskCount, 2);
  assert.deepEqual(blankMeta.taskIds, ['slot-1', 'a']);
  assert.equal(blankMeta.taskFingerprints.length, 2, 'fingerprints align with ids');
  assert.notEqual(blankMeta.taskFingerprints[0], blankMeta.taskFingerprints[1], 'different tasks get different fingerprints');
  const slotMeta = delegateCallTaskMeta({ tasks: ['', 'first', 'second'] })!;
  assert.equal(slotMeta.taskCount, 2);
  assert.deepEqual(slotMeta.taskIds, ['slot-1', 'slot-2']);
  assert.equal(slotMeta.taskFingerprints.length, 2);
  // Goal audit shares the same parser: blanks count once, collisions need
  // one terminal per occurrence and never pass with one missing.
  const collisionArgs = JSON.stringify({ tasks: ['first string', { id: 'slot-1', task: 'second', role: 'scout' }] });
  const blobResult = { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, blob: 'abcd', truncated: true, bytes: 5000 } };
  const terminal = (id: string, index: number) => ({ type: 'task.progress', payload: { kind: 'task', id, index, callId: 'd1', phase: 'ok', terminal: 'ok' } });
  const single = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: collisionArgs } },
    blobResult, terminal('slot-1', 0),
  ]);
  assert.equal(single.addDelegates, 2);
  assert.equal(single.unverified, true, 'one terminal must not release a colliding two-task batch');
  const both = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: collisionArgs } },
    blobResult, terminal('slot-1', 0), terminal('slot-1', 1),
  ]);
  assert.equal(both.unverified, false, 'both occurrences present is complete');
  const recordedSingle = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: 'truncated', task_count: 2, task_ids: ['slot-1', 'slot-1'] } },
    blobResult, terminal('slot-1', 0),
  ]);
  assert.equal(recordedSingle.unverified, true, 'recorded duplicate ids also require every occurrence');
  const blankAudit = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: ['', 'real'] }) } },
    blobResult, terminal('slot-1', 0),
  ]);
  assert.equal(blankAudit.addDelegates, 1, 'blank strings must not inflate the audited total');
  assert.equal(blankAudit.unverified, false);
});

test('0280 P2: all-blank delegate tasks report zero count and never inflate Goal delegate totals', () => {
  assert.deepEqual(delegateCallTaskMeta({ tasks: ['', '   '] }), { taskCount: 0, taskIds: [], taskFingerprints: [] });
  assert.deepEqual(delegateCallTaskMeta({ task: '  ' }), { taskCount: 0, taskIds: [], taskFingerprints: [] });
  // Execution rejects this call before creating any child; Goal audit must
  // count zero delegates rather than the old fallback of one.
  const call = { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: ['', '   '] }) } };
  const result = { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: true, text: '用法：task 或 tasks 至少给一个' } };
  const audit = auditGoalDelegation([call, result]);
  assert.equal(audit.addDelegates, 0, 'all-blank task call must count zero delegates');
  assert.equal(audit.calls, 1);
  // 0285: a not-started parameter rejection executed nothing, so it is not
  // an execution failure and blocks nothing (no stable id to correct).
  assert.equal(audit.failed, false);
  assert.equal(audit.unverified, false);
  assert.deepEqual(audit.rejectedIds, []);
  assert.equal(audit.unverified, false);
  // The recorded independent identity also carries zero, not one.
  const recorded = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: '', task_count: 0, task_ids: [] } },
    result,
  ]);
  assert.equal(recorded.addDelegates, 0);
  assert.equal(recorded.failed, false);
  // A blank argument string with no task count is zero too, never one.
  const blankArgs = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: '   ' } },
    result,
  ]);
  assert.equal(blankArgs.addDelegates, 0);
});

test('real session: long multi-task delegate records task total and ids beside truncated args and verifies per call', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-long-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const longTasks = [
    { id: 'long_a', task: `LONG_A ${'a'.repeat(220)}`, role: 'scout' },
    { id: 'long_b', task: `LONG_B ${'b'.repeat(220)}`, role: 'reviewer' },
  ];
  assert.ok(JSON.stringify({ tasks: longTasks }).length > 500);
  const factory = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? textOfMessage(users[users.length - 1]) : '';
    if (lastUser === 'go long') {
      if (!msgs.some((m) => m?.role === 'toolResult')) {
        return fauxAssistantMessage([fauxToolCall('delegate', { tasks: longTasks }, { id: 'dlong' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('LONG_DONE')]);
    }
    if (lastUser.includes('LONG_A')) return fauxAssistantMessage([fauxText('A_OK')]);
    if (lastUser.includes('LONG_B')) return fauxAssistantMessage([fauxText('B_OK')]);
    return fauxAssistantMessage([fauxText('unexpected')]);
  };
  faux.setResponses(Array.from({ length: 6 }, () => factory));
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    const r = await session.ask('go long');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'LONG_DONE');
    const called = r.events.find((e) => e.type === 'tool.called' && (e.payload as any).name === 'delegate');
    assert.ok(called, 'real session must record the delegate call');
    const payload = called!.payload as any;
    assert.ok(String(payload.args).length <= 500, 'UI args stay truncated on the real path');
    assert.equal(payload.task_count, 2, 'real path records the full batch total independent of UI truncation');
    assert.deepEqual(payload.task_ids, ['long_a', 'long_b']);
    const audit = auditGoalDelegation(r.events);
    assert.equal(audit.addDelegates, 2);
    assert.equal(audit.unverified, false, 'both recorded ids have terminals on the real path');
    assert.deepEqual(audit.completedIds.sort(), ['long_a', 'long_b']);
  } finally {
    await session?.close().catch(() => {});
  }
});

test('real session: blank strings beside long tasks are recorded as executed count and ids', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-blank-long-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const tasks = ['', '   ', `FIRST_STRING ${'a'.repeat(220)}`, { id: 'custom_b', task: `SECOND_STRUCTURED ${'b'.repeat(220)}`, role: 'reviewer' }];
  assert.ok(JSON.stringify({ tasks }).length > 500, 'fixture must exceed the UI truncation limit');
  const factory = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? textOfMessage(users[users.length - 1]) : '';
    if (lastUser === 'go blank long') {
      if (!msgs.some((m) => m?.role === 'toolResult')) {
        return fauxAssistantMessage([fauxToolCall('delegate', { tasks }, { id: 'dblank' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('BLANK_DONE')]);
    }
    if (lastUser.includes('FIRST_STRING')) return fauxAssistantMessage([fauxText('FIRST_OK')]);
    if (lastUser.includes('SECOND_STRUCTURED')) return fauxAssistantMessage([fauxText('SECOND_OK')]);
    return fauxAssistantMessage([fauxText('unexpected')]);
  };
  faux.setResponses(Array.from({ length: 6 }, () => factory));
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    const r = await session.ask('go blank long');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'BLANK_DONE');
    assert.equal(readDelegates(home).length, 2, 'blank strings create no child');
    const called = r.events.find((e) => e.type === 'tool.called' && (e.payload as any).name === 'delegate');
    assert.ok(called);
    const payload = called!.payload as any;
    assert.ok(String(payload.args).length <= 500);
    assert.equal(payload.task_count, 2, 'recorded total counts executed tasks, not blank raw items');
    assert.deepEqual(payload.task_ids, ['slot-1', 'custom_b'], 'recorded ids number only executed tasks');
    const audit = auditGoalDelegation(r.events);
    assert.equal(audit.addDelegates, 2);
    assert.equal(audit.unverified, false);
    assert.deepEqual(audit.completedIds.sort(), ['custom_b', 'slot-1']);
  } finally {
    await session?.close().catch(() => {});
  }
});

test('real session: mixed slot collision is rejected before any child is created', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-collision-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const factory = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    if (!msgs.some((m) => m?.role === 'toolResult')) {
      return fauxAssistantMessage([fauxToolCall('delegate', { tasks: ['first string task', { id: 'slot-1', task: 'second task', role: 'scout' }] }, { id: 'dcollide' })], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage([fauxText('SAW_COLLISION_ERROR')]);
  };
  faux.setResponses([factory, factory]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    const r = await session.ask('go collide');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'SAW_COLLISION_ERROR');
    assert.equal(faux.state.callCount, 2, 'only parent request plus follow-up: no child request');
    assert.equal(readDelegates(home).length, 0, 'colliding batch creates no child');
    const toolResult = r.events.find((e) => e.type === 'tool.result');
    assert.equal((toolResult?.payload as any).is_error, true);
    assert.match(String((toolResult?.payload as any).text), /重复的任务 ID/);
  } finally {
    await session?.close().catch(() => {});
  }
});

test('Goal round with a delegate result over 2000 bytes verifies structured terminals instead of unverified', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-goal-blob-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const longAnswer = '长'.repeat(900);
  const factory = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? textOfMessage(users[users.length - 1]) : '';
    if (lastUser.includes('GOAL_LONG')) {
      if (!msgs.some((m) => m?.role === 'toolResult')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          tasks: [{ id: 'long_task', task: 'LONG_CHILD', role: 'scout' }],
        }, { id: 'dl' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('GOAL_REVIEW')]);
    }
    if (lastUser.includes('LONG_CHILD')) return fauxAssistantMessage([fauxText(longAnswer)]);
    return fauxAssistantMessage([fauxText('unexpected')]);
  };
  faux.setResponses(Array.from({ length: 6 }, () => factory));
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    await session.goalCommand('--minutes 5 --rounds 2 GOAL_LONG 长结果核验');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const r = await session.ask(ticket.prompt, { runId: ticket.roundId, goalRoundId: ticket.roundId });
    assert.equal(r.status, 'ok');
    const resultEvent = r.events.find((e) => e.type === 'tool.result' && (e.payload as any).name === 'delegate');
    assert.ok(resultEvent);
    const payload = resultEvent!.payload as any;
    assert.equal(typeof payload.blob, 'string', 'over-2000-byte result is stored as a blob');
    assert.equal(payload.text, undefined, 'over-2000-byte result carries no inline text');
    assert.ok(Number(payload.bytes) > 2000);
    const after = await session.goalAfterRound(ticket, { status: r.status, answer: r.answer, runId: r.run_id, events: r.events, usage: r.usage });
    assert.equal(after.next, false);
    const st = await session.goalStatus();
    assert.equal(st.state, 'review', `structured terminal events must verify the delegate, got ${st.state} / ${st.reason}`);
    assert.equal(st.delegates, 1);
  } finally {
    await session?.close().catch(() => {});
  }
});

test('Goal round with a failing structured delegate stops as delegate-failed and counts both tasks', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-goal-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const factory = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? textOfMessage(users[users.length - 1]) : '';
    if (lastUser.includes('GOAL_TASK')) {
      if (!msgs.some((m) => m?.role === 'toolResult')) {
        return fauxAssistantMessage([fauxToolCall('delegate', { tasks: [
          { id: 'goal_ok', task: 'GOAL_OK', role: 'scout' },
          { id: 'goal_bad', task: 'GOAL_BAD', role: 'reviewer' },
        ] }, { id: 'dg' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('本轮委派了一部分但有一条失败')]);
    }
    if (lastUser.includes('GOAL_OK')) return fauxAssistantMessage([fauxText('OK')]);
    if (lastUser.includes('GOAL_BAD')) return fauxAssistantMessage([fauxText('')], { stopReason: 'error', errorMessage: 'goal child failed' });
    return fauxAssistantMessage([fauxText('unexpected')]);
  };
  faux.setResponses(Array.from({ length: 8 }, () => factory));
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    await session.goalCommand('--minutes 5 --rounds 2 GOAL_TASK 同批委派');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const r = await session.ask(ticket.prompt, { runId: ticket.roundId, goalRoundId: ticket.roundId });
    assert.equal(r.status, 'ok');
    const after = await session.goalAfterRound(ticket, { status: r.status, answer: r.answer, runId: r.run_id, events: r.events, usage: r.usage });
    assert.equal(after.next, false);
    const st = await session.goalStatus();
    assert.equal(st.state, 'delegate-failed');
    assert.equal(st.delegates, 2);
  } finally {
    await session?.close().catch(() => {});
  }
});

test('a failing structured child has explicit failed terminal while its sibling succeeds', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-structured-fail-'));
  const home = join(dir, 'data');
  const profile = testProfile();
  const { faux, models } = testModels();
  const rt = testRuntime(models, dir, profile);
  const factory = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? textOfMessage(users[users.length - 1]) : '';
    if (lastUser === 'go') {
      if (!msgs.some((m) => m?.role === 'toolResult')) {
        return fauxAssistantMessage([fauxToolCall('delegate', { tasks: [
          { id: 'ok_item', task: 'OK_TASK', role: 'scout' },
          { id: 'bad_item', task: 'BAD_TASK', role: 'reviewer' },
        ] }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('PARENT_SAW_FAILURE')]);
    }
    if (lastUser.includes('OK_TASK')) return fauxAssistantMessage([fauxText('OK_RESULT')]);
    if (lastUser.includes('BAD_TASK')) return fauxAssistantMessage([fauxText('')], { stopReason: 'error', errorMessage: 'structured child down' });
    return fauxAssistantMessage([fauxText('unexpected')]);
  };
  faux.setResponses(Array.from({ length: 6 }, () => factory));
  let session: HarnessSession | undefined;
  try {
    session = await openSession({
      home, cwd: dir, models, model: { provider: 'faux', modelId: 'weak-model' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
    });
    const r = await session.ask('go');
    assert.equal(r.answer, 'PARENT_SAW_FAILURE');
    const text = String((r.events.find((e) => e.type === 'tool.result')?.payload as any)?.text ?? '');
    assert.match(text, /id=ok_item.*终态=ok/s);
    assert.match(text, /id=bad_item.*终态=failed/s);
    assert.match(text, /structured child down/);
    const progress = r.events.filter((e) => e.type === 'task.progress').map((e) => e.payload as any);
    assert.ok(progress.some((p) => p.id === 'bad_item' && p.phase === 'failed' && p.terminal === 'failed'));
    assert.ok(progress.some((p) => p.id === 'ok_item' && p.phase === 'ok' && p.terminal === 'ok'));
  } finally {
    await session?.close().catch(() => {});
  }
});
