/**
 * Review regressions for 0283 (offline, faux provider, real durable + SQLite):
 * a guided follow-up run that fails must not be reported as success with the
 * primary answer, a successful guided follow-up binds its own answer, and a
 * replayed guide (same durable tool task id) is deduped after persistence.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { createDelegateGuideTool, resolveDelegateRoute, type DelegateCaller, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import { findSession, storeDbPath } from '../../src/harness/home.ts';
import type { Profile } from '../../src/harness/profile.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1, id: 'collab-review-test',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: { scout: { model: 'weak', thinking: 'low' }, reviewer: { model: 'strong', thinking: 'high' } },
};

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

function setup(home = mkdtempSync(join(tmpdir(), 'myos-collab-review-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-collab-review-cwd-'));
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

async function openWithFx(
  home: string,
  cwd: string,
  fx: ReturnType<typeof setup>,
  id?: string,
  extra: Record<string, unknown> = {},
): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home, cwd, models: fx.models, model: fx.model, ...(id ? { id } : {}), ...extra,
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
  throw new Error(`job did not satisfy ${label}: ${JSON.stringify(last.map((j) => ({ status: j.status, error: j.error, resultText: j.resultText, handoffs: j.handoffs })))}`);
}

async function waitForChildCalls(fn: () => number, label: string): Promise<void> {
  for (let i = 0; i < 200 && fn() < 1; i++) await sleep(20);
  assert.ok(fn() >= 1, label);
}

async function readEntries(home: string, models: any, cwd: string, convId: number): Promise<any[]> {
  const { registry } = await buildRegistry({ cwd });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? cwd }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } },
      readOnly: true,
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    const conv = await h.conversation(convId as any, BACKGROUND_CONTEXT);
    const page: any = await conv?.entries({ order: 'descending' } as any, 100, undefined, BACKGROUND_CONTEXT);
    return page?.items ?? page?.entries ?? [];
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

function entryText(entry: any): string {
  const msgs: any[] = Array.isArray(entry?.model) ? entry.model : [];
  return msgs.map((m: any) => messageText(m)).join('');
}

test('guided follow-up failure is not reported as success with the primary answer', { timeout: 40_000 }, async () => {
  const fx = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let primaryCalls = 0;
  let followUpCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    const allText = msgs.map(messageText).join('\n');
    if (lastUser.includes('COLLAB_REVIEW_FAIL_CHILD') || allText.includes('GUIDE_DIRECTIVE_REVIEW_FAIL')) {
      if (allText.includes('OLD_ANSWER_REVIEW_FAIL')) {
        followUpCalls += 1;
        return fauxAssistantMessage([fauxText('')], { stopReason: 'error', errorMessage: 'GUIDE_RUN_PROVIDER_DOWN' });
      }
      primaryCalls += 1;
      await gate;
      return fauxAssistantMessage([fauxText('OLD_ANSWER_REVIEW_FAIL')]);
    }
    if (lastUser.includes('COLLAB_REVIEW_FAIL_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'guidefail', task: 'COLLAB_REVIEW_FAIL_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_REVIEW_FAIL_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('COLLAB_REVIEW_FAIL_MAIN');
    assert.equal(r.answer, 'COLLAB_REVIEW_FAIL_STARTED');
    await waitForChildCalls(() => primaryCalls, 'child primary request started');
    const running = (await s.backgroundDelegates())[0]!;
    assert.equal(running.status, 'running');
    const guided = await s.backgroundGuide(running.jobId, 'GUIDE_DIRECTIVE_REVIEW_FAIL');
    assert.equal(guided.ok, true, guided.text);
    release();
    const done = await waitForJob(s, (j) => j.status === 'failed' || j.status === 'ok', 'guided job terminal');
    assert.equal(done.status, 'failed', `guided failure must not report ok: ${JSON.stringify(done)}`);
    assert.match(done.error ?? '', /引导 #\d+ 的子运行未完成/);
    assert.match(done.error ?? '', /GUIDE_RUN_PROVIDER_DOWN|model_error|provider/);
    assert.notEqual(done.resultText, 'OLD_ANSWER_REVIEW_FAIL', 'old primary answer must not become the result');
    assert.equal(done.resultRef?.answerEntryId, undefined, 'failed guided run must not bind the old answer entry');
    assert.equal(primaryCalls, 1);
    assert.equal(followUpCalls, 1, 'guide follow-up ran exactly once');
    const guides = (done.handoffs ?? []).filter((h: any) => h.kind === 'guide');
    assert.equal(guides.length, 1);
    assert.equal(guides[0].status, 'delivered');
  } finally {
    release();
    await s.close().catch(() => {});
  }
});

test('guided follow-up success binds its own answer, not the primary answer', { timeout: 40_000 }, async () => {
  const fx = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let primaryCalls = 0;
  let followUpCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    const allText = msgs.map(messageText).join('\n');
    if (lastUser.includes('COLLAB_REVIEW_OK_CHILD') || allText.includes('GUIDE_DIRECTIVE_REVIEW_OK')) {
      if (allText.includes('OLD_ANSWER_REVIEW_OK')) {
        followUpCalls += 1;
        return fauxAssistantMessage([fauxText('NEW_ANSWER_REVIEW_OK')]);
      }
      primaryCalls += 1;
      await gate;
      return fauxAssistantMessage([fauxText('OLD_ANSWER_REVIEW_OK')]);
    }
    if (lastUser.includes('COLLAB_REVIEW_OK_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'guideok', task: 'COLLAB_REVIEW_OK_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_REVIEW_OK_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('COLLAB_REVIEW_OK_MAIN');
    assert.equal(r.answer, 'COLLAB_REVIEW_OK_STARTED');
    await waitForChildCalls(() => primaryCalls, 'child primary request started');
    const running = (await s.backgroundDelegates())[0]!;
    const guided = await s.backgroundGuide(running.jobId, 'GUIDE_DIRECTIVE_REVIEW_OK');
    assert.equal(guided.ok, true, guided.text);
    release();
    const done = await waitForJob(s, (j) => j.status === 'ok', 'guided job ok');
    assert.equal(done.resultText, 'NEW_ANSWER_REVIEW_OK');
    assert.ok(done.resultRef?.answerEntryId, 'result binds an answer entry');
    assert.equal(primaryCalls, 1);
    assert.equal(followUpCalls, 1, 'guide follow-up ran exactly once');
    const childEntries = await readEntries(fx.home, fx.models, fx.cwd, Number(done.childConversationId));
    const bound = childEntries.find((e: any) => Number(e.id) === Number(done.resultRef.answerEntryId));
    assert.ok(bound, `bound answer entry exists: ${JSON.stringify(childEntries.map((e: any) => e.id))}`);
    assert.ok(entryText(bound).includes('NEW_ANSWER_REVIEW_OK'), `bound entry is the guided answer: ${entryText(bound)}`);
    assert.ok(!entryText(bound).includes('OLD_ANSWER_REVIEW_OK'));
    assert.ok(childEntries.some((e: any) => entryText(e).includes('OLD_ANSWER_REVIEW_OK')), 'primary answer exists separately in the child history');
  } finally {
    release();
    await s.close().catch(() => {});
  }
});

test('replayed guide with the same tool task id is deduped; a new tool task id delivers again', { timeout: 40_000 }, async () => {
  const fx = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let primaryCalls = 0;
  let followUpCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    const allText = msgs.map(messageText).join('\n');
    if (lastUser.includes('COLLAB_REVIEW_REPLAY_CHILD') || allText.includes('REPLAY_GUIDE_TEXT') || allText.includes('SECOND_GUIDE_TEXT')) {
      if (allText.includes('OLD_ANSWER_REPLAY')) {
        followUpCalls += 1;
        return fauxAssistantMessage([fauxText('NEW_ANSWER_REPLAY')]);
      }
      primaryCalls += 1;
      await gate;
      return fauxAssistantMessage([fauxText('OLD_ANSWER_REPLAY')]);
    }
    if (lastUser.includes('COLLAB_REVIEW_REPLAY_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'replayguide', task: 'COLLAB_REVIEW_REPLAY_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_REVIEW_REPLAY_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 24 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('COLLAB_REVIEW_REPLAY_MAIN');
    assert.equal(r.answer, 'COLLAB_REVIEW_REPLAY_STARTED');
    await waitForChildCalls(() => primaryCalls, 'child primary request started');
    const running = (await s.backgroundDelegates())[0]!;
    const parentConvId = Number(findSession(fx.home, s.id)!.convId);

    const first = await s.backgroundGuide(running.jobId, 'REPLAY_GUIDE_TEXT', { conversationId: parentConvId, toolTaskId: 424242 });
    assert.equal(first.ok, true, first.text);
    // Replay of the same tool call after persistence: same tool task id.
    const replay = await s.backgroundGuide(running.jobId, 'REPLAY_GUIDE_TEXT', { conversationId: parentConvId, toolTaskId: 424242 });
    assert.equal(replay.ok, true, replay.text);
    assert.equal(replay.seq, first.seq, 'replay returns the persisted guide sequence');
    let job = (await s.backgroundDelegates()).find((j) => j.jobId === running.jobId)!;
    let guides = (job.handoffs ?? []).filter((h: any) => h.kind === 'guide');
    assert.equal(guides.length, 1, 'replay must not persist a second guide handoff');
    assert.equal(guides[0]!.toolTaskId, 424242, 'tool task id is persisted on the guide handoff');
    assert.ok((guides[0]!.submissionId ?? 0) > 0);

    const parentEntries = await readEntries(fx.home, fx.models, fx.cwd, parentConvId);
    const guideEntries = parentEntries.filter((e: any) => e.kind === 'myos.delegate.handoff' && (e.data as any).kind === 'guide');
    assert.equal(guideEntries.length, 1, 'replay must not append a second parent handoff entry');
    assert.equal((guideEntries[0]!.data as any).tool_task_id, 424242);

    const second = await s.backgroundGuide(running.jobId, 'SECOND_GUIDE_TEXT', { conversationId: parentConvId, toolTaskId: 424243 });
    assert.equal(second.ok, true, second.text);
    assert.notEqual(second.seq, first.seq, 'a distinct tool task id is a new guide');
    job = (await s.backgroundDelegates()).find((j) => j.jobId === running.jobId)!;
    guides = (job.handoffs ?? []).filter((h: any) => h.kind === 'guide');
    assert.equal(guides.length, 2);
    assert.deepEqual(guides.map((h: any) => h.toolTaskId), [424242, 424243]);
    assert.notEqual(guides[0]!.submissionId, guides[1]!.submissionId, 'each distinct guide gets its own steer submission');

    release();
    const done = await waitForJob(s, (j) => j.status === 'ok', 'replay job ok');
    assert.equal(done.resultText, 'NEW_ANSWER_REPLAY');
    assert.equal(followUpCalls, 2, 'exactly one follow-up per distinct guide, none for the replay');
  } finally {
    release();
    await s.close().catch(() => {});
  }
});

test('delegate_guide tool passes its durable tool task id to the session', async () => {
  const capturedRef: { caller?: any } = {};
  const tool: any = createDelegateGuideTool({
    runtime: () => ({
      rt: {} as any,
      backgroundGuide: async (_id: string, _text: string, caller?: DelegateCaller) => {
        capturedRef.caller = caller;
        return { ok: true, seq: 1, text: 'ok' };
      },
    }) as any,
  });
  let out = '';
  const res = await tool.execute(
    { id: 'bg-1234abcd', text: 'hello guide' },
    { conversationId: 123, taskId: 777, output: (t: string) => { out += t; } },
  );
  assert.equal(res.ok, true);
  assert.equal(capturedRef.caller?.conversationId, 123);
  assert.equal(capturedRef.caller?.toolTaskId, 777, 'tool layer must forward api.taskId for replay dedupe');
  assert.match(out, /ok/);

  capturedRef.caller = undefined;
  await tool.execute(
    { id: 'bg-1234abcd', text: 'hello guide' },
    { conversationId: 123, output: () => {} },
  );
  assert.equal(capturedRef.caller?.conversationId as number, 123);
  assert.equal(capturedRef.caller?.toolTaskId as number | undefined, undefined, 'no tool task id means no dedupe key');
});
