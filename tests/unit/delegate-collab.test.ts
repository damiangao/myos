/**
 * Background read-only bidirectional collaboration (offline, faux provider,
 * real durable + SQLite): child questions wait for a parent reply, parent
 * model/CLI style replies and proactive guidance persist with job+sequence,
 * deliver once, refuse cross-session/terminal/cancelled handoffs, hard timeout
 * stops the child, and long silence only reminds without restarting.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { resolveDelegateRoute, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import { findSession, readDelegates, storeDbPath } from '../../src/harness/home.ts';
import type { Profile } from '../../src/harness/profile.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1, id: 'collab-test',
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

function eventsOf(home: string): any[] {
  const dir = join(home, 'events');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

async function readParentEntries(home: string, models: any, cwd: string, convId: number): Promise<any[]> {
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

function setup(home = mkdtempSync(join(tmpdir(), 'myos-collab-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-collab-cwd-'));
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
  for (let i = 0; i < 200; i++) {
    last = await session.backgroundDelegates();
    const hit = last.find(predicate);
    if (hit) return hit;
    await sleep(20);
  }
  throw new Error(`job did not satisfy ${label}: ${JSON.stringify(last.map((j) => ({ status: j.status, error: j.error, handoffs: j.handoffs, resultText: j.resultText })))}`);
}

test('child asks parent, parent reply wakes once, duplicate and cross-session are refused', { timeout: 40_000 }, async () => {
  const fx = setup();
  // Create a second session record in the same store to model cross-session caller ownership.
  const before = await openWithFx(fx.home, fx.cwd, fx, 'collab-other-session');
  const otherConvId = Number(findSession(fx.home, before.id)!.convId);
  await before.close();
  let childCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('COLLAB_ASK_CHILD')) {
      childCalls += 1;
      if (!toolText.includes('PARENT_ANSWER_A1')) {
        return fauxAssistantMessage([fauxToolCall('ask_parent', { text: 'CHILD_QUESTION_Q1' }, { id: 'q1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('CHILD_DONE_A1')]);
    }
    if (lastUser.includes('COLLAB_ASK_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'asker', task: 'COLLAB_ASK_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_MAIN_READY')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r1 = await s.ask('COLLAB_ASK_MAIN');
    assert.equal(r1.answer, 'COLLAB_MAIN_READY');
    const pending = await waitForJob(s, (j) => (j.handoffs ?? []).some((h: any) => h.kind === 'question' && h.status === 'pending'), 'pending question');
    const question = pending.handoffs.find((h: any) => h.kind === 'question' && h.status === 'pending');
    assert.equal(question.seq, 1);
    assert.equal(question.direction, 'child-to-parent');
    assert.equal(question.text, 'CHILD_QUESTION_Q1');
    assert.ok(question.toolTaskId > 0);
    assert.ok(pending.handoffs.every((h: any) => h.jobId === pending.jobId), 'handoffs carry job id');

    const notices = await s.backgroundNotices();
    const qNotice = notices.find((n) => n.kind === 'question' && n.seq === 1);
    assert.ok(qNotice, `question notice returned: ${JSON.stringify(notices)}`);
    assert.match(qNotice!.text, /提问 #1/);
    assert.match(qNotice!.text, /CHILD_QUESTION_Q1/);
    assert.equal((await s.backgroundNotices()).some((n) => n.kind === 'question'), false, 'question notice announced once');
    const allEvents = eventsOf(fx.home);
    assert.ok(allEvents.some((e) => e.type === 'task.notice' && e.payload?.phase === 'question' && e.payload?.seq === 1 && e.payload?.jobId === pending.jobId), 'question notice event recorded');

    // Another session's caller cannot answer or guide this job.
    const foreignReply = await s.backgroundReply(pending.jobId, 1, 'FOREIGN_ANSWER', { conversationId: otherConvId });
    assert.equal(foreignReply.ok, false);
    assert.match(foreignReply.text, /没有这个后台任务|无权/);
    const foreignGuide = await s.backgroundGuide(pending.jobId, 'FOREIGN_GUIDE', { conversationId: otherConvId });
    assert.equal(foreignGuide.ok, false);
    assert.match(foreignGuide.text, /没有这个后台任务|无权/);

    const replied = await s.backgroundReply(pending.jobId, 1, 'PARENT_ANSWER_A1');
    assert.equal(replied.ok, true, replied.text);
    assert.equal(replied.seq, 2, 'answer gets the next durable handoff sequence');
    assert.match(replied.text, /只送一次/);

    // Duplicate answer and unknown question sequence are refused without another delivery.
    const callsAfterReply = fx.faux.state.callCount;
    const dup = await s.backgroundReply(pending.jobId, 1, 'PARENT_ANSWER_DUP');
    assert.equal(dup.ok, false);
    assert.match(dup.text, /已答复|只送一次/);
    const missing = await s.backgroundReply(pending.jobId, 9, 'NOPE');
    assert.equal(missing.ok, false);
    assert.match(missing.text, /没有这个提问序号/);

    const done = await waitForJob(s, (j) => j.status === 'ok', 'child completed after answer');
    assert.equal(done.resultText, 'CHILD_DONE_A1');
    assert.equal(childCalls, 2, 'child resumed exactly once for the answer');
    assert.ok(fx.faux.state.callCount >= callsAfterReply, 'child consumed the answer');
    const shifts = done.handoffs.filter((h: any) => h.kind === 'question' || h.kind === 'answer');
    assert.deepEqual(shifts.map((h: any) => h.seq), [1, 2]);
    assert.equal(shifts[0].status, 'answered');
    assert.equal(shifts[1].status, 'delivered');
    assert.equal(shifts[1].replyTo, 1);
    assert.equal(shifts[1].direction, 'parent-to-child');

    // Durable handoff entries keep job id and sequence in the parent conversation.
    const parentConvId = Number(findSession(fx.home, s.id)!.convId);
    const entries = await readParentEntries(fx.home, fx.models, fx.cwd, parentConvId);
    const handoffEntries = entries.filter((e) => e.kind === 'myos.delegate.handoff');
    const qEntry = handoffEntries.find((e) => (e.data as any).seq === 1 && (e.data as any).kind === 'question');
    const aEntry = handoffEntries.find((e) => (e.data as any).seq === 2 && (e.data as any).kind === 'answer');
    assert.ok(qEntry && aEntry, `durable handoff entries: ${JSON.stringify(handoffEntries.map((e) => e.data))}`);
    assert.equal((qEntry!.data as any).job_id, pending.jobId);
    assert.equal((aEntry!.data as any).reply_to, 1);
    assert.equal((aEntry!.data as any).parent_session_id, s.id);

    // Once terminal, further handoffs are refused.
    const afterTerminal = await s.backgroundReply(pending.jobId, 1, 'TOO_LATE');
    assert.equal(afterTerminal.ok, false);
    assert.match(afterTerminal.text, /已终止|不再下发/);
    const lateGuide = await s.backgroundGuide(pending.jobId, 'TOO_LATE_GUIDE');
    assert.equal(lateGuide.ok, false);
    assert.match(lateGuide.text, /已终止|不再下发/);
  } finally {
    await s.close().catch(() => {});
  }
});

test('proactive guidance persists with sequence, reaches the child once, and is refused after cancel', { timeout: 40_000 }, async () => {
  const fx = setup();
  const childSawGuide: string[] = [];
  let childRequests = 0;
  let cancelChildCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    const allText = msgs.map(messageText).join('\n');
    if (lastUser.includes('COLLAB_CANCEL_CHILD')) {
      cancelChildCalls += 1;
      if (!allText.includes('CANCEL_CHILD_ANSWER')) {
        return fauxAssistantMessage([fauxToolCall('ask_parent', { text: 'CANCEL_CHILD_Q' }, { id: 'qc' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('CANCEL_CHILD_SHOULD_NOT_RESUME')]);
    }
    if (lastUser.includes('COLLAB_CANCEL_MAIN')) {
      const hasCancelCall = msgs.some((m: any) => m?.role === 'toolResult' && m?.toolCallId === 'd2');
      if (!hasCancelCall) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'cancelguide', task: 'COLLAB_CANCEL_CHILD', role: 'scout' }],
        }, { id: 'd2' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_CANCEL_STARTED')]);
    }
    if (lastUser.includes('COLLAB_GUIDE_CHILD') || (allText.includes('COLLAB_GUIDE_CHILD') && !lastUser.includes('COLLAB_GUIDE_MAIN'))) {
      childRequests += 1;
      const sawGuide = allText.includes('GUIDE_DIRECTIVE_G1') && allText.includes('GUIDE_DIRECTIVE_G2');
      if (sawGuide) childSawGuide.push(allText);
      if (!allText.includes('GUIDE_CHILD_ANSWER')) {
        return fauxAssistantMessage([fauxToolCall('ask_parent', { text: 'GUIDE_CHILD_Q' }, { id: 'qg' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText(sawGuide ? 'GUIDED_DONE_BOTH' : 'DONE_WITHOUT_GUIDE')]);
    }
    if (lastUser.includes('COLLAB_GUIDE_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'guided', task: 'COLLAB_GUIDE_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_GUIDE_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('COLLAB_GUIDE_MAIN');
    assert.equal(r.answer, 'COLLAB_GUIDE_STARTED');
    const pending = await waitForJob(s, (j) => (j.handoffs ?? []).some((h: any) => h.kind === 'question' && h.status === 'pending'), 'pending question for guide');
    const q = pending.handoffs.find((h: any) => h.kind === 'question' && h.status === 'pending');
    const guided = await s.backgroundGuide(pending.jobId, 'GUIDE_DIRECTIVE_G1');
    assert.equal(guided.ok, true, guided.text);
    assert.equal(guided.seq, 2, 'guide gets the next handoff sequence');
    assert.match(guided.text, /只送一次/);
    const secondGuide = await s.backgroundGuide(pending.jobId, 'GUIDE_DIRECTIVE_G2');
    assert.equal(secondGuide.ok, true, secondGuide.text);
    assert.equal(secondGuide.seq, 3);

    // Answering wakes the parked question; the steer guidance is placed on the next model request.
    const replied = await s.backgroundReply(pending.jobId, q.seq, 'GUIDE_CHILD_ANSWER');
    assert.equal(replied.ok, true, replied.text);
    const done = await waitForJob(s, (j) => j.status === 'ok', 'guided child completed');
    assert.ok(childRequests >= 2, `child resumed after answer+guide (${childRequests} requests)`);
    assert.equal(done.resultText, 'GUIDED_DONE_BOTH');
    assert.equal(typeof done.cost, 'number', 'guided child terminal cost is the cumulative ledger total');
    assert.ok(childSawGuide.length >= 1, 'child model request saw the persisted guidance text');
    const handoffs = done.handoffs;
    assert.deepEqual(handoffs.map((h: any) => h.seq), [1, 2, 3, 4]);
    assert.deepEqual(handoffs.map((h: any) => h.kind), ['question', 'guide', 'guide', 'answer']);
    assert.ok(handoffs.filter((h: any) => h.kind === 'guide').every((h: any) => h.delivery === 'steer' && h.status === 'delivered'));
    assert.ok(handoffs.every((h: any) => h.jobId === pending.jobId));
    const statusText = await s.backgroundCommand(`status ${pending.jobId}`);
    assert.match(statusText, /交接记录/);
    assert.match(statusText, /guide\(delivered\)/);

    // Cancelled jobs refuse both new guidance and replies; no further child request runs.
    const r2 = await s.ask('COLLAB_CANCEL_MAIN');
    assert.equal(r2.answer, 'COLLAB_CANCEL_STARTED');
    const cancelPending = await waitForJob(s, (j) => j.status === 'running' && (j.handoffs ?? []).some((h: any) => h.kind === 'question' && h.status === 'pending'), 'pending question for cancel');
    const cancelQ = cancelPending.handoffs.find((h: any) => h.kind === 'question' && h.status === 'pending');
    // A guide admitted while the child is still parked is withdrawn with the cancelled child.
    const queuedGuide = await s.backgroundGuide(cancelPending.jobId, 'QUEUED_BEFORE_CANCEL');
    assert.equal(queuedGuide.ok, true, queuedGuide.text);
    const cancelled = await s.cancelBackgroundDelegate(cancelPending.jobId);
    assert.equal(cancelled.ok, true, cancelled.text);
    assert.equal(cancelled.status, 'aborted');
    const afterCancel = (await s.backgroundDelegates()).find((j) => j.jobId === cancelPending.jobId)!;
    assert.equal(afterCancel.handoffs!.find((h: any) => h.kind === 'question')!.status, 'cancelled');
    assert.equal(typeof afterCancel.cost, 'number', 'cancelled child cost is read from its ledger, not sealed as missing');
    const refusedGuide = await s.backgroundGuide(cancelPending.jobId, 'AFTER_CANCEL_GUIDE');
    assert.equal(refusedGuide.ok, false);
    assert.match(refusedGuide.text, /已终止|不再下发/);
    const refusedReply = await s.backgroundReply(cancelPending.jobId, cancelQ.seq, 'AFTER_CANCEL_ANSWER');
    assert.equal(refusedReply.ok, false);
    assert.match(refusedReply.text, /已终止|不再下发/);
    await sleep(120);
    assert.equal(cancelChildCalls, 1, 'cancelled child got no reply/guide turn');
  } finally {
    await s.close().catch(() => {});
  }
});

test('hard timeout stops the child and closes its pending question; idle silence only reminds', { timeout: 40_000 }, async () => {
  // Hard timeout: child parks on ask_parent without a parent answer.
  {
    const fx = setup();
    let childCalls = 0;
    const handler = async (ctx: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const users = msgs.filter((m) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
      if (lastUser.includes('COLLAB_TIMEOUT_CHILD')) {
        childCalls += 1;
        if (!toolText.includes('ask_parent')) {
          return fauxAssistantMessage([fauxToolCall('ask_parent', { text: 'TIMEOUT_Q1' }, { id: 'qt' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('SHOULD_NOT_RESUME')]);
      }
      if (lastUser.includes('COLLAB_TIMEOUT_MAIN')) {
        if (!toolText.includes('任务ID=bg-')) {
          return fauxAssistantMessage([fauxToolCall('delegate', {
            background: true, tasks: [{ id: 'timeoutjob', task: 'COLLAB_TIMEOUT_CHILD', role: 'scout' }],
          }, { id: 'd1' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('COLLAB_TIMEOUT_STARTED')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 12 }, () => handler));
    const s = await openWithFx(fx.home, fx.cwd, fx, undefined, { backgroundLimits: { timeoutMs: 350, idleRemindMs: 60_000 } });
    try {
      await s.ask('COLLAB_TIMEOUT_MAIN');
      const pending = await waitForJob(s, (j) => (j.handoffs ?? []).some((h: any) => h.kind === 'question' && h.status === 'pending'), 'pending timeout question');
      const timedOut = await waitForJob(s, (j) => j.status === 'timeout', 'hard timeout');
      assert.match(timedOut.error ?? '', /硬时限|不自动重启/);
      assert.equal(timedOut.status, 'timeout');
      assert.equal(childCalls, 1, 'hard timeout did not restart or resubmit the child');
      const q = timedOut.handoffs.find((h: any) => h.kind === 'question');
      assert.equal(q.status, 'cancelled', 'pending question closed on timeout');
      const late = await s.backgroundReply(pending.jobId, q.seq, 'LATE_AFTER_TIMEOUT');
      assert.equal(late.ok, false);
      assert.match(late.text, /已终止|不再下发/);
      await sleep(150);
      assert.equal(childCalls, 1, 'no additional child request after hard timeout');
    } finally {
      await s.close().catch(() => {});
    }
  }
  // Idle reminder: long stale child gets one reminder, stays running, and is not restarted.
  {
    const fx = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let childCalls = 0;
    const handler = async (ctx: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const users = msgs.filter((m) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
      if (lastUser.includes('COLLAB_IDLE_CHILD')) {
        childCalls += 1;
        await gate;
        return fauxAssistantMessage([fauxText('IDLE_CHILD_DONE')]);
      }
      if (lastUser.includes('COLLAB_IDLE_MAIN')) {
        if (!toolText.includes('任务ID=bg-')) {
          return fauxAssistantMessage([fauxToolCall('delegate', {
            background: true, tasks: [{ id: 'idlejob', task: 'COLLAB_IDLE_CHILD', role: 'scout' }],
          }, { id: 'd1' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('COLLAB_IDLE_STARTED')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 12 }, () => handler));
    const s = await openWithFx(fx.home, fx.cwd, fx, undefined, { backgroundLimits: { timeoutMs: 10_000, idleRemindMs: 150 } });
    try {
      await s.ask('COLLAB_IDLE_MAIN');
      for (let i = 0; i < 100 && childCalls < 1; i++) await sleep(20);
      assert.equal(childCalls, 1);
      let reminder: any;
      for (let i = 0; i < 100 && !reminder; i++) {
        const notices = await s.backgroundNotices();
        reminder = notices.find((n) => n.kind === 'reminder');
        if (!reminder) await sleep(30);
      }
      assert.ok(reminder, 'idle reminder emitted');
      assert.match(reminder!.text, /长时间无进展/);
      assert.match(reminder!.text, /仅提醒，不自动重启/);
      const during = (await s.backgroundDelegates())[0]!;
      assert.equal(during.status, 'running', 'reminder leaves the job running');
      assert.equal(during.reminderCount, 1);
      assert.equal(childCalls, 1, 'reminder does not restart or resubmit the child');
      assert.ok(eventsOf(fx.home).some((e) => e.type === 'task.notice' && e.payload?.phase === 'reminder' && e.payload?.reminder === true), 'reminder event recorded');
      release();
      const done = await waitForJob(s, (j) => j.status === 'ok', 'idle child finally completed');
      assert.equal(done.resultText, 'IDLE_CHILD_DONE');
      assert.equal(childCalls, 1);
    } finally {
      release();
      await s.close().catch(() => {});
    }
  }
});
