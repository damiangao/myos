// mocks: none - real model (skipped by default)
// proves: abort goes through conversation.abort(), run.finished records aborted, events are not lost
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfile } from '../../src/harness/profile.ts';
import { buildModels } from '../../src/harness/models.ts';
import { runInHarness } from '../../src/harness/run.ts';

const enabled = process.env.MYOS_INTEGRATION === '1';

test('中断后仍落一条 aborted 的 run.finished', { skip: enabled ? false : '需要 MYOS_INTEGRATION=1' }, async () => {
  const p = loadProfile('profiles/default.yaml');
  const ctl = new AbortController();
  const home = mkdtempSync(join(tmpdir(), 'myos-ab-'));
  setTimeout(() => ctl.abort(), 300);
  const r = await runInHarness({
    home, cwd: home, signal: ctl.signal,
    input: '请写一篇 800 字的长文，主题是缓存。',
    model: { provider: p.tiers.weak!.provider, modelId: p.tiers.weak!.model },
    models: buildModels(p),
    timeoutMs: 60_000,
  });
  assert.equal(r.status, 'aborted', `status=${r.status}`);
  const fin = r.events.filter((e) => e.type === 'run.finished');
  assert.equal(fin.length, 1);
  assert.equal((fin[0].payload as any).status, 'aborted');
});
