/**
 * Goal background waiting and host continuation (offline, faux provider,
 * real durable + SQLite): a Goal round that hands work to background
 * delegates waits without dispatching, wakes exactly once when every waited
 * job succeeds, and never dispatches on failure, cancellation, user input,
 * deadline or exhausted round quota.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { inspectUnfinished, openSession, RecoveryBlockedError, type HarnessSession } from '../../src/harness/session.ts';
import { resolveDelegateRoute, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { decideGoalBackgroundWait, emptyGoalState, runGoalLoop, type GoalDocState } from '../../src/harness/goal.ts';
import type { Profile } from '../../src/harness/profile.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const profile: Profile = {
  profile: 1, id: 'goal-background',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: { scout: { model: 'weak', thinking: 'low' } },
};

function setup(home = mkdtempSync(join(tmpdir(), 'myos-goal-bg-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-bg-cwd-'));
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

async function openWithFx(home: string, cwd: string, fx: ReturnType<typeof setup>, id?: string, extra: Record<string, unknown> = {}): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home, cwd, models: fx.models, model: fx.model, ...(id ? { id } : {}), ...extra,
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

async function drive(session: HarnessSession, notices: string[], requests: string[]): Promise<void> {
  await runGoalLoop({
    goalNextRound: () => session.goalNextRound(),
    goalAfterRound: (ticket, outcome) => session.goalAfterRound(ticket, outcome),
    goalAbortRound: (ticket, reason) => session.goalAbortRound(ticket, reason),
  }, async (prompt, display, askOpts) => {
    requests.push(askOpts.runId);
    const r = await session.ask(prompt, { runId: askOpts.runId, goalRoundId: askOpts.runId, displayText: display });
    return { ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage };
  }, (line) => notices.push(line));
}

async function waitJobStatus(session: HarnessSession, jobId: string, status: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const job = (await session.backgroundDelegates()).find((j) => j.jobId === jobId);
    if (job?.status === status) return;
    await sleep(20);
  }
  throw new Error(`job ${jobId} did not reach ${status}`);
}

test('goal waits for every background job, foreground still works, and all-ok wakes one continuation round', { timeout: 40_000 }, async () => {
  const fx = setup();
  let releaseOne!: () => void;
  let releaseTwo!: () => void;
  const gateOne = new Promise<void>((resolve) => { releaseOne = resolve; });
  const gateTwo = new Promise<void>((resolve) => { releaseTwo = resolve; });
  let childOne = 0;
  let childTwo = 0;
  let continuationCalls = 0;
  let foregroundCalls = 0;
  const handler = async (ctx: any) => {
    const msgs = ctx?.messages ?? [];
    const users = msgs.filter((m: any) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('GOAL_BG_CHILD_ONE')) {
      childOne += 1;
      await gateOne;
      return fauxAssistantMessage([fauxText('CHILD_ONE_DONE')]);
    }
    if (lastUser.includes('GOAL_BG_CHILD_TWO')) {
      childTwo += 1;
      await gateTwo;
      return fauxAssistantMessage([fauxText('CHILD_TWO_DONE')]);
    }
    if (lastUser.includes('继续目标的授权步骤')) {
      continuationCalls += 1;
      return fauxAssistantMessage([fauxText('后台结果已收到 GOAL_REVIEW')]);
    }
    if (lastUser.includes('GOAL_BG_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: ['GOAL_BG_CHILD_ONE', 'GOAL_BG_CHILD_TWO'],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('已交给后台')]);
    }
    if (lastUser.includes('FOREGROUND_WHILE_WAIT')) {
      foregroundCalls += 1;
      return fauxAssistantMessage([fauxText('FOREGROUND_OK')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  const notices: string[] = [];
  const requests: string[] = [];
  try {
    const started = await s.goalCommand('--minutes 5 --rounds 3 GOAL_BG_MAIN 后台调查');
    assert.equal(started.run, true);
    await drive(s, notices, requests);
    assert.ok(notices.some((n) => /目标等待后台委派/.test(n)), `waiting notice shown: ${JSON.stringify(notices)}`);
    let st = await s.goalStatus();
    assert.equal(st.state, 'waiting-background');
    assert.equal(st.waitJobIds?.length, 2, `two waited job ids: ${JSON.stringify(st)}`);
    assert.equal(continuationCalls, 0, 'no continuation dispatched while background jobs are live');
    const ids = st.waitJobIds!;

    // Foreground input at the session API still works while the goal waits.
    const fg = await s.ask('FOREGROUND_WHILE_WAIT');
    assert.equal(fg.answer, 'FOREGROUND_OK');
    assert.equal(foregroundCalls, 1);
    assert.equal((await s.goalStatus()).state, 'waiting-background', 'ordinary ask at session level leaves waiting state to the input policy');

    releaseOne();
    await waitJobStatus(s, ids[0]!, 'ok');
    const partial = await s.goalBackgroundWake();
    assert.equal(partial.wake, false, 'one of two succeeded: no wake');
    assert.equal(partial.wait, true);
    assert.equal(continuationCalls, 0);
    assert.equal((await s.goalStatus()).state, 'waiting-background');

    releaseTwo();
    await waitJobStatus(s, ids[1]!, 'ok');
    const wakes = await Promise.all([s.goalBackgroundWake(), s.goalBackgroundWake(), s.goalBackgroundWake()]);
    assert.equal(wakes.filter((w) => w.wake).length, 1, `exactly one concurrent wake claim: ${JSON.stringify(wakes)}`);
    const wake = wakes.find((w) => w.wake)!;
    assert.match(wake.text ?? '', /后台委派全部成功/);
    assert.equal((await s.goalBackgroundWake()).wake, false, 'wake is only claimed once');
    st = await s.goalStatus();
    assert.equal(st.state, 'running');
    assert.ok(st.pendingRoundId, 'wake persisted the continuation round id once');

    await drive(s, notices, requests);
    assert.equal(continuationCalls, 1, 'all-success wake dispatched exactly one continuation round');
    assert.equal(childOne, 1);
    assert.equal(childTwo, 1);
    assert.ok(notices.some((n) => /待人评审|review/.test(n)), `final review stop shown: ${JSON.stringify(notices)}`);
    assert.equal((await s.goalStatus()).state, 'review');
    // Repeated driver/wake calls after the stop make no more requests.
    const before = fx.faux.state.callCount;
    await drive(s, notices, requests);
    assert.equal((await s.goalBackgroundWake()).wake, false);
    await sleep(80);
    assert.equal(fx.faux.state.callCount, before);
  } finally {
    releaseOne();
    releaseTwo();
    await s.close().catch(() => {});
  }
});

test('goal cost accounting survives a waited background child: wake and status never double-count it', { timeout: 40_000 }, async () => {
  // Faux usage cost is zero, so this exercises the accounting path and its
  // dedupe at zero; non-zero background amounts are covered by the pure
  // helper test in goal.test.ts and by manual foreground cost injection.
  const fx = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const handler = async (ctx: any) => {
    const msgs = ctx?.messages ?? [];
    const users = msgs.filter((m: any) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('GOAL_BG_COST_CHILD')) { await gate; return fauxAssistantMessage([fauxText('COST_CHILD_DONE')]); }
    if (lastUser.includes('继续目标的授权步骤')) return fauxAssistantMessage([fauxText('后台结果已收到 GOAL_REVIEW')]);
    if (lastUser.includes('GOAL_BG_COST_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', { background: true, tasks: ['GOAL_BG_COST_CHILD'] }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('已交给后台')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  const notices: string[] = [];
  const requests: string[] = [];
  try {
    await s.goalCommand('--minutes 5 --rounds 3 GOAL_BG_COST_MAIN');
    await drive(s, notices, requests);
    let st = await s.goalStatus();
    assert.equal(st.state, 'waiting-background');
    const jobId = st.waitJobIds![0]!;
    const costWaiting = st.costUsd;
    release();
    await waitJobStatus(s, jobId, 'ok');
    const job = (await s.backgroundDelegates()).find((j) => j.jobId === jobId);
    const jobCost = job?.cost ?? 0;
    st = await s.goalStatus();
    assert.ok(Math.abs(st.costUsd - (costWaiting + jobCost)) < 1e-9, `background cost added once at status, got ${st.costUsd} vs ${costWaiting}+${jobCost}`);
    const wake = await s.goalBackgroundWake();
    assert.equal(wake.wake, true);
    st = await s.goalStatus();
    assert.ok(Math.abs(st.costUsd - (costWaiting + jobCost)) < 1e-9, `wake must not double-count background cost, got ${st.costUsd}`);
    await drive(s, notices, requests);
    st = await s.goalStatus();
    assert.equal(st.state, 'review');
    assert.ok(st.costUsd >= costWaiting + jobCost, 'continuation cost is added on top, never subtracted');
    const finalCost = st.costUsd;
    st = await s.goalStatus();
    assert.ok(Math.abs(st.costUsd - finalCost) < 1e-12, 'repeated status must not double-count');
  } finally {
    release();
    await s.close().catch(() => {});
  }
});

test('explicit stop markers in a live-background round stop at once and background success wakes nothing', { timeout: 40_000 }, async () => {
  for (const marker of ['GOAL_BLOCKED', 'GOAL_REVIEW'] as const) {
    const fx = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let continuationCalls = 0;
    let childCalls = 0;
    const handler = async (ctx: any) => {
      const msgs = ctx?.messages ?? [];
      const users = msgs.filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
      if (lastUser.includes('GOAL_BG_MARKER_CHILD')) {
        childCalls += 1;
        await gate;
        return fauxAssistantMessage([fauxText('MARKER_CHILD_DONE')]);
      }
      if (lastUser.includes('GOAL_BG_MARKER_MAIN')) {
        if (!toolText.includes('任务ID=bg-')) {
          return fauxAssistantMessage([fauxToolCall('delegate', {
            background: true, tasks: ['GOAL_BG_MARKER_CHILD'],
          }, { id: 'd1' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText(`已交给后台 ${marker}`)]);
      }
      if (lastUser.includes('继续目标的授权步骤')) {
        continuationCalls += 1;
        return fauxAssistantMessage([fauxText('UNEXPECTED_CONTINUATION')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 12 }, () => handler));
    const s = await openWithFx(fx.home, fx.cwd, fx);
    const notices: string[] = [];
    const requests: string[] = [];
    try {
      await s.goalCommand('--minutes 5 --rounds 3 GOAL_BG_MARKER_MAIN');
      await drive(s, notices, requests);
      const expectedState = marker === 'GOAL_BLOCKED' ? 'blocked' : 'review';
      const st = await s.goalStatus();
      assert.equal(st.state, expectedState, `${marker}: live background must not cover the stop marker`);
      assert.equal(st.reason, marker === 'GOAL_BLOCKED' ? 'blocked' : 'review');
      assert.equal(st.waitJobIds, undefined, `${marker}: a stopped goal waits on no background job`);
      assert.ok(!notices.some((n) => /目标等待后台委派/.test(n)), `${marker}: no waiting notice for a stopped round: ${JSON.stringify(notices)}`);
      assert.ok(notices.some((n) => n.includes(marker)), `${marker}: stop notice names the marker: ${JSON.stringify(notices)}`);
      assert.equal(continuationCalls, 0);
      // Release the still-running child: its success must not resurrect the
      // stopped goal, and no new model request may be dispatched.
      let jobId = '';
      for (let i = 0; i < 200 && !jobId; i++) {
        jobId = (await s.backgroundDelegates())[0]?.jobId ?? '';
        if (!jobId) await sleep(20);
      }
      assert.ok(jobId, 'background job was handed off before the stop');
      release();
      await waitJobStatus(s, jobId, 'ok');
      assert.equal(childCalls, 1);
      const wake = await s.goalBackgroundWake();
      assert.equal(wake.wake, false, `${marker}: background success after the stop must not wake`);
      const before = fx.faux.state.callCount;
      await drive(s, notices, requests);
      await s.goalBackgroundWake();
      await sleep(80);
      assert.equal(continuationCalls, 0, `${marker}: no continuation request after background release`);
      assert.equal(fx.faux.state.callCount, before, `${marker}: zero new model requests after background release`);
      assert.equal((await s.goalStatus()).state, expectedState);
    } finally {
      release();
      await s.close().catch(() => {});
    }
  }
});

test('background failure or cancellation stops the waiting goal without a new round', { timeout: 40_000 }, async () => {
  for (const mode of ['failure', 'cancel'] as const) {
    const fx = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let continuationCalls = 0;
    const handler = async (ctx: any) => {
      const msgs = ctx?.messages ?? [];
      const users = msgs.filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
      if (lastUser.includes('GOAL_BG_FAIL_CHILD')) {
        await gate;
        if (mode === 'failure') {
          return fauxAssistantMessage([fauxText('')], { stopReason: 'error', errorMessage: 'child provider down' });
        }
        return fauxAssistantMessage([fauxText('SHOULD_NOT_FINISH')]);
      }
      if (lastUser.includes('GOAL_BG_FAIL_MAIN')) {
        if (!toolText.includes('任务ID=bg-')) {
          return fauxAssistantMessage([fauxToolCall('delegate', {
            background: true, tasks: ['GOAL_BG_FAIL_CHILD'],
          }, { id: 'd1' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('已交给后台')]);
      }
      if (lastUser.includes('继续目标的授权步骤')) {
        continuationCalls += 1;
        return fauxAssistantMessage([fauxText('UNEXPECTED_CONTINUATION')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 12 }, () => handler));
    const s = await openWithFx(fx.home, fx.cwd, fx);
    const notices: string[] = [];
    const requests: string[] = [];
    try {
      await s.goalCommand('--minutes 5 --rounds 3 GOAL_BG_FAIL_MAIN');
      await drive(s, notices, requests);
      let st = await s.goalStatus();
      assert.equal(st.state, 'waiting-background');
      const jobId = st.waitJobIds![0]!;
      release();
      if (mode === 'cancel') {
        const cancelled = await s.cancelBackgroundDelegate(jobId);
        assert.equal(cancelled.ok, true, cancelled.text);
        await waitJobStatus(s, jobId, 'aborted');
      } else {
        await waitJobStatus(s, jobId, 'failed');
      }
      const wake = await s.goalBackgroundWake();
      assert.equal(wake.wake, false, `${mode}: no wake on failed/cancelled job`);
      assert.match(wake.text ?? '', /delegate-failed|background-failed/);
      st = await s.goalStatus();
      assert.equal(st.state, 'delegate-failed');
      assert.equal(st.reason, 'background-failed');
      await drive(s, notices, requests);
      assert.equal(continuationCalls, 0, `${mode}: no continuation request`);
      await sleep(80);
      assert.equal(continuationCalls, 0);
    } finally {
      release();
      await s.close().catch(() => {});
    }
  }
});

test('user input, pause and clear while waiting prevent all later dispatch', { timeout: 40_000 }, async () => {
  for (const mode of ['user-input', 'pause', 'clear'] as const) {
    const fx = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let continuationCalls = 0;
    const handler = async (ctx: any) => {
      const msgs = ctx?.messages ?? [];
      const users = msgs.filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
      if (lastUser.includes('GOAL_BG_STOP_CHILD')) {
        await gate;
        return fauxAssistantMessage([fauxText('CHILD_DONE_AFTER_STOP')]);
      }
      if (lastUser.includes('GOAL_BG_STOP_MAIN')) {
        if (!toolText.includes('任务ID=bg-')) {
          return fauxAssistantMessage([fauxToolCall('delegate', {
            background: true, tasks: ['GOAL_BG_STOP_CHILD'],
          }, { id: 'd1' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('已交给后台')]);
      }
      if (lastUser.includes('继续目标的授权步骤')) {
        continuationCalls += 1;
        return fauxAssistantMessage([fauxText('UNEXPECTED_CONTINUATION')]);
      }
      return fauxAssistantMessage([fauxText('USER_REPLY_OK')]);
    };
    fx.faux.setResponses(Array.from({ length: 12 }, () => handler));
    const s = await openWithFx(fx.home, fx.cwd, fx);
    const notices: string[] = [];
    const requests: string[] = [];
    try {
      await s.goalCommand('--minutes 5 --rounds 3 GOAL_BG_STOP_MAIN');
      await drive(s, notices, requests);
      const st0 = await s.goalStatus();
      assert.equal(st0.state, 'waiting-background');
      const jobId = st0.waitJobIds![0]!;
      if (mode === 'user-input') {
        await s.goalOnUserInput();
        // The foreground ask still runs normally after the new instruction.
        const r = await s.ask('new instruction while waiting');
        assert.equal(r.answer, 'USER_REPLY_OK');
      } else if (mode === 'pause') {
        await s.goalCommand('pause');
      } else {
        await s.goalCommand('clear');
      }
      release();
      await waitJobStatus(s, jobId, 'ok');
      const wake = await s.goalBackgroundWake();
      assert.equal(wake.wake, false, `${mode}: no wake after the goal left waiting`);
      assert.equal(wake.text, undefined);
      await sleep(80);
      assert.equal(continuationCalls, 0, `${mode}: no continuation dispatched`);
      const after = await s.goalStatus();
      assert.equal(after.state, mode === 'user-input' ? 'user-input' : mode === 'pause' ? 'paused' : 'none');
    } finally {
      release();
      await s.close().catch(() => {});
    }
  }
});

test('deadline while waiting and exhausted round quota stop without dispatch', { timeout: 40_000 }, async () => {
  // Deadline: mutate the durable goal document past its until while the
  // background job is still gated, then the wake check must stop without a round.
  {
    const fx = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let continuationCalls = 0;
    const handler = async (ctx: any) => {
      const msgs = ctx?.messages ?? [];
      const users = msgs.filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
      if (lastUser.includes('GOAL_BG_DEADLINE_CHILD')) {
        await gate;
        return fauxAssistantMessage([fauxText('LATE_CHILD')]);
      }
      if (lastUser.includes('GOAL_BG_DEADLINE_MAIN')) {
        if (!toolText.includes('任务ID=bg-')) {
          return fauxAssistantMessage([fauxToolCall('delegate', {
            background: true, tasks: ['GOAL_BG_DEADLINE_CHILD'],
          }, { id: 'd1' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('已交给后台')]);
      }
      if (lastUser.includes('继续目标的授权步骤')) {
        continuationCalls += 1;
        return fauxAssistantMessage([fauxText('UNEXPECTED_CONTINUATION')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 10 }, () => handler));
    let s = await openWithFx(fx.home, fx.cwd, fx);
    try {
      await s.goalCommand('--minutes 5 --rounds 3 GOAL_BG_DEADLINE_MAIN');
      await drive(s, [], []);
      assert.equal((await s.goalStatus()).state, 'waiting-background');
      // Move the clock past the persisted absolute deadline: the wake check
      // must stop without dispatching a new goal round.
      const realNow = Date.now;
      Date.now = () => realNow() + 10 * 60_000;
      let wake: Awaited<ReturnType<HarnessSession['goalBackgroundWake']>>;
      try {
        wake = await s.goalBackgroundWake();
      } finally {
        Date.now = realNow;
      }
      assert.equal(wake.wake, false);
      assert.match(wake.text ?? '', /timeout|deadline/);
      const st = await s.goalStatus();
      assert.equal(st.state, 'timeout');
      assert.equal(st.reason, 'deadline');
      assert.equal(continuationCalls, 0);
      release();
      await sleep(100);
      assert.equal(continuationCalls, 0);
    } finally {
      release();
      await s.close().catch(() => {});
    }
  }
  // Quota exhaustion: the background handoff happens in the last allowed
  // round (--rounds 1 -> first + one continuation), so no next round exists.
  {
    const fx = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let goalRoundRequests = 0;
    const handler = async (ctx: any) => {
      const msgs = ctx?.messages ?? [];
      const users = msgs.filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
      if (lastUser.includes('GOAL_BG_QUOTA_CHILD')) {
        await gate;
        return fauxAssistantMessage([fauxText('QUOTA_CHILD_DONE')]);
      }
      if (lastUser.includes('GOAL_BG_QUOTA_MAIN')) {
        if (lastUser.includes('继续目标的授权步骤')) {
          goalRoundRequests += 1;
          if (!toolText.includes('任务ID=bg-')) {
            return fauxAssistantMessage([fauxToolCall('delegate', {
              background: true, tasks: ['GOAL_BG_QUOTA_CHILD'],
            }, { id: 'd1' })], { stopReason: 'toolUse' });
          }
          return fauxAssistantMessage([fauxText('已交给后台')]);
        }
        return fauxAssistantMessage([fauxText('第一轮计划')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 12 }, () => handler));
    const s = await openWithFx(fx.home, fx.cwd, fx);
    const notices: string[] = [];
    try {
      await s.goalCommand('--minutes 5 --rounds 1 GOAL_BG_QUOTA_MAIN');
      await drive(s, notices, []);
      const st = await s.goalStatus();
      assert.equal(st.state, 'limit', `quota exhausted stops without waiting: ${JSON.stringify(st)}`);
      assert.equal(st.reason, 'rounds');
      assert.equal(goalRoundRequests, 2, 'only the allowed continuation round (tool call + final answer) was requested');
      assert.ok(notices.some((n) => /limit \/ rounds/.test(n)), `rounds stop notice: ${JSON.stringify(notices)}`);
      const before = fx.faux.state.callCount;
      release();
      await sleep(150);
      const wake = await s.goalBackgroundWake();
      assert.equal(wake.wake, false);
      assert.equal(fx.faux.state.callCount, before, 'no new model request after quota exhaustion');
    } finally {
      release();
      await s.close().catch(() => {});
    }
  }
});


const recoverySeedPath = join(dirname(fileURLToPath(import.meta.url)), 'goal-background-seed.ts');

test('restart with a goal waiting on background requires confirmation; continue wakes once, abandon stops', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-bg-rec-'));
  const ready = join(home, 'ready');
  const child = spawn(process.execPath, [recoverySeedPath, home, ready, '/tmp'], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });
  try {
    const deadline = Date.now() + 20_000;
    while (true) {
      if (existsSync(ready) && existsSync(ready + '.info')) break;
      if (child.exitCode !== null) throw new Error(`goal background seed exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`goal background seed never ready: ${stderr}`);
      await sleep(50);
    }
    const info = JSON.parse(readFileSync(ready + '.info', 'utf8')) as {
      sessionId: string; jobId: string; roundId: string; objective: string;
    };
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);

    // Read-only report names the waiting goal and its background task; no
    // open without explicit confirmation and zero upstream requests.
    const probe = setup();
    const report = await inspectUnfinished({
      home, cwd: '/tmp', models: probe.models, model: probe.model, id: info.sessionId,
    });
    assert.equal(report.checkError, undefined);
    assert.equal(probe.faux.state.callCount, 0, 'inspect makes zero requests');
    const pending = report.goals?.find((g) => g.sessionId === info.sessionId);
    assert.ok(pending, `waiting goal appears in recovery report: ${JSON.stringify(report)}`);
    assert.equal(pending!.state, 'waiting-background');
    assert.deepEqual(pending!.waitJobIds, [info.jobId]);
    assert.equal(pending!.waitRoundId, info.roundId);
    assert.ok(report.tasks.some((t) => t.kind === 'background' || t.kind === 'myos.delegate.background'), 'background task reported');
    assert.ok(report.affectedSessionIds.includes(info.sessionId));

    const blocked = setup(home);
    await assert.rejects(
      openSession({
        home, cwd: '/tmp', models: blocked.models, model: blocked.model, id: info.sessionId,
        policy: { delegate: () => ({ run: async () => [], rt: blocked.rt }) },
      }),
      (e: unknown) => e instanceof RecoveryBlockedError,
      'unconfirmed waiting goal blocks open',
    );
    assert.equal(blocked.faux.state.callCount, 0, 'blocked open makes zero requests');

    // Abandon pauses the waiting goal and terminates background work with zero requests.
    const abandonHome = mkdtempSync(join(tmpdir(), 'myos-goal-bg-rec-abandon-'));
    cpSync(home, abandonHome, { recursive: true });
    const ab = setup(abandonHome);
    let abandoned: HarnessSession | undefined;
    try {
      abandoned = await openWithFx(abandonHome, ab.cwd, ab, info.sessionId, { recoveryDecision: { action: 'abandon' } });
      await sleep(150);
      assert.equal(ab.faux.state.callCount, 0, 'abandon makes zero model requests');
      const st = await abandoned.goalStatus();
      assert.equal(st.state, 'paused');
      assert.equal(st.reason, 'recovery-abandoned');
      assert.equal(st.waitJobIds, undefined);
      const resumed = await abandoned.goalResumePending();
      assert.equal(resumed.run, false);
    } finally {
      await abandoned?.close().catch(() => {});
      rmSync(abandonHome, { recursive: true, force: true });
    }

    // Explicit continue resumes the same background job; all-ok wakes one
    // continuation round (and no second round after the stop).
    const fx = setup(home);
    let continuationRequests = 0;
    const handler = async (ctx: any) => {
      const msgs = ctx?.messages ?? [];
      const users = msgs.filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      if (lastUser.includes('GOAL_RECOVERY_CHILD')) {
        return fauxAssistantMessage([fauxText('GOAL_RECOVERED_CHILD_DONE')]);
      }
      if (lastUser.includes('继续目标的授权步骤')) {
        continuationRequests += 1;
        return fauxAssistantMessage([fauxText('GOAL_RECOVERED_CONTINUATION GOAL_REVIEW')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 10 }, () => handler));
    let session: HarnessSession | undefined;
    try {
      session = await openWithFx(home, fx.cwd, fx, info.sessionId, { recoveryDecision: { action: 'continue' } });
      await waitJobStatus(session, info.jobId, 'ok');
      assert.equal(continuationRequests, 0, 'opening alone does not dispatch the continuation');
      const wake = await session.goalBackgroundWake();
      assert.equal(wake.wake, true, `wake after recovery: ${JSON.stringify(wake)}`);
      assert.equal((await session.goalBackgroundWake()).wake, false, 'wake claimed only once');
      await drive(session, [], []);
      assert.equal(continuationRequests, 1, 'exactly one continuation round after recovery');
      const st = await session.goalStatus();
      assert.equal(st.state, 'review');
      const before = fx.faux.state.callCount;
      await drive(session, [], []);
      await session.goalBackgroundWake();
      await sleep(80);
      assert.equal(fx.faux.state.callCount, before, 'no more requests after stopped goal');
    } finally {
      await session?.close().catch(() => {});
    }
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
});

test('plain wake claimed while input arrives serializes the goal drive before the user turn', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'myos-goal-bg-plain-'));
  const childFile = join(dir, 'child.mjs');
  const wakeGateFile = join(dir, 'release-wake');
  const driveGateFile = join(dir, 'release-drive');
  const plainUrl = new URL('../../src/tui/plain.ts', import.meta.url).href;
  writeFileSync(childFile, `import { existsSync } from 'node:fs';
import { startPlain } from ${JSON.stringify(plainUrl)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (s) => process.stdout.write(s + '\\n');
const waitFile = async (path) => { while (!existsSync(path)) await sleep(10); };
let wakeCalls = 0;
await startPlain({
  title: 'T', home: ${JSON.stringify(dir)},
  ctx: {
    goalBackgroundWake: async () => {
      wakeCalls += 1;
      if (wakeCalls > 1) return { wake: false };
      out('WAKE_BUSY');
      await waitFile(${JSON.stringify(wakeGateFile)});
      return { wake: true, text: 'WAKE_TEXT' };
    },
    goalNextRound: async () => {
      out('GOAL_NEXT_START');
      await waitFile(${JSON.stringify(driveGateFile)});
      out('GOAL_NEXT_RETURN');
      return { ticket: { roundId: 'g-wake', round: 1, prompt: 'GOAL_PROMPT', display: '目标续行 1/2', objective: '测试' } };
    },
    goalAfterRound: async () => { out('GOAL_AFTER'); return { next: false, text: 'GOAL_DONE' }; },
    goalAbortRound: async () => ({ next: false }),
  },
  ask: async (text, _delta, _signal, _tool, _toolResult, _display, askOpts) => {
    if (askOpts && askOpts.goalRound) {
      out('GOAL_ASK_START');
      return { ok: true, text: 'GOAL_ANSWER', status: 'ok', runId: askOpts.runId };
    }
    out('USER_ASK_START:' + text);
    return { ok: true, text: 'USER_ANSWER:' + text, status: 'ok' };
  },
});
out('REPL_DONE');
`);
  const child = spawn(process.execPath, ['--experimental-strip-types', childFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { err += String(d); });
  const waitOut = async (pred: (s: string) => boolean, what: string, ms = 10_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred(out)) return;
      if (child.exitCode !== null) throw new Error(`plain child exited ${child.exitCode} before ${what}: out=${JSON.stringify(out)} err=${JSON.stringify(err)}`);
      await sleep(10);
    }
    throw new Error(`timeout waiting for ${what}: out=${JSON.stringify(out)} err=${JSON.stringify(err)}`);
  };
  try {
    await waitOut((s) => s.includes('WAKE_BUSY'), 'background wake poll in flight');
    child.stdin.write('hello\n');
    // Let readline consume the line and enter the wake wait while the wake
    // claim is still held by the file gate.
    await sleep(300);
    writeFileSync(wakeGateFile, '1');
    await waitOut((s) => s.includes('GOAL_NEXT_START'), 'woken goal drive started');
    await sleep(300);
    assert.ok(!out.includes('USER_ASK_START'), `user turn must not start while the goal drive is blocked: ${JSON.stringify(out)}`);
    writeFileSync(driveGateFile, '1');
    await waitOut((s) => s.includes('GOAL_AFTER') && s.includes('USER_ANSWER:hello'), 'goal drive finished then user turn answered');
    assert.ok(out.indexOf('GOAL_ASK_START') < out.indexOf('GOAL_AFTER'), 'goal round ran inside the drive');
    assert.ok(out.indexOf('GOAL_AFTER') < out.indexOf('USER_ASK_START'), `user turn started only after the goal drive: ${JSON.stringify(out)}`);
    assert.equal(out.split('USER_ASK_START').length - 1, 1, 'user input ran exactly once');
    child.stdin.write('/exit\n');
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`plain child did not exit: out=${out} err=${err}`)), 5000);
      child.once('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, `plain child exited ${code}: ${err}`);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pure background wait decision covers all statuses, deadline and round budget', () => {
  const base = {
    ...emptyGoalState(), state: 'waiting-background', rounds: 2, round: 1,
    until: Date.now() + 60_000, waitJobIds: ['bg-a', 'bg-b'], dispatched: 1,
  } as GoalDocState;
  assert.deepEqual(decideGoalBackgroundWait({ goal: base, now: Date.now(), statuses: ['ok', 'running'] }), { action: 'wait' });
  assert.deepEqual(decideGoalBackgroundWait({ goal: base, now: Date.now(), statuses: ['ok', 'ok'] }), { action: 'wake' });
  assert.deepEqual(decideGoalBackgroundWait({ goal: base, now: Date.now(), statuses: ['ok', 'failed'] }), { action: 'stop', state: 'delegate-failed', reason: 'background-failed' });
  assert.deepEqual(decideGoalBackgroundWait({ goal: base, now: Date.now(), statuses: ['aborted', 'running'] }), { action: 'stop', state: 'delegate-failed', reason: 'background-failed' });
  assert.deepEqual(decideGoalBackgroundWait({ goal: base, now: Date.now(), statuses: ['timeout', 'ok'] }), { action: 'stop', state: 'delegate-failed', reason: 'background-failed' });
  assert.deepEqual(decideGoalBackgroundWait({ goal: base, now: Date.now(), statuses: ['ok', 'missing'] }), { action: 'stop', state: 'paused-delegation', reason: 'result-unclear' });
  assert.deepEqual(decideGoalBackgroundWait({ goal: { ...base, until: Date.now() - 1 }, now: Date.now(), statuses: ['ok', 'ok'] }), { action: 'stop', state: 'timeout', reason: 'deadline' });
  assert.deepEqual(decideGoalBackgroundWait({ goal: { ...base, round: 3, rounds: 2 }, now: Date.now(), statuses: ['ok', 'ok'] }), { action: 'stop', state: 'limit', reason: 'rounds' });
});
