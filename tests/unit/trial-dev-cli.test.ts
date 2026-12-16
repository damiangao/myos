/**
 * Real offline CLI reproduction (0287): the actual src/cli.ts plain REPL
 * runs seven turns through the development-trial preload guard against a
 * loopback fake upstream. The sixth reply reports 6421 output tokens. All
 * seven HTTP requests must pass, each outbound cap must stay above the old
 * 6000 ceiling (and within the 128k example ceiling), the 7th parent turn
 * must complete, and the shared ledger must settle to actual usage while
 * releasing unused reservations. No real network, no paid call.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeUpstream } from '../e2e/fake-upstream.ts';
// @ts-expect-error .mjs has no type declarations
import { readDevTrialLedger } from '../../scripts/trial-dev-guard.mjs';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const guardPath = fileURLToPath(new URL('../../scripts/trial-dev-guard.mjs', import.meta.url));

function runCliWithInput(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; input: string; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI timeout\nstdout=${stdout}\nstderr=${stderr}`)); }, opts.timeoutMs ?? 60_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }); });
    child.stdin.end(opts.input);
  });
}

test('plain CLI: 7 turns and a >6000-token reply pass the development guard with full caps', { timeout: 60_000 }, async (t) => {
  const handler = async (_body: Record<string, unknown>, index: number) => {
    const isBig = index === 5;
    const completion = isBig ? 6421 : 25;
    return {
      delayFirstByteMs: 1,
      text: `TURN_${index + 1}_OK`,
      usage: { prompt_tokens: 40, completion_tokens: completion, total_tokens: 40 + completion },
    };
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-0287-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const ledgerPath = join(cwd, 'dev-budget.json');
  const relay = {
    provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${up.port}/v1`,
    apiKeyEnv: 'LAB_API_KEY', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
  };
  const weak = { ...relay, model: 'fake-weak', thinking: 'low' };
  const strong = { ...relay, model: 'fake-strong', thinking: 'low' };
  const profile = join(cwd, 'profile.json');
  writeFileSync(profile, JSON.stringify({
    profile: 1, id: 'trial-dev-cli-0287', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
  }));
  const env = {
    ...process.env,
    HOME: cwd,
    MYOS_HOME: join(cwd, 'myos-home'),
    LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    MYOS_DEV_TRIAL: '1',
    MYOS_DEV_TRIAL_LEDGER: ledgerPath,
    MYOS_DEV_TRIAL_PRICING_JSON: JSON.stringify({ inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 }),
    MYOS_DEV_TRIAL_BUDGET_USD: '1',
    MYOS_DEV_TRIAL_ROUNDS: '3',
    MYOS_DEV_TRIAL_PARENT_TAIL_USD: '0',
  };
  const input = Array.from({ length: 7 }, (_, i) => `turn ${i + 1}`).join('\n') + '\n/exit\n';
  const { stdout, stderr, code } = await runCliWithInput(
    ['--import', guardPath, cli, '--plain', '--no-memory', '--profile', profile],
    { cwd, env, input },
  );
  assert.equal(code, 0, `CLI exited ${code}: ${stderr}\n${stdout}`);
  assert.equal(up.requests.length, 7, `expected 7 HTTP requests, got ${up.requests.length}:\n${stdout}`);
  assert.match(stdout, /TURN_7_OK/, 'the parent 7th turn completed');
  assert.match(stdout, /TURN_6_OK/);
  assert.ok(!stdout.includes('request-limit'), 'no request-limit denial in the CLI output');

  const caps = up.requests.map((request) => Number(request.body.max_completion_tokens ?? request.body.max_tokens));
  for (const [index, cap] of caps.entries()) {
    assert.ok(Number.isInteger(cap) && cap > 6000 && cap <= 128_000, `request ${index + 1} cap ${cap} must stay above 6000 and within the 128k example ceiling`);
  }
  const ledger = readDevTrialLedger(ledgerPath);
  assert.equal(ledger.roundsBudget, 3, 'round budget recorded separately from HTTP attempts');
  assert.equal(ledger.httpRequestCount, 7);
  assert.equal(ledger.settledResponses, 7);
  assert.equal(ledger.unknownOutputResponses, 0);
  assert.equal(ledger.errorResponses, 0);
  assert.equal(ledger.interruptedResponses, 0);
  const expectedOutput = 6 * 25 + 6421;
  assert.equal(ledger.actualOutputTokens, expectedOutput);
  assert.equal(ledger.reservedOutputTokens, expectedOutput);
  assert.ok(ledger.releasedOutputTokens > 0, 'unused reservations were released');
  const actualCost = 7 * 40 * 1 + expectedOutput * 2;
  assert.equal(ledger.chargedMicroUsd, actualCost, 'budget reflects actual usage, not cumulative worst-case reservation');
  assert.equal(ledger.spentMicroUsd, actualCost);
  assert.ok(ledger.releasedMicroUsd > 0);
});

/**
 * Real plain CLI, same-process delegate wrap-up (0287 blocker 1): the guard
 * owns the only process, so a PID check cannot tell the in-process delegate
 * child from its parent. With one base HTTP slot and one parent-tail slot,
 * the parent's delegate child must be denied the tail slot before any
 * upstream hit, and the parent must still finish on the tail slot.
 */
test('plain CLI: an in-process delegate child is denied the parent tail slot and the parent still wraps up on it', { timeout: 60_000 }, async (t) => {
  const CHILD_SYSTEM_MARKER = '你是只读子任务：只能读取、搜索和汇报，不得修改文件或运行 shell';
  const messageText = (message: any): string => {
    if (typeof message?.content === 'string') return message.content;
    if (Array.isArray(message?.content)) {
      return message.content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('');
    }
    return '';
  };
  let childHits = 0;
  const handler = async (body: Record<string, unknown>) => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const usage = { prompt_tokens: 40, completion_tokens: 25, total_tokens: 65 };
    if (messages.some((m) => messageText(m).includes(CHILD_SYSTEM_MARKER))) {
      childHits += 1;
      return { delayFirstByteMs: 1, text: 'DEV_CHILD_SHOULD_NOT_RUN', usage };
    }
    if (messages.some((m) => m?.role === 'tool')) {
      return { delayFirstByteMs: 1, text: 'DEV_PARENT_WRAPUP_0287', usage };
    }
    return {
      toolCall: { name: 'delegate', arguments: JSON.stringify({ task: 'DEV_CHILD_TASK_0287 查一下资料' }) },
    };
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-0287-delegate-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const ledgerPath = join(cwd, 'dev-budget.json');
  const relay = {
    provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${up.port}/v1`,
    apiKeyEnv: 'LAB_API_KEY', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
  };
  const weak = { ...relay, model: 'fake-weak', thinking: 'low' };
  const strong = { ...relay, model: 'fake-strong', thinking: 'low' };
  const profile = join(cwd, 'profile.json');
  writeFileSync(profile, JSON.stringify({
    profile: 1, id: 'trial-dev-delegate-cli-0287', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
  }));
  const env = {
    ...process.env,
    HOME: cwd,
    MYOS_HOME: join(cwd, 'myos-home'),
    LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    MYOS_DEV_TRIAL: '1',
    MYOS_DEV_TRIAL_LEDGER: ledgerPath,
    MYOS_DEV_TRIAL_PRICING_JSON: JSON.stringify({ inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 }),
    MYOS_DEV_TRIAL_BUDGET_USD: '1',
    MYOS_DEV_TRIAL_ROUNDS: '1',
    MYOS_DEV_TRIAL_REQUESTS_PER_ROUND: '1',
    MYOS_DEV_TRIAL_PARENT_TAIL_REQUESTS: '1',
    MYOS_DEV_TRIAL_PARENT_TAIL_USD: '0',
  };
  const { stdout, stderr, code } = await runCliWithInput(
    ['--import', guardPath, cli, '--plain', '--no-memory', '--profile', profile],
    { cwd, env, input: 'DEV_MAIN_DELEGATE_0287 帮我查一下\n/exit\n' },
  );
  assert.equal(code, 0, `CLI exited ${code}: ${stderr}\n${stdout}`);
  assert.match(stdout, /DEV_PARENT_WRAPUP_0287/, 'the parent wrapped up after the delegate outcome');
  assert.ok(!stdout.includes('DEV_CHILD_SHOULD_NOT_RUN'), 'the denied child never produced an answer');
  assert.equal(childHits, 0, 'the same-process child request never reached the upstream');
  assert.equal(up.requests.length, 2, `expected only the parent delegate round and wrap-up, got ${up.requests.length}`);
  for (const request of up.requests) {
    const text = request.messages.map(messageText).join('\n');
    assert.ok(!text.includes(CHILD_SYSTEM_MARKER), 'no upstream request carries the child system prompt');
  }
  const ledger = readDevTrialLedger(ledgerPath);
  assert.equal(ledger.roundsBudget, 1);
  assert.equal(ledger.requestBaseLimit, 1, 'one base slot for the parent delegate round');
  assert.equal(ledger.requestLimit, 2, 'one extra parent-tail slot');
  assert.equal(ledger.httpRequestCount, 2, 'the denied child was neither counted nor charged');
  // The fake upstream reports usage only on text replies, so the tool-call
  // round retains its pre-charge as unknown while the wrap-up settles.
  assert.equal(ledger.settledResponses, 1, 'the parent wrap-up settled to actual usage');
  assert.equal(ledger.unknownOutputResponses, 1, 'the tool-call round reports no usage and retains');
  assert.equal(ledger.errorResponses, 0);
  assert.equal(ledger.actualOutputTokens, 25);
  assert.ok(ledger.releasedMicroUsd > 0);
});
