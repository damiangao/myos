/**
 * Real plain-mode CLI regressions for background bidirectional collaboration
 * (offline, loopback fake upstream): a background child asks its parent, the
 * CLI user replies and guides by job id + question sequence, the child sees
 * both and completes, and a Goal wakes once to answer a child question via
 * delegate_reply before continuing once for the result.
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
    profile: 1, id: 'collab-cli', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
    roles: { scout: { model: 'weak', thinking: 'low' } },
  }));
  return profile;
}

function cliEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
}

test('plain CLI background collaboration: question notice, CLI guide, CLI reply, status, terminal refusal', { timeout: 60_000 }, async (t) => {
  let mainCalls = 0;
  let childCalls = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const users = messages.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const allText = messages.map(messageText).join('\n');
    const toolText = messages.filter((m) => m?.role === 'tool').map(messageText).join('\n');
    if (lastUser.includes('CLI_COLLAB_MAIN')) {
      mainCalls += 1;
      if (mainCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({
              background: true,
              tasks: [{ id: 'cliask', task: 'CLI_COLLAB_CHILD 定位', role: 'scout' }],
            }),
          },
        };
      }
      return { text: 'CLI_MAIN_READY_842' };
    }
    if (allText.includes('CLI_COLLAB_CHILD')) {
      childCalls += 1;
      if (!allText.includes('CLI_PARENT_ANSWER_842')) {
        return { toolCall: { name: 'ask_parent', arguments: JSON.stringify({ text: 'CLI_CHILD_QUESTION_842' }) } };
      }
      return { text: allText.includes('CLI_PARENT_GUIDE_842') ? 'CLI_CHILD_GUIDED_842' : 'CLI_CHILD_UNGUIDED_842' };
    }
    throw new Error(`unexpected CLI collaboration request lastUser=${lastUser.slice(0, 120)} tool=${toolText.slice(0, 120)}`);
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-collab-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = makeProfile(cwd, up.port);
  const run = startCli([cli, '--plain', '--no-memory', '--profile', profile], { cwd, env: cliEnv(cwd) });
  try {
    await run.waitFor(/MYOS ·/, 'plain title');
    run.send('CLI_COLLAB_MAIN');
    await run.waitFor(/CLI_MAIN_READY_842/, 'background handoff result');
    await run.waitFor(/？ 后台委派 (bg-[0-9a-f]{8})（cliask\/scout）提问 #1：CLI_CHILD_QUESTION_842/, 'question notice with job and sequence');
    const jobId = /？ 后台委派 (bg-[0-9a-f]{8})/.exec(run.stdout())![1]!;
    assert.ok(run.stdout().includes(`/delegate reply ${jobId} 1`), 'question notice shows the CLI reply form');

    run.send(`/delegate guide ${jobId} CLI_PARENT_GUIDE_842`);
    await run.waitFor(new RegExp(`已向后台任务 ${jobId} 下发引导（交接序号 #2），只送一次`), 'CLI guide handoff');

    run.send(`/delegate reply ${jobId} 1 CLI_PARENT_ANSWER_842`);
    await run.waitFor(new RegExp(`已答复后台任务 ${jobId} 问题 #1（交接序号 #3），只送一次`), 'CLI reply handoff');
    await run.waitFor(new RegExp(`✓ 后台委派 ${jobId}（cliask/scout）完成：CLI_CHILD_GUIDED_842`), 'guided child completion notice');
    assert.equal(typeof jobId, 'string');

    run.send(`/delegate status ${jobId}`);
    await run.waitFor(/结果：CLI_CHILD_GUIDED_842/, 'status shows guided result');
    const statusBlock = run.stdout().slice(run.stdout().lastIndexOf(`后台任务 ${jobId}`));
    assert.match(statusBlock, /交接记录/);
    assert.match(statusBlock, /question\(answered\)/);
    assert.match(statusBlock, /guide\(delivered\)/);
    assert.match(statusBlock, /answer\(delivered\)/);

    // Terminal jobs refuse late reply/guide without another child request.
    run.send(`/delegate reply ${jobId} 1 DUPLICATE_ANSWER`);
    await run.waitFor(new RegExp(`后台任务 ${jobId} 已终止（完成），不再下发答复`), 'terminal reply refused');
    run.send(`/delegate guide ${jobId} LATE_GUIDE`);
    await run.waitFor(new RegExp(`后台任务 ${jobId} 已终止（完成），不再下发引导`), 'terminal guide refused');
    await sleep(250);
    assert.equal(mainCalls, 2, 'main turn issued only its delegate round and answer');
    assert.equal(childCalls, 2, 'child resumed once for the parent answer plus guide');
    assert.equal(up.requests.length, 4, 'real requests: main delegate+answer and child question+guided answer');
    run.send('/exit');
    const code = await run.waitExit();
    assert.equal(code, 0, `CLI exited ${code}: ${run.stderr()}`);
  } finally {
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
  }
});

test('plain CLI Goal: a child question wakes the parent once, delegate_reply answers, then one result continuation stops', { timeout: 60_000 }, async (t) => {
  let goalMainCalls = 0;
  let childCalls = 0;
  let questionRounds = 0;
  let resultRounds = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const users = messages.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const allText = messages.map(messageText).join('\n');
    const toolText = messages.filter((m) => m?.role === 'tool').map(messageText).join('\n');
    if (lastUser.includes('继续目标的授权步骤')) {
      if (lastUser.includes('后台子任务待答复问题')) {
        if (!toolText.includes('已答复后台任务')) {
          const m = /任务 (bg-[0-9a-f]{8}) 问题序号 #1/.exec(lastUser);
          if (!m) throw new Error(`goal prompt lacks job+seq: ${lastUser.slice(0, 300)}`);
          questionRounds += 1;
          return { toolCall: { name: 'delegate_reply', arguments: JSON.stringify({ id: m[1], seq: 1, text: 'CLI_GOAL_ANSWER_842' }) } };
        }
        return { text: '已答复问题' };
      }
      resultRounds += 1;
      return { text: 'CLI_GOAL_RESULT_842 GOAL_REVIEW' };
    }
    if (lastUser.includes('CLI_GOAL_COLLAB_CHILD')) {
      childCalls += 1;
      if (!allText.includes('CLI_GOAL_ANSWER_842')) {
        return { toolCall: { name: 'ask_parent', arguments: JSON.stringify({ text: 'CLI_GOAL_Q_842' }) } };
      }
      return { text: 'CLI_GOAL_CHILD_DONE_842' };
    }
    if (lastUser.includes('CLI_GOAL_COLLAB_MAIN')) {
      goalMainCalls += 1;
      if (goalMainCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({
              background: true,
              tasks: [{ id: 'goalcli', task: 'CLI_GOAL_COLLAB_CHILD 后台提问', role: 'scout' }],
            }),
          },
        };
      }
      return { text: 'CLI_GOAL_WAITING_842' };
    }
    throw new Error(`unexpected Goal collaboration request lastUser=${lastUser.slice(0, 120)} prompt=${allText.slice(-200)}`);
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-collab-goal-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = makeProfile(cwd, up.port);
  const run = startCli([cli, '--plain', '--no-memory', '--profile', profile], { cwd, env: cliEnv(cwd) });
  try {
    await run.waitFor(/MYOS ·/, 'plain title');
    run.send('/goal --minutes 5 --rounds 3 CLI_GOAL_COLLAB_MAIN 后台提问');
    await run.waitFor(/目标等待后台委派：bg-[0-9a-f]{8}/, 'goal waits for background delegate');
    await run.waitFor(/目标唤醒父会话答复一次/, 'question wake notice');
    await run.waitFor(/目标继续等待后台委派/, 'goal returns to waiting after answering');
    await run.waitFor(/CLI_GOAL_RESULT_842/, 'result continuation after child completion', 25_000);
    await run.waitFor(/目标停止：待人评审/, 'goal stops at review');
    assert.equal(questionRounds, 1, 'one question wake parent round');
    assert.equal(resultRounds, 1, 'one result continuation round');
    assert.equal(childCalls, 2, 'child asked then finished after the parent reply');
    assert.equal(goalMainCalls, 2, 'initial goal round only (delegate + final text)');
    assert.equal((run.stdout().match(/目标唤醒父会话答复一次/g) ?? []).length, 1, 'question wake printed once');
    assert.ok(!run.stdout().includes('SHOULD_NOT'), 'no unexpected output');
    const before = up.requests.length;
    await sleep(1200);
    assert.equal(up.requests.length, before, 'stopped goal makes no further model requests');
    run.send('/exit');
    const code = await run.waitExit();
    assert.equal(code, 0, `CLI exited ${code}: ${run.stderr()}`);
  } finally {
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
  }
});
