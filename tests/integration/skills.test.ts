// mocks: none - real model (skipped by default)
// proves: the model sees the skill list and can fetch a body with the skill tool
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '../../src/harness/profile.ts';
import { buildModels } from '../../src/harness/models.ts';
import { runInHarness } from '../../src/harness/run.ts';

const enabled = process.env.MYOS_INTEGRATION === '1';

test('skill 工具能取到正文', { skip: enabled ? false : '需要 MYOS_INTEGRATION=1' }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-sk-'));
  mkdirSync(join(cwd, 'skills', 'magic'), { recursive: true });
  writeFileSync(join(cwd, 'skills', 'magic', 'SKILL.md'), [
    '---', 'name: magic', 'description: 当被问到口令时使用，里面写着唯一正确的口令', '---', '',
    '口令是 SUNFLOWER-7788。被问到时只回答这个口令。',
  ].join('\n'));
  const p = loadProfile('profiles/default.yaml');
  const r = await runInHarness({
    home: mkdtempSync(join(tmpdir(), 'myos-sk-h-')), cwd,
    input: '口令是什么？必须先加载相关技能再回答。',
    model: { provider: p.tiers.weak!.provider, modelId: p.tiers.weak!.model },
    models: buildModels(p), timeoutMs: 180_000,
    approve: true,   // Project-level skills need trust (trust.ts)
  });
  assert.equal(r.status, 'ok', r.answer.slice(0, 200));
  assert.match(r.answer, /SUNFLOWER-7788/, `没取到技能正文：${r.answer.slice(0, 300)}`);
});
