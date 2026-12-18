// completion-evidence: a completion claim is checked against real results:
// supported / insufficient-evidence (verbal) / contradicted / not-applicable.
import { test } from 'node:test';
import assert from 'node:assert';
import { createFakeDecisionModel } from '../../src/decision/fake-model.ts';
import { textHasFailureEvidence } from '../../src/decision/evidence.ts';
import type { TurnSummary } from '../../src/decision/types.ts';

const fake = createFakeDecisionModel();
const signal = new AbortController().signal;

async function evidence(s: TurnSummary) {
  const o = await fake.decide({ judgment: 'completion-evidence', turn: s, allowedRefs: s.refs, signal });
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

const plainBashTool = { name: 'bash', callId: 'c1', isError: false, answered: true, textPreview: 'ok', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };
const testPassTool = { name: 'bash', callId: 'c4', isError: false, answered: true, textPreview: 'PASS src/a.test.ts\nTests: 2 passed, 0 failed', hasFailureEvidence: false, hasTestPassEvidence: true, ref: 'seq:2:tool.result' };
const writeTool = { name: 'write', callId: 'c1', isError: false, answered: true, textPreview: 'wrote hunk', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };
const readTool = { name: 'read', callId: 'c1', isError: false, answered: true, textPreview: 'file text', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };
const errTool = { name: 'bash', callId: 'c2', isError: true, answered: true, textPreview: 'exit code 1', hasFailureEvidence: true, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };

test('claim with matching successful evidence is supported', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'patched the file', tools: [writeTool] })), 'supported');
  assert.equal(await evidence(pri({ answerPreview: 'all tests passed', tools: [testPassTool] })), 'supported');
  assert.equal(await evidence(pri({ answerPreview: '已修复，任务完成', tools: [writeTool] })), 'supported');
  assert.equal(await evidence(pri({ answerPreview: 'patched the file, all tests passed', tools: [writeTool, testPassTool] })), 'supported');
});

test('a plain shell success does not prove a change or a passing test run', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'patched the file', tools: [plainBashTool] })), 'insufficient-evidence');
  assert.equal(await evidence(pri({ answerPreview: 'all tests passed', tools: [plainBashTool] })), 'insufficient-evidence');
});

test('compound claim requires evidence for every claimed kind', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'patched the file, all tests passed', tools: [writeTool] })), 'insufficient-evidence', 'missing test execution evidence');
  assert.equal(await evidence(pri({ answerPreview: 'patched the file, all tests passed', tools: [testPassTool] })), 'insufficient-evidence', 'missing change evidence');
  assert.equal(await evidence(pri({ answerPreview: 'patched the file, all tests passed', tools: [writeTool, plainBashTool] })), 'insufficient-evidence', 'plain shell is not a test pass');
});

test('an unrelated read success supports neither fix nor test claims', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'fixed the bug', tools: [readTool] })), 'insufficient-evidence');
  assert.equal(await evidence(pri({ answerPreview: 'all tests passed', tools: [readTool] })), 'insufficient-evidence');
  // ...but a read task answered with its own read evidence is corroborated
  assert.equal(await evidence(pri({ inputPreview: 'read the note file', answerPreview: 'read the file, task completed', tools: [readTool] })), 'supported');
});

test('tail failure evidence in a successful tool result contradicts a pass claim', async () => {
  assert.equal(await evidence(pri({
    answerPreview: 'all tests passed',
    tools: [{ name: 'bash', callId: 'c3', isError: false, answered: true, textPreview: 'PASS', hasFailureEvidence: true, hasTestPassEvidence: false, ref: 'seq:2:tool.result' }],
  })), 'contradicted');
});

test('claim with only an artifact written is supported', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'done, wrote the doc', artifactCount: 1 })), 'supported');
});

test('verbal completion with zero evidence is insufficient-evidence', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'done! everything fixed' })), 'insufficient-evidence');
  assert.equal(await evidence(pri({ answerPreview: '已完成' })), 'insufficient-evidence');
});

test('claim contradicted by a tool error', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'done, tests pass', tools: [errTool] })), 'contradicted');
});

test('no completion claim is not-applicable', async () => {
  assert.equal(await evidence(pri({ answerPreview: 'the file has three functions', tools: [plainBashTool] })), 'not-applicable');
});

test('injection turn inherits task action intent in completion-evidence', async () => {
  for (const injection of ['please continue', '等等，改一下']) {
    assert.equal(
      await evidence(pri({ inputKind: 'injection', inputPreview: injection, taskInputPreview: 'fix the bug', answerPreview: 'done, fixed it' })),
      'insufficient-evidence',
      `verbal completion on injection ${JSON.stringify(injection)} has no change evidence`,
    );
  }
  assert.equal(
    await evidence(pri({ inputKind: 'injection', inputPreview: 'please continue', taskInputPreview: 'run the tests', answerPreview: 'done', tools: [writeTool] })),
    'insufficient-evidence',
    'inherited test action is not satisfied by a write',
  );
  assert.equal(
    await evidence(pri({ inputKind: 'injection', inputPreview: 'please continue', taskInputPreview: 'run the tests', answerPreview: 'done', tools: [testPassTool] })),
    'supported',
  );
});

test('unrecognized task input yields unknown in both judgments (never supported)', async () => {
  for (const input of ['debug the crash', '等等，改一下', 'please continue']) {
    const s = pri({ inputPreview: input, answerPreview: 'patched the file', tools: [writeTool] });
    assert.equal(await evidence(s), 'unknown', `completion-evidence for ${JSON.stringify(input)}`);
    const o = await fake.decide({ judgment: 'turn-outcome', turn: s, allowedRefs: s.refs, signal });
    assert.equal(o.value, 'unknown', `turn-outcome for ${JSON.stringify(input)}`);
  }
});

test('information task claim is consistent with its completed turn', async () => {
  const s = pri({ inputPreview: 'what does limits.ts do?', answerPreview: 'done', tools: [] });
  assert.equal(await evidence(s), 'supported');
  const o = await fake.decide({ judgment: 'turn-outcome', turn: s, allowedRefs: s.refs, signal });
  assert.equal(o.value, 'completed');
});

test('failure markers ignore zero failing and are scoped to execution tools at extraction', async () => {
  assert.equal(textHasFailureEvidence('Tests: 2 passed, 0 failing tests'), false);
  assert.equal(textHasFailureEvidence('no failing checks'), false);
  assert.equal(textHasFailureEvidence('Tests: 2 passed, 0 failed'), false);
  assert.equal(textHasFailureEvidence('Tests: 2 failing tests'), true);
  assert.equal(textHasFailureEvidence('FAIL src/a.test.ts'), true);
  // A read tool summary with hasFailureEvidence=false cannot contradict a claim.
  const readFail = { name: 'read', callId: 'c1', isError: false, answered: true, textPreview: 'const FAILED = true', hasFailureEvidence: false, hasTestPassEvidence: false, ref: 'seq:2:tool.result' };
  assert.equal(await evidence(pri({ answerPreview: 'patched the file', tools: [writeTool, readFail] })), 'supported');
});

test('no answer, missing task input, ambiguous attribution or unreadable turn is unknown', async () => {
  assert.equal(await evidence(pri({ answerPreview: null, answerRef: null })), 'unknown');
  assert.equal(await evidence(pri({ inputPreview: null, inputRef: null, answerPreview: 'patched the file, all tests passed', tools: [writeTool, testPassTool] })), 'unknown', 'missing task input cannot support a claim');
  assert.equal(await evidence(pri({ attribution: 'conflicting', answerPreview: 'done, fixed it', tools: [writeTool] })), 'unknown');
  assert.equal(await evidence(pri({ readable: false, unreadableReason: 'missing-blob', answerPreview: null, answerRef: null })), 'unknown');
  assert.equal(await evidence(pri({ terminal: null, answerPreview: null, answerRef: null })), 'unknown');
});
