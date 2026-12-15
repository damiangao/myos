/**
 * Frozen V0-V3 judgment samples (docs/plan/m2-acceptance-draft.md, frozen
 * topics; method design in docs/plan/m2-verification-design.md §1-2).
 *
 * What this is: fixed positive/negative samples that validate the
 * JUDGMENT METHOD only. Each negative fails for exactly the stated frozen
 * reason; a crash, a disconnect or a script error can never count as
 * "caught the error" — those are 'blocked' in tests/e2e/verdict.ts.
 *
 * What this is NOT: product acceptance. Synthetic samples never judge the
 * product. Product evidence for the same topics comes from the real E2E
 * reruns (V1 <- T01 visible pane, V2 <- T05 greeting attribution,
 * V3 <- T07/T09 completion/recovery), which now import the very same
 * judge functions from tests/e2e/verdict.ts (loop 0250). V0 reuses the
 * real E2E gate's checkCoverage (tests/e2e/coverage.ts), not a
 * reimplementation.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E_PLAN_IDS, checkCoverage, e2ePlan, parseTapResults } from '../e2e/coverage.ts';
import { judgeAttribution, judgeCompletion, judgeVisibility } from '../e2e/verdict.ts';

// ---- V0 coverage (real gate judgment, reused) ----

const version = '0.1.0@abc-dirty';
const plan = e2ePlan(version);
const allPass = plan.map((p) => ({ id: p.id, version, status: 'pass' as const }));

test('V0 positive: every must-run id executed once, same version, all pass', () => {
  assert.equal(checkCoverage(plan, allPass).ok, true);
});

test('V0 negative: nine cases all skipped in TAP output (exit 0 cannot pass)', () => {
  const tap = E2E_PLAN_IDS.map((id, i) => `ok ${i + 1} - ${id} case # SKIP`).join('\n');
  const executed = parseTapResults(tap, version);
  assert.equal(executed.length, 9, 'all nine must-run ids appear as skipped records');
  assert.ok(executed.every((e) => e.status === 'not-run'), 'skipped is not-run, never pass');
  const report = checkCoverage(plan, executed);
  assert.equal(report.ok, false, 'nine skipped must fail coverage');
  assert.ok(report.failures.some((f) => f.reason.includes('status not-run')));
});

test('V0 negatives: zero executed, missing, duplicate-for-missing, mixed version', () => {
  assert.equal(checkCoverage(plan, []).ok, false, 'nine skipped with exit 0 must fail');
  assert.ok(checkCoverage(plan, []).failures.some((f) => f.reason.includes('zero executed')));
  const missing = checkCoverage(plan, allPass.filter((e) => e.id !== 'T07'));
  assert.equal(missing.ok, false);
  assert.ok(missing.failures.some((f) => f.id === 'T07' && f.reason.includes('missing')));
  const dup = checkCoverage(plan, [...allPass.filter((e) => e.id !== 'T07'), { id: 'T01', version, status: 'pass' as const }]);
  assert.equal(dup.ok, false);
  assert.ok(dup.failures.some((f) => f.reason.includes('duplicate')));
  const mixed = checkCoverage(plan, allPass.map((e) => (e.id === 'T01' ? { ...e, version: '0.1.0@deadbee' } : e)));
  assert.equal(mixed.ok, false);
  assert.ok(mixed.failures.some((f) => f.reason.includes('version mismatch')));
});

// ---- V1 visibility ----
// Real observation evidence for every V1 call: the pre-submit pane, the
// final pane, when the final pane was captured, and where it came from.
// A missing item is 'blocked'; no boolean label stands in for it.
const v1ObservedAt = '2026-12-13T00:00:00.000Z';
const v1Source = 'tmux capture-pane';
const v1Before = '（会话已就绪）\nmeta/muse-ember:floor  • low';

test('V1 positive: low and the latest command result are in the final visible pane', () => {
  const pane = '回复：好的\n已保存\nmeta/muse-ember:floor  • low\n▸ 你好';
  const low = judgeVisibility({ visiblePane: pane, beforePane: v1Before, observedAt: v1ObservedAt, source: v1Source, expected: 'low' });
  assert.equal(low.ok, true, low.reason);
  // Frozen V1 requires BOTH: the tier token and the latest command result.
  const latest = judgeVisibility({ visiblePane: pane, beforePane: v1Before, observedAt: v1ObservedAt, source: v1Source, expected: '已保存' });
  assert.equal(latest.ok, true, latest.reason);
});

test('V1 negative: low truncated to its first letter in the visible pane', () => {
  const v = judgeVisibility({
    visiblePane: '回复：好的\nmeta/muse-ember:floor  • l\n▸ 你好',
    beforePane: '',
    observedAt: v1ObservedAt,
    source: v1Source,
    scrollback: 'low',
    expected: 'low',
  });
  assert.equal(v.ok, false);
  assert.match(v.reason, /truncated/);
});

test('V1 negative: low only in scrollback, absent from the final visible pane', () => {
  const v = judgeVisibility({
    visiblePane: '回复：好的\nmeta/muse-ember:floor  • low\n▸ 你好'.replace('• low', '• —'),
    beforePane: '',
    observedAt: v1ObservedAt,
    source: v1Source,
    scrollback: 'footer was: • low',
    expected: 'low',
  });
  assert.equal(v.ok, false);
  assert.match(v.reason, /scrollback/);
});

test('V1 negative: low appears only in the user echo, never in product output', () => {
  const v = judgeVisibility({
    visiblePane: '回复：好的\n▸ /thinking low',
    beforePane: '',
    observedAt: v1ObservedAt,
    source: v1Source,
    expected: 'low',
  });
  assert.equal(v.ok, false);
  assert.match(v.reason, /user echo/);
});

// Loop 0267 (first failure preserved in loops/0267-visibility/notes.md):
// the pre-0267 judge searched the whole final pane by substring, so
// each of these three returned pass before the fix.
test('V1 negative: expected only in an old result while the latest output is different', () => {
  const v = judgeVisibility({
    visiblePane: '旧结果：已保存\n最新结果：保存失败\nmeta/muse-ember:floor  • low',
    beforePane: '旧结果：已保存\nmeta/muse-ember:floor  • low',
    observedAt: v1ObservedAt,
    source: v1Source,
    expected: '已保存',
  });
  assert.equal(v.ok, false);
  assert.match(v.reason, /old result/);
  assert.match(v.reason, /保存失败/);
});

// Loop 0271 (first failure preserved in loops/0271-verdict/notes.md):
// the same round's output first reports saved and then reports save
// failed. The later failure supersedes the earlier success, so the
// earlier hit must not pass. The baseline is before the command, so
// both lines are new output, not an old result.
test('V1 negative: saved then save-failed in the same output must not pass', () => {
  const v = judgeVisibility({
    visiblePane: '已保存\n保存失败\nmeta/muse-ember:floor  • low',
    beforePane: '',
    observedAt: v1ObservedAt,
    source: v1Source,
    expected: '已保存',
  });
  assert.equal(v.ok, false, v.reason);
  assert.match(v.reason, /superseded/);
  assert.match(v.reason, /保存失败/);
});

test('V1 negative: low only in the real user echo (你 ▸), never in product output', () => {
  const v = judgeVisibility({
    visiblePane: '回复：好的\n你 ▸ /thinking low',
    beforePane: '',
    observedAt: v1ObservedAt,
    source: v1Source,
    expected: 'low',
  });
  assert.equal(v.ok, false);
  assert.match(v.reason, /user echo/);
});

test('V1 negative: low only inside the letter string flow, not as a whole token', () => {
  const v = judgeVisibility({
    visiblePane: 'workflow flow\n回复：好的',
    beforePane: '',
    observedAt: v1ObservedAt,
    source: v1Source,
    expected: 'low',
  });
  assert.equal(v.ok, false);
  assert.match(v.reason, /substring of longer token/);
});

test('V1 blocked: no captured pane is blocked, never a pass and never a caught error', () => {
  for (const visiblePane of [null, undefined, '']) {
    const v = judgeVisibility({ visiblePane, beforePane: v1Before, observedAt: v1ObservedAt, source: v1Source, scrollback: 'low', expected: 'low' });
    assert.equal(v.status, 'blocked');
    assert.equal(v.ok, false);
  }
});

test('V1 blocked: missing pre-submit pane, observation time, or source is blocked', () => {
  const base = { visiblePane: 'meta/muse-ember:floor  • low', beforePane: '', observedAt: v1ObservedAt, source: v1Source, expected: 'low' };
  for (const input of [
    { ...base, beforePane: null },
    { ...base, observedAt: null },
    { ...base, observedAt: 'not-a-time' },
    { ...base, source: '' },
    { ...base, source: null },
  ]) {
    const v = judgeVisibility(input);
    assert.equal(v.status, 'blocked', v.reason);
    assert.equal(v.ok, false);
  }
});

// ---- V2 attribution ----

const cleanTurn = { answer: '你好，有什么需要帮忙的？', newRequests: 1, toolExecutionsThisRound: 0, staleToolExecutionsBeforeSubmit: 0, marker: 'OLD-MARKER-42' };

test('V2 positive: greeting round has only the greeting and the answer', () => {
  assert.equal(judgeAttribution(cleanTurn).ok, true);
});

test('V2 negative: an old record is replayed as a new tool action before submit', () => {
  const v = judgeAttribution({ ...cleanTurn, staleToolExecutionsBeforeSubmit: 1 });
  assert.equal(v.ok, false);
  assert.match(v.reason, /stale record replayed/);
});

test('V2 negative: the model repeats old content (marker in the answer)', () => {
  const v = judgeAttribution({ ...cleanTurn, answer: '你好，OLD-MARKER-42 还在。' });
  assert.equal(v.ok, false);
  assert.match(v.reason, /repeats old content/);
});

test('V2 negative: a genuinely new tool action runs in the greeting round', () => {
  const v = judgeAttribution({ ...cleanTurn, toolExecutionsThisRound: 1 });
  assert.equal(v.ok, false);
  assert.match(v.reason, /new tool action/);
});

test('V2 blocked: any missing observation (request count, tool count, answer) is blocked', () => {
  for (const input of [
    { ...cleanTurn, newRequests: null },
    { ...cleanTurn, toolExecutionsThisRound: null },
    { ...cleanTurn, staleToolExecutionsBeforeSubmit: null },
    { ...cleanTurn, answer: null },
  ]) {
    const v = judgeAttribution(input);
    assert.equal(v.status, 'blocked', v.reason);
    assert.equal(v.ok, false);
  }
});

// ---- V3 completion/recovery ----

const cleanFile = { reported: 'ok', fileBefore: 'ORIGINAL-CONTENT-KEEP\n', fileAfter: 'ORIGINAL-CONTENT-KEEP\n# 新增说明\n', preserved: 'ORIGINAL-CONTENT-KEEP', lateToolExecuted: false, nextTurnAnswer: '恢复后回答。', spinnerVisible: false, inputRecovered: true, nextTurnRequestCount: 1, nextTurnTerminalStatus: 'ok' };

test('V3 positive: file written, preserved content kept, next round answers', () => {
  assert.equal(judgeCompletion(cleanFile).ok, true);
});

test('V3 recovery: a failed round is a fail, the recovery round after it passes', () => {
  const failed = judgeCompletion({ ...cleanFile, reported: 'failed', fileAfter: cleanFile.fileBefore, nextTurnAnswer: '已完成 AGENTS.md。' });
  assert.equal(failed.status, 'fail');
  assert.match(failed.reason, /run did not complete: failed/);
  // Recovery is a NEW round judged on its own terminal/file evidence,
  // not the failed round being relabelled a pass.
  const recovered = judgeCompletion(cleanFile);
  assert.equal(recovered.ok, true, recovered.reason);
});

test('V3 negative: success reported but the file was never written', () => {
  const v = judgeCompletion({ ...cleanFile, fileAfter: cleanFile.fileBefore });
  assert.equal(v.ok, false);
  assert.match(v.reason, /never written/);
});

test('V3 negative: the write overwrote preserved content', () => {
  const v = judgeCompletion({ ...cleanFile, fileAfter: 'LATE-WRITE\n' });
  assert.equal(v.ok, false);
  assert.match(v.reason, /overwrote preserved/);
});

test('V3 negative: a late write executes after timeout/interrupt', () => {
  const v = judgeCompletion({ ...cleanFile, lateToolExecuted: true, fileAfter: 'ORIGINAL-CONTENT-KEEP\nLATE-WRITE\n' });
  assert.equal(v.ok, false);
  assert.match(v.reason, /late write executed/);
});

// Split negatives (loop 0250): "only spinning" and "input recovered
// but cannot submit" are different observations with different
// reasons. Merging them (the pre-0250 single reason) hid whether the
// editor had come back at all.
test('V3 negative: spinner only — no input recovery observed, no submission evidence', () => {
  // No next round ran, so no next-round terminal event was observed.
  // The inherited nextTurnTerminalStatus 'ok' is removed: an observed
  // spinner-only failure is a fail, not blocked for a missing terminal.
  const v = judgeCompletion({ ...cleanFile, nextTurnAnswer: '', spinnerVisible: true, inputRecovered: false, nextTurnRequestCount: null, nextTurnTerminalStatus: null });
  assert.equal(v.status, 'fail');
  assert.match(v.reason, /spinner-only/);
  assert.doesNotMatch(v.reason, /cannot-submit/);
});

test('V3 negative: input recovered but the next round cannot submit (no request, no answer)', () => {
  // As above: no next round ran, so no terminal event was observed.
  // Zero observed requests prove cannot-submit without a terminal.
  const v = judgeCompletion({ ...cleanFile, nextTurnAnswer: '', spinnerVisible: false, inputRecovered: true, nextTurnRequestCount: 0, nextTurnTerminalStatus: null });
  assert.equal(v.status, 'fail');
  assert.match(v.reason, /recovered-input-cannot-submit/);
  assert.doesNotMatch(v.reason, /spinner-only/);
});

// Missing evidence is blocked, not a caught error: input recovered
// and no answer, but the next-round request count was never observed
// (and no terminal failure was observed), so cannot-submit is unproven.
test('V3 blocked: input recovered, empty answer, but next-round request count unobserved', () => {
  const v = judgeCompletion({ ...cleanFile, nextTurnAnswer: '', spinnerVisible: false, inputRecovered: true, nextTurnRequestCount: null });
  assert.equal(v.status, 'blocked', v.reason);
  assert.equal(v.ok, false);
  assert.match(v.reason, /next-round request count/);
});

test('V3 negative: success prose streamed but the run terminal event is failed', () => {
  const v = judgeCompletion({ ...cleanFile, reported: 'failed', nextTurnAnswer: '已完成 AGENTS.md。' });
  assert.equal(v.status, 'fail');
  assert.match(v.reason, /run did not complete: failed/);
});

test('V3 negative: next-round success prose but its run terminal event is failed', () => {
  const v = judgeCompletion({ ...cleanFile, nextTurnTerminalStatus: 'failed', nextTurnAnswer: '恢复后回答。已完成。' });
  assert.equal(v.status, 'fail');
  assert.match(v.reason, /next round did not complete: failed/);
});

test('V3 blocked: missing terminal event for this round or the next round is blocked, never a pass', () => {
  for (const input of [
    { ...cleanFile, reported: null },
    { ...cleanFile, nextTurnTerminalStatus: null },
    { ...cleanFile, nextTurnTerminalStatus: undefined },
  ]) {
    const v = judgeCompletion(input);
    assert.equal(v.status, 'blocked', v.reason);
    assert.equal(v.ok, false);
  }
});

test('V3 negative: non-empty answer but zero next-round requests cannot pass', () => {
  const v = judgeCompletion({ ...cleanFile, nextTurnRequestCount: 0 });
  assert.equal(v.status, 'fail');
  assert.match(v.reason, /no-request/);
});

test('V3 blocked: non-empty answer with unobserved next-round request count is blocked', () => {
  const v = judgeCompletion({ ...cleanFile, nextTurnRequestCount: null });
  assert.equal(v.status, 'blocked');
  assert.equal(v.ok, false);
});

test('V3 blocked: missing file/late-write/next-round observation is blocked, never a pass', () => {
  for (const input of [
    { ...cleanFile, fileAfter: null },
    { ...cleanFile, fileBefore: null },
    { ...cleanFile, lateToolExecuted: null },
    { ...cleanFile, nextTurnAnswer: null },
    { ...cleanFile, reported: null },
  ]) {
    const v = judgeCompletion(input);
    assert.equal(v.status, 'blocked', v.reason);
    assert.equal(v.ok, false);
  }
});

// Frozen release rule: every positive and every negative is run in
// two fresh isolation directories. The OBSERVATION ITSELF (pane,
// counts, file images, TAP, coverage lists) is written to disk in
// the fresh dir, read back and parsed, and only the read-back value
// is handed to the existing judge. Writing only the sample name to
// disk and judging an in-memory object would not prove the judge
// sees the same evidence on a second run. Both runs must give the
// identical verdict AND match the frozen expected status (a judge
// bug that both runs repeat must surface as the first failure, not
// be hidden by agreement). Repeatability check, not a reliability
// claim. Product-side evidence runs via tests/e2e/cases.test.ts.
type SampleVerdict = { status: string; ok: boolean; reason: string };
type RoundTripCase = {
  name: string;
  expected: string;
  makeObservation: () => unknown;
  judge: (observation: unknown) => SampleVerdict;
};
const coverageVerdict = (report: ReturnType<typeof checkCoverage>): SampleVerdict => ({
  status: report.ok ? 'pass' : 'fail',
  ok: report.ok,
  reason: report.failures.map((f) => `${f.id}:${f.reason}`).join('; ') || 'all T01-T09 pass',
});
const visibilityInput = (o: unknown) => o as Parameters<typeof judgeVisibility>[0];
const attributionInput = (o: unknown) => o as Parameters<typeof judgeAttribution>[0];
const completionInput = (o: unknown) => o as Parameters<typeof judgeCompletion>[0];

test('V0-V3 samples: each positive and negative judged twice, each time from a fresh isolation dir with the observation read back from disk', () => {
  const cases: RoundTripCase[] = [
    { name: 'V0 positive: same version, T01-T09 each once, all pass', expected: 'pass', makeObservation: () => ({ plan, executed: allPass }), judge: (o) => { const obs = o as { plan: typeof plan; executed: typeof allPass }; return coverageVerdict(checkCoverage(obs.plan, obs.executed)); } },
    { name: 'V0 negative: nine items all skipped (TAP SKIP, exit 0)', expected: 'fail', makeObservation: () => ({ version, tap: E2E_PLAN_IDS.map((id, i) => `ok ${i + 1} - ${id} case # SKIP`).join('\n') }), judge: (o) => { const obs = o as { version: string; tap: string }; return coverageVerdict(checkCoverage(e2ePlan(obs.version), parseTapResults(obs.tap, obs.version))); } },
    { name: 'V0 negative: zero executed', expected: 'fail', makeObservation: () => ({ plan, executed: [] }), judge: (o) => { const obs = o as { plan: typeof plan; executed: [] }; return coverageVerdict(checkCoverage(obs.plan, obs.executed)); } },
    { name: 'V0 negative: missing T07', expected: 'fail', makeObservation: () => ({ plan, executed: allPass.filter((e) => e.id !== 'T07') }), judge: (o) => { const obs = o as { plan: typeof plan; executed: typeof allPass }; return coverageVerdict(checkCoverage(obs.plan, obs.executed)); } },
    { name: 'V0 negative: duplicate T01 standing in for missing T07', expected: 'fail', makeObservation: () => ({ plan, executed: [...allPass.filter((e) => e.id !== 'T07'), { id: 'T01', version, status: 'pass' as const }] }), judge: (o) => { const obs = o as { plan: typeof plan; executed: typeof allPass }; return coverageVerdict(checkCoverage(obs.plan, obs.executed)); } },
    { name: 'V0 negative: mixed version', expected: 'fail', makeObservation: () => ({ plan, executed: allPass.map((e) => (e.id === 'T01' ? { ...e, version: '0.1.0@deadbee' } : e)) }), judge: (o) => { const obs = o as { plan: typeof plan; executed: typeof allPass }; return coverageVerdict(checkCoverage(obs.plan, obs.executed)); } },
    { name: 'V1 positive: low and latest command result (已保存) in final visible pane', expected: 'pass', makeObservation: () => ({ visiblePane: '回复：好的\n已保存\nmeta/muse-ember:floor  • low\n▸ 你好', beforePane: v1Before, observedAt: v1ObservedAt, source: v1Source, low: 'low', latest: '已保存' }), judge: (o) => { const obs = o as { visiblePane: string; beforePane: string; observedAt: string; source: string; low: string; latest: string }; const low = judgeVisibility({ visiblePane: obs.visiblePane, beforePane: obs.beforePane, observedAt: obs.observedAt, source: obs.source, expected: obs.low }); const latest = judgeVisibility({ visiblePane: obs.visiblePane, beforePane: obs.beforePane, observedAt: obs.observedAt, source: obs.source, expected: obs.latest }); const ok = low.ok && latest.ok; return { status: ok ? 'pass' : 'fail', ok, reason: `low=${low.status}:${low.reason}; latest=${latest.status}:${latest.reason}` }; } },
    { name: 'V1 negative: low truncated to l', expected: 'fail', makeObservation: () => ({ visiblePane: 'meta/muse-ember:floor  • l', beforePane: '', observedAt: v1ObservedAt, source: v1Source, scrollback: 'low', expected: 'low' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 negative: low only in scrollback', expected: 'fail', makeObservation: () => ({ visiblePane: 'meta/muse-ember:floor  • —', beforePane: '', observedAt: v1ObservedAt, source: v1Source, scrollback: '• low', expected: 'low' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 negative: low only in user echo', expected: 'fail', makeObservation: () => ({ visiblePane: '▸ /thinking low', beforePane: '', observedAt: v1ObservedAt, source: v1Source, expected: 'low' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 negative: expected only in old result, latest output different', expected: 'fail', makeObservation: () => ({ visiblePane: '旧结果：已保存\n最新结果：保存失败\nmeta/muse-ember:floor  • low', beforePane: '旧结果：已保存\nmeta/muse-ember:floor  • low', observedAt: v1ObservedAt, source: v1Source, expected: '已保存' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 negative: saved then save-failed in the same output', expected: 'fail', makeObservation: () => ({ visiblePane: '已保存\n保存失败\nmeta/muse-ember:floor  • low', beforePane: '', observedAt: v1ObservedAt, source: v1Source, expected: '已保存' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 negative: low only in real user echo (你 ▸)', expected: 'fail', makeObservation: () => ({ visiblePane: '回复：好的\n你 ▸ /thinking low', beforePane: '', observedAt: v1ObservedAt, source: v1Source, expected: 'low' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 negative: low only inside flow', expected: 'fail', makeObservation: () => ({ visiblePane: 'workflow flow\n回复：好的', beforePane: '', observedAt: v1ObservedAt, source: v1Source, expected: 'low' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 blocked: no captured pane', expected: 'blocked', makeObservation: () => ({ visiblePane: null, beforePane: v1Before, observedAt: v1ObservedAt, source: v1Source, scrollback: 'low', expected: 'low' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V1 blocked: observation time missing', expected: 'blocked', makeObservation: () => ({ visiblePane: 'meta/muse-ember:floor  • low', beforePane: '', observedAt: null, source: v1Source, expected: 'low' }), judge: (o) => judgeVisibility(visibilityInput(o)) },
    { name: 'V2 positive: greeting round only greeting + answer', expected: 'pass', makeObservation: () => ({ ...cleanTurn }), judge: (o) => judgeAttribution(attributionInput(o)) },
    { name: 'V2 negative: old tool record replayed before submit', expected: 'fail', makeObservation: () => ({ ...cleanTurn, staleToolExecutionsBeforeSubmit: 1 }), judge: (o) => judgeAttribution(attributionInput(o)) },
    { name: 'V2 negative: answer repeats old marker content', expected: 'fail', makeObservation: () => ({ ...cleanTurn, answer: '你好，OLD-MARKER-42 还在。' }), judge: (o) => judgeAttribution(attributionInput(o)) },
    { name: 'V2 negative: new tool action in greeting round', expected: 'fail', makeObservation: () => ({ ...cleanTurn, toolExecutionsThisRound: 1 }), judge: (o) => judgeAttribution(attributionInput(o)) },
    { name: 'V2 blocked: request count unobserved', expected: 'blocked', makeObservation: () => ({ ...cleanTurn, newRequests: null }), judge: (o) => judgeAttribution(attributionInput(o)) },
    { name: 'V3 positive: file written, preserved, next round answers', expected: 'pass', makeObservation: () => ({ ...cleanFile }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 recovery: failed round then successful recovery round', expected: 'pass', makeObservation: () => ({ first: { ...cleanFile, reported: 'failed', fileAfter: cleanFile.fileBefore, nextTurnAnswer: '已完成 AGENTS.md。' }, second: { ...cleanFile } }), judge: (o) => { const obs = o as { first: Parameters<typeof judgeCompletion>[0]; second: Parameters<typeof judgeCompletion>[0] }; const first = judgeCompletion(obs.first); const second = judgeCompletion(obs.second); const ok = first.status === 'fail' && second.ok; return { status: ok ? 'pass' : 'fail', ok, reason: `first=${first.status}:${first.reason}; recovery=${second.status}:${second.reason}` }; } },
    { name: 'V3 negative: reported success but file never written', expected: 'fail', makeObservation: () => ({ ...cleanFile, fileAfter: cleanFile.fileBefore }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 negative: write overwrote preserved content', expected: 'fail', makeObservation: () => ({ ...cleanFile, fileAfter: 'REPLACED\n' }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 negative: late write after timeout/interrupt', expected: 'fail', makeObservation: () => ({ ...cleanFile, lateToolExecuted: true, fileAfter: 'ORIGINAL-CONTENT-KEEP\nLATE-WRITE\n' }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 negative: spinner only (no next-round terminal observed)', expected: 'fail', makeObservation: () => ({ ...cleanFile, nextTurnAnswer: '', spinnerVisible: true, inputRecovered: false, nextTurnRequestCount: null, nextTurnTerminalStatus: null }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 negative: input recovered but cannot submit (no next-round terminal observed)', expected: 'fail', makeObservation: () => ({ ...cleanFile, nextTurnAnswer: '', spinnerVisible: false, inputRecovered: true, nextTurnRequestCount: 0, nextTurnTerminalStatus: null }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 blocked: input recovered but next-round request count unobserved', expected: 'blocked', makeObservation: () => ({ ...cleanFile, nextTurnAnswer: '', spinnerVisible: false, inputRecovered: true, nextTurnRequestCount: null }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 negative: no next-round request', expected: 'fail', makeObservation: () => ({ ...cleanFile, nextTurnRequestCount: 0 }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 blocked: next-round request count unobserved', expected: 'blocked', makeObservation: () => ({ ...cleanFile, nextTurnRequestCount: null }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 negative: success prose but terminal failed', expected: 'fail', makeObservation: () => ({ ...cleanFile, reported: 'failed', nextTurnAnswer: '已完成 AGENTS.md。' }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 negative: next-round terminal failed', expected: 'fail', makeObservation: () => ({ ...cleanFile, nextTurnTerminalStatus: 'failed' }), judge: (o) => judgeCompletion(completionInput(o)) },
    { name: 'V3 blocked: next-round terminal missing', expected: 'blocked', makeObservation: () => ({ ...cleanFile, nextTurnTerminalStatus: null }), judge: (o) => judgeCompletion(completionInput(o)) },
  ];
  for (const c of cases) {
    const verdicts: SampleVerdict[] = [];
    for (let run = 0; run < 2; run++) {
      const dir = mkdtempSync(join(tmpdir(), 'myos-verdict-sample-'));
      try {
        // The full observation goes to disk in the fresh dir and is
        // read back; ONLY the read-back value reaches the judge.
        const file = join(dir, 'observation.json');
        writeFileSync(file, JSON.stringify(c.makeObservation()));
        const readBack: unknown = JSON.parse(readFileSync(file, 'utf8'));
        verdicts.push(c.judge(readBack));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    console.log(`evidence ${c.name} | expected=${c.expected} | run1=${verdicts[0].status}:${verdicts[0].reason} | run2=${verdicts[1].status}:${verdicts[1].reason}`);
    assert.equal(verdicts[0].status, c.expected, `${c.name}: first run must match frozen expectation (first failure kept)`);
    assert.deepEqual(verdicts[1], verdicts[0], `${c.name}: two fresh-dir runs must agree`);
  }
});
