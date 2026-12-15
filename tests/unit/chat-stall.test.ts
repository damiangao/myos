// Stall line: waited how long, how to interrupt, last real progress — no guessing.
import { test } from 'node:test';
import assert from 'node:assert';
import { stallMessage } from '../../src/tui/chat.ts';

test('静止提示包含等待时长、中断方式与最近进度', () => {
  const msg = stallMessage(12, 7, '排查旧会话为什么继承了旧档位');
  assert.ok(msg.includes('7s'), msg);
  assert.ok(msg.includes('12s'), msg);
  assert.ok(msg.includes('Ctrl-C'), msg);
  assert.ok(msg.includes('排查旧会话为什么继承了旧档位'), msg);
  assert.ok(msg.includes('无新进度'), msg);
});

test('等待提示的最近进度可以是中性活动描述，不出现工具名', () => {
  const msg = stallMessage(12, 7, '处理中…');
  assert.ok(msg.includes('处理中…'), msg);
  assert.ok(!msg.includes('read'), msg);
  assert.ok(!msg.includes('工具 '), msg);
});

test('尚无进度时不臆断上游在做什么', () => {
  const msg = stallMessage(11, 11, '尚无任何进度');
  assert.ok(msg.includes('尚无任何进度'));
  assert.ok(!msg.includes('上游未返回'));
  assert.ok(!msg.includes('正在生成'));
});
