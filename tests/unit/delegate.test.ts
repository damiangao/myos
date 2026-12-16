// `delegate`: children run isolated, in parallel, and a failure stays a failure of that child.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { delegateAbortForParent, PARENT_TIMEOUT_REASON, planDelegateRequests, runBoundDelegateSlot, runDelegate } from '../../src/harness/delegate.ts';
import { listSessions, readDelegates } from '../../src/harness/home.ts';

test('parent-child attribution is persisted before submit, and a recording failure prevents submit', async () => {
  const models = createModels();
  const rt = { models, cwd: tmpdir(), resolveTier: () => ({ provider: 'faux', modelId: 'fixture' }) };
  // Success path: record must land before submit is ever called.
  const order: string[] = [];
  const harness = {
    async createConversation() {
      return {
        id: 99,
        async submit() { order.push('submit'); throw new Error('stop after submit'); },
        async abort() {},
      };
    },
    async snapshot() { return undefined; },
  };
  const child = await runDelegate({ task: 'inspect' }, rt, {
    harness, parent: { sessionId: 'parent-1', conversationId: 7 },
    recordDelegate: (rec: any) => { order.push(`record:${rec.childConversationId}:${rec.parentSessionId}:${rec.parentConversationId}`); },
  });
  assert.equal(child.status, 'failed');
  assert.deepEqual(order, ['record:99:parent-1:7', 'submit'], 'attribution must be recorded before submit');
  // Failure path: if recording throws, the child must never be submitted.
  let submitted = 0;
  const harness2 = {
    async createConversation() {
      return {
        id: 100,
        async submit() { submitted++; throw new Error('unexpected submission'); },
        async abort() {},
      };
    },
    async snapshot() { return undefined; },
  };
  const child2 = await runDelegate({ task: 'inspect' }, rt, {
    harness: harness2, parent: { sessionId: 'parent-1', conversationId: 7 },
    recordDelegate: () => { throw new Error('disk full'); },
  });
  assert.equal(child2.status, 'failed');
  assert.match(child2.error ?? '', /disk full/);
  assert.equal(submitted, 0, 'unrecorded child must not be submitted');
});

test('cancellation during conversation creation prevents submission', async () => {
  const controller = new AbortController();
  const models = createModels();
  let submissions = 0;
  let aborts = 0;
  const harness = {
    async createConversation() {
      await Promise.resolve();
      controller.abort();
      return {
        id: 1,
        async submit() { submissions++; throw new Error('unexpected submission'); },
        async abort() { aborts++; },
      };
    },
  };
  const child = await runDelegate({ task: 'inspect' }, {
    models, cwd: tmpdir(), resolveTier: () => ({ provider: 'faux', modelId: 'fixture' }),
  }, { harness, signal: controller.signal });
  assert.equal(child.status, 'failed');
  assert.equal(submissions, 0);
  assert.equal(aborts, 1);
});

test('runDelegate reports a parent timeout reason as timeout instead of cancellation', async () => {
  const controller = new AbortController();
  const models = createModels();
  const harness = {
    async createConversation() {
      return {
        id: 101,
        async submit() {
          controller.abort(PARENT_TIMEOUT_REASON);
          throw new Error('stopped');
        },
        async abort() {},
      };
    },
    async snapshot() { return undefined; },
  };
  const child = await runDelegate({ task: 'inspect' }, {
    models, cwd: tmpdir(), resolveTier: () => ({ provider: 'faux', modelId: 'fixture' }),
  }, { harness, signal: controller.signal });
  assert.equal(child.status, 'failed');
  assert.equal(child.terminal, 'timeout');
  assert.match(child.error ?? '', /父轮次已超时/);
});

test('parent timeout during attribution recording prevents submit on both delegate paths', async () => {
  const models = createModels();
  const rt = { models, cwd: tmpdir(), resolveTier: () => ({ provider: 'faux', modelId: 'fixture' }) };
  // Direct path (runDelegate): the abort lands while recordDelegate is in flight.
  const directController = new AbortController();
  let directSubmissions = 0;
  const directHarness = {
    async createConversation() {
      return {
        id: 201,
        async submit() { directSubmissions++; throw new Error('unexpected submission'); },
        async abort() {},
      };
    },
    async snapshot() { return undefined; },
  };
  const direct = await runDelegate({ task: 'inspect' }, rt as any, {
    harness: directHarness, signal: directController.signal,
    parent: { sessionId: 'parent-1', conversationId: 7 },
    recordDelegate: async () => { directController.abort(PARENT_TIMEOUT_REASON); },
  });
  assert.equal(directSubmissions, 0, 'direct path must re-check the signal before submit after attribution');
  assert.equal(direct.terminal, 'timeout');
  assert.match(direct.error ?? '', /父轮次已超时/);
  // Durable bound path (runBoundDelegateSlot): same window, same refusal.
  const boundController = new AbortController();
  let boundSubmissions = 0;
  const boundConv = {
    async abort() {},
    async submit() { boundSubmissions++; throw new Error('unexpected submission'); },
  };
  const boundHarness = {
    async conversation() { return boundConv; },
    async commit(fn: any) { return fn({ submissionByRequest: () => null }); },
    async snapshot() { return undefined; },
  };
  const planned = planDelegateRequests([{ task: 'inspect' }], rt as any);
  const plan: any = { ...planned.plans[0], slotKey: 'delegate:parent:bound:0:test' };
  const bound = await runBoundDelegateSlot({
    harness: boundHarness, rt: rt as any, plan, slotKey: plan.slotKey, childConversationId: 202,
    parent: { sessionId: 'parent-1', conversationId: 7 }, signal: boundController.signal, context: {} as any,
    recordDelegate: async () => { boundController.abort(PARENT_TIMEOUT_REASON); },
  });
  assert.equal(boundSubmissions, 0, 'bound path must re-check the signal before submit after attribution');
  assert.equal(bound.terminal, 'timeout');
  assert.match(bound.error ?? '', /父轮次已超时/);
});

async function setup(script: any[]) {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-'));
  const faux = fauxProvider({});
  const models = createModels(); models.setProvider(faux.provider);
  const m = faux.getModel();
  faux.setResponses(script);
  const rt = {
    models, cwd: dir,
    resolveTier: () => ({ provider: m.provider, modelId: m.id, thinking: 'max' }),
  };
  let session: HarnessSession | undefined;
  const s = await openSession({
    home: join(dir, 'data'), cwd: dir, models, model: { provider: m.provider, modelId: m.id },
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
  });
  session = s;
  return { s, dir, faux, home: join(dir, 'data'), models, m };
}

function eventsOf(home: string): any[] {
  return readdirSync(join(home, 'events'))
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(home, 'events', f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

const callDelegate = (args: Record<string, string | string[]>, id = 'd1') =>
  fauxAssistantMessage([fauxToolCall('delegate', args, { id })], { stopReason: 'toolUse' });

// Two independent delegate calls in ONE parent reply (not one batched call):
// each keeps its own call id, slot and result.
const callDelegateTwo = (a: Record<string, string | string[]>, b: Record<string, string | string[]>) =>
  fauxAssistantMessage([
    fauxToolCall('delegate', a, { id: 'd1' }),
    fauxToolCall('delegate', b, { id: 'd2' }),
  ], { stopReason: 'toolUse' });

test('one call with two tasks runs both children and returns both conclusions', async () => {
  const { s, faux, home } = await setup([
    callDelegate({ tasks: ['scan A', 'scan B'] }),
    fauxAssistantMessage([fauxText('CHILD-A')]),
    fauxAssistantMessage([fauxText('CHILD-B')]),
    fauxAssistantMessage([fauxText('parent picked both')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'parent picked both');
    const out = r.events.filter((e) => e.type === 'tool.result').map((e) => String((e.payload as any).text)).join('\n');
    assert.match(out, /CHILD-A/);
    assert.match(out, /CHILD-B/);
    assert.equal(faux.state.callCount, 4); // parent turn + 2 children + parent's second turn
    // Parent-child relation is in the stream, with tier and model per child
    const ev = eventsOf(home).filter((e) => e.type === 'run.finished' && e.payload?.children);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].payload.children.length, 2);
    assert.equal(ev[0].payload.children[0].tier, 'weak');
  } finally { await s.close(); }
});

test('two independent delegate calls in one parent reply both run, each answered under its own call id', async () => {
  const { s, faux, home } = await setup([
    callDelegateTwo({ task: 'parallel A' }, { task: 'parallel B' }),
    fauxAssistantMessage([fauxText('CHILD-A')]),
    fauxAssistantMessage([fauxText('CHILD-B')]),
    fauxAssistantMessage([fauxText('parent got both')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'parent got both');
    const results = r.events.filter((e) => e.type === 'tool.result');
    assert.deepEqual(results.map((e) => (e.payload as any).call_id).sort(), ['d1', 'd2'], 'one tool.result per independent call id');
    const texts = results.map((e) => String((e.payload as any).text));
    assert.ok(texts.some((t) => t.includes('CHILD-A')) && texts.some((t) => t.includes('CHILD-B')), 'the parent receives both real child conclusions');
    assert.equal(faux.state.callCount, 4); // parent turn + 2 children + parent's second turn
    const finished = eventsOf(home).filter((e) => e.type === 'run.finished' && e.payload?.children);
    assert.equal(finished.length, 2, 'one delegate run per independent call, not one merged batch');
    assert.deepEqual(finished.map((e) => e.payload.call_id).sort(), ['d1', 'd2']);
    assert.ok(finished.every((e) => e.payload.children.length === 1));
    const delegates = readDelegates(home);
    assert.equal(delegates.length, 2);
    assert.ok(delegates.every((d) => d.parentSessionId === s.id));
    assert.deepEqual(listSessions(home), [s.id], 'parallel children must not pollute the ordinary session list');
  } finally { await s.close(); }
});

test('two independent calls in one reply share the cumulative cap: 5 + 3 = 8 runs, nothing is refused', async () => {
  const { s, faux, home } = await setup([
    callDelegateTwo(
      { tasks: ['a1', 'a2', 'a3', 'a4', 'a5'] },
      { tasks: ['b1', 'b2', 'b3'] },
    ),
    ...Array.from({ length: 8 }, () => fauxAssistantMessage([fauxText('ok')])),
    fauxAssistantMessage([fauxText('all eight')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'all eight');
    assert.equal(faux.state.callCount, 10, 'parent turn + 8 children + parent answer');
    assert.equal(readDelegates(home).length, 8, 'exactly eight children exist');
    const finished = eventsOf(home).filter((e) => e.type === 'run.finished' && e.payload?.children);
    assert.deepEqual(finished.map((e) => e.payload.children.length).sort((x, y) => x - y), [3, 5]);
  } finally { await s.close(); }
});

test('two independent calls in one reply share the cumulative cap: 5 + 4 is refused, no ninth child starts', async () => {
  const { s, faux, home } = await setup([
    callDelegateTwo(
      { tasks: ['a1', 'a2', 'a3', 'a4', 'a5'] },
      { tasks: ['b1', 'b2', 'b3', 'b4'] },
    ),
    ...Array.from({ length: 5 }, () => fauxAssistantMessage([fauxText('ok')])),
    fauxAssistantMessage([fauxText('done despite refusal')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'done despite refusal');
    assert.equal(faux.state.callCount, 7, 'parent turn + 5 children + parent answer: the refused call starts no child');
    assert.equal(readDelegates(home).length, 5, 'only the first call\'s five children exist');
    const outs = r.events.filter((e) => e.type === 'tool.result').map((e) => String((e.payload as any).text)).join('\n');
    assert.match(outs, /超过上限 8/, 'the second call is refused over the cumulative cap');
    const finished = eventsOf(home).filter((e) => e.type === 'run.finished' && e.payload?.children);
    assert.equal(finished.length, 1, 'a refused call records no delegate run and no children');
    assert.equal(finished[0]!.payload.call_id, 'd1');
  } finally { await s.close(); }
});

test('a new parent turn starts a fresh delegate budget (no cross-round pollution)', async () => {
  const { s, faux, home } = await setup([
    callDelegateTwo({ task: 'round one A' }, { task: 'round one B' }),
    fauxAssistantMessage([fauxText('ONE-A')]),
    fauxAssistantMessage([fauxText('ONE-B')]),
    fauxAssistantMessage([fauxText('round one done')]),
    callDelegate({ task: 'round two' }),
    fauxAssistantMessage([fauxText('TWO')]),
    fauxAssistantMessage([fauxText('round two done')]),
  ]);
  try {
    const first = await s.ask('go');
    assert.equal(first.answer, 'round one done');
    const second = await s.ask('again');
    assert.equal(second.answer, 'round two done');
    const out = String((second.events.find((e) => e.type === 'tool.result')?.payload as any)?.text ?? '');
    assert.match(out, /TWO/, 'the second turn delegates normally: the first turn\'s usage does not carry over');
    assert.equal(faux.state.callCount, 7); // (parent + 2 children + answer) + (parent + child + answer)
    assert.equal(readDelegates(home).length, 3);
  } finally { await s.close(); }
});

test('a failing child does not take the parent down and its reason is readable', async () => {
  const { s } = await setup([
    callDelegate({ task: 'only one' }),
    fauxAssistantMessage([fauxText('')], { stopReason: 'error', errorMessage: 'child provider down' }),
    fauxAssistantMessage([fauxText('parent continues')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'parent continues');
    const out = String((r.events.find((e) => e.type === 'tool.result')?.payload as any)?.text ?? '');
    assert.match(out, /失败/);
    assert.match(out, /child provider down/);
  } finally { await s.close(); }
});

test('more than eight children in one call is refused before spending anything', async () => {
  const { s, faux } = await setup([
    callDelegate({ tasks: Array.from({ length: 9 }, (_, i) => `task ${i}`) }),
    fauxAssistantMessage([fauxText('done')]),
  ]);
  try {
    const r = await s.ask('go');
    const out = String((r.events.find((e) => e.type === 'tool.result')?.payload as any)?.text ?? '');
    assert.match(out, /最多 8 个/);
    assert.equal(faux.state.callCount, 2); // parent turn + follow-up only: no child was started
  } finally { await s.close(); }
});

test('children are separate conversations with their own usage', async () => {
  const { s, home } = await setup([
    callDelegate({ tasks: ['a', 'b'] }),
    fauxAssistantMessage([fauxText('X')]),
    fauxAssistantMessage([fauxText('Y')]),
    fauxAssistantMessage([fauxText('done')]),
  ]);
  try {
    await s.ask('go');
    const kids = eventsOf(home).filter((e) => e.type === 'run.finished' && e.payload?.children)
      .flatMap((e) => e.payload.children);
    assert.equal(new Set(kids.map((k: any) => k.conversation_id)).size, 2);
  } finally { await s.close(); }
});

test('the fan-out budget holds across calls in one parent turn', async () => {
  const { s, faux, home } = await setup([
    callDelegate({ tasks: ['a', 'b', 'c', 'd', 'e'] }),
    ...Array.from({ length: 5 }, () => fauxAssistantMessage([fauxText('ok')])),
    callDelegate({ tasks: ['f', 'g', 'h', 'i', 'j'] }, 'd2'),
    fauxAssistantMessage([fauxText('done')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    // Five children ran; the second batch of five is refused, so five child model calls at most
    const kids = eventsOf(home).filter((e) => e.type === 'run.finished' && e.payload?.children);
    assert.equal(kids.length, 1); // the refused batch records nothing: no child was started
    const outs = r.events.filter((e) => e.type === 'tool.result').map((e) => String((e.payload as any).text)).join('\n');
    assert.match(outs, /超过上限 8/);
  } finally { await s.close(); }
});

test('delegation events point at the parent run and are written before children finish', async () => {
  const { s, home } = await setup([
    callDelegate({ tasks: ['a'] }),
    fauxAssistantMessage([fauxText('child')]),
    fauxAssistantMessage([fauxText('done')]),
  ]);
  try {
    const r = await s.ask('go');
    const ev = eventsOf(home);
    const parentRun = ev.find((e) => e.type === 'run.started' && e.payload?.via === 'session')?.run_id;
    const delegation = ev.filter((e) => e.payload?.parent_run_id);
    assert.equal(delegation.length, 2);
    assert.equal(delegation[0]!.payload.parent_run_id, parentRun);
    assert.equal(delegation[0]!.type, 'run.started');
    assert.ok(delegation[0]!.seq < delegation[1]!.seq);
    // Parent and child usage are separate ledgers: the parent's no longer sums the child's tokens
    const parentUsage = (r.events.find((e) => e.type === 'run.finished')?.payload as any).usage;
    const childUsage = delegation[1]!.payload.children[0].usage;
    assert.equal(typeof parentUsage.output, 'number');
    assert.ok(childUsage.output > 0, 'child usage must be recorded');
    // The parent wrote one short answer; a summed ledger would also carry the child's tokens
    assert.ok(parentUsage.output < 40, `parent ledger should only count its own turns, got ${parentUsage.output}`);
  } finally { await s.close(); }
});

test('a cancelled parent turn stops its child instead of waiting for it', async () => {
  const { s, faux } = await setup([callDelegate({ task: 'slow child' })]);
  let childSignal: AbortSignal | undefined;
  let entered!: () => void;
  const start = new Promise<void>((r) => { entered = r; });
  // Like a real provider, the child request respects its abort signal
  const childThatStopsWhenAborted = async (_ctx: any, opts: any) => {
    childSignal = opts?.signal;
    entered();
    if (childSignal?.aborted) return fauxAssistantMessage([fauxText('')], { stopReason: 'aborted' });
    await new Promise<void>((resolve) => childSignal?.addEventListener('abort', () => resolve(), { once: true }));
    return fauxAssistantMessage([fauxText('')], { stopReason: 'aborted' });
  };
  faux.setResponses([callDelegate({ task: 'slow child' }), childThatStopsWhenAborted]);
  const ctl = new AbortController();
  const pending = s.ask('go', { signal: ctl.signal }).then((r) => r.status).catch((e) => `threw: ${e.message}`);
  try {
    await start;
    ctl.abort();
    const settled = await Promise.race([pending, new Promise((r) => setTimeout(() => r('still waiting'), 3000))]);
    assert.notEqual(settled, 'still waiting');
    assert.equal(settled, 'aborted');
    assert.equal(childSignal?.aborted, true);
  } finally {
    await s.close();
  }
});

test('a parent timeout tells its child timeout instead of cancellation', async () => {
  const { s, faux } = await setup([callDelegate({ task: 'slow child' })]);
  let childSignal: AbortSignal | undefined;
  let entered!: () => void;
  const start = new Promise<void>((r) => { entered = r; });
  const childThatStopsWhenAborted = async (_ctx: any, opts: any) => {
    childSignal = opts?.signal;
    entered();
    if (childSignal?.aborted) return fauxAssistantMessage([fauxText('')], { stopReason: 'aborted' });
    await new Promise<void>((resolve) => childSignal?.addEventListener('abort', () => resolve(), { once: true }));
    return fauxAssistantMessage([fauxText('')], { stopReason: 'aborted' });
  };
  faux.setResponses([callDelegate({ task: 'slow child' }), childThatStopsWhenAborted]);
  const pending = s.ask('go', { timeoutMs: 500 });
  try {
    await Promise.race([start, new Promise<void>((r) => setTimeout(r, 2000))]);
    const result = await pending;
    assert.equal(result.status, 'timeout');
    assert.equal(childSignal?.aborted, true, 'the child was stopped by the parent timeout');
    const terminal = result.events
      .filter((e) => e.type === 'task.progress')
      .map((e) => e.payload as any)
      .find((p) => p.terminal !== undefined);
    assert.equal(terminal?.phase, 'timeout', `expected timeout progress, got ${JSON.stringify(terminal)}`);
    assert.equal(terminal?.terminal, 'timeout', 'parent timeout must not be reported as aborted');
  } finally {
    await s.close();
  }
});

test('the running child cannot use write, shell or nested delegate tools', async () => {
  const names = ['write', 'edit', 'bash', 'delegate'];
  const { s, faux } = await setup([
    callDelegate({ task: 'inspect' }),
    fauxAssistantMessage(names.map((name) => fauxToolCall(name, {}, { id: `blocked-${name}` })), { stopReason: 'toolUse' }),
    (ctx: any) => {
      const results = ctx.messages.filter((m: any) => m.role === 'toolResult');
      assert.deepEqual(results.map((m: any) => m.toolName).sort(), [...names].sort());
      for (const r of results) assert.match(JSON.stringify(r.content), /is not available/);
      return fauxAssistantMessage('child checked');
    },
    fauxAssistantMessage('parent done'),
  ]);
  try {
    const result = await s.ask('go');
    assert.equal(result.answer, 'parent done');
    assert.match(String((result.events.find((e) => e.type === 'tool.result')?.payload as any)?.text), /child checked/);
    assert.equal(faux.state.callCount, 4);
  } finally { await s.close(); }
});

test('two parent rounds record their own usage while stats remain cumulative', async () => {
  const { s } = await setup([fauxAssistantMessage('x'.repeat(80)), fauxAssistantMessage('done')]);
  try {
    const first = await s.ask('first');
    const second = await s.ask('second');
    assert.equal((first.events.find((e) => e.type === 'run.finished')?.payload as any).usage.output, 20);
    assert.equal((second.events.find((e) => e.type === 'run.finished')?.payload as any).usage.output, 1);
    assert.equal((await s.stats()).output, 21);
  } finally { await s.close(); }
});

test('delegate attribution is persisted separately and never appears as an ordinary session', async () => {
  const { s, home } = await setup([
    callDelegate({ tasks: ['a', 'b'] }),
    fauxAssistantMessage([fauxText('X')]),
    fauxAssistantMessage([fauxText('Y')]),
    fauxAssistantMessage([fauxText('done')]),
  ]);
  try {
    await s.ask('go');
    const delegates = readDelegates(home);
    assert.equal(delegates.length, 2, `one attribution per child, got ${JSON.stringify(delegates)}`);
    for (const d of delegates) {
      assert.equal(d.parentSessionId, s.id);
      assert.equal(typeof d.parentConvId, 'number');
      assert.notEqual(d.childConvId, d.parentConvId);
    }
    assert.equal(new Set(delegates.map((d) => d.childConvId)).size, 2);
    // The child conversation ids match the ones reported back to the parent.
    const kids = eventsOf(home).filter((e) => e.type === 'run.finished' && e.payload?.children)
      .flatMap((e) => e.payload.children);
    assert.deepEqual(delegates.map((d) => d.childConvId).sort(), kids.map((k: any) => Number(k.conversation_id)).sort());
    assert.deepEqual(listSessions(home), [s.id], 'children must not pollute the ordinary session list');
  } finally { await s.close(); }
});

test('a delegate call whose parent conversation cannot be resolved is blocked before reserving, never attributed to the open session', async () => {
  const { s, models } = await setup([]);
  try {
    let committed = 0;
    const fakeApi: any = {
      conversationId: 999999, callId: 'd-unknown', taskId: 1,
      commit: async () => { committed++; throw new Error('must not reserve'); },
    };
    const rt = { models, cwd: tmpdir(), resolveTier: () => ({ provider: 'faux', modelId: 'fixture' }) };
    const out = await s.delegate([{ task: 'x' }], rt as any, undefined, fakeApi);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.status, 'failed');
    assert.match(out[0]!.error ?? '', /无法确定父运行的归属/);
    assert.equal(committed, 0, 'unknown parent must not create or charge a slot');
  } finally { await s.close(); }
});

test('the delegate cancellation signal is only the matching parent turn signal', () => {
  const ctl = new AbortController();
  const base = { parentSessionId: 'a', parentRunId: 'r-parent', currentSessionId: 'a', currentRunId: 'r-parent', currentAbort: ctl.signal };
  assert.equal(delegateAbortForParent(base), ctl.signal, 'same session and same parent run keeps the turn signal');
  assert.equal(delegateAbortForParent({ ...base, currentSessionId: 'b' }), undefined, 'a cross-session replay gets no signal from the opening session');
  assert.equal(delegateAbortForParent({ ...base, currentRunId: 'r-other' }), undefined, 'a different in-flight turn gets no signal');
  assert.equal(delegateAbortForParent({ ...base, currentRunId: undefined }), undefined, 'between turns there is no signal to borrow');
  assert.equal(delegateAbortForParent({ ...base, parentRunId: '' }), undefined, 'an unknown parent run gets no signal');
});

test('failed children retain usage from completed requests', async () => {
  const { s, home } = await setup([
    callDelegate({ task: 'inspect' }),
    fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'child provider down' }),
    fauxAssistantMessage('parent done'),
  ]);
  try {
    assert.equal((await s.ask('go')).answer, 'parent done');
    const child = eventsOf(home).find((e) => e.type === 'run.finished' && e.payload.children).payload.children[0];
    assert.equal(child.status, 'failed');
    assert.ok(child.usage.output > 0);
    assert.equal(typeof child.cost, 'number');
  } finally { await s.close(); }
});
