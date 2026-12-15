/**
 * V0 self-check: the coverage checker must reject every way a run can
 * look green while having executed nothing (the failure that let the
 * old suite pass with 9 integration tests skipped and exit 0).
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { targetVersion, checkCoverage, e2ePlan, parseTapResults, E2E_PLAN_IDS } from './coverage.ts';

test('same HEAD with different uncommitted inputs cannot share a version', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'myos-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), '{"version":"0.1.0"}');
  assert.throws(() => targetVersion(dir));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const input = join(dir, 'src', 'a.ts');
  writeFileSync(input, 'first');
  const first = targetVersion(dir);
  assert.equal(targetVersion(dir), first);
  writeFileSync(input, 'other');
  const second = targetVersion(dir);
  assert.notEqual(second, first);
  assert.equal(checkCoverage(e2ePlan(first), e2ePlan(second).map(x => ({ ...x, status: 'pass' }))).ok, false);
});

const plan = [
  { id: 'V0', version: 'abc1234' },
  { id: 'T01', version: 'abc1234' },
  { id: 'T07', version: 'abc1234' },
];
const ok = plan.map((p) => ({ id: p.id, version: p.version, status: 'pass' as const }));

test('all must-run ids executed once, same version, all pass → ok', () => {
  assert.equal(checkCoverage(plan, ok).ok, true);
});

test('zero executed (everything skipped) → fail, never pass on exit code', () => {
  const r = checkCoverage(plan, []);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.reason.includes('zero executed')));
});

test('a missing id → fail', () => {
  const r = checkCoverage(plan, ok.filter((e) => e.id !== 'T07'));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.id === 'T07' && f.reason.includes('missing')));
});

test('a duplicate cannot stand in for a missing case → fail', () => {
  const r = checkCoverage(plan, [...ok.filter((e) => e.id !== 'T07'), { id: 'T01', version: 'abc1234', status: 'pass' as const }]);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.reason.includes('duplicate')));
});

test('mixed versions → fail', () => {
  const r = checkCoverage(plan, ok.map((e) => (e.id === 'T01' ? { ...e, version: 'deadbee' } : e)));
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.reason.includes('version mismatch')));
});

test('a failed/blocked/not-run record → fail', () => {
  for (const status of ['fail', 'blocked', 'not-run'] as const) {
    const r = checkCoverage(plan, ok.map((e) => (e.id === 'V0' ? { ...e, status } : e)));
    assert.equal(r.ok, false, `status ${status} must fail coverage`);
  }
});

test('the E2E gate plan is exactly the real T01-T09 list', () => {
  assert.deepEqual([...E2E_PLAN_IDS], ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'T09']);
  const p = e2ePlan('0.1.0@abc-dirty');
  assert.equal(p.length, 9);
  assert.ok(p.every((x) => x.version === '0.1.0@abc-dirty'));
});

test('TAP parsing: ok → pass, not ok → fail, SKIP → not-run, absent → no record', () => {
  const tap = [
    'TAP version 13',
    'ok 1 - T01 footer: something',
    'not ok 2 - T02 settings: something',
    'ok 3 - T03 thumbnail # SKIP (reason: no tmux)',
    'ok 4 - some auxiliary check',
  ].join('\n');
  const records = parseTapResults(tap, 'v1');
  assert.deepEqual(records, [
    { id: 'T01', version: 'v1', status: 'pass' },
    { id: 'T02', version: 'v1', status: 'fail' },
    { id: 'T03', version: 'v1', status: 'not-run' },
  ]);
  // A skipped case must fail the gate, never pass it.
  const gate = e2ePlan('v1');
  assert.equal(checkCoverage(gate, records).ok, false);
});

test('TAP parsing: a case that never ran is missing, not passed', () => {
  const records = parseTapResults('TAP version 13\nok 1 - T01 only\n', 'v1');
  const r = checkCoverage(e2ePlan('v1'), records);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.id === 'T09' && f.reason.includes('missing')));
});
