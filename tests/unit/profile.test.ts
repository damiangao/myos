// Unit assertion: profile tier/judge constraints are checked mechanically, not remembered
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { loadProfile, validateProfile, resolveTier, type Profile } from '../../src/harness/profile.ts';

const base = (): Profile => YAML.parse(readFileSync(new URL('../../profiles/default.yaml', import.meta.url), 'utf8'));

test('默认 profile 通过校验', () => {
  const p = base();
  const problems = validateProfile(p);
  // The user chose Astra as judge, so same-family checks are warnings only.
  assert.equal(problems.length, 1);
  assert.ok(problems.every((x) => x.severity === 'warn'));
  assert.deepEqual(problems.map((x) => x.code), ['judge-family']);
  assert.equal(resolveTier(p, 'strong').model, 'gpt-6.3-astra');
  assert.equal(p.judge.model, 'gpt-6.3-astra');
  assert.equal(p.judge.thinking, 'low');
  assert.equal(p.judge_calibrate?.model, 'claude-opus-5-5');
  assert.equal(resolveTier(p, 'weak').provider, 'openrouter');
  assert.equal(resolveTier(p, 'weak').model, 'meta/muse-ember:floor');
  for (const ref of [resolveTier(p, 'weak'), p.models!.muse!]) {
    assert.equal(ref.thinking, 'max');
    assert.ok(ref.thinkingLevels?.includes('max'));
  }
});

test('judge 与 strong 同族时警告', () => {
  const p = base();
  // strong is a gpt model; switching the judge to a gpt model makes them the same family
  p.judge = { provider: 'nexus-codex', model: 'gpt-6.2-sol' };
  const problems = validateProfile(p);
  assert.ok(problems.filter((x) => x.code === 'judge-family').every((x) => x.severity === 'warn'), JSON.stringify(problems));
});

test('weak 与 strong 同族时给出提示', () => {
  const p = base();
  // weak as a gpt model shares a family with strong (astra)
  p.tiers.weak = { provider: 'nexus-codex', model: 'gpt-6.2-sol' };
  const problems = validateProfile(p);
  assert.ok(problems.some((x) => x.code === 'tier-gap'), JSON.stringify(problems));
});

test('local 未配置时报错', () => {
  const p = base();
  assert.throws(() => resolveTier(p, 'local'), /未配置/);
});
