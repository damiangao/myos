// Unit assertion: extension loading, a broken extension affects no other, untrusted project-level ones are skipped
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadExtensions } from '../../src/harness/extensions.ts';

function mkProj(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'ext-'));
  const dir = join(root, '.myos', 'extensions');
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return root;
}

const good = `
export const extension = { name: 'hello', tools: [{ name: 'hello', description: 'x', parameters: {}, execute: async () => ({}) }] };
`;

test('加载导出的 tools', async () => {
  const root = mkProj({ 'hello.mjs': good });
  const r = await loadExtensions(root);
  const mine = r.loaded.find((e) => e.name === 'hello');
  assert.ok(mine, JSON.stringify(r.errors));
  assert.equal(mine!.tools.length, 1);
});

test('坏扩展只报错，不影响其它扩展', async () => {
  const root = mkProj({ 'hello.mjs': good, 'broken.mjs': 'export const x = 1;' });
  const r = await loadExtensions(root);
  assert.ok(r.loaded.some((e) => e.name === 'hello'));
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /tools/);
});

test('未信任时跳过项目级扩展', async () => {
  const root = mkProj({ 'hello.mjs': good });
  const r = await loadExtensions(root, { allowProject: false });
  assert.equal(r.loaded.length, 0);
});
