// mocks: none - real pi and real model (consumes real tokens)
// proves: the host starts a session, maps the event stream, emits exactly one run.finished and returns usage
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDriver } from '../../src/agent/session.ts';

const enabled = process.env.MYOS_INTEGRATION === '1';

test('driver 跑一次真实会话', { skip: enabled ? false : '需要 MYOS_INTEGRATION=1（会消耗真实 token）' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-host-'));
  const r = await runDriver({
    cwd: mkdtempSync(join(tmpdir(), 'myos-cwd-')),
    home,
    message: '只回复两个字：收到',
    tools: 'read',
    timeoutMs: 120_000,
  });
  assert.equal(r.exitCode, 0, r.stderr.slice(-500));
  const finishes = r.events.filter((e) => e.type === 'run.finished');
  assert.equal(finishes.length, 1, 'run.finished 必须恰好一条');
  assert.ok(r.events.some((e) => e.type === 'node.succeeded'), '至少一条 node 事件');
  const usage = (finishes[0].payload.usage ?? []) as Array<{ input: number }>;
  assert.ok(usage.length > 0, '应记录到 usage');
  assert.ok(usage[0].input > 0, 'input token 应大于 0');
});
