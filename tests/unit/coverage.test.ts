// Unit assertion: interval union and coverage (summing must never exceed 100%)
import { test } from 'node:test';
import assert from 'node:assert';
import { mergeIntervals, totalMs, subtractIntervals, computeCoverage } from '../../src/eval/coverage.ts';

const H = 3_600_000;
const t0 = Date.UTC(2026, 11, 9, 2, 0, 0);

test('重叠区间合并，不重复计时', () => {
  const u = totalMs([{ start: t0, end: t0 + H }, { start: t0 + H / 2, end: t0 + 2 * H }]);
  assert.equal(u, 2 * H);
});

test('相邻小间隙合并（同一次工作被打断几秒不算两段）', () => {
  const merged = mergeIntervals([{ start: t0, end: t0 + H }, { start: t0 + H + 60_000, end: t0 + 2 * H }]);
  assert.equal(merged.length, 1);
});

test('扣除重叠部分', () => {
  const rest = subtractIntervals([{ start: t0, end: t0 + 4 * H }], [{ start: t0 + H, end: t0 + 2 * H }]);
  assert.equal(totalMs(rest), 3 * H);
});

test('MYOS 与外部重叠时，外部不重复计入分母', () => {
  const myos = [{ start: t0, end: t0 + 2 * H }];
  const external = [{ start: t0 + H, end: t0 + 3 * H }]; // 1h overlapping, 1h exclusive
  const r = computeCoverage(myos, external);
  assert.equal(r.days[0].myosMs, 2 * H);
  assert.equal(r.days[0].externalMs, 1 * H);
  assert.equal(r.overall, 2 / 3);
});

test('完全被 MYOS 覆盖 → 100%，不会超过', () => {
  const myos = [{ start: t0, end: t0 + 5 * H }];
  const external = [{ start: t0 + H, end: t0 + 2 * H }];
  const r = computeCoverage(myos, external);
  assert.equal(r.overall, 1);
  assert.ok(r.overall <= 1);
});

test('没有任何记录 → 0，不是 NaN', () => {
  const r = computeCoverage([], []);
  assert.equal(r.overall, 0);
});

test('报告必须列盲区', () => {
  const r = computeCoverage([{ start: t0, end: t0 + H }], []);
  assert.ok(r.blindSpots.length >= 3);
});
