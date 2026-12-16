/**
 * 0285 real-problem fixes (offline, faux provider, real durable + SQLite):
 * foreground and background child answers that are empty, whitespace-only or
 * length-truncated fail with evidence instead of counting as complete (and
 * never fall back to an older answer); legacy role routing follows the
 * profile role model/thinking with explicit overrides first and a safe tier
 * fallback; Goal audit separates not-started parameter rejections from real
 * execution failures and only a verified same-id correction recovers.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import {
  createDelegateTool, planDelegateRequests, resolveDelegateRoute, runBoundDelegateSlot, runDelegate,
  type DelegateRuntime,
} from '../../src/harness/delegate.ts';
import { assistantAnswerProblem } from '../../src/harness/background.ts';
import { auditGoalDelegation, emptyGoalState, goalPrompt, type GoalDocState } from '../../src/harness/goal.ts';
import type { Profile } from '../../src/harness/profile.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1,
  id: 'answer-0285-test',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  models: {
    muse: { provider: 'faux', model: 'muse-model', thinking: 'medium' },
    plain: { provider: 'faux', model: 'plain-model', thinking: 'off' },
  },
  roles: {
    scout: { model: 'weak', thinking: 'low', prompt: '先定位事实，再给最短结论。' },
    reviewer: { model: 'strong', thinking: 'high' },
    designer: { model: 'muse', thinking: 'medium' },
  },
};

function testModels() {
  const faux = fauxProvider({ models: [
    { id: 'weak-model', reasoning: true },
    { id: 'strong-model', reasoning: true },
    { id: 'muse-model', reasoning: true },
    { id: 'plain-model', reasoning: false },
  ] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

function testRuntime(models: ReturnType<typeof testModels>['models'], cwd: string, p: Profile = profile): DelegateRuntime {
  return {
    models,
    cwd,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req) => resolveDelegateRoute(req, { profile: p, models }),
  };
}

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

// ---------------------------------------------------------------------------
// Answer rejection helper (pure)
// ---------------------------------------------------------------------------

test('assistantAnswerProblem rejects empty, whitespace and length-truncated answers with evidence', () => {
  assert.equal(assistantAnswerProblem(undefined, ''), '缺少答案记录');
  assert.match(assistantAnswerProblem({ stopReason: 'stop', content: [] }, '') ?? '', /为空或仅空白/);
  assert.match(assistantAnswerProblem({ stopReason: 'stop', content: [] }, '  \n\t ') ?? '', /为空或仅空白/);
  const truncated = assistantAnswerProblem({ stopReason: 'length' }, 'PARTIAL_0285_EVIDENCE');
  assert.match(truncated ?? '', /stopReason=length/);
  assert.match(truncated ?? '', /PARTIAL_0285_EVIDENCE/, 'truncated excerpt stays as failure evidence');
  assert.match(assistantAnswerProblem({ stopReason: 'length' }, '   ') ?? '', /stopReason=length/);
  assert.match(assistantAnswerProblem({ stopReason: 'error', errorMessage: 'provider down 0285' }, '') ?? '', /provider down 0285/);
  assert.equal(assistantAnswerProblem({ stopReason: 'stop' }, 'a real answer'), undefined);
  assert.equal(assistantAnswerProblem({ stopReason: 'toolUse' }, 'a real answer'), undefined);
});

// ---------------------------------------------------------------------------
// Foreground: direct path (runDelegate) and durable path (runBoundDelegateSlot)
// ---------------------------------------------------------------------------

function mockChildHarness(last: any, settled: any = { status: 'done', answer: 5 }) {
  const entry = { model: [{ ...last, provider: 'faux', model: 'weak-model', usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } } }] };
  const conv = {
    id: 42,
    async submit() { return { wait: async () => settled }; },
    async abort() {},
    async commit(fn: any) { return fn({ entry: async () => entry }); },
  };
  return {
    async createConversation() { return conv; },
    async conversation() { return conv; },
    async commit(fn: any) { return fn({ submissionByRequest: async () => ({ id: 7 }) }); },
    async submission() { return { wait: async () => settled }; },
    async snapshot() { return undefined; },
  };
}

const mockRt = () => {
  const models = createModels();
  return { models, cwd: tmpdir(), resolveTier: () => ({ provider: 'faux', modelId: 'weak-model', thinking: 'low' }) } as any;
};

test('direct foreground path rejects whitespace and length-truncated answers as failures', async () => {
  const rt = mockRt();
  const blank = await runDelegate({ task: 'probe blank' }, rt, {
    harness: mockChildHarness({ stopReason: 'stop', content: [{ type: 'text', text: '   \n  ' }] }),
  });
  assert.equal(blank.status, 'failed');
  assert.equal(blank.terminal, 'failed');
  assert.equal(blank.text, '');
  assert.match(blank.error ?? '', /回答未计为完成/);
  assert.match(blank.error ?? '', /为空或仅空白/);
  assert.equal(blank.conversation_id, '42', 'failure keeps the child conversation evidence');

  const truncated = await runDelegate({ task: 'probe length' }, rt, {
    harness: mockChildHarness({ stopReason: 'length', content: [{ type: 'text', text: 'PARTIAL_0285_DIRECT' }] }),
  });
  assert.equal(truncated.status, 'failed');
  assert.match(truncated.error ?? '', /stopReason=length/);
  assert.match(truncated.error ?? '', /PARTIAL_0285_DIRECT/);

  const ok = await runDelegate({ task: 'probe ok' }, rt, {
    harness: mockChildHarness({ stopReason: 'stop', content: [{ type: 'text', text: 'REAL_0285' }] }),
  });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.text, 'REAL_0285');
});

test('durable foreground path rejects whitespace and length-truncated answers as failures', async () => {
  const rt = mockRt();
  const planned = planDelegateRequests([{ task: 'probe' }], rt);
  const plan: any = { ...planned.plans[0], slotKey: 'delegate:parent:0285:0:test' };
  const blank = await runBoundDelegateSlot({
    harness: mockChildHarness({ stopReason: 'stop', content: [{ type: 'text', text: ' ' }] }),
    rt, plan, slotKey: plan.slotKey, childConversationId: 42,
    parent: { sessionId: 'parent-1', conversationId: 7 }, context: {} as any,
  });
  assert.equal(blank.status, 'failed');
  assert.match(blank.error ?? '', /为空或仅空白/);

  const truncated = await runBoundDelegateSlot({
    harness: mockChildHarness({ stopReason: 'length', content: [{ type: 'text', text: 'PARTIAL_0285_BOUND' }] }),
    rt, plan, slotKey: plan.slotKey, childConversationId: 42,
    parent: { sessionId: 'parent-1', conversationId: 7 }, context: {} as any,
  });
  assert.equal(truncated.status, 'failed');
  assert.match(truncated.error ?? '', /stopReason=length/);
  assert.match(truncated.error ?? '', /PARTIAL_0285_BOUND/);
});

// ---------------------------------------------------------------------------
// Legacy role routing: profile role model/thinking, explicit override first,
// missing config keeps the safe tier fallback.
// ---------------------------------------------------------------------------

test('legacy role routing follows profile roles, explicit strong tier wins, missing config falls back to tier', () => {
  const { models } = testModels();
  const rt = testRuntime(models, tmpdir());

  // Role with a profile default routes to the role model/thinking.
  const reviewer = planDelegateRequests([{ task: 'legacy review', role: 'reviewer' }], rt);
  assert.deepEqual(reviewer.errors, []);
  assert.equal(reviewer.plans[0]!.ref?.modelId, 'strong-model');
  assert.equal(reviewer.plans[0]!.ref?.thinking, 'high');
  assert.equal(reviewer.plans[0]!.tier, 'strong', 'tier label follows the actual role route');
  assert.equal(reviewer.plans[0]!.ref?.modelName, 'strong');

  const designer = planDelegateRequests([{ task: 'legacy design', role: 'designer' }], rt);
  assert.equal(designer.plans[0]!.ref?.modelId, 'muse-model');
  assert.equal(designer.plans[0]!.ref?.thinking, 'medium');

  // Explicit strong tier is an explicit override: it keeps winning over the role default.
  const explicitStrong = planDelegateRequests([{ task: 'legacy scout strong', role: 'scout', tier: 'strong' }], rt);
  assert.equal(explicitStrong.plans[0]!.ref?.modelId, 'strong-model');
  assert.equal(explicitStrong.plans[0]!.tier, 'strong');

  // Builtin role without a profile default: safe fallback to the legacy tier route.
  const builtinFallback = planDelegateRequests([{ task: 'legacy test role', role: 'test' }], rt);
  assert.deepEqual(builtinFallback.errors, []);
  assert.equal(builtinFallback.plans[0]!.ref?.modelId, 'weak-model');
  assert.equal(builtinFallback.plans[0]!.tier, 'weak');

  // Unknown role: safe fallback, not a rejection (old behavior preserved).
  const unknownFallback = planDelegateRequests([{ task: 'legacy ghost', role: 'ghost' }], rt);
  assert.deepEqual(unknownFallback.errors, []);
  assert.equal(unknownFallback.plans[0]!.ref?.modelId, 'weak-model');

  // No route resolution at all (older runtimes): safe fallback to tier.
  const noRouteRt = { models, cwd: tmpdir(), resolveTier: rt.resolveTier } as any;
  const noRoute = planDelegateRequests([{ task: 'legacy reviewer', role: 'reviewer' }], noRouteRt);
  assert.deepEqual(noRoute.errors, []);
  assert.equal(noRoute.plans[0]!.ref?.modelId, 'weak-model');

  // No role at all: unchanged legacy tier routing.
  const plain = planDelegateRequests([{ task: 'legacy plain' }], rt);
  assert.equal(plain.plans[0]!.ref?.modelId, 'weak-model');
  assert.equal(plain.plans[0]!.tier, 'weak');
});

// ---------------------------------------------------------------------------
// Goal audit: not-started parameter rejection vs real execution failure.
// ---------------------------------------------------------------------------

const delegateCall = (callId: string, tasks: unknown[]) => ({
  type: 'tool.called',
  payload: { name: 'delegate', call_id: callId, args: JSON.stringify({ tasks }) },
});
const delegateResult = (callId: string, text: string, isError = false) => ({
  type: 'tool.result',
  payload: { name: 'delegate', call_id: callId, is_error: isError, text },
});
const terminal = (callId: string, id: string, index: number, phase = 'ok') => ({
  type: 'task.progress',
  payload: { kind: 'task', id, index, callId, phase, terminal: phase },
});

test('Goal audit: a not-started parameter rejection is not an execution failure', () => {
  const rejected = auditGoalDelegation([
    delegateCall('d1', [{ id: 'search', task: 's', role: 'ghost' }]),
    delegateResult('d1', '未知角色：ghost', true),
  ]);
  assert.equal(rejected.failed, false, 'nothing executed, so no delegate failure');
  assert.deepEqual(rejected.rejectedIds, ['search']);
  assert.equal(rejected.unverified, true, 'an uncorrected rejection still blocks the goal, but as unverified');
  assert.equal(rejected.unresolved, false);
  assert.equal(rejected.addDelegates, 1);

  // All-blank tasks executed nothing and carry no stable id: neither fail nor block.
  const blank = auditGoalDelegation([
    delegateCall('d1', ['', '   ']),
    delegateResult('d1', '用法：task 或 tasks 至少给一个', true),
  ]);
  assert.equal(blank.failed, false);
  assert.equal(blank.unverified, false);
  assert.deepEqual(blank.rejectedIds, []);
  assert.equal(blank.addDelegates, 0);
});

test('Goal audit: only a verified same-id complete correction recovers a rejection', () => {
  const corrected = auditGoalDelegation([
    delegateCall('d1', [{ id: 'search', task: 's', role: 'ghost' }]),
    delegateResult('d1', '未知角色：ghost', true),
    delegateCall('d2', [{ id: 'search', task: 's', role: 'scout' }]),
    delegateResult('d2', '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done'),
    terminal('d2', 'search', 0),
  ]);
  assert.equal(corrected.failed, false);
  assert.equal(corrected.unverified, false, 'same stable id corrected and completely succeeded: recovered');
  assert.deepEqual(corrected.rejectedIds, []);
  assert.deepEqual(corrected.completedIds, ['search']);

  // A different id's success must not clear the rejected id.
  const otherId = auditGoalDelegation([
    delegateCall('d1', [{ id: 'search', task: 's', role: 'ghost' }]),
    delegateResult('d1', '未知角色：ghost', true),
    delegateCall('d2', [{ id: 'review', task: 'r', role: 'reviewer' }]),
    delegateResult('d2', '#1 完成 · id=review · role=reviewer · weak · m · thinking=high · 终态=ok\nreview done'),
    terminal('d2', 'review', 0),
  ]);
  assert.deepEqual(otherId.rejectedIds, ['search'], 'another task success must not cover the uncorrected rejection');
  assert.equal(otherId.unverified, true);
  assert.equal(otherId.failed, false);

  // A partial correction (sibling id missing) is not a complete success.
  const partial = auditGoalDelegation([
    delegateCall('d1', [{ id: 'search', task: 's', role: 'ghost' }]),
    delegateResult('d1', '未知角色：ghost', true),
    delegateCall('d2', [
      { id: 'search', task: 's', role: 'scout' },
      { id: 'review', task: 'r', role: 'reviewer' },
    ]),
    delegateResult('d2', '', false),
    terminal('d2', 'search', 0),
  ]);
  assert.deepEqual(partial.rejectedIds, ['search'], 'partial correction must not recover the rejection');
  assert.equal(partial.unverified, true);
});

test('Goal audit: a real execution failure is never covered by another success', () => {
  const failed = auditGoalDelegation([
    delegateCall('d1', [
      { id: 'search', task: 's', role: 'scout' },
      { id: 'review', task: 'r', role: 'reviewer' },
    ]),
    delegateResult('d1', '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done\n\n#2 失败 · id=review · role=reviewer · weak · m · thinking=high · 终态=failed\n失败原因：child provider down'),
    terminal('d1', 'search', 0),
    terminal('d1', 'review', 1, 'failed'),
  ]);
  assert.equal(failed.failed, true, 'executed failure blocks as delegate-failed');
  assert.deepEqual(failed.failedIds, ['review']);
  assert.deepEqual(failed.completedIds, ['search'], 'the sibling success is still recorded');
  assert.deepEqual(failed.rejectedIds, []);

  // Even a later same-round success for another id cannot erase the executed failure.
  const covered = auditGoalDelegation([
    delegateCall('d1', [{ id: 'review', task: 'r', role: 'reviewer' }]),
    delegateResult('d1', '#1 失败 · id=review · role=reviewer · weak · m · thinking=high · 终态=failed\n失败原因：child provider down'),
    terminal('d1', 'review', 0, 'failed'),
    delegateCall('d2', [{ id: 'search', task: 's', role: 'scout' }]),
    delegateResult('d2', '#1 完成 · id=search · role=scout · weak · m · thinking=low · 终态=ok\nsearch done'),
    terminal('d2', 'search', 0),
  ]);
  assert.equal(covered.failed, true, 'a different id success must not cover a real failure');
  assert.deepEqual(covered.failedIds, ['review']);
});

// ---------------------------------------------------------------------------
// Independent review guidance: explicit requirement delegates for real,
// ordinary tasks make no extra call.
// ---------------------------------------------------------------------------

test('goal prompt and delegate tool guide real read-only independent review delegation', () => {
  const goal: GoalDocState = { ...emptyGoalState(), objective: '修好并独立评审', files: [], cwd: '/tmp' };
  const prompt = goalPrompt(goal, [], true);
  assert.match(prompt, /明确要求独立评审/);
  assert.match(prompt, /delegate/);
  assert.match(prompt, /只读子任务/);
  assert.match(prompt, /不要额外委派评审/);
  assert.match(prompt, /不要由主会话自评代替/);

  const tool: any = createDelegateTool({ runtime: () => undefined });
  assert.match(String(tool.description), /明确要求独立评审/);
  assert.match(String(tool.description), /reviewer 只读子任务/);
  assert.match(String(tool.description), /普通任务不要额外委派评审/);
});

// ---------------------------------------------------------------------------
// Full-session foreground: child empty/length answers fail in the tool result.
// ---------------------------------------------------------------------------

async function foregroundSetup(script: any[]) {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-0285-'));
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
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
  return { s, faux };
}

const callDelegate = (args: any, id = 'd1') =>
  fauxAssistantMessage([fauxToolCall('delegate', args, { id })], { stopReason: 'toolUse' });

test('foreground durable path: whitespace-only child answer fails with evidence, not (empty answer) success', { timeout: 30_000 }, async () => {
  const { s, faux } = await foregroundSetup([
    callDelegate({ task: 'probe whitespace child' }),
    fauxAssistantMessage([fauxText('   \n  ')], { stopReason: 'stop' }),
    fauxAssistantMessage([fauxText('parent saw failure')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'parent saw failure');
    assert.equal(faux.state.callCount, 3);
    const out = String((r.events.find((e) => e.type === 'tool.result')?.payload as any)?.text ?? '');
    assert.match(out, /失败/);
    assert.match(out, /为空或仅空白/);
    assert.ok(!out.includes('(空回答)'), 'empty answer must not be presented as a completed result');
    assert.ok(!/#1 完成/.test(out), 'whitespace child must not be reported complete');
  } finally { await s.close(); }
});

test('foreground durable path: length-truncated child answer fails with stopReason evidence', { timeout: 30_000 }, async () => {
  const { s, faux } = await foregroundSetup([
    callDelegate({ task: 'probe truncated child' }),
    fauxAssistantMessage([fauxText('PARTIAL_0285_FOREGROUND')], { stopReason: 'length' }),
    fauxAssistantMessage([fauxText('parent saw truncation')]),
  ]);
  try {
    const r = await s.ask('go');
    assert.equal(r.status, 'ok');
    assert.equal(r.answer, 'parent saw truncation');
    assert.equal(faux.state.callCount, 3);
    const out = String((r.events.find((e) => e.type === 'tool.result')?.payload as any)?.text ?? '');
    assert.match(out, /失败/);
    assert.match(out, /stopReason=length/);
    assert.match(out, /PARTIAL_0285_FOREGROUND/, 'truncated excerpt kept as failure evidence');
    assert.ok(!/#1 完成/.test(out), 'truncated child must not be reported complete');
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------
// Background finalize: primary empty/length answers fail; guided length
// answers fail instead of binding the old primary answer.
// ---------------------------------------------------------------------------

function bgSetup(home = mkdtempSync(join(tmpdir(), 'myos-0285-bg-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-0285-bg-cwd-'));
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

async function openBg(home: string, cwd: string, fx: ReturnType<typeof bgSetup>): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home, cwd, models: fx.models, model: fx.model,
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt: fx.rt }) },
  });
  session = s;
  return s;
}

async function waitForJob(session: HarnessSession, predicate: (job: any) => boolean, label: string): Promise<any> {
  let last: any[] = [];
  for (let i = 0; i < 300; i++) {
    last = await session.backgroundDelegates();
    const hit = last.find(predicate);
    if (hit) return hit;
    await sleep(25);
  }
  throw new Error(`job did not satisfy ${label}: ${JSON.stringify(last.map((j) => ({ status: j.status, error: j.error, resultText: j.resultText })))}`);
}

async function runBackgroundChild(fx: ReturnType<typeof bgSetup>, childAnswer: () => any, mainMarker: string, childMarker: string) {
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes(childMarker)) return childAnswer();
    if (lastUser.includes(mainMarker)) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'probe', task: childMarker, role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText(`${mainMarker}_STARTED`)]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openBg(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask(mainMarker);
    assert.equal(r.answer, `${mainMarker}_STARTED`);
    return await waitForJob(s, (j) => j.status === 'failed' || j.status === 'ok', 'background job terminal');
  } finally {
    await s.close().catch(() => {});
  }
}

test('background finalize rejects a whitespace-only primary answer as failed, keeping no result text', { timeout: 40_000 }, async () => {
  const fx = bgSetup();
  const done = await runBackgroundChild(
    fx,
    () => fauxAssistantMessage([fauxText('   ')], { stopReason: 'stop' }),
    'BG0285_MAIN_WS',
    'BG0285_CHILD_WS',
  );
  assert.equal(done.status, 'failed', JSON.stringify(done));
  assert.match(done.error ?? '', /回答未计为完成/);
  assert.match(done.error ?? '', /为空或仅空白/);
  assert.ok(!done.resultText, 'rejected answer must not become the result text');
  assert.match(done.notice ?? '', /失败/);
});

test('background finalize rejects a length-truncated primary answer as failed with evidence', { timeout: 40_000 }, async () => {
  const fx = bgSetup();
  const done = await runBackgroundChild(
    fx,
    () => fauxAssistantMessage([fauxText('PARTIAL_0285_BG')], { stopReason: 'length' }),
    'BG0285_MAIN_LEN',
    'BG0285_CHILD_LEN',
  );
  assert.equal(done.status, 'failed', JSON.stringify(done));
  assert.match(done.error ?? '', /stopReason=length/);
  assert.match(done.error ?? '', /PARTIAL_0285_BG/);
  assert.ok(!done.resultText || !done.resultText.includes('PARTIAL_0285_BG') || done.status === 'failed');
  assert.notEqual(done.resultText, 'PARTIAL_0285_BG', 'truncated text must not be the success result');
});

test('background finalize rejects a length-truncated guided answer instead of binding the old primary answer', { timeout: 40_000 }, async () => {
  const fx = bgSetup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let primaryCalls = 0;
  let followUpCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    const allText = msgs.map(messageText).join('\n');
    if (lastUser.includes('BG0285_GUIDE_CHILD') || allText.includes('BG0285_GUIDE_DIRECTIVE')) {
      if (allText.includes('BG0285_OLD_ANSWER')) {
        followUpCalls += 1;
        return fauxAssistantMessage([fauxText('BG0285_GUIDE_PARTIAL')], { stopReason: 'length' });
      }
      primaryCalls += 1;
      await gate;
      return fauxAssistantMessage([fauxText('BG0285_OLD_ANSWER')]);
    }
    if (lastUser.includes('BG0285_GUIDE_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'guideprobe', task: 'BG0285_GUIDE_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('BG0285_GUIDE_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 20 }, () => handler));
  const s = await openBg(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('BG0285_GUIDE_MAIN');
    assert.equal(r.answer, 'BG0285_GUIDE_STARTED');
    for (let i = 0; i < 200 && primaryCalls < 1; i++) await sleep(20);
    assert.ok(primaryCalls >= 1, 'child primary request started');
    const running = (await s.backgroundDelegates())[0]!;
    assert.equal(running.status, 'running');
    const guided = await s.backgroundGuide(running.jobId, 'BG0285_GUIDE_DIRECTIVE');
    assert.equal(guided.ok, true, guided.text);
    release();
    const done = await waitForJob(s, (j) => j.status === 'failed' || j.status === 'ok', 'guided job terminal');
    assert.equal(done.status, 'failed', `truncated guided answer must not report ok: ${JSON.stringify(done)}`);
    assert.match(done.error ?? '', /引导 #\d+ 的子运行未完成/);
    assert.match(done.error ?? '', /stopReason=length/);
    assert.match(done.error ?? '', /BG0285_GUIDE_PARTIAL/);
    assert.notEqual(done.resultText, 'BG0285_OLD_ANSWER', 'old primary answer must not become the result');
    assert.ok(Number(done.resultRef?.answerEntryId) > 0, 'failed guided run keeps its own answer entry as the failure reference, not the old primary answer');
    assert.equal(followUpCalls, 1, 'guide follow-up ran exactly once');
  } finally {
    release();
    await s.close().catch(() => {});
  }
});
