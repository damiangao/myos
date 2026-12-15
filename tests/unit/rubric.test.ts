// Unit assertion: rubric shape and scoring (unknown is not zero)
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { parseRubric } from '../../src/eval/rubric.ts';
import { scoreRun } from '../../src/eval/score.ts';

const load = () => parseRubric(readFileSync(new URL('../../evalsets/rubrics/delivery-check.rubric.yaml', import.meta.url), 'utf8'));

test('示例 rubric 解析通过', () => {
  const r = load();
  assert.ok(r.items.length >= 6, '条目少于 6 时单条 unknown 的权重占比过大');
  assert.equal(r.items[0].weight, 2);
});

test('缺 not_met 锚点被拒绝（无法判定不满足）', () => {
  const bad = ['rubric: 1', 'id: x', 'version: 1', 'items:', '  - id: a', '    question: q', '    anchors: { met: 是 }', '    evidence: [artifact.diff]'].join('\n');
  assert.throws(() => parseRubric(bad), /anchors/);
});

test('缺 evidence 被拒绝（没有证据规则就拒不了编造）', () => {
  const bad = ['rubric: 1', 'id: x', 'version: 1', 'items:', '  - id: a', '    question: q', '    anchors: { met: 是, not_met: 否 }'].join('\n');
  assert.throws(() => parseRubric(bad), /evidence/);
});

test('unknown 不计入分母，但过多则判无效', () => {
  const r = load();
  const total = r.items.reduce((s, i) => s + i.weight, 0);
  const w = (id: string) => r.items.find((i) => i.id === id)!.weight;

  // one verdict, the rest unknown -> unknown share far above 30% -> invalid
  const s1 = scoreRun(r, { pagination: { value: 'met' } });
  assert.equal(s1.unknownRate, (total - w('pagination')) / total);
  assert.equal(s1.score, null);

  // everything decidable: only empty_state is unmet
  const all = Object.fromEntries(r.items.map((i) => [i.id, { value: i.id === 'empty_state' ? 'not_met' : 'met' }]));
  const s2 = scoreRun(r, all as any);
  assert.equal(s2.unknownRate, 0);
  assert.equal(s2.score, (total - w('empty_state')) / total);
});

test('零方差被标出（条目没有区分度）', () => {
  const r = load();
  const all = Object.fromEntries(r.items.map((i) => [i.id, { value: 'met' }]));
  const s = scoreRun(r, all as any);
  assert.equal(s.degenerate, true);
  assert.equal(s.score, 1);
});
