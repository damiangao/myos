/**
 * Real fullscreen (tmux alt screen) persistent subagent panel scenarios.
 *
 * Why this file exists: unit tests can check the panel's pure state, but
 * only a real TUI can answer whether the panel stays docked above the
 * editor through long output, whether a same-named slot in a later turn
 * keeps its own row, whether a background job updates while the main turn
 * is busy, and whether folding, detail clicks, Ctrl+O, a draft and a narrow
 * window each behave. These tests drive the real CLI with a scripted
 * loopback upstream and judge only the visible pane (capture-pane).
 *
 * Run directly with: node --test tests/e2e/subagent-panel.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeUpstream, type ScriptEntry } from './fake-upstream.ts';
import { MyosSession } from './driver.ts';

const TARGET = process.env.MYOS_E2E_TARGET ?? process.cwd();
const READY = (p: string) => p.includes('会话已就绪');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  return '';
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
  const users = messages.filter((m) => m?.role === 'user');
  return users.length ? messageText(users[users.length - 1]) : '';
}

async function until(pred: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(25);
  }
  throw new Error(`timeout waiting for: ${what}`);
}

const clickAt = async (s: MyosSession, row1: number, col1 = 6) => {
  await sleep(600);
  s.send(`\u001b[<0;${col1};${row1}M`);
  await sleep(90);
  s.send(`\u001b[<0;${col1};${row1}m`);
};

const rowOf = (pane: string, needle: string) => pane.split('\n').findIndex((l) => l.includes(needle));

/** Panel rows only: the lines between the panel header and the editor. */
function panelRows(pane: string): string[] {
  const lines = pane.split('\n');
  const header = lines.findIndex((l) => l.includes('子代理 ·'));
  if (header < 0) return [];
  const rest = lines.slice(header + 1);
  const end = rest.findIndex((l) => l.includes('─'));
  return end >= 0 ? rest.slice(0, end) : rest;
}

test('fullscreen panel: parallel foreground tasks show status, model and duration; a later same-slot task stays distinct', { timeout: 90_000 }, async () => {
  let releaseBeta!: () => void;
  const betaGate = new Promise<void>((resolve) => { releaseBeta = resolve; });
  let turn1Calls = 0;
  let turn2Calls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    if (lastUser.includes('PANEL_CHILD_BETA')) {
      await betaGate;
      return { text: '' };
    }
    if (lastUser.includes('PANEL_CHILD_ALPHA')) return { text: 'PANEL_ALPHA_RESULT_Q' };
    if (lastUser.includes('PANEL_TURN2')) {
      turn2Calls += 1;
      if (turn2Calls === 1) {
        return { toolCall: { name: 'delegate', arguments: JSON.stringify({ tasks: ['PANEL_CHILD_ALPHA 第二轮'] }) } };
      }
      return { text: 'PANEL_TURN2_DONE_Q' };
    }
    if (lastUser.includes('PANEL_TURN1')) {
      turn1Calls += 1;
      if (turn1Calls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({ tasks: ['PANEL_CHILD_ALPHA 第一轮', 'PANEL_CHILD_BETA 第一轮'] }),
          },
        };
      }
      return { text: 'PANEL_TURN1_DONE_Q' };
    }
    unexpected += 1;
    return { text: 'PANEL_UNEXPECTED_Q' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');

    s.submit('PANEL_TURN1 并行评审');
    // Alpha finishes out of order while beta is still gated: the panel
    // must already show one success and one running task with its model.
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('slot-1') && l.includes('执行完成')) && panelRows(p).some((l) => l.includes('slot-2') && l.includes('运行中')), 20000, 'panel shows out-of-order completion live');
    const live = s.capture();
    const liveRow = panelRows(live).find((l) => l.includes('slot-2')) ?? '';
    assert.ok(liveRow.includes('运行中'), `beta row is running while gated: ${liveRow}`);
    const alphaRow = panelRows(live).find((l) => l.includes('slot-1')) ?? '';
    assert.ok(alphaRow.includes('第一轮'), `panel row carries the task purpose: ${alphaRow}`);
    assert.ok(alphaRow.includes('第1轮'), `panel row carries the turn identity: ${alphaRow}`);
    assert.ok(liveRow.includes('fake/meta'), `panel shows the child model: ${liveRow}`);
    assert.ok(/\d+s/.test(liveRow), `panel shows a runtime duration: ${liveRow}`);
    assert.ok(live.includes('子代理 ·'), 'the panel header sits above the editor');

    releaseBeta();
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('slot-2') && l.includes('失败')), 20000, 'failed child reflected in the panel');
    await sleep(600);
    const settled = s.capture();
    const failedRow = panelRows(settled).find((l) => l.includes('slot-2')) ?? '';
    assert.ok(failedRow.includes('失败'), `the empty child answer fails and stays visible: ${failedRow}`);
    assert.ok(!/评审通过|verdict/.test(settled), `execution outcome never becomes a review verdict, pane:\n${settled}`);

    // Second turn reuses the same slot name: the panel must keep two
    // distinct slot-1 rows (first turn finished, second turn running).
    s.submit('PANEL_TURN2 再次评审');
    await s.waitFor((p) => p.includes('PANEL_TURN2_DONE_Q'), 20000, 'second turn settles');
    await s.waitFor((p) => panelRows(p).filter((l) => l.includes('slot-1')).length === 2, 10000, 'two slot-1 panel rows after the second turn');
    await sleep(300);
    const twoTurns = s.capture();
    const slotRows = panelRows(twoTurns).filter((l) => l.includes('slot-1'));
    assert.equal(slotRows.length, 2, `same slot in two turns keeps two panel rows, pane:\n${twoTurns}`);
    assert.ok(slotRows.every((l) => l.includes('执行完成')), `both slot-1 attempts completed: ${slotRows.join(' | ')}`);
    assert.ok(slotRows.some((l) => l.includes('第二轮') && l.includes('第2轮')), `the second turn row carries its own purpose and turn: ${slotRows.join(' | ')}`);

    // Task detail: clicking the first slot-1 panel row shows its result text.
    const headerAt = rowOf(twoTurns, '子代理 ·');
    const firstRow = panelRows(twoTurns).findIndex((l) => l.includes('slot-1'));
    await clickAt(s, headerAt + 2 + firstRow);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('结果（')) && panelRows(p).some((l) => l.includes('PANEL_ALPHA_RESULT_Q')), 8000, 'clicked task detail shows the result text');
    assert.ok(s.capture().includes('slot-1'), 'the panel stays docked while details expand');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    releaseBeta();
    await s.stop();
  }
});

test('fullscreen panel: background job updates while busy, waiting-parent, fold, draft and narrow window', { timeout: 90_000 }, async () => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let releaseParent!: () => void;
  const parentGate = new Promise<void>((resolve) => { releaseParent = resolve; });
  let bgCalls = 0;
  let childCalls = 0;
  let parentCalls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const lastUser = lastUserText(body);
    const allText = messages.map(messageText).join('\n');
    if (lastUser.includes('PANEL_BG_CHILD')) {
      childCalls += 1;
      if (allText.includes('PANEL_PARENT_ANSWER_Q')) return { text: 'PANEL_BG_CHILD_DONE_Q' };
      await childGate;
      return { toolCall: { name: 'ask_parent', arguments: JSON.stringify({ text: 'PANEL_CHILD_QUESTION_Q' }) } };
    }
    if (lastUser.includes('PANEL_BG_MAIN')) {
      bgCalls += 1;
      if (!allText.includes('任务ID=bg-')) {
        return { toolCall: { name: 'delegate', arguments: JSON.stringify({ background: true, tasks: ['PANEL_BG_CHILD 后台任务'] }) } };
      }
      return { text: 'PANEL_BG_HANDOFF_Q' };
    }
    if (lastUser.includes('PANEL_BUSY_MAIN')) {
      parentCalls += 1;
      await parentGate;
      return { text: 'PANEL_BUSY_DONE_Q' };
    }
    unexpected += 1;
    return { text: 'PANEL_UNEXPECTED_Q' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');

    s.submit('PANEL_BG_MAIN 后台调查');
    await s.waitFor((p) => p.includes('PANEL_BG_HANDOFF_Q'), 20000, 'background handoff result');
    await until(() => childCalls === 1, 10000, 'background child request started and gated');

    // While a long foreground turn is busy, the background job must still
    // refresh in the panel: release the child only now, so its question
    // arrives during the busy turn, and a typed draft must survive.
    s.submit('PANEL_BUSY_MAIN 长任务');
    await until(() => parentCalls === 1, 10000, 'long foreground request started');
    releaseChild();
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('等待父答复')), 20000, 'panel flags the waiting-parent state while busy');
    // The transcript question notice only prints while idle, so the job
    // id is read after the busy turn settles.
    let jobId = '';
    s.send('PANEL-DRAFT-Q');
    await s.waitFor((p) => p.includes('PANEL-DRAFT-Q'), 5000, 'draft typed while busy');
    await sleep(1200);
    const busy = s.capture();
    assert.ok(panelRows(busy).some((l) => l.includes('等待父答复') && l.includes('slot-1')), `background status refreshes while the main turn is busy, pane:\n${busy}`);
    assert.ok(busy.includes('PANEL-DRAFT-Q'), `the draft survives panel refreshes, pane:\n${busy}`);

    releaseParent();
    await s.waitFor((p) => p.includes('PANEL_BUSY_DONE_Q'), 20000, 'busy turn settles');
    await s.waitFor((p) => /？ 后台委派 (bg-[0-9a-f]{8})/.test(p), 10000, 'question notice prints after the busy turn');
    jobId = /？ 后台委派 (bg-[0-9a-f]{8})/.exec(s.capture())![1]!;
    const settledBusy = s.capture();
    assert.ok(settledBusy.includes('PANEL-DRAFT-Q'), `the draft survives the turn end, pane:\n${settledBusy}`);

    // Fold: the header becomes a one-line live summary, task rows hide,
    // and the draft stays. Expand restores the rows.
    await clickAt(s, rowOf(settledBusy, '子代理 ·') + 1);
    await s.waitFor((p) => panelRows(p).length === 0 && p.includes('等待父答复'), 8000, 'folded panel keeps only the summary line');
    const folded = s.capture();
    assert.ok(folded.includes('等待父答复'), `the folded summary stays live, pane:\n${folded}`);
    assert.ok(folded.includes('PANEL-DRAFT-Q'), `the draft survives folding, pane:\n${folded}`);
    await clickAt(s, rowOf(folded, '子代理 ·') + 1);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('slot-1')), 8000, 'expanding restores the task rows');

    // Ctrl+O toggles tool output only: the panel rows stay untouched.
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已展开'), 5000, 'tool output expanded');
    assert.ok(panelRows(s.capture()).some((l) => l.includes('slot-1')), 'Ctrl+O must not change the panel');
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已收起'), 5000, 'tool output collapsed');

    // Answer the waiting child; it completes and the panel follows.
    // The draft above is still in the editor by design: clear it first.
    for (let i = 0; i < 20; i++) s.key('BSpace');
    await s.waitFor((p) => !p.includes('PANEL-DRAFT-Q'), 5000, 'draft cleared before the reply command');
    s.submit(`/delegate reply ${jobId} 1 PANEL_PARENT_ANSWER_Q`);
    await s.waitFor((p) => p.includes(`✓ 后台委派 ${jobId}`) && p.includes('PANEL_BG_CHILD_DONE_Q'), 20000, 'child completes after the parent answer');
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('slot-1') && l.includes('执行完成')), 8000, 'panel follows the background completion');
    const afterReply = s.capture();
    const answeredRow = panelRows(afterReply).find((l) => l.includes('slot-1')) ?? '';
    assert.ok(!answeredRow.includes('等待父答复') && !answeredRow.includes('问题 #1'), `the answered question must not linger on the task row: ${answeredRow}`);
    assert.ok(!panelRows(afterReply).some((l) => l.includes('等待父答复 #1')), `no stale waiting detail after the answer, pane:\n${afterReply}`);
    assert.ok(childCalls >= 2, 'child asked once and resumed once');

    // Narrow window: every visible pane row still fits the width.
    s.resize(40, 24);
    await sleep(800);
    const { visibleWidth } = await import('@earendil-works/pi-tui');
    const narrow = s.capture();
    for (const line of narrow.split('\n')) {
      const clean = line.replace(/\x1b\[[0-9;]*m/g, '');
      assert.ok(visibleWidth(clean) <= 40, `narrow row overflow: ${JSON.stringify(clean)}`);
    }
    assert.ok(narrow.includes('子代理 ·'), 'the panel survives the narrow window');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
    assert.equal(bgCalls, 2, 'background turn made its two parent requests');
    assert.equal(parentCalls, 1, 'busy turn made its single request');
  } finally {
    releaseChild();
    releaseParent();
    await s.stop();
  }
});

test('fullscreen panel: five same-name reviewer attempts stay distinguishable, newest detail shows its trailing conclusion, and paging reaches older history', { timeout: 120_000 }, async () => {
  let parentCalls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    const attempt = /PANEL_REVIEW_CHILD-(\d)/.exec(lastUser)?.[1];
    if (attempt) {
      // Long review body: evidence rows, then the trailing conclusion on
      // the last line, well beyond any capped summary.
      const lines = Array.from({ length: 20 }, (_, i) => `PANEL_EVIDENCE-${attempt}-${i}`);
      lines.push(`尾部结论-ATTEMPT-${attempt}`);
      return { text: lines.join('\n') };
    }
    if (lastUser.includes('PANEL_REVIEW_MAIN')) {
      parentCalls += 1;
      const n = /第(\d)轮/.exec(lastUser)?.[1] ?? '1';
      // Odd parent calls start the delegate; even ones are the reply after
      // its tool result (history-wide text checks would match earlier turns).
      if (parentCalls % 2 === 0) return { text: `PANEL_REVIEW_TURN_DONE-${n}` };
      return { toolCall: { name: 'delegate', arguments: JSON.stringify({ tasks: [`PANEL_REVIEW_CHILD-${n} 检查问题${n}`] }) } };
    }
    unexpected += 1;
    return { text: 'PANEL_UNEXPECTED_Q' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  const shot = (name: string) => writeFileSync(join(tmpdir(), name), s.capture());
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    for (let n = 1; n <= 5; n++) {
      s.submit(`PANEL_REVIEW_MAIN 第${n}轮`);
      await s.waitFor((p) => p.includes(`PANEL_REVIEW_TURN_DONE-${n}`), 20000, `review turn ${n} settles`);
    }
    // The long transcript has scrolled far past earlier attempts; the
    // panel must still show the newest attempt with its purpose and turn.
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('第5轮') && l.includes('检查问题5')), 10000, 'newest attempt row visible');
    const pane5 = s.capture();
    shot('myos-0292-panel-5attempts.txt');
    const rows5 = panelRows(pane5);
    assert.ok(rows5.some((l) => l.includes('第5轮')), `attempts 1-5 keep turn identity: ${rows5.join(' | ')}`);
    assert.ok(rows5[0]?.includes('第5轮'), `newest attempt sorts first: ${rows5.join(' | ')}`);
    assert.ok(rows5.some((l) => l.includes('执行完成')));
    // Expand the newest attempt: the trailing conclusion of its long
    // result must be viewable in the dock detail.
    const headerAt = rowOf(pane5, '子代理 ·');
    await clickAt(s, headerAt + 2);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('结果（21 行）')), 8000, 'detail reports the full line count');
    // Page the detail down until the trailing conclusion is in view:
    // the full detail is preserved, never truncated to a head/tail excerpt.
    for (let i = 0; i < 30 && !panelRows(s.capture()).some((l) => l.includes('尾部结论-ATTEMPT-5')); i++) {
      const cur = s.capture();
      const down = panelRows(cur).findIndex((l) => l.includes('↓ 下'));
      assert.ok(down >= 0, `detail pager offered: ${panelRows(cur).join(' | ')}`);
      await clickAt(s, rowOf(cur, '子代理 ·') + 2 + down);
    }
    assert.ok(panelRows(s.capture()).some((l) => l.includes('尾部结论-ATTEMPT-5')), 'newest detail shows the trailing conclusion');
    shot('myos-0292-panel-attempt5-detail.txt');
    // Collapse the detail, then page to the older attempt: with five
    // attempts over a four-row page, attempt 1 is on the next page.
    const detailPane = s.capture();
    const detailHeaderAt = rowOf(detailPane, '子代理 ·');
    await clickAt(s, detailHeaderAt + 2);
    await s.waitFor((p) => !panelRows(p).some((l) => l.includes('尾部结论-ATTEMPT-5')), 8000, 'detail collapsed');
    const collapsedPane = s.capture();
    const pagerAt = panelRows(collapsedPane).findIndex((l) => l.includes('后一页'));
    assert.ok(pagerAt >= 0, `pager offered for older history, pane:\n${collapsedPane}`);
    await clickAt(s, rowOf(collapsedPane, '子代理 ·') + 2 + pagerAt);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('第1轮')), 8000, 'paging reaches the first attempt');
    shot('myos-0292-panel-paged.txt');
    assert.ok(panelRows(s.capture()).some((l) => l.includes('检查问题1')), 'the first attempt purpose is reachable');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
    assert.equal(parentCalls, 10, 'five turns, two parent requests each');
  } finally {
    await s.stop();
  }
});

test('fullscreen panel: five identical reviewer calls in one turn stay distinguishable with stable attempts, navigable details, and no full result persisted', { timeout: 180_000 }, async () => {
  let parentCalls = 0;
  let childCalls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    if (lastUser === 'PANEL_SAME_REVIEW_TASK') {
      childCalls += 1;
      const n = childCalls;
      if (n === 4) return { text: '' };
      if (n === 3 || n === 2) {
        // 33-line report: unique middle evidence on line 20, beyond any
        // capped progress summary; trailing BLOCK conclusion on line 33.
        // Attempt 2 lives on the second list page, attempt 3 on the first.
        const lines = Array.from({ length: 33 }, (_, i) => (i === 19 ? `PANEL_MIDDLE_MARKER_${n}` : `PANEL_EVID${n}-${String(i + 1).padStart(2, '0')}`));
        lines[32] = `结论-BLOCK-${n}`;
        return { text: lines.join('\n') };
      }
      if (n === 5) {
        // One long single line: the PASS verdict sits past any 240-char
        // cap and past one wrapped screen row.
        return { text: `${'PANEL_LONG5-'.repeat(25)}VERDICT-PASS-5` };
      }
      return { text: `PANEL_REVIEW_OK-${n} BLOCK` };
    }
    if (lastUser.includes('PANEL_SAME_TURN_MAIN')) {
      parentCalls += 1;
      if (parentCalls <= 5) {
        return { toolCall: { name: 'delegate', arguments: JSON.stringify({ tasks: ['PANEL_SAME_REVIEW_TASK'], role: 'reviewer' }) } };
      }
      return { text: 'PANEL_SAME_TURN_DONE_Q' };
    }
    unexpected += 1;
    return { text: 'PANEL_UNEXPECTED_Q' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  const shot = (name: string) => writeFileSync(join(tmpdir(), name), s.capture());
  const taskRowAt = (pane: string, attempt: string) => panelRows(pane).findIndex((l) => l.includes(attempt));
  const clickRow = async (pane: string, rowInPanel: number) => {
    await clickAt(s, rowOf(pane, '子代理 ·') + 2 + rowInPanel);
  };
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('PANEL_SAME_TURN_MAIN 同轮评审');
    await s.waitFor((p) => p.includes('PANEL_SAME_TURN_DONE_Q'), 60000, 'single turn with five delegate calls settles');
    assert.equal(parentCalls, 6, 'five delegate calls plus the final answer in one user turn');
    assert.equal(childCalls, 5, 'five child runs in the same turn');
    await s.waitFor((p) => panelRows(p).filter((l) => l.includes('PANEL_SAME_REVIEW_TASK')).length >= 3, 10000, 'panel lists the identical attempts');
    const pane = s.capture();
    shot('myos-0292-panel-sameturn.txt');
    const rows = panelRows(pane);
    assert.ok(rows.some((l) => l.includes('第5次') && l.includes('/reviewer')), `newest attempt labeled: ${rows.join(' | ')}`);
    assert.ok(rows[0]?.includes('第5次'), `newest attempt first: ${rows.join(' | ')}`);
    assert.ok(rows.some((l) => l.includes('第3次')), `page one carries attempts 5-3 with ordinals: ${rows.join(' | ')}`);
    // Persisted boundary: every task.progress event on disk must be the
    // capped copy (no full result, text at most 240 chars).
    const eventFiles: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (full.endsWith('.jsonl')) eventFiles.push(full);
      }
    };
    walk(s.proj);
    walk(s.home);
    let progressEvents = 0;
    for (const file of eventFiles) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.includes('task.progress')) continue;
        const ev = JSON.parse(line);
        if (ev.type !== 'task.progress') continue;
        progressEvents += 1;
        const payload = ev.payload as Record<string, unknown>;
        assert.ok(!('result' in payload), `task.progress must not persist the full result: ${file}`);
        if (typeof payload.text === 'string') {
          assert.ok(payload.text.length <= 240, `persisted text stays capped: ${payload.text.length}`);
          assert.ok(!payload.text.includes('PANEL_MIDDLE_MARKER_3'), 'middle marker beyond the cap stays out of the log');
          assert.ok(!payload.text.includes('VERDICT-PASS-5'), 'long-line tail stays out of the log');
        }
      }
    }
    assert.ok(progressEvents >= 5, `task.progress events were found on disk: ${progressEvents}`);
    shot('myos-0292-panel-sameturn-persisted.txt');
    // Navigate every attempt: expand each in turn via its visible row
    // (paging to the older page for attempts 1-2), verifying its detail.
    const expectDetail = async (attempt: string, marker: string) => {
      let p = s.capture();
      let at = taskRowAt(p, attempt);
      if (at < 0) {
        const pager = panelRows(p).findIndex((l) => l.includes('后一页'));
        assert.ok(pager >= 0, `pager offered to reach ${attempt}`);
        await clickRow(p, pager);
        p = s.capture();
        at = taskRowAt(p, attempt);
      }
      assert.ok(at >= 0, `row for ${attempt} reachable: ${panelRows(p).join(' | ')}`);
      await clickRow(p, at);
      // Page the detail down until the marker appears (middle lines and
      // wrapped tails are reached only by paging, never dropped).
      for (let i = 0; i < 40 && !panelRows(s.capture()).some((l) => l.includes(marker)); i++) {
        const cur = s.capture();
        const down = panelRows(cur).findIndex((l) => l.includes('↓ 下'));
        assert.ok(down >= 0, `detail pager offered while paging ${attempt}: ${panelRows(cur).join(' | ')}`);
        await clickRow(cur, down);
      }
      assert.ok(panelRows(s.capture()).some((l) => l.includes(marker)), `detail of ${attempt} shows ${marker}`);
      if (attempt === '第3次') shot('myos-0292-panel-sameturn-middle.txt');
      // Collapse again to restore the plain list.
      const p2 = s.capture();
      await clickRow(p2, taskRowAt(p2, attempt));
      await s.waitFor((q) => !panelRows(q).some((l) => l.includes(marker)), 8000, `detail of ${attempt} collapses`);
    };
    // The long line wraps by display width, so its tail marker is split
    // across wrapped rows: match the part that fits on one row.
    await expectDetail('第5次', 'PASS-5');
    shot('myos-0292-panel-sameturn-attempt5.txt');
    // Positive middle-line hit: the unique middle marker of the 33-line
    // report must appear in the detail before collapsing.
    await expectDetail('第3次', 'PANEL_MIDDLE_MARKER_3');
    await expectDetail('第4次', '回答为空');
    await expectDetail('第2次', 'PANEL_MIDDLE_MARKER_2');
    await expectDetail('第1次', 'PANEL_REVIEW_OK-1');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    await s.stop();
  }
});

test('fullscreen panel: middle list page long report owns the detail view and returns to the same offset', { timeout: 180_000 }, async () => {
  let parentCalls = 0;
  let childCalls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    const n = /第(\d)轮/.exec(lastUser)?.[1];
    if (lastUser.includes('PANEL_NINE_CHILD')) {
      childCalls += 1;
      const lines = Array.from({ length: 33 }, (_, i) => (i === 19 ? `PANEL_NINE_MID-${childCalls}` : `PANEL_NINE-${childCalls}-${String(i + 1).padStart(2, '0')}`));
      return { text: lines.join('\n') };
    }
    if (lastUser.includes('PANEL_NINE_MAIN') && n) {
      parentCalls += 1;
      if (parentCalls % 2 === 1) return { toolCall: { name: 'delegate', arguments: JSON.stringify({ tasks: ['PANEL_NINE_CHILD 评审'] }) } };
      return { text: `PANEL_NINE_TURN_DONE-${n}` };
    }
    unexpected += 1;
    return { text: 'PANEL_UNEXPECTED_Q' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    for (let n = 1; n <= 9; n++) {
      s.submit(`PANEL_NINE_MAIN 第${n}轮`);
      await s.waitFor((p) => p.includes(`PANEL_NINE_TURN_DONE-${n}`), 20000, `turn ${n} settles`);
    }
    // Page one holds attempts 9-7; page down to the middle page.
    let pane = s.capture();
    const pager = panelRows(pane).findIndex((l) => l.includes('后一页'));
    assert.ok(pager >= 0, `list pager offered: ${panelRows(pane).join(' | ')}`);
    await clickAt(s, rowOf(pane, '子代理 ·') + 2 + pager);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('第6轮')), 8000, 'middle page shows attempts 6-4');
    pane = s.capture();
    // Expand the middle page's first attempt (6): detail mode hides the
    // list pager and other tasks, and pages the whole report.
    const at6 = panelRows(pane).findIndex((l) => l.includes('第6轮'));
    await clickAt(s, rowOf(pane, '子代理 ·') + 2 + at6);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('结果（33 行）')), 8000, 'detail mode opened from the middle page');
    const detail = s.capture();
    assert.ok(!panelRows(detail).some((l) => l.includes('后一页') || l.includes('前一页')), `list pager hidden in detail mode: ${panelRows(detail).join(' | ')}`);
    assert.ok(detail.includes('第6轮'), 'selected task keeps its row');
    for (let i = 0; i < 40 && !panelRows(s.capture()).some((l) => l.includes('PANEL_NINE_MID-6')); i++) {
      const cur = s.capture();
      const down = panelRows(cur).findIndex((l) => l.includes('↓ 下'));
      assert.ok(down >= 0, `detail down offered: ${panelRows(cur).join(' | ')}`);
      await clickAt(s, rowOf(cur, '子代理 ·') + 2 + down);
    }
    assert.ok(panelRows(s.capture()).some((l) => l.includes('PANEL_NINE_MID-6')), 'middle marker reached on the middle page');
    writeFileSync(join(tmpdir(), 'myos-0292-panel-nine-middle.txt'), s.capture());
    for (let i = 0; i < 40 && !panelRows(s.capture()).some((l) => l.includes('PANEL_NINE-6-33')); i++) {
      const cur = s.capture();
      const down = panelRows(cur).findIndex((l) => l.includes('↓ 下'));
      assert.ok(down >= 0);
      await clickAt(s, rowOf(cur, '子代理 ·') + 2 + down);
    }
    assert.ok(panelRows(s.capture()).some((l) => l.includes('PANEL_NINE-6-33')), 'last line reached on the middle page');
    // Collapse returns to the same middle list page (offset preserved).
    pane = s.capture();
    await clickAt(s, rowOf(pane, '子代理 ·') + 2);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('第6轮') && l.includes('PANEL_NINE_CHILD')), 8000, 'returned to the middle list page');
    const back = s.capture();
    assert.ok(panelRows(back).some((l) => l.includes('第5轮')), `middle page tasks back: ${panelRows(back).join(' | ')}`);
    assert.ok(!panelRows(back).some((l) => l.includes('第9轮')), 'the return keeps the middle offset, not page one');
    writeFileSync(join(tmpdir(), 'myos-0292-panel-nine-back.txt'), back);
    assert.equal(parentCalls, 18, 'nine turns, two parent requests each');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    await s.stop();
  }
});

test('fullscreen panel: single 33-line report pages to the last line and back through rendered navigation', { timeout: 120_000 }, async () => {
  let parentCalls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    if (lastUser === 'PANEL_SINGLE_CHILD_TASK') {
      const lines = Array.from({ length: 33 }, (_, i) => (i === 19 ? 'PANEL_SINGLE_MIDDLE' : `PANEL_SINGLE-${String(i + 1).padStart(2, '0')}`));
      lines[32] = 'PANEL_SINGLE_LAST';
      return { text: lines.join('\n') };
    }
    if (lastUser.includes('PANEL_SINGLE_MAIN')) {
      parentCalls += 1;
      if (parentCalls === 1) return { toolCall: { name: 'delegate', arguments: JSON.stringify({ tasks: ['PANEL_SINGLE_CHILD_TASK'] }) } };
      return { text: 'PANEL_SINGLE_DONE_Q' };
    }
    unexpected += 1;
    return { text: 'PANEL_UNEXPECTED_Q' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('PANEL_SINGLE_MAIN 长报告');
    await s.waitFor((p) => p.includes('PANEL_SINGLE_DONE_Q'), 20000, 'single delegate turn settles');
    const pane = s.capture();
    await clickAt(s, rowOf(pane, '子代理 ·') + 2);
    await s.waitFor((p) => panelRows(p).some((l) => l.includes('结果（33 行）')), 8000, 'detail opened with full line count');
    // Follow the rendered down entry to the middle line, then the last.
    for (let i = 0; i < 40 && !panelRows(s.capture()).some((l) => l.includes('PANEL_SINGLE_MIDDLE')); i++) {
      const cur = s.capture();
      const down = panelRows(cur).findIndex((l) => l.includes('↓ 下'));
      assert.ok(down >= 0, `down entry offered: ${panelRows(cur).join(' | ')}`);
      await clickAt(s, rowOf(cur, '子代理 ·') + 2 + down);
    }
    assert.ok(panelRows(s.capture()).some((l) => l.includes('PANEL_SINGLE_MIDDLE')), 'middle line reached by real navigation');
    writeFileSync(join(tmpdir(), 'myos-0292-panel-single-middle.txt'), s.capture());
    for (let i = 0; i < 40 && !panelRows(s.capture()).some((l) => l.includes('PANEL_SINGLE_LAST')); i++) {
      const cur = s.capture();
      const down = panelRows(cur).findIndex((l) => l.includes('↓ 下'));
      assert.ok(down >= 0, `down entry offered toward the last line: ${panelRows(cur).join(' | ')}`);
      await clickAt(s, rowOf(cur, '子代理 ·') + 2 + down);
    }
    assert.ok(panelRows(s.capture()).some((l) => l.includes('PANEL_SINGLE_LAST')), 'last line reached by real navigation');
    writeFileSync(join(tmpdir(), 'myos-0292-panel-single-last.txt'), s.capture());
    // Up entry returns toward the top.
    const cur = s.capture();
    const upAt = panelRows(cur).findIndex((l) => l.includes('↑ 上'));
    assert.ok(upAt >= 0, 'up entry offered after scrolling');
    const beforeUp = panelRows(cur).join('\n');
    await clickAt(s, rowOf(cur, '子代理 ·') + 2 + upAt);
    await s.waitFor((p) => panelRows(p).join('\n') !== beforeUp, 8000, 'paging up changes the view');
    assert.notEqual(panelRows(s.capture()).join('\n'), beforeUp);
    assert.ok(panelRows(s.capture()).some((l) => l.includes('PANEL_SINGLE-')), 'paging up shows earlier lines');
    assert.equal(parentCalls, 2, 'delegate call plus the final answer');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    await s.stop();
  }
});

test('fullscreen panel: Ctrl-C interrupts the foreground task and /exit leaves cleanly', { timeout: 90_000 }, async () => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let childCalls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    if (lastUser.includes('PANEL_INTERRUPT_CHILD')) {
      childCalls += 1;
      await childGate;
      return { text: 'PANEL_SHOULD_NOT_APPEAR_Q' };
    }
    if (lastUser.includes('PANEL_INTERRUPT_MAIN')) {
      return { toolCall: { name: 'delegate', arguments: JSON.stringify({ tasks: ['PANEL_INTERRUPT_CHILD 中断验证'] }) } };
    }
    unexpected += 1;
    return { text: 'PANEL_UNEXPECTED_Q' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.retainPaneOnExit();
    s.submit('PANEL_INTERRUPT_MAIN 中断验证');
    await until(() => childCalls === 1, 10000, 'child request started');
    await s.waitFor((p) => p.includes('slot-1') && p.includes('运行中'), 10000, 'panel shows the running child');
    s.key('C-c');
    await s.waitFor((p) => p.includes('已中断'), 10000, 'panel shows the interrupted child');
    const interrupted = s.capture();
    const row = interrupted.split('\n').find((l) => l.includes('slot-1')) ?? '';
    assert.ok(row.includes('已中断'), `the interrupted task stays in the panel: ${row}`);
    assert.ok(!interrupted.includes('PANEL_SHOULD_NOT_APPEAR_Q'), 'the gated child answer never lands');
    s.key('C-c');
    await s.waitFor(() => s.exitedCleanly(), 5000, 'idle Ctrl-C exits with status 0');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    releaseChild();
    await s.stop();
  }
});
