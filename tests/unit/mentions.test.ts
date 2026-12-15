// @path mentions: content included, bounded, binary skipped, and the files recorded
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandMentions } from '../../src/harness/mentions.ts';

test('把 @文件 的内容带进消息，并记录文件', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'men-'));
  writeFileSync(join(cwd, 'a.ts'), 'export const a = 1;\n');
  const r = await expandMentions('看下 @a.ts 是什么意思', cwd);
  assert.deepEqual(r.files, ['a.ts']);
  assert.match(r.text, /<file path="a\.ts">/);
  assert.match(r.text, /export const a = 1;/);
  assert.match(r.text, /看下 @a\.ts 是什么意思/, '原文保留');
});

test('不存在的文件跳过并说明原因', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'men2-'));
  const r = await expandMentions('看下 @nope.ts', cwd);
  assert.deepEqual(r.files, []);
  assert.equal(r.skipped[0]?.reason, '不存在或不是文件');
  assert.equal(r.text, '看下 @nope.ts');
});

test('二进制按扩展名跳过', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'men3-'));
  writeFileSync(join(cwd, 'x.pdf'), '%PDF-1.4');
  const r = await expandMentions('@x.pdf', cwd);
  assert.equal(r.skipped[0]?.reason, '二进制');
});

test('图片走 image content，不塞进文本', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'men5-'));
  writeFileSync(join(cwd, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const r = await expandMentions('这张图是什么 @shot.png', cwd);
  assert.equal(r.images.length, 1);
  assert.equal(r.images[0]!.mimeType, 'image/png');
  assert.ok(r.images[0]!.data.length > 0);
  assert.deepEqual(r.files, []);
  assert.ok(!r.text.includes('base64'), '图片内容不该出现在文本里');
});

test('超过总字节上限时标 truncated', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'men4-'));
  writeFileSync(join(cwd, 'big.ts'), 'x'.repeat(30_000));
  const r = await expandMentions('@big.ts', cwd, { maxFiles: 8, maxTotalChars: 10_000, maxFileChars: 24_000 });
  assert.equal(r.truncated, true);
  assert.deepEqual(r.files, []);
});
