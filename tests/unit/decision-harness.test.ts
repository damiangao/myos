// End-to-end L0 proof (offline): a real Harness + SQLite session with the
// faux provider generates a genuine events/<run>.jsonl, then the observer
// replays it read-only. Pins: real tool events are judged, the provider is
// never called by replay, the source is unchanged, reruns add nothing.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';
import { runReplay } from '../../src/decision/replay.ts';
import { readDecisions, hashTree } from './decision-helpers.ts';

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

test('harness-generated run with a real tool call replays to judged records', async () => {
  const home = mkdtempSync(join(tmpdir(), 'decision-harness-'));
  const cwd = mkdtempSync(join(tmpdir(), 'decision-cwd-'));
  writeFileSync(join(cwd, 'note.txt'), 'hello-tool-world');
  const fx = fauxModels();
  fx.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('read', { path: join(cwd, 'note.txt') })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('read the file, task completed')]),
  ]);
  const session = await openSession({ home, cwd, models: fx.models, model: fx.model, id: 'l0-check' } as any);
  const asked = await session.ask('read the note file');
  assert.equal(asked.status, 'ok');
  assert.equal(fx.faux.state.callCount, 2, 'harness drives exactly two provider calls (tool round + answer)');
  const runId = (asked as any).run_id as string;

  const out = mkdtempSync(join(tmpdir(), 'decision-out-'));
  const before = hashTree(home);
  const callsBefore = fx.faux.state.callCount;
  const summary = await runReplay({ snapshotRoot: home, runId, outDir: out });
  assert.equal(fx.faux.state.callCount, callsBefore, 'replay must make zero provider calls');
  assert.equal(summary.turns, 1);
  assert.equal(summary.errors, 0);
  const records = readDecisions(out);
  assert.ok(records.some((r) => r.judgment === 'turn-outcome' && r.value === 'completed'), 'clean tool turn is completed');
  assert.ok(records.some((r) => r.judgment === 'completion-evidence' && r.value === 'supported'), 'claim + successful tool evidence is supported');
  assert.ok(records.some((r) => r.judgment === 'progress-stagnation' && r.value === 'unknown'), 'single-turn harness run has an insufficient window');
  assert.deepEqual(hashTree(home), before, 'replay must not change any source file');

  const again = await runReplay({ snapshotRoot: home, runId, outDir: out });
  assert.equal(again.written, 0, 're-replay must not add records');
});

test('verbal completion without evidence is insufficient-evidence on a real harness run', async () => {
  const home = mkdtempSync(join(tmpdir(), 'decision-harness-'));
  const cwd = mkdtempSync(join(tmpdir(), 'decision-cwd-'));
  const fx = fauxModels();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('done, everything fixed')])]);
  const session = await openSession({ home, cwd, models: fx.models, model: fx.model, id: 'l0-verbal' } as any);
  const asked = await session.ask('fix the thing');
  assert.equal(asked.status, 'ok');
  const out = mkdtempSync(join(tmpdir(), 'decision-out-'));
  await runReplay({ snapshotRoot: home, runId: (asked as any).run_id as string, outDir: out });
  const records = readDecisions(out);
  assert.ok(records.some((r) => r.judgment === 'completion-evidence' && r.value === 'insufficient-evidence'), 'verbal completion without evidence is insufficient');
  assert.ok(records.some((r) => r.judgment === 'turn-outcome' && r.value === 'unknown'), 'an execution task answered with no execution evidence must not be completed');
});

test('default off: a plain harness run without replay produces no observer output', async () => {
  const home = mkdtempSync(join(tmpdir(), 'decision-harness-'));
  const cwd = mkdtempSync(join(tmpdir(), 'decision-cwd-'));
  const fx = fauxModels();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('nothing to judge here')])]);
  const session = await openSession({ home, cwd, models: fx.models, model: fx.model, id: 'l0-quiet' } as any);
  const asked = await session.ask('an ordinary chat question');
  assert.equal(asked.status, 'ok');
  assert.equal(fx.faux.state.callCount, 1, 'plain harness run makes only its own provider call; the observer is never invoked');
  const decisionsFiles: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === 'decisions.jsonl') decisionsFiles.push(p);
      if (statSync(p).isDirectory()) walk(p);
    }
  };
  walk(home);
  walk(cwd);
  assert.deepEqual(decisionsFiles, [], 'without an explicit replay run the observer must write nothing');
});
