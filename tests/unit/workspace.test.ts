// Unit assertion: AGENTS.md lookup and fallback
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findContextFile, loadContext, renderContext } from '../../src/harness/workspace.ts';

test('优先 AGENTS.md', () => {
  const d = mkdtempSync(join(tmpdir(), 'ws-'));
  writeFileSync(join(d, 'AGENTS.md'), '# 规则\n先说结论');
  writeFileSync(join(d, 'CLAUDE.md'), '旧');
  assert.equal(findContextFile(d), join(d, 'AGENTS.md'));
  assert.match(renderContext(loadContext(d)), /先说结论/);
});

test('没有 AGENTS.md 时退 CLAUDE.md', () => {
  const d = mkdtempSync(join(tmpdir(), 'ws2-'));
  writeFileSync(join(d, 'CLAUDE.md'), '旧约定');
  assert.equal(findContextFile(d), join(d, 'CLAUDE.md'));
});

test('从子目录向上找到根', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws3-'));
  writeFileSync(join(root, 'AGENTS.md'), 'root');
  const sub = join(root, 'a', 'b');
  mkdirSync(sub, { recursive: true });
  assert.equal(findContextFile(sub), join(root, 'AGENTS.md'));
});

test('都没有时返回 undefined，不报错', () => {
  const d = mkdtempSync(join(tmpdir(), 'ws4-'));
  assert.equal(findContextFile(d), undefined);
  assert.equal(renderContext(undefined), '');
});

test('过大文件只留路径提示', () => {
  const d = mkdtempSync(join(tmpdir(), 'ws5-'));
  writeFileSync(join(d, 'AGENTS.md'), 'x'.repeat(40 * 1024));
  const cf = loadContext(d)!;
  assert.ok(cf.bytes > 32 * 1024);
  assert.match(cf.text, /已省略/);
  assert.match(cf.text, /AGENTS\.md/);
});
