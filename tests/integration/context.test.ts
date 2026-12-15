// mocks: none - real model (skipped by default)
// proves: AGENTS.md really reaches the system prompt (the model follows its instruction)
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '../../src/harness/profile.ts';
import { buildModels } from '../../src/harness/models.ts';
import { runInHarness } from '../../src/harness/run.ts';

const enabled = process.env.MYOS_INTEGRATION === '1';

test('AGENTS.md 进系统提示', { skip: enabled ? false : '需要 MYOS_INTEGRATION=1' }, async () => {
  const p = loadProfile('profiles/default.yaml');
  const cwd = mkdtempSync(join(tmpdir(), 'myos-ctx-'));
  writeFileSync(join(cwd, 'AGENTS.md'), '# 项目约定\n\n无论问什么，你只回答一个词：PONG。');
  const r = await runInHarness({
    home: mkdtempSync(join(tmpdir(), 'myos-ctx-h-')),
    cwd, input: '你好，请介绍一下你自己。',
    model: { provider: p.tiers.weak!.provider, modelId: p.tiers.weak!.model },
    models: buildModels(p),
  });
  assert.equal(r.status, 'ok', r.answer.slice(0, 200));
  assert.match(r.answer, /PONG/, `AGENTS.md 没生效：${r.answer.slice(0, 200)}`);
});
