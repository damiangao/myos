/**
 * Real plain-mode CLI regressions (offline, loopback fake upstream):
 * explicit background delegation returns a stable id immediately, the main
 * session accepts new input while the child is still running, progress/result
 * refs/completion notices are visible and attributable, `/delegate cancel`
 * stops the child, and a Goal round with a pending background job pauses
 * instead of releasing early.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstream, type ScriptEntry } from '../e2e/fake-upstream.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

interface CliRun {
  child: ChildProcessWithoutNullStreams;
  stdout(): string;
  stderr(): string;
  send(line: string): void;
  waitFor(stdoutPattern: RegExp, label: string, timeoutMs?: number): Promise<void>;
  waitExit(timeoutMs?: number): Promise<number | null>;
}

function startCli(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): CliRun {
  const child = spawn(process.execPath, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { err += String(d); });
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    send: (line) => { child.stdin.write(line + '\n'); },
    async waitFor(pattern: RegExp, label: string, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pattern.test(out)) return;
        if (child.exitCode !== null) throw new Error(`CLI exited ${child.exitCode} before ${label}\nstdout=${out}\nstderr=${err}`);
        await sleep(25);
      }
      throw new Error(`timed out waiting for ${label} (${pattern})\nstdout=${out}\nstderr=${err}`);
    },
    async waitExit(timeoutMs = 10_000) {
      return await new Promise<number | null>((resolve, reject) => {
        if (child.exitCode !== null) { resolve(child.exitCode); return; }
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI exit timeout\nstdout=${out}\nstderr=${err}`)); }, timeoutMs);
        child.once('close', (code) => { clearTimeout(timer); resolve(code); });
      });
    },
  };
}

function makeProfile(cwd: string, upPort: number): string {
  const relay = {
    provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeyEnv: 'LAB_API_KEY', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
  };
  const weak = { ...relay, model: 'fake-weak', thinking: 'low' };
  const strong = { ...relay, model: 'fake-strong', thinking: 'high' };
  const profile = join(cwd, 'profile.json');
  writeFileSync(profile, JSON.stringify({
    profile: 1, id: 'bg-cli', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
    roles: { scout: { model: 'weak', thinking: 'low' }, reviewer: { model: 'strong', thinking: 'high' } },
  }));
  return profile;
}

test('plain CLI background delegate: immediate stable id, main input continues, progress/status/notice/cancel work', { timeout: 60_000 }, async (t) => {
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>((resolve) => { releaseSearch = resolve; });
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
  let startParentCalls = 0;
  let cancelParentCalls = 0;
  let searchChildRequests = 0;
  let slowChildRequests = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const users = messages.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = messages.filter((m) => m?.role === 'tool').map(messageText).join('\n');
    if (lastUser.includes('CLI_BG_SEARCH')) {
      searchChildRequests += 1;
      if (!toolText.includes('cli-progress-731')) {
        return { toolCall: { name: 'report_progress', arguments: JSON.stringify({ text: 'cli-progress-731' }) } };
      }
      await searchGate;
      return { text: 'CLI_BG_RESULT_731' };
    }
    if (lastUser.includes('CLI_BG_SLOW')) {
      slowChildRequests += 1;
      await Promise.race([slowGate, sleep(1500)]);
      return { text: 'CLI_SLOW_SHOULD_NOT_FINISH' };
    }
    if (lastUser.includes('CLI_START_BG')) {
      startParentCalls += 1;
      if (startParentCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({
              background: true,
              tasks: [{ id: 'search', task: 'CLI_BG_SEARCH 定位', deliverables: ['入口'], forbidden: ['AGENTS.md'], role: 'scout' }],
            }),
          },
        };
      }
      return { text: 'CLI_MAIN_BG_READY_731' };
    }
    if (lastUser.includes('CLI_MAIN_SECOND')) return { text: 'CLI_MAIN_SECOND_OK_731' };
    if (lastUser.includes('CLI_START_CANCEL')) {
      cancelParentCalls += 1;
      if (cancelParentCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({ background: true, tasks: [{ id: 'slow', task: 'CLI_BG_SLOW 慢任务', role: 'scout' }] }),
          },
        };
      }
      return { text: 'CLI_CANCEL_READY_731' };
    }
    throw new Error(`unexpected CLI request lastUser=${lastUser.slice(0, 100)} toolText=${toolText.slice(0, 100)}`);
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-bg-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = makeProfile(cwd, up.port);
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const run = startCli([cli, '--plain', '--no-memory', '--profile', profile], { cwd, env });
  try {
    await run.waitFor(/MYOS ·/, 'plain title');
    run.send('CLI_START_BG');
    await run.waitFor(/CLI_MAIN_BG_READY_731/, 'background handoff result');
    const idMatch = /\[(bg-[0-9a-f]{8})\b/.exec(run.stdout());
    assert.ok(idMatch, `stable background job id shown:\n${run.stdout()}`);
    const jobId = idMatch![1]!;
    assert.match(run.stdout(), /后台委派 search\/scout/);

    // Main session accepts new input while the child final response is gated.
    run.send('CLI_MAIN_SECOND');
    await run.waitFor(/CLI_MAIN_SECOND_OK_731/, 'second main input answered while child runs');
    assert.equal(searchChildRequests >= 1, true);
    assert.ok(!run.stdout().includes('CLI_BG_RESULT_731'), 'child result not completed before the gate');

    // Wait for the child progress round, then query the running job.
    for (let i = 0; i < 100 && searchChildRequests < 2; i++) await sleep(20);
    assert.equal(searchChildRequests, 2, 'child submitted report_progress then is waiting on its answer');
    run.send('/delegate list');
    await run.waitFor(new RegExp(`${jobId}[^\\n]*running[^\\n]*cli-progress-731`), 'list shows running progress and id');
    assert.match(run.stdout(), new RegExp(`父轮次=r-[0-9a-f]{8}`));

    // Completion notice is printed live from the durable job state.
    releaseSearch();
    await run.waitFor(new RegExp(`✓ 后台委派 ${jobId}（search/scout）完成：CLI_BG_RESULT_731`), 'completion notice printed');
    run.send(`/delegate status ${jobId}`);
    await run.waitFor(/结果：CLI_BG_RESULT_731/, 'status shows result');
    const statusStart = run.stdout().lastIndexOf(`后台任务 ${jobId}`);
    const statusText = run.stdout().slice(statusStart);
    assert.match(statusText, /状态：ok（完成）/);
    assert.match(statusText, /父轮次=/);
    assert.match(statusText, /结果引用=conv:/);

    // Cancel a second background job: child stops with no further request.
    run.send('CLI_START_CANCEL');
    await run.waitFor(/CLI_CANCEL_READY_731/, 'second background handoff');
    const ids = [...run.stdout().matchAll(/\[(bg-[0-9a-f]{8})\b/g)].map((m) => m[1]!);
    const slowId = ids[ids.length - 1]!;
    assert.notEqual(slowId, jobId);
    for (let i = 0; i < 100 && slowChildRequests < 1; i++) await sleep(20);
    assert.equal(slowChildRequests, 1, 'slow child started');
    run.send(`/delegate cancel ${slowId}`);
    await run.waitFor(new RegExp(`已停止后台任务 ${slowId}（已取消）`), 'cancel confirmation');
    releaseSlow();
    await sleep(250);
    assert.equal(slowChildRequests, 1, 'cancelled child issued no further request');
    await run.waitFor(new RegExp(`⏸ 后台委派 ${slowId}（slow/scout）已取消`), 'cancel notice');
    run.send(`/delegate status ${slowId}`);
    await run.waitFor(/状态：aborted（已取消）/, 'cancelled status');

    run.send('/exit');
    const code = await run.waitExit();
    assert.equal(code, 0, `CLI exited ${code}: ${run.stderr()}`);
  } finally {
    releaseSearch();
    releaseSlow();
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
  }
});

test('plain CLI Goal: background delegate waits, foreground stays free, and all-success auto-continues once', { timeout: 60_000 }, async (t) => {
  let goalParentCalls = 0;
  let continuationRequests = 0;
  let childRequests = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const users = messages.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    if (lastUser.includes('CLI_GOAL_CHILD')) {
      childRequests += 1;
      await sleep(1200);
      return { text: 'GOAL_CHILD_DONE' };
    }
    if (lastUser.includes('继续目标的授权步骤')) {
      continuationRequests += 1;
      return { text: 'CLI_GOAL_CONTINUED GOAL_REVIEW' };
    }
    if (lastUser.includes('CLI_GOAL_BG')) {
      goalParentCalls += 1;
      if (goalParentCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({ background: true, tasks: [{ id: 'goaljob', task: 'CLI_GOAL_CHILD', role: 'scout' }] }),
          },
        };
      }
      return { text: 'CLI_GOAL_WAITING' };
    }
    throw new Error(`unexpected Goal request lastUser=${lastUser.slice(0, 100)}`);
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-bg-goal-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = makeProfile(cwd, up.port);
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const run = startCli([cli, '--plain', '--no-memory', '--profile', profile], { cwd, env });
  try {
    await run.waitFor(/MYOS ·/, 'plain title');
    run.send('/goal --minutes 5 --rounds 2 CLI_GOAL_BG 后台调查');
    await run.waitFor(/目标等待后台委派：bg-[0-9a-f]{8}/, 'goal waits for background delegate');
    const idMatch = /\[(bg-[0-9a-f]{8})\b/.exec(run.stdout());
    assert.ok(idMatch, `background job id present:\n${run.stdout()}`);
    assert.ok(!run.stdout().includes('目标停止：等待或核查委派结果'), 'Goal no longer stops immediately on a live background handoff');
    assert.ok(!run.stdout().includes('目标停止：待人评审'), 'Goal must not release early as review');
    assert.equal(continuationRequests, 0, 'no continuation while the child is still running');

    // The host wakes only after the child finishes and dispatches one continuation round.
    await run.waitFor(/CLI_GOAL_CONTINUED/, 'Goal auto-continuation after background success', 25_000);
    await run.waitFor(/目标停止：待人评审/, 'continuation stops at GOAL_REVIEW');
    assert.equal(continuationRequests, 1, 'all-success background wait woke exactly one continuation round');
    assert.equal(goalParentCalls, 2, 'first goal round parent requests only');
    assert.equal(childRequests, 1, 'background child made one request');
    run.send('/exit');
    const code = await run.waitExit();
    assert.equal(code, 0, `CLI exited ${code}: ${run.stderr()}`);
  } finally {
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
  }
});

test('plain CLI Goal: GOAL_BLOCKED in a live-background round stops at once and background release makes zero new requests', { timeout: 60_000 }, async (t) => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let goalParentCalls = 0;
  let continuationRequests = 0;
  let childRequests = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const users = messages.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    if (lastUser.includes('CLI_BLOCKED_CHILD')) {
      childRequests += 1;
      await childGate;
      return { text: 'CLI_BLOCKED_CHILD_DONE' };
    }
    if (lastUser.includes('继续目标的授权步骤')) {
      continuationRequests += 1;
      return { text: 'UNEXPECTED_BLOCKED_CONTINUE' };
    }
    if (lastUser.includes('CLI_BLOCKED_GOAL')) {
      goalParentCalls += 1;
      if (goalParentCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({ background: true, tasks: [{ id: 'blockedjob', task: 'CLI_BLOCKED_CHILD', role: 'scout' }] }),
          },
        };
      }
      return { text: 'CLI_BLOCKED_WAITING GOAL_BLOCKED' };
    }
    throw new Error(`unexpected blocked goal request lastUser=${lastUser.slice(0, 100)}`);
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-bg-goal-blocked-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = makeProfile(cwd, up.port);
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const run = startCli([cli, '--plain', '--no-memory', '--profile', profile], { cwd, env });
  try {
    await run.waitFor(/MYOS ·/, 'plain title');
    run.send('/goal --minutes 5 --rounds 2 CLI_BLOCKED_GOAL 后台调查');
    await run.waitFor(/目标停止：已阻塞/, 'goal stops as blocked instead of waiting for the background job');
    assert.match(run.stdout(), /GOAL_BLOCKED/);
    assert.ok(!run.stdout().includes('目标等待后台委派'), 'a blocked round must not enter background waiting');
    assert.equal(continuationRequests, 0, 'no continuation while the child is still gated');
    for (let i = 0; i < 100 && childRequests < 1; i++) await sleep(20);
    assert.equal(childRequests, 1, 'background child started and is gated');
    const requestsBeforeRelease = up.requests.length;
    releaseChild();
    await run.waitFor(/✓ 后台委派 bg-[0-9a-f]{8}（blockedjob\/scout）完成：CLI_BLOCKED_CHILD_DONE/, 'background completion notice after the blocked stop');
    await sleep(1200);
    assert.equal(up.requests.length, requestsBeforeRelease, 'background release after GOAL_BLOCKED makes zero new model requests');
    assert.equal(continuationRequests, 0, 'background success must not resurrect a blocked goal');
    assert.equal(goalParentCalls, 2, 'only the first goal round parent requests ran');
    assert.ok(!run.stdout().includes('UNEXPECTED_BLOCKED_CONTINUE'), 'no continuation answer was shown');
    run.send('/exit');
    const code = await run.waitExit();
    assert.equal(code, 0, `CLI exited ${code}: ${run.stderr()}`);
  } finally {
    releaseChild();
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
  }
});

test('plain CLI Goal: foreground message arrives while waiting, is answered, and pauses the goal without dispatch', { timeout: 60_000 }, async (t) => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let continuationRequests = 0;
  let goalParentCalls = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const users = messages.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    if (lastUser.includes('CLI_FG_CHILD')) {
      await Promise.race([childGate, sleep(5000)]);
      return { text: 'FG_CHILD_DONE' };
    }
    if (lastUser.includes('继续目标的授权步骤')) {
      continuationRequests += 1;
      return { text: 'UNEXPECTED_FG_CONTINUE' };
    }
    if (lastUser.includes('CLI_FG_MESSAGE')) return { text: 'CLI_FG_ANSWER' };
    if (lastUser.includes('CLI_FG_GOAL')) {
      goalParentCalls += 1;
      if (goalParentCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({ background: true, tasks: [{ id: 'fgjob', task: 'CLI_FG_CHILD', role: 'scout' }] }),
          },
        };
      }
      return { text: 'CLI_FG_WAITING' };
    }
    throw new Error(`unexpected foreground goal request lastUser=${lastUser.slice(0, 100)}`);
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-bg-goal-fg-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = makeProfile(cwd, up.port);
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const run = startCli([cli, '--plain', '--no-memory', '--profile', profile], { cwd, env });
  try {
    await run.waitFor(/MYOS ·/, 'plain title');
    run.send('/goal --minutes 5 --rounds 2 CLI_FG_GOAL 后台调查');
    await run.waitFor(/目标等待后台委派：bg-[0-9a-f]{8}/, 'goal waiting for background delegate');
    run.send('CLI_FG_MESSAGE');
    await run.waitFor(/CLI_FG_ANSWER/, 'foreground message answered while goal waits');
    run.send('/goal status');
    await run.waitFor(/新指令优先，原目标待确认/, 'new input paused the waiting goal');
    releaseChild();
    await sleep(700);
    assert.equal(continuationRequests, 0, 'user change of intent prevents background wake dispatch');
    run.send('/exit');
    const code = await run.waitExit();
    assert.equal(code, 0, `CLI exited ${code}: ${run.stderr()}`);
  } finally {
    releaseChild();
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
  }
});
