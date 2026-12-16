/**
 * Offline CLI scenario for plain `/goal` (loopback fake upstream, zero paid
 * calls): no-goal turns keep one request, `/goal` starts explicitly and the
 * host auto-continues the plan-only first round into a verified file write,
 * then status/pause/resume/clear and stop markers behave without user
 * "continue" prompts.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai';
import { startFakeUpstream } from '../e2e/fake-upstream.ts';
import { openSession } from '../../src/harness/session.ts';
import type { GoalRoundTicket } from '../../src/harness/goal.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

/** Async child run: the loopback fake upstream lives in this process, so the
 * event loop must stay free while the CLI child talks to it. */
function runCliWithInput(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; input: string; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; code: number | null }> {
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

test('plain /goal: explicit start, host auto-continuation, file evidence, status/pause/resume/clear', async (t) => {
  const up = await startFakeUpstream([
    { text: '普通回答-729' },
    { text: '计划：先写 note.txt，再汇报。' },
    { toolCall: { name: 'write', arguments: JSON.stringify({ path: 'note.txt', content: 'CLI-GOAL-729\n' }) } },
    { text: '已经写入 note.txt，请评审。' },
    { text: '评审就绪 GOAL_REVIEW' },
    { text: '无法继续 GOAL_BLOCKED' },
    { text: '恢复后再评审 GOAL_REVIEW' },
  ]);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const relay = { provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${up.port}/v1`, thinking: 'low' };
  const weak = { ...relay, model: 'fake-weak', thinkingLevels: ['off', 'low', 'high'] };
  const strong = { ...relay, model: 'fake-strong' };
  const profile = join(cwd, 'profile.json');
  writeFileSync(profile, JSON.stringify({
    profile: 1, id: 'test', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
  }));
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const input = [
    '/goal',
    '你好',
    '/goal --minutes 5 --rounds 3 写出 note.txt :: note.txt',
    '/goal status',
    '/goal clear',
    '/goal --minutes 5 --rounds 3 开放式评审',
    '/goal clear',
    '/goal --minutes 5 --rounds 3 暂停恢复测试',
    '/goal pause',
    '/goal status',
    '/goal resume',
    '/goal clear',
    '/exit',
    '',
  ].join('\n');
  const { stdout: out, stderr, code } = await runCliWithInput([cli, '--plain', '--no-memory', '--profile', profile], { cwd, env, input });
  assert.equal(code, 0, `CLI exited ${code}: ${stderr}`);

  // Visible CLI results: explicit status/no-goal, limits, auto stop notice and controls.
  assert.match(out, /没有目标/);
  assert.match(out, /普通回答-729/);
  assert.match(out, /已启动目标/);
  assert.match(out, /停止判据/);
  assert.match(out, /files-ready-review/);
  assert.match(out, /目标已暂停/);
  assert.match(out, /目标已恢复/);
  assert.match(out, /目标已清除/);
  assert.ok(!out.includes('目标：写出 note.txt') || out.includes('续行 1/3'));

  // File evidence: only the write tool call changed the file, not a model claim.
  assert.equal(readFileSync(join(cwd, 'note.txt'), 'utf8'), 'CLI-GOAL-729\n');
  // Requests: 1 normal + 3 for the file goal (plan, tool call, final) + 1 review + 1 blocked + 1 resumed review.
  assert.equal(up.requests.length, 7, JSON.stringify(up.requests.map((r) => r.messages.at(-1))));
  const lastUserText = (i: number) => {
    const req = up.requests[i]!;
    const users = req.messages.filter((m) => m.role === 'user');
    const last = users.at(-1);
    return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
  };
  assert.ok(lastUserText(0).includes('你好'));
  assert.ok(lastUserText(1).includes('目标：写出 note.txt'));
  assert.ok(lastUserText(1).includes('GOAL_BLOCKED'));
  assert.ok(lastUserText(1).includes('GOAL_REVIEW'));
  assert.ok(lastUserText(2).includes('继续目标的授权步骤'), 'second goal request is an automatic continuation');
  assert.ok(lastUserText(2).includes('note.txt'));
  assert.ok(lastUserText(4).includes('开放式评审'));
  assert.ok(lastUserText(5).includes('暂停恢复测试'));
  assert.ok(lastUserText(6).includes('暂停恢复测试'));
});

test('plain CLI non-interactive with only a pending goal is blocked: exit 3, report shows it, zero requests', async (t) => {
  const up = await startFakeUpstream([{ text: 'must not run' }]);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-cli-rec-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const relay = { provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${up.port}/v1`, thinking: 'low' };
  const weak = { ...relay, model: 'fake-weak', thinkingLevels: ['off', 'low', 'high'] };
  const strong = { ...relay, model: 'fake-strong' };
  const profile = join(cwd, 'profile.json');
  writeFileSync(profile, JSON.stringify({
    profile: 1, id: 'test', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
  }));
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  // Seed a running goal with a persisted pending round and no task/submission.
  const seedHome = join(cwd, 'seed-home');
  const seeded = await openSession({
    home: seedHome, cwd, models: createModels(), model: { provider: 'lab', modelId: 'fake-weak' }, id: 'goalpend',
  });
  assert.equal((await seeded.goalCommand('--minutes 5 --rounds 3 待续目标 :: note.txt')).run, true);
  const ticket = (await seeded.goalNextRound()).ticket as GoalRoundTicket;
  const advanced = await seeded.goalAfterRound(ticket, { status: 'ok', answer: '计划：稍后写', runId: ticket.roundId, events: [] });
  assert.equal(advanced.next, true);
  await seeded.close();

  const { stdout, stderr, code } = await runCliWithInput(
    [cli, '--plain', '--no-memory', '--profile', profile, '--home', seedHome],
    { cwd, env, input: '/exit\n' },
  );
  assert.equal(code, 3, `expected recovery block exit 3, got ${code}: ${stderr}`);
  const output = stdout + stderr;
  assert.match(output, /待续目标/);
  assert.match(output, /未续跑任何未完成任务/);
  assert.match(output, /待续轮次/);
  assert.equal(up.requests.length, 0, 'rejected recovery makes zero upstream requests');
});
