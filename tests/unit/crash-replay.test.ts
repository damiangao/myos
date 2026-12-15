/**
 * Cross-process crash replay (offline, faux provider, real durable + SQLite):
 * a child process is SIGKILLed mid-turn, the store is reopened with an
 * explicit `continue`, and the resumed work is checked against independent
 * evidence (child-conversation count, a side-effect counter file, the
 * durable transcript, and the MYOS event stream). The distinction under
 * test is duplicate EXECUTION versus duplicate OBSERVATION: a tool may run
 * once while its tool.called/tool.result events are recorded twice, in the
 * wrong run, or not at all.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { inspectUnfinished, openSession, type HarnessSession } from '../../src/harness/session.ts';
import { findSession, listSessions, readDelegates, storeDbPath } from '../../src/harness/home.ts';
import { DelegateSlotsDoc } from '../../src/harness/delegate.ts';
import { buildRegistry } from '../../src/harness/registry.ts';

const delegateSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-recovery-seed.ts');
const delegateBatchSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-batch-seed.ts');
const delegateParallelSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-parallel-seed.ts');
const delegateReserveSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-reserve-seed.ts');
const delegateCrossBSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-cross-b-seed.ts');
const delegateCompletedSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-completed-seed.ts');
const toolSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'crash-tool-seed.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

const opts = (home: string, id: string, fx: ReturnType<typeof fauxModels>, cwd = '/tmp', extra: Record<string, unknown> = {}) => ({
  home, cwd, models: fx.models, model: fx.model, id, ...extra,
});

/** Spawn a seed with an allowlisted environment only: no real HOME/MYOS_HOME leaks in. */
function spawnSeed(seed: string, home: string, ready: string, extraArgs: string[] = []): { child: ChildProcess; stderr: () => string } {
  let err = '';
  const child = spawn(process.execPath, [seed, home, ready, ...extraArgs], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => { err += String(d); });
  return { child, stderr: () => err };
}

async function waitForFile(file: string, child: ChildProcess, stderr: () => string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(file)) return;
    if (child.exitCode !== null) throw new Error(`seed child exited early (${child.exitCode}): ${stderr()}`);
    await sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error(`seed child never became ready: ${stderr()}`);
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await Promise.race([exited, sleep(5_000)]);
}

/** Poll (bounded) until the resumed store has no unfinished work and enough model calls happened. */
async function waitIdle(home: string, sessionId: string, cwd: string, fx: ReturnType<typeof fauxModels>, calls: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const rep = await inspectUnfinished(opts(home, sessionId, fx, cwd));
    if (rep.tasks.length === 0 && rep.submissions.length === 0 && fx.faux.state.callCount >= calls) return;
    await sleep(100);
  }
  throw new Error(`resumed work did not settle in 20s (calls=${fx.faux.state.callCount}, expected >= ${calls})`);
}

function eventsOf(home: string): any[] {
  const dir = join(home, 'events');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

function toolEventsOfRun(home: string, runId: string): any[] {
  return eventsOf(home).filter((e) => e.run_id === runId && (e.type === 'tool.called' || e.type === 'tool.result'));
}

/** Tool result messages committed in one durable conversation, in transcript order. */
async function toolResultTexts(home: string, fx: ReturnType<typeof fauxModels>, convId: number): Promise<{ callId: string; toolName: string; isError: boolean; text: string }[]> {
  const { registry } = await buildRegistry({ cwd: '/tmp' });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? '/tmp' }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } }, readOnly: true,
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    const conv: any = await h.conversation(convId as any, BACKGROUND_CONTEXT);
    const page: any = await conv.entries({ order: 'ascending' } as any, 100, undefined, BACKGROUND_CONTEXT);
    const items: any[] = page?.items ?? page?.entries ?? [];
    const out: { callId: string; toolName: string; isError: boolean; text: string }[] = [];
    for (const it of items) {
      for (const m of (it?.model ?? [])) {
        if (m?.role !== 'toolResult') continue;
        const text = typeof m.content === 'string' ? m.content
          : (Array.isArray(m.content) ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('') : '');
        out.push({ callId: String(m.toolCallId ?? ''), toolName: String(m.toolName ?? ''), isError: Boolean(m.isError), text });
      }
    }
    return out;
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

/** The durable delegate slot bindings of one parent run (read-only). */
async function delegateSlots(home: string, fx: ReturnType<typeof fauxModels>, parentConvId: number, parentRequestId: string): Promise<any> {
  const { registry } = await buildRegistry({ cwd: '/tmp' });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? '/tmp' }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } }, readOnly: true,
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    return await h.snapshot(DelegateSlotsDoc as any, parentConvId as any, parentRequestId, BACKGROUND_CONTEXT);
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

/** Assistant texts committed in one durable conversation (read-only, after the session closes). */
async function assistantTexts(home: string, fx: ReturnType<typeof fauxModels>, convId: number): Promise<string[]> {
  const { registry } = await buildRegistry({ cwd: '/tmp' });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? '/tmp' }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } }, readOnly: true,
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    const conv: any = await h.conversation(convId as any, BACKGROUND_CONTEXT);
    const page: any = await conv.entries({ order: 'ascending' } as any, 100, undefined, BACKGROUND_CONTEXT);
    const items: any[] = page?.items ?? page?.entries ?? [];
    const out: string[] = [];
    for (const it of items) {
      for (const m of (it?.model ?? [])) {
        if (m?.role !== 'assistant') continue;
        const text = (Array.isArray(m.content) ? m.content : [])
          .filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('').trim();
        if (text) out.push(text);
      }
    }
    return out;
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

test('crash after delegate was emitted: continue replays the delegate call, reuses the bound child, and the parent receives its conclusion', { timeout: 45_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-crash-del-'));
  const ready = join(home, 'ready');
  const { child, stderr } = spawnSeed(delegateSeedPath, home, ready);
  let session: HarnessSession | undefined;
  try {
    await waitForFile(ready, child, stderr);
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    await killAndWait(child); // forced termination after the child task was submitted

    // Pre-continue evidence: one child, attributed to the parent session.
    const delegatesBefore = readDelegates(home);
    assert.equal(delegatesBefore.length, 1, 'exactly one delegate child must exist before continue');
    const childConvId = Number(delegatesBefore[0]!.childConvId);
    assert.equal(delegatesBefore[0]!.parentSessionId, sessionId);
    assert.deepEqual(listSessions(home), [sessionId], 'the child must not become an ordinary session');
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    assert.ok(crashedRunId, 'the crashed parent run must have a run.started event');
    const crashedTools = toolEventsOfRun(home, crashedRunId);
    assert.deepEqual(crashedTools.map((e) => [e.type, e.payload.call_id]), [['tool.called', 'd1']], 'before the kill only the watch tool.called was recorded');

    // Restart with the same configuration as the seed: the delegate tool is
    // registered again before resume (policy.delegate + tier resolution),
    // so the replay-safe delegate call reruns and reuses its bound child
    // instead of creating a second one or delivering an interrupted error.
    const fx = fauxModels();
    const textOfMsg = (m: any): string => typeof m?.content === 'string' ? m.content
      : (Array.isArray(m?.content) ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('') : '');
    const seenRequests: { toolResults: { toolCallId: string; toolName: string; isError: boolean; text: string }[]; lastUser: string }[] = [];
    // Context-aware responses, not fixed answers: the parent answer is
    // derived from the actual toolResult in its resumed request, the child
    // answer from its actual task. Which of the two resumed calls runs first
    // does not matter, because each factory inspects its own request.
    const resumedFactory = async (ctx: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const toolResults = msgs.filter((m) => m?.role === 'toolResult').map((m) => ({
        toolCallId: String(m.toolCallId ?? ''), toolName: String(m.toolName ?? ''),
        isError: Boolean(m.isError), text: textOfMsg(m),
      }));
      const users = msgs.filter((m) => m?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      seenRequests.push({ toolResults, lastUser });
      const delegateResult = toolResults.find((t) => t.toolCallId === 'd1');
      if (delegateResult) {
        // The parent answer is built from the child conclusions carried by
        // the actual toolResult, so it proves the parent received them.
        const conclusions = [...delegateResult.text.matchAll(/child-echo:[^\s]+(?: [^\s]+)*/g)].map((m) => m[0].trim());
        return fauxAssistantMessage([fauxText(`parent-got:${conclusions.join('|')}`)]);
      }
      return fauxAssistantMessage([fauxText(`child-echo:${lastUser.trim()}`)]);
    };
    const followFactory = async (ctx: any) => {
      const users = (ctx?.messages ?? []).filter((m: any) => m?.role === 'user');
      return fauxAssistantMessage([fauxText(`follow-echo:${users.length ? textOfMsg(users[users.length - 1]).trim() : ''}`)]);
    };
    fx.faux.setResponses([resumedFactory, resumedFactory, followFactory, followFactory]);
    const rt = {
      models: fx.models, cwd: '/tmp',
      resolveTier: () => ({ provider: fx.model.provider, modelId: fx.model.modelId }),
    };
    let restarted: HarnessSession | undefined;
    session = await openSession(opts(home, sessionId, fx, '/tmp', {
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt }) },
    }));
    restarted = session;
    await waitIdle(home, sessionId, '/tmp', fx, 2);
    assert.equal(fx.faux.state.callCount, 2, 'continue must make exactly one resumed parent call and one resumed child call');
    assert.equal(readDelegates(home).length, 1, 'continue must not create a second delegate child (no duplicate execution), even with delegate registered');
    assert.equal(Number(readDelegates(home)[0]!.childConvId), childConvId, 'the resumed child is the same conversation');

    // Passing: the resumed parent request actually carried the delegate
    // toolResult (call d1), and both answers are derived from the actual
    // request each side received, not from a fixed script.
    const parentRequest = seenRequests.find((r) => r.toolResults.some((t) => t.toolCallId === 'd1'));
    assert.ok(parentRequest, `a resumed request must carry the actual toolResult for d1, got ${JSON.stringify(seenRequests)}`);
    const actualResult = parentRequest.toolResults.find((t) => t.toolCallId === 'd1')!;
    assert.equal(actualResult.toolName, 'delegate');
    assert.ok(actualResult.text.trim().length > 0, 'the resumed toolResult must have actual text');
    const parentAnswers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.equal(parentAnswers.length, 1, `the parent conversation must hold exactly one resumed answer, got ${JSON.stringify(parentAnswers)}`);
    const childAnswers = await assistantTexts(home, fx, childConvId);
    assert.deepEqual(childAnswers, ['child-echo:slow child'], 'the child answer is derived from its actual task');
    // The parent actually received the child's conclusion: its answer is
    // derived from the toolResult, and the committed toolResult carries the
    // child's exact answer text (the atomic batch conclusion).
    assert.equal(parentAnswers[0], 'parent-got:child-echo:slow child', 'the parent answer must be derived from the actual child conclusion in its resumed toolResult');
    assert.equal(actualResult.isError, false, 'the resumed delegate toolResult must be the real conclusion, not an interrupted error');
    assert.ok(actualResult.text.includes('child-echo:slow child'), 'the committed delegate toolResult must carry the child answer text verbatim');
    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const committedResults = await toolResultTexts(home, fx, parentConvId);
    assert.equal(committedResults.filter((t) => t.callId === 'd1').length, 1, 'the parent transcript must hold exactly one delegate toolResult for d1 (no duplicate)');
    assert.ok(committedResults.find((t) => t.callId === 'd1')!.text.includes('child-echo:slow child'), 'the committed toolResult text must be the same child conclusion the parent answered from');
    // Quota and metering: the replay charged the batch once, and the child
    // usage ledger is reported on the delegate run event.
    const slots = await delegateSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 1, 'the quota must be charged exactly once across the crash and the replay');
    assert.deepEqual(Object.values(slots?.slots ?? {}), [childConvId], 'the slot binding must point at the one pre-crash child');
    const delegateEvents = eventsOf(home).filter((e) => e.payload?.via === 'delegate' && e.payload?.parent_run_id === crashedRunId);
    assert.equal(delegateEvents.filter((e) => e.type === 'run.started').length, 1, 'the delegate run must be recorded once across the crash and the replay');
    assert.equal(delegateEvents.filter((e) => e.type === 'run.finished').length, 1, 'the delegate run must finish exactly once');
    const delegateFinished = delegateEvents.find((e) => e.type === 'run.finished');
    assert.equal(delegateFinished.payload.children.length, 1);
    assert.equal(Number(delegateFinished.payload.children[0].conversation_id), childConvId);
    assert.equal(delegateFinished.payload.children[0].status, 'ok');
    assert.ok(delegateFinished.payload.children[0].usage?.output > 0, 'child usage must be metered on the delegate event');
    assert.equal(typeof delegateFinished.payload.children[0].cost, 'number', 'child cost must be metered on the delegate event');
    assert.equal(eventsOf(home).filter((e) => e.run_id === crashedRunId && e.type === 'run.finished').length, 0, 'before any new ask, the crashed parent run still has no run.finished (backfill runs on the next ask)');

    const follow = await session.ask('followup question');
    assert.equal(follow.status, 'ok');
    assert.equal(follow.answer, 'follow-echo:followup question');
    assert.equal(fx.faux.state.callCount, 3, 'only the follow-up turn makes a further call');
    assert.deepEqual(toolEventsOfRun(home, follow.run_id), [], 'the follow-up run must not re-observe the crashed run delegate tool (duplicate observation)');
    // Backfill (passing): the next ask backfills the crashed parent run via
    // its durable requestId binding, with the actual toolResult from the
    // submission's entry..answer slice. Idempotent: a second ask adds nothing.
    const backfilled = eventsOf(home).filter((e) => e.run_id === crashedRunId);
    assert.deepEqual(backfilled.filter((e) => e.type === 'tool.result').map((e) => [e.payload.call_id, e.payload.backfilled]), [['d1', true]], 'crashed run tool.result for d1 is backfilled exactly once');
    assert.ok(String(backfilled.find((e) => e.type === 'tool.result')?.payload.text ?? '').includes('child-echo:slow child'), 'the backfilled tool.result must carry the real child conclusion, not an interrupted error');
    assert.equal(backfilled.filter((e) => e.type === 'run.finished' && e.payload.backfilled === true).length, 1, 'crashed run terminal state is backfilled exactly once');
    const follow2 = await session.ask('second followup');
    assert.equal(follow2.answer, 'follow-echo:second followup');
    const backfilledAgain = eventsOf(home).filter((e) => e.run_id === crashedRunId);
    assert.equal(backfilledAgain.filter((e) => e.type === 'tool.result').length, 1, 'backfill is idempotent: no duplicate tool.result on the second ask');
    assert.equal(backfilledAgain.filter((e) => e.type === 'run.finished').length, 1, 'backfill is idempotent: no duplicate run.finished on the second ask');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('crash after a two-child delegate batch was submitted: continue replays it once and the parent receives both conclusions in slot order', { timeout: 45_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-crash-del-batch-'));
  const ready = join(home, 'ready');
  const { child, stderr } = spawnSeed(delegateBatchSeedPath, home, ready);
  let session: HarnessSession | undefined;
  try {
    // Kill only after both child requests started: both slots are bound
    // and both child submissions are admitted by then.
    const deadline = Date.now() + 15_000;
    while (true) {
      if (existsSync(ready) && readFileSync(ready, 'utf8').trim() === '2') break;
      if (child.exitCode !== null) throw new Error(`batch seed exited early (${child.exitCode}): ${stderr()}`);
      if (Date.now() > deadline) throw new Error(`batch seed never started both children: ${stderr()}`);
      await sleep(50);
    }
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    await killAndWait(child);

    const delegatesBefore = readDelegates(home);
    assert.equal(delegatesBefore.length, 2, 'both batch children must exist before continue');
    const childConvIds = delegatesBefore.map((d) => Number(d.childConvId)).sort((a, b) => a - b);
    assert.ok(delegatesBefore.every((d) => d.parentSessionId === sessionId));
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    assert.ok(crashedRunId);

    const fx = fauxModels();
    const textOfMsg = (m: any): string => typeof m?.content === 'string' ? m.content
      : (Array.isArray(m?.content) ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('') : '');
    const seenRequests: { toolResults: { toolCallId: string; isError: boolean; text: string }[]; lastUser: string }[] = [];
    const resumedFactory = async (ctx: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const toolResults = msgs.filter((m) => m?.role === 'toolResult').map((m) => ({
        toolCallId: String(m.toolCallId ?? ''), isError: Boolean(m.isError), text: textOfMsg(m),
      }));
      const users = msgs.filter((m) => m?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      seenRequests.push({ toolResults, lastUser });
      const delegateResult = toolResults.find((t) => t.toolCallId === 'd1');
      if (delegateResult) {
        const conclusions = [...delegateResult.text.matchAll(/child-echo:[^\s]+(?: [^\s]+)*/g)].map((m) => m[0].trim());
        return fauxAssistantMessage([fauxText(`parent-got:${conclusions.join('|')}`)]);
      }
      return fauxAssistantMessage([fauxText(`child-echo:${lastUser.trim()}`)]);
    };
    fx.faux.setResponses([resumedFactory, resumedFactory, resumedFactory]);
    const rt = {
      models: fx.models, cwd: '/tmp',
      resolveTier: () => ({ provider: fx.model.provider, modelId: fx.model.modelId }),
    };
    let restarted: HarnessSession | undefined;
    session = await openSession(opts(home, sessionId, fx, '/tmp', {
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt }) },
    }));
    restarted = session;
    await waitIdle(home, sessionId, '/tmp', fx, 3);
    assert.equal(fx.faux.state.callCount, 3, 'continue must make exactly one resumed call per side (parent + two children)');
    assert.deepEqual(readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b), childConvIds, 'continue must reuse both bound children, not create new ones');

    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const committedResults = await toolResultTexts(home, fx, parentConvId);
    const batchResults = committedResults.filter((t) => t.callId === 'd1');
    assert.equal(batchResults.length, 1, 'the parent transcript must hold exactly one delegate toolResult for the batch call');
    assert.equal(batchResults[0]!.isError, false);
    const batchText = batchResults[0]!.text;
    const idxA = batchText.indexOf('child-echo:batch child A');
    const idxB = batchText.indexOf('child-echo:batch child B');
    assert.ok(idxA >= 0 && idxB > idxA, 'the atomic batch toolResult must carry both child conclusions in slot order');
    const parentAnswers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.equal(parentAnswers.length, 1, `the parent must hold exactly one resumed answer, got ${JSON.stringify(parentAnswers)}`);
    assert.equal(parentAnswers[0], 'parent-got:child-echo:batch child A|child-echo:batch child B', 'the parent answer must be derived from both actual conclusions in slot order');
    const childAnswers = (await Promise.all(childConvIds.map((id) => assistantTexts(home, fx, id)))).flat().sort();
    assert.deepEqual(childAnswers, ['child-echo:batch child A', 'child-echo:batch child B'], 'each child answer is derived from its own task');
    const slots = await delegateSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 2, 'the batch quota must be charged exactly once across the crash and the replay');
    assert.deepEqual(Object.values(slots?.slots ?? {}).sort((x: any, y: any) => x - y), childConvIds, 'both slots must point at the pre-crash children');
    const delegateEvents = eventsOf(home).filter((e) => e.payload?.via === 'delegate' && e.payload?.parent_run_id === crashedRunId);
    assert.equal(delegateEvents.filter((e) => e.type === 'run.started').length, 1, 'the delegate batch run must be recorded once');
    assert.equal(delegateEvents.filter((e) => e.type === 'run.finished').length, 1, 'the delegate batch run must finish exactly once');
    const finished = delegateEvents.find((e) => e.type === 'run.finished');
    assert.equal(finished.payload.children.length, 2);
    assert.deepEqual(finished.payload.children.map((c: any) => Number(c.conversation_id)).sort((a: number, b: number) => a - b), childConvIds);
    for (const c of finished.payload.children) {
      assert.equal(c.status, 'ok');
      assert.ok(c.usage?.output > 0, 'each child usage must be metered');
      assert.equal(typeof c.cost, 'number', 'each child cost must be metered');
    }
    const parentRequest = seenRequests.find((r) => r.toolResults.some((t) => t.toolCallId === 'd1'));
    assert.ok(parentRequest, 'a resumed request must carry the actual batch toolResult');
    assert.ok(parentRequest.toolResults.find((t) => t.toolCallId === 'd1')!.text.includes('child-echo:batch child A'), 'the resumed parent request must carry the same batch text as the committed toolResult');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('crash after two independent delegate calls in one parent reply were submitted: continue replays each once, no duplicate child, no re-charge, no next-round pollution', { timeout: 45_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-crash-del-parallel-'));
  const ready = join(home, 'ready');
  const { child, stderr } = spawnSeed(delegateParallelSeedPath, home, ready);
  let session: HarnessSession | undefined;
  try {
    // Kill only after both child requests started: both independent calls
    // (d1 and d2) reserved their slots and both child submissions are in.
    const deadline = Date.now() + 15_000;
    while (true) {
      if (existsSync(ready) && readFileSync(ready, 'utf8').trim() === '2') break;
      if (child.exitCode !== null) throw new Error(`parallel seed exited early (${child.exitCode}): ${stderr()}`);
      if (Date.now() > deadline) throw new Error(`parallel seed never started both children: ${stderr()}`);
      await sleep(50);
    }
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    await killAndWait(child);

    const delegatesBefore = readDelegates(home);
    assert.equal(delegatesBefore.length, 2, 'both independent delegate children must exist before continue');
    const childConvIds = delegatesBefore.map((d) => Number(d.childConvId)).sort((a, b) => a - b);
    assert.ok(delegatesBefore.every((d) => d.parentSessionId === sessionId));
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    assert.ok(crashedRunId);
    // Both independent tool.called events were recorded before the kill.
    assert.deepEqual(
      toolEventsOfRun(home, crashedRunId).filter((e) => e.type === 'tool.called').map((e) => e.payload.call_id).sort(),
      ['d1', 'd2'],
      'two independent delegate calls, not one batched call',
    );

    const fx = fauxModels();
    const textOfMsg = (m: any): string => typeof m?.content === 'string' ? m.content
      : (Array.isArray(m?.content) ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('') : '');
    const seenRequests: { toolResults: { toolCallId: string; isError: boolean; text: string }[]; lastUser: string }[] = [];
    const resumedFactory = async (ctx: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const toolResults = msgs.filter((m) => m?.role === 'toolResult').map((m) => ({
        toolCallId: String(m.toolCallId ?? ''), isError: Boolean(m.isError), text: textOfMsg(m),
      }));
      const users = msgs.filter((m) => m?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      seenRequests.push({ toolResults, lastUser });
      const byCall = new Map(toolResults.map((t) => [t.toolCallId, t]));
      if (byCall.has('d1') || byCall.has('d2')) {
        // The parent answer is built from the actual toolResults keyed by
        // call id, so it proves the parent received both real conclusions.
        const conclusions = ['d1', 'd2'].filter((id) => byCall.has(id))
          .map((id) => [...byCall.get(id)!.text.matchAll(/child-echo:[^\s]+(?: [^\s]+)*/g)].map((m) => m[0].trim()));
        return fauxAssistantMessage([fauxText(`parent-got:${conclusions.flat().join('|')}`)]);
      }
      return fauxAssistantMessage([fauxText(`child-echo:${lastUser.trim()}`)]);
    };
    const followFactory = async (ctx: any) => {
      const users = (ctx?.messages ?? []).filter((m: any) => m?.role === 'user');
      return fauxAssistantMessage([fauxText(`follow-echo:${users.length ? textOfMsg(users[users.length - 1]).trim() : ''}`)]);
    };
    fx.faux.setResponses([resumedFactory, resumedFactory, resumedFactory, followFactory, followFactory]);
    const rt = {
      models: fx.models, cwd: '/tmp',
      resolveTier: () => ({ provider: fx.model.provider, modelId: fx.model.modelId }),
    };
    let restarted: HarnessSession | undefined;
    session = await openSession(opts(home, sessionId, fx, '/tmp', {
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt }) },
    }));
    restarted = session;
    await waitIdle(home, sessionId, '/tmp', fx, 3);
    assert.equal(fx.faux.state.callCount, 3, 'continue must make exactly one resumed call per side (parent + two children)');
    assert.deepEqual(readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b), childConvIds, 'continue must reuse both bound children, not create new ones');

    const parentConvId = Number(findSession(home, sessionId)!.convId);
    // Exactly one real toolResult per independent call id, each carrying
    // its own child's conclusion (the slot args fix which child is which).
    const committedResults = await toolResultTexts(home, fx, parentConvId);
    const parallelResults = committedResults.filter((t) => t.callId === 'd1' || t.callId === 'd2');
    assert.equal(parallelResults.length, 2, 'the parent transcript must hold exactly one delegate toolResult per call id (no duplicate)');
    assert.deepEqual(parallelResults.map((t) => t.callId).sort(), ['d1', 'd2']);
    assert.ok(parallelResults.every((t) => !t.isError), 'both resumed toolResults must be real conclusions, not interrupted errors');
    const textFor = (id: string) => parallelResults.find((t) => t.callId === id)!.text;
    assert.ok(textFor('d1').includes('child-echo:parallel child A'), 'd1 result carries child A\'s conclusion');
    assert.ok(textFor('d2').includes('child-echo:parallel child B'), 'd2 result carries child B\'s conclusion');
    const parentAnswers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.equal(parentAnswers.length, 1, `the parent must hold exactly one resumed answer, got ${JSON.stringify(parentAnswers)}`);
    assert.equal(parentAnswers[0], 'parent-got:child-echo:parallel child A|child-echo:parallel child B', 'the parent answer must be derived from both actual conclusions');
    const childAnswers = (await Promise.all(childConvIds.map((id) => assistantTexts(home, fx, id)))).flat().sort();
    assert.deepEqual(childAnswers, ['child-echo:parallel child A', 'child-echo:parallel child B'], 'each child answer is derived from its own task (no duplicate child turn)');
    // Quota: charged once per independent call across crash + replay, with
    // distinct slot keys per call id pointing at the pre-crash children.
    const slots = await delegateSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 2, 'the cumulative quota must be charged exactly once per independent call');
    const slotKeys = Object.keys(slots?.slots ?? {});
    assert.equal(slotKeys.length, 2);
    assert.ok(slotKeys.some((k) => k.includes(':d1:')) && slotKeys.some((k) => k.includes(':d2:')), `slot keys must be distinct per call id, got ${JSON.stringify(slotKeys)}`);
    assert.deepEqual(Object.values(slots?.slots ?? {}).sort((x: any, y: any) => x - y), childConvIds);
    // One delegate event run per independent call, each metered once.
    const delegateEvents = eventsOf(home).filter((e) => e.payload?.via === 'delegate' && e.payload?.parent_run_id === crashedRunId);
    assert.deepEqual(delegateEvents.filter((e) => e.type === 'run.started').map((e) => e.payload.call_id).sort(), ['d1', 'd2']);
    assert.deepEqual(delegateEvents.filter((e) => e.type === 'run.finished').map((e) => e.payload.call_id).sort(), ['d1', 'd2']);
    for (const finished of delegateEvents.filter((e) => e.type === 'run.finished')) {
      assert.equal(finished.payload.children.length, 1);
      assert.equal(finished.payload.children[0].status, 'ok');
      assert.ok(finished.payload.children[0].usage?.output > 0, 'each child usage must be metered');
      assert.equal(typeof finished.payload.children[0].cost, 'number', 'each child cost must be metered');
    }
    const parentRequest = seenRequests.find((r) => r.toolResults.some((t) => t.toolCallId === 'd1') && r.toolResults.some((t) => t.toolCallId === 'd2'));
    assert.ok(parentRequest, 'a resumed request must carry both actual toolResults');

    // Next round: no re-observation of the crashed calls, backfill lands
    // both real conclusions exactly once, and the quota is not re-charged.
    const follow = await session.ask('followup question');
    assert.equal(follow.answer, 'follow-echo:followup question');
    assert.equal(fx.faux.state.callCount, 4, 'only the follow-up turn makes a further call');
    assert.deepEqual(toolEventsOfRun(home, follow.run_id), [], 'the follow-up run must not re-observe the crashed delegate calls');
    const backfilled = eventsOf(home).filter((e) => e.run_id === crashedRunId && e.type === 'tool.result');
    assert.deepEqual(backfilled.map((e) => [e.payload.call_id, e.payload.backfilled]).sort(), [['d1', true], ['d2', true]], 'both crashed tool results are backfilled exactly once');
    assert.ok(String(backfilled.find((e) => e.payload.call_id === 'd1')?.payload.text ?? '').includes('child-echo:parallel child A'));
    assert.ok(String(backfilled.find((e) => e.payload.call_id === 'd2')?.payload.text ?? '').includes('child-echo:parallel child B'));
    const follow2 = await session.ask('second followup');
    assert.equal(follow2.answer, 'follow-echo:second followup');
    assert.equal(eventsOf(home).filter((e) => e.run_id === crashedRunId && e.type === 'tool.result').length, 2, 'backfill is idempotent across later rounds');
    const slotsAfter = await delegateSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slotsAfter?.used, 2, 'later rounds must not re-charge the recovered quota');
    assert.equal(readDelegates(home).length, 2, 'later rounds must not create delegate children');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('crash after a tool executed but before the rescan: continue reuses the result, the side effect runs once', { timeout: 45_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-crash-tool-'));
  const work = mkdtempSync(join(tmpdir(), 'myos-crash-work-'));
  const ready = join(home, 'ready');
  const { child, stderr } = spawnSeed(toolSeedPath, home, ready, [work]);
  let session: HarnessSession | undefined;
  try {
    await waitForFile(ready, child, stderr); // follow-up request started: the tool already executed
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    const counter = () => (existsSync(join(work, 'counter.txt')) ? readFileSync(join(work, 'counter.txt'), 'utf8') : '');
    assert.equal(counter(), 'x\n', 'the bash side effect must have run exactly once before the kill');
    await killAndWait(child); // crash before session.ask() rescans the transcript

    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    const crashedTools = toolEventsOfRun(home, crashedRunId);
    assert.deepEqual(
      crashedTools.map((e) => [e.type, e.payload.call_id]),
      [['tool.called', 'tool-1'], ['tool.result', 'tool-1']],
      'the crashed run recorded the live watch call and result; terminal state and final rescan never ran',
    );
    assert.equal(crashedTools.find((e) => e.type === 'tool.result')?.payload.backfilled, undefined, 'the result came from the live watch, not backfill');

    const fx = fauxModels();
    fx.faux.setResponses([
      fauxAssistantMessage([fauxText('RESUMED-FINAL')]),
      fauxAssistantMessage([fauxToolCall('ls', { path: '.' }, { id: 't-follow' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('AFTER-TOOL')]),
      fauxAssistantMessage([fauxText('AFTER-TOOL-2')]),
    ]);
    session = await openSession(opts(home, sessionId, fx, work, { recoveryDecision: { action: 'continue' } }));
    await waitIdle(home, sessionId, work, fx, 1);
    assert.equal(fx.faux.state.callCount, 1, 'continue makes exactly one resumed generation call');
    assert.equal(counter(), 'x\n', 'continue must not re-execute the tool (no duplicate execution)');
    const hist = await session.history(20);
    assert.ok(hist.some((h) => h.text === 'RESUMED-FINAL'), 'the resumed final answer must be committed');
    // Before any new ask the crashed run is still unfinished in the event
    // stream. Its run_id is now durably bound (submission requestId), so
    // the next ask can backfill it from the submission's entry..answer
    // slice without guessing attribution.
    assert.equal(eventsOf(home).filter((e) => e.run_id === crashedRunId && e.type === 'tool.result').length, 1, 'before the next ask, the live result is already recorded once');
    assert.equal(eventsOf(home).filter((e) => e.run_id === crashedRunId && e.type === 'run.finished').length, 0, 'before the next ask, crashed run has no run.finished');

    const follow = await session.ask('followup with its own tool');
    assert.equal(follow.status, 'ok');
    assert.equal(follow.answer, 'AFTER-TOOL');
    const followTools = toolEventsOfRun(home, follow.run_id);
    assert.deepEqual(
      followTools.map((e) => [e.type, e.payload.call_id]).sort(),
      [['tool.called', 't-follow'], ['tool.result', 't-follow']],
      'the follow-up run must record only its own tool, paired by call_id',
    );
    assert.equal(counter(), 'x\n', 'the crashed tool must not run again during the follow-up turn either');
    // Backfill: the actual durable tool result (not a scripted one) and the
    // terminal state land on the original run, exactly once. The watch
    // tool.called from before the crash is not duplicated.
    const crashedAfter = eventsOf(home).filter((e) => e.run_id === crashedRunId);
    assert.deepEqual(crashedAfter.filter((e) => e.type === 'tool.called').map((e) => [e.payload.call_id, e.payload.source]), [['tool-1', 'watch']], 'backfill must not duplicate the watch tool.called');
    assert.deepEqual(
      crashedAfter.filter((e) => e.type === 'tool.result').map((e) => [e.payload.call_id, e.payload.text, e.payload.backfilled]),
      [['tool-1', 'tool-done\n', undefined]],
      'the live tool.result stays single and the backfill does not duplicate it',
    );
    assert.equal(crashedAfter.filter((e) => e.type === 'run.finished' && e.payload.backfilled === true).length, 1, 'crashed run terminal state is backfilled exactly once');
    // Idempotent: another ask must not duplicate the backfilled events.
    const follow2 = await session.ask('second followup');
    assert.equal(follow2.answer, 'AFTER-TOOL-2');
    const crashedAgain = eventsOf(home).filter((e) => e.run_id === crashedRunId);
    assert.equal(crashedAgain.filter((e) => e.type === 'tool.result').length, 1, 'backfill is idempotent: no duplicate tool.result');
    assert.equal(crashedAgain.filter((e) => e.type === 'run.finished').length, 1, 'backfill is idempotent: no duplicate run.finished');
    assert.equal(counter(), 'x\n', 'the crashed tool still has not run again');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('cross-session replay of a reserved-but-unsubmitted delegate: B resumes A, attributes the child to A, B abort does not reach it, and a second crash still recovers', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-crash-del-cross-'));
  const ready = join(home, 'ready');
  // delegates.json as a FIFO blocks the attribution read inside recordDelegate:
  // killing there leaves slot reserved, child created, no submission, no record.
  mkdirSync(join(home, 'harness'), { recursive: true });
  execFileSync('mkfifo', [join(home, 'harness', 'delegates.json')]);
  const { child, stderr } = spawnSeed(delegateReserveSeedPath, home, ready);
  let session: HarnessSession | undefined;
  let bChild: ChildProcess | undefined;
  try {
    await waitForFile(ready + '.session', child, stderr);
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    // run.started lands with the ask, after the session file appears: poll for it.
    let crashedRunId = '';
    for (let i = 0; i < 200 && !crashedRunId; i++) {
      if (child.exitCode !== null) throw new Error(`reserve seed exited early (${child.exitCode}): ${stderr()}`);
      crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string ?? '';
      if (!crashedRunId) await sleep(50);
    }
    assert.ok(crashedRunId, 'the crashed parent run must have a run.started event');
    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const fxProbe = fauxModels();
    let slots: any;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`reserve seed exited early (${child.exitCode}): ${stderr()}`);
      try { slots = await delegateSlots(home, fxProbe, parentConvId, crashedRunId); } catch { slots = undefined; }
      if (slots?.used === 1) break;
      await sleep(50);
    }
    assert.equal(slots?.used, 1, 'the slot must be reserved before the kill');
    const childConvId = Number(Object.values(slots.slots ?? {})[0]);
    assert.ok(childConvId > 0, 'a child conversation must be bound by the reservation');
    await killAndWait(child);
    unlinkSync(join(home, 'harness', 'delegates.json'));
    writeFileSync(join(home, 'harness', 'delegates.json'), JSON.stringify({ version: 1, delegates: [] }, null, 2));
    assert.deepEqual(readDelegates(home), [], 'no attribution may exist before B replays (reserved, unsubmitted)');
    assert.deepEqual(await assistantTexts(home, fxProbe, childConvId), [], 'the reserved child must have no answer (never submitted)');

    // B opens with an explicit continue covering A and B; its seed starts and
    // aborts a B turn while A's replayed child hangs, then is killed (2nd crash).
    const bSessionId = 'cross-b';
    const readyB = join(home, 'ready-b');
    const b = spawnSeed(delegateCrossBSeedPath, home, readyB, [sessionId, bSessionId]);
    bChild = b.child;
    await waitForFile(readyB, b.child, b.stderr);
    await waitForFile(readyB + '.b-aborted', b.child, b.stderr);
    await killAndWait(b.child);
    const delegates = readDelegates(home);
    assert.equal(delegates.length, 1, 'B replay must record exactly one attribution');
    assert.equal(Number(delegates[0]!.childConvId), childConvId, 'B replay must reuse the reserved child, not create one');
    assert.equal(delegates[0]!.parentSessionId, sessionId, 'attribution must name the real parent session A, not the opening session B');
    assert.equal(Number(delegates[0]!.parentConvId), parentConvId, 'attribution parent conversation must be A\'s, matching the parent session');
    assert.ok(listSessions(home).includes(sessionId) && listSessions(home).includes(bSessionId), 'both A and B are ordinary sessions');
    // Second crash: the child work must still resolve to A (not unknown), so
    // recovery is not blocked by a B/A mismatched attribution.
    const fxInspect = fauxModels();
    const report = await inspectUnfinished(opts(home, sessionId, fxInspect));
    assert.equal(fxInspect.faux.state.callCount, 0);
    assert.deepEqual(report.unknownConversationIds, [], 'after B replay + second crash, no conversation may be unknown');
    assert.deepEqual(report.affectedSessionIds, [sessionId], 'the second crash must be attributed to A alone');

    // Final recovery as A: child completes, A receives the conclusion, and
    // B's earlier abort did not abort the child (it was never B's signal).
    const fx = fauxModels();
    const textOfMsg = (msg: any): string => typeof msg?.content === 'string' ? msg.content
      : (Array.isArray(msg?.content) ? msg.content.filter((blk: any) => blk?.type === 'text').map((blk: any) => blk.text ?? '').join('') : '');
    const factory = async (ctx: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const toolResults = msgs.filter((msg: any) => msg?.role === 'toolResult');
      const users = msgs.filter((msg: any) => msg?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      if (toolResults.some((t: any) => String(t.toolCallId ?? '') === 'd1')) {
        return fauxAssistantMessage([fauxText('parent-got:child-echo:slow child')]);
      }
      return fauxAssistantMessage([fauxText(`child-echo:${lastUser.trim()}`)]);
    };
    fx.faux.setResponses([factory, factory]);
    const rt = { models: fx.models, cwd: '/tmp', resolveTier: () => ({ provider: fx.model.provider, modelId: fx.model.modelId }) };
    let restarted: HarnessSession | undefined;
    session = await openSession(opts(home, sessionId, fx, '/tmp', {
      recoveryDecision: { action: 'continue', sessions: [sessionId, bSessionId] },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt }) },
    }));
    restarted = session;
    await waitIdle(home, sessionId, '/tmp', fx, 2);
    assert.equal(fx.faux.state.callCount, 2, 'final recovery makes one child call and one parent call');
    const parentAnswers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.deepEqual(parentAnswers, ['parent-got:child-echo:slow child'], 'A must receive the child conclusion after cross-session recovery');
    assert.deepEqual(await assistantTexts(home, fx, childConvId), ['child-echo:slow child'], 'the child answer is derived from its task');
    assert.deepEqual(readDelegates(home).map((d) => [d.parentSessionId, Number(d.parentConvId)]), [[sessionId, parentConvId]], 'attribution stays A across the second crash');
    const slotsAfter = await delegateSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slotsAfter?.used, 1, 'the quota is still charged exactly once');
    assert.deepEqual(Object.values(slotsAfter?.slots ?? {}), [childConvId]);
    const delegateEvents = eventsOf(home).filter((e) => e.payload?.via === 'delegate' && e.payload?.parent_run_id === crashedRunId);
    assert.equal(delegateEvents.filter((e) => e.type === 'run.started').length, 1);
    assert.equal(delegateEvents.find((e) => e.type === 'run.started')?.payload.session, sessionId, 'delegate event must name the real parent session A, not B');
    assert.equal(delegateEvents.filter((e) => e.type === 'run.finished').length, 1);
    assert.equal(delegateEvents.find((e) => e.type === 'run.finished')?.payload.children[0].status, 'ok', 'B abort must not have aborted A child');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    if (bChild && bChild.exitCode === null) bChild.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('child completed but parent never answered: second crash reuses the committed result without rerunning the child', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-crash-del-done-'));
  const ready = join(home, 'ready');
  const { child, stderr } = spawnSeed(delegateSeedPath, home, ready);
  let session: HarnessSession | undefined;
  let doneChild: ChildProcess | undefined;
  try {
    await waitForFile(ready, child, stderr);
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    await killAndWait(child); // 1st crash: child submitted, hanging
    const childConvId = Number(readDelegates(home)[0]!.childConvId);
    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;

    // 2nd phase (seed process): child completes, parent generation hangs.
    const readyDone = join(home, 'ready-done');
    const done = spawnSeed(delegateCompletedSeedPath, home, readyDone, [sessionId]);
    doneChild = done.child;
    await waitForFile(readyDone, done.child, done.stderr);
    await killAndWait(done.child); // 2nd crash: child done, parent unanswered
    const fxProbe = fauxModels();
    assert.deepEqual(await assistantTexts(home, fxProbe, childConvId), ['child-echo:slow child'], 'the child must be completed before the second crash');
    const parentCommitted = await toolResultTexts(home, fxProbe, parentConvId);
    assert.equal(parentCommitted.filter((t) => t.callId === 'd1').length, 1, 'the child conclusion must be committed as the parent tool result');
    assert.deepEqual(await assistantTexts(home, fxProbe, parentConvId), [], 'the parent must not have answered before the second crash');

    // Final resume: only the parent generation reruns; the child does not.
    const fx = fauxModels();
    const textOfMsg = (msg: any): string => typeof msg?.content === 'string' ? msg.content
      : (Array.isArray(msg?.content) ? msg.content.filter((blk: any) => blk?.type === 'text').map((blk: any) => blk.text ?? '').join('') : '');
    const factory = async (ctx: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      if (msgs.some((msg: any) => msg?.role === 'toolResult')) {
        const conclusions = msgs.filter((msg: any) => msg?.role === 'toolResult').map((msg: any) => textOfMsg(msg));
        return fauxAssistantMessage([fauxText(`parent-got:${conclusions.join('|')}`)]);
      }
      const users = msgs.filter((msg: any) => msg?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      return fauxAssistantMessage([fauxText(`child-echo:${lastUser.trim()}`)]);
    };
    fx.faux.setResponses([factory]);
    session = await openSession(opts(home, sessionId, fx, '/tmp', { recoveryDecision: { action: 'continue' } }));
    await waitIdle(home, sessionId, '/tmp', fx, 1);
    assert.equal(fx.faux.state.callCount, 1, 'final resume must make only the parent call, not rerun the completed child');
    const parentAnswers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.equal(parentAnswers.length, 1);
    assert.ok(parentAnswers[0]!.startsWith('parent-got:') && parentAnswers[0]!.includes('child-echo:slow child'), 'the parent answer reuses the committed child conclusion');
    assert.deepEqual(await assistantTexts(home, fx, childConvId), ['child-echo:slow child'], 'the child answer must not be duplicated');
    assert.equal(readDelegates(home).length, 1);
    const slots = await delegateSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 1);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    if (doneChild && doneChild.exitCode === null) doneChild.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('15 consecutive tool calls: chronological calls, paired results, no duplicate observation', { timeout: 45_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-15tools-'));
  const fx = fauxModels();
  const calls = Array.from({ length: 15 }, (_, i) => fauxToolCall('ls', { path: '.' }, { id: `c-${i + 1}` }));
  fx.faux.setResponses([
    fauxAssistantMessage(calls, { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('TWELVE-TOOL-DONE')]),
  ]);
  const session = await openSession(opts(home, 's-fifteen', fx, '/tmp'));
  const progress: any[] = [];
  try {
    const r = await session.ask('15 tools', { onProgress: (p) => progress.push(p) });
    assert.equal(r.status, 'ok', `expected ok, got ${r.status} ${r.error}`);
    assert.equal(r.answer, 'TWELVE-TOOL-DONE', 'final answer is the committed text after all tools');
    const toolProgress = progress.filter((p: any) => p.kind === 'tool' || p.kind === 'toolResult');
    const callEvents = toolProgress.filter((p: any) => p.kind === 'tool');
    const called = callEvents.map((p: any) => p.callId);
    assert.deepEqual(called, Array.from({ length: 15 }, (_, i) => `c-${i + 1}`), 'tool calls arrive in chronological call-id order');
    assert.ok(
      callEvents.every((p: any) => typeof p.args === 'string' && p.args.includes('"path"')),
      'each live call carries its real arguments from the committed entry',
    );
    const filled = progress.filter((p: any) => p.kind === 'toolArgs');
    assert.equal(filled.length, 0, 'the fallback rescan adds no argument fill once live calls already carry arguments');
    const results = toolProgress.filter((p: any) => p.kind === 'toolResult').map((p: any) => p.callId).sort();
    assert.deepEqual(results, Array.from({ length: 15 }, (_, i) => `c-${i + 1}`).sort(), 'every call gets exactly one paired result');
    const events = toolEventsOfRun(home, r.run_id);
    assert.equal(events.filter((e) => e.type === 'tool.called').length, 15, 'exactly 15 tool.called events');
    assert.equal(events.filter((e) => e.type === 'tool.result').length, 15, 'exactly 15 tool.result events');
    const calledIds = events.filter((e) => e.type === 'tool.called').map((e) => e.payload.call_id);
    assert.equal(new Set(calledIds).size, 15, 'no call id is recorded twice');
  } finally {
    await session.close().catch(() => {});
  }
});
