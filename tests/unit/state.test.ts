// Unit assertion: STATE.md line limit, machine-section markers, injected rendering
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState, splitState, writeAutoBlock, renderState, MAX_LINES, AUTO_START, AUTO_END } from '../../src/harness/state.ts';

test('超 300 行标记为 overLimit（不是静默放过）', () => {
  const d = mkdtempSync(join(tmpdir(), 'st-'));
  writeFileSync(join(d, 'STATE.md'), Array(MAX_LINES + 5).fill('x').join('\n'));
  assert.equal(readState(d)!.overLimit, true);
});

test('机器段可替换且不动人写内容', () => {
  const d = mkdtempSync(join(tmpdir(), 'st2-'));
  const p = join(d, 'STATE.md');
  writeFileSync(p, `# STATE\n\n## 目标（人写）\n做固化。\n\n${AUTO_START}\n旧内容\n${AUTO_END}\n\n## 已知坑\n- x\n`);
  writeAutoBlock(p, '新内容');
  const t = readFileSync(p, 'utf8');
  assert.match(t, /做固化/);
  assert.match(t, /新内容/);
  assert.ok(!t.includes('旧内容'));
  assert.match(t, /已知坑/);
});

test('没有机器段时追加而不是覆盖', () => {
  const d = mkdtempSync(join(tmpdir(), 'st3-'));
  const p = join(d, 'STATE.md');
  writeFileSync(p, '# STATE\n只有人写内容\n');
  writeAutoBlock(p, '机器段');
  const t = readFileSync(p, 'utf8');
  assert.match(t, /只有人写内容/);
  assert.match(t, /机器段/);
});

test('splitState 能取回段内容', () => {
  const s = splitState(`a\n${AUTO_START}\nMID\n${AUTO_END}\nb`);
  assert.equal(s.hasBlock, true);
  assert.equal(s.auto, 'MID');
  assert.match(s.before, /a/);
  assert.match(s.after, /b/);
});

test('渲染带「可能已过时」提示；无文件时为空', () => {
  assert.match(renderState({ path: 'p', text: '目标是 X', lines: 1, overLimit: false }), /可能已过时/);
  assert.equal(renderState(undefined), '');
});
