// assert: the example recipe passes myos check (exit 0)
// assert: a recipe without asserts is rejected (exit 5, error names asserts)
// assert: an unknown top-level field is rejected (exit 5, error names the field)
// assert: a reference to an undeclared field is rejected (exit 5, error names the field)
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const run = (args: string[]) =>
  spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8' });

test('示例通过 check', () => {
  const r = run(['check', 'examples/demo.recipe.yaml']);
  assert.equal(r.status, 0, r.stderr);
});

test('缺 asserts 被拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'myos-'));
  const p = join(dir, 'no-asserts.yaml');
  writeFileSync(p, 'recipe: 1\nid: x\nstate: {a: {type: text}}\nnodes:\n  - id: n\n    uses: test.echo@1\n    outputs: [a]\nout: {a: "${a}"}\n');
  const r = run(['check', p]);
  assert.equal(r.status, 5, '应退出 5');
  assert.match(r.stderr, /asserts/);
});

test('未知顶层字段被拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'myos-'));
  const p = join(dir, 'unknown.yaml');
  writeFileSync(p, 'recipe: 1\nid: x\nbogus: 1\nstate: {a: {type: text}}\nnodes:\n  - id: n\n    uses: test.echo@1\n    outputs: [a]\nasserts: {rubric: r@1}\nout: {a: "${a}"}\n');
  const r = run(['check', p]);
  assert.equal(r.status, 5);
  assert.match(r.stderr, /bogus/);
});

test('引用未声明字段被拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'myos-'));
  const p = join(dir, 'badref.yaml');
  writeFileSync(p, 'recipe: 1\nid: x\nstate: {a: {type: text}}\nnodes:\n  - id: n\n    uses: test.echo@1\n    with: {value: "${ghost}"}\n    outputs: [a]\nasserts: {rubric: r@1}\nout: {a: "${a}"}\n');
  const r = run(['check', p]);
  assert.equal(r.status, 5);
  assert.match(r.stderr, /ghost/);
});
