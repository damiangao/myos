// turn-outcome: the fake judges an ended turn from input, answer and tool
// results; the run-level ok flag never decides.
import { test } from 'node:test';
import assert from 'node:assert';
import { createFakeDecisionModel } from '../../src/decision/fake-model.ts';
import { buildTurnSummary, groupTurns, parseEventsText } from '../../src/decision/summarize.ts';
import type { TurnSummary } from '../../src/decision/types.ts';
import { ev, resetSeq, TEST_RUN } from './decision-helpers.ts';

const fake = createFakeDecisionModel();
const signal = new AbortController().signal;

async function outcome(s: TurnSummary) {
  const o = await fake.decide({ judgment: 'turn-outcome', turn: s, allowedRefs: s.refs, signal });
  return o.value;
}

function pri(over: Partial<TurnSummary> = {}): TurnSummary {
  const inputPreview = over.inputPreview !== undefined ? over.inputPreview : 'fix the bug';
  return {
    turnIndex: 0,
    taskIndex: 0,
    nodeId: 'turn-1',
    startSeq: 1,
    inputPreview,
    inputKind: inputPreview ? 'task_input' : null,
    taskInputPreview: inputPreview,
    inputRef: 'seq:1:judgment.recorded',
    answerPreview: 'answer text',
    answerRef: 'seq:3:node.succeeded',
    tools: [],
    artifactCount: 0,
    terminal: 'succeeded',
    terminalReason: null,
    readable: true,
    unreadableReason: null,
    attribution: 'ok',
    refs: ['seq:1:judgment.recorded', 'seq:3:node.succeeded'],
    ...over,
  };
}

test('succeeded turn with clean relevant execution is completed (not from ok)', async () => {
  const v = await outcome(pri({
    tools: [{ name: 'write', callId: 'c1', isError: false, answered: true, textPreview: 'wrote hunk', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' }],
    refs: ['seq:1:judgment.recorded', 'seq:2:tool.result', 'seq:3:node.succeeded'],
  }));
  assert.equal(v, 'completed');
});

test('execution-like input with only an unrelated read is NOT completed (no relevant evidence)', async () => {
  const v = await outcome(pri({
    tools: [{ name: 'read', callId: 'c1', isError: false, answered: true, textPreview: 'file text', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' }],
    refs: ['seq:1:judgment.recorded', 'seq:2:tool.result', 'seq:3:node.succeeded'],
  }));
  assert.equal(v, 'unknown', 'a clean read alone must not close an execution task');
});

test('read task with matching read evidence still completes', async () => {
  const v = await outcome(pri({
    inputPreview: 'read the note file',
    tools: [{ name: 'read', callId: 'c1', isError: false, answered: true, textPreview: 'hello', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' }],
    refs: ['seq:1:judgment.recorded', 'seq:2:tool.result', 'seq:3:node.succeeded'],
  }));
  assert.equal(v, 'completed');
});

test('plain successful shell without execution facts does not complete a change task', async () => {
  const v = await outcome(pri({
    tools: [{ name: 'bash', callId: 'c1', isError: false, answered: true, textPreview: 'ok', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' }],
  }));
  assert.equal(v, 'unknown', 'an empty shell success proves nothing about fixing');
});

test('test task requires a passing test result, not just a shell call', async () => {
  const plain = { name: 'bash', callId: 'c1', isError: false, answered: true, textPreview: 'ok', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };
  const passed = { name: 'bash', callId: 'c1', isError: false, answered: true, textPreview: 'Tests: 2 passed, 0 failed', hasFailureEvidence: false, hasTestPassEvidence: true, ref: 'seq:2:tool.result' };
  assert.equal(await outcome(pri({ inputPreview: 'run the tests', tools: [plain] })), 'unknown');
  assert.equal(await outcome(pri({ inputPreview: 'run the tests', tools: [passed] })), 'completed');
});

test('multi-action task requires evidence for every action', async () => {
  const write = { name: 'write', callId: 'c1', isError: false, answered: true, textPreview: 'wrote hunk', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };
  const passed = { name: 'bash', callId: 'c2', isError: false, answered: true, textPreview: 'PASS src/a.test.ts', hasFailureEvidence: false, hasTestPassEvidence: true, ref: 'seq:3:tool.result' };
  const inputPreview = 'fix the bug and run the tests';
  assert.equal(await outcome(pri({ inputPreview, tools: [write] })), 'unknown');
  assert.equal(await outcome(pri({ inputPreview, tools: [write, passed] })), 'completed');
});

test('information task answered cleanly is completed', async () => {
  const v = await outcome(pri({ inputPreview: 'what does limits.ts do?' }));
  assert.equal(v, 'completed');
});

test('injection turn inherits the owning task action intent without repeated action words', async () => {
  const write = { name: 'write', callId: 'c1', isError: false, answered: true, textPreview: 'wrote hunk', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };
  const testPass = { name: 'bash', callId: 'c2', isError: false, answered: true, textPreview: 'Tests: 2 passed', hasFailureEvidence: false, hasTestPassEvidence: true, ref: 'seq:3:tool.result' };
  for (const injection of ['please continue', '等等，改一下']) {
    assert.equal(
      await outcome(pri({ inputKind: 'injection', inputPreview: injection, taskInputPreview: 'fix the bug', answerPreview: 'done, fixed it' })),
      'unknown',
      `verbal completion on injection ${JSON.stringify(injection)} must not complete a change task`,
    );
  }
  assert.equal(
    await outcome(pri({ inputKind: 'injection', inputPreview: 'please continue', taskInputPreview: 'fix the bug', answerPreview: 'done', tools: [write] })),
    'completed',
    'a clean write still completes the inherited change task',
  );
  assert.equal(
    await outcome(pri({ inputKind: 'injection', inputPreview: 'please continue', taskInputPreview: 'run the tests', answerPreview: 'done', tools: [write] })),
    'unknown',
    'the inherited test action still requires passing test evidence',
  );
  assert.equal(
    await outcome(pri({ inputKind: 'injection', inputPreview: '等等，改一下', taskInputPreview: 'run the tests', answerPreview: 'done', tools: [testPass] })),
    'completed',
  );
});

test('unrecognized task input is conservative unknown, never an information question', async () => {
  for (const input of ['debug the crash', '等等，改一下', 'please continue']) {
    assert.equal(
      await outcome(pri({ inputPreview: input, answerPreview: 'done, fixed it' })),
      'unknown',
      `unrecognized input ${JSON.stringify(input)} must not default to completed`,
    );
  }
});

test('ambiguous attribution is unknown, never borrowed from another turn', async () => {
  assert.equal(await outcome(pri({ attribution: 'mismatched', terminal: null, answerPreview: null, answerRef: null })), 'unknown');
  assert.equal(await outcome(pri({ attribution: 'missing-id', terminal: null, answerPreview: null, answerRef: null })), 'unknown');
  assert.equal(await outcome(pri({ attribution: 'conflicting', terminal: null, answerPreview: null, answerRef: null })), 'unknown');
});

test('succeeded turn with a tool error is partially-completed even when the answer claims done', async () => {
  const v = await outcome(pri({
    answerPreview: 'all done, no problem',
    tools: [{ name: 'bash', callId: 'c1', isError: true, answered: true, textPreview: 'exit code 1', hasFailureEvidence: true, hasTestPassEvidence: false, ref: 'seq:2:tool.result' }],
    refs: ['seq:1:judgment.recorded', 'seq:2:tool.result', 'seq:3:node.succeeded'],
  }));
  assert.equal(v, 'partially-completed');
});

test('failed terminal: timeout/aborted are blocked, others are failed', async () => {
  assert.equal(await outcome(pri({ terminal: 'failed', terminalReason: 'timeout', answerPreview: null, answerRef: null })), 'blocked');
  assert.equal(await outcome(pri({ terminal: 'failed', terminalReason: 'aborted_by_user', answerPreview: null, answerRef: null })), 'blocked');
  assert.equal(await outcome(pri({ terminal: 'failed', terminalReason: 'provider_down', answerPreview: null, answerRef: null })), 'failed');
});

test('unknown: no terminal, missing input, empty answer, unreadable turn', async () => {
  assert.equal(await outcome(pri({ terminal: null, answerPreview: null, answerRef: null })), 'unknown');
  assert.equal(await outcome(pri({ inputPreview: null, inputRef: null })), 'unknown');
  assert.equal(await outcome(pri({ answerPreview: '' })), 'unknown');
  assert.equal(await outcome(pri({ answerPreview: null, answerRef: null })), 'unknown');
  assert.equal(await outcome(pri({ readable: false, unreadableReason: 'missing-blob' })), 'unknown');
});

test('grouping: tool events belong to the turn segment that contains them', () => {
  resetSeq();
  const events = [
    ev('run.started', { via: 'session' }),
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.called', { name: 'read', call_id: 'c1' }),
    ev('tool.result', { name: 'read', call_id: 'c1', is_error: false, text: 'hello' }),
    ev('node.succeeded', { output: 'ans' }, { node_id: 'turn-1' }),
    ev('run.finished', { status: 'ok' }),
  ];
  const { events: parsed, bad } = parseEventsText(events.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN);
  assert.equal(bad.length, 0);
  const turns = groupTurns(parsed);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.nodeId, 'turn-1');
  assert.equal(turns[0]!.tools.length, 1);
  assert.equal(turns[0]!.tools[0]!.callId, 'c1');
  assert.equal(turns[0]!.terminal?.type, 'node.succeeded');
  assert.ok(turns[0]!.input, 'task input attaches to the first turn');
});

test('grouping: transcript backfill after the terminal event stays with the finished turn', () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'ans' }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'grep', call_id: 'late1', is_error: false, text: 'match' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
    ev('node.succeeded', { output: 'ans2' }, { node_id: 'turn-2' }),
  ];
  const { events: parsed } = parseEventsText(events.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN);
  const turns = groupTurns(parsed);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.tools.length, 1);
  assert.equal(turns[0]!.tools[0]!.callId, 'late1');
  assert.equal(turns[1]!.tools.length, 0);
  assert.equal(turns[1]!.input, undefined, 'second turn has no new task input');
});

test('grouping: a terminal carrying another turn id is NOT borrowed', () => {
  resetSeq();
  // The turn-1 segment contains a terminal labelled turn-2 (projected
  // out of order): the old fallback borrowed it as turn-1's own.
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'for turn-2' }, { node_id: 'turn-2' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
  ];
  const { events: parsed } = parseEventsText(events.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN);
  const turns = groupTurns(parsed);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.terminal, undefined, 'turn-1 must not borrow turn-2 terminal');
  assert.equal(turns[0]!.attribution, 'mismatched');
  assert.equal(turns[1]!.terminal, undefined, 'turn-2 terminal arrived before its own start (by seq) and cannot attach to turn-1');
});

test('grouping: same-type duplicate terminals collapse to one terminal type', () => {
  resetSeq();
  // Real pi adapter shape: an assistant message_end and a tool message_end
  // both emit node.succeeded for the same turn id.
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'what does the file do?' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'it reads a note', stop_reason: 'toolUse' }, { node_id: 'turn-1' }),
    ev('node.succeeded', { tool: 'read', tool_call_id: 'c1', is_error: false }, { node_id: 'turn-1' }),
  ];
  const turns = groupTurns(parseEventsText(events.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(turns[0]!.attribution, 'ok', 'same-type duplicate succeeded terminals are not conflicting');
  assert.equal(turns[0]!.terminal?.payload.output, 'it reads a note', 'the answer-bearing succeeded terminal is selected');
  const summary = buildTurnSummary(turns[0]!, () => undefined);
  assert.equal(summary.attribution, 'ok');
  assert.equal(summary.terminal, 'succeeded');
  assert.equal(summary.answerPreview, 'it reads a note');

  resetSeq();
  const identical = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'same' }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'same' }, { node_id: 'turn-1' }),
  ];
  const dupTurns = groupTurns(parseEventsText(identical.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(dupTurns[0]!.attribution, 'ok');
  assert.equal(dupTurns[0]!.terminal?.payload.output, 'same');
});

test('grouping: contradictory terminals stay conflicting', () => {
  resetSeq();
  const differingOutputs = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'answer one' }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'answer two' }, { node_id: 'turn-1' }),
  ];
  const outTurns = groupTurns(parseEventsText(differingOutputs.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(outTurns[0]!.attribution, 'conflicting', 'differing succeeded outputs are contradictory');
  assert.equal(outTurns[0]!.terminal, undefined);

  resetSeq();
  const differingReasons = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'timeout' }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'provider_down' }, { node_id: 'turn-1' }),
  ];
  const failTurns = groupTurns(parseEventsText(differingReasons.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(failTurns[0]!.attribution, 'conflicting', 'differing failed reasons are contradictory');
  assert.equal(failTurns[0]!.terminal, undefined);
});

test('grouping: mixed own and foreign terminals or duplicate own terminals are conflicting', () => {
  resetSeq();
  const mixed = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'own' }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'x' }, { node_id: 'turn-2' }),
    ev('node.started', { step: 2 }, { node_id: 'turn-2' }),
  ];
  const mixedTurns = groupTurns(parseEventsText(mixed.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(mixedTurns[0]!.terminal, undefined, 'mixed terminals are not attributable');
  assert.equal(mixedTurns[0]!.attribution, 'conflicting');

  resetSeq();
  const duplicate = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'a' }, { node_id: 'turn-1' }),
    ev('node.failed', { reason: 'b' }, { node_id: 'turn-1' }),
  ];
  const dupTurns = groupTurns(parseEventsText(duplicate.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(dupTurns[0]!.terminal, undefined, 'duplicate own terminals are ambiguous');
  assert.equal(dupTurns[0]!.attribution, 'conflicting');
});

test('grouping: a tool result carrying another node id conflicts with the segment', () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'task' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('tool.result', { name: 'write', call_id: 'c1', is_error: false, text: 'ok' }, { node_id: 'turn-2' }),
    ev('node.succeeded', { output: 'done' }, { node_id: 'turn-1' }),
  ];
  const turns = groupTurns(parseEventsText(events.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(turns[0]!.attribution, 'conflicting');
  assert.equal(turns[0]!.terminal, undefined, 'a conflicting event makes the whole turn ambiguous');
  assert.equal(turns[0]!.tools.length, 0, 'the foreign-node tool must not be attributed to turn-1');
});

test('grouping: a task input carrying another node id conflicts and is not inherited', () => {
  resetSeq();
  const events = [
    ev('judgment.recorded', { kind: 'task_input', text: 'fix the bug' }, { node_id: 'turn-2' }),
    ev('node.started', { step: 1 }, { node_id: 'turn-1' }),
    ev('node.succeeded', { output: 'done' }, { node_id: 'turn-1' }),
  ];
  const turns = groupTurns(parseEventsText(events.map((e) => JSON.stringify(e)).join('\n') + '\n', TEST_RUN).events);
  assert.equal(turns[0]!.attribution, 'conflicting');
  assert.equal(turns[0]!.terminal, undefined);
  assert.equal(turns[0]!.input, undefined);
  assert.equal(turns[0]!.taskInput, undefined);
});

test('parse: bad lines and wrong-run events are isolated, good events survive', () => {
  resetSeq();
  const good = ev('judgment.recorded', { kind: 'task_input', text: 'task' });
  const wrongRun = ev('node.started', {}, { node_id: 'turn-1', run_id: 'r-other' });
  const noSeq = { ts: 't', type: 'node.started', run_id: TEST_RUN, payload: {} } as unknown as Record<string, unknown>;
  const text = [JSON.stringify(good), '{not json', JSON.stringify(wrongRun), JSON.stringify(noSeq), ''].join('\n');
  const { events, bad } = parseEventsText(text, TEST_RUN);
  assert.equal(events.length, 1);
  assert.equal(bad.length, 3);
  assert.ok(bad.every((b) => b.error.length > 0));
});
