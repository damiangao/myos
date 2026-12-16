/**
 * Goal + background bidirectional collaboration (offline, faux provider,
 * real durable + SQLite): a child question triggers one bounded parent wake,
 * the parent answers via delegate_reply, the goal returns to waiting until
 * the child finishes, and only then one all-success continuation runs. The
 * same question never wakes twice, and terminal/cancelled work dispatches nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { resolveDelegateRoute, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { decideGoalBackgroundWait, emptyGoalState, runGoalLoop, type GoalDocState } from '../../src/harness/goal.ts';
import type { Profile } from '../../src/harness/profile.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1, id: 'goal-collab',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: { scout: { model: 'weak', thinking: 'low' } },
};

function setup(home = mkdtempSync(join(tmpdir(), 'myos-goal-collab-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-collab-cwd-'));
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

async function openWithFx(home: string, cwd: string, fx: ReturnType<typeof setup>, extra: Record<string, unknown> = {}): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home, cwd, models: fx.models, model: fx.model, ...extra,
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt: fx.rt }) },
  });
  session = s;
  return s;
}

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

async function drive(session: HarnessSession, notices: string[], prompts: string[]): Promise<void> {
  await runGoalLoop({
    goalNextRound: () => session.goalNextRound(),
    goalAfterRound: (ticket, outcome) => session.goalAfterRound(ticket, outcome),
    goalAbortRound: (ticket, reason) => session.goalAbortRound(ticket, reason),
  }, async (prompt, display, askOpts) => {
    prompts.push(prompt);
    const r = await session.ask(prompt, { runId: askOpts.runId, goalRoundId: askOpts.runId, displayText: display });
    return { ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage };
  }, (line) => notices.push(line));
}

async function waitJob(session: HarnessSession, predicate: (job: any) => boolean, label: string): Promise<any> {
  let last: any;
  for (let i = 0; i < 250; i++) {
    const job = (await session.backgroundDelegates())[0];
    last = job;
    if (job && predicate(job)) return job;
    await sleep(20);
  }
  throw new Error(`job did not satisfy ${label}: ${JSON.stringify(last && { status: last.status, error: last.error, handoffs: last.handoffs, resultText: last.resultText })}`);
}

test('goal question wake answers once, returns to waiting, then all-ok wakes the continuation', { timeout: 50_000 }, async () => {
  const fx = setup();
  let releaseAfterAnswer!: () => void;
  const afterAnswerGate = new Promise<void>((resolve) => { releaseAfterAnswer = resolve; });
  let jobId = '';
  let childCalls = 0;
  let questionRoundCalls = 0;
  let resultRoundCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const allText = msgs.map(messageText).join('\n');
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('继续目标的授权步骤')) {
      if (lastUser.includes('后台子任务待答复问题')) {
        if (!toolText.includes('已向后台任务')) {
          questionRoundCalls += 1;
          return fauxAssistantMessage([fauxToolCall('delegate_guide', { id: jobId, text: 'GOAL_GUIDE_G1' }, { id: 'guide1' })], { stopReason: 'toolUse' });
        }
        if (!toolText.includes('已答复后台任务')) {
          return fauxAssistantMessage([fauxToolCall('delegate_reply', { id: jobId, seq: 1, text: 'GOAL_ANSWER_A1' }, { id: 'rep1' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('已答复问题')]);
      }
      resultRoundCalls += 1;
      return fauxAssistantMessage([fauxText('后台结果已收到 GOAL_REVIEW')]);
    }
    if (allText.includes('GOAL_COLLAB_CHILD') && !lastUser.includes('GOAL_COLLAB_MAIN')) {
      childCalls += 1;
      if (!allText.includes('GOAL_ANSWER_A1')) {
        return fauxAssistantMessage([fauxToolCall('ask_parent', { text: 'ASK_GOAL_Q1' }, { id: 'gq1' })], { stopReason: 'toolUse' });
      }
      await afterAnswerGate;
      const guided = allText.includes('GOAL_GUIDE_G1');
      return fauxAssistantMessage([fauxText(guided ? 'GOAL_CHILD_DONE_GUIDED' : 'GOAL_CHILD_DONE_UNGUIDED')]);
    }
    if (lastUser.includes('GOAL_COLLAB_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'goalask', task: 'GOAL_COLLAB_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      jobId = /任务ID=(bg-[0-9a-f]{8})/.exec(toolText)![1]!;
      return fauxAssistantMessage([fauxText('已交给后台')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 30 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  const notices: string[] = [];
  const prompts: string[] = [];
  try {
    await s.goalCommand('--minutes 5 --rounds 3 GOAL_COLLAB_MAIN 后台双向协作');
    await drive(s, notices, prompts);
    assert.ok(notices.some((n) => /目标等待后台委派/.test(n)));
    const pending = await waitJob(s, (j) => (j.handoffs ?? []).some((h: any) => h.kind === 'question' && h.status === 'pending'), 'goal child question');
    jobId = jobId || pending.jobId;
    assert.equal(pending.jobId, jobId);
    const q = pending.handoffs.find((h: any) => h.kind === 'question' && h.status === 'pending');
    assert.equal(q.seq, 1);

    // A pending parent decision wakes exactly once and keeps the wait set.
    const wake = await s.goalBackgroundWake();
    assert.equal(wake.wake, true, JSON.stringify(wake));
    assert.deepEqual(wake.question, { jobId, seq: 1 });
    assert.match(wake.text ?? '', /提问/);
    assert.equal((await s.goalBackgroundWake()).wake, false, 'same question wake claimed once');
    const stRunning = await s.goalStatus();
    assert.equal(stRunning.state, 'running');
    assert.deepEqual(stRunning.waitJobIds, [jobId], 'question wake preserves the wait set');

    await drive(s, notices, prompts);
    assert.equal(questionRoundCalls, 1, 'question wake ran one parent answer round');
    assert.equal(resultRoundCalls, 0, 'no result continuation while the child is still running');
    assert.equal(childCalls, 2, 'child resumed once after parent answer');
    assert.ok(prompts.some((p) => p.includes('ASK_GOAL_Q1') && p.includes(jobId) && p.includes('#1')), `goal prompt carries the pending question with job+seq: ${JSON.stringify(prompts)}`);
    let st = await s.goalStatus();
    assert.equal(st.state, 'waiting-background', 'goal returns to waiting after answering');
    assert.deepEqual(st.waitJobIds, [jobId]);
    assert.equal((await s.goalBackgroundWake()).wake, false, 'answered question does not wake again');
    const childDuring = await waitJob(s, (j) => j.status === 'running' || j.status === 'ok', 'child status');
    assert.equal(childDuring.status, 'running', 'child is still running behind the gate');

    // Release the child: all-success wakes one continuation round that stops at GOAL_REVIEW.
    releaseAfterAnswer();
    const done = await waitJob(s, (j) => j.status === 'ok', 'child done');
    assert.equal(done.resultText, 'GOAL_CHILD_DONE_GUIDED');
    const finalWake = await s.goalBackgroundWake();
    assert.equal(finalWake.wake, true, JSON.stringify(finalWake));
    assert.equal(finalWake.question, undefined);
    await drive(s, notices, prompts);
    assert.equal(resultRoundCalls, 1, 'result continuation ran exactly once');
    assert.equal(questionRoundCalls, 1);
    st = await s.goalStatus();
    assert.equal(st.state, 'review');
    assert.ok(notices.some((n) => /待人评审|review/.test(n)));
    const before = fx.faux.state.callCount;
    await drive(s, notices, prompts);
    assert.equal((await s.goalBackgroundWake()).wake, false);
    await sleep(80);
    assert.equal(fx.faux.state.callCount, before, 'stopped goal makes no further requests');
  } finally {
    releaseAfterAnswer();
    await s.close().catch(() => {});
  }
});

test('the same unanswered question wakes the goal only once and never auto-restarts the child', { timeout: 50_000 }, async () => {
  const fx = setup();
  let jobId = '';
  let childCalls = 0;
  let continuationCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('继续目标的授权步骤')) {
      continuationCalls += 1;
      return fauxAssistantMessage([fauxText('未答复该问题')]);
    }
    if (lastUser.includes('GOAL_ONCE_CHILD')) {
      childCalls += 1;
      if (lastUser.includes('【结构化任务】') && !toolText.includes('父会话')) {
        return fauxAssistantMessage([fauxToolCall('ask_parent', { text: 'ASK_ONCE_Q' }, { id: 'gq1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('SHOULD_STAY_PARKED')]);
    }
    if (lastUser.includes('GOAL_ONCE_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'once', task: 'GOAL_ONCE_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      jobId = /任务ID=(bg-[0-9a-f]{8})/.exec(toolText)![1]!;
      return fauxAssistantMessage([fauxText('已交给后台')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  const notices: string[] = [];
  const prompts: string[] = [];
  try {
    await s.goalCommand('--minutes 5 --rounds 3 GOAL_ONCE_MAIN 后台一次唤醒');
    await drive(s, notices, prompts);
    const pending = await waitJob(s, (j) => (j.handoffs ?? []).some((h: any) => h.kind === 'question' && h.status === 'pending'), 'pending question');
    jobId = jobId || pending.jobId;
    const wake = await s.goalBackgroundWake();
    assert.equal(wake.wake, true);
    assert.equal((await s.goalBackgroundWake()).wake, false);
    await drive(s, notices, prompts);
    assert.equal(continuationCalls, 1, 'one parent answer round ran');
    assert.equal(childCalls, 1, 'child remained parked and was not restarted');
    const st = await s.goalStatus();
    assert.equal(st.state, 'waiting-background');
    assert.deepEqual(st.waitJobIds, [jobId]);
    // Parent did not answer: the same question sequence is already claimed and must not wake again.
    const again = await s.goalBackgroundWake();
    assert.equal(again.wake, false, `same question wake must not repeat: ${JSON.stringify(again)}`);
    assert.equal(again.wait, true);
    await drive(s, notices, prompts);
    assert.equal(continuationCalls, 1, 'no extra parent round without a new question');
    assert.equal(childCalls, 1, 'no child request without a new authorization');
    const before = fx.faux.state.callCount;
    await sleep(120);
    assert.equal(fx.faux.state.callCount, before, 'no automatic restart/request while waiting');
    // Cancelling the job still stops the waiting goal without dispatch.
    const cancelled = await s.cancelBackgroundDelegate(jobId);
    assert.equal(cancelled.ok, true, cancelled.text);
    const stopped = await s.goalBackgroundWake();
    assert.equal(stopped.wake, false);
    assert.match(stopped.text ?? '', /background-failed|delegate-failed/);
    assert.equal((await s.goalStatus()).state, 'delegate-failed');
    assert.equal(continuationCalls, 1);
  } finally {
    await s.close().catch(() => {});
  }
});

test('pure goal wait decision picks one new question wake and suppresses claimed or terminal cases', () => {
  const now = Date.now();
  const base: GoalDocState = {
    ...emptyGoalState(),
    state: 'waiting-background', rounds: 3, round: 1,
    until: now + 60_000, waitJobIds: ['bg-a', 'bg-b'], dispatched: 1,
  };
  assert.deepEqual(
    decideGoalBackgroundWait({
      goal: base, now, statuses: ['running', 'running'],
      pendingQuestions: [{ jobId: 'bg-a', seq: 2 }, { jobId: 'bg-b', seq: 1 }],
    }),
    { action: 'wake', question: { jobId: 'bg-b', seq: 1 } },
  );
  assert.deepEqual(
    decideGoalBackgroundWait({
      goal: { ...base, wokenQuestionKeys: ['bg-b:1'] }, now, statuses: ['running', 'running'],
      pendingQuestions: [{ jobId: 'bg-a', seq: 2 }, { jobId: 'bg-b', seq: 1 }],
    }),
    { action: 'wake', question: { jobId: 'bg-a', seq: 2 } },
  );
  assert.deepEqual(
    decideGoalBackgroundWait({
      goal: { ...base, wokenQuestionKeys: ['bg-a:2', 'bg-b:1'] }, now, statuses: ['running', 'running'],
      pendingQuestions: [{ jobId: 'bg-a', seq: 2 }, { jobId: 'bg-b', seq: 1 }],
    }),
    { action: 'wait' },
  );
  assert.deepEqual(
    decideGoalBackgroundWait({
      goal: base, now, statuses: ['failed', 'running'],
      pendingQuestions: [{ jobId: 'bg-a', seq: 2 }],
    }),
    { action: 'stop', state: 'delegate-failed', reason: 'background-failed' },
  );
  assert.deepEqual(
    decideGoalBackgroundWait({
      goal: { ...base, round: 4 }, now, statuses: ['running', 'running'],
      pendingQuestions: [{ jobId: 'bg-a', seq: 2 }],
    }),
    { action: 'stop', state: 'limit', reason: 'rounds' },
  );
  assert.deepEqual(
    decideGoalBackgroundWait({
      goal: { ...base, until: now - 1 }, now, statuses: ['running', 'running'],
      pendingQuestions: [{ jobId: 'bg-a', seq: 2 }],
    }),
    { action: 'stop', state: 'timeout', reason: 'deadline' },
  );
});
