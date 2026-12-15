// mocks: model (faux provider) - no network, no real tokens
// proves: harness assembly and the event bridge are correct (run.started/node.*/run.finished plus usage);
// does not prove real model behavior (that belongs to integration)
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { runInHarness } from '../../src/harness/run.ts';

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = JSON.parse(JSON.stringify(faux.getModel())) as { provider: string; id: string };
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

test('harness 跑一次并落事件', async () => {
  const { faux, models, model } = fauxModels();
  faux.setResponses([fauxAssistantMessage([fauxText('你好，我是 faux')])]);
  const home = mkdtempSync(join(tmpdir(), 'myos-h-'));
  const r = await runInHarness({
    home, cwd: home, input: '打个招呼', model, models,
    policy: { rules: '保持简短' }, instructions: 'you are a test',
  });

  assert.equal(r.status, 'ok');
  const types = r.events.map((e) => e.type);
  // the task_input event was added 2026-12-09 (myos ls uses it to show what the last run was doing)
  assert.deepEqual(types, ['run.started', 'judgment.recorded', 'node.started', 'node.succeeded', 'run.finished']);
  assert.equal((r.events[1].payload as any).kind, 'task_input');
  assert.match(r.answer, /faux/);
  const ok = r.events.find((e) => e.type === 'node.succeeded')!;
  assert.ok((ok.payload as any).usage, 'node.succeeded 必须带 usage');
  assert.ok(r.usage, 'run.finished 必须带 harness 级 usage');
});

test('事件是 append-only 且 seq 递增', async () => {
  const { faux, models, model } = fauxModels();
  faux.setResponses([fauxAssistantMessage([fauxText('a')])]);
  const home = mkdtempSync(join(tmpdir(), 'myos-h2-'));
  const r = await runInHarness({ home, cwd: home, input: 'x', model, models });
  const seqs = r.events.map((e) => e.seq);
  seqs.forEach((s, i) => i && assert.ok(s > seqs[i - 1]));
});
