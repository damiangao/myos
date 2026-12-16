/**
 * Real CLI offline answer-evidence scenario (plain mode, loopback fake
 * upstream, 0285): two structured children return a whitespace-only answer
 * and a length-truncated answer. Both must fail with their evidence in the
 * real CLI output and in the parent tool result; neither may be shown as a
 * completed child, and the parent's follow-up turn must see both failures.
 * Zero model cost. No real network egress.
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

test('plain CLI: whitespace and length-truncated child answers fail with evidence, never complete', { timeout: 60_000 }, async (t) => {
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const lastUser = messages.filter((m) => m?.role === 'user').map(messageText).at(-1) ?? '';
    const toolText = messages.filter((m) => m?.role === 'tool').map(messageText).join('\n');
    if (lastUser.includes('PROBE_WS_TASK')) return { delayFirstByteMs: 5, text: '   \n  ' };
    if (lastUser.includes('PROBE_LEN_TASK')) return { delayFirstByteMs: 5, text: 'PARTIAL_0285_CLI', finishReason: 'length' };
    if (toolText) {
      const sawBoth = toolText.includes('为空或仅空白') && toolText.includes('stopReason=length');
      return { delayFirstByteMs: 5, text: sawBoth ? 'PARENT_SAW_BOTH_0285' : 'PARENT_MISSING_0285' };
    }
    return {
      delayFirstByteMs: 5,
      toolCall: {
        name: 'delegate',
        arguments: JSON.stringify({
          tasks: [
            { id: 'probe_ws', task: 'PROBE_WS_TASK 定位入口', role: 'scout' },
            { id: 'probe_len', task: 'PROBE_LEN_TASK 核对差异', role: 'scout' },
          ],
        }),
      },
    };
  };
  const up = await startFakeUpstream([], handler);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-0285-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const relay = {
    provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${up.port}/v1`,
    apiKeyEnv: 'LAB_API_KEY', thinking: 'low', thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
  };
  const weak = { ...relay, model: 'fake-weak', thinking: 'low' };
  const strong = { ...relay, model: 'fake-strong', thinking: 'low' };
  const profile = join(cwd, 'profile.json');
  writeFileSync(profile, JSON.stringify({
    profile: 1, id: 'answer-cli-0285', tiers: { weak, strong, local: null }, judge: { ...relay, model: 'fake-judge' },
    roles: { scout: { model: 'weak', thinking: 'low' } },
  }));
  const env = {
    ...process.env, HOME: cwd, MYOS_HOME: join(cwd, 'myos-home'), LAB_API_KEY: 'unused',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
  const { stdout, stderr, code } = await runCliWithInput(
    [cli, '--plain', '--no-memory', '--profile', profile],
    { cwd, env, input: 'run probes\n/exit\n' },
  );
  assert.equal(code, 0, `CLI exited ${code}: ${stderr}\n${stdout}`);

  // Parent turn + two children + parent follow-up: no extra calls.
  assert.equal(up.requests.length, 4, `expected 4 requests, got ${up.requests.length}`);
  const childRequests = up.requests.filter((r) => r.messages.some((m: any) => messageText(m).includes('PROBE_')));
  // The parent follow-up also mentions the probes in its tool result; child
  // requests are the ones whose last user message is the child prompt.
  const realChildren = up.requests.filter((r) => {
    const last = r.messages.filter((m: any) => m.role === 'user').map(messageText).at(-1) ?? '';
    return last.includes('PROBE_WS_TASK') || last.includes('PROBE_LEN_TASK');
  });
  assert.equal(realChildren.length, 2, 'each child made exactly one request');
  assert.ok(realChildren.every((r) => r.model === 'fake-weak'), 'scout role routes both children to weak');
  assert.ok(childRequests.length >= 2);

  assert.match(stdout, /PARENT_SAW_BOTH_0285/, `parent follow-up saw both failures:\n${stdout}`);
  assert.ok(!stdout.includes('PARENT_MISSING_0285'));
  assert.match(stdout, /✗ 子任务 probe_ws\/scout.*失败：子任务回答未计为完成：回答为空或仅空白/);
  assert.match(stdout, /✗ 子任务 probe_len\/scout.*失败：子任务回答未计为完成：回答被截断（stopReason=length）：已产出片段「PARTIAL_0285_CLI」/);
  assert.ok(!/✓ 子任务 probe_(ws|len)/.test(stdout), 'rejected child answers must never be shown complete');
});
