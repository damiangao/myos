// Unit assertion: transcript to tool calls (review #8 + #12). Pure, no model and no disk.
import { test } from 'node:test';
import assert from 'node:assert';
import { toolCallsFrom, toolNamesOf } from '../../src/harness/transcript.ts';

const call = (name: string, args: object = {}) => ({ type: 'toolCall', name, arguments: args });
const entry = (id: string, names: string[]) => ({
  id,
  model: [{ role: 'assistant', content: names.map((n) => call(n)) }],
});

test('只取本轮新增：sinceId 之前的条目全部忽略', () => {
  const entries = [entry('e3', ['grep']), entry('e2', ['read']), entry('e1', ['bash'])];
  assert.deepEqual(toolNamesOf(toolCallsFrom(entries, 'e2')), ['grep']);
});

test('没有边界时会取到全部（旧行为，保留兼容）', () => {
  const entries = [entry('e2', ['grep']), entry('e1', ['read'])];
  // newest-first input -> oldest-first output
  assert.deepEqual(toolNamesOf(toolCallsFrom(entries)), ['read', 'grep']);
});

test('本轮没用工具就返回空', () => {
  const entries = [entry('e3', []), entry('e2', ['read'])];
  assert.deepEqual(toolCallsFrom(entries, 'e3'), []);
});

test('一条消息里多个工具调用按顺序', () => {
  const e = { id: 'e1', model: [{ content: [call('grep', { pattern: 'a' }), call('ls')] }] };
  const calls = toolCallsFrom([e]);
  assert.deepEqual(calls.map((c) => c.name), ['grep', 'ls']);
  assert.match(calls[0]!.args, /pattern/);
});

test('兼容 value.model 形状与畸形输入', () => {
  assert.deepEqual(toolCallsFrom([{ id: 'e1', value: { model: [{ content: [call('find')] }] } }]).map((c) => c.name), ['find']);
  assert.deepEqual(toolCallsFrom([{ id: 'x' }, {} as any, { id: 'y', model: 'not-an-array' as any }]), []);
});

// Tool results must be captured too, or the stream cannot replay what the model saw.
test('toolResultsFrom takes results this turn and reports errors', async () => {
  const { toolResultsFrom } = await import('../../src/harness/transcript.ts');
  const entry = (id: string, name: string, text: string, isError = false) => ({
    id,
    model: [{ role: 'toolResult', toolName: name, isError, content: [{ type: 'text', text }] }],
  });
  const entries = [entry('e3', 'grep', 'src/a.ts:1: hit'), entry('e2', 'read', 'old output'), entry('e1', 'grep', 'older')];
  const r = toolResultsFrom(entries, 'e2');
  assert.equal(r.length, 1);
  assert.equal(r[0]!.name, 'grep');
  assert.match(r[0]!.text, /hit/);
  assert.equal(r[0]!.isError, false);
});

// Calls and results must stay paired and ordered; results with no text (images) still count.
test('toolEventsFrom keeps order and pairing for empty-text results', async () => {
  const { toolEventsFrom } = await import('../../src/harness/transcript.ts');
  const entries = [
    { id: 'e1', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } }] }] },
    { id: 'e2', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', isError: false, content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }] },
    { id: 'e3', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'grep', arguments: { pattern: 'x' } }] }] },
    { id: 'e4', model: [{ role: 'toolResult', toolCallId: 'c2', toolName: 'grep', isError: true, content: [{ type: 'text', text: 'no match' }] }] },
  ];
  const ev = toolEventsFrom(entries);
  assert.deepEqual(ev.map((e) => e.kind), ['call', 'result', 'call', 'result']);
  assert.equal(ev[0]!.kind === 'call' && ev[0]!.callId, 'c1');
  assert.equal(ev[1]!.kind === 'result' && ev[1]!.callId, 'c1');
  assert.equal(ev[1]!.kind === 'result' && ev[1]!.text, '');
  assert.deepEqual(ev[1]!.kind === 'result' && ev[1]!.blocks, ['image']);
  assert.equal(ev[3]!.kind === 'result' && ev[3]!.isError, true);
});

// A call binds only the purpose sentence in its own message: a neighbour
// round's sentence never attaches, and a purposeless call stays bare.
test('toolEventsFrom binds purpose only from the same message', async () => {
  const { toolEventsFrom } = await import('../../src/harness/transcript.ts');
  const entries = [
    { id: 'e1', model: [{ role: 'assistant', content: [{ type: 'text', text: '【目的】核对配置来源' }, { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } }] }] },
    { id: 'e2', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', isError: false, content: [{ type: 'text', text: 'ok' }] }] },
    { id: 'e3', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'b' } }] }] },
    { id: 'e4', model: [{ role: 'toolResult', toolCallId: 'c2', toolName: 'read', isError: false, content: [{ type: 'text', text: 'ok' }] }] },
  ];
  const calls = toolEventsFrom(entries).filter((e) => e.kind === 'call');
  assert.equal(calls[0]?.kind === 'call' && calls[0].purpose, '核对配置来源');
  assert.equal(calls[1]?.kind === 'call' && calls[1].purpose, undefined, 'a neighbouring round purpose must not attach');
});

// With an oldest-first transcript the boundary is the last entry BEFORE this turn:
// only entries after it belong to this turn. Collecting entries before it would
// re-observe every previous turn's tools under the new run and miss this turn's results.
test('toolEventsFrom with a boundary takes only this turn entries (oldest-first)', async () => {
  const { toolEventsFrom } = await import('../../src/harness/transcript.ts');
  const entries = [
    { id: 'e1', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } }] }] },
    { id: 'e2', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', isError: false, content: [{ type: 'text', text: 'old' }] }] },
    { id: 'e3', model: [{ role: 'assistant', content: [{ type: 'text', text: 'first done' }] }] },
    { id: 'e4', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'grep', arguments: { pattern: 'x' } }] }] },
    { id: 'e5', model: [{ role: 'toolResult', toolCallId: 'c2', toolName: 'grep', isError: false, content: [{ type: 'text', text: 'new' }] }] },
  ];
  const ev = toolEventsFrom(entries, 'e3');
  assert.deepEqual(ev.map((e) => [e.kind, e.callId]), [['call', 'c2'], ['result', 'c2']], 'only the post-boundary call and its result, in order');
  assert.deepEqual(toolEventsFrom(entries, 'e5'), [], 'a boundary at the newest entry means this turn used no tools');
  // A missing boundary is unknown, not an empty session: nothing is
  // attributed, so previous turns' tools are never re-observed under a
  // new run. Only a positively empty session (no boundary at all) collects all.
  assert.deepEqual(toolEventsFrom(entries, 'missing'), [], 'a boundary that is not in the list attributes nothing');
  assert.deepEqual(toolEventsFrom(entries).map((e) => [e.kind, e.callId]), [['call', 'c1'], ['result', 'c1'], ['call', 'c2'], ['result', 'c2']], 'an empty session (no boundary) collects all of its entries');
  assert.deepEqual(toolEventsFrom([], 'missing'), [], 'no entries and a missing boundary is still unknown, not empty');
});

// Same unknown-boundary rule for the newest-first helpers: a boundary that
// is not in the list attributes nothing; no boundary means an empty session.
test('toolCallsFrom/toolResultsFrom: missing boundary attributes nothing, no boundary collects all', async () => {
  const { toolCallsFrom, toolResultsFrom } = await import('../../src/harness/transcript.ts');
  const entries = [entry('e2', ['grep']), entry('e1', ['read'])];
  assert.deepEqual(toolCallsFrom(entries, 'missing'), []);
  assert.deepEqual(toolNamesOf(toolCallsFrom(entries)), ['read', 'grep']);
  const results = [{ id: 'e1', model: [{ role: 'toolResult', toolName: 'read', isError: false, content: [{ type: 'text', text: 'x' }] }] }];
  assert.deepEqual(toolResultsFrom(results, 'missing'), []);
  assert.equal(toolResultsFrom(results).length, 1);
});

// Fast tool rounds lose their live partial, so the committed public text
// must be re-derived from the full message, once per round, with the
// purpose line stripped and thinking never read.
test('toolEventsFrom carries public progress once per round for missed live text', async () => {
  const { toolEventsFrom } = await import('../../src/harness/transcript.ts');
  const entries = [
    {
      id: 'e1',
      model: [{
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private reasoning must never surface' },
          { type: 'text', text: '已确认前两份配置一致。\n【目的】核对第三份配置' },
          { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'c' } },
          { type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'd' } },
        ],
      }],
    },
  ];
  const calls = toolEventsFrom(entries).filter((e) => e.kind === 'call');
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.kind === 'call' && calls[0].progress, '已确认前两份配置一致。');
  assert.equal(calls[0]?.kind === 'call' && calls[0].purpose, '核对第三份配置');
  assert.equal(calls[1]?.kind === 'call' && calls[1].progress, undefined, 'parallel calls of one round must not repeat the public text');
  assert.ok(!JSON.stringify(calls).includes('private reasoning'));
  assert.ok(!JSON.stringify(calls).includes('【目的】'));
});

// Anonymous calls carry no call id, so the entry watch and the final
// rescan can only recognise them by their stable source position.
// Both sources must agree on the key, and same-name calls in distinct
// positions must stay distinct.
test('toolEventsFrom source keys match the live entry watch and stay distinct per block', async () => {
  const { toolEventsFrom } = await import('../../src/harness/transcript.ts');
  const { liveEntryToolEvents } = await import('../../src/harness/stream.ts');
  const entries = [
    {
      id: 'e1',
      model: [{
        role: 'assistant',
        content: [
          { type: 'toolCall', name: 'read', arguments: { path: 'same' } },
          { type: 'toolCall', name: 'read', arguments: { path: 'same' } },
        ],
      }],
    },
  ];
  const rescan = toolEventsFrom(entries).filter((e) => e.kind === 'call');
  const live = liveEntryToolEvents(entries).filter((e) => e.kind === 'call');
  assert.equal(rescan.length, 2);
  assert.equal(live.length, 2);
  assert.deepEqual(rescan.map((e) => e.kind === 'call' ? e.sourceKey : undefined), ['e1:0:0', 'e1:0:1']);
  assert.deepEqual(live.map((e) => e.kind === 'call' ? e.sourceKey : undefined), ['e1:0:0', 'e1:0:1'], 'both sources name the same call by the same key');
  assert.notEqual(rescan[0]?.kind === 'call' && rescan[0].sourceKey, rescan[1]?.kind === 'call' && rescan[1].sourceKey, 'identical same-name anonymous calls remain distinct');
  assert.ok(rescan.every((e) => e.kind === 'call' && e.callId === undefined), 'these calls carry no call id');
});

// The transcript rescan (and crash backfill, which shares it) must record
// the delegate batch identity from the full arguments: the UI args are
// truncated to 500 chars, so a >500-char batch would otherwise count as 1.
test('toolEventsFrom rescan: long delegate args keep task count and ids beside truncated args', async () => {
  const { toolEventsFrom } = await import('../../src/harness/transcript.ts');
  const tasks = ['a', 'b', 'c'].map((id) => ({ id, task: `long task ${id} ${'x'.repeat(200)}`, role: 'scout' }));
  const entries = [
    { id: 'e1', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'd1', name: 'delegate', arguments: { tasks } }] }] },
    { id: 'e2', model: [{ role: 'toolResult', toolCallId: 'd1', toolName: 'delegate', isError: false, content: [{ type: 'text', text: 'ok' }] }] },
  ];
  const calls = toolEventsFrom(entries).filter((e) => e.kind === 'call');
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.kind, 'call');
  if (call.kind !== 'call') return;
  assert.equal(call.args.length, 500, 'UI args stay truncated on the rescan path too');
  assert.equal(call.taskCount, 3);
  assert.deepEqual(call.taskIds, ['a', 'b', 'c']);
});

// The rescan shares the one parser with execution and the live watch, so
// blank skipping and slot collisions survive a >500-char rescan too.
test('toolEventsFrom rescan: long blank and colliding delegate args match execution count and ids', async () => {
  const { toolEventsFrom } = await import('../../src/harness/transcript.ts');
  const tasks: unknown[] = ['', '   ', `first string ${'x'.repeat(260)}`, { id: 'slot-1', task: `second task ${'y'.repeat(260)}`, role: 'scout' }];
  assert.ok(JSON.stringify({ tasks }).length > 500, 'fixture must exceed the UI truncation limit');
  const entries = [
    { id: 'e1', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'd1', name: 'delegate', arguments: { tasks } }] }] },
    { id: 'e2', model: [{ role: 'toolResult', toolCallId: 'd1', toolName: 'delegate', isError: false, content: [{ type: 'text', text: 'ok' }] }] },
  ];
  const calls = toolEventsFrom(entries).filter((e) => e.kind === 'call');
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.kind, 'call');
  if (call.kind !== 'call') return;
  assert.equal(call.args.length, 500, 'UI args stay truncated on the rescan path too');
  assert.equal(call.taskCount, 2, 'blank raw items consume no count on the rescan path');
  assert.deepEqual(call.taskIds, ['slot-1', 'slot-1'], 'the colliding custom id is recorded verbatim for audit');
});

// Byte size, not character count, decides inline vs blob (1000 Chinese characters = 3000 bytes).
test('tool result byte threshold counts UTF-8 bytes', async () => {
  const { toolResultBytes } = await import('../../src/harness/transcript.ts');
  assert.equal(toolResultBytes('测'.repeat(1000)), 3000);
});
