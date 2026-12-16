/**
 * Structured delegate crash recovery regression: a SIGKILL after both
 * structured children started leaves persisted slot bindings with route
 * verification metadata; continue reuses the same children, keeps each
 * per-item model route, charges once and returns both results by stable id.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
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
import { findSession, readDelegates, storeDbPath } from '../../src/harness/home.ts';
import { DelegateSlotsDoc, resolveDelegateRoute, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import type { Profile } from '../../src/harness/profile.ts';

const seedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-structured-seed.ts');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1, id: 'structured-recovery',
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

function fauxModels() {
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, model: { provider: 'faux', modelId: 'weak-model' } };
}

function runtime(fx: ReturnType<typeof fauxModels>, cwd = '/tmp'): DelegateRuntime {
  return {
    models: fx.models, cwd,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
  };
}

function eventsOf(home: string): any[] {
  const dir = join(home, 'events');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

function textOfMsg(m: any): string {
  if (typeof m?.content === 'string') return m.content;
  return Array.isArray(m?.content)
    ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('')
    : '';
}

async function waitIdle(home: string, sessionId: string, fx: ReturnType<typeof fauxModels>, calls: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const report = await inspectUnfinished({ home, cwd: '/tmp', models: fx.models, model: fx.model, id: sessionId });
    if (report.tasks.length === 0 && report.submissions.length === 0 && fx.faux.state.callCount >= calls) return;
    await sleep(100);
  }
  throw new Error(`structured recovery did not settle (calls=${fx.faux.state.callCount})`);
}

async function readSlots(home: string, fx: ReturnType<typeof fauxModels>, parentConvId: number, parentRequestId: string): Promise<any> {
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

async function mutateSlotsDoc(home: string, fx: ReturnType<typeof fauxModels>, parentConvId: number, parentRequestId: string, mutate: (doc: any) => void): Promise<void> {
  const { registry } = await buildRegistry({ cwd: '/tmp' });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? '/tmp' }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } },
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    await h.commit(async (tx: any) => {
      const doc = await tx.doc(DelegateSlotsDoc as any, parentConvId as any, parentRequestId, parentRequestId);
      mutate(doc);
    }, BACKGROUND_CONTEXT);
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

test('structured delegate crash recovery: continue reuses both children, preserves per-item routes and charges once', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-structured-recovery-'));
  const ready = join(home, 'ready');
  const child = spawn(process.execPath, [seedPath, home, ready], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });
  let session: HarnessSession | undefined;
  try {
    const deadline = Date.now() + 15_000;
    while (true) {
      if (existsSync(ready) && readFileSync(ready, 'utf8').trim() === '2') break;
      if (child.exitCode !== null) throw new Error(`structured seed exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`structured seed never started both children: ${stderr}`);
      await sleep(50);
    }
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);

    const beforeDelegates = readDelegates(home);
    assert.equal(beforeDelegates.length, 2, 'both structured children were created before the crash');
    const childIds = beforeDelegates.map((d) => Number(d.childConvId)).sort((a, b) => a - b);
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    assert.ok(crashedRunId);

    const fx = fauxModels();
    const seen: { model: string; user: string; toolText: string }[] = [];
    const factory = async (ctx: any, _opts: any, _state: any, model: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const users = msgs.filter((m) => m?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      const toolText = msgs.filter((m) => m?.role === 'toolResult').map(textOfMsg).join('\n');
      seen.push({ model: model?.id ?? '?', user: lastUser, toolText });
      if (lastUser.includes('slow structured A')) return fauxAssistantMessage([fauxText('child-echo:A')]);
      if (lastUser.includes('slow structured B')) return fauxAssistantMessage([fauxText('child-echo:B')]);
      if (toolText.includes('id=a') || toolText.includes('id=b')) {
        const blocks = toolText.split('\n\n');
        const a = blocks.find((b) => b.includes('id=a')) ?? '';
        const b = blocks.find((b) => b.includes('id=b')) ?? '';
        const ok = a.includes('child-echo:A') && !a.includes('child-echo:B')
          && b.includes('child-echo:B') && !b.includes('child-echo:A');
        return fauxAssistantMessage([fauxText(ok ? 'parent-got:both' : 'parent-got:mismatch')]);
      }
      return fauxAssistantMessage([fauxText('unexpected')]);
    };
    fx.faux.setResponses(Array.from({ length: 6 }, () => factory));
    let restarted: HarnessSession | undefined;
    session = await openSession({
      home, cwd: '/tmp', models: fx.models, model: fx.model, id: sessionId,
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt: runtime(fx) }) },
    });
    restarted = session;
    await waitIdle(home, sessionId, fx, 3);
    assert.equal(fx.faux.state.callCount, 3, 'one resumed call per child plus one parent follow-up');
    const answers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.deepEqual(answers, ['parent-got:both'], 'parent received both structured results paired by id');
    assert.deepEqual(readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b), childIds, 'continue reused the same two children');

    const taskA = seen.find((s) => s.user.includes('slow structured A'));
    const taskB = seen.find((s) => s.user.includes('slow structured B'));
    assert.equal(taskA?.model, 'weak-model', 'resumed scout kept its routed model');
    assert.equal(taskB?.model, 'strong-model', 'resumed reviewer kept its routed model');
    assert.ok(taskA?.user.includes('禁改项') && taskA.user.includes('AGENTS.md'));
    assert.ok(taskB?.user.includes('禁改项') && taskB.user.includes('spec/**'));

    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const slots = await readSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 2, 'structured batch quota charged exactly once across crash and replay');
    const bindings = Object.values(slots?.bindings ?? {}) as any[];
    assert.equal(bindings.length, 2);
    assert.ok(bindings.some((b) => b.id === 'a' && b.route === 'faux/weak-model@low' && b.role === 'scout'));
    assert.ok(bindings.some((b) => b.id === 'b' && b.route === 'faux/strong-model@high' && b.role === 'reviewer'));
    const delegateEvents = eventsOf(home).filter((e) => e.payload?.via === 'delegate' && e.payload?.parent_run_id === crashedRunId);
    assert.equal(delegateEvents.filter((e) => e.type === 'run.started').length, 1);
    assert.equal(delegateEvents.filter((e) => e.type === 'run.finished').length, 1);
    const children = delegateEvents.find((e) => e.type === 'run.finished')?.payload.children ?? [];
    assert.deepEqual(children.map((c: any) => [c.id, c.role, c.terminal]).sort(), [
      ['a', 'scout', 'ok'], ['b', 'reviewer', 'ok'],
    ]);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('structured delegate replay verification: a changed stored route fails closed without creating a new child', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-structured-route-mismatch-'));
  const ready = join(home, 'ready');
  const child = spawn(process.execPath, [seedPath, home, ready], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });
  let session: HarnessSession | undefined;
  try {
    const deadline = Date.now() + 15_000;
    while (true) {
      if (existsSync(ready) && readFileSync(ready, 'utf8').trim() === '2') break;
      if (child.exitCode !== null) throw new Error(`structured seed exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`structured seed never started both children: ${stderr}`);
      await sleep(50);
    }
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);
    const beforeIds = readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b);
    assert.equal(beforeIds.length, 2);
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const probe = fauxModels();
    await mutateSlotsDoc(home, probe, parentConvId, crashedRunId, (doc) => {
      for (const key of Object.keys(doc.bindings ?? {})) doc.bindings[key].route = 'faux/rerouted@off';
    });

    const fx = fauxModels();
    const factory = async (ctx: any, _opts: any, _state: any, _model: any) => {
      const msgs: any[] = ctx?.messages ?? [];
      const lastUser = msgs.filter((m) => m?.role === 'user').map(textOfMsg).at(-1) ?? '';
      const toolText = msgs.filter((m) => m?.role === 'toolResult').map(textOfMsg).join('\n');
      if (lastUser.includes('slow structured A')) return fauxAssistantMessage([fauxText('child-echo:A')]);
      if (lastUser.includes('slow structured B')) return fauxAssistantMessage([fauxText('child-echo:B')]);
      if (toolText.includes('重放路由校验失败')) return fauxAssistantMessage([fauxText('parent-saw-route-mismatch')]);
      return fauxAssistantMessage([fauxText('unexpected')]);
    };
    fx.faux.setResponses(Array.from({ length: 6 }, () => factory));
    let restarted: HarnessSession | undefined;
    session = await openSession({
      home, cwd: '/tmp', models: fx.models, model: fx.model, id: sessionId,
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt: runtime(fx) }) },
    });
    restarted = session;
    await waitIdle(home, sessionId, fx, 3);
    const answers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.deepEqual(answers, ['parent-saw-route-mismatch'], 'parent received the explicit replay route mismatch instead of a wrong-route result');
    assert.deepEqual(readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b), beforeIds, 'no new child was created for the mismatched replay');
    const slots = await readSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 2, 'a rejected replay does not charge quota again');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('structured delegate replay verification: a binding whose slot value was deleted fails closed without creating a child', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-structured-slot-missing-'));
  const ready = join(home, 'ready');
  const child = spawn(process.execPath, [seedPath, home, ready], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });
  let session: HarnessSession | undefined;
  try {
    const deadline = Date.now() + 15_000;
    while (true) {
      if (existsSync(ready) && readFileSync(ready, 'utf8').trim() === '2') break;
      if (child.exitCode !== null) throw new Error(`structured seed exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`structured seed never started both children: ${stderr}`);
      await sleep(50);
    }
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);
    const beforeIds = readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b);
    assert.equal(beforeIds.length, 2);
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const probe = fauxModels();
    // Keep the binding record, delete only the slot value pointing at its child.
    await mutateSlotsDoc(home, probe, parentConvId, crashedRunId, (doc) => {
      const key = Object.keys(doc.slots ?? {})[0]!;
      delete doc.slots[key];
    });

    const fx = fauxModels();
    const factory = async (ctx: any, _opts: any, _state: any, _model: any) => {
      const msgs = ctx?.messages ?? [];
      const lastUser = msgs.filter((m: any) => m?.role === 'user').map(textOfMsg).at(-1) ?? '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(textOfMsg).join('\n');
      if (lastUser.includes('slow structured A')) return fauxAssistantMessage([fauxText('child-echo:A')]);
      if (lastUser.includes('slow structured B')) return fauxAssistantMessage([fauxText('child-echo:B')]);
      if (toolText.includes('重放绑定校验失败')) return fauxAssistantMessage([fauxText('parent-saw-missing-slot-binding')]);
      if (toolText.includes('child-echo')) return fauxAssistantMessage([fauxText('parent-saw-recreated-child')]);
      return fauxAssistantMessage([fauxText('unexpected')]);
    };
    fx.faux.setResponses(Array.from({ length: 6 }, () => factory));
    let restarted: HarnessSession | undefined;
    session = await openSession({
      home, cwd: '/tmp', models: fx.models, model: fx.model, id: sessionId,
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt: runtime(fx) }) },
    });
    restarted = session;
    await waitIdle(home, sessionId, fx, 3);
    const answers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.deepEqual(answers, ['parent-saw-missing-slot-binding'], 'parent received the explicit missing-slot binding mismatch instead of a recreated child');
    assert.deepEqual(readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b), beforeIds, 'no new child was created for a binding without its slot');
    const slots = await readSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 2, 'a rejected missing-slot replay does not charge quota again');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});

test('structured delegate replay verification: swapping slot values between same-route children fails closed', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-structured-slot-swap-'));
  const ready = join(home, 'ready');
  const child = spawn(process.execPath, [seedPath, home, ready, 'same-route'], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });
  let session: HarnessSession | undefined;
  try {
    const deadline = Date.now() + 15_000;
    while (true) {
      if (existsSync(ready) && readFileSync(ready, 'utf8').trim() === '2') break;
      if (child.exitCode !== null) throw new Error(`structured seed exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`structured seed never started both children: ${stderr}`);
      await sleep(50);
    }
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(5_000)]);
    const beforeIds = readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b);
    assert.equal(beforeIds.length, 2);
    const crashedRunId = eventsOf(home).find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id as string;
    const parentConvId = Number(findSession(home, sessionId)!.convId);
    const probe = fauxModels();
    const beforeSlots = await readSlots(home, probe, parentConvId, crashedRunId);
    const slotKeys = Object.keys(beforeSlots?.slots ?? {});
    assert.equal(slotKeys.length, 2, 'both structured slots are bound before the crash');
    assert.equal(new Set(slotKeys.map((k) => beforeSlots.bindings[k].route)).size, 1, 'the two children share one route');
    await mutateSlotsDoc(home, probe, parentConvId, crashedRunId, (doc) => {
      const [first, second] = Object.keys(doc.slots ?? {});
      const swapped = doc.slots[first];
      doc.slots[first] = doc.slots[second];
      doc.slots[second] = swapped;
    });

    const fx = fauxModels();
    const factory = async (ctx: any, _opts: any, _state: any, _model: any) => {
      const msgs = ctx?.messages ?? [];
      const lastUser = msgs.filter((m: any) => m?.role === 'user').map(textOfMsg).at(-1) ?? '';
      const toolText = msgs.filter((m: any) => m?.role === 'toolResult').map(textOfMsg).join('\n');
      if (lastUser.includes('slow structured A')) return fauxAssistantMessage([fauxText('child-echo:A')]);
      if (lastUser.includes('slow structured B')) return fauxAssistantMessage([fauxText('child-echo:B')]);
      if (toolText.includes('重放绑定校验失败')) return fauxAssistantMessage([fauxText('parent-saw-slot-binding-mismatch')]);
      if (toolText.includes('child-echo')) return fauxAssistantMessage([fauxText('parent-saw-swapped-child')]);
      return fauxAssistantMessage([fauxText('unexpected')]);
    };
    fx.faux.setResponses(Array.from({ length: 6 }, () => factory));
    let restarted: HarnessSession | undefined;
    session = await openSession({
      home, cwd: '/tmp', models: fx.models, model: fx.model, id: sessionId,
      recoveryDecision: { action: 'continue' },
      policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => restarted!.delegate(rq, r, context, toolApi), rt: runtime(fx) }) },
    });
    restarted = session;
    await waitIdle(home, sessionId, fx, 3);
    const answers = (await session.history(20)).filter((h) => h.role === 'assistant').map((h) => h.text);
    assert.deepEqual(answers, ['parent-saw-slot-binding-mismatch'], 'parent received the explicit slot binding mismatch instead of a wrong child result');
    assert.deepEqual(readDelegates(home).map((d) => Number(d.childConvId)).sort((a, b) => a - b), beforeIds, 'no new child was created for the swapped replay');
    const slots = await readSlots(home, fx, parentConvId, crashedRunId);
    assert.equal(slots?.used, 2, 'a rejected swapped replay does not charge quota again');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await session?.close().catch(() => {});
  }
});
