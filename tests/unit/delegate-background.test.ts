/**
 * Background read-only delegation (offline, faux provider, real durable + SQLite):
 * explicit background handoff returns a stable job id immediately, the main
 * session keeps accepting input, progress/result refs/notices keep their
 * parent ownership, the child stays read-only, per-run quota is shared, and
 * cancellation stops the child without rescheduling it.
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
  profile: 1, id: 'background-test',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: {
    scout: { model: 'weak', thinking: 'low' },
    reviewer: { model: 'strong', thinking: 'high' },
  },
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

function setup(home = mkdtempSync(join(tmpdir(), 'myos-bg-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-bg-cwd-'));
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

async function openWithFx(home: string, cwd: string, fx: ReturnType<typeof setup>, id?: string): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home, cwd, models: fx.models, model: fx.model, ...(id ? { id } : {}),
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt: fx.rt }) },
  });
  session = s;
  return s;
}

test('background handoff returns immediately, main input continues, progress/result/notice keep ownership', { timeout: 30_000 }, async () => {
  const fx = setup();
  let releaseChildren!: () => void;
  const gate = new Promise<void>((resolve) => { releaseChildren = resolve; });
  const seen: any[] = [];
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    seen.push({ user: lastUser, toolText });
    if (lastUser.includes('BG_SEARCH')) {
      if (!toolText.includes('search-progress')) {
        return fauxAssistantMessage([fauxToolCall('report_progress', { text: 'search-progress' }, { id: 'p1' })], { stopReason: 'toolUse' });
      }
      await gate;
      return fauxAssistantMessage([fauxText('SEARCH_DONE')]);
    }
    if (lastUser.includes('BG_REVIEW')) {
      if (!toolText.includes('review-progress')) {
        return fauxAssistantMessage([fauxToolCall('report_progress', { text: 'review-progress' }, { id: 'p2' })], { stopReason: 'toolUse' });
      }
      await gate;
      return fauxAssistantMessage([fauxText('REVIEW_DONE')]);
    }
    if (lastUser.includes('MAIN_TASK_1')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true,
          tasks: [
            { id: 'search', task: 'BG_SEARCH 定位', deliverables: ['入口'], forbidden: ['AGENTS.md'], role: 'scout' },
            { id: 'review', task: 'BG_REVIEW 评审', deliverables: ['风险'], forbidden: ['spec/**'], role: 'reviewer' },
          ],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('MAIN_STARTED')]);
    }
    if (lastUser.includes('MAIN_TASK_2')) return fauxAssistantMessage([fauxText('MAIN_SECOND_OK')]);
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r1 = await s.ask('MAIN_TASK_1');
    assert.equal(r1.status, 'ok');
    assert.equal(r1.answer, 'MAIN_STARTED', 'parent turn finished without waiting for children');
    const toolText = r1.events.filter((e) => e.type === 'tool.result').map((e) => String((e.payload as any).text)).join('\n');
    const ids = [...toolText.matchAll(/任务ID=(bg-[0-9a-f]{8})/g)].map((m) => m[1]!);
    assert.equal(ids.length, 2, `two stable background ids returned: ${toolText}`);
    const jobs0 = await s.backgroundDelegates();
    assert.equal(jobs0.length, 2);
    assert.deepEqual(jobs0.map((j) => j.jobId).sort(), [...ids].sort());
    assert.ok(jobs0.every((j) => j.parentRunId === r1.run_id && j.parentSessionId === s.id && j.callId === 'd1'));
    assert.ok(jobs0.every((j) => j.status === 'running' || j.status === 'queued'));

    // Main session keeps accepting input while both children are still gated.
    const r2 = await s.ask('MAIN_TASK_2');
    assert.equal(r2.answer, 'MAIN_SECOND_OK');
    assert.equal(fx.faux.state.callCount >= 5, true, 'children and main input all issued their own requests');

    // Progress from both children is visible in the job records before completion.
    let mid = await s.backgroundDelegates();
    for (let i = 0; i < 40 && mid.some((j) => !j.progress); i++) {
      await sleep(25);
      mid = await s.backgroundDelegates();
    }
    const byItem = new Map(mid.map((j) => [j.itemId, j]));
    assert.equal(byItem.get('search')?.progress, 'search-progress');
    assert.equal(byItem.get('review')?.progress, 'review-progress');
    assert.equal(byItem.get('search')?.progressLog?.[0]?.seq, 1);
    assert.equal(byItem.get('search')?.model, 'faux/weak-model@low');
    assert.equal(byItem.get('review')?.model, 'faux/strong-model@high');
    assert.deepEqual(byItem.get('search')?.forbidden, ['AGENTS.md']);

    releaseChildren();
    let jobs = await s.backgroundDelegates();
    for (let i = 0; i < 100 && jobs.some((j) => j.status !== 'ok'); i++) {
      await sleep(25);
      jobs = await s.backgroundDelegates();
    }
    assert.ok(jobs.every((j) => j.status === 'ok'), `jobs settled ok: ${JSON.stringify(jobs.map((j) => [j.jobId, j.status, j.error]))}`);
    const done = new Map(jobs.map((j) => [j.itemId, j]));
    assert.equal(done.get('search')?.resultText, 'SEARCH_DONE');
    assert.equal(done.get('review')?.resultText, 'REVIEW_DONE');
    assert.ok(done.get('search')?.resultRef?.answerEntryId && done.get('search')?.resultRef?.notificationEntryId);
    assert.equal(done.get('search')?.notice.includes('SEARCH_DONE'), true);

    // Durable notice entry lives in the parent conversation with job ownership.
    const parentConvId = Number(findSession(fx.home, s.id)!.convId);
    const entries = await readParentEntries(fx.home, fx.models, fx.cwd, parentConvId);
    const notices = entries.filter((e) => e.kind === 'myos.delegate.notice');
    assert.equal(notices.length, 2, 'one durable completion notice per job');
    for (const n of notices) {
      assert.equal((n.data as any).parent_session_id, s.id);
      assert.equal((n.data as any).parent_run_id, r1.run_id);
      assert.equal((n.data as any).call_id, 'd1');
      assert.ok(ids.includes((n.data as any).job_id));
      assert.equal(typeof (n.data as any).result_ref?.answerEntryId, 'number');
    }

    // Event ownership: background progress/terminal under the job run, notice under the parent run.
    const all = eventsOf(fx.home);
    const jobEvents = all.filter((e) => e.payload?.background === true && ids.includes(e.payload?.jobId));
    assert.ok(jobEvents.some((e) => e.type === 'run.started' && e.payload.parent_run_id === r1.run_id));
    assert.ok(jobEvents.some((e) => e.type === 'task.progress' && e.payload.phase === 'progress'));
    assert.equal(jobEvents.filter((e) => e.type === 'task.progress' && e.payload.terminal).length, 2);
    assert.equal(jobEvents.filter((e) => e.type === 'task.notice').length, 2);
    for (const e of jobEvents.filter((x) => x.type === 'task.notice')) {
      assert.equal(e.run_id, r1.run_id, 'completion notice belongs to the parent run');
      assert.equal(e.payload.parent_session_id, s.id);
      assert.equal(e.payload.call_id, 'd1');
    }

    const noticesOnce = await s.backgroundNotices();
    assert.equal(noticesOnce.length, 2);
    assert.equal((await s.backgroundNotices()).length, 0, 'terminal notices are announced once per process');
    const statusText = await s.backgroundCommand(`status ${ids[0]}`);
    assert.match(statusText, /状态：ok（完成）/);
    assert.match(statusText, /父轮次=/);
    assert.match(statusText, /结果引用=conv:/);
  } finally {
    releaseChildren();
    await s.close().catch(() => {});
  }
});

test('background child stays read-only: write, bash and nested delegate are rejected', { timeout: 30_000 }, async () => {
  const fx = setup();
  const forbiddenPath = join(fx.cwd, 'bg-write.txt');
  const childSaw: string[] = [];
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('BG_READONLY')) {
      childSaw.push(toolText);
      if (!toolText) {
        return fauxAssistantMessage([
          fauxToolCall('write', { path: forbiddenPath, content: 'nope' }, { id: 'w1' }),
          fauxToolCall('bash', { command: 'touch nope' }, { id: 'b1' }),
          fauxToolCall('delegate', { task: 'nested' }, { id: 'n1' }),
        ], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('READONLY_CHILD_DONE')]);
    }
    if (lastUser.includes('BGT_READONLY')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'ro', task: 'BG_READONLY', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('READONLY_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 10 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('BGT_READONLY');
    assert.equal(r.answer, 'READONLY_STARTED');
    let jobs = await s.backgroundDelegates();
    for (let i = 0; i < 100 && jobs[0]?.status !== 'ok'; i++) {
      await sleep(25);
      jobs = await s.backgroundDelegates();
    }
    assert.equal(jobs[0]?.status, 'ok');
    assert.equal(jobs[0]?.resultText, 'READONLY_CHILD_DONE');
    assert.equal(existsSync(forbiddenPath), false, 'background child could not write the workspace');
    assert.equal(readDelegates(fx.home).length, 1, 'background child could not spawn a nested delegate');
    assert.ok(childSaw.some((t) => /失败|不可用|未提供|not found|tool/i.test(t)), `child saw rejected tool results: ${JSON.stringify(childSaw)}`);
  } finally {
    await s.close().catch(() => {});
  }
});

test('background jobs share the parent-run quota and overflow creates no child or task', { timeout: 30_000 }, async () => {
  const fx = setup();
  let quotaRound = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    if (lastUser.includes('QUOTA_CHILD')) return fauxAssistantMessage([fauxText('Q_CHILD')]);
    if (lastUser.includes('QUOTA_MAIN')) {
      quotaRound += 1;
      if (quotaRound === 1) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true,
          tasks: Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, task: `QUOTA_CHILD ${i}`, role: 'scout' })),
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      if (quotaRound === 2) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true,
          tasks: Array.from({ length: 4 }, (_, i) => ({ id: `b${i}`, task: `QUOTA_CHILD b${i}`, role: 'scout' })),
        }, { id: 'd2' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('QUOTA_MAIN_DONE')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 30 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('QUOTA_MAIN');
    assert.equal(r.answer, 'QUOTA_MAIN_DONE');
    const results = r.events.filter((e) => e.type === 'tool.result').map((e) => String((e.payload as any).text));
    assert.ok(results.some((t) => /超过上限 8/.test(t)), `second background batch rejected over quota: ${results.join('\n')}`);
    const jobs = await s.backgroundDelegates();
    assert.equal(jobs.length, 5, 'only the first five background tasks were created');
    assert.equal(readDelegates(fx.home).length, 5, 'no child was created for the rejected batch');
  } finally {
    await s.close().catch(() => {});
  }
});

test('cancel background job stops the child, refuses foreign ids and survives restart without rescheduling', { timeout: 40_000 }, async () => {
  const fx = setup();
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let childStarted = false;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('CANCEL_CHILD')) {
      childStarted = true;
      // Timed wait (not never) so a provider that ignores abort cannot deadlock
      // the test; cancellation must still prevent a second child request.
      await Promise.race([childGate, sleep(600)]);
      return fauxAssistantMessage([fauxText('SHOULD_NOT_FINISH')]);
    }
    if (lastUser.includes('CANCEL_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'cancelme', task: 'CANCEL_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('CANCEL_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 10 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  const sessionId = s.id;
  let jobId = '';
  try {
    const r = await s.ask('CANCEL_MAIN');
    assert.equal(r.answer, 'CANCEL_STARTED');
    let jobs = await s.backgroundDelegates();
    for (let i = 0; i < 100 && !childStarted; i++) { await sleep(20); }
    jobs = await s.backgroundDelegates();
    jobId = jobs[0]!.jobId;
    assert.equal(childStarted, true, 'child request started before cancellation');

    // Another session cannot cancel this session's job.
    const other = setup();
    const otherSession = await openWithFx(other.home, other.cwd, other);
    try {
      const foreign = await otherSession.cancelBackgroundDelegate(jobId);
      assert.equal(foreign.ok, false);
      assert.match(foreign.text, /没有这个后台任务/);
    } finally {
      await otherSession.close().catch(() => {});
    }
    assert.equal((await s.backgroundDelegates())[0]?.status, 'running', 'foreign cancel left the job running');

    const callsBefore = fx.faux.state.callCount;
    const cancelled = await s.cancelBackgroundDelegate(jobId);
    assert.equal(cancelled.ok, true, cancelled.text);
    assert.equal(cancelled.status, 'aborted');
    assert.match(cancelled.text, /已停止后台任务/);
    const after = (await s.backgroundDelegates())[0]!;
    assert.equal(after.status, 'aborted');
    assert.match(after.notice, /已取消/);
    await sleep(120);
    assert.equal(fx.faux.state.callCount, callsBefore, 'cancelled child issued no further model request');
    assert.equal((await s.cancelBackgroundDelegate(jobId)).ok, false, 'already terminal job refuses repeat cancel');
    const notices = await s.backgroundNotices();
    assert.equal(notices.some((n) => n.jobId === jobId && n.status === 'aborted'), true);
  } finally {
    releaseChild();
    await s.close().catch(() => {});
  }
  // Reopening after the cancelled job settled must not reschedule the child or ask the model.
  const fx2 = setup(fx.home);
  fx2.cwd = fx.cwd;
  const callsAfterRestart: string[] = [];
  fx2.faux.setResponses([]);
  let reopened: HarnessSession | undefined;
  reopened = await openSession({
    home: fx.home, cwd: fx.cwd, models: fx2.models, model: fx2.model, id: sessionId,
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => reopened!.delegate(rq, r, context, toolApi), rt: fx2.rt }) },
  });
  try {
    const jobs = await reopened.backgroundDelegates();
    assert.equal(jobs.find((j) => j.jobId === jobId)?.status, 'aborted');
    await sleep(150);
    assert.equal(fx2.faux.state.callCount, 0, 'terminal cancelled job is not rescheduled after reopen');
  } finally {
    await reopened.close().catch(() => {});
  }
});

test('model can query and cancel background jobs through delegate_status and delegate_cancel tools', { timeout: 30_000 }, async () => {
  const fx = setup();
  let parentCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('TOOL_CHILD')) {
      await sleep(1200);
      return fauxAssistantMessage([fauxText('TOOL_CHILD_LATE')]);
    }
    if (lastUser.includes('TOOL_CTRL_MAIN')) {
      parentCalls += 1;
      const id = /任务ID=(bg-[0-9a-f]{8})/.exec(toolText)?.[1];
      if (parentCalls === 1) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'tooljob', task: 'TOOL_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      const jobId = String(id ?? '');
      if (parentCalls === 2) {
        assert.ok(jobId, `job id visible in delegate tool result: ${toolText}`);
        return fauxAssistantMessage([fauxToolCall('delegate_status', { id: jobId }, { id: 's1' })], { stopReason: 'toolUse' });
      }
      if (parentCalls === 3) {
        assert.match(toolText, /后台任务 bg-/);
        assert.match(toolText, /状态：running/);
        return fauxAssistantMessage([fauxToolCall('delegate_cancel', { id: jobId }, { id: 'c1' })], { stopReason: 'toolUse' });
      }
      assert.match(toolText, /已停止后台任务 bg-/);
      return fauxAssistantMessage([fauxText('TOOL_CONTROL_DONE')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 10 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('TOOL_CTRL_MAIN');
    assert.equal(r.answer, 'TOOL_CONTROL_DONE');
    const job = (await s.backgroundDelegates())[0]!;
    assert.equal(job.status, 'aborted');
  } finally {
    await s.close().catch(() => {});
  }
});
