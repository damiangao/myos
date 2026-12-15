// mocks: none - real model and real filesystem (consumes tokens, skipped by default)
// proves: harness tools really read and write files once env is wired
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '../../src/harness/profile.ts';
import { buildModels } from '../../src/harness/models.ts';
import { runInHarness } from '../../src/harness/run.ts';

const enabled = process.env.MYOS_INTEGRATION === '1';

test('工具可用：让模型写一个文件', { skip: enabled ? false : '需要 MYOS_INTEGRATION=1（消耗真实 token）' }, async () => {
  const p = loadProfile('profiles/default.yaml');
  const models = buildModels(p);
  const cwd = mkdtempSync(join(tmpdir(), 'myos-tools-'));
  const r = await runInHarness({
    home: mkdtempSync(join(tmpdir(), 'myos-tools-home-')),
    cwd,
    input: '用 write 工具在当前目录创建 hello.txt，内容为 "ok"。创建后只回复 DONE。',
    model: { provider: p.tiers.weak!.provider, modelId: p.tiers.weak!.model },
    models,
    instructions: '你可以使用工具。必须真的调用工具完成请求，不要只在回复里描述。',
    timeoutMs: 180_000,
  });
  assert.equal(r.status, 'ok', r.answer.slice(0, 200));
  assert.ok(existsSync(join(cwd, 'hello.txt')), '文件未被创建 —— 工具没接上');
  assert.match(readFileSync(join(cwd, 'hello.txt'), 'utf8'), /ok/);
});
