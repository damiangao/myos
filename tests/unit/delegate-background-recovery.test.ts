/**
 * Background read-only delegate recovery: a SIGKILL while the child request
 * is in flight leaves one durable background task and one child submission.
 * Explicit continue resumes the same task/child/submission, makes at most one
 * child request in the new process, and settles one result and one notice.
 * Reopening after settlement neither blocks nor dispatches anything again.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openSession, inspectUnfinished, type HarnessSession } from '../../src/harness/session.ts';
import { backgroundJobIdFor } from '../../src/harness/background.ts';
import { resolveDelegateRoute, DelegateSlotsDoc, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import { findSession, readDelegates, storeDbPath } from '../../src/harness/home.ts';
import type { Profile } from '../../src/harness/profile.ts';

const seedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-background-seed.ts');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1, id: 'background-recovery',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: { scout: { model: 'weak', thinking: 'low' } },
};

function runtime(models: any, cwd: string): DelegateRuntime {
  return {
    models, cwd,
    resolveTier: () => ({ provider: 'faux', modelId: 'weak-model', thinking: 'low' }),
    resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
  };
}

function eventsOf(home: string): any[] {
  const dir = join(home, 'events');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

async function readSlots(home: string, models: any, cwd: string, parentConvId: number, parentRequestId: string): Promise<any> {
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
    return await h.snapshot(DelegateSlotsDoc as any, parentConvId as any, parentRequestId, BACKGROUND_CONTEXT);
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

test('background delegate SIGKILL recovery resumes one durable task and child without a second dispatch', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-bg-recovery-'));
  const ready = join(home, 'ready');
  const child = spawn(process.execPath, [seedPath, home, ready, '/tmp'], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });
  let session: HarnessSession | undefined;
  try {
    const deadline = Date.now() + 20_000;
    while (true) {
      if (existsSync(ready) && existsSync(ready + '.info')) break;
      if (child.exitCode !== null) throw new Error(`background seed exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`background seed never started: ${stderr}`);
      await sleep(50);
    }
    const info = JSON.parse(readFileSync(ready + '.info', 'utf8')) as {
      sessionId: string; jobId: string; durableTaskId: number; childConversationId: number;
    };
    const beforeTasks = readDelegates(home);
    assert.equal(beforeTasks.length, 1, 'one child attribution was written before submit');
    assert.equal(Number(beforeTasks[0]!.childConvId), info.childConversationId);
    const seedEvents = eventsOf(home);
    const parentRunId = seedEvents.find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    assert.ok(parentRunId);

    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);

    // Read-only recovery report attributes both the background task and the
    // child submission to the parent session before any writable open.
    const fx2 = fauxProvider({ models: [{ id: 'weak-model' }] });
    const models2 = createModels();
    models2.setProvider(fx2.provider);
    const preReport = await inspectUnfinished({
      home, cwd: '/tmp', models: models2, model: { provider: 'faux', modelId: 'weak-model' }, id: info.sessionId,
    });
    assert.equal(preReport.checkError, undefined);
    assert.ok(preReport.tasks.some((t) => t.kind === 'myos.delegate.background' && t.sessionId === info.sessionId), JSON.stringify(preReport.tasks));
    assert.ok(preReport.submissions.some((s) => s.sessionId === info.sessionId), JSON.stringify(preReport.submissions));
    assert.deepEqual(preReport.affectedSessionIds, [info.sessionId]);

    const seen: string[] = [];
    fx2.setResponses([
      async (ctx: any) => {
        const users = (ctx?.messages ?? []).filter((m: any) => m?.role === 'user');
        const last = users[users.length - 1];
        const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
        seen.push(text);
        return fauxAssistantMessage([fauxText('BG_RECOVER_RESUMED')]);
      },
    ]);
    session = await openSession({
      home, cwd: '/tmp', models: models2, model: { provider: 'faux', modelId: 'weak-model' }, id: info.sessionId,
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt: runtime(models2, '/tmp') }) },
    });
    let jobs = await session.backgroundDelegates();
    for (let i = 0; i < 200 && jobs[0]?.status !== 'ok'; i++) {
      await sleep(25);
      jobs = await session.backgroundDelegates();
    }
    assert.equal(jobs.length, 1, 'no duplicate background task was created');
    const job = jobs[0]!;
    assert.equal(job.jobId, info.jobId);
    assert.equal(job.durableTaskId, info.durableTaskId, 'resumed the same durable task');
    assert.equal(job.childConversationId, info.childConversationId, 'resumed the same child conversation');
    assert.equal(job.status, 'ok', `job settled ok: ${job.error ?? ''}`);
    assert.equal(job.resultText, 'BG_RECOVER_RESUMED');
    assert.ok(job.resultRef?.answerEntryId && job.resultRef?.notificationEntryId);
    assert.equal(seen.length, 1, 'resumed child made exactly one model request');
    assert.ok(seen[0]!.includes('BG_RECOVER_CHILD'));
    assert.equal(fx2.state.callCount, 1, 'no extra model request (parent or duplicate child) was made');
    assert.equal(readDelegates(home).length, 1, 'no second child attribution appeared');
    const afterEvents = eventsOf(home);
    const jobEvents = afterEvents.filter((e) => e.payload?.jobId === info.jobId && e.payload?.background === true);
    assert.equal(jobEvents.filter((e) => e.type === 'run.started').length, 1, 'one background job run recorded');
    assert.equal(jobEvents.filter((e) => e.type === 'task.progress' && e.payload.terminal).length, 1, 'one terminal progress');
    assert.equal(jobEvents.filter((e) => e.type === 'task.notice').length, 1, 'one completion notice');
    assert.equal(jobEvents.find((e) => e.type === 'task.notice')?.run_id, parentRunId, 'notice is attributed to the parent run');

    // The slot counter was charged once; the job document/result is the same id.
    const parentConvId = Number(findSession(home, info.sessionId)!.convId);
    const slots = await readSlots(home, models2, '/tmp', parentConvId, parentRunId);
    assert.equal(slots?.used, 1, 'quota charged exactly once across crash and resume');
    const bindings = Object.values(slots?.bindings ?? {}) as any[];
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]!.background, true);
    assert.equal(bindings[0]!.backgroundJobId, info.jobId);
    assert.equal(backgroundJobIdFor(parentRunId, 'd1', 0, 'recover'), info.jobId);
    const noticeEntryId = Number(job.resultRef!.notificationEntryId);
    const noticeEvent = jobEvents.find((e) => e.type === 'task.notice');
    assert.equal(Number(noticeEvent?.payload?.result_ref?.notificationEntryId), noticeEntryId);
    const notices = await session.backgroundNotices();
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.jobId, info.jobId);
    await session.close();
    session = undefined;

    // Reopening after settlement needs no confirmation and dispatches nothing.
    const fx3 = fauxProvider({ models: [{ id: 'weak-model' }] });
    const models3 = createModels();
    models3.setProvider(fx3.provider);
    fx3.setResponses([]);
    let reopened: HarnessSession | undefined;
    reopened = await openSession({
      home, cwd: '/tmp', models: models3, model: { provider: 'faux', modelId: 'weak-model' }, id: info.sessionId,
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => reopened!.delegate(rq, r, context, toolApi), rt: runtime(models3, '/tmp') }) },
    });
    try {
      const again = await reopened.backgroundDelegates();
      assert.equal(again[0]?.jobId, info.jobId);
      assert.equal(again[0]?.status, 'ok');
      assert.equal(again[0]?.resultText, 'BG_RECOVER_RESUMED');
      await sleep(150);
      assert.equal(fx3.state.callCount, 0, 'settled background job is not re-dispatched');
      assert.equal((await reopened.backgroundNotices()).length, 0, 'already terminal job is not re-announced');
    } finally {
      await reopened.close().catch(() => {});
    }
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});
