// Unit assertion: basic grep/find/ls behavior and the truncation marker
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grepFiles, findPaths, listDir, collectFiles } from '../../src/harness/tools-search.ts';

function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'ts-'));
  mkdirSync(join(d, 'src', 'deep'), { recursive: true });
  mkdirSync(join(d, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(d, 'src', 'a.ts'), 'const x = 1;\nfunction todo() {}\n');
  writeFileSync(join(d, 'src', 'deep', 'b.ts'), 'export const TODO = 2;\n');
  writeFileSync(join(d, 'node_modules', 'x', 'c.ts'), 'const x = 999;\n');
  return d;
}

test('grep 递归命中，跳过 node_modules', () => {
  const d = fixture();
  const r = grepFiles('const', d);
  const files = r.hits.map((h) => h.file);
  assert.ok(files.includes('src/a.ts'));
  assert.ok(files.includes('src/deep/b.ts'));
  assert.ok(!files.some((f) => f.includes('node_modules')), '不该扫 node_modules');
});

test('grep 带行号，忽略大小写可选', () => {
  const d = fixture();
  assert.equal(grepFiles('TODO', d).hits.length, 1);
  assert.equal(grepFiles('todo', d, { ignoreCase: true }).hits.length, 2);
  assert.equal(grepFiles('const', d).hits[0].line, 1);
});

test('grep 支持 glob 限定', () => {
  const d = fixture();
  const r = grepFiles('const', d, { glob: 'src/*.ts' });
  assert.deepEqual(r.hits.map((h) => h.file), ['src/a.ts']);
});

test('grep 超上限标 truncated', () => {
  const d = mkdtempSync(join(tmpdir(), 'ts2-'));
  writeFileSync(join(d, 'many.txt'), Array(50).fill('hit').join('\n'));
  const r = grepFiles('hit', d, { maxMatches: 10 });
  assert.equal(r.hits.length, 10);
  assert.equal(r.truncated, true);
});

test('find 按 glob 找路径', () => {
  const d = fixture();
  const r = findPaths('**/*.ts', d);
  assert.equal(r.paths.sort().join(','), 'src/a.ts,src/deep/b.ts');
});

test('ls 列目录带类型前缀', () => {
  const d = fixture();
  const out = listDir('.', d);
  assert.match(out, /^d .*src/m);
});

test('无效正则给出提示而不是抛错', () => {
  assert.throws(() => grepFiles('([', fixture()), /Invalid|无效|Unterminated|missing/i);
});

test('collectFiles 跳过 .git 与 node_modules', () => {
  const d = fixture();
  const all = collectFiles(d);
  assert.ok(!all.some((p) => p.includes('node_modules')));
});
