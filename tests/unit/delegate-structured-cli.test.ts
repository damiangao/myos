/**
 * Real CLI offline Goal scenario (plain mode, loopback fake upstream):
 * one Goal round dispatches a structured batch with two roles routed to two
 * different models/thinking levels, the children report public progress and
 * finish out of order, the parent turn continues with the correctly paired
 * result, and the Goal host automatically starts the next round.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstream, type ScriptEntry } from '../e2e/fake-upstream.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

function runCliWithInput(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; input: string; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI timeout\nstdout=${stdout}\nstderr=${stderr}`)); }, opts.timeoutMs ?? 40_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }); });
    child.stdin.end(opts.input);
  });
}

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : JSON.stringify(b ?? '')).join('');
  }
  return JSON.stringify(message?.content ?? '');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('plain CLI Goal: same-batch different roles/models in parallel, out-of-order results paired, parent round continues', { timeout: 60_000 }, async (t) => {
  const finishOrder: string[] = [];
  let goalRound = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const lastUser = messages.filter((m) => m?.role === 'user').map(messageText).at(-1) ?? '';
    const toolMessages = messages.filter((m) => m?.role === 'tool');
    const toolText = toolMessages.map(messageText).join('\n');
    const model = String(body.model ?? '');
    if (lastUser.includes('SEARCH_TASK')) {
      if (toolText.includes('report_progress') || toolText.includes('search 已定位入口')) {
        finishOrder.push('search');
        return { delayFirstByteMs: 20, text: 'SEARCH_RESULT-729' };
      }
      // Slow child finishes second even though it is the first slot.
      return {
        delayFirstByteMs: 140,
        toolCall: { name: 'report_progress', arguments: JSON.stringify({ text: 'search 已定位入口-729' }) },
      };
    }
    if (lastUser.includes('REVIEW_TASK')) {
      if (toolText.includes('report_progress') || toolText.includes('review 已核对风险')) {
        finishOrder.push('review');
        return { delayFirstByteMs: 10, text: 'REVIEW_RESULT-729' };
      }
      // Fast child finishes first.
      return {
        delayFirstByteMs: 10,
        toolCall: { name: 'report_progress', arguments: JSON.stringify({ text: 'review 已核对风险-729' }) },
      };
    }
    if (lastUser.includes('继续目标的授权步骤')) {
      goalRound += 1;
      return { delayFirstByteMs: 5, text: '继续后的收尾 GOAL_REVIEW' };
    }
    if (lastUser.includes('目标：')) {
      if (toolText.includes('id=search') && toolText.includes('id=review')) {
        const blocks = toolText.split('\n\n');
        const searchBlock = blocks.find((b) => b.includes('id=search')) ?? '';
        const reviewBlock = blocks.find((b) => b.includes('id=review')) ?? '';
        const paired = searchBlock.includes('SEARCH_RESULT-729') && !searchBlock.includes('REVIEW_RESULT-729')
          && reviewBlock.includes('REVIEW_RESULT-729') && !reviewBlock.includes('SEARCH_RESULT-729');
        return { delayFirstByteMs: 5, text: paired ? 'PARENT_PAIRED_729' : 'PARENT_MISMATCH_729' };
      }
      return {
        delayFirstByteMs: 5,
        toolCall: {
          name: 'delegate',
          arguments: JSON.stringify({
            tasks: [
              { id: 'search', task: 'SEARCH_TASK 定位入口', deliverables: ['入口文件'], forbidden: ['AGENTS.md'], role: 'scout' },
              { id: 'review', task: 'REVIEW_TASK 核对差异', deliverables: ['风险列表'], forbidden: ['spec/**'], role: 'reviewer' },
            ],
          }),
        },
      };
    }
    throw new Error(`unexpected request model=${model} lastUser=${lastUser.slice(0, 120)}`);
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-structured-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const relay = {
    provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${up.port}/v1`,
    apiKeyEnv: 'LAB_API_KEY', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
  };
  const weak = { ...relay, model: 'fake-weak', thinking: 'low' };
  const strong = { ...relay, model: 'fake-strong', thinking: 'low' };
  const muse = { ...relay, model: 'fake-muse', thinking: 'medium' };
  const profile = join(cwd, 'profile.json');
  writeFileSync(profile, JSON.stringify({
    profile: 1, id: 'structured-cli', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
    models: { muse },
    roles: {
      scout: { model: 'weak', thinking: 'low' },
      reviewer: { model: 'strong', thinking: 'high' },
      docs: { model: 'muse', thinking: 'medium' },
    },
  }));
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const { stdout, stderr, code } = await runCliWithInput(
    [cli, '--plain', '--no-memory', '--profile', profile],
    { cwd, env, input: '/goal --minutes 5 --rounds 2 同批调查与评审\n/goal status\n/exit\n' },
  );
  assert.equal(code, 0, `CLI exited ${code}: ${stderr}\n${stdout}`);

  // Actual routes: both children and parent requests hit distinct models/thinking levels.
  const requests = up.requests;
  assert.equal(requests.length, 7, `expected 2 parent rounds (2 + 4 child + 1 continuation), got ${requests.length}: ${JSON.stringify(requests.map((r) => ({ model: r.model, effort: r.reasoningEffort, last: messageText(r.messages.filter((m: any) => m.role === 'user').at(-1)).slice(0, 40) })))}`);
  const searchRequests = requests.filter((r) => r.messages.some((m: any) => messageText(m).includes('SEARCH_TASK')));
  const reviewRequests = requests.filter((r) => r.messages.some((m: any) => messageText(m).includes('REVIEW_TASK')));
  assert.equal(searchRequests.length, 2, 'search child made its progress tool round + final');
  assert.equal(reviewRequests.length, 2, 'review child made its progress tool round + final');
  for (const r of searchRequests) {
    assert.equal(r.model, 'fake-weak');
    assert.equal(r.reasoningEffort, 'low');
  }
  for (const r of reviewRequests) {
    assert.equal(r.model, 'fake-strong');
    assert.equal(r.reasoningEffort, 'high');
  }
  const continuation = requests.find((r) => r.messages.some((m: any) => messageText(m).includes('继续目标的授权步骤')));
  assert.ok(continuation, 'Goal host auto-continued the parent round');
  assert.equal(continuation!.model, 'fake-weak');
  assert.equal(goalRound, 1, 'exactly one continuation round was dispatched');

  // Out-of-order completion: review finished before search, yet the parent got each result by id.
  assert.deepEqual(finishOrder, ['review', 'search'], `expected review to finish first, got ${JSON.stringify(finishOrder)}`);
  assert.match(stdout, /PARENT_PAIRED_729/, `parent received correctly paired results:\n${stdout}`);
  assert.ok(!stdout.includes('PARENT_MISMATCH_729'));

  // Public progress is visible in plain output with explicit terminal states.
  assert.match(stdout, /子任务 search\/scout/);
  assert.match(stdout, /子任务 review\/reviewer/);
  assert.match(stdout, /search 已定位入口-729/);
  assert.match(stdout, /review 已核对风险-729/);
  assert.match(stdout, /✓ 子任务 search\/scout.*完成：SEARCH_RESULT-729/);
  assert.match(stdout, /✓ 子任务 review\/reviewer.*完成：REVIEW_RESULT-729/);
  assert.match(stdout, /继续后的收尾 GOAL_REVIEW/);
  assert.match(stdout, /目标停止：待人评审（review \/ review）/);
  assert.match(stdout, /委派 2 个/);
});
