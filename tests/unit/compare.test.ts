// Unit assertion: paired comparison and the three-valued verdict (no direction when power is lacking)
import { test } from 'node:test';
import assert from 'node:assert';
import { compare, binomialTwoSided } from '../../src/eval/compare.ts';

const mk = (scores: number[], passed?: boolean[]) =>
  scores.map((s, i) => ({ caseId: `c${i}`, score: s, passed: passed ? passed[i] : undefined }));

test('完全相同 → 测不出', () => {
  const r = compare(mk([1, 0.5, 0]), mk([1, 0.5, 0]));
  assert.equal(r.delta, 0);
  assert.equal(r.verdict, 'undetectable');
});

test('差距巨大且 n 够 → better', () => {
  const base = mk(Array(40).fill(0));
  const head = mk(Array(40).fill(1));
  const r = compare(base, head);
  assert.equal(r.verdict, 'better');
  assert.equal(r.wins, 40);
  assert.ok(r.ci[0] > 0);
});

test('差距巨大且方向相反 → worse', () => {
  const r = compare(mk(Array(40).fill(1)), mk(Array(40).fill(0)));
  assert.equal(r.verdict, 'worse');
});

test('n 很小 → 判别力不足，即使方向明显也不给结论', () => {
  const r = compare(mk([0, 0, 0]), mk([1, 1, 1]), { mde: 0.05 });
  assert.equal(r.verdict, 'undetectable');
  assert.match(r.reason ?? '', /样本太少|MDE/);
});

test('放宽 MDE 也要 n 够才给方向（零方差 + 小 n 仍不可判）', () => {
  const r = compare(mk([0, 0, 0]), mk([1, 1, 1]), { mde: 2 });
  assert.equal(r.verdict, 'undetectable');
  assert.match(r.reason ?? '', /零方差|样本太少/);
});

test('n 够且零方差 → 可判 better', () => {
  const r = compare(mk(Array(40).fill(0)), mk(Array(40).fill(1)), { mde: 0.05 });
  assert.equal(r.verdict, 'better');
});

test('二值：McNemar 只看不一致对', () => {
  // 20 cases, base passes all, head flips 10 to fail
  const base = mk(Array(20).fill(1), Array(20).fill(true));
  const passed = Array(20).fill(true).map((_, i) => i >= 10);
  const head = mk(Array(20).fill(0.5), passed);
  const r = compare(base, head);
  assert.ok(r.mcnemar);
  assert.equal(r.mcnemar!.c, 10);
  assert.equal(r.mcnemar!.b, 0);
  assert.ok(r.mcnemar!.p < 0.01, `p=${r.mcnemar!.p}`);
});

test('二项精确检验的边界', () => {
  assert.equal(binomialTwoSided(0, 0), 1);
  assert.ok(Math.abs(binomialTwoSided(5, 10) - 1) < 1e-9);  // fully symmetric -> p=1
  assert.ok(binomialTwoSided(0, 10) < 0.01);
});

test('配对：只比较共同 case', () => {
  const base = mk([0, 0, 0]);
  const head = [{ caseId: 'c0', score: 1 }, { caseId: 'zzz', score: 1 }];
  const r = compare(base, head);
  assert.equal(r.n, 1);
});
