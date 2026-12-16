// countVisibleToolLines: a bare status glyph must never count as a tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countVisibleToolLines } from '../e2e/verdict.ts';

test('countVisibleToolLines does not count a bare check or other bare markers', () => {
  assert.equal(countVisibleToolLines('✓'), 0, 'bare success marker alone is not a tool line');
  assert.equal(countVisibleToolLines('  ✓  '), 0);
  assert.equal(countVisibleToolLines('◐'), 0);
  assert.equal(countVisibleToolLines('✗'), 0);
  assert.equal(countVisibleToolLines('⏸'), 0);
  assert.equal(countVisibleToolLines('最终回答 ✓'), 0, 'a trailing inline marker on progress/answer text is not a tool line');
  assert.equal(countVisibleToolLines('仓库近乎为空，正在核查分支与未提交内容。 ✓'), 0);
  assert.equal(countVisibleToolLines('◐ 思考中… 5s（Ctrl-C 可中断）'), 0, 'the waiting hint is not a tool line');
  assert.equal(countVisibleToolLines('◐ 等待中… 6s 无新进度'), 0);
});

test('countVisibleToolLines counts tool lines with purpose, status or call headers', () => {
  assert.equal(countVisibleToolLines('✓ 核对三份配置文件的来源'), 1);
  assert.equal(countVisibleToolLines('✓ read'), 1, 'a collapsed purposeless stage counts only with its tool name');
  assert.equal(countVisibleToolLines('◐ read'), 1);
  assert.equal(countVisibleToolLines('✗ 核对配置 failed'), 1);
  assert.equal(countVisibleToolLines('✗ failed'), 1);
  assert.equal(countVisibleToolLines('… 核对配置来源'), 1);
  assert.equal(countVisibleToolLines('⏺ read {\"path\":\"A.txt\"}  ✓'), 1);
  assert.equal(countVisibleToolLines('⏺ 核对三份配置文件的来源'), 1);
  const pane = ['你 ▸ 检查运行输出', '仓库近乎为空，正在核查分支与未提交内容。 ✓', '', '核查完成-729'].join('\n');
  assert.equal(countVisibleToolLines(pane), 0, 'inline progress plus answer carries no standalone tool line');
  const expanded = ['read', '⏺ read {\"path\":\"README.md\"}  ✓', '   READ-DETAIL-729'].join('\n');
  assert.equal(countVisibleToolLines(expanded), 1, 'an expanded stage title carries no marker, so only the call header counts, exactly once');
});
