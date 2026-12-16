/**
 * Goal phase A (offline, faux provider, real durable + SQLite):
 * explicit goal parsing and stop criteria, host-driven continuation without
 * auto-onYield, pause/resume inheritance, delegate safety, and Ctrl-C/timeout
 * re-checks before a turn is admitted. No network or paid model calls.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { delegateRunIdFor } from '../../src/harness/delegate.ts';
import {
  GOAL_BLOCKED_MARKER, GOAL_REVIEW_MARKER, addTerminalBackgroundCostsToGoal, auditGoalDelegation, decideGoalRound,
  emptyGoalState, goalEvidence, goalParentCostUsd, goalPrompt, goalStatusText, parseGoalCommand, runGoalLoop,
  type GoalDocState, type GoalRoundTicket,
} from '../../src/harness/goal.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

function goalInit(overrides: Partial<GoalDocState> = {}): GoalDocState {
  return {
    ...emptyGoalState(),
    state: 'running',
    objective: '完成目标',
    files: [],
    cwd: '/tmp',
    minutes: 5,
    rounds: 3,
    round: 0,
    until: Date.now() + 5 * 60_000,
    startedAt: Date.now(),
    prior: '[]',
    ...overrides,
  };
}

function driveGoal(session: HarnessSession, notices: string[], askOverride?: (prompt: string, display: string, opts: { runId: string; goalRound: true }) => Promise<any>) {
  return runGoalLoop({
    goalNextRound: () => session.goalNextRound(),
    goalAfterRound: (ticket, outcome) => session.goalAfterRound(ticket, outcome),
    goalAbortRound: (ticket, reason) => session.goalAbortRound(ticket, reason),
  }, async (prompt, display, opts) => {
    if (askOverride) return askOverride(prompt, display, opts);
    const r = await session.ask(prompt, { runId: opts.runId, goalRoundId: opts.runId, displayText: display });
    return { ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage };
  }, (line) => notices.push(line));
}

test('/goal parser: limits, files, resume options and invalid forms', () => {
  assert.deepEqual(parseGoalCommand(''), { kind: 'status' });
  assert.deepEqual(parseGoalCommand('status'), { kind: 'status' });
  assert.deepEqual(parseGoalCommand('pause'), { kind: 'pause' });
  assert.deepEqual(parseGoalCommand('clear'), { kind: 'clear' });
  assert.deepEqual(parseGoalCommand('resume'), { kind: 'resume' });
  assert.deepEqual(parseGoalCommand('resume --minutes 9'), { kind: 'resume', minutes: 9 });
  assert.deepEqual(parseGoalCommand('resume --minutes 9 --rounds 4'), { kind: 'resume', minutes: 9, rounds: 4 });
  assert.deepEqual(parseGoalCommand('写测试'), {
    kind: 'start', objective: '写测试', minutes: 60, rounds: 10, files: [],
  });
  assert.deepEqual(parseGoalCommand('--minutes 7 --rounds 2 写出 a.txt :: src/a.ts, test/a.test.ts'), {
    kind: 'start', objective: '写出 a.txt', minutes: 7, rounds: 2, files: ['src/a.ts', 'test/a.test.ts'],
  });
  for (const bad of [
    '--minutes 0 x', '--minutes 121 x', '--rounds 0 x', '--rounds 21 x',
    '--minutes 5 --minutes 6 x', '/ x :: /etc/passwd', 'x :: ../a', 'x :: a.txt,', 'x ::',
    'resume --minutes nope', 'resume extra', 'resume --minutes 0',
  ]) {
    assert.equal(parseGoalCommand(bad).kind, 'error', `must reject ${bad}`);
  }
});

test('stop criteria: plan-only continues, stale twice stops, observable files stop for review, markers and limits stop', () => {
  const base = goalInit({ files: ['a.txt'], base: [''], prior: JSON.stringify(['']) });
  const plan = decideGoalRound({
    goal: base, now: base.until - 1000, status: 'ok', answer: '计划：下一步写文件',
    nowHashes: [''], changed: false, delegate: auditGoalDelegation([]),
  });
  assert.equal(plan.action, 'continue');
  assert.equal(plan.round, 1);
  assert.equal(plan.stale, 1);
  assert.deepEqual(plan.pendingFiles, ['a.txt']);

  const unchanged = decideGoalRound({
    goal: { ...base, round: 1, stale: 1, prior: JSON.stringify(['']) }, now: base.until - 1000,
    status: 'ok', answer: '还是计划', nowHashes: [''], changed: false, delegate: auditGoalDelegation([]),
  });
  assert.equal(unchanged.action, 'stop');
  assert.equal(unchanged.state, 'limit');
  assert.equal(unchanged.reason, 'stalled', 'two rounds without new evidence stop instead of repeating');

  const changed = decideGoalRound({
    goal: base, now: base.until - 1000, status: 'ok', answer: '写完', nowHashes: ['hash-a'],
    changed: false, delegate: auditGoalDelegation([]),
  });
  assert.equal(changed.action, 'stop');
  assert.equal(changed.state, 'files-ready-review', 'actual file changes stop for human review, not model claims');

  const blocked = decideGoalRound({
    goal: goalInit(), now: Date.now(), status: 'ok', answer: `无法继续 ${GOAL_BLOCKED_MARKER}`,
    nowHashes: [], changed: false, delegate: auditGoalDelegation([]),
  });
  assert.equal(blocked.state, 'blocked');

  const review = decideGoalRound({
    goal: goalInit(), now: Date.now(), status: 'ok', answer: GOAL_REVIEW_MARKER,
    nowHashes: [], changed: false, delegate: auditGoalDelegation([]),
  });
  assert.equal(review.state, 'review');

  const timeout = decideGoalRound({
    goal: goalInit(), now: Date.now() + 10 * 60_000, status: 'ok', answer: 'x',
    nowHashes: [], changed: false, delegate: auditGoalDelegation([]),
  });
  assert.equal(timeout.state, 'timeout');
  assert.equal(timeout.reason, 'deadline');

  const rounds = decideGoalRound({
    goal: goalInit({ files: ['a', 'b'], base: ['old', 'old'], round: 1, rounds: 1 }), now: Date.now(),
    status: 'ok', answer: '部分完成', nowHashes: ['new', 'old'], changed: false, delegate: auditGoalDelegation([]),
  });
  assert.equal(rounds.state, 'limit');
  assert.equal(rounds.reason, 'rounds');

  for (const status of ['aborted', 'timeout', 'failed']) {
    const d = decideGoalRound({
      goal: goalInit(), now: Date.now(), status, answer: '', nowHashes: [], changed: false, delegate: auditGoalDelegation([]),
    });
    assert.equal(d.action, 'stop');
    assert.equal(d.state, status === 'aborted' ? 'interrupted' : status);
  }
});

test('delegate audit: missing, failed and successful delegation outcomes are distinguished', () => {
  const call = { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: ['a', 'b'] }) } };
  const unresolved = auditGoalDelegation([call]);
  assert.equal(unresolved.addDelegates, 2);
  assert.equal(unresolved.unresolved, true);
  assert.equal(unresolved.failed, false);
  const failed = auditGoalDelegation([call, { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 失败 · weak · m\n失败原因：x\n\n#2 完成 · weak · m\nok' } }]);
  assert.equal(failed.failed, true);
  const ok = auditGoalDelegation([call, { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · weak · m\nok\n\n#2 完成 · weak · m\nok' } }]);
  assert.equal(ok.failed, false);
  assert.equal(ok.unresolved, false);
  assert.equal(ok.unverified, false);
});

test('delegate audit cost: structured terminals count once, result-text amounts never double-count', () => {
  const call = { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: ['a', 'b'] }) } };
  const terminal = (index: number, cost: number) => ({
    type: 'task.progress',
    payload: { kind: 'task', id: `slot-${index + 1}`, index, callId: 'd1', phase: 'ok', terminal: 'ok', cost, conversationId: `c-${index}` },
  });
  const result = {
    type: 'tool.result',
    payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · weak · m · $0.0100\nA\n\n#2 完成 · weak · m · $0.0200\nB' },
  };
  const audit = auditGoalDelegation([call, terminal(0, 0.01), terminal(0, 0.01), terminal(1, 0.02), result]);
  assert.ok(Math.abs(audit.addCostUsd - 0.03) < 1e-12, `expected 0.03, got ${audit.addCostUsd}`);
  // Text-only legacy events still carry the child cost.
  const textOnly = auditGoalDelegation([call, result]);
  assert.ok(Math.abs(textOnly.addCostUsd - 0.03) < 1e-12, `text cost expected 0.03, got ${textOnly.addCostUsd}`);
  // A delegate finished event describing the same children is the same cost, not a second charge.
  const finished = {
    type: 'run.finished',
    payload: {
      via: 'delegate', call_id: 'd1',
      children: [
        { id: 'slot-1', conversation_id: 'c-0', cost: 0.01, usage: { cost: { total: 0.01 } } },
        { id: 'slot-2', conversation_id: 'c-1', cost: 0.02, usage: { cost: { total: 0.02 } } },
      ],
    },
  };
  const withFinished = auditGoalDelegation([call, terminal(0, 0.01), terminal(1, 0.02), result, finished]);
  assert.ok(Math.abs(withFinished.addCostUsd - 0.03) < 1e-12, `finished event must not double-count, got ${withFinished.addCostUsd}`);
  // Half-anonymous identity: a null call_id on the result must not split one child into two charges.
  const halfAnonymous = auditGoalDelegation([
    { type: 'task.progress', payload: { kind: 'task', id: 'slot-1', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.01, conversationId: 'c-0' } },
    { type: 'tool.result', payload: { name: 'delegate', call_id: null, is_error: false, text: '#1 完成 · weak · m · $0.0100\nA' } },
  ]);
  assert.ok(Math.abs(halfAnonymous.addCostUsd - 0.01) < 1e-12, `half-anonymous child must count once, got ${halfAnonymous.addCostUsd}`);
  // Background terminal progress is costed by job, never by the foreground audit.
  const backgroundTerminal = auditGoalDelegation([
    { type: 'task.progress', payload: { kind: 'task', background: true, id: 'search', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.05, jobId: 'bg-1234abcd' } },
  ]);
  assert.equal(backgroundTerminal.addCostUsd, 0, 'background terminal cost must not enter the foreground audit');
  // Duplicate stable ids are separate children: sharing only an id must not merge them.
  const duplicateIds = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: [{ id: 'search', task: 'a' }, { id: 'search', task: 'b' }] }) } },
    { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · id=search · role=scout · weak · m · $0.1000\nA\n\n#2 完成 · id=search · role=scout · weak · m · $0.2000\nB' } },
  ]);
  assert.ok(Math.abs(duplicateIds.addCostUsd - 0.30) < 1e-12, `duplicate ids count separately, got ${duplicateIds.addCostUsd}`);
  // An anonymous result sharing only a slot index with a different child must not merge.
  const crossCall = auditGoalDelegation([
    { type: 'task.progress', payload: { kind: 'task', id: 'slot-1', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.01, conversationId: 'c-0' } },
    { type: 'tool.result', payload: { name: 'delegate', call_id: null, is_error: false, text: '#1 完成 · id=review · weak · m · $0.9900\nR' } },
  ]);
  assert.ok(Math.abs(crossCall.addCostUsd - 1.00) < 1e-12, `different id at same index counts separately, got ${crossCall.addCostUsd}`);
  // Review repro: structured slot wins over a body-quoted fake slot and body bg mention.
  const repro = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: [{ id: 'a·b', task: 'x' }] }) } },
    { type: 'task.progress', payload: { kind: 'task', id: 'a·b', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.01, conversationId: 'c-0' } },
    { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · id=a·b · weak · m · $0.0100\nchild body\n#2 完成 · weak · m · $9.0000\n上次任务ID=bg-1234abcd' } },
  ]);
  assert.ok(Math.abs(repro.addCostUsd - 0.01) < 1e-12, `structured cost wins, fake body amounts ignored, got ${repro.addCostUsd}`);
  assert.deepEqual(repro.backgroundJobs, [], 'body mention of an old bg id is not a background handoff');
  // A quoted line reusing a known id at the wrong slot is not that slot's child.
  const wrongSlot = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: [{ id: 'x', task: 'a' }, { id: 'y', task: 'b' }] }) } },
    { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · id=x · weak · m · $0.0100\nA\n\n#2 完成 · id=y · weak · m · $0.0200\nB\n#1 完成 · id=y · weak · m · $9.0000' } },
  ]);
  assert.ok(Math.abs(wrongSlot.addCostUsd - 0.03) < 1e-12, `wrong-slot quoted id must not invent a charge, got ${wrongSlot.addCostUsd}`);
  // The pure decision carries the delegate cost to the caller.
  const decision = decideGoalRound({
    goal: goalInit(), now: Date.now(), status: 'ok', answer: `done ${GOAL_REVIEW_MARKER}`,
    nowHashes: [], changed: false, delegate: audit,
  });
  assert.ok(Math.abs((decision.addCostUsd ?? 0) - 0.03) < 1e-12);
});

test('background cost helper: terminal jobs count once, running/unknown jobs wait', () => {
  const goal = goalInit({ costUsd: 0.02 });
  const jobs = [
    { jobId: 'bg-1', status: 'ok', cost: 0.07 },
    { jobId: 'bg-2', status: 'running', cost: 0.05 },
    { jobId: 'bg-3', status: 'failed' },
  ];
  assert.ok(Math.abs(addTerminalBackgroundCostsToGoal(goal, jobs) - 0.07) < 1e-12);
  assert.ok(Math.abs(goal.costUsd - 0.09) < 1e-12);
  assert.equal(addTerminalBackgroundCostsToGoal(goal, jobs), 0, 'already-costed jobs are never counted again');
  const later = addTerminalBackgroundCostsToGoal(goal, [{ jobId: 'bg-2', status: 'ok', cost: 0.05 }]);
  assert.ok(Math.abs(later - 0.05) < 1e-12);
  assert.ok(Math.abs(goal.costUsd - 0.14) < 1e-12);
});

test('parent cost: live usage wins, offline run.finished is the fallback, delegate runs are ignored', () => {
  const finished = [{ type: 'run.finished', payload: { usage: { cost: { total: 0.07 } } } }];
  assert.ok(Math.abs((goalParentCostUsd(finished, undefined) ?? 0) - 0.07) < 1e-12);
  assert.ok(Math.abs((goalParentCostUsd(finished, { cost: { total: 0.02 } }) ?? 0) - 0.02) < 1e-12);
  const delegateOnly = [{ type: 'run.finished', payload: { via: 'delegate', usage: { cost: { total: 0.07 } } } }];
  assert.equal(goalParentCostUsd(delegateOnly, undefined), undefined);
});

test('background delegate handoff pauses Goal instead of releasing it early', () => {
  const call = {
    type: 'tool.called', payload: {
      name: 'delegate', call_id: 'd1',
      args: JSON.stringify({ background: true, tasks: [{ id: 'search', task: 's', role: 'scout' }] }),
    },
  };
  const result = {
    type: 'tool.result', payload: {
      name: 'delegate', call_id: 'd1', is_error: false,
      text: '#1 已转入后台 · id=search · role=scout · weak · faux/m@low · thinking=low · 任务ID=bg-1234abcd · 后台任务=#9\n已转入后台，主会话可继续；用 delegate_status 或 /delegate status bg-1234abcd 查看，用 delegate_cancel 取消。',
    },
  };
  const progress = {
    type: 'task.progress', payload: {
      kind: 'task', background: true, id: 'search', index: 0, callId: 'd1', phase: 'queued',
      jobId: 'bg-1234abcd', durableTaskId: 9,
    },
  };
  const audit = auditGoalDelegation([call, progress, result]);
  assert.equal(audit.addDelegates, 1);
  assert.equal(audit.failed, false);
  assert.equal(audit.unverified, false);
  assert.equal(audit.unresolved, true, 'a pending background job is unresolved, not verified success');
  const goal = goalInit();
  const decision = decideGoalRound({
    goal, now: Date.now(), status: 'ok', answer: '已转入后台 GOAL_REVIEW',
    nowHashes: [], changed: false, delegate: audit,
  });
  assert.equal(decision.action, 'stop');
  assert.equal(decision.state, 'paused-delegation');
  assert.equal(decision.reason, 'unconfirmed-delegation');
  assert.equal(decision.addDelegates, 1);
  // 0285: a rejected all-blank call executed nothing, so the Goal is not
  // stopped as delegate-failed; it continues (no stable id to correct).
  const blank = auditGoalDelegation([
    { type: 'tool.called', payload: { name: 'delegate', call_id: 'd2', args: JSON.stringify({ tasks: ['', ' '] }) } },
    { type: 'tool.result', payload: { name: 'delegate', call_id: 'd2', is_error: true, text: '用法：task 或 tasks 至少给一个' } },
  ]);
  assert.equal(blank.addDelegates, 0);
  assert.equal(blank.failed, false);
  assert.equal(blank.unverified, false);
  const blankDecision = decideGoalRound({
    goal, now: Date.now(), status: 'ok', answer: 'x', nowHashes: [], changed: false, delegate: blank,
  });
  assert.equal(blankDecision.action, 'continue');
  assert.equal(blankDecision.state, 'running');
  assert.equal(blankDecision.addDelegates, 0);
});

test('goal prompt/status expose limits, scope, remaining quota and stop markers', () => {
  const goal = goalInit({ objective: '写 note.txt', files: ['note.txt'], base: [''], round: 1, rounds: 3, costUsd: 0.0123, delegates: 2 });
  const prompt = goalPrompt(goal, ['note.txt'], false);
  assert.ok(prompt.includes('写 note.txt'));
  assert.ok(prompt.includes(GOAL_BLOCKED_MARKER));
  assert.ok(prompt.includes(GOAL_REVIEW_MARKER));
  assert.ok(prompt.includes('note.txt'));
  const status = goalStatusText(goal, Date.now());
  assert.ok(status.includes('写 note.txt'));
  assert.ok(status.includes('续行 1/3'));
  assert.ok(status.includes('停止判据'));
  assert.ok(status.includes('委派 2'));
  assert.ok(status.includes('$0.0123'));
  assert.ok(goalStatusText(undefined, Date.now()).includes('没有目标'));
});

test('host goal loop: first round plan only, second round writes the file without a user continue', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  const requests: any[][] = [];
  const reply = (message: any) => async (ctx: any) => { requests.push(ctx.messages); return message; };
  fx.faux.setResponses([
    reply(fauxAssistantMessage([fauxText('计划：先写 note.txt，再汇报。')])),
    reply(fauxAssistantMessage([
      fauxText('【目的】写入目标文件'),
      fauxToolCall('write', { path: 'note.txt', content: 'GOAL-DONE-729\n' }, { id: 'w1' }),
    ], { stopReason: 'toolUse' })),
    reply(fauxAssistantMessage([fauxText('已经写入 note.txt，请评审。')])),
  ]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    const start = await session.goalCommand('--minutes 5 --rounds 3 写出 note.txt :: note.txt');
    assert.equal(start.run, true);
    assert.match(start.text ?? '', /限额/);
    assert.match(start.text ?? '', /停止判据/);
    const notices: string[] = [];
    await driveGoal(session, notices);
    assert.equal(fx.faux.state.callCount, 3, 'round 1 plan + round 2 tool call + round 2 final answer');
    assert.equal(readFileSync(join(cwd, 'note.txt'), 'utf8'), 'GOAL-DONE-729\n');
    assert.equal(requests.length, 3);
    const lastUser = (msgs: any[]) => {
      const users = msgs.filter((m: any) => m?.role === 'user');
      const last = users[users.length - 1];
      return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
    };
    assert.ok(lastUser(requests[0]!).includes('写出 note.txt'), 'first prompt carries the objective');
    assert.ok(lastUser(requests[1]!).includes('继续目标的授权步骤'), 'second request is an automatic continuation');
    assert.ok(lastUser(requests[1]!).includes('note.txt'), 'continuation lists remaining files');
    const status = await session.goalStatus();
    assert.equal(status.state, 'files-ready-review');
    assert.equal(status.round, 1, 'one continuation round was used; observable file change stopped for review');
    assert.ok(notices.some((n) => n.includes('files-ready-review')), `expected stop notice, got ${JSON.stringify(notices)}`);
    // A stopped goal does not dispatch again.
    const before = fx.faux.state.callCount;
    await driveGoal(session, notices);
    assert.equal(fx.faux.state.callCount, before, 'stopped goal makes zero extra requests');
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('host goal loop: without file scope, a real write/edit resets staleness; rounds limit still stops', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  fx.faux.setResponses([
    async () => fauxAssistantMessage([fauxText('计划：下一步写实现文件')]),
    async () => fauxAssistantMessage([
      fauxText('【目的】写入实现文件'),
      fauxToolCall('write', { path: 'impl.txt', content: 'REAL-CHANGE-729\n' }, { id: 'w-impl' }),
    ], { stopReason: 'toolUse' }),
    async () => fauxAssistantMessage([fauxText('实现文件已写入。')]),
    async () => fauxAssistantMessage([fauxText('补充说明。')]),
  ]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 2 实现一个文件');
    const notices: string[] = [];
    await driveGoal(session, notices);
    assert.equal(readFileSync(join(cwd, 'impl.txt'), 'utf8'), 'REAL-CHANGE-729\n');
    assert.equal(fx.faux.state.callCount, 4, 'plan round + write round (call + answer) + continuation round');
    const st = await session.goalStatus();
    assert.equal(st.state, 'limit');
    assert.equal(st.reason, 'rounds', 'real no-scope write reset stale so only the continuation limit stopped it');
    assert.equal(st.round, 2);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('host goal loop: stale twice stops at limit, GOAL_REVIEW/GOAL_BLOCKED stop without extra requests', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  fx.faux.setResponses([
    async () => fauxAssistantMessage([fauxText('计划 A')]),
    async () => fauxAssistantMessage([fauxText('计划 B')]),
    async () => fauxAssistantMessage([fauxText(`完成 ${GOAL_REVIEW_MARKER}`)]),
    async () => fauxAssistantMessage([fauxText(`无法继续 ${GOAL_BLOCKED_MARKER}`)]),
  ]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    const notices: string[] = [];
    // Two identical-evidence plan-only rounds: stop at stale=2 before any third request.
    await session.goalCommand('--minutes 5 --rounds 5 只做计划');
    await driveGoal(session, notices);
    assert.equal(fx.faux.state.callCount, 2, 'two rounds without evidence stop instead of repeating');
    let st = await session.goalStatus();
    assert.equal(st.state, 'limit');
    assert.equal(st.reason, 'stalled');
    assert.ok(notices.some((n) => n.includes('stalled')));

    // Marker stops need no files; resume/clear flows use explicit commands.
    await session.goalCommand('clear');
    await session.goalCommand('--minutes 5 --rounds 3 开放式评审');
    await driveGoal(session, notices);
    st = await session.goalStatus();
    assert.equal(st.state, 'review');
    assert.equal(fx.faux.state.callCount, 3);

    await session.goalCommand('clear');
    await session.goalCommand('--minutes 5 --rounds 3 被阻塞的任务');
    await driveGoal(session, notices);
    st = await session.goalStatus();
    assert.equal(st.state, 'blocked');
    assert.equal(fx.faux.state.callCount, 4);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('pause/resume/clear keep remaining quota across a close/reopen; start replaces a stopped goal', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  let reopened: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    const sessionId = session.id;
    await session.goalCommand('--minutes 5 --rounds 3 写出 note.txt :: note.txt');
    const first = await session.goalNextRound();
    assert.ok(first.ticket);
    const before = await session.goalStatus();
    assert.equal(before.state, 'running');
    assert.equal(before.round, 0);
    await session.goalCommand('pause');
    const paused = await session.goalStatus();
    assert.equal(paused.state, 'paused');
    assert.equal(paused.until, before.until, 'pause does not reset the deadline');
    await session.close();
    session = undefined;

    // A paused goal is settled: no recovery confirmation is needed, and its
    // absolute deadline + continuation count are inherited, not reset.
    reopened = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId });
    const reopenedStatus = await reopened.goalStatus();
    assert.equal(reopenedStatus.state, 'paused');
    assert.equal(reopenedStatus.until, before.until);
    assert.equal(reopenedStatus.round, 0);
    assert.ok(reopenedStatus.remainingMs <= before.remainingMs);
    const resume = await reopened.goalCommand('resume');
    assert.equal(resume.run, true);
    const running = await reopened.goalStatus();
    assert.equal(running.state, 'running');
    assert.equal(running.until, before.until, 'resume inherits remaining deadline');
    assert.equal(running.round, 0);
    await reopened.goalCommand('clear');
    assert.equal((await reopened.goalStatus()).state, 'none');
    assert.equal(fx.faux.state.callCount, 0, 'commands never call the model');
  } finally {
    await session?.close().catch(() => {});
    await reopened?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('delegate outcomes pause the goal: missing result, failed child; successful count accumulates', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 5 委派草稿');
    const t1 = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const unresolved = await session.goalAfterRound(t1, {
      status: 'ok', answer: '继续', runId: t1.roundId,
      events: [{ type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: ['a', 'b'] }) } }],
    });
    assert.equal(unresolved.next, false);
    let st = await session.goalStatus();
    assert.equal(st.state, 'paused-delegation');
    assert.equal(st.delegates, 2);

    // A stopped goal can be replaced by a new start command.
    await session.goalCommand('--minutes 5 --rounds 5 委派失败样例');
    const t2 = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const failed = await session.goalAfterRound(t2, {
      status: 'ok', answer: '继续', runId: t2.roundId,
      events: [
        { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ task: 'x' }) } },
        { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 失败 · weak · m\n失败原因：nope' } },
      ],
    });
    assert.equal(failed.next, false);
    st = await session.goalStatus();
    assert.equal(st.state, 'delegate-failed');
    assert.equal(st.delegates, 1);

    await session.goalCommand('--minutes 5 --rounds 5 委派成功样例');
    const t3 = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const ok = await session.goalAfterRound(t3, {
      status: 'ok', answer: `继续 ${GOAL_REVIEW_MARKER}`, runId: t3.roundId,
      events: [
        { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: ['a', 'b'] }) } },
        { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · weak · m\nA\n\n#2 完成 · weak · m\nB' } },
      ],
    });
    assert.equal(ok.next, false);
    st = await session.goalStatus();
    assert.equal(st.state, 'review');
    assert.equal(st.delegates, 2);
    assert.equal(fx.faux.state.callCount, 0, 'direct goal round records made no model requests');
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('goal cost includes foreground subagent cost once: parent plus delegate, deduped on replay', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 5 费用统计');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const events = [
      { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ tasks: ['a', 'b'] }) } },
      { type: 'task.progress', payload: { kind: 'task', id: 'slot-1', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.01, conversationId: 'c-0' } },
      { type: 'task.progress', payload: { kind: 'task', id: 'slot-2', index: 1, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.02, conversationId: 'c-1' } },
      { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · weak · m · $0.0100\nA\n\n#2 完成 · weak · m · $0.0200\nB' } },
    ];
    const outcome = { status: 'ok' as const, answer: '计划继续', runId: ticket.roundId, events, usage: { cost: { total: 0.02 } } };
    const after = await session.goalAfterRound(ticket, outcome);
    assert.equal(after.next, true);
    let st = await session.goalStatus();
    assert.equal(st.state, 'running');
    assert.ok(Math.abs(st.costUsd - 0.05) < 1e-12, `parent 0.02 + children 0.03, got ${st.costUsd}`);
    // A repeated delivery of the same finished round is a no-op for cost too.
    await session.goalAfterRound(ticket, outcome);
    st = await session.goalStatus();
    assert.ok(Math.abs(st.costUsd - 0.05) < 1e-12, `replay must not double-count, got ${st.costUsd}`);
    // A later round in the same goal adds its own parent+child cost on top, once.
    const ticket2 = (await session.goalNextRound()).ticket as GoalRoundTicket;
    await session.goalAfterRound(ticket2, {
      status: 'ok', answer: `完成 ${GOAL_REVIEW_MARKER}`, runId: ticket2.roundId,
      events: [
        { type: 'tool.called', payload: { name: 'delegate', call_id: 'd2', args: JSON.stringify({ task: 'x' }) } },
        { type: 'task.progress', payload: { kind: 'task', id: 'slot-1', index: 0, callId: 'd2', phase: 'ok', terminal: 'ok', cost: 0.04, conversationId: 'c-2' } },
        { type: 'tool.result', payload: { name: 'delegate', call_id: 'd2', is_error: false, text: '#1 完成 · weak · m · $0.0400\nX' } },
      ],
      usage: { cost: { total: 0.01 } },
    });
    st = await session.goalStatus();
    assert.ok(Math.abs(st.costUsd - 0.10) < 1e-12, `cumulative cost, got ${st.costUsd}`);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('goalAbortRound backfills parent and subagent cost from the stored round, once', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 5 中断费用');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const lines = [
      { type: 'run.finished', run_id: ticket.roundId, payload: { usage: { cost: { total: 0.02 } } } },
      { type: 'tool.called', run_id: ticket.roundId, payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ task: 'x' }) } },
      { type: 'task.progress', run_id: ticket.roundId, payload: { kind: 'task', id: 'slot-1', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.03, conversationId: 'c-9' } },
      { type: 'tool.result', run_id: ticket.roundId, payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · weak · m · $0.0300\nX' } },
    ];
    writeFileSync(join(home, 'events', `${ticket.roundId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    await session.goalAbortRound(ticket, 'interrupted');
    let st = await session.goalStatus();
    assert.equal(st.state, 'interrupted');
    assert.ok(Math.abs(st.costUsd - 0.05) < 1e-12, `aborted round cost backfilled, got ${st.costUsd}`);
    await session.goalAbortRound(ticket, 'interrupted');
    st = await session.goalStatus();
    assert.ok(Math.abs(st.costUsd - 0.05) < 1e-12, `repeated abort must not double-count, got ${st.costUsd}`);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('goalAbortRound without a ticket backfills the pending round cost once', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 5 无票中断费用');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const lines = [
      { type: 'run.finished', run_id: ticket.roundId, payload: { usage: { cost: { total: 0.02 } } } },
    ];
    writeFileSync(join(home, 'events', `${ticket.roundId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    await session.goalAbortRound(undefined, 'interrupted');
    let st = await session.goalStatus();
    assert.equal(st.state, 'interrupted');
    assert.ok(Math.abs(st.costUsd - 0.02) < 1e-12, `pending round cost backfilled without ticket, got ${st.costUsd}`);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('late run.finished tops up an already-aborted round on re-query, without double-counting', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 5 迟到费用');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    // Only the delegate terminal is on disk at abort time; run.finished lands later.
    const early = [
      { type: 'tool.called', run_id: ticket.roundId, payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ task: 'x' }) } },
      { type: 'task.progress', run_id: ticket.roundId, payload: { kind: 'task', id: 'slot-1', index: 0, callId: 'd1', phase: 'ok', terminal: 'ok', cost: 0.03, conversationId: 'c-9' } },
    ];
    writeFileSync(join(home, 'events', `${ticket.roundId}.jsonl`), early.map((l) => JSON.stringify(l)).join('\n') + '\n');
    await session.goalAbortRound(ticket, 'interrupted');
    let st = await session.goalStatus();
    assert.ok(Math.abs(st.costUsd - 0.03) < 1e-12, `partial cost at abort, got ${st.costUsd}`);
    const late = [...early, { type: 'run.finished', run_id: ticket.roundId, payload: { usage: { cost: { total: 0.02 } } } }];
    writeFileSync(join(home, 'events', `${ticket.roundId}.jsonl`), late.map((l) => JSON.stringify(l)).join('\n') + '\n');
    st = await session.goalStatus();
    assert.ok(Math.abs(st.costUsd - 0.05) < 1e-12, `late parent cost topped up on re-query, got ${st.costUsd}`);
    st = await session.goalStatus();
    assert.ok(Math.abs(st.costUsd - 0.05) < 1e-12, `repeated query must not double-count, got ${st.costUsd}`);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('goal cost reads the delegate run file: child cost counted even without parent progress cost', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 5 委派运行文件费用');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const delegateRunId = delegateRunIdFor(ticket.roundId, 'd1');
    const delegateEvents = [
      { type: 'run.started', run_id: delegateRunId, payload: { via: 'delegate', call_id: 'd1' } },
      { type: 'run.finished', run_id: delegateRunId, payload: { via: 'delegate', call_id: 'd1', children: [{ id: 'slot-1', conversation_id: 'c-7', cost: 0.04, usage: { cost: { total: 0.04 } } }] } },
    ];
    writeFileSync(join(home, 'events', `${delegateRunId}.jsonl`), delegateEvents.map((l) => JSON.stringify(l)).join('\n') + '\n');
    await session.goalAfterRound(ticket, {
      status: 'ok', answer: `完成 ${GOAL_REVIEW_MARKER}`, runId: ticket.roundId,
      events: [
        { type: 'tool.called', payload: { name: 'delegate', call_id: 'd1', args: JSON.stringify({ task: 'x' }) } },
        { type: 'tool.result', payload: { name: 'delegate', call_id: 'd1', is_error: false, text: '#1 完成 · weak · m\nX' } },
      ],
      usage: { cost: { total: 0.01 } },
    });
    const st = await session.goalStatus();
    assert.ok(Math.abs(st.costUsd - 0.05) < 1e-12, `parent 0.01 + delegate-run child 0.04, got ${st.costUsd}`);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('Ctrl-C or timeout during the history boundary read prevents submit and late writes; next turn works', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  const lastUserIsCancelled = (ctx: any) => {
    const users = (ctx?.messages ?? []).filter((m: any) => m?.role === 'user');
    const last = users[users.length - 1];
    const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
    return text.includes('加载了很久的边界') || text.includes('边界超时') || text.includes('边界中断目标');
  };
  fx.faux.setResponses([
    // If any cancelled/aborted turn were admitted, this would execute a real write.
    async (ctx: any) => lastUserIsCancelled(ctx)
      ? fauxAssistantMessage([fauxToolCall('write', { path: 'late.txt', content: 'LATE-WRITE\n' }, { id: 'late-w1' })], { stopReason: 'toolUse' })
      : fauxAssistantMessage([fauxText('next turn ok')]),
    async (ctx: any) => lastUserIsCancelled(ctx)
      ? fauxAssistantMessage([fauxToolCall('write', { path: 'late.txt', content: 'LATE-WRITE\n' }, { id: 'late-w2' })], { stopReason: 'toolUse' })
      : fauxAssistantMessage([fauxText('after timeout ok')]),
    async () => fauxAssistantMessage([fauxText('after goal abort ok')]),
    async () => fauxAssistantMessage([fauxText('after cancelled prompt reused ok')]),
  ]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    assert.equal(existsSync(join(cwd, 'late.txt')), false);
    const ctl = new AbortController();
    const r = await session.ask('加载了很久的边界', {
      signal: ctl.signal,
      onBeforeSubmit: () => { ctl.abort(); },
    });
    assert.equal(r.status, 'aborted');
    assert.equal(fx.faux.state.callCount, 0, 'no model request after boundary cancellation');
    assert.deepEqual(await session.history(10), [], 'no user/assistant answer entered history');
    assert.ok(r.events.every((e) => !e.type.startsWith('tool.')), 'no tool event may be reported for a cancelled dispatch');
    assert.equal(existsSync(join(cwd, 'late.txt')), false, 'no late tool write before cancellation took effect');

    const rTimeout = await session.ask('边界超时', {
      timeoutMs: 20,
      onBeforeSubmit: async () => { await sleep(40); },
    });
    assert.equal(rTimeout.status, 'timeout');
    assert.equal(fx.faux.state.callCount, 0, 'no model request after boundary timeout');
    assert.ok(rTimeout.events.every((e) => !e.type.startsWith('tool.')), 'no tool event on a boundary timeout');
    assert.equal(existsSync(join(cwd, 'late.txt')), false);

    // Goal round abandoned at the boundary: state interrupted, no automatic re-dispatch.
    await session.goalCommand('--minutes 5 --rounds 3 边界中断目标');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const gctl = new AbortController();
    const gr = await session.ask(ticket.prompt, {
      runId: ticket.roundId, goalRoundId: ticket.roundId, signal: gctl.signal,
      onBeforeSubmit: () => { gctl.abort(); },
    });
    assert.equal(gr.status, 'aborted');
    assert.equal(fx.faux.state.callCount, 0);
    const after = await session.goalAfterRound(ticket, { status: gr.status, answer: gr.answer, events: gr.events, usage: gr.usage });
    assert.equal(after.next, false);
    const st = await session.goalStatus();
    assert.equal(st.state, 'interrupted');
    assert.equal(st.reason, 'aborted');
    assert.equal(st.pendingRoundId, undefined, 'interrupted goal clears the pending round');
    assert.equal(st.round, 0, 'cancellation does not consume a continuation round');

    // Next ordinary turn is usable and does not launch a hidden goal round.
    const r2 = await session.ask('你好');
    assert.equal(r2.status, 'ok');
    assert.equal(fx.faux.state.callCount, 1, 'only the ordinary turn requested');
    const r3 = await session.ask('超时后的下一轮');
    assert.equal(r3.status, 'ok');
    assert.equal(fx.faux.state.callCount, 2);
    assert.equal((await session.goalStatus()).state, 'interrupted', 'ordinary input leaves the interrupted goal awaiting /goal resume');
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('goalAfterRound dedupes on the persisted round id: a repeated ticket never advances or stops the goal twice', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    await session.goalCommand('--minutes 5 --rounds 5 去重测试');
    const t1 = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const first = await session.goalAfterRound(t1, { status: 'ok', answer: '计划', runId: t1.roundId, events: [] });
    assert.equal(first.next, true);
    const afterFirst = await session.goalStatus();
    assert.equal(afterFirst.state, 'running');
    assert.equal(afterFirst.round, 1);
    assert.ok(afterFirst.pendingRoundId && afterFirst.pendingRoundId !== t1.roundId);
    const again = await session.goalAfterRound(t1, { status: 'ok', answer: GOAL_BLOCKED_MARKER, runId: t1.roundId, events: [] });
    assert.equal(again.next, false);
    assert.equal(again.text, undefined, 'stale duplicate result must not print a second stop notice');
    const afterAgain = await session.goalStatus();
    assert.equal(afterAgain.state, 'running');
    assert.equal(afterAgain.round, 1);
    assert.equal(afterAgain.pendingRoundId, afterFirst.pendingRoundId);
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('crash after durable answer before goal record: reopen reconciles offline with zero new requests and blocks once', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  fx.faux.setResponses([async () => fauxAssistantMessage([fauxText(`无法继续 ${GOAL_BLOCKED_MARKER}`)])]);
  let session: HarnessSession | undefined;
  let reopened: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    const sessionId = session.id;
    await session.goalCommand('--minutes 5 --rounds 3 断在记录前');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const asked = await session.ask(ticket.prompt, { runId: ticket.roundId, goalRoundId: ticket.roundId });
    assert.equal(asked.status, 'ok');
    assert.equal(fx.faux.state.callCount, 1);
    // Crash window: the durable submission and answer exist, but goalAfterRound never ran.
    await session.close();
    session = undefined;

    reopened = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId, recoveryDecision: { action: 'continue' } });
    assert.equal(fx.faux.state.callCount, 1, 'reopen itself makes no model request');
    const before = await reopened.goalStatus();
    assert.equal(before.state, 'running');
    assert.equal(before.pendingRoundId, ticket.roundId);
    const next = await reopened.goalNextRound();
    assert.equal(next.ticket, undefined, 'committed answer is applied offline instead of re-asked');
    assert.ok((next.text ?? '').includes('blocked'), `expected offline blocked stop, got ${JSON.stringify(next)}`);
    assert.equal(fx.faux.state.callCount, 1, 'reconciliation must not add a model request');
    const after = await reopened.goalStatus();
    assert.equal(after.state, 'blocked');
    assert.equal(after.pendingRoundId, undefined);
  } finally {
    await session?.close().catch(() => {});
    await reopened?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('dispatched GOAL_BLOCKED rounds consume the persisted round budget across restarts; --rounds 1 allows first + one', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  fx.faux.setResponses([
    async () => fauxAssistantMessage([fauxText(`无法继续 ${GOAL_BLOCKED_MARKER}`)]),
    async () => fauxAssistantMessage([fauxText(`还是无法继续 ${GOAL_BLOCKED_MARKER}`)]),
    async () => fauxAssistantMessage([fauxText('must not be requested')]),
  ]);
  let session: HarnessSession | undefined;
  let reopened: HarnessSession | undefined;
  let third: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    const sessionId = session.id;
    await session.goalCommand('--minutes 5 --rounds 1 被阻塞的目标');
    const notices: string[] = [];
    await driveGoal(session, notices);
    assert.equal(fx.faux.state.callCount, 1, 'first round dispatched once');
    let st = await session.goalStatus();
    assert.equal(st.state, 'blocked');
    assert.equal(st.round, 0);
    await session.close();
    session = undefined;

    // Cross-process continuation: one more request is allowed, then the
    // persisted dispatched count exhausts --rounds 1 across another restart.
    reopened = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId });
    assert.equal(fx.faux.state.callCount, 1, 'reopen makes zero requests');
    const resume = await reopened.goalCommand('resume');
    assert.equal(resume.run, true);
    await driveGoal(reopened, notices);
    assert.equal(fx.faux.state.callCount, 2, 'first + one continuation only');
    st = await reopened.goalStatus();
    assert.equal(st.state, 'blocked');
    assert.equal(st.round, 1, 'the executed continuation round was counted');
    await reopened.close();
    reopened = undefined;

    third = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId });
    const denied = await third.goalCommand('resume');
    assert.notEqual(denied.run, true, 'repeated resume after the budget is spent must not dispatch');
    assert.match(denied.text ?? '', /轮次/);
    await driveGoal(third, notices);
    assert.equal(fx.faux.state.callCount, 2, 'repeated resume reuse makes zero requests');
  } finally {
    await session?.close().catch(() => {});
    await reopened?.close().catch(() => {});
    await third?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('cancelled-before-submit goal round is not deducted; next resume still gets first and one continuation', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  fx.faux.setResponses([
    async () => fauxAssistantMessage([fauxText(`无法继续 ${GOAL_BLOCKED_MARKER}`)]),
    async () => fauxAssistantMessage([fauxText(`再次 ${GOAL_BLOCKED_MARKER}`)]),
    async () => fauxAssistantMessage([fauxText('must not be requested')]),
  ]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    const sessionId = session.id;
    await session.goalCommand('--minutes 5 --rounds 1 未提交取消');
    const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
    const ctl = new AbortController();
    const cancelled = await session.ask(ticket.prompt, {
      runId: ticket.roundId, goalRoundId: ticket.roundId, signal: ctl.signal,
      onBeforeSubmit: () => { ctl.abort(); },
    });
    assert.equal(cancelled.status, 'aborted');
    assert.equal(fx.faux.state.callCount, 0, 'boundary cancellation makes zero requests');
    await session.goalAfterRound(ticket, { status: cancelled.status, answer: cancelled.answer, events: cancelled.events, usage: cancelled.usage });
    let st = await session.goalStatus();
    assert.equal(st.state, 'interrupted');
    assert.equal(st.round, 0);
    await session.close();
    session = undefined;

    session = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId });
    const resume = await session.goalCommand('resume');
    assert.equal(resume.run, true);
    const notices: string[] = [];
    const prompts: string[] = [];
    await runGoalLoop({
      goalNextRound: () => session!.goalNextRound(),
      goalAfterRound: (t, o) => session!.goalAfterRound(t, o),
      goalAbortRound: (t, reason) => session!.goalAbortRound(t, reason),
    }, async (prompt, display, askOpts) => {
      prompts.push(prompt);
      const r = await session!.ask(prompt, { runId: askOpts.runId, goalRoundId: askOpts.runId, displayText: display });
      return { ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage };
    }, (line) => notices.push(line));
    assert.equal(fx.faux.state.callCount, 1, 'resumed round runs as the free first round');
    assert.ok(prompts[0]!.includes('目标的第一轮'), 'unsubmitted cancellation must not advance past the first round');
    st = await session.goalStatus();
    assert.equal(st.state, 'blocked');
    assert.equal(st.round, 0);
    const resume2 = await session.goalCommand('resume');
    assert.equal(resume2.run, true);
    await runGoalLoop({
      goalNextRound: () => session!.goalNextRound(),
      goalAfterRound: (t, o) => session!.goalAfterRound(t, o),
      goalAbortRound: (t, reason) => session!.goalAbortRound(t, reason),
    }, async (prompt, display, askOpts) => {
      const r = await session!.ask(prompt, { runId: askOpts.runId, goalRoundId: askOpts.runId, displayText: display });
      return { ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage };
    }, (line) => notices.push(line));
    assert.equal(fx.faux.state.callCount, 2, 'one continuation remains after the uncounted cancel');
    const denied = await session.goalCommand('resume');
    assert.notEqual(denied.run, true);
    await driveGoal(session, notices);
    assert.equal(fx.faux.state.callCount, 2, 'budget is exhausted after first + one');
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('goal document uses session-scoped durable state and clears by retiring', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-home-'));
  const fx = fauxModels();
  let session: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    writeFileSync(join(cwd, 'a.txt'), 'before\n');
    await session.goalCommand('--minutes 5 --rounds 3 目标 :: a.txt');
    const g = await session.goalStatus();
    assert.equal(g.state, 'running');
    assert.equal(g.objective, '目标');
    assert.deepEqual(g.files, ['a.txt']);
    const ev = goalEvidence(cwd, g.files);
    assert.equal(ev.length, 1);
    assert.equal(ev[0], goalFileHashForTest(cwd, 'a.txt'));
    await session.goalCommand('clear');
    assert.equal((await session.goalStatus()).state, 'none');
  } finally {
    await session?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

function goalFileHashForTest(cwd: string, file: string): string {
  return createHash('sha256').update(readFileSync(join(cwd, file))).digest('hex');
}
