// progress-stagnation: bounded same-task windows distinguish progress /
// stagnation / unknown; repetition without new evidence is stagnated.
import { test } from 'node:test';
import assert from 'node:assert';
import { createFakeDecisionModel } from '../../src/decision/fake-model.ts';
import { buildTurnSummary, buildWindowSummary, groupTurns, parseEventsText } from '../../src/decision/summarize.ts';
import type { TurnSummary, WindowSummary, WindowTurnFact } from '../../src/decision/types.ts';
import { ev, resetSeq, TEST_RUN } from './decision-helpers.ts';

const fake = createFakeDecisionModel();
const signal = new AbortController().signal;

async function stagnation(turns: WindowTurnFact[], endIndex: number, over: Partial<WindowSummary> = {}) {
  const w: WindowSummary = { endTurnIndex: endIndex, startTurnIndex: 0, windowSize: 5, turns, refs: turns.map((t) => `seq:${t.turnIndex + 1}:turn`), ...over };
  const o = await fake.decide({ judgment: 'progress-stagnation', window: w, allowedRefs: w.refs, signal });
  return o.value;
}

const failed = (turnIndex: number, sig: string, toolSuccess = 0): WindowTurnFact =>
  ({ turnIndex, completed: false, failedSig: sig, toolSuccess, readable: true });
const done = (turnIndex: number, toolSuccess = 1): WindowTurnFact =>
  ({ turnIndex, completed: true, failedSig: null, toolSuccess, readable: true });

test('repeated failure with the same signature and no successful tools is stagnated', async () => {
  assert.equal(await stagnation([failed(0, 'failed:provider_down'), failed(1, 'failed:provider_down')], 1), 'stagnated');
  // tool-name signatures repeat the same way
  assert.equal(await stagnation([failed(0, 'tool:bash:abc123'), failed(1, 'tool:bash:abc123')], 1), 'stagnated');
});

test('later completion in the window is progress', async () => {
  assert.equal(await stagnation([failed(0, 'failed:provider_down'), done(1)], 1), 'progress');
});

test('different failure signatures or new evidence is unknown, not progress or stagnation', async () => {
  assert.equal(await stagnation([failed(0, 'failed:a'), failed(1, 'failed:b')], 1), 'unknown');
  assert.equal(await stagnation([failed(0, 'failed:x', 0), failed(1, 'failed:x', 2)], 1), 'unknown', 'successful tools are new evidence');
  assert.equal(await stagnation([done(0), failed(1, 'failed:x'), failed(2, 'failed:x')], 2), 'unknown', 'a completed turn in the window makes it mixed');
});

test('insufficient window or an unreadable turn in the span is unknown', async () => {
  assert.equal(await stagnation([done(0)], 0), 'unknown');
  assert.equal(await stagnation([
    failed(0, 'failed:x'),
    { turnIndex: 1, completed: false, failedSig: null, toolSuccess: 0, readable: false },
    failed(2, 'failed:x'),
  ], 2), 'unknown');
});

function summarize(events: unknown[]): TurnSummary[] {
  const { events: parsed } = parseEventsText(events.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN);
  return groupTurns(parsed).map((t) => buildTurnSummary(t, () => undefined));
}

async function judgeWindow(w: WindowSummary) {
  const o = await fake.decide({ judgment: 'progress-stagnation', window: w, allowedRefs: w.refs, signal });
  return o.value;
}

test('buildWindowSummary: a verbal fix without execution evidence is not completed progress', async () => {
  for (const injection of ['please continue', '等等，改一下']) {
    resetSeq();
    const summaries = summarize([
      ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
      ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
      ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
      ev('judgment.recorded', { kind: 'injection', text: injection }),
      ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
      ev('node.succeeded', { output: 'done, fixed it' }, { node_id: 'turn-2' }),
    ]);
    const w = buildWindowSummary(summaries, 1, 5);
    assert.equal(w.turns.length, 2);
    assert.equal(summaries[1]!.taskInputPreview, 'fix the bug', 'injection inherits the owning task input');
    assert.equal(w.turns[1]!.completed, false, `verbal completion must not count for injection ${JSON.stringify(injection)}`);
    assert.equal(await judgeWindow(w), 'unknown', 'verbal completion in the latest turn is not progress');
  }
});

test('buildWindowSummary: a verified change completion in the latest turn is progress', async () => {
  resetSeq();
  const summaries = summarize([
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('judgment.recorded', { kind: 'injection', text: 'please continue' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote fix' }),
    ev('node.succeeded', { output: 'patched it' }, { node_id: 'turn-2' }),
  ]);
  const w = buildWindowSummary(summaries, 1, 5);
  assert.equal(w.turns[1]!.completed, true);
  assert.equal(await judgeWindow(w), 'progress');
});

test('buildWindowSummary: an out-of-vocabulary task input cannot report progress', async () => {
  resetSeq();
  const summaries = summarize([
    ev('judgment.recorded', { kind: 'task_input', text: 'debug the crash' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('judgment.recorded', { kind: 'injection', text: 'please continue' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'wrote fix' }),
    ev('node.succeeded', { output: 'patched it, done' }, { node_id: 'turn-2' }),
  ]);
  const w = buildWindowSummary(summaries, 1, 5);
  assert.equal(summaries[1]!.taskInputPreview, 'debug the crash');
  assert.equal(w.turns[1]!.completed, false);
  assert.equal(await judgeWindow(w), 'unknown');
});

test('buildWindowSummary: task boundaries cut the window to the same task', async () => {
  resetSeq();
  const summaries = summarize([
    ev('judgment.recorded', { kind: 'task_input', text: 'task one' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('judgment.recorded', { kind: 'task_input', text: 'task two' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-2' }),
  ]);
  const w = buildWindowSummary(summaries, 1, 5);
  assert.equal(w.startTurnIndex, 1, 'a new task input resets the window');
  assert.equal(w.turns.length, 1);
  assert.equal(await judgeWindow(w), 'unknown', 'failures across tasks must not look stagnated');
});

test('buildWindowSummary: a conflicting terminal makes the window turn unreadable', async () => {
  resetSeq();
  const summaries = summarize([
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('node.succeeded', { output: 'fixed' }, { node_id: 'turn-2' }),
    ev('node.succeeded', { output: 'other' }, { node_id: 'turn-3' }),
  ]);
  const w = buildWindowSummary(summaries, 1, 5);
  assert.equal(w.turns[1]!.readable, false);
  assert.equal(await judgeWindow(w), 'unknown', 'a conflicting terminal cannot prove progress');
});
