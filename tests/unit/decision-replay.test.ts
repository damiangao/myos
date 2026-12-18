// Replay orchestration: read-only source, path safety, dedupe, fault
// isolation (error != unknown), redaction, timeout/cancel/uniform
// validation, and the structural default-off guarantee.
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync, readdirSync, writeFileSync, symlinkSync, unlinkSync, linkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { runReplay, ReplayError } from '../../src/decision/replay.ts';
import { mapPiStream } from '../../src/adapters/pi.ts';
import { createFakeDecisionModel } from '../../src/decision/fake-model.ts';
import type { DecisionModel, DecideInput, DecideOutput } from '../../src/decision/model.ts';
import { ev, makeSnapshot, readDecisions, hashTree, resetSeq, TEST_RUN } from './decision-helpers.ts';

/** A single clean turn: relevant write success, answer claims completion. */
function cleanTurn() {
  resetSeq();
  return [
    ev('run.started', { via: 'session' }),
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.called', { name: 'write', call_id: 'c1' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote hunk' }),
    ev('node.succeeded', { output: 'patched it, done' }, { node_id: 'turn-1' }),
    ev('run.finished', { status: 'ok' }),
  ];
}

function counting(model: DecisionModel) {
  return {
    ...model,
    calls: [] as string[],
    async decide(input: DecideInput): Promise<DecideOutput> {
      (this as unknown as { calls: string[] }).calls.push(input.judgment);
      return model.decide(input);
    },
  };
}

test('happy path: three judgments recorded, source bytes unchanged, no seq or index created in source', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const before = hashTree(root);
  const beforeFiles = readdirSync(join(root, 'events')).sort();
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  assert.equal(summary.turns, 1);
  assert.equal(summary.errors, 0);
  const records = readDecisions(out);
  assert.equal(records.length, 3);
  assert.deepEqual(records.filter((r) => r.judgment === 'turn-outcome').map((r) => r.value), ['completed']);
  assert.deepEqual(records.filter((r) => r.judgment === 'completion-evidence').map((r) => r.value), ['supported']);
  assert.deepEqual(records.filter((r) => r.judgment === 'progress-stagnation').map((r) => r.value), ['unknown'], 'single-turn window is unknown');
  assert.ok(records.every((r) => r.key.length > 0 && r.model_version === 'l0-fake-v1'));
  assert.deepEqual(hashTree(root), before, 'source files must be byte-identical after replay');
  assert.deepEqual(readdirSync(join(root, 'events')).sort(), beforeFiles, 'replay must not create any file in the source events dir');
  assert.equal(existsSync(join(root, 'events', 'seq')), false);
  assert.equal(existsSync(join(root, 'index.sqlite')), false);
});

test('re-replay is idempotent: no new records, output file unchanged', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const first = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  assert.equal(first.written, 3);
  const fileText = readFileSync(join(out, 'decisions.jsonl'), 'utf8');
  const second = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  assert.equal(second.written, 0);
  assert.equal(second.duplicates, 3);
  assert.equal(readFileSync(join(out, 'decisions.jsonl'), 'utf8'), fileText);
});

test('path safety: traversal run ids and overlapping out/source are rejected', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  await assert.rejects(() => runReplay({ snapshotRoot: root, runId: '../escape', outDir: out }), ReplayError);
  await assert.rejects(() => runReplay({ snapshotRoot: root, runId: 'a/b', outDir: out }), ReplayError);
  await assert.rejects(() => runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: join(root, 'sub') }), ReplayError, 'out inside source');
  await assert.rejects(() => runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: root }), ReplayError, 'out equals source');
  const parent = root.slice(0, root.lastIndexOf('/'));
  await assert.rejects(() => runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: parent }), ReplayError, 'source inside out');
});

test('symlink and alias escape: output, events, blobs and decisions file aliases are rejected', async () => {
  const { root } = makeSnapshot(cleanTurn());
  const before = hashTree(root);
  // output directory is a symlink pointing at the snapshot root
  const aliasOut = join(root, '..', `decision-alias-${Date.now()}`);
  const outLink = `${aliasOut}-link`;
  symlinkSync(root, outLink);
  await assert.rejects(() => runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: outLink }), ReplayError, 'out symlink into source');
  assert.deepEqual(hashTree(root), before, 'rejected out link leaves source unchanged');

  // events file is a symlink to an outside file
  const s2 = makeSnapshot(cleanTurn());
  const outside = join(s2.root, '..', `decision-outside-${Date.now()}.jsonl`);
  writeFileSync(outside, '[]\n');
  const eventsFile = join(s2.root, 'events', `${TEST_RUN}.jsonl`);
  unlinkSync(eventsFile);
  symlinkSync(outside, eventsFile);
  const before2 = hashTree(s2.root);
  await assert.rejects(() => runReplay({ snapshotRoot: s2.root, runId: TEST_RUN, outDir: s2.out }), ReplayError, 'events file symlink out');
  assert.deepEqual(hashTree(s2.root), before2, 'rejected events link leaves source unchanged');

  // blob file is a symlink to an outside file
  resetSeq();
  const hash = '0123456789abcdef';
  const blobEvents = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'done', output_blob: hash }, { node_id: 'turn-1' }),
  ];
  const sBlob = makeSnapshot(blobEvents, new Map([[hash, 'safe blob']]));
  const outsideBlob = join(sBlob.root, '..', `decision-outside-blob-${Date.now()}.txt`);
  writeFileSync(outsideBlob, 'outside content');
  unlinkSync(join(sBlob.root, 'blobs', `${hash}.txt`));
  symlinkSync(outsideBlob, join(sBlob.root, 'blobs', `${hash}.txt`));
  const beforeBlob = hashTree(sBlob.root);
  await assert.rejects(() => runReplay({ snapshotRoot: sBlob.root, runId: TEST_RUN, outDir: sBlob.out }), ReplayError, 'blob symlink out');
  assert.deepEqual(hashTree(sBlob.root), beforeBlob, 'rejected blob link leaves source unchanged');
  assert.equal(existsSync(join(sBlob.root, 'blobs', 'decisions.jsonl')), false);

  // decisions.jsonl is a symlink aliasing a source file
  const s3 = makeSnapshot(cleanTurn());
  const before3 = hashTree(s3.root);
  symlinkSync(join(s3.root, 'events', `${TEST_RUN}.jsonl`), join(s3.out, 'decisions.jsonl'));
  await assert.rejects(() => runReplay({ snapshotRoot: s3.root, runId: TEST_RUN, outDir: s3.out }), ReplayError, 'decisions file alias');
  assert.deepEqual(hashTree(s3.root), before3, 'rejected decisions alias leaves source unchanged');

  // dangling decisions.jsonl symlink must still be refused (no write through it)
  const s4 = makeSnapshot(cleanTurn());
  const before4 = hashTree(s4.root);
  symlinkSync(join(s4.root, 'events', 'missing-target.jsonl'), join(s4.out, 'decisions.jsonl'));
  await assert.rejects(() => runReplay({ snapshotRoot: s4.root, runId: TEST_RUN, outDir: s4.out }), ReplayError, 'dangling decisions symlink');
  assert.equal(existsSync(join(s4.root, 'events', 'missing-target.jsonl')), false, 'dangling alias must not create the target');
  assert.deepEqual(hashTree(s4.root), before4, 'rejected dangling alias leaves source unchanged');

  // hard-linked decisions.jsonl sharing an inode with a source file must be refused
  const s5 = makeSnapshot(cleanTurn());
  const before5 = hashTree(s5.root);
  linkSync(join(s5.root, 'events', `${TEST_RUN}.jsonl`), join(s5.out, 'decisions.jsonl'));
  await assert.rejects(() => runReplay({ snapshotRoot: s5.root, runId: TEST_RUN, outDir: s5.out }), ReplayError, 'hard-linked decisions file');
  assert.deepEqual(hashTree(s5.root), before5, 'rejected hard link leaves source unchanged');
});

test('output file path swapped during an async model call cannot redirect appends into the source', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const before = hashTree(root);
  const sourceEvents = join(root, 'events', `${TEST_RUN}.jsonl`);
  let swapped = false;
  const swapper: DecisionModel = {
    name: 'path-swapper',
    version: 'path-swapper-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      if (!swapped) {
        swapped = true;
        const target = join(out, 'decisions.jsonl');
        unlinkSync(target);
        symlinkSync(sourceEvents, target);
      }
      if (input.judgment === 'turn-outcome') return { value: 'completed', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      if (input.judgment === 'completion-evidence') return { value: 'supported', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      return { value: 'unknown', reason: 'ok', refs: input.allowedRefs };
    },
  };
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: swapper });
  assert.equal(summary.written, 3, 'records are still written through the bound descriptor');
  assert.deepEqual(hashTree(root), before, 'source events must not receive appended records after the path swap');
});

test('output directory swapped during an async model call stays bound to the opened file', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const before = hashTree(root);
  const moved = `${out}-moved`;
  let swapped = false;
  const swapper: DecisionModel = {
    name: 'dir-swapper',
    version: 'dir-swapper-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      if (!swapped) {
        swapped = true;
        renameSync(out, moved);
        symlinkSync(root, out);
      }
      if (input.judgment === 'turn-outcome') return { value: 'completed', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      if (input.judgment === 'completion-evidence') return { value: 'supported', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      return { value: 'unknown', reason: 'ok', refs: input.allowedRefs };
    },
  };
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: swapper });
  assert.equal(summary.written, 3);
  assert.deepEqual(hashTree(root), before, 'source snapshot must not gain decisions.jsonl after directory swap');
  assert.equal(readDecisions(moved).length, 3, 'records land in the originally opened output file');
});

test('rerun makes zero model calls; version or input change produces new records', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const model = counting(createFakeDecisionModel());
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: model as unknown as DecisionModel });
  assert.equal(model.calls.length, 3);
  const again = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: model as unknown as DecisionModel });
  assert.equal(again.written, 0);
  assert.equal(again.duplicates, 3);
  assert.equal(model.calls.length, 3, 'dedupe hits must not call the model again');
  // input change: same run and turn, changed source text -> new fingerprint -> new records
  const changed = cleanTurn().map((e) => e.type === 'judgment.recorded' ? { ...e, payload: { ...e.payload, text: 'run the tests' } } : e);
  writeFileSync(join(root, 'events', `${TEST_RUN}.jsonl`), changed.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const callsBeforeChange = model.calls.length;
  const changedRun = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: model as unknown as DecisionModel });
  assert.equal(changedRun.written, 3, 'changed input fingerprint produces new records');
  assert.equal(changedRun.duplicates, 0);
  assert.equal(model.calls.length, callsBeforeChange + 3, 'changed input fingerprint calls the model again');
  // version change: same rules, new version -> new identity -> new records
  const v2 = { ...createFakeDecisionModel(), version: 'l0-fake-v2' };
  const bumped = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: v2 });
  assert.equal(bumped.written, 3);
  assert.equal(readDecisions(out).length, 9);
});

test('error identity is stable across changing exception text (no retry without change)', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  let calls = 0;
  const flaky = (msg: string): DecisionModel => ({
    name: 'flaky',
    version: 'flaky-v1',
    async decide(): Promise<DecideOutput> {
      calls += 1;
      throw new Error(msg);
    },
  });
  const first = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: flaky('boom-1') });
  assert.equal(first.written, 3);
  const callsAfterFirst = calls;
  const second = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: flaky('boom-2 with different text') });
  assert.equal(second.written, 0, 'changed exception text must not create a new record');
  assert.equal(second.duplicates, 3);
  assert.equal(calls, callsAfterFirst, 'stored errors are not retried without change');
});

test('real cross-turn ref swap is rejected as invalid-output', async () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'ok' }),
    ev('node.succeeded', { output: 'patched, done' }, { node_id: 'turn-1' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('tool.result', { name: 'write', call_id: 'c2', is_error: false, text: 'ok' }),
    ev('node.succeeded', { output: 'patched again, done' }, { node_id: 'turn-2' }),
  ];
  const { root, out } = makeSnapshot(events);
  let firstRefs: string[] = [];
  const swapper: DecisionModel = {
    name: 'swapper',
    version: 'swapper-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      if (input.turn && input.turn.turnIndex === 0) firstRefs = input.allowedRefs;
      if (input.turn && input.turn.turnIndex === 1 && input.judgment === 'turn-outcome') {
        return { value: 'completed', reason: 'swapped', refs: firstRefs }; // refs belong to turn-1
      }
      if (input.judgment === 'progress-stagnation') return { value: 'unknown', reason: 'ok', refs: input.allowedRefs };
      return { value: input.judgment === 'turn-outcome' ? 'completed' : 'supported', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
    },
  };
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: swapper });
  const records = readDecisions(out);
  assert.equal(records.find((r) => r.judgment === 'turn-outcome' && r.turn === 'turn-1')?.value, 'completed');
  const swapped = records.find((r) => r.judgment === 'turn-outcome' && r.turn === 'turn-2');
  assert.equal(swapped?.value, 'error');
  assert.equal(swapped?.error_kind, 'invalid-output');
});

test('a model mutating allowedRefs cannot widen its own validation set', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const foreign = 'seq:999:node.succeeded';
  const mutator: DecisionModel = {
    name: 'mutator',
    version: 'mutator-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      (input.allowedRefs as string[]).push(foreign);
      if (input.judgment === 'turn-outcome') return { value: 'completed', reason: 'ok', refs: [foreign] };
      if (input.judgment === 'completion-evidence') return { value: 'not-applicable', reason: 'ok', refs: [] };
      return { value: 'unknown', reason: 'ok', refs: [] };
    },
  };
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: mutator });
  const records = readDecisions(out);
  const turnOutcome = records.find((r) => r.judgment === 'turn-outcome');
  assert.equal(turnOutcome?.value, 'error');
  assert.equal(turnOutcome?.error_kind, 'invalid-output');
});

test('bad lines are isolated as error records; the good turn is still judged', async () => {
  resetSeq();
  const good = cleanTurn();
  const lines = good.map((e) => JSON.stringify(e));
  lines.push('{broken json');
  lines.push(JSON.stringify(ev('node.succeeded', { output: 'x' }, { node_id: 'turn-9', run_id: 'r-other' })));
  const { root, out } = makeSnapshot([], new Map(), TEST_RUN);
  // rewrite the file with raw lines (bad line has no JSON) 
  const file = join(root, 'events', `${TEST_RUN}.jsonl`);
  writeFileSync(file, lines.join('\n') + '\n');
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  assert.equal(summary.turns, 1);
  const records = readDecisions(out);
  assert.ok(records.filter((r) => r.value === 'error').length >= 2, 'bad line + wrong run must each be an error record');
  assert.ok(records.some((r) => r.value === 'completed'));
  assert.ok(summary.errors >= 2);
});

test('missing blob: turn judgments become error records and the model is not called for them', async () => {
  resetSeq();
  const hash = '0123456789abcdef';
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'done', output_blob: hash, output_bytes: 9000 }, { node_id: 'turn-1' }),
  ];
  const { root, out } = makeSnapshot(events); // blob file intentionally absent
  const model = counting(createFakeDecisionModel());
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: model as unknown as DecisionModel });
  assert.equal(summary.turns, 1);
  const records = readDecisions(out);
  assert.ok(records.some((r) => r.value === 'error' && r.error_kind === 'missing-blob'));
  assert.deepEqual(model.calls, ['progress-stagnation'], 'model runs only for the window judgment; the turn is unreadable');
  assert.ok(records.some((r) => r.judgment === 'progress-stagnation' && r.value === 'unknown'));
});

test('multi-turn window end to end: repeated failure is stagnated, later success is progress', async () => {
  resetSeq();
  const stalled = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-2' }),
  ];
  const a = makeSnapshot(stalled);
  await runReplay({ snapshotRoot: a.root, runId: TEST_RUN, outDir: a.out });
  const stag = readDecisions(a.out).filter((r) => r.judgment === 'progress-stagnation');
  assert.equal(stag.find((r) => r.window?.end === 1)?.value, 'stagnated', 'second window with the same failure signal stagnates');
  assert.equal(stag.find((r) => r.window?.end === 0)?.value, 'unknown', 'first window is too small');

  resetSeq();
  const recovered = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('judgment.recorded', { kind: 'injection', text: 'please continue' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('tool.result', { name: 'write', call_id: 'c9', is_error: false, text: 'wrote fix' }),
    ev('node.succeeded', { output: 'fixed and done now' }, { node_id: 'turn-2' }),
  ];
  const b = makeSnapshot(recovered);
  await runReplay({ snapshotRoot: b.root, runId: TEST_RUN, outDir: b.out });
  assert.equal(readDecisions(b.out).find((r) => r.judgment === 'progress-stagnation' && r.window?.end === 1)?.value, 'progress');
});

test('window verdicts: verbal completion is not progress and a new task resets the window', async () => {
  resetSeq();
  const verbal = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('judgment.recorded', { kind: 'injection', text: '等等，改一下' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('node.succeeded', { output: 'done, fixed it' }, { node_id: 'turn-2' }),
  ];
  const a = makeSnapshot(verbal);
  await runReplay({ snapshotRoot: a.root, runId: TEST_RUN, outDir: a.out });
  const aRecords = readDecisions(a.out);
  assert.equal(aRecords.find((r) => r.judgment === 'turn-outcome' && r.turn === 'turn-2')?.value, 'unknown');
  assert.equal(aRecords.find((r) => r.judgment === 'completion-evidence' && r.turn === 'turn-2')?.value, 'insufficient-evidence');
  assert.equal(aRecords.find((r) => r.judgment === 'progress-stagnation' && r.window?.end === 1)?.value, 'unknown', 'verbal completion cannot claim progress');

  resetSeq();
  const separateTasks = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task one' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('judgment.recorded', { kind: 'task_input', text: 'task two' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-2' }),
  ];
  const b = makeSnapshot(separateTasks);
  await runReplay({ snapshotRoot: b.root, runId: TEST_RUN, outDir: b.out });
  const win = readDecisions(b.out).find((r) => r.judgment === 'progress-stagnation' && r.window?.end === 1);
  assert.equal(win?.value, 'unknown', 'same failure across two tasks is not stagnation');
  assert.equal(win?.window?.start, 1, 'a new task input starts a fresh window');
});

test('out-of-vocabulary task input stays unknown and never reports progress', async () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'debug the crash' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('judgment.recorded', { kind: 'injection', text: 'please continue' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote hunk' }),
    ev('node.succeeded', { output: 'patched it, done' }, { node_id: 'turn-2' }),
  ];
  const { root, out } = makeSnapshot(events);
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  const records = readDecisions(out);
  assert.equal(records.find((r) => r.judgment === 'turn-outcome' && r.turn === 'turn-2')?.value, 'unknown');
  assert.equal(records.find((r) => r.judgment === 'completion-evidence' && r.turn === 'turn-2')?.value, 'unknown');
  assert.equal(records.find((r) => r.judgment === 'progress-stagnation' && r.window?.end === 1)?.value, 'unknown');
});

test('real pi adapter shape: assistant and tool node.succeeded in one turn do not poison attribution', async () => {
  const mapped = mapPiStream([
    { type: 'session', id: 'pi-session', cwd: '/tmp/x', version: '1' },
    { type: 'turn_start' },
    { type: 'message_start', message: { role: 'user', content: 'what does the note say?' } },
    { type: 'message_start', message: { role: 'assistant' } },
    { type: 'message_end', message: { role: 'assistant', content: 'it says hello', stopReason: 'toolUse', model: 'faux', provider: 'faux', responseId: 'r1' } },
    { type: 'message_end', message: { role: 'tool', toolName: 'read', toolCallId: 'c1', isError: false } },
    { type: 'agent_settled' },
  ]).events;
  const events = mapped.map((e, i) => ({ seq: i + 1, ts: '2026-12-18T00:00:00.000Z', run_id: TEST_RUN, ...e }));
  const { root, out } = makeSnapshot(events);
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  const records = readDecisions(out);
  assert.equal(records.find((r) => r.judgment === 'turn-outcome')?.value, 'completed', 'same-type duplicate succeeded terminals keep the turn attributable');
  assert.equal(records.find((r) => r.judgment === 'completion-evidence')?.value, 'not-applicable');
});

test('failure markers only count for execution/test tools and ignore zero failing', async () => {
  resetSeq();
  const clean = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'read', call_id: 'c1', is_error: false, text: 'const FAILED = true; // FAIL' }),
    ev('tool.result', { name: 'grep', call_id: 'c2', is_error: false, text: 'src/a.ts:not ok FAILED' }),
    ev('tool.result', { name: 'write', call_id: 'c3', is_error: false, text: 'wrote hunk' }),
    ev('node.succeeded', { output: 'patched it, done' }, { node_id: 'turn-1' }),
  ];
  const a = makeSnapshot(clean);
  await runReplay({ snapshotRoot: a.root, runId: TEST_RUN, outDir: a.out });
  const aRecords = readDecisions(a.out);
  assert.equal(aRecords.find((r) => r.judgment === 'turn-outcome')?.value, 'completed', 'FAILED in a read/grep result is not a tool failure');
  assert.equal(aRecords.find((r) => r.judgment === 'completion-evidence')?.value, 'supported');

  resetSeq();
  const zero = [
    ev('judgment.recorded', { kind: 'task_input', text: 'run the tests' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'bash', call_id: 'c4', is_error: false, text: 'Tests: 2 passed, 0 failing tests' }),
    ev('node.succeeded', { output: 'all tests passed' }, { node_id: 'turn-1' }),
  ];
  const b = makeSnapshot(zero);
  await runReplay({ snapshotRoot: b.root, runId: TEST_RUN, outDir: b.out });
  const bRecords = readDecisions(b.out);
  assert.equal(bRecords.find((r) => r.judgment === 'turn-outcome')?.value, 'completed', '0 failing is not a failure');
  assert.equal(bRecords.find((r) => r.judgment === 'completion-evidence')?.value, 'supported');
});

test('mid-run cancellation is not persisted and can be retried on the next replay', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const ac = new AbortController();
  let calls = 0;
  const cancelling: DecisionModel = {
    name: 'cancelling',
    version: 'cancel-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      calls += 1;
      if (calls === 1) return { value: 'completed', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      ac.abort();
      return new Promise<DecideOutput>(() => {});
    },
  };
  const first = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: cancelling, signal: ac.signal });
  assert.equal(first.written, 1, 'only the completed judgment before cancellation is persisted');
  assert.equal(readDecisions(out).length, 1);
  assert.ok(readDecisions(out).every((r) => r.value !== 'error'), 'cancellation leaves no blocking error record');
  const second = await runReplay({
    snapshotRoot: root,
    runId: TEST_RUN,
    outDir: out,
    model: { name: 'cancelling', version: 'cancel-v1', decide: (input) => createFakeDecisionModel().decide(input) },
  });
  assert.equal(second.duplicates, 1, 'the prior record still dedupes');
  assert.equal(second.written, 2, 'cancelled and remaining judgments are judged on retry');
  const records = readDecisions(out);
  assert.equal(records.length, 3);
  assert.equal(records.find((r) => r.judgment === 'completion-evidence')?.value, 'supported');
  assert.equal(records.find((r) => r.judgment === 'progress-stagnation')?.value, 'unknown');
});

test('traversal blob reference is rejected as invalid-blob-ref, not read from the filesystem', async () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'done', output_blob: '../../../etc/passwd' }, { node_id: 'turn-1' }),
  ];
  const { root, out } = makeSnapshot(events);
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  const records = readDecisions(out);
  assert.ok(records.some((r) => r.value === 'error' && r.error_kind === 'invalid-blob-ref'));
});

test('illegal model output, exceptions and cross-turn refs are isolated; other judgments continue', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  let n = 0;
  const hostile: DecisionModel = {
    name: 'hostile',
    version: 'hostile-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      n += 1;
      if (n === 1) throw new Error('model boom');
      if (n === 2) return { value: 'nonsense', reason: 'bad enum', refs: [] };
      return { value: 'unknown', reason: 'ok', refs: ['seq:999:node.succeeded'] }; // fabricated ref
    },
  };
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: hostile });
  const records = readDecisions(out);
  assert.equal(records.length, 3);
  assert.ok(records.every((r) => r.value === 'error'), 'all three judgments fail isolated');
  assert.ok(records.some((r) => r.error_kind === 'exception'));
  assert.ok(records.some((r) => r.error_kind === 'invalid-output'));
  assert.ok(records.some((r) => r.error_kind === 'invalid-output'));
});

test('timeout and pre-aborted cancellation do not wait for the model', async () => {
  const { root, out } = makeSnapshot(cleanTurn());
  const hanging: DecisionModel = {
    name: 'hanging',
    version: 'hanging-v1',
    decide: () => new Promise<DecideOutput>(() => {}), // never resolves
  };
  const t0 = Date.now();
  const summary = await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: hanging, timeoutMs: 40 });
  assert.ok(Date.now() - t0 < 5000, 'replay must time out, not hang');
  assert.equal(summary.errors, 3);
  assert.ok(readDecisions(out).every((r) => r.error_kind === 'timeout'));

  const { out: out2 } = makeSnapshot(cleanTurn());
  const aborted = new AbortController();
  aborted.abort();
  const model = counting(createFakeDecisionModel());
  await assert.rejects(() => runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out2, model: model as unknown as DecisionModel, signal: aborted.signal }), ReplayError);
  assert.deepEqual(model.calls, [], 'pre-aborted replay must make zero model calls');
  assert.equal(readDecisions(out2).length, 0, 'pre-aborted replay writes nothing');
});

test('blob tail failure: failure marker at the end of a long blob result contradicts a pass claim', async () => {
  resetSeq();
  const hash = 'abcdef0123456789';
  const blobText = `PASS line\n` + 'ok '.repeat(800) + '\nFAIL src/a.test.ts (32ms)';
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'run the tests' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'bash', call_id: 'c1', is_error: false, blob: hash, truncated: true }),
    ev('node.succeeded', { output: 'all tests passed' }, { node_id: 'turn-1' }),
  ];
  const { root, out } = makeSnapshot(events, new Map([[hash, blobText]]));
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out });
  const records = readDecisions(out);
  assert.equal(records.find((r) => r.judgment === 'completion-evidence')?.value, 'contradicted', 'tail failure must not be lost to head truncation');
});

test('blob failure markers cover counted failures without flagging zero failures', async () => {
  resetSeq();
  const hashFail = 'abcdef0123456790';
  const eventsFail = [
    ev('judgment.recorded', { kind: 'task_input', text: 'run the tests' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'bash', call_id: 'c1', is_error: false, blob: hashFail, truncated: true }),
    ev('node.succeeded', { output: 'all tests passed' }, { node_id: 'turn-1' }),
  ];
  const textFail = 'running suite\n' + 'log line\n'.repeat(100) + 'Tests: 1 failed, 2 passed, 3 total';
  const a = makeSnapshot(eventsFail, new Map([[hashFail, textFail]]));
  await runReplay({ snapshotRoot: a.root, runId: TEST_RUN, outDir: a.out });
  assert.equal(readDecisions(a.out).find((r) => r.judgment === 'completion-evidence')?.value, 'contradicted', '1 failed at the tail contradicts a pass claim');

  resetSeq();
  const hashPass = 'abcdef0123456791';
  const eventsPass = [
    ev('judgment.recorded', { kind: 'task_input', text: 'run the tests' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'bash', call_id: 'c1', is_error: false, blob: hashPass, truncated: true }),
    ev('node.succeeded', { output: 'all tests passed' }, { node_id: 'turn-1' }),
  ];
  const textPass = 'running suite\n' + 'log line\n'.repeat(100) + 'ℹ pass 2\nℹ fail 0\nTests: 2 passed, 0 failed, 2 total';
  const b = makeSnapshot(eventsPass, new Map([[hashPass, textPass]]));
  await runReplay({ snapshotRoot: b.root, runId: TEST_RUN, outDir: b.out });
  const bRecords = readDecisions(b.out);
  assert.equal(bRecords.find((r) => r.judgment === 'completion-evidence')?.value, 'supported', 'tail pass summary supports the claim');
  assert.equal(bRecords.find((r) => r.judgment === 'turn-outcome')?.value, 'completed');
});

test('redaction and truncation: secrets never reach the model or the output file', async () => {
  resetSeq();
  const secret = 'sk-proj-FAKE-SECRET-VALUE-123';
  const longInput = `key is ${secret} ` + 'x'.repeat(3000);
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: longInput }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'done' }, { node_id: 'turn-1' }),
  ];
  const { root, out } = makeSnapshot(events);
  const seen: string[] = [];
  const capture: DecisionModel = {
    name: 'capture',
    version: 'capture-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      seen.push(JSON.stringify({ turn: input.turn ?? null, window: input.window ?? null }));
      if (input.judgment === 'turn-outcome') return { value: 'completed', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      if (input.judgment === 'completion-evidence') return { value: 'not-applicable', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      return { value: 'unknown', reason: 'ok', refs: input.allowedRefs };
    },
  };
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: capture });
  assert.ok(seen.length > 0);
  assert.ok(seen.every((s) => !s.includes('FAKE-SECRET')), 'every serialized model input (turn + window) must be redacted');
  const records = readDecisions(out);
  assert.ok(!JSON.stringify(records).includes('FAKE-SECRET'), 'output records must not contain the secret');
  assert.ok(records.every((r) => r.reason.length <= 200));
});

test('failed payload error text never reaches the model input or the output file', async () => {
  resetSeq();
  const secret = 'sk-proj-FAKE-SECRET-VALUE-123';
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { error: `provider exploded token=${secret}` }, { node_id: 'turn-1' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('node.failed', { error: `provider exploded token=${secret}` }, { node_id: 'turn-2' }),
  ];
  const { root, out } = makeSnapshot(events);
  const seen: string[] = [];
  const capture: DecisionModel = {
    name: 'capture',
    version: 'capture-v1',
    async decide(input: DecideInput): Promise<DecideOutput> {
      seen.push(JSON.stringify({ turn: input.turn ?? null, window: input.window ?? null }));
      if (input.judgment === 'turn-outcome') return { value: 'failed', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      if (input.judgment === 'completion-evidence') return { value: 'unknown', reason: 'ok', refs: input.allowedRefs };
      return { value: 'stagnated', reason: 'ok', refs: input.allowedRefs };
    },
  };
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: capture });
  assert.ok(seen.every((s) => !s.includes('FAKE-SECRET')), 'window signatures and turn reasons must be redacted too');
  assert.ok(!JSON.stringify(readDecisions(out)).includes('FAKE-SECRET'));
});

test('node ids and model versions are redacted and length-bounded in model input and records', async () => {
  resetSeq();
  const secret = 'sk-proj-FAKE-SECRET-NODE-123';
  const rawNode = `${secret}-${'n'.repeat(200)}`;
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: rawNode }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote hunk' }),
    ev('node.succeeded', { output: 'patched the file' }, { node_id: rawNode }),
  ];
  const { root, out } = makeSnapshot(events);
  const seen: string[] = [];
  const capture: DecisionModel = {
    name: 'capture-node',
    version: `sk-proj-FAKE-SECRET-VERSION-123-${'v'.repeat(300)}`,
    async decide(input: DecideInput): Promise<DecideOutput> {
      seen.push(JSON.stringify({ turn: input.turn ?? null, window: input.window ?? null, allowedRefs: input.allowedRefs }));
      if (input.judgment === 'turn-outcome') return { value: 'completed', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      if (input.judgment === 'completion-evidence') return { value: 'supported', reason: 'ok', refs: input.allowedRefs.slice(0, 1) };
      return { value: 'unknown', reason: 'ok', refs: input.allowedRefs };
    },
  };
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: capture });
  assert.equal(seen.length, 3);
  assert.ok(seen.every((s) => !s.includes('FAKE-SECRET')), 'raw node id secret must not reach the model input');
  for (const raw of seen) {
    const parsed = JSON.parse(raw) as { turn: { nodeId: string | null } | null };
    assert.ok(!parsed.turn || ((parsed.turn.nodeId ?? '').length <= 64), 'model-facing nodeId is length-bounded');
  }
  const records = readDecisions(out);
  assert.ok(!JSON.stringify(records).includes('FAKE-SECRET'), 'node id and model version secrets must not be persisted');
  assert.ok(records.every((r) => r.turn === undefined || r.turn.length <= 64), 'persisted turn label is bounded');
  assert.ok(records.every((r) => r.model_version.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(r.model_version)), 'persisted model version is normalized and bounded');
  // A long non-secret version is also clipped to the safe bound.
  const longModel = { ...createFakeDecisionModel(), version: 'version-' + 'v'.repeat(200) };
  await runReplay({ snapshotRoot: root, runId: TEST_RUN, outDir: out, model: longModel });
  const all = readDecisions(out);
  assert.equal(all.length, 6);
  assert.ok(all.every((r) => r.model_version.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(r.model_version)));
});

test('default-off structure: production code never imports the observer and it never touches EventStore', () => {
  assert.equal(existsSync(join('src', 'decision')), true, 'decision module must exist for this test to mean anything');
  assert.equal(existsSync(join('src', 'store', 'decision.ts')), true);
  const allSrc: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name.endsWith('.ts')) allSrc.push(p);
    }
  };
  walk(join('src'));
  const decisionDir = join('src', 'decision');
  const storeFile = join('src', 'store', 'decision.ts');
  const production = allSrc.filter((f) => !f.startsWith(decisionDir) && f !== storeFile);
  assert.ok(production.includes(join('src', 'cli.ts')) && production.includes(join('src', 'harness', 'session.ts')));
  for (const f of production) {
    const text = readFileSync(f, 'utf8');
    assert.ok(!/from\s+['"][^'"]*decision\//.test(text), `${f} must not import the offline observer (default off)`);
  }
  for (const f of readdirSync(decisionDir)) {
    const text = readFileSync(join(decisionDir, f), 'utf8');
    assert.ok(!text.includes('new EventStore'), `src/decision/${f} must not construct EventStore (source stays read-only)`);
    assert.ok(!/from\s+['"][^'"]*store\/events/.test(text), `src/decision/${f} must not import the event store (source stays read-only)`);
  }
});
