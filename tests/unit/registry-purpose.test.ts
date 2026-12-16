// afterResponse binds only public text from a successful tool round.
import { test } from 'node:test';
import assert from 'node:assert';
import { bindPurposes, effectiveToolPurpose, PURPOSE_RULE, purposeBindingKey } from '../../src/harness/registry.ts';

test('bindPurposes binds text purpose to every call id in its own round', () => {
  const bindings = new Map<string, string>();
  bindPurposes({
    stopReason: 'toolUse',
    content: [
      { type: 'thinking', thinking: '【目的】private reasoning must never bind' },
      { type: 'text', text: '【目的】排查旧会话为什么继承了旧档位' },
      { type: 'toolCall', id: 'read-1', name: 'read' },
      { type: 'toolCall', id: 'bash-1', name: 'bash' },
    ],
  }, 7, bindings);
  assert.equal(bindings.get(purposeBindingKey(7, 'read-1')), '排查旧会话为什么继承了旧档位');
  assert.equal(bindings.get(purposeBindingKey(7, 'bash-1')), '排查旧会话为什么继承了旧档位');
  assert.equal(bindings.get(purposeBindingKey(8, 'read-1')), undefined, 'another conversation must not reuse the binding');
});

test('effectiveToolPurpose：完整响应按调用ID作权威判断，包括没有目的', () => {
  // A throttled watch can skip the empty frame between rounds:
  // gen(A) -> tools(c1) -> tools(c2). c2's binding is absent, so it
  // carries no purpose even though the watch cache still holds A.
  assert.equal(effectiveToolPurpose('c2', '目的A', undefined), undefined);
  // Slow A after fast B: the watch already shows B when c1's slow
  // frame arrives, but c1's own committed binding says A.
  assert.equal(effectiveToolPurpose('c1', '目的B', '目的A'), '目的A');
  // A call the watch reported without an id cannot be bound at all and
  // keeps the watch's own judgment.
  assert.equal(effectiveToolPurpose(undefined, '目的A', undefined), '目的A');
});

test('PURPOSE_RULE：给出工具清单反例，要求自然语言描述任务', () => {
  assert.ok(PURPOSE_RULE.includes('工具轮公开目的'), PURPOSE_RULE);
  assert.ok(PURPOSE_RULE.includes('【目的】排查旧会话为什么继承了旧档位'), PURPOSE_RULE);
  assert.ok(PURPOSE_RULE.includes('【目的】read 正在读取 A.txt、B.txt、C.txt'), PURPOSE_RULE);
  assert.ok(PURPOSE_RULE.includes('禁止'), PURPOSE_RULE);
  assert.ok(PURPOSE_RULE.includes('自然语言'), PURPOSE_RULE);
});

test('PURPOSE_RULE：只写当前动作，不写已完成回顾前缀', () => {
  assert.ok(PURPOSE_RULE.includes('只写当前动作'), PURPOSE_RULE);
  assert.ok(PURPOSE_RULE.includes('已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加'), PURPOSE_RULE);
  assert.ok(PURPOSE_RULE.includes('【目的】查找子代理费用该从哪累加'), PURPOSE_RULE);
});

test('bindPurposes binds public progress from the committed round without reading thinking', () => {
  const bindings = new Map<string, string>();
  const progress = new Map<string, string>();
  bindPurposes({
    stopReason: 'toolUse',
    content: [
      { type: 'thinking', thinking: 'private reasoning must never bind' },
      { type: 'text', text: '已确认前两份配置一致。\n【目的】核对第三份配置' },
      { type: 'toolCall', id: 'read-9', name: 'read' },
    ],
  }, 7, bindings, progress);
  assert.equal(progress.get(purposeBindingKey(7, 'read-9')), '已确认前两份配置一致。');
  assert.equal(bindings.get(purposeBindingKey(7, 'read-9')), '核对第三份配置');
  assert.ok(![...progress.values()].join(' ').includes('private'));
  // A purposeless round still binds its public text so a fast round
  // that never streamed a partial is not silently empty.
  bindPurposes({
    stopReason: 'toolUse',
    content: [
      { type: 'text', text: '前两份已对完，继续下一份。' },
      { type: 'toolCall', id: 'read-10', name: 'read' },
    ],
  }, 7, bindings, progress);
  assert.equal(progress.get(purposeBindingKey(7, 'read-10')), '前两份已对完，继续下一份。');
  assert.equal(bindings.get(purposeBindingKey(7, 'read-10')), undefined);
});

test('bindPurposes ignores final answers and rounds without a compliant purpose', () => {
  const bindings = new Map<string, string>();
  bindPurposes({
    stopReason: 'stop',
    content: [{ type: 'text', text: '【目的】final answer' }, { type: 'toolCall', id: 'x', name: 'read' }],
  }, 1, bindings);
  bindPurposes({
    stopReason: 'toolUse',
    content: [{ type: 'text', text: '⏺ read 正在读取 A.txt' }, { type: 'toolCall', id: 'y', name: 'read' }],
  }, 1, bindings);
  assert.equal(bindings.size, 0);
});
