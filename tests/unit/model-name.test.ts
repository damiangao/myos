// Unit assertion: /model name resolution (tier / named model / provider/model)
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { resolveModelName, listModelNames, type Profile } from '../../src/harness/profile.ts';

const p = YAML.parse(readFileSync(new URL('../../profiles/default.yaml', import.meta.url), 'utf8')) as Profile;

test('档位名', () => {
  const r = resolveModelName(p, 'weak')!;
  assert.equal(r.kind, 'tier');
  assert.equal(r.ref.model, 'meta/muse-ember:floor');
});

test('命名模型（opus 可直接选）', () => {
  const r = resolveModelName(p, 'opus')!;
  assert.equal(r.kind, 'named');
  assert.equal(r.ref.model, 'claude-opus-5-5');
});

test('provider/model 直接指定', () => {
  const r = resolveModelName(p, 'nexus-opus/claude-opus-5-5')!;
  assert.equal(r.kind, 'direct');
  assert.equal(r.ref.provider, 'nexus-opus');
});

test('未知名字返回 undefined', () => {
  assert.equal(resolveModelName(p, 'nope'), undefined);
});

test('listModelNames 覆盖档位+命名+角色', () => {
  const names = listModelNames(p).map((x) => x.name);
  for (const n of ['weak', 'strong', 'opus', 'judge', 'judge_calibrate']) {
    assert.ok(names.includes(n), `缺少 ${n}`);
  }
});
