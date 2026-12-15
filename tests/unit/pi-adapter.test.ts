// mocks: pi event stream (shape from a real session, content replaced with synthetic data)
// proves: event mapping and usage extraction, run boundary at agent_settled; not real model behavior
import { test } from 'node:test';
import assert from 'node:assert';
import { mapPiStream, splitJsonl } from '../../src/adapters/pi.ts';

const stream = [
  { type: 'session', version: 3, id: 'sess-1', cwd: '/tmp/x' },
  { type: 'agent_start' },
  { type: 'turn_start' },
  { type: 'message_start', message: { role: 'user', content: '做个需求' } },
  { type: 'message_end', message: { role: 'user', content: '做个需求' } },
  { type: 'message_start', message: { role: 'assistant', content: [] } },
  { type: 'message_update', usage: { input: 10 }, assistantMessageEvent: { type: 'text_delta', delta: 'x' } },
  {
    type: 'message_end',
    message: {
      role: 'assistant', content: '好的', stopReason: 'stop', model: 'glm-5.3', provider: 'zai', responseId: 'r1',
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0, reasoning: 5, totalTokens: 125, cost: { total: 0.01, totalFromProvider: false } },
    },
  },
  { type: 'turn_end', message: { role: 'assistant' }, toolResults: [] },
  { type: 'agent_end', messages: [], willRetry: false },
  { type: 'agent_settled', aborted: false },
].map((r) => JSON.stringify(r)).join('\n');

test('映射出 run.started / node.* / run.finished', () => {
  const { events, usage } = mapPiStream(splitJsonl(stream));
  const types = events.map((e) => e.type);
  assert.equal(types[0], 'run.started');
  assert.ok(types.includes('node.started'));
  assert.equal(types.at(-1), 'run.finished');
  assert.equal(events.at(-1)!.payload.status, 'ok');
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0], {
    input: 100, output: 20, cacheRead: 30, cacheWrite: 0, reasoning: 5, totalTokens: 125, costReported: 0.01,
  });
});

test('agent_end 不是结束：没有 agent_settled 时标记 truncated', () => {
  const truncated = stream.split('\n').filter((l) => !l.includes('agent_settled')).join('\n');
  const { events } = mapPiStream(splitJsonl(truncated));
  assert.equal(events.at(-1)!.payload.status, 'truncated');
});

test('中途用户消息被标为 injection 并带位置', () => {
  const withInjection = [
    ...stream.split('\n').slice(0, 4).map((l) => JSON.parse(l)),
    { type: 'turn_start' },
    { type: 'message_start', message: { role: 'user', content: '等等，改一下' } },
    ...stream.split('\n').slice(5).map((l) => JSON.parse(l)),
  ];
  const { events } = mapPiStream(withInjection as any);
  const inj = events.filter((e) => e.payload.kind === 'injection');
  assert.equal(inj.length, 1);
  assert.equal(inj[0].payload.after_turn, 1, '插话发生在第 1 个节点之后');
});
