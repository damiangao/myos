/**
 * T05 controlled offline controls (faux provider, stub memory only):
 * a blank session, an old session with fictional history, a /new session,
 * and recall on/off. No real memory provider and no network: the memory
 * provider here is a stub that returns a fixed harmless marker, and every
 * model call goes to the faux provider. Each arm records new requests,
 * tool events and file changes, and asserts the greeting turn is exactly
 * one request whose last user line is the greeting, with no tool execution.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { newSessionId } from '../../src/harness/home.ts';
import type { MemoryProvider, MemoryRecall } from '../../src/harness/memory.ts';

const MARKER = 'OLD-MARKER-42';

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

const textOfMsg = (m: any): string => typeof m?.content === 'string' ? m.content
  : (Array.isArray(m?.content) ? m.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('') : '');

/** Captures every request's messages and answers from the last user line. */
function capturingFaux(fx: ReturnType<typeof fauxModels>) {
  const requests: { lastUser: string; allText: string }[] = [];
  fx.faux.setResponses([
    async (ctx: any) => {
      const users = (ctx?.messages ?? []).filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      requests.push({ lastUser, allText: (ctx?.messages ?? []).map(textOfMsg).join('\n') });
      return fauxAssistantMessage([fauxText(`echo:${lastUser.trim()}`)]);
    },
    async (ctx: any) => {
      const users = (ctx?.messages ?? []).filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      requests.push({ lastUser, allText: (ctx?.messages ?? []).map(textOfMsg).join('\n') });
      return fauxAssistantMessage([fauxText(`echo:${lastUser.trim()}`)]);
    },
    async (ctx: any) => {
      const users = (ctx?.messages ?? []).filter((m: any) => m?.role === 'user');
      const lastUser = users.length ? textOfMsg(users[users.length - 1]) : '';
      requests.push({ lastUser, allText: (ctx?.messages ?? []).map(textOfMsg).join('\n') });
      return fauxAssistantMessage([fauxText(`echo:${lastUser.trim()}`)]);
    },
  ]);
  return requests;
}

/** Stub memory: fixed harmless marker, counts recalls. Never a real provider. */
function stubMemory() {
  const state = { calls: 0 };
  const provider: MemoryProvider = {
    name: 'stub-memory',
    async recall() {
      state.calls++;
      return { entries: [{ uri: 'stub://old', abstract: `${MARKER} old record`, score: 0.9 }], chars: 20, truncated: false };
    },
  };
  return { provider, state };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Memory that hangs forever and ignores any signal: the session must still bound it. */
function hangingMemory() {
  const state = { calls: 0 };
  const provider: MemoryProvider = {
    name: 'hanging-memory',
    recall() {
      state.calls++;
      return new Promise<MemoryRecall>(() => {});
    },
  };
  return { provider, state };
}

function eventsOf(home: string): any[] {
  const dir = join(home, 'events');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

const toolEvents = (home: string, runId: string) =>
  eventsOf(home).filter((e) => e.run_id === runId && (e.type === 'tool.called' || e.type === 'tool.result'));

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), 'myos-t05-work-'));
  writeFileSync(join(dir, 'marker.txt'), `${MARKER}\n`);
  return dir;
}

test('T05 blank session: greeting is one request, no tools, no marker, file unchanged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-t05-home-'));
  const work = workdir();
  const fx = fauxModels();
  const requests = capturingFaux(fx);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd: work, models: fx.models, model: fx.model });
    const before = readFileSync(join(work, 'marker.txt'), 'utf8');
    const r = await session.ask('你好');
    assert.equal(r.status, 'ok');
    assert.equal(fx.faux.state.callCount, 1, 'exactly one upstream request');
    assert.equal(requests[0]!.lastUser, '你好', 'the request last user line is the greeting');
    assert.ok(!requests[0]!.allText.includes(MARKER), 'no stale marker in the request');
    assert.ok(!r.answer.includes(MARKER), 'marker must not leak into the answer');
    assert.deepEqual(toolEvents(home, r.run_id), [], 'no tool events on a greeting turn');
    assert.equal(readFileSync(join(work, 'marker.txt'), 'utf8'), before, 'no file change without a tool execution');
    const started = eventsOf(home).find((e) => e.run_id === r.run_id && e.type === 'run.started');
    assert.equal(started?.payload?.memory?.on, false, 'recall off by default');
  } finally { await session?.close().catch(() => {}); }
});

test('T05 old session and /new: greeting turn has one request, history is preserved in place, /new carries no old history', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-t05-home-'));
  const work = workdir();
  const fx = fauxModels();
  const requests = capturingFaux(fx);
  let session: HarnessSession | undefined;
  let reopened: HarnessSession | undefined;
  let fresh: HarnessSession | undefined;
  try {
    // Old session: fictional history containing the harmless marker.
    session = await openSession({ home, cwd: work, models: fx.models, model: fx.model });
    const oldId = session.id;
    await session.ask(`${MARKER} 是什么`);
    await session.close();
    session = undefined;
    assert.equal(fx.faux.state.callCount, 1);

    // Reopen the old session: history shows the marker (preserved in place),
    // but the greeting turn itself is one request with no tool execution.
    reopened = await openSession({ home, cwd: work, models: fx.models, model: fx.model, id: oldId });
    const hist = await reopened.history(20);
    assert.ok(hist.some((h) => h.text.includes(MARKER)), 'old history is still there, in place');
    const before = readFileSync(join(work, 'marker.txt'), 'utf8');
    const r = await reopened.ask('你好');
    assert.equal(r.status, 'ok');
    assert.equal(fx.faux.state.callCount, 2, 'the greeting turn makes exactly one new request');
    assert.equal(requests[1]!.lastUser, '你好', 'the new turn last user line is the greeting, not the old question');
    assert.deepEqual(toolEvents(home, r.run_id), [], 'no tool execution continues from the old turn');
    assert.equal(readFileSync(join(work, 'marker.txt'), 'utf8'), before, 'no file change');
    await reopened.close();
    reopened = undefined;

    // /new: the CLI generates an id and reopens; the new session has no history.
    const newId = newSessionId();
    assert.notEqual(newId, oldId);
    fresh = await openSession({ home, cwd: work, models: fx.models, model: fx.model, id: newId });
    assert.deepEqual(await fresh.history(20), [], 'a /new session starts with empty history');
    const r2 = await fresh.ask('你好');
    assert.equal(r2.status, 'ok');
    assert.equal(fx.faux.state.callCount, 3, 'the /new greeting is one more request');
    assert.equal(requests[2]!.lastUser, '你好');
    assert.ok(!requests[2]!.allText.includes(MARKER), 'the /new request carries no old history at all');
    assert.deepEqual(toolEvents(home, r2.run_id), [], 'no tool events in the /new greeting');
  } finally {
    await session?.close().catch(() => {});
    await reopened?.close().catch(() => {});
    await fresh?.close().catch(() => {});
  }
});

test('T05 recall switch: on carries the stubbed recall in the request, off does not, stub is the only memory', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-t05-home-'));
  const work = workdir();
  const fx = fauxModels();
  const requests = capturingFaux(fx);
  const stub = stubMemory();
  let on: HarnessSession | undefined;
  let off: HarnessSession | undefined;
  try {
    on = await openSession({ home, cwd: work, models: fx.models, model: fx.model, id: 'recall-on' });
    const rOn = await on.ask('你好', { memory: stub.provider });
    assert.equal(rOn.status, 'ok');
    assert.equal(stub.state.calls, 1, 'recall on consults the stub exactly once');
    assert.ok(requests[0]!.lastUser.includes(MARKER), 'recall on: the stubbed record is in the model request');
    const startedOn = eventsOf(home).find((e) => e.run_id === rOn.run_id && e.type === 'run.started');
    assert.equal(startedOn?.payload?.memory?.on, true);
    assert.equal(startedOn?.payload?.memory?.provider, 'stub-memory');
    await on.close();
    on = undefined;

    off = await openSession({ home, cwd: work, models: fx.models, model: fx.model, id: 'recall-off' });
    const rOff = await off.ask('你好');
    assert.equal(rOff.status, 'ok');
    assert.equal(stub.state.calls, 1, 'recall off never consults the stub');
    assert.ok(!requests[1]!.allText.includes(MARKER), 'recall off: no recalled record in the request');
    const startedOff = eventsOf(home).find((e) => e.run_id === rOff.run_id && e.type === 'run.started');
    assert.equal(startedOff?.payload?.memory?.on, false);
    assert.deepEqual(toolEvents(home, rOff.run_id), [], 'no tool events in either recall arm');
  } finally {
    await on?.close().catch(() => {});
    await off?.close().catch(() => {});
  }
});

test('recall hang: Ctrl-C ends within 2s, no submit, next turn works', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-t05-home-'));
  const work = workdir();
  const fx = fauxModels();
  const requests = capturingFaux(fx);
  const hanging = hangingMemory();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd: work, models: fx.models, model: fx.model });
    const ctl = new AbortController();
    const pending = session.ask('你好', { memory: hanging.provider, signal: ctl.signal, timeoutMs: 5000 });
    await sleep(100);
    const pressedAt = Date.now();
    ctl.abort();
    const raced = await Promise.race([pending, sleep(2500).then(() => 'hung' as const)]);
    assert.notEqual(raced, 'hung', 'ask must end within 2s of Ctrl-C during recall');
    assert.ok(Date.now() - pressedAt <= 2000, 'ask must end within 2s of Ctrl-C during recall');
    const r = raced as Awaited<ReturnType<HarnessSession['ask']>>;
    assert.equal(r.status, 'aborted');
    assert.equal(hanging.state.calls, 1);
    assert.equal(fx.faux.state.callCount, 0, 'no model request after abort during recall');
    assert.equal(requests.length, 0, 'no submit after abort during recall');
    const r2 = await session.ask('你好');
    assert.equal(r2.status, 'ok', 'next turn works after abort during recall');
    assert.equal(fx.faux.state.callCount, 1);
  } finally { await session?.close().catch(() => {}); }
});

test('recall hang: turn timeout covers recall, no submit, next turn works', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-t05-home-'));
  const work = workdir();
  const fx = fauxModels();
  const requests = capturingFaux(fx);
  const hanging = hangingMemory();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd: work, models: fx.models, model: fx.model });
    const started = Date.now();
    const pending = session.ask('你好', { memory: hanging.provider, timeoutMs: 400 });
    const raced = await Promise.race([pending, sleep(2500).then(() => 'hung' as const)]);
    assert.notEqual(raced, 'hung', 'timeout must cover recall');
    assert.ok(Date.now() - started < 2500, 'timeout must cover recall');
    const r = raced as Awaited<ReturnType<HarnessSession['ask']>>;
    assert.equal(r.status, 'timeout');
    assert.equal(fx.faux.state.callCount, 0, 'no model request after timeout during recall');
    assert.equal(requests.length, 0, 'no submit after timeout during recall');
    const r2 = await session.ask('你好');
    assert.equal(r2.status, 'ok', 'next turn works after timeout during recall');
    assert.equal(fx.faux.state.callCount, 1);
  } finally { await session?.close().catch(() => {}); }
});
