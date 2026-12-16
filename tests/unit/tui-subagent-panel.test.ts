// Persistent subagent panel: pure display state only, never guessed verdicts
import { test } from 'node:test';
import assert from 'node:assert';
import {
  applyPanelBackground,
  applyPanelProgress,
  panelLines,
  panelPage,
  panelSummaryLine,
  panelTaskFromBackground,
  panelTaskDetailLines,
  panelTaskLine,
  panelDuration,
  formatPanelElapsed,
  type PanelTask,
} from '../../src/tui/interaction.ts';
import type { BackgroundJobInfo } from '../../src/harness/background.ts';
import type { TaskProgress } from '../../src/harness/stream.ts';

function progress(partial: Partial<TaskProgress>): TaskProgress {
  return {
    kind: 'task',
    id: 'slot-1',
    index: 0,
    callId: 'call-1',
    phase: 'running',
    ...partial,
  } as TaskProgress;
}

function job(partial: Partial<BackgroundJobInfo>): BackgroundJobInfo {
  return {
    jobId: 'bg-aaaaaaaa',
    durableTaskId: 7,
    parentSessionId: 's1',
    parentConversationId: 1,
    parentRunId: 'r1',
    callId: 'call-9',
    itemId: 'slot-2',
    index: 1,
    childConversationId: 2,
    status: 'running',
    phase: 'waiting',
    notice: '',
    createdAt: 1000,
    updatedAt: 2000,
    deliverables: [],
    forbidden: [],
    ...partial,
  } as BackgroundJobInfo;
}

test('panel rows show task purpose, turn, role/model, duration and structured status', () => {
  const task = applyPanelProgress([], progress({ phase: 'running', role: 'reviewer', model: 'a/b', thinking: 'low', startedAt: 10_000, task: '检查登录边界' }), 1, 10_000)[0]!;
  const line = panelTaskLine(task, { now: 22_000, width: 120 });
  assert.ok(line.includes('slot-1/reviewer'), line);
  assert.ok(line.includes('检查登录边界'), `task purpose is visible: ${line}`);
  assert.ok(line.includes('第1轮'), `turn identity is visible: ${line}`);
  assert.ok(line.includes('a/b') && line.includes('thinking low'), line);
  assert.ok(line.includes('运行中') && line.includes('12s'), line);
});

test('five identical retries in one turn keep stable attempt ordinals', () => {
  let tasks: PanelTask[] = [];
  for (let i = 0; i < 5; i++) {
    tasks = applyPanelProgress(tasks, progress({ phase: 'ok', callId: `call-${i}`, role: 'reviewer', task: '相同评审任务', startedAt: 1_000 }), 1, 2_000);
  }
  assert.equal(tasks.length, 5);
  assert.deepEqual(tasks.map((t) => t.attempt), [1, 2, 3, 4, 5]);
  const rows = tasks.map((t) => panelTaskLine(t, { now: 3_000, width: 120 }));
  assert.ok(rows[4]!.includes('第5次'), rows[4]!);
  assert.equal(new Set(rows).size, 5, 'every attempt row is distinguishable');
  // A later turn starts the ordinal over for its own attempts.
  tasks = applyPanelProgress(tasks, progress({ phase: 'ok', callId: 'call-x', role: 'reviewer', task: '相同评审任务' }), 2, 3_000);
  assert.equal(tasks[5]?.attempt, 1);
});

test('detail paging reaches middle lines and long-line tails by width', () => {
  const body = ['首行', ...Array.from({ length: 30 }, (_, i) => `中段-${i}`), 'x'.repeat(150) + '尾VERDICT-BLOCK', '末行'].join('\n');
  const task = applyPanelProgress([], progress({ phase: 'ok', startedAt: 1_000, result: body }), 1, 2_000)[0]!;
  const width = 40;
  const all = panelTaskDetailLines(task, width - 2);
  // The long single line wraps: its tail segment is present in the full set.
  assert.ok(all.some((l) => l.includes('VERDICT-BLOCK')), `wrapped tail present: ${all.slice(-3).join(' | ')}`);
  assert.ok(all.some((l) => l.includes('中段-15')), 'middle lines present');
  // Follow the real dnext navigation at 80x24 (6 rows): every page must
  // offer the down entry while more lines remain, and paging reaches both
  // the middle and the long-line tail without skipping.
  const offsets = new Map<string, number>();
  let foundMiddle = false;
  let foundTail = false;
  let lastPage: ReturnType<typeof panelPage> | undefined;
  for (let step = 0; step < 40 && (!foundMiddle || !foundTail); step++) {
    const page = panelPage([task], { collapsed: false, expandedKeys: new Set([task.key]), width, maxLines: 6, now: 2_000, detailOffsets: offsets });
    lastPage = page;
    if (page.lines.some((l) => l.includes('中段-15'))) foundMiddle = true;
    if (page.lines.some((l) => l.includes('VERDICT-BLOCK'))) foundTail = true;
    const at = page.nav.findIndex((n) => n === 'dnext');
    assert.ok(at >= 0 || foundTail, `down entry offered while more lines remain at step ${step}: ${page.lines.join(' | ')}`);
    if (at < 0) break;
    const advance = page.detailAdvance[at] ?? 1;
    offsets.set(task.key, (offsets.get(task.key) ?? 0) + advance);
  }
  assert.ok(foundMiddle, 'middle line reachable by detail paging');
  assert.ok(foundTail, 'long-line tail reachable by detail paging');
  assert.ok(lastPage, 'pages rendered');
});

test('single-task 33-line report pages to the last line and back via rendered navigation', () => {
  const body = Array.from({ length: 33 }, (_, i) => `R-${String(i + 1).padStart(2, '0')}`).join('\n');
  const task = applyPanelProgress([], progress({ phase: 'ok', startedAt: 1_000, result: body }), 1, 2_000)[0]!;
  const offsets = new Map<string, number>();
  const seen = new Set<number>();
  let page = panelPage([task], { collapsed: false, expandedKeys: new Set([task.key]), width: 40, maxLines: 6, now: 2_000, detailOffsets: offsets });
  for (let guard = 0; guard < 60; guard++) {
    for (const l of page.lines) {
      const m = /R-(\d+)/.exec(l);
      if (m) seen.add(Number(m[1]));
    }
    const at = page.nav.findIndex((n) => n === 'dnext');
    if (at < 0) break;
    offsets.set(task.key, (offsets.get(task.key) ?? 0) + (page.detailAdvance[at] ?? 1));
    page = panelPage([task], { collapsed: false, expandedKeys: new Set([task.key]), width: 40, maxLines: 6, now: 2_000, detailOffsets: offsets });
  }
  assert.equal(seen.size, 33, `every report line seen exactly by paging: ${[...seen].sort((a, b) => a - b).join(',')}`);
  // And back up through the rendered up entry.
  let ups = 0;
  while (page.nav.includes('dprev')) {
    const at = page.nav.findIndex((n) => n === 'dprev');
    offsets.set(task.key, Math.max(0, (offsets.get(task.key) ?? 0) - (page.detailAdvance[at] ?? 1)));
    page = panelPage([task], { collapsed: false, expandedKeys: new Set([task.key]), width: 40, maxLines: 6, now: 2_000, detailOffsets: offsets });
    ups += 1;
    if (ups > 60) break;
  }
  assert.equal(offsets.get(task.key) ?? 0, 0, 'paging back returns to the top');
});

test('middle list page: detail mode owns the panel and returns to the same offset', () => {
  const tasks: PanelTask[] = Array.from({ length: 9 }, (_, i) => {
    const body = Array.from({ length: 33 }, (_, k) => (k === 19 ? `MID-${i}` : `R${i}-${k}`)).join('\n');
    return applyPanelProgress([], progress({ phase: 'ok', callId: `c${i}`, role: 'reviewer', startedAt: 1_000, result: body }), i + 1, 2_000)[0]!;
  });
  // Middle page (offset 3): expand its first task; detail mode hides the
  // list pager and other tasks, and steps through every line.
  const offsets = new Map<string, number>();
  const expanded = new Set([tasks[5]!.key]);
  let page = panelPage(tasks, { collapsed: false, expandedKeys: expanded, width: 40, maxLines: 6, now: 2_000, offset: 3, detailOffsets: offsets });
  assert.equal(page.detailMode, true);
  assert.ok(!page.nav.includes('prev') && !page.nav.includes('next'), `list pager hidden in detail mode: ${page.lines.join(' | ')}`);
  const seen = new Set<number>();
  let sawMarker = false;
  for (let guard = 0; guard < 60; guard++) {
    for (const l of page.lines) {
      const m = /R\d+-(\d+)/.exec(l);
      if (m) seen.add(Number(m[1]));
      if (l.includes('MID-5')) sawMarker = true;
    }
    const at = page.nav.findIndex((n) => n === 'dnext');
    if (at < 0) break;
    offsets.set(tasks[5]!.key, (offsets.get(tasks[5]!.key) ?? 0) + (page.detailAdvance[at] ?? 1));
    page = panelPage(tasks, { collapsed: false, expandedKeys: expanded, width: 40, maxLines: 6, now: 2_000, offset: 3, detailOffsets: offsets });
  }
  assert.equal(seen.size, 32, `all body lines reachable on the middle page: ${[...seen].sort((a, b) => a - b).join(',')}`);
  assert.ok(sawMarker, 'middle marker reached during traversal');
  // Collapsing returns to the same list page with its offset intact.
  const back = panelPage(tasks, { collapsed: false, width: 40, maxLines: 6, now: 2_000, offset: 3 });
  assert.equal(back.detailMode, false);
  assert.equal(back.offset, 3);
  assert.ok(back.lines.some((l) => l.includes('第6轮')), `middle page tasks back: ${back.lines.join(' | ')}`);
});

test('1001-line report and over-1000 wrapped lines keep their last lines', () => {
  const many = Array.from({ length: 1001 }, (_, i) => `L-${i}`).join('\n');
  const task = applyPanelProgress([], progress({ phase: 'ok', startedAt: 1_000, result: many }), 1, 2_000)[0]!;
  const lines = panelTaskDetailLines(task, 38);
  assert.ok(lines.some((l) => l.includes('L-1000')), 'the 1001st line is kept');
  const wide = applyPanelProgress([], progress({ phase: 'ok', startedAt: 1_000, result: `${'x'.repeat(40_000)}END-WIDE` }), 1, 2_000)[0]!;
  const wideLines = panelTaskDetailLines(wide, 38);
  assert.ok(wideLines.some((l) => l.includes('END-WIDE')), 'the wrapped tail beyond 1000 segments is kept');
});

test('queued tasks say queued and never accrue runtime; missing start stays unknown', () => {
  // Queue time is not runtime: a queued task carries no start.
  const queued = applyPanelProgress([], progress({ phase: 'queued' }), 1, 10_000)[0]!;
  assert.equal(queued.startedAt, undefined);
  assert.equal(panelDuration(queued, 99_000), '排队中');
  // After the task really starts, duration counts from the running stamp.
  const started = applyPanelProgress([queued], progress({ phase: 'running', startedAt: 40_000 }), 1, 40_000)[0]!;
  assert.equal(panelDuration(started, 42_000), '2s');
  assert.equal(panelDuration(queued, 99_000), '排队中');
  // A running task without a reliable start time must not borrow any time.
  const unknown = applyPanelProgress([], progress({ phase: 'running' }), 1, 10_000)[0]!;
  assert.equal(panelDuration(unknown, 99_000), '时长未知');
  assert.equal(formatPanelElapsed(90_000), '1m30s');
  assert.equal(formatPanelElapsed(3_600_000), '1h00m');
});

test('same slot in a later turn never overwrites the earlier task', () => {
  const now = 50_000;
  let tasks = applyPanelProgress([], progress({ phase: 'ok', startedAt: 10_000, text: '第一轮结果' }), 1, now);
  tasks = applyPanelProgress(tasks, progress({ phase: 'running', startedAt: 40_000 }), 2, now);
  assert.equal(tasks.length, 2, 'cross-turn same slot creates a second task');
  assert.equal(tasks[0]!.status, 'ok');
  assert.equal(tasks[0]!.startedAt, 10_000);
  assert.equal(tasks[1]!.status, 'running');
  // Same turn and same identity updates in place.
  tasks = applyPanelProgress(tasks, progress({ phase: 'ok', text: '第二轮结果' }), 2, now);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1]!.status, 'ok');
  assert.equal(tasks[1]!.startedAt, 40_000, 'the earliest reliable start is kept');
  assert.ok(tasks[1]!.endedAt !== undefined, 'terminal tasks keep their end time');
});

test('completed summaries are retained and large results truncate to one row', () => {
  const tasks = applyPanelProgress([], progress({ phase: 'ok', startedAt: 1_000, text: '很长的完成摘要'.repeat(50) }), 1, 5_000);
  assert.equal(tasks.length, 1);
  const line = panelTaskLine(tasks[0]!, { now: 5_000, width: 60 });
  assert.ok(line.includes('执行完成') && line.includes('4s'), line);
  assert.ok(line.length <= 60, `row must fit the width: ${line}`);
  assert.ok(!line.includes('很长的完成摘要很长的完成摘要很长的完成摘要很长的完成摘要很长的完成摘要'), line);
});

test('execution success is never presented as a review verdict', () => {
  const tasks = applyPanelProgress([], progress({ phase: 'ok', startedAt: 1_000, role: 'reviewer', text: 'PASS：可以合并' }), 1, 2_000);
  const line = panelTaskLine(tasks[0]!, { now: 2_000, width: 80 });
  assert.ok(line.includes('执行完成'), line);
  assert.ok(!/评审|verdict|结论/.test(line), `no verdict label may be derived from result text: ${line}`);
  const summary = panelSummaryLine(tasks, { now: 2_000, width: 80 });
  assert.ok(!/评审|verdict|结论/.test(summary), summary);
});

test('answered parent questions clear the stale waiting state', () => {
  let tasks = applyPanelBackground([], [job({
    jobId: 'bg-dddddddd',
    status: 'running',
    startedAt: 1_500,
    handoffs: [{ kind: 'question', status: 'pending', seq: 3, text: '缺哪个字段？' } as never],
  })]);
  assert.equal(tasks[0]!.status, 'waiting');
  assert.ok(tasks[0]!.pendingQuestion);
  // The child was answered and finished: the fresh snapshot carries no
  // pending question and the task must not keep showing waiting.
  tasks = applyPanelBackground(tasks, [job({
    jobId: 'bg-dddddddd',
    status: 'ok',
    startedAt: 1_500,
    endedAt: 9_000,
    resultText: '答复后完成',
    handoffs: [{ kind: 'question', status: 'answered', seq: 3, text: '缺哪个字段？' } as never],
  })]);
  assert.equal(tasks[0]!.status, 'ok');
  assert.equal(tasks[0]!.pendingQuestion, undefined, 'old question must not linger');
  const line = panelTaskLine(tasks[0]!, { now: 9_000, width: 80 });
  assert.ok(!line.includes('等待父答复') && !line.includes('#3'), line);
});

test('background reconcile dedupes by jobId, keeps foreground tasks, and flags waiting-parent', () => {
  let tasks = applyPanelProgress([], progress({ phase: 'running', startedAt: 1_000 }), 1, 1_000);
  const waiting = job({
    jobId: 'bg-bbbbbbbb',
    status: 'running',
    startedAt: 1_500,
    handoffs: [{ kind: 'question', status: 'pending', seq: 3, text: '缺哪个字段？' } as never],
  });
  tasks = applyPanelBackground(tasks, [waiting]);
  assert.equal(tasks.length, 2, 'the foreground task and the background job coexist');
  const bg = tasks.find((t) => t.jobId === 'bg-bbbbbbbb')!;
  assert.equal(bg.status, 'waiting');
  const line = panelTaskLine(bg, { now: 3_500, width: 80 });
  assert.ok(line.includes('等待父答复') && line.includes('#3') && line.includes('2s'), line);
  // Polling the same snapshot again never duplicates the job.
  tasks = applyPanelBackground(tasks, [waiting]);
  assert.equal(tasks.filter((t) => t.jobId === 'bg-bbbbbbbb').length, 1);
});

test('background jobs without a reliable start report unknown duration, not creation time', () => {
  const task = panelTaskFromBackground(job({ jobId: 'bg-cccccccc', status: 'running', createdAt: 111_000 }), 0);
  // No startedAt on the snapshot: creation time must never stand in for it.
  assert.equal(task.startedAt, undefined);
  assert.equal(panelDuration(task, 999_000), '时长未知');
});

test('folded panel is one live summary line; expanded panel is bounded with overflow', async () => {
  const running = panelTaskFromBackground(job({ jobId: 'bg-00000001', status: 'running', startedAt: 1_000 }), 0);
  const done = panelTaskFromBackground(job({ jobId: 'bg-00000002', status: 'ok', itemId: 'slot-9', startedAt: 2_000, endedAt: 5_000 }), 1);
  const tasks: PanelTask[] = [running, done];
  const folded = panelLines(tasks, { collapsed: true, now: 6_000, width: 80 });
  assert.equal(folded.length, 1);
  assert.ok(folded[0]!.includes('1运行中') && folded[0]!.includes('1执行完成'), folded[0]!);
  const expanded = panelLines(tasks, { collapsed: false, maxLines: 3, now: 6_000, width: 80 });
  assert.ok(expanded.length <= 3, expanded.join('\n'));
  assert.ok(expanded[1]!.includes('slot-2'), 'active tasks come first');
  // Terminal attempts show newest first so a retry never hides the latest.
  const newest = panelLines([panelTaskFromBackground(job({ jobId: 'bg-00000003', status: 'ok', itemId: 'attempt-3' }), 2), panelTaskFromBackground(job({ jobId: 'bg-00000004', status: 'ok', itemId: 'attempt-4' }), 3)], { collapsed: false, maxLines: 6, now: 6_000, width: 80 });
  assert.ok(newest[1]!.includes('attempt-4'), `newest attempt first: ${newest.join(' | ')}`);
  // Paging reaches older history instead of dropping it.
  const many = Array.from({ length: 8 }, (_, i) => panelTaskFromBackground(job({ jobId: `bg-0000005${i}`, status: 'ok', itemId: `old-${i}` }), i));
  const firstPage = panelLines(many, { collapsed: false, maxLines: 4, now: 2_000, width: 40 });
  assert.ok(firstPage.some((l) => l.includes('后一页')), firstPage.join('\n'));
  assert.ok(!firstPage.some((l) => l.includes('old-0')));
  const secondPage = panelLines(many, { collapsed: false, maxLines: 4, now: 2_000, width: 40, offset: 2 });
  assert.ok(secondPage.some((l) => l.includes('前一页')));
  // Traversing every page with the reported page size visits each task
  // exactly once: no skip, no repeat.
  const seen: string[] = [];
  let off = 0;
  for (;;) {
    const page = panelPage(many, { collapsed: false, maxLines: 6, now: 2_000, width: 40, offset: off });
    seen.push(...page.taskKeys.filter((k): k is string => Boolean(k)).map((k) => `t${k}`));
    if (off + page.pageSize >= page.total) break;
    off += page.pageSize;
  }
  assert.equal(new Set(seen).size, many.length, `every task visited once: ${seen.join(',')}`);
  assert.ok(seen.length >= many.length);
  const lastPage = panelLines(many, { collapsed: false, maxLines: 4, now: 2_000, width: 40, offset: 7 });
  assert.ok(lastPage.some((l) => l.includes('old-0')), `older history reachable by paging: ${lastPage.join(' | ')}`);
  // Many tasks over the row budget get an explicit pager row.
  const manyRunning: PanelTask[] = Array.from({ length: 8 }, (_, i) => panelTaskFromBackground(job({ jobId: `bg-0000001${i}`, status: 'running', startedAt: 1_000 }), i));
  const bounded = panelLines(manyRunning, { collapsed: false, maxLines: 4, now: 2_000, width: 80 });
  assert.ok(bounded.length <= 4, bounded.join('\n'));
  assert.ok(bounded[bounded.length - 1]!.includes('后一页'), bounded.join('\n'));
  // Narrow widths still produce single rows.
  const { visibleWidth } = await import('@earendil-works/pi-tui');
  const narrow = panelLines(many, { collapsed: false, maxLines: 4, now: 2_000, width: 20 });
  for (const line of narrow) assert.ok(visibleWidth(line) <= 20, `narrow row overflow: ${line}`);
});

test('long results keep newlines and the trailing conclusion in the detail', () => {
  const body = ['证据一', '证据二', ...Array.from({ length: 30 }, (_, i) => `细节-${i}`), '尾部结论-BLOCK-9'].join('\n');
  const task = applyPanelProgress([], progress({ phase: 'ok', startedAt: 1_000, result: body }), 1, 2_000)[0]!;
  assert.equal(task.resultText, body);
  const lines = panelTaskDetailLines(task);
  const joined = lines.join('\n');
  assert.ok(lines[0]!.includes('结果'), lines.join(' | '));
  assert.ok(joined.includes('证据一'), 'head kept');
  assert.ok(joined.includes('尾部结论-BLOCK-9'), `trailing conclusion kept: ${joined}`);
  // Every line is preserved (paging, not dropping, reaches the middle).
  assert.equal(lines.length, 34, `header + 33 body lines: ${lines.length}`);
  assert.ok(lines.some((l) => l.includes('细节-12')), 'middle lines are preserved');
});

test('persisted task progress strips the full result and caps text', async () => {
  const { persistedTaskProgress } = await import('../../src/harness/stream.ts');
  const full = progress({ phase: 'ok', text: 'x'.repeat(500), result: 'y'.repeat(2000) });
  const stored = persistedTaskProgress(full);
  assert.equal(stored.result, undefined, 'no full result in the persisted copy');
  assert.ok((stored.text ?? '').length <= 240);
  assert.equal(full.result?.length, 2000, 'the live object keeps the full text');
});

test('background projection keeps a real start time and omits zero as unknown', async () => {
  const { backgroundJobInfoFromRecord } = await import('../../src/harness/background.ts');
  const record = {
    id: 3,
    input: { jobId: 'bg-1', itemId: 'slot-1', index: 0, parentSessionId: 's', parentConversationId: 1, parentRunId: 'r', callId: 'c', createdAt: 1_000 },
    state: { status: 'terminal', outcome: { status: 'completed', result: { status: 'ok', text: 'done' } } },
  };
  const started = backgroundJobInfoFromRecord(record, { startedAt: 1_500, resultText: 'done' } as never);
  assert.equal(started.startedAt, 1_500);
  const queued = backgroundJobInfoFromRecord(record, { startedAt: 0, resultText: 'done' } as never);
  assert.equal(queued.startedAt, undefined, 'zero is no start, not epoch');
  const noDoc = backgroundJobInfoFromRecord(record, undefined);
  assert.equal(noDoc.startedAt, undefined);
});
