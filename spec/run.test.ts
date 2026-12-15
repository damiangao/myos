// assert: a three-node recipe emits at least 4 events with strictly increasing seq within the run
// assert: nodes run in dependency order (echo -> upper -> echo)
// assert: out projects the final state correctly
// assert: an unregistered impl fails the run and records node.failed
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../src/store/events.ts';
import { parseRecipe } from '../src/core/parse.ts';
import { runRecipe } from '../src/runtime/run.ts';
import '../src/runtime/impls.ts';

const root = new URL('..', import.meta.url).pathname;

test('三节点按依赖顺序执行', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-run-'));
  const recipe = parseRecipe(await (await import('node:fs')).readFileSync(join(root, 'examples/three.recipe.yaml'), 'utf8'));
  const store = new EventStore(home);
  const r = await runRecipe(recipe, { seed: 'x' }, store);

  assert.equal(r.status, 'ok');
  assert.ok(r.events.length >= 4, `事件数 ${r.events.length}`);
  const seqs = r.events.map((e) => e.seq);
  seqs.forEach((s, i) => i && assert.ok(s > seqs[i - 1], 'seq 必须递增'));

  const ran = r.events.filter((e) => e.type === 'node.started').map((e) => e.node_id);
  assert.deepEqual(ran, ['a', 'b', 'c']);
  assert.deepEqual(r.out, { final: 'done:X' });
});

test('未注册 impl 让 run 失败', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-run2-'));
  // Note: no template literals here; JS would interpolate the recipe's ${a}
  const src = [
    'recipe: 1',
    'id: broken',
    'state: {a: {type: text}}',
    'nodes:',
    '  - id: n',
    '    uses: nope.missing@9',
    '    outputs: [a]',
    'asserts: {rubric: r@1}',
    'out: {a: "${a}"}',
    '',
  ].join('\n');
  const recipe = parseRecipe(src);
  const store = new EventStore(home);
  const r = await runRecipe(recipe, {}, store);
  assert.equal(r.status, 'failed');
  assert.ok(r.events.some((e) => e.type === 'node.failed' && (e.payload.error as any).kind === 'missing_impl'));
});

test('myos show 按 seq 顺序打印', () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-show-'));
  const r1 = spawnSync(process.execPath, ['src/cli.ts', 'run', 'examples/demo.recipe.yaml', '--input', 'examples/demo.input.json', '--home', home], { cwd: root, encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  const runId = r1.stdout.trim().split(' ')[0];
  const r2 = spawnSync(process.execPath, ['src/cli.ts', 'show', runId, '--home', home], { cwd: root, encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  const nums = r2.stdout.trim().split('\n').map((l) => Number(l.slice(0, 4)));
  nums.forEach((n, i) => assert.equal(n, i + 1));
});
