/**
 * Fullscreen Goal scenario (offline, tmux + loopback fake upstream):
 * `/goal` starts explicitly, the host auto-continues a plan-only first round
 * into a real file write, observable file evidence stops for review, and
 * Ctrl-C cancels an in-flight round without any follow-up request while the
 * next ordinary turn still works. A reopened pending goal is shown by the
 * recovery prompt and, after explicit `continue`, driven once by the host.
 * Run directly with: node --test tests/e2e/goal.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { MyosSession, scriptedUpstream, tmuxArgs } from './driver.ts';
import { openSession } from '../../src/harness/session.ts';
import { currentSession, storeDbPath } from '../../src/harness/home.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import { GoalDoc, GOAL_BLOCKED_MARKER, type GoalRoundTicket } from '../../src/harness/goal.ts';

const TARGET = process.env.MYOS_E2E_TARGET ?? process.cwd();
const READY = (p: string) => p.includes('会话已就绪');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('fullscreen /goal: host auto-continuation, observed file stop, Ctrl-C cancels without new requests, next turn works', async () => {
  const up = await scriptedUpstream([
    { delayFirstByteMs: 100, text: '计划：先写 note.txt，再汇报。' },
    { delayFirstByteMs: 100, toolCall: { name: 'write', arguments: JSON.stringify({ path: 'note.txt', content: 'SCREEN-GOAL-729\n' }) } },
    { delayFirstByteMs: 100, text: '已写入 note.txt，请评审。' },
    { hang: true },
    { text: '下一轮可用-729' },
  ]);
  const s = new MyosSession({ target: TARGET, upstream: up });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('/goal --minutes 5 --rounds 3 写出 note.txt :: note.txt');
    await s.waitFor((p) => p.includes('已写入 note.txt') && p.includes('files-ready-review'), 20000, 'host auto-continuation stopped for file review');
    assert.equal(up.requests.length, 3, 'plan round + tool-call round + final tool-follower, no extra request');
    assert.equal(readFileSync(join(s.cwd, 'note.txt'), 'utf8'), 'SCREEN-GOAL-729\n');
    const firstGoalUser = (() => {
      const users = up.requests[0]!.messages.filter((m) => m.role === 'user');
      const last = users.at(-1);
      return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
    })();
    assert.ok(firstGoalUser.includes('写出 note.txt'));
    const secondGoalUser = (() => {
      const users = up.requests[1]!.messages.filter((m) => m.role === 'user');
      const last = users.at(-1);
      return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
    })();
    assert.ok(secondGoalUser.includes('继续目标的授权步骤'), 'second round was auto-continued by the host');

    s.submit('/goal status');
    await s.waitFor((p) => p.includes('续行 1/3') && p.includes('停止判据'), 8000, 'goal status visible');
    s.submit('/goal clear');
    await s.waitFor((p) => p.includes('目标已清除'), 8000, 'goal cleared');

    // Start a goal whose first round hangs; Ctrl-C must stop it and leave no new dispatch.
    s.submit('/goal --minutes 5 --rounds 3 取消长任务');
    const deadline = Date.now() + 15_000;
    while (up.requests.length < 4 && Date.now() < deadline) await sleep(100);
    assert.equal(up.requests.length, 4, 'hanging goal round request observed');
    await sleep(300);
    s.key('C-c');
    await s.waitFor((p) => p.includes('目标停止：已中断') || p.includes('interrupted / aborted'), 10000, 'goal interrupted notice');
    await sleep(1200);
    assert.equal(up.requests.length, 4, 'Ctrl-C must not create a follow-up goal request');
    s.submit('你好');
    await s.waitFor((p) => p.includes('下一轮可用-729'), 15000, 'next ordinary turn after goal cancel');
    assert.equal(up.requests.length, 5, 'only the new ordinary turn requested after cancel');
  } finally {
    await s.stop();
  }
});

function seedModels() {
  // Match the tmux driver's fake profile so the reopened conversation's saved
  // model resolves in the CLI registry; the seed only writes goal state and
  // never asks a model.
  const fx = fauxProvider({});
  const models = createModels();
  models.setProvider(fx.provider);
  return { models, model: { provider: 'fake', modelId: 'meta/muse-ember:floor' } };
}

test('fullscreen pending goal: recovery prompt shows it; explicit continue drives the pending round once', async () => {
  const up = await scriptedUpstream([
    { delayFirstByteMs: 100, text: '恢复轮无法继续 GOAL_BLOCKED' },
  ]);
  const s = new MyosSession({ target: TARGET, upstream: up });
  const sessionId = 'goalrec1';
  try {
    // Seed a between-round pending goal directly into this session's MYOS home
    // before the CLI starts; no task or submission exists for it.
    const home = join(s.home, '.myos-e2e-home');
    const seededModels = seedModels();
    const seeded = await openSession({ home, cwd: s.cwd, models: seededModels.models, model: seededModels.model, id: sessionId });
    const started = await seeded.goalCommand('--minutes 5 --rounds 3 写 note.txt :: note.txt');
    assert.equal(started.run, true);
    const first = await seeded.goalNextRound();
    assert.ok(first.ticket);
    const advanced = await seeded.goalAfterRound(first.ticket as GoalRoundTicket, {
      status: 'ok', answer: '计划：稍后写', runId: first.ticket!.roundId, events: [],
    });
    assert.equal(advanced.next, true);
    await seeded.close();

    s.restart(['--resume', sessionId]);
    await s.waitFor((p) => p.includes('待续目标') && p.includes('输入 continue'), 20000, 'recovery prompt lists the pending goal');
    s.submit('continue');
    await s.waitFor(READY, 20000, 'TUI ready after continue');
    await s.waitFor((p) => p.includes('blocked') && p.includes('目标停止'), 15000, 'pending goal round driven once and stopped');
    assert.equal(up.requests.length, 1, 'confirmed pending goal makes exactly one model request');
    const users = up.requests[0]!.messages.filter((m) => m.role === 'user');
    const last = users.at(-1);
    const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
    assert.ok(text.includes('写 note.txt'), 'recovered round prompt keeps the persisted objective');
    assert.ok(text.includes('GOAL_BLOCKED'));
  } finally {
    await s.stop();
  }
});

test('fullscreen Ctrl-C between goal rounds cancels the drive: no new request, interrupted notice, next input works', async () => {
  const root = mkdtempSync(join(tmpdir(), 'myos-goal-cancel-e2e-'));
  const socket = `myos-goal-cancel-${process.pid}-${Date.now()}`;
  const markerDir = join(root, 'markers');
  const script = join(root, 'tui-cancel.mjs');
  const chatUrl = new URL('../../src/tui/chat.ts', import.meta.url).href;
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(script, `import { writeFileSync } from 'node:fs';
import { startChatTui } from ${JSON.stringify(chatUrl)};
const dir = ${JSON.stringify(markerDir)};
let releaseGate;
const gate = new Promise((resolve) => { releaseGate = resolve; });
let nextCalls = 0;
const asks = [];
const logAsk = (entry) => {
  asks.push(entry);
  writeFileSync(dir + '/asks.log', asks.map((x) => JSON.stringify(x)).join('\\n'));
};
await startChatTui({
  title: 'T', home: dir, absCwd: dir, sessionId: 's1',
  ctx: {
    goal: async () => ({ run: true }),
    goalNextRound: async () => {
      nextCalls++;
      if (nextCalls === 1) return { ticket: { roundId: 'g-first', round: 0, prompt: 'GOAL_PROMPT_1', display: '目标：测试', objective: '测试' } };
      writeFileSync(dir + '/blocked', '1');
      await gate;
      return { ticket: { roundId: 'g-stale', round: 1, prompt: 'STALE_PROMPT', display: '目标续行 1/3', objective: '测试' } };
    },
    goalAfterRound: async () => ({ next: true }),
    goalAbortRound: async (_ticket, reason) => {
      writeFileSync(dir + '/abort', reason);
      releaseGate();
      return { next: false, text: '目标停止：已中断（interrupted / aborted）' };
    },
  },
  ask: async (text, _onProgress, _signal, _onTool, _onToolResult, _display, askOpts) => {
    logAsk({ kind: askOpts && askOpts.goalRound ? 'goal' : 'user', text, runId: askOpts && askOpts.runId ? askOpts.runId : '' });
    if (askOpts && askOpts.goalRound) return { ok: true, text: 'GOAL_ANSWER_1', status: 'ok', runId: askOpts.runId };
    return { ok: true, text: 'NEXT:' + text, status: 'ok' };
  },
});
`);
  const tmux = (args: string[]) => execFileSync('tmux', tmuxArgs(socket, args), {
    encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH ?? '', HOME: root, TERM: 'xterm-256color', LANG: process.env.LANG ?? 'C.UTF-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const capture = () => { try { return tmux(['capture-pane', '-t', 't', '-p']); } catch { return ''; } };
  const waitFor = async (pred: () => boolean, what: string, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return;
      await sleep(50);
    }
    throw new Error(`timeout waiting for ${what}: ${JSON.stringify(capture())}`);
  };
  const send = (text: string) => tmux(['send-keys', '-t', 't', '-l', '--', text]);
  const key = (k: string) => tmux(['send-keys', '-t', 't', k]);
  try {
    tmux([
      'new-session', '-d', '-s', 't', '-x', '80', '-y', '24', '-c', root,
      '-e', `HOME=${root}`, '-e', `TERM=xterm-256color`, '-e', `LANG=${process.env.LANG ?? 'C.UTF-8'}`, '-e', `PATH=${process.env.PATH ?? ''}`,
      process.execPath, '--experimental-strip-types', script,
    ]);
    await waitFor(() => capture().includes('会话已就绪'), 'TUI ready');
    send('/goal 测试');
    key('Enter');
    await waitFor(() => existsSync(join(markerDir, 'blocked')) && existsSync(join(markerDir, 'asks.log')), 'blocked between goal rounds');
    assert.equal(readFileSync(join(markerDir, 'asks.log'), 'utf8').split('\n').filter(Boolean).length, 1, 'only the first goal round requested before Ctrl-C');

    key('C-c');
    await waitFor(() => existsSync(join(markerDir, 'abort')) && readFileSync(join(markerDir, 'abort'), 'utf8') === 'interrupted', 'goal interrupted durably');
    await waitFor(() => capture().includes('目标停止：已中断'), 'interrupted notice visible');
    await sleep(250);
    const asksAfterAbort = readFileSync(join(markerDir, 'asks.log'), 'utf8').split('\n').filter(Boolean);
    assert.equal(asksAfterAbort.length, 1, 'stale ticket after Ctrl-C must not dispatch a new request');
    assert.ok(!asksAfterAbort.some((line) => line.includes('STALE_PROMPT')), 'stale prompt must never run');

    send('hello');
    key('Enter');
    await waitFor(() => capture().includes('NEXT:hello'), 'next ordinary input works after cancellation');
    const asksFinal = readFileSync(join(markerDir, 'asks.log'), 'utf8').split('\n').filter(Boolean);
    assert.equal(asksFinal.length, 2, 'only the next user turn requested');
    assert.ok(asksFinal.some((line) => line.includes('"kind":"user"') && line.includes('hello')));
  } finally {
    try { tmux(['kill-server']); } catch { /* already stopped */ }
    rmSync(root, { recursive: true, force: true });
  }
});


async function mutateGoalDoc(home: string, sessionId: string, mutate: (goal: any) => void): Promise<void> {
  const fx = fauxProvider({});
  const models = createModels();
  models.setProvider(fx.provider);
  const { registry } = await buildRegistry({ cwd: '/tmp' });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? '/tmp' }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } },
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    await h.commit(async (tx: any) => {
      const doc = await tx.doc(GoalDoc, sessionId, null);
      mutate(doc);
    }, BACKGROUND_CONTEXT);
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

test('fullscreen recovery prompt binds the displayed fingerprint: goal or quota change while confirming rejects with zero requests', async () => {
  const up = await scriptedUpstream([{ text: 'must not run' }]);
  const s = new MyosSession({ target: TARGET, upstream: up });
  const sessionId = 'goalrec-bind';
  try {
    const home = join(s.home, '.myos-e2e-home');
    const seededModels = seedModels();
    const seeded = await openSession({ home, cwd: s.cwd, models: seededModels.models, model: seededModels.model, id: sessionId });
    assert.equal((await seeded.goalCommand('--minutes 5 --rounds 3 写 note.txt :: note.txt')).run, true);
    const first = await seeded.goalNextRound();
    assert.ok(first.ticket);
    assert.equal((await seeded.goalAfterRound(first.ticket as GoalRoundTicket, {
      status: 'ok', answer: '计划：稍后写', runId: first.ticket!.roundId, events: [],
    })).next, true);
    await seeded.close();

    for (const [label, mutate] of [
      ['objective', (doc: any) => { doc.objective = '确认期间被改掉的目标'; }],
      ['quota', (doc: any) => { doc.until = doc.until - 60_000; doc.minutes = 1; doc.rounds = doc.rounds + 1; }],
      ['dispatched', (doc: any) => { doc.dispatched = (doc.dispatched ?? 0) + 1; }],
    ] as const) {
      s.restart(['--resume', sessionId]);
      await s.waitFor((p) => p.includes('待续目标') && p.includes('输入 continue'), 20000, `${label}: recovery prompt lists pending goal`);
      // The prompt is waiting on stdin: change the durable goal/quota now,
      // exactly as another process could while the user reads the prompt.
      await mutateGoalDoc(home, sessionId, mutate);
      s.retainPaneOnExit();
      s.submit('continue');
      await s.waitFor(() => s.exitStatus() !== undefined, 15000, `${label}: CLI blocks stale confirmation`);
      assert.equal(s.exitStatus(), 3, `${label}: stale confirmation exits 3, pane:\n${s.capture()}`);
      const pane = s.capture();
      assert.match(pane, /变化|过期|拒绝/, `${label}: rejection explains changed confirmation, pane:\n${pane}`);
      assert.equal(up.requests.length, 0, `${label}: rejected confirmation makes zero upstream requests`);
    }
  } finally {
    await s.stop();
  }
});

test('exhausted pending without submission cannot dispatch; submitted round still settles offline', async () => {
  // Offline guard check on the durable goal document: a pending round that
  // was never submitted must respect the persisted dispatched budget,
  // while an already submitted round settles without a new request.
  const blockedModels = () => {
    const fx = fauxProvider({});
    const models = createModels();
    models.setProvider(fx.provider);
    const m = fx.getModel();
    fx.setResponses([async () => fauxAssistantMessage([fauxText(`无法继续 ${GOAL_BLOCKED_MARKER}`)])]);
    return { faux: fx, models, model: { provider: m.provider, modelId: m.id } };
  };
  // Case A: distinguish unused reservations from missing admission records.
  for (const missingAdmission of [false, true]) {
    const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-exhaust-'));
    const home = mkdtempSync(join(tmpdir(), 'myos-goal-exhaust-home-'));
    const fx = blockedModels();
    let session: Awaited<ReturnType<typeof openSession>> | undefined;
    let reopened: Awaited<ReturnType<typeof openSession>> | undefined;
    try {
      session = await openSession({ home, cwd, models: fx.models, model: fx.model });
      const sessionId = session.id;
      assert.equal((await session.goalCommand('--minutes 5 --rounds 1 耗尽待续目标')).run, true);
      const first = await session.goalNextRound();
      assert.ok(first.ticket);
      assert.equal((await session.goalAfterRound(first.ticket as GoalRoundTicket, {
        status: 'ok', answer: '计划：稍后继续', runId: first.ticket!.roundId, events: [],
      })).next, true);
      const pending = (await session.goalStatus()).pendingRoundId;
      assert.ok(pending);
      await session.close();
      session = undefined;
      await mutateGoalDoc(home, sessionId, (doc: any) => {
        doc.dispatched = 2;
        if (missingAdmission) doc.dispatchedRoundId = pending;
      });
      reopened = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId, recoveryDecision: { action: 'continue' } });
      const next = await reopened.goalNextRound();
      assert.equal(next.ticket, undefined, 'exhausted pending without submission must not dispatch a ticket');
      assert.ok(((next.text ?? '') + JSON.stringify(next)).length > 0);
      assert.equal(fx.faux.state.callCount, 0, 'blocked dispatch makes zero model requests');
      const st = await reopened.goalStatus();
      assert.equal(st.state, missingAdmission ? 'paused' : 'limit');
      if (missingAdmission) assert.match(next.text ?? '', /无法确认/);
      assert.equal(st.pendingRoundId, missingAdmission ? pending : undefined);
      await reopened.close();
      reopened = undefined;
    } finally {
      await session?.close().catch(() => {});
      await reopened?.close().catch(() => {});
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }
  // Case B: the same exhausted budget must not block offline settlement of
  // a round whose submission already committed its answer.
  {
    const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-exhaust-'));
    const home = mkdtempSync(join(tmpdir(), 'myos-goal-exhaust-home-'));
    const fx = blockedModels();
    let session: Awaited<ReturnType<typeof openSession>> | undefined;
    let reopened: Awaited<ReturnType<typeof openSession>> | undefined;
    try {
      session = await openSession({ home, cwd, models: fx.models, model: fx.model });
      const sessionId = session.id;
      assert.equal((await session.goalCommand('--minutes 5 --rounds 1 已提交结算')).run, true);
      const ticket = (await session.goalNextRound()).ticket as GoalRoundTicket;
      const asked = await session.ask(ticket.prompt, { runId: ticket.roundId, goalRoundId: ticket.roundId });
      assert.equal(asked.status, 'ok');
      assert.equal(fx.faux.state.callCount, 1);
      // Crash window: the durable answer exists but goalAfterRound never ran.
      await session.close();
      session = undefined;
      await mutateGoalDoc(home, sessionId, (doc: any) => { doc.dispatched = 2; });
      reopened = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId, recoveryDecision: { action: 'continue' } });
      assert.equal(fx.faux.state.callCount, 1, 'reopen itself makes zero requests');
      const next = await reopened.goalNextRound();
      assert.equal(next.ticket, undefined, 'committed answer settles offline without a new ticket');
      assert.equal(fx.faux.state.callCount, 1, 'offline settlement makes zero new requests');
      const st = await reopened.goalStatus();
      assert.equal(st.state, 'blocked', `submitted blocked answer still settles, got ${st.state}`);
      assert.equal(st.pendingRoundId, undefined);
      await reopened.close();
      reopened = undefined;
    } finally {
      await session?.close().catch(() => {});
      await reopened?.close().catch(() => {});
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }
});

const PLAIN_CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

function runPlainCli(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; input: string; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI timeout\nstdout=${stdout}\nstderr=${stderr}`)); }, opts.timeoutMs ?? 30_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }); });
    child.stdin.end(opts.input);
  });
}

test('different CLI processes with --rounds 1 GOAL_BLOCKED resume twice but dispatch only two rounds total', async () => {
  // Offline cross-process budget check through the real plain CLI: each
  // process is a fresh OS child and resumes the same session by id, so the
  // persisted dispatched count is the only thing shared between them.
  const up = await scriptedUpstream([
    { text: `无法继续 ${GOAL_BLOCKED_MARKER}` },
    { text: `还是无法继续 ${GOAL_BLOCKED_MARKER}` },
  ]);
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-xproc-'));
  try {
    const relay = { provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${up.port}/v1`, thinking: 'low' };
    const weak = { ...relay, model: 'fake-weak', thinkingLevels: ['off', 'low', 'high'] };
    const strong = { ...relay, model: 'fake-strong' };
    const profile = join(cwd, 'profile.json');
    const myosHome = join(cwd, 'myos-home');
    writeFileSync(profile, JSON.stringify({
      profile: 1, id: 'test', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
    }));
    const env = {
      ...process.env, HOME: cwd, MYOS_HOME: myosHome, LAB_API_KEY: 'unused',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    };
    const baseArgs = [PLAIN_CLI, '--plain', '--no-memory', '--profile', profile, '--home', myosHome];
    const first = await runPlainCli(baseArgs, { cwd, env, input: '/goal --minutes 5 --rounds 1 跨进程阻塞目标\n/exit\n' });
    assert.equal(first.code, 0, `first CLI exited ${first.code}: ${first.stderr}`);
    assert.equal(up.requests.length, 1, 'first process dispatches only the first round');
    assert.match(first.stdout, /blocked/);
    const sessionId = currentSession(myosHome);
    assert.ok(sessionId, `first process must leave a current session, got ${first.stdout}`);
    const second = await runPlainCli([...baseArgs, '--resume', sessionId!], { cwd, env, input: '/goal resume\n/exit\n' });
    assert.equal(second.code, 0, `second CLI exited ${second.code}: ${second.stderr}`);
    assert.equal(up.requests.length, 2, 'second process dispatches the single remaining continuation');
    assert.match(second.stdout, /blocked/);
    const third = await runPlainCli([...baseArgs, '--resume', sessionId!], { cwd, env, input: '/goal resume\n/exit\n' });
    assert.equal(third.code, 0, `third CLI exited ${third.code}: ${third.stderr}`);
    assert.equal(up.requests.length, 2, 'third process makes zero requests after the --rounds 1 budget is spent');
    assert.match(third.stdout, /轮次/);
  } finally {
    await up.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
