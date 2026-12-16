/**
 * Offline fullscreen compactness scenario (real tmux + loopback fake upstream):
 * 1. Goal start prints one compact line with the objective once, time and
 *    continuations; `/goal status` stays detailed.
 * 2. Public progress plus a purposeless tool folds its small status marker
 *    onto the progress line, keeps running output to the latest 4 lines,
 *    collapses completed tools, keeps failures visible, removes full-row
 *    red/green blocks, keeps stages/calls clickable and Ctrl+O intact, and
 *    keeps the single blank line and raw text.
 * 3. The waiting hint always sits at the newest (bottom) position.
 * The raw tmux capture excerpt is saved next to the isolated run directory
 * (override with MYOS_PREVIEW_PATH).
 * Run directly with: node --test tests/e2e/fullscreen-compact.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MyosSession, scriptedUpstream } from './driver.ts';

const TARGET = process.env.MYOS_E2E_TARGET ?? process.cwd();
const READY = (p: string) => p.includes('会话已就绪');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const previewPath = process.env.MYOS_PREVIEW_PATH;

test('fullscreen compact: goal start, inline tool markers, running preview, failure visibility and latest wait position', { timeout: 90_000 }, async () => {
  const PROGRESS = '仓库近乎为空，正在核查分支与未提交内容。';
  const OBJECTIVE = '写出 note.txt';
  const FAIL_PROGRESS = '尝试失败命令。';
  const USER_PROGRESS = '已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加。';
  const USER_ACTION = '查找子代理费用该从哪累加';
  const up = await scriptedUpstream([
    // Goal round: one tool write, then the closing public sentence.
    { delayFirstByteMs: 100, text: '已收到目标，正在定位文件。', toolCall: { name: 'write', arguments: JSON.stringify({ path: 'note.txt', content: 'GOAL-PREVIEW-729\n' }) } },
    { delayFirstByteMs: 100, text: '已写入 note.txt，请评审。' },
    // Ordinary text + purposeless tool: stream slowly so progress is observed
    // live, keep the command running long enough to show the latest 4 lines,
    // then delay the final text so the stall line appears below everything.
    {
      delayFirstByteMs: 100,
      text: PROGRESS,
      chunkSizes: [4],
      chunkDelayMs: 70,
      toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'seq 101 106; sleep 2; echo finished' }) },
    },
    { delayFirstByteMs: 6500, text: '核查完成-729' },
    // Failure turn: a purposeless failing tool after public text.
    { delayFirstByteMs: 100, text: FAIL_PROGRESS, toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'echo BOOM-LINE-729; exit 1' }) } },
    { delayFirstByteMs: 500, text: '失败确认-729' },
    // Purpose turn: a recap-prefixed purpose shows only the current action.
    { delayFirstByteMs: 100, text: '【目的】已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加。', toolCall: { name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) } },
    { delayFirstByteMs: 500, text: '目的检查完成-729' },
    // Ordinary turn: the same recap shape as plain public progress (no
    // purpose marker) plus a purposeless tool shows only the action.
    { delayFirstByteMs: 100, text: USER_PROGRESS, toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'echo USER-PROGRESS-OK-729' }) } },
    { delayFirstByteMs: 500, text: '普通进度检查完成-729' },
  ]);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 60 });
  const excerpt: string[] = [];
  const captureExcerpt = (label: string): string => {
    const pane = s.capture();
    excerpt.push(`=== ${label} (tmux capture-pane -p) ===\n${pane}`);
    return pane;
  };
  const hasRawOutput = (pane: string): boolean => {
    const lines = pane.split('\n').map((l) => l.trim());
    return ['101', '102', '103', '104', '105', '106', 'finished'].every((v) => lines.includes(v));
  };
  const clickRow = async (row: number, col = 6) => {
    await sleep(600);
    s.send(`\u001b[<0;${col};${row + 1}M`);
    await sleep(90);
    s.send(`\u001b[<0;${col};${row + 1}m`);
  };
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');

    // Goal start: compact summary, objective once, no detailed status fields.
    s.submit(`/goal --minutes 5 --rounds 3 ${OBJECTIVE} :: note.txt`);
    await s.waitFor((p) => p.includes('已写入 note.txt') && p.includes('files-ready-review'), 20000, 'goal round settled for review');
    await sleep(300);
    const goalPane = captureExcerpt('goal-start-compact');
    assert.equal(goalPane.split(OBJECTIVE).length - 1, 1, `goal objective appears exactly once at start, pane:\n${goalPane}`);
    assert.match(goalPane, /已启动目标：写出 note\.txt/, `compact startup summary names the objective once:\n${goalPane}`);
    assert.match(goalPane, /剩余 5 分钟/, `compact startup summary keeps remaining time:\n${goalPane}`);
    assert.match(goalPane, /续行 0\/3/, `compact startup summary keeps continuations:\n${goalPane}`);
    for (const detailed of ['停止判据', '项目：', '已用：', '状态：', '轮次：续行', '时限：']) {
      assert.ok(!goalPane.includes(detailed), `goal start omits detailed field ${detailed}, pane:\n${goalPane}`);
    }
    assert.ok(!goalPane.includes('你 ▸ 目标：写出'), `goal start does not repeat the objective in the round echo, pane:\n${goalPane}`);
    assert.ok(!goalPane.includes('你 ▸ 目标（首轮）'), `the first goal round has no redundant echo line, pane:\n${goalPane}`);
    assert.ok(!goalPane.split('\n').some((l) => l.trim() === '✓ 已完成'), `goal start has no orphan completed line, pane:\n${goalPane}`);
    assert.ok(!goalPane.split('\n').some((l) => l.trim() === '✓'), `goal start has no bare check line, pane:\n${goalPane}`);
    assert.ok(!goalPane.includes('48;2;45;68;55') && !goalPane.includes('48;2;68;44;44'), 'goal start paints no status block backgrounds');
    // Ordinary public progress carrying a purposeless tool shows only
    // its current action in the tool progress view; the final answer
    // stays verbatim. The recap prefix must not show.
    const goalActionLine = goalPane.split('\n').find((l) => l.includes('定位文件'));
    assert.ok(goalActionLine && goalActionLine.includes('✓'), `goal progress shows only the action with its marker: ${goalActionLine}`);
    assert.ok(!goalPane.includes('已收到目标'), `the recap prefix of the goal progress is not shown, pane:\n${goalPane}`);
    assert.ok(goalPane.includes('已写入 note.txt，请评审。'), `the goal final answer stays verbatim, pane:\n${goalPane}`);

    // /goal status remains the detailed view.
    s.submit('/goal status');
    await s.waitFor((p) => p.includes('状态：文件已变更，待人评审') && p.includes('停止判据') && p.includes('项目：'), 8000, 'detailed goal status visible');
    const statusPane = captureExcerpt('goal-status-detailed');
    for (const detailed of ['目标：写出 note.txt', '状态：', '轮次：续行 0/3', '时限：', '范围：note.txt', '停止判据：', '已用：', '项目：']) {
      assert.ok(statusPane.includes(detailed), `/goal status stays detailed with ${detailed}, pane:\n${statusPane}`);
    }
    s.submit('/goal clear');
    await s.waitFor((p) => p.includes('目标已清除'), 8000, 'goal cleared');

    // Ordinary public text + purposeless tool: running preview, latest wait position.
    s.submit('检查运行输出');
    await s.waitFor((p) => p.includes(PROGRESS) && /^ +106$/m.test(p), 15000, 'running preview visible');
    const runningPane = captureExcerpt('running-preview');
    const runningLines = runningPane.split('\n');
    const progressRunning = runningLines.find((l) => l.includes(PROGRESS));
    assert.ok(progressRunning, `public progress visible while running:\n${runningPane}`);
    assert.match(progressRunning!, /[◐◓◑◒]/, `running marker rides the progress line:\n${runningPane}`);
    assert.ok(!runningPane.includes('bash') && !runningPane.includes('seq 101 106'), `collapsed running view names no tool or command:\n${runningPane}`);
    for (const n of ['103', '104', '105', '106']) {
      assert.ok(runningLines.some((l) => l.trim() === n), `running output keeps latest line ${n}, pane:\n${runningPane}`);
    }
    for (const n of ['101', '102']) {
      assert.ok(!runningLines.some((l) => l.trim() === n), `running preview omits older line ${n}, pane:\n${runningPane}`);
    }
    const waitRunningIdx = runningLines.findIndex((l) => l.includes('思考中…') || l.includes('等待中…'));
    const lastRunningOutputIdx = runningLines.findLastIndex((l) => /^\s*10\d\s*$/.test(l));
    assert.ok(waitRunningIdx > lastRunningOutputIdx && lastRunningOutputIdx >= 0, `waiting hint sits after the newest running output, pane:\n${runningPane}`);

    // Stall line while waiting for the delayed answer stays at the latest position.
    await s.waitFor((p) => p.includes('无新进度'), 12000, 'stall line at the latest position');
    const stalledPane = captureExcerpt('stalled-latest-position');
    const stalledLines = stalledPane.split('\n');
    const stalledIdx = stalledLines.findIndex((l) => l.includes('等待中…') && l.includes('无新进度'));
    assert.ok(stalledIdx >= 0, `stall line visible:\n${stalledPane}`);
    const footerLine = (l: string) => /^(?:proj ·|.*weak\(|\d+%\/)/.test(l.trim());
    const stalledTail = stalledLines.slice(stalledIdx + 1).filter((l) => l.trim() && !l.includes('─') && !footerLine(l));
    assert.deepEqual(stalledTail, [], `no transcript content sits below the waiting hint, pane:\n${stalledPane}`);
    const stalledProgress = stalledLines.find((l) => l.includes(PROGRESS));
    assert.match(stalledProgress ?? '', /✓/, `completed tool marker folds onto the progress line while waiting:\n${stalledPane}`);
    assert.ok(!/\b10[1-6]\b/.test(stalledPane), `completed running preview collapses back to one line, pane:\n${stalledPane}`);

    // Settled compact view: one progress line, single blank line, no orphan/verbose lines, no status blocks.
    await s.waitFor((p) => p.includes('核查完成-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'ordinary turn settled');
    await sleep(300);
    const settledPane = captureExcerpt('ordinary-settled-compact');
    const settledLines = settledPane.split('\n');
    assert.equal(settledPane.split(PROGRESS).length - 1, 1, `public progress prints once, pane:\n${settledPane}`);
    assert.ok(!settledPane.split('\n').some((l) => l.trim() === '✓ 已完成'), `no orphan completed line, pane:\n${settledPane}`);
    assert.ok(!hasRawOutput(settledPane), `completed tool is collapsed without raw output, pane:\n${settledPane}`);
    const progressIdx = settledLines.findIndex((l) => l.includes(PROGRESS));
    const answerIdx = settledLines.findIndex((l) => l.includes('核查完成-729'));
    assert.match(settledLines[progressIdx] ?? '', /✓/, `completed marker stays on the same compact progress line:\n${settledPane}`);
    assert.equal(answerIdx, progressIdx + 2, `one content line, one blank line, then the answer, pane:\n${settledPane}`);
    assert.equal(settledLines[progressIdx + 1]!.trim(), '', `exactly one blank line before the answer, pane:\n${settledPane}`);
    const settledAnsi = s.captureAnsi();
    for (const statusBg of ['48;2;45;68;55', '48;2;68;44;44', '48;2;230;243;233', '48;2;253;237;237']) {
      assert.ok(!settledAnsi.includes(statusBg), `no full-row red/green status block: ${statusBg}`);
    }

    // Stage and call stay clickable: completed calls open header-only, then raw text.
    const progressRow = settledLines.findIndex((l) => l.includes(PROGRESS));
    await clickRow(progressRow);
    await s.waitFor((p) => p.includes('⏺ bash') && !hasRawOutput(p), 8000, 'progress line expands its stage with call header only');
    const stagePane = captureExcerpt('stage-expanded-completed-collapsed');
    assert.ok(stagePane.includes(PROGRESS) && stagePane.includes('⏺ bash'), `stage title stays and call header appears:\n${stagePane}`);
    assert.ok(!hasRawOutput(stagePane), `completed call hides raw output by default:\n${stagePane}`);
    const callRow = stagePane.split('\n').findIndex((l) => l.includes('⏺ bash'));
    await clickRow(callRow);
    await s.waitFor(hasRawOutput, 8000, 'call expands full raw text');
    const rawPane = captureExcerpt('call-expanded-raw-text');
    assert.ok(rawPane.includes('seq 101 106; sleep 2; echo finished'), `expanded call keeps raw parameters:\n${rawPane}`);
    assert.ok(/\d+ lines, \d+ bytes/.test(rawPane), `expanded call keeps statistics:\n${rawPane}`);
    const rawCallRow = rawPane.split('\n').findIndex((l) => l.includes('⏺ bash'));
    await clickRow(rawCallRow);
    await s.waitFor((p) => !hasRawOutput(p) && p.includes('⏺ bash'), 8000, 'call collapses back to header');
    const stageAgainRow = s.capture().split('\n').findIndex((l) => l.includes(PROGRESS));
    await clickRow(stageAgainRow);
    await s.waitFor((p) => !p.includes('⏺ bash') && p.includes(PROGRESS), 8000, 'stage collapses back to compact progress line');

    // Ctrl+O still expands every stage/call and collapses them again.
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已展开') && hasRawOutput(p), 8000, 'Ctrl+O expands all raw text');
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已收起') && !hasRawOutput(p) && p.includes(PROGRESS), 8000, 'Ctrl+O collapses completed tools');
    await sleep(200);
    const recollapsed = s.capture();
    assert.equal(recollapsed.split(PROGRESS).length - 1, 1, `progress stays once after toggles, pane:\n${recollapsed}`);

    // Failure stays visible with its error output while the tool is collapsed.
    s.submit('失败检查');
    await s.waitFor((p) => p.includes('失败确认-729') && p.includes('BOOM-LINE-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'failure turn settled');
    await sleep(300);
    const failedPane = captureExcerpt('failure-visible');
    const failedLines = failedPane.split('\n');
    const failedTitle = failedLines.find((l) => l.includes(FAIL_PROGRESS));
    assert.ok(failedTitle && failedTitle.includes('✗ failed'), `failed marker rides the progress line:\n${failedPane}`);
    assert.ok(failedPane.includes('BOOM-LINE-729'), `failed output stays visible while collapsed:\n${failedPane}`);
    assert.ok(!failedPane.split('\n').some((l) => l.trim() === '✓ 已完成'), `failure turn has no orphan completed line:\n${failedPane}`);
    const failedAnsi = s.captureAnsi();
    assert.ok(!failedAnsi.includes('48;2;68;44;44') && !failedAnsi.includes('48;2;253;237;237'), 'failed view paints no full-row red block');

    // A purpose with a recap prefix shows only the current action;
    // the final answer stays verbatim.
    s.submit('检查目的行');
    await s.waitFor((p) => p.includes('目的检查完成-729') && p.includes('查找子代理费用该从哪累加') && /r-[0-9a-f]+ ok/.test(p), 20000, 'purpose turn settled');
    await sleep(300);
    const purposePane = captureExcerpt('purpose-prefix-stripped');
    const purposeLine = purposePane.split('\n').find((l) => l.includes('查找子代理费用该从哪累加'));
    assert.ok(purposeLine, `current-action purpose visible:\n${purposePane}`);
    assert.ok(!purposePane.includes('已摸清 Goal 的费用字段'), `the recap prefix is not shown:\n${purposePane}`);
    assert.ok(purposePane.includes('目的检查完成-729'), `the final answer stays verbatim:\n${purposePane}`);

    // Ordinary public progress (no purpose marker) with the user's
    // recap example plus a purposeless tool: same action-only view,
    // final answer verbatim, no bare check.
    s.submit('检查普通进度行');
    await s.waitFor((p) => p.includes('普通进度检查完成-729') && p.includes(USER_ACTION) && /r-[0-9a-f]+ ok/.test(p), 20000, 'ordinary recap-progress turn settled');
    await sleep(300);
    const ordinaryPane = captureExcerpt('ordinary-progress-action-only');
    const ordinaryLine = ordinaryPane.split('\n').find((l) => l.includes(USER_ACTION));
    assert.ok(ordinaryLine && ordinaryLine.includes('✓'), `ordinary progress shows only the current action: ${ordinaryLine}`);
    assert.ok(!ordinaryPane.includes('已摸清 Goal 的费用字段'), `the recap prefix of ordinary progress is not shown, pane:\n${ordinaryPane}`);
    assert.ok(ordinaryPane.includes('普通进度检查完成-729'), `the ordinary final answer stays verbatim, pane:\n${ordinaryPane}`);
    assert.ok(!ordinaryPane.split('\n').some((l) => l.trim() === '✓'), `ordinary progress turn has no bare check line, pane:\n${ordinaryPane}`);

    if (previewPath) {
      mkdirSync(dirname(previewPath), { recursive: true });
      writeFileSync(previewPath, excerpt.join('\n\n') + '\n');
    }
    assert.equal(up.requests.length, 10, 'goal round (2) + ordinary turn (2) + failure turn (2) + purpose turn (2) + ordinary recap turn (2), no extra requests');
  } finally {
    await s.stop();
  }
});
