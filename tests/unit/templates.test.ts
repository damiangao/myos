// Prompt templates: a file is a command, substitution matches pi
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTemplates, parseArgs, expandTemplate } from '../../src/harness/templates.ts';

test('文件名即命令名，frontmatter 提供描述与参数提示', () => {
  const home = mkdtempSync(join(tmpdir(), 'tpl-'));
  mkdirSync(join(home, 'prompts'), { recursive: true });
  writeFileSync(join(home, 'prompts', 'review.md'), '---\ndescription: 审查改动\nargument-hint: "[focus]"\n---\n审查 ${1:-correctness}。\n');
  const t = loadTemplates('/tmp', { home });
  assert.equal(t.length, 1);
  assert.equal(t[0]!.name, 'review');
  assert.equal(t[0]!.description, '审查改动');
  assert.equal(t[0]!.argumentHint, '[focus]');
});

test('参数解析：引号内空格算一个参数', () => {
  assert.deepEqual(parseArgs('a "b c" d'), ['a', 'b c', 'd']);
  assert.deepEqual(parseArgs(''), []);
  assert.deepEqual(parseArgs('doesn\'t break'), ["doesn't", 'break']);
});

test('替换：$1 / $@ / 默认值 / 截取', () => {
  assert.equal(expandTemplate('看 $1', ['a']), '看 a');
  assert.equal(expandTemplate('全部 $@', ['a', 'b']), '全部 a b');
  assert.equal(expandTemplate('全部 $ARGUMENTS', ['a', 'b']), '全部 a b');
  assert.equal(expandTemplate('默认 ${1:-correctness}', []), '默认 correctness');
  assert.equal(expandTemplate('截取 ${@:2}', ['a', 'b', 'c']), '截取 b c');
});

test('项目级同名的模板不覆盖用户级', () => {
  const home = mkdtempSync(join(tmpdir(), 'tpl2-'));
  const proj = mkdtempSync(join(tmpdir(), 'proj-'));
  mkdirSync(join(home, 'prompts'), { recursive: true });
  mkdirSync(join(proj, '.myos', 'prompts'), { recursive: true });
  writeFileSync(join(home, 'prompts', 'x.md'), 'user');
  writeFileSync(join(proj, '.myos', 'prompts', 'x.md'), 'project');
  const t = loadTemplates(proj, { home });
  assert.equal(t.length, 1);
  assert.equal(t[0]!.body.trim(), 'user');
});
