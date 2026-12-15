// mocks: none - real model (skipped by default)
// proves: in one long-lived session (the openSession the TUI uses) the second turn remembers the first.
// Note: one-shot runs (myos chat / runInHarness) **deliberately do not share** context; see recipe-agent.test.ts.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '../../src/harness/profile.ts';
import { buildModels } from '../../src/harness/models.ts';
import { openSession } from '../../src/harness/session.ts';

const enabled = process.env.MYOS_INTEGRATION === '1';

test('多轮：第二轮能记住第一轮', { skip: enabled ? false : '需要 MYOS_INTEGRATION=1' }, async () => {
  const p = loadProfile('profiles/default.yaml');
  const models = buildModels(p);
  const home = mkdtempSync(join(tmpdir(), 'myos-mt-'));
  const s = await openSession({
    home, cwd: home, models,
    model: { provider: p.tiers.weak!.provider, modelId: p.tiers.weak!.model },
  });
  try {
    const r1 = await s.ask('记住一个数字：7391。只回复 OK。');
    assert.equal(r1.status, 'ok', r1.answer.slice(0, 200));
    const r2 = await s.ask('刚才那个数字是多少？只回复数字。');
    assert.equal(r2.status, 'ok');
    assert.match(r2.answer, /7391/, `第二轮没记住：${r2.answer.slice(0, 120)}`);
  } finally {
    await s.close();
  }
});
