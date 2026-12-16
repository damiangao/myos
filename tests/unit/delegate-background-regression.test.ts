/**
 * Background delegate ownership and pagination regressions (offline, faux
 * provider, real durable + SQLite):
 * - All task pages are readable and cancellable once a session has more than
 *   one scan page (>200) of background job records.
 * - A cross-session recovery opened as B resumes A's tool call; A's
 *   delegate_status/delegate_cancel operate on A's jobs only, never B's.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import {
  BACKGROUND_DELEGATE_TASK_NAME, BackgroundDelegateTask, type BackgroundDelegateInput,
} from '../../src/harness/background.ts';
import type { DelegateRuntime } from '../../src/harness/delegate.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import { findSession, storeDbPath } from '../../src/harness/home.ts';

const seedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-background-cross-seed.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

function makeFx() {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-bg-reg-cwd-'));
  const faux = fauxProvider({ models: [{ id: 'weak-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const rt: DelegateRuntime = {
    models, cwd,
    resolveTier: () => ({ provider: 'faux', modelId: 'weak-model', thinking: 'low' }),
  };
  return { faux, models, rt, model: { provider: 'faux', modelId: 'weak-model' }, cwd };
}

async function openWithFx(home: string, fx: ReturnType<typeof makeFx>, id?: string, extra: Record<string, unknown> = {}): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home, cwd: fx.cwd, models: fx.models, model: fx.model, ...(id ? { id } : {}), ...extra,
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt: fx.rt }) },
  });
  session = s;
  return s;
}

async function durableToolResults(home: string, fx: ReturnType<typeof makeFx>, convId: number): Promise<{ callId: string; toolName: string; isError: boolean; text: string }[]> {
  const { registry } = await buildRegistry({ cwd: fx.cwd });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? fx.cwd }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } }, readOnly: true,
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    const conv: any = await h.conversation(convId as any, BACKGROUND_CONTEXT);
    const page: any = await conv.entries({ order: 'ascending' } as any, 200, undefined, BACKGROUND_CONTEXT);
    const items: any[] = page?.items ?? page?.entries ?? [];
    const out: { callId: string; toolName: string; isError: boolean; text: string }[] = [];
    for (const it of items) {
      for (const m of (it?.model ?? [])) {
        if (m?.role !== 'toolResult') continue;
        out.push({ callId: String(m.toolCallId ?? ''), toolName: String(m.toolName ?? ''), isError: Boolean(m.isError), text: messageText(m) });
      }
    }
    return out;
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

test('background jobs beyond the first task page are listed, queried and cancellable', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-bg-page-'));
  const fx = makeFx();
  let s = await openWithFx(home, fx);
  const sessionId = s.id;
  const convId = Number(findSession(home, sessionId)!.convId);
  await s.close();

  // Seed 205 terminal background task records (more than one 200-item page)
  // directly in the session conversation, then dispatch a real live job whose
  // id lands on a later page.
  const { registry } = await buildRegistry({ cwd: fx.cwd });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? fx.cwd }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } },
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    await h.commit(async (tx: any) => {
      const now = Date.now();
      for (let i = 0; i < 205; i++) {
        const jobId = `bg-fill${String(i).padStart(4, '0')}`;
        const input: BackgroundDelegateInput = {
          jobId, parentHome: home, parentSessionId: sessionId, parentConversationId: convId,
          parentRunId: 'r-fill', callId: `fill-${i}`, slotKey: `fill-${i}`, itemId: `fill${i}`,
          index: i % 8, childConversationId: 0, prompt: 'fill', tier: 'weak', role: 'scout',
          deliverables: [], forbidden: [], requestedModel: 'faux/weak-model', modelName: '',
          thinking: 'low', route: 'faux/weak-model@low', createdAt: now,
        };
        const id = await tx.createTask(BackgroundDelegateTask as any, input, {
          ownership: { kind: 'conversation' }, conversationId: convId, background: true,
        });
        tx.setTask({
          id, conversationId: convId, kind: BACKGROUND_DELEGATE_TASK_NAME, version: 1,
          input, background: true, abortRequested: false, endedAt: now,
          state: { status: 'terminal', outcome: { status: 'completed', result: { status: 'ok' } } },
        });
      }
    }, BACKGROUND_CONTEXT);
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }

  let releaseChild!: () => void;
  const gate = new Promise<void>((resolve) => { releaseChild = resolve; });
  const handler = async (ctx: any) => {
    const msgs = ctx?.messages ?? [];
    const users = msgs.filter((m: any) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('PAGE_CHILD')) {
      await Promise.race([gate, sleep(1500)]);
      return fauxAssistantMessage([fauxText('PAGE_CHILD_DONE')]);
    }
    if (lastUser.includes('PAGE_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: ['PAGE_CHILD'],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('PAGE_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 10 }, () => handler));
  s = await openWithFx(home, fx, sessionId);
  try {
    const r = await s.ask('PAGE_MAIN');
    assert.equal(r.answer, 'PAGE_STARTED');
    const jobs = await s.backgroundDelegates();
    assert.equal(jobs.length, 206, 'all task pages are read, not just the first page');
    const real = jobs.find((j) => !j.jobId.startsWith('bg-fill'))!;
    assert.ok(real, 'real background job created after page-one fillers is visible');
    assert.equal(real.status, 'running');
    const listed = await s.backgroundStatus();
    assert.equal(listed.tasks.length, 206, 'status list sees every page');
    const one = await s.backgroundStatus(real.jobId);
    assert.equal(one.found, true, 'status by id finds the later-page job');
    assert.match(one.text, /状态：running/);
    const cancelled = await s.cancelBackgroundDelegate(real.jobId);
    assert.equal(cancelled.ok, true, `later-page job can be cancelled: ${cancelled.text}`);
    assert.equal(cancelled.status, 'aborted');
  } finally {
    releaseChild();
    await s.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
    rmSync(fx.cwd, { recursive: true, force: true });
  }
});

test('cross-session recovery tool caller ownership: A operates A jobs only, never B jobs', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-bg-cross-'));
  const ready = join(home, 'ready');
  const child = spawn(process.execPath, [seedPath, home, ready, '/tmp'], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });
  let sessionB: HarnessSession | undefined;
  let releaseParent: (() => void) | undefined;
  let releaseAChild: (() => void) | undefined;
  let releaseBChild: (() => void) | undefined;
  try {
    const deadline = Date.now() + 20_000;
    while (true) {
      if (existsSync(ready) && existsSync(ready + '.info')) break;
      if (child.exitCode !== null) throw new Error(`cross seed exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`cross seed never ready: ${stderr}`);
      await sleep(50);
    }
    const info = JSON.parse(readFileSync(ready + '.info', 'utf8')) as { sessionId: string; jobId: string };
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);
    const aConvId = Number(findSession(home, info.sessionId)!.convId);

    let releaseParentFn!: () => void;
    const parentGate = new Promise<void>((resolve) => { releaseParentFn = resolve; });
    releaseParent = releaseParentFn;
    let releaseAChildFn!: () => void;
    const aChildGate = new Promise<void>((resolve) => { releaseAChildFn = resolve; });
    releaseAChild = releaseAChildFn;
    let releaseBChildFn!: () => void;
    const bChildGate = new Promise<void>((resolve) => { releaseBChildFn = resolve; });
    releaseBChild = releaseBChildFn;
    let bJobId = '';
    let markToolsDone!: () => void;
    const toolsDone = new Promise<void>((resolve) => { markToolsDone = resolve; });
    const fx = makeFx();
    const handler = async (ctx: any) => {
      const msgs = ctx?.messages ?? [];
      const users = msgs.filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? messageText(users[users.length - 1]) : '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(messageText).join('\n');
      const toolResults = msgs.filter((m: any) => m?.role === 'toolResult');
      if (lastUser.includes('CROSS_A_CHILD')) {
        await Promise.race([aChildGate, sleep(400)]);
        return fauxAssistantMessage([fauxText('A_CHILD_LATE')]);
      }
      if (lastUser.includes('CROSS_B_CHILD')) {
        await Promise.race([bChildGate, sleep(6000)]);
        return fauxAssistantMessage([fauxText('B_CHILD_LATE')]);
      }
      if (lastUser.includes('CROSS_A_TOOLS')) {
        await parentGate;
        if (!toolResults.some((t: any) => t?.toolCallId === 's1')) {
          return fauxAssistantMessage([fauxToolCall('delegate_status', {}, { id: 's1' })], { stopReason: 'toolUse' });
        }
        if (!toolResults.some((t: any) => t?.toolCallId === 'cb')) {
          return fauxAssistantMessage([fauxToolCall('delegate_cancel', { id: bJobId }, { id: 'cb' })], { stopReason: 'toolUse' });
        }
        if (!toolResults.some((t: any) => t?.toolCallId === 'ca')) {
          return fauxAssistantMessage([fauxToolCall('delegate_cancel', { id: info.jobId }, { id: 'ca' })], { stopReason: 'toolUse' });
        }
        markToolsDone();
        return fauxAssistantMessage([fauxText('A_TOOLS_DONE')]);
      }
      if (lastUser.includes('CREATE_B_BG')) {
        if (!toolText.includes('任务ID=bg-')) {
          return fauxAssistantMessage([fauxToolCall('delegate', {
            background: true, tasks: ['CROSS_B_CHILD'],
          }, { id: 'd-b' })], { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage([fauxText('B_STARTED')]);
      }
      return fauxAssistantMessage([fauxText('UNEXPECTED')]);
    };
    fx.faux.setResponses(Array.from({ length: 30 }, () => handler));
    const bSessionId = 'bg-cross-b';
    sessionB = await openWithFx(home, fx, bSessionId, { recoveryDecision: { action: 'continue' } });
    // B starts its own live background job while A's resumed parent request
    // is still held: A's later tool calls must not see or stop B's job.
    const bStart = await sessionB.ask('CREATE_B_BG');
    assert.equal(bStart.answer, 'B_STARTED');
    const bJobs = await sessionB.backgroundDelegates();
    assert.equal(bJobs.length, 1, 'B has its own background job');
    bJobId = bJobs[0]!.jobId;
    waitForStatus(sessionB, bJobId, 'running').catch(() => {});

    releaseParent?.();
    await Promise.race([
      toolsDone,
      sleep(20_000).then(() => { throw new Error('A resumed tool sequence did not finish'); }),
    ]);
    const results = await durableToolResults(home, fx, aConvId);
    const byCall = new Map(results.map((r) => [r.callId, r]));
    const listed = byCall.get('s1');
    assert.ok(listed, 'A delegate_status result committed');
    assert.ok(listed!.text.includes(info.jobId), `A status lists its own job: ${listed!.text}`);
    assert.ok(!listed!.text.includes(bJobId), `A status must not list B's job: ${listed!.text}`);
    const cancelForeign = byCall.get('cb');
    assert.ok(cancelForeign, 'A delegate_cancel(B) result committed');
    assert.equal(cancelForeign!.isError, true);
    assert.match(cancelForeign!.text, /没有这个后台任务/);
    const cancelOwn = byCall.get('ca');
    assert.ok(cancelOwn, 'A delegate_cancel(A) result committed');
    assert.equal(cancelOwn!.isError, false, cancelOwn!.text);
    assert.match(cancelOwn!.text, /已停止后台任务/);
    const bAfter = await sessionB.backgroundDelegates();
    assert.equal(bAfter.find((j) => j.jobId === bJobId)?.status, 'running', 'B job was not cancelled by A');
    // Cleanup through B's own session must still work.
    const bCancel = await sessionB.cancelBackgroundDelegate(bJobId);
    assert.equal(bCancel.ok, true, bCancel.text);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    releaseParent?.();
    releaseAChild?.();
    releaseBChild?.();
    await sessionB?.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
});

async function waitForStatus(session: HarnessSession, jobId: string, status: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const job = (await session.backgroundDelegates()).find((j) => j.jobId === jobId);
    if (job?.status === status) return;
    await sleep(20);
  }
}
