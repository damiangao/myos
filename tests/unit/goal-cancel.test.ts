/**
 * Goal cancellation lifecycle regressions (offline):
 * Ctrl-C/SIGINT must cancel the whole driveGoal lifecycle, including the gap
 * between a finished ask and the next ticket, without dispatching a new
 * request; the goal stops durably and the next user input still works.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { runGoalLoop } from '../../src/harness/goal.ts';

const PLAIN = new URL('../../src/tui/plain.ts', import.meta.url).pathname;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

test('runGoalLoop abort while goalNextRound is blocked between rounds persists interruption and makes no new request', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-cancel-'));
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-cancel-home-'));
  const fx = fauxModels();
  fx.faux.setResponses([
    async () => fauxAssistantMessage([fauxText('计划：下一步写 note.txt')]),
    async () => fauxAssistantMessage([fauxText('下一轮可用')]),
    async () => fauxAssistantMessage([fauxText('must not be requested as goal')]),
  ]);
  let session: HarnessSession | undefined;
  let reopened: HarnessSession | undefined;
  try {
    session = await openSession({ home, cwd, models: fx.models, model: fx.model });
    const sessionId = session.id;
    await session.goalCommand('--minutes 5 --rounds 3 阻塞轮间取消');
    const ctl = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let blocked = false;
    let nextCalls = 0;
    const notices: string[] = [];
    const loop = runGoalLoop({
      goalNextRound: async () => {
        nextCalls++;
        if (nextCalls === 2) { blocked = true; await gate; }
        return session!.goalNextRound();
      },
      goalAfterRound: (ticket, outcome) => session!.goalAfterRound(ticket, outcome),
      goalAbortRound: (ticket, reason) => session!.goalAbortRound(ticket, reason),
    }, async (prompt, display, opts) => {
      const r = await session!.ask(prompt, {
        runId: opts.runId, goalRoundId: opts.runId, displayText: display, signal: opts.signal,
      });
      return { ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage };
    }, (line) => notices.push(line), ctl.signal);

    for (let i = 0; i < 200 && !blocked; i++) await sleep(10);
    assert.equal(blocked, true, 'second round ticket lookup must be blocked between rounds');
    assert.equal(fx.faux.state.callCount, 1, 'only the first round requested');

    ctl.abort();
    await Promise.race([
      loop,
      sleep(2000).then(() => { throw new Error('runGoalLoop did not stop on abort while blocked'); }),
    ]);
    assert.equal(fx.faux.state.callCount, 1, 'abort between rounds must not dispatch the next request');
    release();
    await sleep(150);
    assert.equal(fx.faux.state.callCount, 1, 'a stale ticket resolving after abort must not dispatch');

    let st = await session.goalStatus();
    assert.equal(st.state, 'interrupted');
    assert.equal(st.reason, 'aborted');
    assert.equal(st.pendingRoundId, undefined, 'the pending round is cleared durably');
    await session.close();
    session = undefined;

    reopened = await openSession({ home, cwd, models: fx.models, model: fx.model, id: sessionId });
    st = await reopened.goalStatus();
    assert.equal(st.state, 'interrupted', 'interrupted state persists across reopen');
    assert.equal(st.pendingRoundId, undefined);
    const next = await reopened.ask('你好');
    assert.equal(next.status, 'ok');
    assert.equal(next.answer, '下一轮可用', 'next ordinary input works without a hidden goal request');
    assert.equal(fx.faux.state.callCount, 2, 'only the ordinary turn requested');
    assert.equal((await reopened.goalStatus()).state, 'interrupted');
  } finally {
    await session?.close().catch(() => {});
    await reopened?.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

function waitForOutput(read: () => string, pred: (out: string) => boolean, what: string, ms = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      if (pred(read())) { resolve(); return; }
      if (Date.now() > deadline) { reject(new Error(`timeout waiting for ${what}: ${JSON.stringify(read())}`)); return; }
      setTimeout(tick, 20);
    };
    tick();
  });
}

test('plain SIGINT between goal rounds cancels the drive without closing the REPL; next input works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'myos-goal-plain-cancel-'));
  const childFile = join(dir, 'child.mjs');
  writeFileSync(childFile, `import { startPlain } from 'file://${PLAIN}';
let gateResolve;
const gate = new Promise((resolve) => { gateResolve = resolve; });
let nextCalls = 0;
let abortReason = '';
await startPlain({
  title: 'T', home: '/tmp',
  ctx: {
    goal: async () => ({ run: true }),
    goalNextRound: async () => {
      nextCalls++;
      if (nextCalls === 1) return { ticket: { roundId: 'g-first', round: 0, prompt: 'GOAL_PROMPT_1', display: '目标：测试', objective: '测试' } };
      process.stdout.write('ROUND_BLOCKED\\n');
      await gate;
      return { ticket: { roundId: 'g-stale', round: 1, prompt: 'STALE_PROMPT', display: '目标续行 1/3', objective: '测试' } };
    },
    goalAfterRound: async () => ({ next: true }),
    goalAbortRound: async (_ticket, reason) => {
      abortReason = reason;
      process.stdout.write('ABORT_ROUND:' + reason + '\\n');
      gateResolve();
      return { next: false, text: '目标停止：已中断（interrupted / aborted）' };
    },
  },
  ask: async (text, _onDelta, _signal, _onTool, _onToolResult, _display, askOpts) => {
    process.stdout.write('ASK:' + text + ':' + (askOpts && askOpts.runId ? askOpts.runId : '-') + '\\n');
    if (askOpts && askOpts.goalRound) return { ok: true, text: '计划：稍后', status: 'ok', runId: askOpts.runId };
    return { ok: true, text: 'NEXT:' + text, status: 'ok' };
  },
});
process.stdout.write('REPL_DONE:' + abortReason + '\\n');
`);
  const child = spawn(process.execPath, ['--experimental-strip-types', childFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { err += String(d); });
  try {
    child.stdin.write('/goal 测试\n');
    await waitForOutput(() => out, (s) => s.includes('ROUND_BLOCKED'), 'blocked between rounds');
    assert.equal(out.split('ASK:').length - 1, 1, `only first goal ask ran before SIGINT: ${JSON.stringify(out)}`);
    child.kill('SIGINT');
    await waitForOutput(() => out, (s) => s.includes('ABORT_ROUND:interrupted'), 'goal abort persisted');
    await sleep(150);
    assert.ok(!out.includes('STALE_PROMPT'), 'a stale ticket released after abort must not dispatch');
    assert.equal(out.split('ASK:').length - 1, 1, `no new goal request after SIGINT: ${JSON.stringify(out)}`);
    child.stdin.write('hello\n');
    await waitForOutput(() => out, (s) => s.includes('NEXT:hello'), 'next plain input');
    assert.ok(out.includes('目标停止：已中断'), 'interrupted notice printed');
    assert.equal(out.split('ASK:').length - 1, 2, `only next ordinary input requested: ${JSON.stringify(out)}`);
    child.stdin.write('/exit\n');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`plain child did not exit; out=${out} err=${err}`)); }, 5000);
      child.once('exit', (code) => { clearTimeout(timer); assert.equal(code, 0, `plain child exited ${code}: ${err}`); resolve(); });
    });
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});
