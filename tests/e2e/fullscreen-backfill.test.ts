/**
 * Real fullscreen (tmux alt screen) purpose-stage scenario.
 *
 * Why this file exists: the plain REPL tests and the helper unit tests
 * cannot answer whether a fast tool's late transcript-rescan backfill
 * pushes the final answer off the visible pane in the real TUI, nor
 * whether tool activity is grouped by the model's public purpose
 * sentence instead of by tool name. In the product, fast tools (read)
 * finish between live-watch commits, so the watch misses them and the
 * post-turn rescan emits their calls/results only after the final
 * answer has already streamed. This test drives that exact shape
 * through the real CLI in tmux: four tool rounds (read and bash
 * under one purpose, bash again under a new purpose, then a read
 * with no purpose at all), then a delayed final answer, judged only
 * on the visible pane (capture-pane, never scrollback). The pane is
 * also captured while the final answer is still delayed, so a
 * purpose that only appeared in the end-of-turn backfill cannot
 * pass for live progress.
 *
 * It is deliberately separate from cases.test.ts: the T01-T09 coverage
 * gate freezes that nine-case list, and this scenario must not widen it.
 * Run directly with:
 *   node --test tests/e2e/fullscreen-backfill.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MyosSession, scriptedUpstream } from './driver.ts';

const TARGET = process.env.MYOS_E2E_TARGET ?? process.cwd();
const READY = (p: string) => p.includes('会话已就绪');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Twelve lines per file: enough raw output that flushing it into the
// 24-row pane would push the final answer off screen, short enough
// that every line stays a single visible row at 80 cols.
const fileBody = (head: string, tag: string): string =>
  [head, ...Array.from({ length: 11 }, (_, i) => `${tag}-filler-${String(i + 1).padStart(2, '0')}`)].join('\n') + '\n';

const P1 = '核对三份配置文件的来源';
const P2 = '再核对最后一处来源';
const P3 = '复查第三份文件的结论';

test('fullscreen purpose stages: same-purpose tools merge, purpose change splits, missing purpose degrades, late backfill keeps the final answer on screen', async () => {
  const up = await scriptedUpstream([
    // Purpose A: read, then bash under the same sentence: one stage.
    { delayFirstByteMs: 200, text: `【目的】${P1}`, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) } },
    { delayFirstByteMs: 200, text: `【目的】${P1}`, toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'echo BASH-OK-729' }) } },
    // Purpose B: bash again (the same tool as the previous call),
    // but the changed sentence starts a separate stage; it fails so
    // the failure stays visible on the collapsed line.
    { delayFirstByteMs: 200, text: `【目的】${P2}`, toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'exit 1' }) } },
    // No purpose sentence: never guess one; the stage names the tool.
    { delayFirstByteMs: 200, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'B.txt' }) } },
    // The final answer is delayed so the tool stages can be captured
    // live, before it exists. It also carries a purpose line and split
    // marker chunks: neither may ever render as answer text. The chunk
    // sizes end the first chunks right after 'FINAL-START-729\n' and
    // two marker characters, so the marker arrives in pieces. A 400ms
    // inter-chunk gap (over 300ms) keeps the mid-stream window open
    // long enough to capture the whole pane while FINAL-END is absent.
    { delayFirstByteMs: 2500, text: 'FINAL-START-729\n【目的】假装是目的\nFINAL-END-729', chunkSizes: [16, 2], chunkDelayMs: 400 },
  ]);
  const s = new MyosSession({
    target: TARGET,
    upstream: up,
    files: {
      'A.txt': fileBody('ALPHA-729-HEAD', 'alpha'),
      'B.txt': fileBody('BETA-729-HEAD', 'beta'),
    },
  });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');

    s.submit('请读三份文件并总结');
    // Live capture: all four stages must already be visible while the
    // final answer is still delayed (its first byte is 2.5s after the
    // last tool round). This is the user-visible progress check: a
    // purpose that only shows up in the post-turn rescan fails here.
    const neutralStage = (p: string) => p.split('\n').some((l) => /^\s*[◐◓◑◒✓…] read\s*$/.test(l));
    await s.waitFor((p) => p.includes(P1) && p.includes(P2) && neutralStage(p), 20000, 'all tool stages visible live, before the final answer');
    const live = s.capture();
    assert.ok(!live.includes('FINAL-START-729') && !live.includes('FINAL-END-729'), `live capture must predate the final answer, pane:\n${live}`);
    assert.ok(!live.includes('【目的】') && !live.includes('假装是目的'), `no marker may appear live, pane:\n${live}`);
    assert.ok(!live.includes('A.txt') && !live.includes('B.txt'), `live folded lines must name no path, pane:\n${live}`);
    const liveP1 = live.split('\n').filter((l) => l.includes(P1));
    const liveP2 = live.split('\n').filter((l) => l.includes(P2));
    assert.equal(liveP1.length, 1, `live: same-purpose tools merge into one line, pane:\n${live}`);
    assert.equal(liveP2.length, 1, `live: changed purpose splits into its own line, pane:\n${live}`);
    assert.ok(!/⏺ (read|bash)\b/.test(live), `live folded lines must name no tool, pane:\n${live}`);
    // The actual first request must carry the purpose rule, and
    // staging must not add requests: 4 tool rounds + 1 final.
    assert.ok(JSON.stringify(up.requests[0]!.messages).includes('工具轮公开目的'), 'the first model request must carry the public-purpose rule');
    // Mid-stream full-pane check: while FINAL-START is visible but
    // FINAL-END has not arrived, the marker may not appear at all.
    // This must run before the settle wait: once FINAL-END exists the
    // mid-stream state is gone.
    await s.waitFor((p) => p.includes('FINAL-START-729') && !p.includes('FINAL-END-729'), 10000, 'final answer mid-stream', 30);
    const midStream = s.capture();
    assert.ok(!midStream.includes('【目'), `no marker fragment may appear mid-stream, pane:\n${midStream}`);
    assert.ok(!midStream.includes('假装是目的'), `no purpose text may appear mid-stream, pane:\n${midStream}`);
    // The run note (r-... ok) is appended only after the post-turn
    // transcript rescan has run, so waiting for it (not just the first
    // streamed final line) proves the late backfill has settled.
    await s.waitFor((p) => p.includes('FINAL-END-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'settled final answer after rescan');
    await sleep(300);

    // Collapsed: one grey-italic purpose sentence per stage. The two
    // same-purpose rounds (read + bash) merge into one line naming
    // neither tool; the same tool under a new purpose splits into its
    // own line; the purposeless read names its real tool with one
    // small marker. No statistics and no raw file line are flushed,
    // and the complete final answer sits immediately after the tool block.
    const collapsed = s.capture();
    const p1Lines = collapsed.split('\n').filter((l) => l.includes(P1));
    assert.equal(p1Lines.length, 1, `same-purpose tools must merge into one purpose line, pane:\n${collapsed}`);
    assert.ok(!p1Lines[0]!.includes('read') && !p1Lines[0]!.includes('bash'), `purpose line must name no tool: ${p1Lines[0]}`);
    const p2Lines = collapsed.split('\n').filter((l) => l.includes(P2));
    assert.equal(p2Lines.length, 1, `purpose change must start a new stage even for the same tool, pane:\n${collapsed}`);
    assert.match(p2Lines[0]!, /failed/, `the failure stays visible on the collapsed purpose line: ${p2Lines[0]}`);
    const fallback = collapsed.split('\n').find((l) => l.includes('✓') && /\bread\b/.test(l) && !l.includes('⏺'));
    assert.ok(fallback, `purposeless read must keep a clickable tool-named stage line, pane:\n${collapsed}`);
    assert.ok(!collapsed.split('\n').some((l) => l.trim() === '✓'), `no bare check line may pass for the purposeless stage, pane:\n${collapsed}`);
    assert.ok(!fallback.includes(P1) && !fallback.includes(P2), `no purpose may be guessed for the purposeless round: ${fallback}`);
    assert.ok(!collapsed.includes('A.txt') && !collapsed.includes('B.txt'), 'collapsed groups must name no path');
    assert.ok(!collapsed.includes('【目的】') && !collapsed.includes('假装是目的'), 'a purpose line inside the final answer must never render');
    for (const line of [p1Lines[0]!, p2Lines[0]!, fallback]) {
      assert.ok(!/lines|bytes|×\d|等 \d+ 个/.test(line), `collapsed line must carry no statistics (those live in Ctrl+O): ${line}`);
    }
    for (const marker of ['ALPHA-729-HEAD', 'BETA-729-HEAD', 'BASH-OK-729']) {
      assert.ok(!collapsed.includes(marker), `collapsed view must not flush raw output (${marker})`);
    }
    for (const line of ['FINAL-START-729', 'FINAL-END-729']) {
      assert.ok(collapsed.includes(line), `final answer must be complete in the visible pane, missing ${line}`);
    }
    assert.ok(
      collapsed.indexOf(P1) < collapsed.indexOf('FINAL-START-729'),
      'the final answer must sit after the tool block, not before it',
    );
    // The recorded requests prove the calls really ran, in order, and
    // that staging added none: four tool rounds + one final request.
    assert.equal(up.requests.length, 5, 'four tool rounds + one final request, no extra request for purposes');
    const reqText = (i: number) => JSON.stringify(up.requests[i]!.messages);
    assert.ok(!reqText(0).includes('ALPHA-729-HEAD'));
    assert.ok(reqText(1).includes('ALPHA-729-HEAD'));
    assert.ok(reqText(2).includes('BASH-OK-729'));
    assert.ok(/exit|code 1/i.test(reqText(3)), 'the failed bash result feeds the next request');
    assert.ok(reqText(4).includes('BETA-729-HEAD'), 'final request must carry the last read result');

    // Ctrl+O: every call expands under its stage, with its own result,
    // in call order. The expanded block is taller than the pane, so page
    // from the bottom to the top and rebuild the transcript order from
    // the visible pages (first appearance wins; pages overlap).
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已展开'), 5000, 'expanded hint');
    const pages = [s.capture()];
    for (let i = 0; i < 16; i++) {
      s.key('PageUp');
      await sleep(350);
      const pane = s.capture();
      const prev = pages[pages.length - 1]!;
      pages.push(pane);
      if (pane === prev) break; // stuck at the very top
    }
    const seen = new Set<string>();
    const order: string[] = [];
    for (const page of [...pages].reverse()) {
      for (const raw of page.split('\n')) {
        const line = raw.replace(/[│┃]\s*$/, '').trimEnd();
        if (!line.trim() || seen.has(line)) continue;
        seen.add(line);
        order.push(line);
      }
    }
    const headers = order.filter((l) => l.includes('⏺ read') || l.includes('⏺ bash'));
    assert.equal(headers.length, 4, `expanded view must show all four calls, order:\n${order.join('\n')}`);
    // The call id and statistics sit on the metadata line under each
    // header, never on the header itself (the header carries the action).
    const metaLines = order.filter((l) => /id=\S+.*\(\d+ lines, \d+ bytes\)/.test(l));
    assert.equal(metaLines.length, 4, `each expanded call keeps its own metadata line, order:\n${order.join('\n')}`);
    const ids = metaLines.map((l) => /id=(\S+)/.exec(l)?.[1]);
    assert.equal(new Set(ids).size, 4, `each expanded call keeps its own id: ${ids.join(',')}`);
    // Result statistics live here, in the expanded view, never folded.
    for (const h of metaLines) {
      assert.match(h, /\(.*lines, \d+ bytes\)/, `expanded metadata must carry its own statistics: ${h}`);
    }
    assert.ok(headers[2]!.includes('failed'), `the failed call stays marked in the expanded view: ${headers[2]}`);
    const at = (tok: string, after = -1) => order.findIndex((l, i) => i > after && l.includes(tok));
    const h = headers.map((line) => order.indexOf(line));
    const a = at('ALPHA-729-HEAD', h[0]!);
    const b = at('BASH-OK-729', h[1]!);
    const c = at('BETA-729-HEAD', h[3]!);
    const f = at('FINAL-START-729');
    assert.ok(
      h[0]! < a && a < h[1]! && h[1]! < b && b < h[2]! && h[2]! < h[3]! && h[3]! < c && c < f,
      `each result must follow its own call header, in call order, before the final answer (headers ${h.join(',')}, markers ${a},${b},${c}, final ${f})`,
    );
    const p1At = at(P1);
    const p2At = at(P2);
    assert.ok(p1At >= 0 && p1At < h[0]!, 'expanded stage one is headed by its purpose');
    assert.ok(p2At > h[1]! && p2At < h[2]!, 'expanded stage two is headed by its new purpose');

    // Back at the bottom, collapsing again restores the same visible
    // state: purpose lines, no raw output, complete final answer.
    for (let i = 0; i < 12; i++) {
      s.key('PageDown');
      await sleep(300);
    }
    await s.waitFor((p) => p.includes('工具输出已展开') && p.includes('FINAL-END-729'), 5000, 'back at the bottom');
    s.key('C-o');
    await s.waitFor(
      (p) => p.includes('工具输出已收起') && p.includes('FINAL-END-729') && !p.includes('ALPHA-729-HEAD'),
      5000,
      'collapsed again at the bottom',
    );
    const recollapsed = s.capture();
    assert.ok(recollapsed.includes(P1) && recollapsed.includes(P2), 're-collapsed view restores the purpose lines');
    for (const marker of ['ALPHA-729-HEAD', 'BETA-729-HEAD', 'BASH-OK-729']) {
      assert.ok(!recollapsed.includes(marker), `re-collapsed view must hide raw output (${marker})`);
    }
    for (const line of ['FINAL-START-729', 'FINAL-END-729']) {
      assert.ok(recollapsed.includes(line), `final answer fully visible after re-collapse, missing ${line}`);
    }

    // -c resume: the restored transcript replays the final answer text
    // (tool rounds and purpose lines stay out of history) and issues no
    // new request.
    s.restart(['-c']);
    await s.waitFor((p) => p.includes('请读三份文件并总结') && p.includes('FINAL-END-729'), 20000, 'restored transcript after -c');
    await sleep(500);
    const resumed = s.capture();
    for (const line of ['FINAL-START-729', 'FINAL-END-729']) {
      assert.ok(resumed.includes(line), `resumed transcript must replay the final answer, missing ${line}`);
    }
    for (const marker of ['ALPHA-729-HEAD', 'BETA-729-HEAD', 'BASH-OK-729', '【目的】', '假装是目的', P1, P2]) {
      assert.ok(!resumed.includes(marker), `resumed transcript must never replay raw tool output or purpose lines (${marker})`);
    }
    assert.equal(up.requests.length, 5, 'resuming must not issue a new request');

    // Plain restart is a fresh session (only -c resumes): no restored
    // answer, no raw output, still no new request.
    s.restart();
    await s.waitFor((p) => READY(p) && !p.includes('FINAL-END-729'), 20000, 'fresh session after plain restart');
    await sleep(500);
    const fresh = s.capture();
    assert.ok(!fresh.includes('FINAL-START-729') && !fresh.includes('ALPHA-729-HEAD'), 'plain restart must start fresh, not resume');
    assert.equal(up.requests.length, 5, 'plain restart must not issue a new request');
  } finally {
    await s.stop();
  }
});

test('fullscreen stage titles toggle by click, stay spaced from the answer, and show live status', async () => {
  // Three tool rounds under three purposes, then a delayed final answer.
  // Live: only the newest stage is executing (animated marker), the two
  // superseded stages are awaiting backfill (never done, never spinning).
  // Settled: results pair into done/failed, exactly one blank line sits
  // between the last stage and the answer while stages stay compact.
  // Then SGR left clicks (the same bytes a terminal sends) toggle each
  // stage independently, a page scroll keeps clicks on target, an
  // editor draft survives, and Ctrl+O still resets every stage at once.
  const up = await scriptedUpstream([
    { delayFirstByteMs: 200, text: `【目的】${P1}`, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) } },
    { delayFirstByteMs: 200, text: `【目的】${P2}`, toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'exit 1' }) } },
    { delayFirstByteMs: 200, text: `【目的】${P3}`, toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'sleep 3; cat B.txt' }) } },
    { delayFirstByteMs: 4500, text: 'CLICK-FINAL-START-729\nCLICK-FINAL-END-729' },
  ]);
  const s = new MyosSession({
    target: TARGET,
    upstream: up,
    files: {
      'A.txt': fileBody('CLICK-ALPHA-HEAD', 'alpha'),
      'B.txt': fileBody('CLICK-BETA-HEAD', 'beta'),
    },
  });
  const rowOf = (pane: string, needle: string) => pane.split('\n').findIndex((l) => l.includes(needle));
  // SGR left press+release at 1-based pane coordinates, exactly as a
  // terminal reports a click to the app's mouse tracking.
  // Press and release are spaced so each arrives as its own input
  // event: coalesced into one chunk the pair would be dropped as an
  // unparsed mouse sequence and the click would silently not happen.
  // Clicks are also spaced past the 500 ms double-click window: inside
  // it, a second press at the same word selects that word instead of
  // dispatching a toggle click, so it would test selection, not clicking.
  const clickAt = async (row1: number, col1 = 6) => {
    await sleep(600);
    s.send(`\u001b[<0;${col1};${row1}M`);
    await sleep(90);
    s.send(`\u001b[<0;${col1};${row1}m`);
  };
  const clickTitle = async (pane: string, needle: string) => {
    const row = rowOf(pane, needle);
    assert.ok(row >= 0, `title must be visible before clicking: ${needle}, pane:\n${pane}`);
    await clickAt(row + 1);
  };
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');

    s.submit('请读两份文件');
    await s.waitFor((p) => p.includes(P3) && /[◐◓◑◒]/.test(p.split('\n').find((l) => l.includes(P3)) ?? ''), 20000, 'third stage executing live');
    const live = s.capture();
    const liveLines = live.split('\n');
    const p1Live = liveLines.find((l) => l.includes(P1));
    const p2Live = liveLines.find((l) => l.includes(P2));
    const p3Live = liveLines.find((l) => l.includes(P3));
    assert.ok(p1Live && p2Live && p3Live, `all three stages visible live, pane:\n${live}`);
    assert.match(p1Live, /✓/, `first stage result must settle live before the third starts: ${p1Live}`);
    assert.ok(!p1Live.includes('已完成'), `completed stage uses a compact marker, not a verbose word: ${p1Live}`);
    assert.match(p2Live, /failed/, `the failing stage must be marked failed live: ${p2Live}`);
    assert.ok(!p1Live.includes('执行中') && !p2Live.includes('执行中'), `old stages must not spin alongside the current one, pane:\n${live}`);
    assert.match(p3Live, /[◐◓◑◒]/, `the executing stage carries an animated marker: ${p3Live}`);
    assert.ok(!p3Live.includes('执行中'), `the executing stage uses only its compact marker: ${p3Live}`);
    const stageSpinners = liveLines.filter((l) => [P1, P2, P3].some((p) => l.includes(p)) && /[◐◓◑◒]/.test(l));
    assert.equal(stageSpinners.length, 1, `exactly one stage executes at a time, pane:\n${live}`);
    assert.ok(!live.includes('CLICK-FINAL-START-729'), 'live capture must predate the final answer');
    // The marker actually rotates while the stage runs. Poll instead of
    // sampling once: a capture can race the one-second tick and read the
    // same frame twice without the marker having stalled.
    const frameBefore = /[◐◓◑◒]/.exec(p3Live)?.[0];
    assert.ok(frameBefore, `the executing stage carries a frame: ${p3Live}`);
    await s.waitFor(
      (p) => {
        const frame = /[◐◓◑◒]/.exec(p.split('\n').find((l) => l.includes(P3)) ?? '')?.[0];
        return frame !== undefined && frame !== frameBefore;
      },
      4000,
      'executing marker rotates over time',
    );
    for (const line of [p1Live, p2Live, p3Live]) {
      assert.ok(!/(read|bash)\b/.test(line), `live titles name no tool: ${line}`);
      assert.ok(!/A\.txt|B\.txt/.test(line), `live titles name no path: ${line}`);
    }

    await s.waitFor((p) => p.includes('CLICK-FINAL-END-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'settled final answer');
    await sleep(300);
    const settled = s.capture();
    const lines = settled.split('\n');
    const i1 = lines.findIndex((l) => l.includes(P1));
    const i2 = lines.findIndex((l) => l.includes(P2));
    const i3 = lines.findIndex((l) => l.includes(P3));
    const iF = lines.findIndex((l) => l.includes('CLICK-FINAL-START-729'));
    assert.ok(i1 >= 0 && i1 < i2 && i2 < i3, `all three stages stay in order: ${i1},${i2},${i3}, pane:\n${settled}`);
    assert.ok(lines.slice(i1, i3 + 1).every((l, idx) => idx === 0 || l.trim() !== ''), `stages and their visible failure details stay compact without blank lines: ${i1},${i2},${i3}, pane:\n${settled}`);
    assert.ok(iF === i3 + 2 && lines[i3 + 1]!.trim() === '', `exactly one blank line separates the progress group from the answer: ${i3},${iF}, pane:\n${settled}`);
    assert.match(lines[i1]!, /✓/, `first stage done after its result pairs: ${lines[i1]}`);
    assert.ok(!lines[i1]!.includes('已完成'), `completed stage uses a compact marker: ${lines[i1]}`);
    assert.match(lines[i2]!, /failed/, `the failed stage stays marked: ${lines[i2]}`);
    assert.match(lines[i3]!, /✓/, `third stage done after its result pairs: ${lines[i3]}`);
    assert.ok(!settled.includes('执行中') && !settled.includes('结果待回填') && !settled.includes('已完成'), `no verbose live status or orphan completed line may survive the turn, pane:\n${settled}`);
    assert.ok(!settled.includes('CLICK-ALPHA-HEAD') && !settled.includes('CLICK-BETA-HEAD'), 'collapsed stages flush no raw output');
    assert.equal(up.requests.length, 4, 'three tool rounds + one final request, no extra request');

    // A draft in the editor must survive every click below.
    s.send('草稿-729');
    await s.waitFor((p) => p.includes('草稿-729'), 5000, 'draft typed into the editor');

    // Click the first stage: its completed call shows its header only by
    // default; clicking the call itself expands the full raw output.
    await clickTitle(s.capture(), P1);
    await s.waitFor((p) => p.includes('A.txt') && !p.includes('CLICK-ALPHA-HEAD'), 8000, 'first stage expanded by click with call header only');
    let pane = s.capture();
    assert.ok(pane.includes(P1), `the expanded stage keeps its title visible, pane:\n${pane}`);
    const expandedStageLine = pane.split('\n').find((l) => l.includes(P1));
    const expandedCallLine = pane.split('\n').find((l) => l.includes('⏺') && l.includes('A.txt'));
    assert.ok(expandedStageLine && !expandedStageLine.includes('✓'), `an expanded stage title carries no check of its own: ${expandedStageLine}`);
    assert.ok(expandedCallLine && expandedCallLine.includes('✓'), `the expanded call header carries the one check: ${expandedCallLine}`);
    assert.ok(!pane.includes('alpha-filler-11') && !pane.includes('CLICK-ALPHA-HEAD'), `a completed call is collapsed by default, pane:\n${pane}`);
    assert.ok(!pane.includes('CLICK-BETA-HEAD'), `clicking one stage must not expand another, pane:\n${pane}`);
    assert.ok(pane.includes('草稿-729'), `the editor draft survives the click, pane:\n${pane}`);

    // Click the call header: only this call expands to full parameters/output.
    await clickTitle(s.capture(), 'A.txt');
    await s.waitFor((p) => p.includes('CLICK-ALPHA-HEAD'), 8000, 'first call expanded by click');
    pane = s.capture();
    assert.ok(pane.includes(P1) && pane.includes('A.txt'), `expanded call keeps its stage title and parameters, pane:\n${pane}`);
    assert.ok(!pane.includes('CLICK-BETA-HEAD'), `expanding one call must not expand another, pane:\n${pane}`);
    assert.ok(/\(\d+ lines, \d+ bytes\)/.test(pane), `expanded call keeps result statistics, pane:\n${pane}`);
    assert.ok(pane.includes('草稿-729'), `the editor draft survives the call click, pane:\n${pane}`);

    // Click the call header again: it collapses back to its header only
    // while the stage stays expanded.
    await clickTitle(s.capture(), 'A.txt');
    await s.waitFor((p) => !p.includes('CLICK-ALPHA-HEAD') && !p.includes('alpha-filler-11') && p.includes('A.txt'), 8000, 'first call collapsed by second click');
    pane = s.capture();
    assert.ok(pane.includes(P1) && pane.includes('A.txt'), `stage stays expanded while its call collapses, pane:\n${pane}`);

    // Click the stage title again: the whole stage collapses, draft survives.
    await clickTitle(s.capture(), P1);
    await s.waitFor((p) => !p.includes('A.txt') && p.includes(P1), 8000, 'first stage collapsed by second click');
    pane = s.capture();
    const collapsedStageLine = pane.split('\n').find((l) => l.includes(P1));
    assert.ok(collapsedStageLine && collapsedStageLine.includes('✓'), `collapsing restores the stage check: ${collapsedStageLine}`);
    assert.ok(pane.includes(P1) && pane.includes('草稿-729'), `title and draft survive the collapse, pane:\n${pane}`);

    // The second progress group toggles independently of the first.
    await clickTitle(s.capture(), P3);
    await s.waitFor((p) => p.includes('B.txt') && !p.includes('CLICK-BETA-HEAD'), 8000, 'third stage expanded by click');
    pane = s.capture();
    assert.ok(!pane.includes('CLICK-ALPHA-HEAD'), `the first stage stays collapsed while the third expands, pane:\n${pane}`);
    assert.ok(!pane.includes('beta-filler-11'), `the completed third call starts collapsed without output preview, pane:\n${pane}`);
    await clickTitle(s.capture(), 'B.txt');
    await s.waitFor((p) => p.includes('CLICK-BETA-HEAD'), 8000, 'third call expanded by click');
    pane = s.capture();
    assert.ok(!pane.includes('CLICK-ALPHA-HEAD'), `expanding the third call must not expand the first, pane:\n${pane}`);
    await clickTitle(s.capture(), P3);
    await s.waitFor((p) => !p.includes('B.txt') && !p.includes('CLICK-BETA-HEAD'), 8000, 'third stage collapsed by click');
    pane = s.capture();
    assert.ok(pane.includes(P3), `the third stage title stays visible, pane:\n${pane}`);

    // Ctrl+O resets every stage at once: all expand, titles stay. The
    // expanded transcript now overflows the pane, so scrolling is real.
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已展开'), 5000, 'globally expanded hint');
    // Sweep from the bottom to the top: every stage's raw output must
    // appear on some page, each under its own persistent title.
    const sweepUp = async (): Promise<string[]> => {
      const pages = [s.capture()];
      for (let i = 0; i < 12; i++) {
        s.key('PageUp');
        await sleep(300);
        const page = s.capture();
        if (page === pages[pages.length - 1]) break;
        pages.push(page);
      }
      return pages;
    };
    const toBottom = async () => {
      for (let i = 0; i < 12; i++) { s.key('PageDown'); await sleep(150); }
      await s.waitFor((p) => p.includes('CLICK-FINAL-END-729'), 5000, 'back at the bottom');
    };
    await toBottom();
    const allExpanded = (await sweepUp()).join('\n');
    assert.ok(allExpanded.includes('CLICK-ALPHA-HEAD') && allExpanded.includes('CLICK-BETA-HEAD'), `Ctrl+O must expand every stage, pages:\n${allExpanded}`);
    assert.ok(allExpanded.includes(P1) && allExpanded.includes(P3), 'titles stay visible while globally expanded');

    // Scrolled click: at the bottom of the overflowing transcript the
    // third stage's title sits near the top of the viewport, i.e. at a
    // large scroll offset. Clicking it there must collapse that stage
    // (dispatch follows the offset), while the first stays expanded.
    await toBottom();
    // One page up from the bottom: the third stage's title and details
    // are in view, still at a large scroll offset.
    s.key('PageUp');
    await sleep(300);
    const bottomPane = s.capture();
    assert.ok(bottomPane.includes('CLICK-BETA-HEAD'), `third stage details visible one page above the bottom, pane:\n${bottomPane}`);
    await clickTitle(bottomPane, P3);
    // The click's re-render lands asynchronously: wait for the collapsed
    // state before sweeping, so the sweep never races the toggle.
    await s.waitFor((p) => !p.includes('CLICK-BETA-HEAD'), 5000, 'third stage collapsed by the scrolled click');
    const afterScrollClick = (await sweepUp()).join('\n');
    assert.ok(!afterScrollClick.includes('CLICK-BETA-HEAD'), `the scrolled click must collapse the third stage everywhere, pages:\n${afterScrollClick}`);
    assert.ok(afterScrollClick.includes('CLICK-ALPHA-HEAD'), `the first stage stays expanded after the scrolled click, pages:\n${afterScrollClick}`);
    assert.ok(afterScrollClick.includes(P1) && afterScrollClick.includes(P3), 'both titles stay visible after the scrolled click');
    // Restore the global state for the collapse check below.
    await toBottom();
    // And collapses every stage at once again.
    for (let i = 0; i < 10; i++) { s.key('PageDown'); await sleep(150); }
    await s.waitFor((p) => p.includes('CLICK-FINAL-END-729'), 5000, 'back at the bottom again');
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已收起') && p.includes('CLICK-FINAL-END-729'), 5000, 'globally collapsed hint');
    pane = s.capture();
    assert.ok(pane.includes(P1) && pane.includes(P3), `global collapse restores the titles, pane:\n${pane}`);
    assert.ok(!pane.includes('CLICK-ALPHA-HEAD') && !pane.includes('CLICK-BETA-HEAD'), `global collapse hides the raw output, pane:\n${pane}`);
    assert.ok(pane.includes('草稿-729'), `the draft survives the global toggles, pane:\n${pane}`);
    assert.equal(up.requests.length, 4, 'clicks and toggles must never issue a request');
  } finally {
    await s.stop();
  }
});

test('fullscreen overlong purpose and long-wait stall name the tool but no path', async () => {
  // Regression: a purpose line that outgrows the limit after its valid
  // first chunk streamed must not leave a stale tool-list fragment on
  // screen (the full response carries no compliant purpose, so the
  // stage names its tool), and a wait that outlives the stall
  // threshold must keep the wait duration and the interrupt key while
  // the stall line itself names no tool and no path.
  // First chunk: 19 chars, a valid purpose fragment. Second chunk:
  // continuation of the same line, pushing the whole line past 60.
  const up = await scriptedUpstream([
    {
      delayFirstByteMs: 200,
      text: '【目的】read 正在读取 A.txt、B.txt、C.txt，加上后续文字把整行推到超过六十个字符的上限之外并追加说明以达到最终长度要求',
      chunkSizes: [19],
      chunkDelayMs: 250,
      toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) },
    },
    { delayFirstByteMs: 2500, text: 'OVERLONG-DONE-729' },
    // Second turn: a purposeless tool, then an 8s wait so the stall
    // line (>5s idle) appears while the turn is still running.
    { delayFirstByteMs: 200, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) } },
    { delayFirstByteMs: 8000, text: 'WAIT-DONE-729' },
  ]);
  const s = new MyosSession({
    target: TARGET,
    upstream: up,
    files: { 'A.txt': fileBody('OVERLONG-HEAD-729', 'over') },
  });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');

    s.submit('请读一下文件确认内容');
    await s.waitFor((p) => /^\s*[◐◓◑◒✓…] read\s*$/m.test(p), 20000, 'tool-named stage line for the overlong round');
    const live = s.capture();
    assert.ok(!live.includes('正在读取'), `the stale fragment must not appear, pane:\n${live}`);
    assert.ok(!live.includes('A.txt') && !live.includes('B.txt'), `no path may appear, pane:\n${live}`);
    assert.ok(!live.includes('【目的】') && !live.includes('read 正在读取'), `the full overlong line must not appear, pane:\n${live}`);
    assert.ok(!/⏺ read\b/.test(live) && live.split('\n').some((l) => /[◐◓◑◒✓…] read\s*$/.test(l)), `the stage names the tool without a call header or path, pane:\n${live}`);
    await s.waitFor((p) => p.includes('OVERLONG-DONE-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'settled final answer after rescan');
    const done1 = s.capture();
    assert.ok(!done1.includes('正在读取') && !done1.includes('A.txt'), `collapsed state must stay clean, pane:\n${done1}`);
    assert.ok(done1.split('\n').some((l) => l.includes('✓') && /\bread\b/.test(l)), `collapsed overlong stage names the tool, pane:\n${done1}`);

    s.submit('再确认一遍');
    await s.waitFor((p) => p.includes('无新进度'), 25000, 'stall line after a long wait');
    const stalled = s.capture();
    assert.ok(stalled.includes('Ctrl-C'), `the interrupt key stays during a long wait, pane:\n${stalled}`);
    assert.ok(/\d+s/.test(stalled), `the wait duration stays during a long wait, pane:\n${stalled}`);
    assert.ok(stalled.includes('处理中…'), `visible progress is retained, pane:\n${stalled}`);
    const stallLine = stalled.split('\n').find((l) => l.includes('无新进度')) ?? '';
    assert.ok(!stallLine.includes('read') && !stallLine.includes('A.txt'), `the stall line itself names no tool and no path: ${stallLine}`);
    await s.waitFor((p) => p.includes('WAIT-DONE-729'), 20000, 'final answer after the long wait');
    const done2 = s.capture();
    assert.ok(done2.includes('WAIT-DONE-729') && !done2.includes('OVERLONG-HEAD-729'), `the second answer lands without raw output, pane:\n${done2}`);
    assert.equal(up.requests.length, 4, 'two tool rounds + two final answers, no extra request');
  } finally {
    await s.stop();
  }
});

// 130 source-like lines per file: each file is about 4.6 KB, so ten
// reads expand to roughly 50 KB of output. Lines stay on one visible
// row at 80 cols, keeping the transcript sweep exact.
const tenFileBody = (tag: string): string =>
  Array.from({ length: 130 }, (_, i) => `const value${String(i).padStart(3, '0')} = ${i}; // TEN-${tag}-${String(i + 1).padStart(3, '0')}`).join('\n') + '\n';

test('fullscreen fast tool round public progress shows once before the tool', async () => {
  // One fast tool round: public progress plus purpose in a single
  // response (default 20ms chunk spacing, whole text in one chunk), so
  // the round ends before the throttled partial commit can fire. The
  // committed public sentence must still appear exactly once, before
  // the tool stage, and must not repeat after the transcript rescan.
  const PROGRESS = '已确认前两份配置一致。';
  const PURPOSE = '核对第三份配置';
  const up = await scriptedUpstream([
    { delayFirstByteMs: 150, text: `${PROGRESS}\n【目的】${PURPOSE}`, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) } },
    { delayFirstByteMs: 2500, text: 'FAST-FINAL-729' },
  ]);
  const s = new MyosSession({
    target: TARGET,
    upstream: up,
    files: { 'A.txt': fileBody('FAST-ALPHA-HEAD', 'alpha') },
  });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('请读文件并总结');
    await s.waitFor((p) => p.includes(PROGRESS) && p.includes(PURPOSE), 20000, 'fast progress visible live, before the final answer');
    const live = s.capture();
    assert.equal(live.split('\n').filter((l) => l.includes(PROGRESS)).length, 1, `progress shows exactly once live, pane:\n${live}`);
    assert.ok(live.indexOf(PROGRESS) < live.indexOf(PURPOSE), `progress must sit before the tool stage, pane:\n${live}`);
    assert.ok(!live.includes('FAST-FINAL-729'), 'live capture must predate the final answer');
    assert.ok(!live.includes('【目的】') && !live.includes('FAST-ALPHA-HEAD'), `live view must hide the marker and raw output, pane:\n${live}`);
    await s.waitFor((p) => p.includes('FAST-FINAL-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'settled final answer after rescan');
    await sleep(300);
    const settled = s.capture();
    assert.equal(settled.split('\n').filter((l) => l.includes(PROGRESS)).length, 1, `progress must not repeat after the rescan, pane:\n${settled}`);
    assert.equal(settled.split('\n').filter((l) => l.includes(PURPOSE)).length, 1, `purpose shows exactly once, pane:\n${settled}`);
    assert.ok(settled.indexOf(PROGRESS) < settled.indexOf(PURPOSE), `progress stays before the tool stage, pane:\n${settled}`);
    assert.ok(settled.indexOf(PURPOSE) < settled.indexOf('FAST-FINAL-729'), 'the final answer follows the tool stage');
    assert.equal(up.requests.length, 2, 'one tool round + one final request, no extra request');
  } finally {
    await s.stop();
  }
});

test('fullscreen fast purposeless round: late progress backfill rebinds the marker and shows only the action', async () => {
  // One fast purposeless tool round whose public progress arrives
  // with the committed round (no purpose marker). Whether the live
  // watch or the transcript rescan delivers the progress, the stage
  // marker must ride that progress line in action-only form: the
  // recap prefix never shows, there is no bare check line, and the
  // final answer stays verbatim.
  const PROGRESS = '已收到目标，正在定位文件。';
  const ACTION = '定位文件';
  const up = await scriptedUpstream([
    { delayFirstByteMs: 150, text: PROGRESS, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) } },
    { delayFirstByteMs: 2500, text: 'FAST-PURPOSELESS-FINAL-729' },
  ]);
  const s = new MyosSession({
    target: TARGET,
    upstream: up,
    files: { 'A.txt': fileBody('FAST-PURPOSELESS-HEAD', 'alpha') },
  });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('请总结文件');
    await s.waitFor((p) => p.includes(ACTION), 20000, 'action-only progress visible live, before the final answer');
    const live = s.capture();
    assert.ok(!live.includes('FAST-PURPOSELESS-FINAL-729'), 'live capture must predate the final answer');
    assert.ok(!live.includes('已收到目标'), `the recap prefix is not shown live, pane:\n${live}`);
    assert.ok(!live.split('\n').some((l) => l.trim() === '✓'), `no bare check line live, pane:\n${live}`);
    await s.waitFor((p) => p.includes('FAST-PURPOSELESS-FINAL-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'settled final answer after rescan');
    await sleep(300);
    const settled = s.capture();
    const actionLine = settled.split('\n').find((l) => l.includes(ACTION) && !l.includes('▸'));
    assert.ok(actionLine && actionLine.includes('✓'), `the marker rides the action-only progress line: ${actionLine}`);
    assert.ok(!settled.includes('已收到目标'), `the recap prefix is not shown after the rescan, pane:\n${settled}`);
    assert.ok(!settled.split('\n').some((l) => l.trim() === '✓'), `no bare check line after the rescan, pane:\n${settled}`);
    assert.ok(settled.includes('FAST-PURPOSELESS-FINAL-729'), `the final answer stays verbatim, pane:\n${settled}`);
    assert.ok(settled.indexOf(ACTION) < settled.indexOf('FAST-PURPOSELESS-FINAL-729'), 'progress stays before the final answer');
    assert.equal(up.requests.length, 2, 'one tool round + one final request, no extra request');
  } finally {
    await s.stop();
  }
});

test('fullscreen: separate tool rounds can share a progress suffix', async () => {
  const up = await scriptedUpstream([
    ...['第一份', '第二份'].map(label => ({
      text: label + '配置一致。\n【目的】检查' + label, chunkSizes: [3], chunkDelayMs: 350,
      toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) },
    })),
    { text: 'SUFFIX-FINAL-729' },
  ]);
  const s = new MyosSession({ target: TARGET, upstream: up, files: { 'A.txt': 'example' } });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'ready');
    s.submit('请核对两份配置');
    await s.waitFor(p => /r-[0-9a-f]+ ok/.test(p), 20000, 'finished both checks');
    const pane = s.capture();
    let previous = -1;
    for (const text of ['第一份配置一致。', '检查第一份', '第二份配置一致。', '检查第二份', 'SUFFIX-FINAL-729']) {
      assert.equal(pane.split(text).length, 2, pane);
      assert.ok(pane.indexOf(text) > previous, pane);
      previous = pane.indexOf(text);
    }
    assert.equal(up.requests.length, 3);
  } finally {
    await s.stop();
  }
});

test('fullscreen public progress timing: fully and partially streamed sentences each show once, whole, before the tool', async () => {
  // The fast round above never streamed. These two timings did:
  // a 350ms chunk gap (over the partial commit throttle) lets the
  // whole sentence commit before the tool slot, and a 6-char chunk
  // size lets only a prefix commit. The committed sentence must
  // still read whole on one line, exactly once, before the tool
  // stage, after the rescan, with the final answer intact. The
  // English variant cuts exactly on a word space, so a trimmed
  // suffix would join the two words.
  const variants = [
    { label: 'fully streamed', progress: '已确认前两份配置一致。', purpose: '核对第三份配置', chunkSizes: undefined as number[] | undefined },
    { label: 'partially streamed', progress: '已确认前两份配置一致。', purpose: '核对第三份配置', chunkSizes: [6] },
    { label: 'partially streamed at a word space', progress: 'Confirmed the first two configs match.', purpose: 'Check the third config', chunkSizes: ['Confirmed the first'.length] },
  ];
  for (const v of variants) {
    const up = await scriptedUpstream([
      { delayFirstByteMs: 150, text: `${v.progress}\n【目的】${v.purpose}`, chunkSizes: v.chunkSizes, chunkDelayMs: 350, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) } },
      { delayFirstByteMs: 2500, text: 'TIMING-FINAL-729' },
    ]);
    const s = new MyosSession({
      target: TARGET,
      upstream: up,
      files: { 'A.txt': fileBody('TIMING-ALPHA-HEAD', 'alpha') },
    });
    try {
      s.start();
      await s.waitFor(READY, 20000, `MYOS ready screen (${v.label})`);
      s.submit('请读文件并总结');
      await s.waitFor((p) => p.includes(v.progress) && p.includes(v.purpose), 20000, `progress visible live (${v.label})`);
      await s.waitFor((p) => p.includes('TIMING-FINAL-729') && /r-[0-9a-f]+ ok/.test(p), 20000, `settled final answer (${v.label})`);
      await sleep(300);
      const settled = s.capture();
      const lines = settled.split('\n');
      assert.equal(settled.split(v.progress).length - 1, 1, `progress appears exactly once (${v.label}), pane:\n${settled}`);
      assert.equal(lines.filter((l) => l.includes(v.progress)).length, 1, `progress reads whole on one line, never split (${v.label}), pane:\n${settled}`);
      assert.equal(lines.filter((l) => l.includes(v.purpose)).length, 1, `purpose shows exactly once (${v.label}), pane:\n${settled}`);
      assert.ok(settled.indexOf(v.progress) < settled.indexOf(v.purpose), `progress sits before the tool stage (${v.label}), pane:\n${settled}`);
      assert.ok(settled.indexOf(v.purpose) < settled.indexOf('TIMING-FINAL-729'), `the final answer follows the tool stage (${v.label}), pane:\n${settled}`);
      assert.ok(!settled.includes('【目的】') && !settled.includes('TIMING-ALPHA-HEAD'), `no marker or raw output (${v.label}), pane:\n${settled}`);
      assert.equal(up.requests.length, 2, `one tool round + one final request, no extra request (${v.label})`);
    } finally {
      await s.stop();
    }
  }
});

const TEN_P1 = '批量核对五份源码文件';
const TEN_P2 = '核对失败命令的结论';
const TEN_P3 = '核对剩余四份源码文件';

test('fullscreen ten calls (about 50 KB expanded) partition, highlight and recover in light and dark', async () => {
  // Ten tool rounds plus the final answer: five reads under one
  // purpose, one failing bash under a new purpose, four reads under a
  // third purpose. Both appearances must keep the same layout and
  // request count while carrying distinct styling.
  const seenBg: string[] = [];
  for (const appearance of ['light', 'dark'] as const) {
    const scripts = [
      ...Array.from({ length: 5 }, (_, i) => ({ delayFirstByteMs: 150, text: `【目的】${TEN_P1}`, toolCall: { name: 'read', arguments: JSON.stringify({ path: `ten${i}.ts` }) } })),
      { delayFirstByteMs: 150, text: `【目的】${TEN_P2}`, toolCall: { name: 'bash', arguments: JSON.stringify({ command: 'exit 1' }) } },
      ...Array.from({ length: 4 }, (_, i) => ({ delayFirstByteMs: 150, text: `【目的】${TEN_P3}`, toolCall: { name: 'read', arguments: JSON.stringify({ path: `ten${5 + i}.ts` }) } })),
      { delayFirstByteMs: 2500, text: 'TEN-FINAL-START-729\nTEN-FINAL-END-729' },
    ];
    const up = await scriptedUpstream(scripts);
    const s = new MyosSession({
      target: TARGET,
      upstream: up,
      cols: 80,
      rows: 40,
      env: { MYOS_THEME: appearance },
      files: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`ten${i}.ts`, tenFileBody(`c${String(i).padStart(2, '0')}`)])),
    });
    try {
      s.start();
      await s.waitFor(READY, 20000, `MYOS ready screen (${appearance})`);
      s.submit('请读十份源码文件');
      await s.waitFor((p) => p.includes(TEN_P1) && p.includes(TEN_P3), 30000, `all three stages visible live (${appearance})`);
      await s.waitFor((p) => p.includes('TEN-FINAL-END-729') && /r-[0-9a-f]+ ok/.test(p), 30000, `settled final answer (${appearance})`);
      await sleep(300);
      const collapsed = s.capture();
      for (const purpose of [TEN_P1, TEN_P2, TEN_P3]) {
        assert.equal(collapsed.split('\n').filter((l) => l.includes(purpose)).length, 1, `each purpose merges into one line (${appearance}): ${purpose}, pane:\n${collapsed}`);
      }
      assert.ok(!collapsed.includes('TEN-c00-001') && !collapsed.includes('TEN-c08-001'), `collapsed view flushes no source output (${appearance}), pane:\n${collapsed}`);
      assert.ok(!collapsed.includes('ten0.ts') && !collapsed.includes('ten9.ts'), `collapsed titles name no path (${appearance})`);
      assert.ok(!/⏺ (read|bash)\b/.test(collapsed), `collapsed titles name no tool (${appearance})`);
      const lines = collapsed.split('\n');
      const stageLines = lines.map((l, i) => ({ l, i })).filter(({ l }) => [TEN_P1, TEN_P2, TEN_P3].some((p) => l.includes(p)));
      const lastStage = stageLines[stageLines.length - 1]!;
      const finalAt = lines.findIndex((l) => l.includes('TEN-FINAL-START-729'));
      assert.ok(finalAt === lastStage.i + 2 && lines[lastStage.i + 1]!.trim() === '', `one blank line separates the stages from the answer (${appearance})`);
      assert.ok(collapsed.includes('TEN-FINAL-START-729') && collapsed.includes('TEN-FINAL-END-729'), `final answer complete (${appearance})`);
      const failedStage = collapsed.split('\n').find((l) => l.includes(TEN_P2));
      assert.ok(failedStage?.includes('failed'), `the failing stage stays marked (${appearance}): ${failedStage}`);
      assert.equal(up.requests.length, 11, `ten tool rounds + one final request, no extra request (${appearance})`);
      // Styling survives a real terminal without full-row red/green blocks:
      // compact status markers stay foreground-styled and the stage rows
      // never paint a status background.
      const collapsedAnsi = s.captureAnsi();
      // Representative styling samples for eye comparison: one ANSI
      // capture per appearance, kept in the temp dir for the reviewer.
      writeFileSync(join(tmpdir(), `myos-ten-${appearance}.collapsed.ansi.txt`), collapsedAnsi);
      for (const statusBg of ['48;2;45;68;55', '48;2;68;44;44', '48;2;230;243;233', '48;2;253;237;237']) {
        assert.ok(!collapsedAnsi.includes(statusBg), `the collapsed view paints no status block background (${appearance}): ${statusBg}`);
      }
      const purposeLineAnsi = collapsedAnsi.split('\n').find((l) => l.includes(TEN_P1)) ?? '';
      assert.ok(purposeLineAnsi.includes('\x1b['), `the stage line keeps foreground styling (${appearance})`);
      seenBg.push(purposeLineAnsi);

      s.key('C-o');
      await s.waitFor((p) => p.includes('工具输出已展开'), 5000, `expanded hint (${appearance})`);
      const pages = [s.capture()];
      for (let i = 0; i < 80; i++) {
        s.key('PageUp');
        await sleep(220);
        const pane = s.capture();
        if (pane === pages[pages.length - 1]) break;
        pages.push(pane);
      }
      const seen = new Set<string>();
      const order: string[] = [];
      for (const page of [...pages].reverse()) {
        for (const raw of page.split('\n')) {
          const line = raw.replace(/[│┃]\s*$/, '').trimEnd();
          if (!line.trim() || seen.has(line)) continue;
          seen.add(line);
          order.push(line);
        }
      }
      const headers = order.filter((l) => l.includes('⏺ read') || l.includes('⏺ bash'));
      assert.equal(headers.length, 10, `all ten calls expand (${appearance}), order:\n${order.join('\n')}`);
      assert.ok(headers.slice(0, 5).every((l) => l.includes('⏺ read')), 'the first five headers are reads');
      assert.ok(headers[5]!.includes('⏺ bash') && headers[5]!.includes('failed'), 'the failing call is marked in its header');
      assert.ok(headers.slice(6).every((l) => l.includes('⏺ read')), 'the last four headers are reads');
      const metas = order.filter((l) => /id=\S+.*\(\d+ lines, \d+ bytes\)/.test(l));
      assert.equal(metas.length, 10, `every call keeps its metadata line (${appearance})`);
      assert.equal(new Set(metas.map((l) => /id=(\S+)/.exec(l)?.[1])).size, 10, 'each metadata line keeps its own id');
      // Partitioning and order: every marker follows its own header
      // and precedes the next one, and the final answer follows all.
      const h = headers.map((l) => order.indexOf(l));
      const markerAt = (i: number, after: number) => order.findIndex((l, idx) => idx > after && l.includes(`TEN-c${String(i).padStart(2, '0')}-001`));
      // The third stage reads ten5.ts..ten8.ts (tags c05..c08).
      const fileIdx = [0, 1, 2, 3, 4, 5, 6, 7, 8];
      const headerIdx = [0, 1, 2, 3, 4, 6, 7, 8, 9];
      for (let k = 0; k < fileIdx.length; k++) {
        const file = fileIdx[k]!;
        const at = markerAt(file, h[headerIdx[k]!]!);
        const nextHeader = headerIdx[k]! === 9 ? order.length : h[headerIdx[k]! + 1]!;
        assert.ok(at > h[headerIdx[k]!]! && at < nextHeader, `result ${file} sits under its own call (${appearance})`);
      }
      assert.ok(markerAt(0, -1) < markerAt(8, -1), 'results stay in call order');
      assert.ok(order.findIndex((l) => l.includes('TEN-FINAL-START-729')) > markerAt(8, -1), 'the final answer follows all tool output');
      // Uniform indent: every result line shares one leading width,
      // including the first call, and headers sit one column in.
      const stripped = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, '');
      const markerLines = order.filter((l) => /TEN-c\d{2}-001/.test(stripped(l)));
      assert.equal(markerLines.length, 9, `all nine file outputs present (${appearance})`);
      const indents = new Set(markerLines.map((l) => /^ */.exec(stripped(l))?.[0].length));
      assert.equal(indents.size, 1, `result lines share one indent (${appearance}): ${[...indents].join(',')}`);
      const headerIndent = /^ */.exec(stripped(headers[0]!))?.[0].length ?? 0;
      const outputIndent = [...indents][0]!;
      assert.ok(outputIndent > headerIndent, `output indents under its header (${appearance})`);
      // Every one of the ten headers shares one indent, not just the first.
      const headerIndents = new Set(headers.map((l) => /^ */.exec(stripped(l))?.[0].length));
      assert.equal(headerIndents.size, 1, `all ten headers align (${appearance}): ${[...headerIndents].join(',')}`);

      // The expanded transcript is about 1.3k lines: a page moves a
      // viewport of rows, so returning to the bottom takes many pages.
      for (let i = 0; i < 45; i++) { s.key('PageDown'); await sleep(130); }
      await s.waitFor((p) => p.includes('TEN-FINAL-END-729'), 5000, `back at the bottom (${appearance})`);
      // The one-second tick must not visibly rebuild code: the bottom
      // pane is stable across a second apart (highlighting is cached).
      // ScrollView hides its temporary scrollbar after scrolling ends.
      // Compare complete ANSI frames only after that transition.
      await s.waitFor(p => p.includes('TEN-FINAL-END-729') && !/[│┃]$/m.test(p), 5000, `scrollbar hidden (${appearance})`);
      const ansiBefore = s.captureAnsi();
      await sleep(1100);
      const ansiAfter = s.captureAnsi();
      assert.equal(ansiAfter, ansiBefore, `the expanded pane stays stable across ticks (${appearance})`);
      const ansiPages = [ansiAfter];
      for (let i = 0; i < 60; i++) {
        s.key('PageUp');
        await sleep(130);
        const page = s.captureAnsi();
        if (page === ansiPages[ansiPages.length - 1]) break;
        ansiPages.push(page);
      }
      const ansiLines = ansiPages.join('\n').split('\n');
      const codeLine = ansiLines.find((l) => l.includes('TEN-c08-'));
      assert.ok(codeLine && codeLine.includes('\x1b[') && codeLine.includes('38;2;'), `read output carries syntax highlighting (${appearance}): ${codeLine}`);
      // Source highlighting is multicolour: distinct tokens carry
      // distinct foreground colours, not one flat foreground. The
      // colours are counted on the source lines themselves (the
      // lines carrying TEN-c08-): counting the whole page would
      // pass on title, metadata and status colours even if the
      // source had degraded to a single colour.
      const sourceLines = ansiLines.filter((l) => l.includes('TEN-c08-'));
      assert.ok(sourceLines.length > 0, `source lines must be present (${appearance})`);
      const codeColors = new Set([...sourceLines.join('\n').matchAll(/38;2;(\d+;\d+;\d+)/g)].map((m) => m[1]));
      assert.ok(codeColors.size >= 2, `source tokens must use multiple foreground colours (${appearance}): ${[...codeColors].join(',')}`);
      // Handover evidence: ANSI pages showing the first two call titles,
      // parameters and ids (one viewport each, ~130 lines apart), kept
      // alongside the bottom (last) page.
      const plainPage = (page: string) => page.replace(/\x1b\[[0-9;]*m/g, '');
      const firstTitle = plainPage(headers[0]!).trim();
      const secondTitle = plainPage(headers[1]!).trim();
      const firstCallPage = ansiPages.find((page) => plainPage(page).includes(firstTitle));
      const secondCallPage = ansiPages.find((page) => plainPage(page).includes(secondTitle));
      assert.ok(firstCallPage && secondCallPage, `ANSI pages must show the first two call titles (${appearance})`);
      const firstEvidence = [firstCallPage!, secondCallPage!].join('\n');
      assert.ok(plainPage(firstEvidence).includes(firstTitle) && plainPage(firstEvidence).includes(secondTitle));
      writeFileSync(join(tmpdir(), `myos-ten-${appearance}.first.ansi.txt`), firstEvidence);
      const metaLine = ansiLines.find((l) => /id=\S+.*lines/.test(l.replace(/\x1b\[[0-9;]*m/g, '')));
      assert.ok(metaLine && metaLine.includes('\x1b['), `metadata is styled (${appearance})`);
      const headerLine = ansiLines.find((l) => /⏺ (read|bash)/.test(l.replace(/\x1b\[[0-9;]*m/g, '')));
      assert.ok(headerLine && headerLine.includes('\x1b['), `the header is styled (${appearance})`);
      assert.ok(ansiAfter.includes('\x1b['), `expanded view keeps ANSI styling (${appearance})`);
      for (const statusBg of ['48;2;45;68;55', '48;2;68;44;44', '48;2;230;243;233', '48;2;253;237;237']) {
        assert.ok(!ansiAfter.includes(statusBg), `the expanded view paints no full-row status block (${appearance}): ${statusBg}`);
      }
      writeFileSync(join(tmpdir(), `myos-ten-${appearance}.expanded.ansi.txt`), ansiAfter);
      for (let i = 0; i < 45; i++) { s.key('PageDown'); await sleep(130); }
      await s.waitFor((p) => p.includes('TEN-FINAL-END-729'), 5000, `back at the bottom again (${appearance})`);
      assert.equal(up.requests.length, 11, `expansion issues no request (${appearance})`);

      // Collapsing again restores the purpose lines and the answer;
      // nothing is lost and no request is issued.
      s.key('C-o');
      await s.waitFor((p) => p.includes('工具输出已收起') && p.includes('TEN-FINAL-END-729') && !p.includes('TEN-c00-001'), 5000, `re-collapsed (${appearance})`);
      const recollapsed = s.capture();
      assert.ok(recollapsed.includes(TEN_P1) && recollapsed.includes(TEN_P3), 'titles survive re-collapse');
      assert.ok(recollapsed.includes('TEN-FINAL-START-729') && recollapsed.includes('TEN-FINAL-END-729'), 'answer survives re-collapse');
      assert.equal(up.requests.length, 11, `collapse issues no request (${appearance})`);

      // Pointer toggle still works on the collapsed stage titles.
      const rowOf = (pane: string, needle: string) => pane.split('\n').findIndex((l) => l.includes(needle));
      // Spaced past the 500 ms double-click window for the same
      // reason as the click helper above (word selection, not toggling).
      const clickAt = async (row1: number, col1 = 6) => {
        await sleep(600);
        s.send(`\u001b[<0;${col1};${row1}M`);
        await sleep(90);
        s.send(`\u001b[<0;${col1};${row1}m`);
      };
      const row = rowOf(s.capture(), TEN_P1);
      assert.ok(row >= 0, `the first stage title is visible before clicking (${appearance})`);
      await clickAt(row + 1);
      await s.waitFor((p) => p.includes('ten0.ts') && !p.includes('TEN-c00-001'), 8000, `clicked stage expanded with call header only (${appearance})`);
      let clicked = s.capture();
      assert.ok(clicked.includes(TEN_P1), 'the clicked stage keeps its title');
      assert.ok(!clicked.includes('TEN-c00-130'), 'completed calls stay collapsed without an output preview');
      // Expand one call: full raw output appears; collapsing it returns to
      // the header only and leaves the sibling call's state untouched.
      const callRow = rowOf(s.capture(), 'ten0.ts');
      assert.ok(callRow >= 0, `first call header visible (${appearance})`);
      await clickAt(callRow + 1);
      await s.waitFor((p) => p.includes('TEN-c00-001'), 8000, `clicked call expanded (${appearance})`);
      clicked = s.capture();
      assert.ok(clicked.includes(TEN_P1), 'the stage title stays visible while a call is expanded');
      const callRowAgain = rowOf(s.capture(), 'ten0.ts');
      await clickAt(callRowAgain + 1);
      await s.waitFor((p) => !p.includes('TEN-c00-001') && !p.includes('TEN-c00-130') && p.includes('ten0.ts'), 8000, `clicked call collapsed (${appearance})`);
      // The sibling call toggles on its own and does not expand the first.
      const siblingRow = rowOf(s.capture(), 'ten1.ts');
      assert.ok(siblingRow >= 0, `sibling call header visible (${appearance})`);
      await clickAt(siblingRow + 1);
      await s.waitFor((p) => p.includes('TEN-c01-001'), 8000, `sibling call expanded (${appearance})`);
      assert.ok(!s.capture().includes('TEN-c00-001'), 'toggling the sibling must not expand the first call');
      const siblingRowAgain = rowOf(s.capture(), 'ten1.ts');
      await clickAt(siblingRowAgain + 1);
      await s.waitFor((p) => !p.includes('TEN-c01-001') && !p.includes('TEN-c01-130') && p.includes('ten1.ts'), 8000, `sibling call collapsed (${appearance})`);
      const stageRow = rowOf(s.capture(), TEN_P1);
      await clickAt(stageRow + 1);
      await s.waitFor((p) => !p.includes('ten0.ts') && p.includes(TEN_P1), 8000, `clicked stage collapsed (${appearance})`);
      assert.equal(up.requests.length, 11, `clicks issue no request (${appearance})`);

      // The transcript still recovers the final answer after -c,
      // without replaying any tool output or purpose line.
      s.restart(['-c']);
      await s.waitFor((p) => p.includes('请读十份源码文件') && p.includes('TEN-FINAL-END-729'), 30000, `restored transcript (${appearance})`);
      const resumed = s.capture();
      assert.ok(!resumed.includes('TEN-c00-001') && !resumed.includes('【目的】') && !resumed.includes(TEN_P1), `history replays no tool output (${appearance})`);
      assert.equal(up.requests.length, 11, `resume issues no request (${appearance})`);
    } finally {
      await s.stop();
    }
  }
  assert.notEqual(seenBg[0], seenBg[1], `light and dark style the stage markers differently: ${seenBg.join(' vs ')}`);
});

test('fullscreen per-call toggles keep siblings collapsed and completed calls collapsed by default', async () => {
  const SHORT_P = '核对两份短文件';
  const up = await scriptedUpstream([
    { delayFirstByteMs: 200, text: `【目的】${SHORT_P}`, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'A.txt' }) } },
    { delayFirstByteMs: 200, text: `【目的】${SHORT_P}`, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'B.txt' }) } },
    { delayFirstByteMs: 1800, text: 'SHORT-TOGGLES-DONE-729' },
  ]);
  const s = new MyosSession({
    target: TARGET,
    upstream: up,
    cols: 80,
    rows: 40,
    files: {
      'A.txt': ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].join('\n') + '\n',
      'B.txt': ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'].join('\n') + '\n',
    },
  });
  const rowOf = (pane: string, needle: string) => pane.split('\n').findIndex((l) => l.includes(needle));
  // The submitted prompt echoes the same purpose substring, so the
  // user echo is excluded; a collapsed title carries a marker while
  // an expanded one is the bare purpose heading.
  const stageLinesOf = (pane: string) => pane.split('\n').filter((l) => l.includes(SHORT_P) && !l.includes('▸'));
  const stageRowOf = (pane: string) => pane.split('\n').findIndex((l) => l.includes(SHORT_P) && !l.includes('▸'));
  const clickRow = async (row: number, col = 6) => {
    await sleep(600);
    s.send(`\u001b[<0;${col};${row + 1}M`);
    await sleep(90);
    s.send(`\u001b[<0;${col};${row + 1}m`);
  };
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('请核对两份短文件');
    await s.waitFor((p) => p.includes('SHORT-TOGGLES-DONE-729') && /r-[0-9a-f]+ ok/.test(p), 20000, 'both calls settled');
    await sleep(300);
    let pane = s.capture();
    assert.equal(stageLinesOf(pane).length, 1, `same-purpose calls share one stage, pane:\n${pane}`);
    assert.ok(!pane.includes('A1') && !pane.includes('B1'), 'collapsed stage hides call output');
    await clickRow(stageRowOf(pane));
    await s.waitFor((p) => p.includes('A.txt') && p.includes('B.txt'), 8000, 'stage expands with both call headers');
    pane = s.capture();
    assert.ok(!pane.includes('A1') && !pane.includes('A6') && !pane.includes('B1') && !pane.includes('B6'), `completed calls stay collapsed without output previews, pane:\n${pane}`);
    // Expand A only: full A output appears, B stays collapsed.
    await clickRow(rowOf(s.capture(), 'A.txt'));
    await s.waitFor((p) => p.includes('A1') && p.includes('A2') && p.includes('A6'), 8000, 'call A expands to full output');
    pane = s.capture();
    assert.ok(pane.includes('B.txt'), 'sibling B keeps its header');
    assert.ok(!pane.includes('B1') && !pane.includes('B2') && !pane.includes('B6'), 'expanding A must not expand sibling B');
    // Expand B too: both stay expanded independently.
    await clickRow(rowOf(s.capture(), 'B.txt'));
    await s.waitFor((p) => p.includes('B1') && p.includes('B2') && p.includes('B6'), 8000, 'call B expands to full output');
    pane = s.capture();
    assert.ok(pane.includes('A1') && pane.includes('A2') && pane.includes('A6'), 'expanding B leaves A expanded');
    // Collapse A only: A returns to its header only, B stays expanded.
    await clickRow(rowOf(s.capture(), 'A.txt'));
    await s.waitFor((p) => !p.includes('A1') && !p.includes('A6') && p.includes('A.txt') && p.includes('B1'), 8000, 'call A collapses without collapsing B');
    // Collapse the stage: both call blocks hide, the title remains.
    await clickRow(stageRowOf(s.capture()));
    await s.waitFor((p) => !p.includes('A.txt') && !p.includes('B.txt') && p.includes(SHORT_P), 8000, 'stage collapses again');
    assert.equal(up.requests.length, 3, 'toggles issue no request');
  } finally {
    await s.stop();
  }
});

test('fullscreen Ctrl+Enter inserts a newline and only Enter submits', async () => {
  const up = await scriptedUpstream([{ text: 'MULTILINE-OK' }]);
  const s = new MyosSession({ target: TARGET, upstream: up });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'ready');
    s.send('FIRST729');
    s.send('\x1b[13;5u');
    s.send('SECOND729');
    await s.waitFor(p => /FIRST729 *\n +SECOND729/.test(p), 5000, 'two editor lines');
    assert.equal(up.requests.length, 0);
    s.key('Enter');
    await s.waitFor(p => p.includes('MULTILINE-OK'), 10000, 'answer');
    assert.equal(up.requests.length, 1);
    assert.equal((up.requests[0]!.body.messages as { content: string }[]).at(-1)?.content, 'FIRST729\nSECOND729');
  } finally { await s.stop(); }
});

test('fullscreen running bash previews four lines and settles before the answer', async () => {
  const command = 'seq 101 106; sleep 4; echo finished';
  const up = await scriptedUpstream([
    { text: '【目的】查看输出', toolCall: { name: 'bash', arguments: JSON.stringify({ command }) } },
    { delayFirstByteMs: 2500, text: 'LOGS-DONE' },
  ]);
  const s = new MyosSession({ target: TARGET, upstream: up });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'ready');
    s.submit('go');
    await s.waitFor(p => p.includes('查看输出'), 10000, 'live stage');
    await s.waitFor(p => /^ +106$/m.test(p), 4000, 'running stage keeps latest four lines visible without clicking');
    const live = s.capture();
    assert.ok(!live.includes('bash') && !live.includes(command), `the collapsed running stage names no tool or command, pane:\n${live}`);
    assert.deepEqual(live.split('\n').map(l => l.trim()).filter(l => /^10\d$/.test(l)), ['103', '104', '105', '106']);
    const row = s.capture().split('\n').findIndex(l => l.includes('查看输出')) + 1;
    s.send(`\u001b[<0;6;${row}M`);
    s.send(`\u001b[<0;6;${row}m`);
    await s.waitFor(p => p.includes(command) && /bash .*[◐◓◑◒]/.test(p) && /^ +106$/m.test(p), 4000, 'expanded running call keeps output');
    assert.equal(up.requests.length, 1);
    assert.deepEqual(s.capture().split('\n').map(l => l.trim()).filter(l => /^10\d$/.test(l)), ['103', '104', '105', '106']);
    const callRow = s.capture().split('\n').findIndex(l => l.includes('⏺ bash')) + 1;
    assert.ok(callRow > 0);
    s.send(`\u001b[<0;6;${callRow}M`);
    s.send(`\u001b[<0;6;${callRow}m`);
    await s.waitFor(p => /^ +101$/m.test(p), 2000, 'running details open');
    const detailRows = s.capture().split('\n').filter(l => /⏺ bash|id=|查看输出/.test(l));
    assert.equal(detailRows.join(' ').match(/[◐◓◑◒]/g)?.length, 1, detailRows.join('\n'));
    // Space the two clicks apart so the terminal treats them as distinct clicks.
    await sleep(600);
    const openRow = s.capture().split('\n').findIndex(l => l.includes('⏺ bash')) + 1;
    assert.ok(openRow > 0);
    s.send(`\u001b[<0;6;${openRow}M`);
    await sleep(90);
    s.send(`\u001b[<0;6;${openRow}m`);
    // Once the call completes it collapses by default; the header keeps
    // its compact done marker and the raw output is one click away.
    await s.waitFor(p => /⏺ bash .*✓/.test(p) && !/^ +finished$/m.test(p), 8000, 'completed call collapses');
    assert.ok(!s.capture().includes('LOGS-DONE'));
    const doneRow = s.capture().split('\n').findIndex(l => l.includes('⏺ bash')) + 1;
    await sleep(600);
    s.send(`\u001b[<0;6;${doneRow}M`);
    await sleep(90);
    s.send(`\u001b[<0;6;${doneRow}m`);
    await s.waitFor(p => /^ +finished$/m.test(p), 6000, 'expanding the completed call restores raw output');
    await s.waitFor(p => p.includes('LOGS-DONE'), 10000, 'final answer');
  } finally { await s.stop(); }
});

test('fullscreen short chat compresses whitespace and idle Ctrl-C exits cleanly', async () => {
  const up = await scriptedUpstream([{ text: '短答-729' }]);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: 80, rows: 24 });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('你好');
    await s.waitFor((p) => p.includes('短答-729') && /r-[0-9a-f]+ ok/.test(p), 15000, 'short answer settled');
    await sleep(300);
    const pane = s.capture();
    const lines = pane.split('\n');
    const userIdx = lines.findIndex((l) => l.includes('你 ▸ 你好'));
    const answerIdx = lines.findIndex((l) => l.includes('短答-729'));
    const noteIdx = lines.findIndex((l) => /r-[0-9a-f]+ ok/.test(l));
    assert.ok(userIdx >= 0 && answerIdx >= 0 && noteIdx >= 0, `short chat lines visible, pane:\n${pane}`);
    assert.equal(answerIdx, userIdx + 1, `no blank line between user input and answer, pane:\n${pane}`);
    assert.equal(noteIdx, answerIdx + 1, `no blank line between answer and run id, pane:\n${pane}`);
    s.retainPaneOnExit();
    s.key('C-c');
    await s.waitFor(() => s.exitedCleanly(), 4000, 'idle Ctrl-C exits with status 0');
    assert.equal(up.requests.length, 1);
  } finally {
    await s.stop();
  }
});
