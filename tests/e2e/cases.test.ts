/**
 * User-path cases T01/T03/T05/T06/T07/T08/T09 (docs/plan/m2-acceptance-draft.md).
 * Each drives the real CLI in tmux against a scripted upstream and judges
 * ONLY the visible pane + recorded requests. Run with:
 *   MYOS_E2E_TARGET=/tmp/myos-296a217 node --test tests/e2e/cases.test.ts   (must be red)
 *   MYOS_E2E_TARGET=<candidate>      node --test tests/e2e/cases.test.ts   (must be green)
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { MyosSession, scriptedUpstream } from './driver.ts';
import type { FakeUpstream } from './fake-upstream.ts';
import { countVisibleToolLines, judgeAttribution, judgeCompletion, judgeVisibility, viewportDiff } from './verdict.ts';

const TARGET = process.env.MYOS_E2E_TARGET ?? process.cwd();
const READY = (p: string) => p.includes('会话已就绪');

async function withSession(opts: {
  scripts: Parameters<typeof scriptedUpstream>[0];
  cols?: number;
  longProject?: boolean;
  weakModel?: string;
  strongModel?: string;
  env?: Record<string, string>;
  files?: Record<string, string>;
  fakeRecall?: { marker: string };
  nested?: string;
}, run: (s: MyosSession, up: FakeUpstream) => Promise<void>): Promise<void> {
  const up = await scriptedUpstream(opts.scripts);
  const s = new MyosSession({ target: TARGET, upstream: up, cols: opts.cols, env: opts.env, files: opts.files,
    longProject: opts.longProject, weakModel: opts.weakModel, strongModel: opts.strongModel,
    fakeRecall: opts.fakeRecall, nested: opts.nested });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    await run(s, up);
  } finally {
    await s.stop();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll a boolean condition (request counts etc.), not just the pane. */
async function until(fn: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for: ${what}`);
    await sleep(50);
  }
}

/** The last user message text of one recorded upstream request. */
function lastUserText(req: FakeUpstream['requests'][number]): string {
  const users = req.messages.filter((m) => m.role === 'user');
  const last = users.at(-1);
  return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
}

// T01: footer keeps model + full thinking level readable at 80/120/40 cols.
test('T01 footer: 80, 120 and 40 cols show full "• low", never clipped to "• l"', async () => {
  await withSession({ scripts: [{ text: '好的' }] }, async (s) => {
    // A turn first, so the footer has real usage width (startup usage is 0).
    const beforeSubmit = s.capture();
    s.submit('你好');
    await s.waitFor((p) => p.includes('好的'), 15000, 'first answer');
    await sleep(600);
    // Baseline for the latest-command-result verdict is the pane just
    // before THIS command, not the earlier pre-first-turn pane: the
    // diff must contain only this command's output.
    const beforeModelSwitch = s.capture();
    s.submit('/model weak');
    await s.waitFor((p) => p.includes('模型已切到 weak'), 5000, 'model switch output');
    const at80 = s.capture();
    const observedAt = new Date().toISOString();
    // V1: the same reusable judgment the synthetic samples validate,
    // applied to the REAL pre-/post-submit visible panes. No label stands
    // in for the capture: the pane strings, their capture time and their
    // source ('tmux capture-pane') are the evidence. The submit diff must
    // carry the answer; 'low' must be in the latest output and the latest
    // command result itself must be verified, not just present somewhere.
    const diff = viewportDiff(beforeSubmit, at80);
    assert.ok(diff.includes('好的'), 'submit diff must contain the new answer');
    const verdict = judgeVisibility({ visiblePane: at80, beforePane: beforeSubmit, observedAt, source: 'tmux capture-pane', expected: 'low' });
    assert.equal(verdict.status, 'pass', `V1 on real pane: ${verdict.reason}`);
    const latestVerdict = judgeVisibility({ visiblePane: at80, beforePane: beforeModelSwitch, observedAt, source: 'tmux capture-pane', expected: '模型已切到 weak' });
    assert.equal(latestVerdict.status, 'pass', `V1 latest command result on real pane: ${latestVerdict.reason}`);
    for (const cols of [80, 120, 40]) {
      if (cols !== 80) {
        s.resize(cols);
        await sleep(600);
      }
      const line = s.capture().split('\n').slice(-8).findLast((l) => l.includes('• ')) ?? '';
      assert.match(line, /\bweak\b.*• low\b/, cols + ' cols: ' + line);
      if (cols !== 40) assert.match(line, /muse-ember:floor/, cols + ' cols: ' + line);
    }
  });
  // Use a catalog-priced model only on loopback. The paid route's price is unknown.
  await withSession({
    longProject: true, weakModel: 'gpt-6.2-sol',
    scripts: [{ text: 'history line\n'.repeat(80) + 'END-729',
      usage: { prompt_tokens: 10000, completion_tokens: 1000, total_tokens: 11000 } }],
  }, async (s, up) => {
    s.submit('history');
    await s.waitFor(p => p.includes('END-729'), 10000, 'long answer');
    s.submit('/model weak');
    await s.waitFor(p => p.includes('模型已切到 weak'), 5000, 'weak after history');
    for (const cols of [120, 80, 40]) {
      s.resize(cols);
      await sleep(400);
      const line = s.capture().split('\n').slice(-5).findLast(l => l.includes('• ')) ?? '';
      assert.match(line, /weak.*• low\b/);
      if (cols >= 80) assert.ok(line.includes('gpt-6.2-sol'));
      if (cols === 120) assert.ok(line.includes('$0.0300'), line);
    }
    assert.equal(up.requests.length, 1);
  });
});

// T03: /thinking shows an interactive selector (not a plain text dump);
// Esc cancels without changing anything, Enter really selects, and the
// next upstream request carries the selected thinking level.
test('T03 /thinking: real selector, Esc cancels, selection reaches the request', async () => {
  await withSession({ scripts: [{ text: '取消后回答。' }, { text: '选档后回答。' }, { text: 'XHIGH-729' }, { text: 'MAX-729' }, { text: 'BACK-729' }] }, async (s, up) => {
    const levelsIn = (pane: string): string[] => {
      const out: string[] = [];
      for (const line of pane.split('\n')) {
        const m = /\b(off|minimal|low|medium|high|xhigh|max)\b/.exec(line);
        // level rows are bare labels (optionally marked current); skip other lines mentioning a level
        if (m && /^\s*[→>]?\s*(off|minimal|low|medium|high|xhigh|max)(（当前）)?\s*$/.test(line)) out.push(m[1]!);
      }
      return out;
    };
    // 1) cancel: selector opens, Esc closes it, nothing changes (still low)
    s.submit('/thinking');
    await s.waitFor((p) => p.includes('思考档位') && (p.includes('↑↓') || p.includes('Enter 确认')), 8000, 'thinking selector');
    const before = s.capture();
    assert.ok(!before.includes('当前思考档位'), 'must not be the old text dump');
    s.key('Escape');
    await s.waitFor((p) => p.includes('已取消'), 8000, 'cancel confirmation');
    assert.ok(!s.capture().includes('Enter 确认'), 'picker must be gone after Esc');
    s.submit('你好');
    await s.waitFor((p) => p.includes('取消后回答'), 15000, 'answer after cancel');
    assert.equal(up.requests.length, 1);
    assert.equal(up.requests[0].reasoningEffort, 'low', 'cancel must keep the original level');
    // 2) select: navigate to `medium` in the picker and confirm
    s.submit('/thinking');
    await s.waitFor((p) => p.includes('思考档位') && (p.includes('↑↓') || p.includes('Enter 确认')), 8000, 'thinking selector again');
    const levels = levelsIn(s.capture());
    assert.ok(levels.includes('medium'), `picker must list medium, got: ${levels.join(',')}`);
    const target = levels.indexOf('medium');
    for (let i = 0; i < target; i++) s.key('Down');
    await sleep(300);
    s.key('Enter');
    await s.waitFor((p) => p.includes('思考档位已设为 medium'), 8000, 'selection confirmation');
    s.submit('你好');
    await s.waitFor((p) => p.includes('选档后回答'), 15000, 'answer after selection');
    assert.equal(up.requests.length, 2);
    assert.equal(up.requests[1].reasoningEffort, 'medium', 'request must carry the selected level');
    assert.ok(!levels.includes('minimal') && !levels.includes('max'));
    s.submit('/model strong');
    await s.waitFor(p => p.includes('模型已切到 strong') && p.includes('• medium'), 5000, 'keep supported effort');
    for (const effort of ['xhigh', 'max']) {
      s.submit('/thinking');
      await s.waitFor(p => p.includes('Enter 确认') && levelsIn(p).includes(effort), 5000, effort);
      const index = levelsIn(s.capture()).indexOf(effort);
      for (let i = 0; i < index; i++) s.key('Down');
      s.key('Enter');
      await s.waitFor(p => p.includes('• ' + effort), 5000, 'selected ' + effort);
      s.submit('你好');
      await s.waitFor(p => p.includes(effort.toUpperCase() + '-729'), 10000, 'answer ' + effort);
      assert.equal(up.requests.at(-1)?.reasoningEffort, effort);
    }
    s.submit('/model weak');
    await s.waitFor(p => p.includes('不支持 max') && p.includes('• high'), 5000, 'explain clamp');
    s.submit('你好');
    await s.waitFor(p => p.includes('BACK-729'), 10000, 'after clamp');
    assert.equal(up.requests.at(-1)?.reasoningEffort, 'high');
    assert.equal(up.requests.length, 5);
  });
});

// Match exactly one new run. A missing terminal record is not proof of inactivity.
// expected: the run.started model/thinking the greeting must carry.
// Returns the round's tool-call count and its run.started memory record.
async function greetingProbe(s: MyosSession, expected = { model: 'fake/gpt-6.3-astra', thinking: 'low' }) {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = join(s.home, '.myos-e2e-home', 'events');
  const runs = () => readdirSync(dir).filter(f => f.endsWith('.jsonl'));
  const prior = new Set(runs());
  return async () => {
    const files = runs().filter(f => !prior.has(f));
    assert.equal(files.length, 1, 'exactly one run for this greeting');
    const read = () => readFileSync(join(dir, files[0]!), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const end = Date.now() + 3000;
    while (!read().some(e => e.type === 'run.finished') && Date.now() < end) await sleep(50);
    const events = read();
    const payloads = (type: string) => events.filter(e => e.type === type).map(e => e.payload);
    assert.deepEqual(payloads('run.finished').map(p => p.status), ['ok']);
    assert.deepEqual(payloads('run.started').map(p => [p.model, p.thinking_level]), [[expected.model, expected.thinking]]);
    assert.deepEqual(payloads('judgment.recorded').filter(p => p.kind === 'task_input').map(p => p.text), ['你好']);
    assert.ok(!payloads('observation.captured').some(p => p.kind?.startsWith('transcript_')));
    assert.deepEqual(payloads('tool.result'), []);
    assert.equal(runs().filter(f => !prior.has(f)).length, 1);
    return { toolCalled: payloads('tool.called').length, memory: payloads('run.started')[0]?.memory ?? null };
  };
}

/**
 * Terminal-state probe for one round (T07/T09 V3).
 *
 * Created before the round is submitted, it snapshots the event
 * files already on disk. Inspecting it after the round finds the
 * round's own NEW event file, checks that every event in it carries
 * that file's run_id (an independently keyed run, not a guessed or
 * reused one), and returns its single run.finished status. Streamed
 * prose is never consulted: a missing terminal event returns
 * status null (the caller judges it 'blocked') and a non-'ok'
 * terminal returns that status (the caller judges it 'fail').
 */
async function runTerminalProbe(s: MyosSession) {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = join(s.home, '.myos-e2e-home', 'events');
  const runFiles = (): string[] => {
    try { return readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  };
  const prior = new Set(runFiles());
  return async (): Promise<{ run_id: string | null; status: string | null }> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const fresh = runFiles().filter((f) => !prior.has(f));
      if (fresh.length > 1) return { run_id: null, status: null };
      if (fresh.length === 1) {
        const file = fresh[0]!;
        const run_id = file.slice(0, -'.jsonl'.length);
        try {
          const events = readFileSync(join(dir, file), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
          if (events.length && events.every((e) => e.run_id === run_id)) {
            const finished = events.filter((e) => e.type === 'run.finished');
            if (finished.length === 1) {
              const status = finished[0]!.payload?.status;
              return { run_id, status: typeof status === 'string' && status ? status : null };
            }
            if (finished.length > 1) return { run_id, status: null };
          }
        } catch {}
        if (Date.now() >= deadline) return { run_id, status: null };
      } else if (Date.now() >= deadline) {
        return { run_id: null, status: null };
      }
      await sleep(50);
    }
  };
}

// T05: greeting only. One upstream request, no tool lines, no stale markers.
test('T05 greeting: exactly one request, no tools, no stale content', async () => {
  const RECALL = 'FAKE-RECALL-729 recalled record';
  // Initial session, real recall on via the controlled local fake `ov`
  // (driver drops --no-memory; the local script is the only ov, never an
  // external service, isolated HOME): the first turn carries the recalled
  // record as a prefix, later turns of the same open session carry none.
  await withSession({
    scripts: [{ text: '你好，有什么需要帮忙的？' }, { text: '第二轮回答。' }],
    fakeRecall: { marker: RECALL },
    files: { 'AGENTS.md': '# 规则\n\n种子标记 OLD-MARKER-42。\n' },
  }, async (s, up) => {
    s.submit('/model strong');
    await sleep(500);
    s.submit('/thinking low');
    await sleep(500);
    const requestsBeforeGreeting = up.requests.length;
    const paneBeforeGreeting = s.capture();
    const inspect = await greetingProbe(s);
    s.submit('你好');
    await s.waitFor((p) => p.includes('你好，有什么需要帮忙的'), 15000, 'greeting answered');
    assert.equal(up.requests.length, 1, `expected 1 upstream request, got ${up.requests.length}`);
    const userText = lastUserText(up.requests[0]!);
    assert.ok(userText.includes(RECALL), 'recall on: recalled record rides in the first request');
    assert.ok(userText.endsWith('你好'), 'the greeting itself is still the tail of the user text');
    const pane = s.capture();
    assert.ok(!pane.includes('⏺'), 'no tool lines must be visible');
    assert.ok(!pane.includes('OLD-MARKER-42'), 'marker must not leak into the answer');
    assert.ok(!pane.includes(RECALL), 'recalled record stays in the request, not echoed on screen');
    // Compare the run log separately from visible output.
    assert.equal(countVisibleToolLines(viewportDiff(paneBeforeGreeting, pane)), 0);
    const probed = await inspect();
    assert.equal(probed.memory?.on, true, 'first turn of an initialized session records memory on');
    assert.equal(probed.memory?.provider, 'openviking');
    assert.deepEqual(probed.memory?.uris, ['viking://fake/recall-729']);
    const { readFileSync: readOvLog } = await import('node:fs');
    assert.ok(readOvLog(join(s.root, 'fakebin', 'calls.log'), 'utf8').includes('find'), 'the local fake ov must really run');
    const verdict = judgeAttribution({
      answer: pane,
      newRequests: up.requests.length - requestsBeforeGreeting,
      toolExecutionsThisRound: probed.toolCalled,
      staleToolExecutionsBeforeSubmit: countVisibleToolLines(paneBeforeGreeting),
      marker: 'OLD-MARKER-42',
    });
    assert.equal(verdict.status, 'pass', `V2 on real observations: ${verdict.reason}`);
    // Same open session, second turn: no recall prefix, memory recorded off.
    const inspect2 = await greetingProbe(s);
    s.submit('你好');
    await s.waitFor((p) => p.includes('第二轮回答'), 15000, 'second turn answered');
    assert.equal(up.requests.length, 2);
    assert.ok(!lastUserText(up.requests[1]!).includes(RECALL), 'recall once: later turns carry no prefix');
    const probed2 = await inspect2();
    assert.equal(probed2.memory?.on, false, 'recall once: second turn records memory off');
    assert.equal(probed2.toolCalled, 0);
  });
  // Recall-off control: an initialized project without the fake `ov`
  // (driver keeps --no-memory) sends the greeting verbatim.
  await withSession({
    scripts: [{ text: '你好，有什么需要帮忙的？' }],
    files: { 'AGENTS.md': '# 规则\n' },
  }, async (s, up) => {
    const inspect = await greetingProbe(s, { model: 'fake/meta/muse-ember:floor', thinking: 'low' });
    s.submit('你好');
    await s.waitFor((p) => p.includes('你好，有什么需要帮忙的'), 15000, 'greeting answered');
    assert.equal(up.requests.length, 1);
    assert.equal(lastUserText(up.requests[0]!), '你好', 'recall off: user text is exactly the greeting');
    const probed = await inspect();
    assert.equal(probed.memory?.on, false);
    assert.equal(probed.toolCalled, 0);
  });
  const marker = 'PRIOR-TURN-729';
  await withSession({
    scripts: [{ text: 'OLD-ANSWER-729' }, { text: 'RESUMED-HELLO' }, { text: 'FRESH-HELLO' }, { text: 'RESTART-FRESH-729' }],
    fakeRecall: { marker: RECALL },
    files: { 'AGENTS.md': '# 规则\n', 'README.md': 'unchanged' },
  }, async (s, up) => {
    const { readFileSync, readdirSync, lstatSync, readlinkSync } = await import('node:fs');
    const snapshot = () => readdirSync(s.proj, { recursive: true, encoding: 'utf8' }).sort().map(name => {
      const path = join(s.proj, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)];
      if (stat.isDirectory()) return [name, 'dir'];
      assert.ok(stat.isFile(), name);
      return [name, 'file', createHash('sha256').update(readFileSync(path)).digest('hex')];
    });
    const initial = snapshot();
    s.submit(marker);
    await s.waitFor(p => p.includes('OLD-ANSWER-729'), 15000, 'seed answer');
    // New-session arm of the same-project/same-history comparison: the
    // seed turn is the first turn of an initialized session, so its
    // request carries the recall prefix while the screen never does.
    assert.ok(lastUserText(up.requests[0]!).includes(RECALL), 'new session in same project recalls');
    assert.ok(!s.capture().includes(RECALL), 'recall marker must not leak to screen (new)');
    // Plain restart is now a fresh session; -c is the explicit resume (old restart expectation was that a plain restart resumed).
    s.restart(['-c']);
    await s.waitFor(p => p.includes('OLD-ANSWER-729'), 20000, 'restored transcript');
    for (const [i, reply] of ['RESUMED-HELLO', 'FRESH-HELLO'].entries()) {
      if (i === 1) {
        s.submit('/new');
        await sleep(800);
      }
      s.submit('/model strong');
      await sleep(500);
      s.submit('/thinking low');
      await sleep(500);
      const before = s.capture();
      const inspect = await greetingProbe(s);
      assert.equal(up.requests.length, i + 1, 'no requests during restore or configuration');
      s.submit('你好');
      await s.waitFor(p => p.includes(reply), 15000, reply);
      await sleep(350);
      const diff = viewportDiff(before, s.capture());
      assert.ok(diff.includes(reply));
      assert.doesNotMatch(diff, /PRIOR-TURN-729|OLD-ANSWER-729|⏺/);
      assert.ok(!diff.includes(RECALL) && !s.capture().includes(RECALL), 'recall marker must not leak to screen (resumed/new)');
      assert.equal(up.requests.length, i + 2);
      const probed = await inspect();
      assert.equal(probed.toolCalled, 0, 'no tool calls on resumed or new greeting');
      assert.equal(probed.memory?.on, true, 'reopen resets first: resumed and /new greetings recall again');
      assert.equal(probed.memory?.provider, 'openviking');
      assert.ok(lastUserText(up.requests[i + 1]!).includes(RECALL), 'recalled record rides in the greeting request');
      const messages = up.requests[i + 1]!.messages;
      const user = messages.filter(m => m.role === 'user').at(-1);
      assert.ok(JSON.stringify(user)?.includes('你好'));
      assert.equal(JSON.stringify(messages).includes(marker), i === 0, 'old input only in resumed context');
      assert.equal(JSON.stringify(messages).includes('OLD-ANSWER-729'), i === 0, 'old answer only in resumed context');
      assert.deepEqual(snapshot(), initial);
    }
    // Plain-restart freshness: no restored transcript, and the greeting
    // carries no prior history in its request while recall resets once.
    s.restart();
    await s.waitFor(p => p.includes('（会话已就绪）') && !p.includes('OLD-ANSWER-729') && !p.includes('FRESH-HELLO'), 20000, 'fresh after plain restart');
    assert.equal(up.requests.length, 3, 'plain restart issues no request');
    s.submit('/model strong');
    await sleep(500);
    s.submit('/thinking low');
    await sleep(500);
    const beforeRestart = s.capture();
    const inspectRestart = await greetingProbe(s);
    s.submit('你好');
    await s.waitFor(p => p.includes('RESTART-FRESH-729'), 15000, 'restart fresh greeting');
    await sleep(350);
    const diffRestart = viewportDiff(beforeRestart, s.capture());
    assert.ok(diffRestart.includes('RESTART-FRESH-729'));
    assert.doesNotMatch(diffRestart, /PRIOR-TURN-729|OLD-ANSWER-729|⏺/);
    assert.equal(up.requests.length, 4);
    const probedRestart = await inspectRestart();
    assert.equal(probedRestart.toolCalled, 0);
    assert.equal(probedRestart.memory?.on, true, 'fresh restart recalls once');
    const restartMessages = up.requests[3]!.messages;
    assert.equal(JSON.stringify(restartMessages).includes(marker), false, 'fresh restart carries no prior input');
    assert.equal(JSON.stringify(restartMessages).includes('OLD-ANSWER-729'), false, 'fresh restart carries no prior answer');
    assert.deepEqual(snapshot(), initial);
  });
  // Recall-off control with the SAME initialized project and history seed
  // as the recalled resumed/new arm above: no fakeRecall, so the driver
  // keeps --no-memory. Both the resumed and the /new greetings must
  // record memory off, carry no recalled record, show none on screen and
  // call no tools (the seed turn is off too).
  await withSession({
    scripts: [{ text: 'OLD-ANSWER-729' }, { text: 'RESUMED-HELLO' }, { text: 'FRESH-HELLO' }],
    files: { 'AGENTS.md': '# 规则\n', 'README.md': 'unchanged' },
  }, async (s, up) => {
    const { readFileSync, readdirSync, lstatSync, readlinkSync } = await import('node:fs');
    const snapshot = () => readdirSync(s.proj, { recursive: true, encoding: 'utf8' }).sort().map(name => {
      const path = join(s.proj, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)];
      if (stat.isDirectory()) return [name, 'dir'];
      assert.ok(stat.isFile(), name);
      return [name, 'file', createHash('sha256').update(readFileSync(path)).digest('hex')];
    });
    const initial = snapshot();
    s.submit(marker);
    await s.waitFor(p => p.includes('OLD-ANSWER-729'), 15000, 'seed answer (recall off)');
    assert.equal(lastUserText(up.requests[0]!), marker, 'recall off: seed request is the bare input');
    assert.ok(!s.capture().includes(RECALL), 'recall marker must not appear on screen (seed, recall off)');
    s.restart(['-c']);
    await s.waitFor(p => p.includes('OLD-ANSWER-729'), 20000, 'restored transcript (recall off)');
    for (const [i, reply] of ['RESUMED-HELLO', 'FRESH-HELLO'].entries()) {
      if (i === 1) {
        s.submit('/new');
        await sleep(800);
      }
      s.submit('/model strong');
      await sleep(500);
      s.submit('/thinking low');
      await sleep(500);
      const before = s.capture();
      const inspect = await greetingProbe(s);
      assert.equal(up.requests.length, i + 1, 'no requests during restore or configuration (recall off)');
      s.submit('你好');
      await s.waitFor(p => p.includes(reply), 15000, reply);
      await sleep(350);
      const diff = viewportDiff(before, s.capture());
      assert.ok(diff.includes(reply));
      assert.doesNotMatch(diff, /PRIOR-TURN-729|OLD-ANSWER-729|⏺/);
      assert.ok(!diff.includes(RECALL) && !s.capture().includes(RECALL), 'recall marker must not leak to screen (resumed/new, recall off)');
      assert.equal(up.requests.length, i + 2);
      const probed = await inspect();
      assert.equal(probed.toolCalled, 0, 'no tool calls on resumed or new greeting (recall off)');
      assert.equal(probed.memory?.on, false, 'recall off: resumed and /new greetings record memory off');
      assert.equal(lastUserText(up.requests[i + 1]!), '你好', 'recall off: greeting request carries no recalled record (resumed/new)');
      const messages = up.requests[i + 1]!.messages;
      const user = messages.filter(m => m.role === 'user').at(-1);
      assert.ok(JSON.stringify(user)?.includes('你好'));
      assert.equal(JSON.stringify(messages).includes(marker), i === 0, 'old input only in resumed context (recall off)');
      assert.equal(JSON.stringify(messages).includes('OLD-ANSWER-729'), i === 0, 'old answer only in resumed context (recall off)');
      assert.deepEqual(snapshot(), initial);
    }
  });
  // Ancestor rule: AGENTS.md in the parent project does not initialize the
  // nested cwd project (the init check is cwd-only), so recall stays off.
  await withSession({
    scripts: [{ text: '未初始化回答。' }],
    fakeRecall: { marker: RECALL },
    nested: 'child',
    files: { 'AGENTS.md': '# 父项目\n', 'child/keep.txt': 'x\n' },
  }, async (s, up) => {
    const inspect = await greetingProbe(s, { model: 'fake/meta/muse-ember:floor', thinking: 'low' });
    s.submit('你好');
    await s.waitFor((p) => p.includes('未初始化回答'), 15000, 'greeting answered uninitialized');
    assert.equal(up.requests.length, 1);
    assert.equal(lastUserText(up.requests[0]!), '你好', 'uninitialized nested project: no recall prefix');
    const probed = await inspect();
    assert.equal(probed.memory?.on, false);
    assert.equal(probed.toolCalled, 0);
  });
  // Trust ancestor rule: a protected resource in the parent project shows
  // the deny-default prompt in the nested cwd; Esc denies and the greeting
  // (with its own initialized recall) still proceeds.
  await withSession({
    scripts: [{ text: '信任后回答。' }],
    fakeRecall: { marker: RECALL },
    nested: 'child',
    files: {
      '.agents/skills/seed/SKILL.md': '# seed\n',
      'child/AGENTS.md': '# 子项目\n',
    },
  }, async (s, up) => {
    await s.waitFor((p) => p.includes('这个目录里有会影响 agent 的东西'), 10000, 'ancestor trust prompt');
    s.key('Escape');
    await s.waitFor((p) => p.includes('这次不加载项目级的 skills 与扩展'), 8000, 'deny confirmation');
    const inspect = await greetingProbe(s, { model: 'fake/meta/muse-ember:floor', thinking: 'low' });
    s.submit('你好');
    await s.waitFor((p) => p.includes('信任后回答'), 15000, 'greeting answered after deny');
    assert.equal(up.requests.length, 1);
    const userText = lastUserText(up.requests[0]!);
    assert.ok(userText.includes(RECALL) && userText.endsWith('你好'));
    const probed = await inspect();
    assert.equal(probed.memory?.on, true);
    assert.equal(probed.toolCalled, 0);
  });
});

// T06: while at the bottom a slow reply keeps the tail in view (follow);
// once the user pages up, a background completion must not move the
// reading position, and /session still shows the fresh numbers.
test('T06 scroll: slow reply follows the tail, paged-up reading position is kept', async () => {
  const history = Array.from({ length: 65 }, (_, i) => 'HISTORY-' + String(i).padStart(2, '0')).join('\n');
  // Four 10-line blocks, each its own chunk with a real delay between
  // them, so the stream is genuinely in flight (not one instant blob)
  // while the mid-stream assertions below run.
  const blocks = [0, 1, 2, 3].map((b) => Array.from({ length: 10 }, (_, i) => 'STREAM-' + String(b * 10 + i).padStart(2, '0')).join('\n') + '\n');
  const slow = blocks.join('') + 'STREAM-END-729';
  const atLine = (p: string) => p.match(/(?:HISTORY|STREAM)-\d+/)?.[0];
  await withSession({
    scripts: [{ text: history }, { delayFirstByteMs: 1200, text: slow, chunkSizes: blocks.map((b) => b.length), chunkDelayMs: 700 }, { delayFirstByteMs: 2200, text: 'ARRIVED-729' }],
  }, async (s, up) => {
    s.submit('长对话');
    await s.waitFor(p => p.includes('HISTORY-64'), 10000, 'tail visible');
    // Follow half: no scroll keys are sent at all. Mid-stream, the
    // latest arrived block's tail must already be in view while the
    // end has not arrived; at the end, the final line must be in view.
    s.submit('慢回答');
    await s.waitFor(p => p.includes('思考中'), 4000, 'slow request in progress');
    await s.waitFor(p => p.includes('STREAM-19'), 10000, 'second block arrived mid-stream');
    const mid = s.capture();
    assert.ok(mid.includes('STREAM-19') && !mid.includes('STREAM-END-729'), 'mid-stream tail visible at the bottom before the end arrives');
    await s.waitFor(p => p.includes('STREAM-END-729'), 15000, 'slow tail follows without scrolling');
    // No-steal half: page up, then a background reply lands.
    s.submit('后台回答');
    await s.waitFor(p => p.includes('思考中'), 4000, 'background request in progress');
    s.key('PageUp');
    await s.waitFor(p => /(?:HISTORY|STREAM)-\d+/.test(p) && !p.includes('STREAM-END-729'), 3000, 'left tail');
    const anchor = atLine(s.capture());
    assert.ok(anchor, 'a reading anchor must be visible after PageUp');
    await sleep(3200);
    assert.equal(up.sentAt.length, 3);
    const before = s.capture();
    assert.equal(atLine(before), anchor, 'background completion moved the reading position');
    assert.ok(!before.includes('ARRIVED-729'));
    // Each output command independently: page up until the previous tail
    // is out of view, assert that off-bottom state, then submit and
    // require the command's own tail line in view. Submitting scrolls
    // to the end before appending, so the tail lands back in view with
    // no manual scrolling — the active return-to-bottom under test.
    const pageUpOffBottom = async (tail: string, what: string): Promise<string> => {
      for (let i = 0; i < 4 && s.capture().includes(tail); i++) {
        s.key('PageUp');
        await sleep(150);
      }
      await s.waitFor(p => !p.includes(tail) && /(?:HISTORY|STREAM|ARRIVED)-/.test(p), 3000, what);
      const offAnchor = atLine(s.capture());
      assert.ok(offAnchor, 'a reading anchor must be visible after PageUp');
      return offAnchor;
    };
    assert.equal(await pageUpOffBottom('ARRIVED-729', 'left tail before /session'), anchor);
    s.submit('/session');
    await s.waitFor(p => p.includes('累计 ↑') && p.includes('档位 low'), 5000, 'session statistics');
    const diff = viewportDiff(before, s.capture());
    assert.ok(diff.includes('ARRIVED-729') && diff.includes('累计 ↑') && diff.includes('上下文'));
    assert.equal(up.requests.length, 3);
    // /hotkeys from off the bottom: its last row is the tail proof.
    await pageUpOffBottom('累计 ↑', 'left bottom before /hotkeys');
    s.submit('/hotkeys');
    await s.waitFor(p => p.includes('快捷键') && p.includes('Ctrl-C 中断') && p.includes('PageUp/PageDown 翻转录'), 5000, 'hotkeys output tail');
    assert.equal(up.requests.length, 3, 'output commands issue no model requests');
    // /help from off the bottom: the help list is longer than the pane,
    // so only its last line being in view proves the return to bottom.
    await pageUpOffBottom('PageUp/PageDown 翻转录', 'left bottom before /help');
    s.submit('/help');
    await s.waitFor(p => p.includes('/exit') && p.includes('其它输入直接发给模型'), 5000, 'help output tail');
    assert.equal(up.requests.length, 3, 'output commands issue no model requests');
  });
});

// T07: /init must not echo the internal prompt as user input.
test('T07 /init: internal prompt never shown as user input', async () => {
  await withSession({
    scripts: [{ text: '已写好 AGENTS.md。' }],
    files: { 'README.md': '# demo\n' },
  }, async (s) => {
    s.submit('/init');
    await s.waitFor((p) => p.includes('已写好'), 20000, 'init completed');
    const pane = s.capture();
    assert.ok(pane.includes('/init'), 'the command itself is echoed');
    assert.ok(!pane.includes('请为当前仓库写一份 AGENTS.md'), 'internal prompt must not be shown');
  });
  // Loop 0250 append: the original case above only proved the echo
  // rule with a text reply — no file was ever written. This second
  // session drives a REAL local `write` tool call from the scripted
  // upstream: the product executes it in the temp project, the file
  // diff is read back from disk, and the original echo assertions
  // are repeated on this real-write run. Content is scripted (the
  // fake agent's tool arguments); the write itself is not faked.
  const written = 'ORIGINAL-CONTENT-KEEP\n# 新增项目说明\n';
  await withSession({
    scripts: [
      { toolCall: { name: 'write', arguments: JSON.stringify({ path: 'AGENTS.md', content: written }) } },
      { text: '已写好 AGENTS.md。' },
      { text: '写后回答。' },
    ],
    files: { 'README.md': '# demo\n', 'AGENTS.md': 'ORIGINAL-CONTENT-KEEP\n' },
  }, async (s, up) => {
    const { readFileSync } = await import('node:fs');
    const agents = join(s.proj, 'AGENTS.md');
    const fileBefore = readFileSync(agents, 'utf8');
    const paneBefore = s.capture();
    const initTerminal = await runTerminalProbe(s);
    s.submit('/init');
    await s.waitFor((p) => p.includes('已写好'), 20000, 'init completed with real write');
    const pane = s.capture();
    assert.ok(pane.includes('/init'), 'the command itself is echoed');
    assert.ok(!pane.includes('请为当前仓库写一份 AGENTS.md'), 'internal prompt must not be shown');
    // A bare success marker alone never counts as a tool line: expand
    // the stage and count the real call header instead.
    s.key('C-o');
    await s.waitFor((p) => p.includes('⏺ write') && p.includes('# 新增项目说明'), 8000, 'real write tool expands');
    const expanded = s.capture();
    assert.ok(countVisibleToolLines(viewportDiff(paneBefore, expanded)) >= 1, 'the real write tool line must be visible when expanded');
    s.key('C-o');
    await s.waitFor((p) => p.includes('工具输出已收起'), 5000, 'write tool collapses again');
    assert.equal(readFileSync(agents, 'utf8'), written, 'the local write tool must really write AGENTS.md');
    assert.equal(up.requests.length, 2, 'one tool round + one final request');
    // Actual terminal state from this round's own run.finished event,
    // keyed by its new run_id -- never from the success prose above.
    const initRun = await initTerminal();
    s.restart(['-c']);
    await s.waitFor(p => p.includes('已写好 AGENTS.md。') && READY(p), 20000, 'restored init answer');
    const restored = s.capture();
    assert.ok(restored.includes('/init'), 'restored history must show the command');
    assert.ok(!restored.includes('请为当前仓库写一份 AGENTS.md'), 'restored history must hide the expanded prompt');
    assert.equal(up.requests.length, 2, 'restoring history must not start another generation');
    assert.equal(readFileSync(agents, 'utf8'), written);
    // Late-write observation, derived not assumed: a late execution
    // would have changed the file or added a follow-up request.
    const lateToolExecuted = readFileSync(agents, 'utf8') !== written || up.requests.length !== 2;
    const requestsBeforeNext = up.requests.length;
    const nextTerminal = await runTerminalProbe(s);
    s.submit('你好');
    await s.waitFor((p) => p.includes('写后回答'), 15000, 'next turn after real write');
    const measuredAnswer = s.capture().split('\n').find((l) => l.includes('写后回答')) ?? '';
    const fileAfter = readFileSync(agents, 'utf8');
    const nextTurnRequestCount = up.requests.length - requestsBeforeNext;
    // The next round's terminal state likewise comes from its own new
    // run_id's run.finished event, not from its streamed answer.
    const nextRun = await nextTerminal();
    assert.ok(initRun.run_id && nextRun.run_id && initRun.run_id !== nextRun.run_id, `each round must start its own run: ${initRun.run_id} / ${nextRun.run_id}`);
    const completionInput = {
      reported: initRun.status,
      fileBefore,
      fileAfter,
      preserved: 'ORIGINAL-CONTENT-KEEP',
      lateToolExecuted,
      nextTurnAnswer: measuredAnswer,
      spinnerVisible: false,
      inputRecovered: true,
      nextTurnRequestCount,
      nextTurnTerminalStatus: nextRun.status,
    };
    const verdict = judgeCompletion(completionInput);
    assert.equal(verdict.status, 'pass', `V3 on real write: ${verdict.reason}`);
    // The same real file/answer with zero next-round requests must not pass.
    const noRequest = judgeCompletion({ ...completionInput, nextTurnRequestCount: 0 });
    assert.equal(noRequest.status, 'fail', `V3 zero-request on real write: ${noRequest.reason}`);
    // The pane above streams success prose; if the terminal
    // event had said 'failed' instead, the same evidence must fail.
    const proseButFailed = judgeCompletion({ ...completionInput, reported: 'failed' });
    assert.equal(proseButFailed.status, 'fail', `V3 success-prose-but-failed on real write: ${proseButFailed.reason}`);
    const nextProseButFailed = judgeCompletion({ ...completionInput, nextTurnTerminalStatus: 'failed' });
    assert.equal(nextProseButFailed.status, 'fail', `V3 next-round success-prose-but-failed on real write: ${nextProseButFailed.reason}`);
    // A missing terminal event for either round is blocked, never a pass.
    assert.equal(judgeCompletion({ ...completionInput, reported: null }).status, 'blocked', 'missing init terminal must be blocked');
    assert.equal(judgeCompletion({ ...completionInput, nextTurnTerminalStatus: null }).status, 'blocked', 'missing next-round terminal must be blocked');
  });
});

// T08: slow upstream. While waiting, the pane must explain the wait and
// how to interrupt (not just a bare "thinking"); a real tool call must
// become visible promptly after the upstream sends it, exactly once.
test('T08 progress: wait explained, real tool call visible promptly and once', async () => {
  await withSession({
    scripts: [
      // First byte at >=12s: at the 10s checkpoint below the turn is still
      // waiting (the stall line needs >5s idle), so status, duration and
      // interruptibility are each observable there, not backfilled later.
      { delayFirstByteMs: 12000, toolCall: { name: 'read', arguments: JSON.stringify({ path: 'README.md' }) } },
      // The final answer is delayed on purpose: without a gap, tool and final
      // land in the same pane poll and "visible before the final answer" is
      // unobservable even when the tool really was shown promptly.
      { delayFirstByteMs: 2500, text: '最终回答。' },
    ],
    files: { 'README.md': 'summary\nREAD-DETAIL-729' },
  }, async (s, up) => {
    const t0 = Date.now();
    s.submit('/init');
    await s.waitFor(p => p.includes('思考中'), 1000, 'initial progress', 35);
    assert.ok(Date.now() - t0 <= 1000, 'visible feedback within 1s of submit');
    const untilTenSeconds = 10000 - (Date.now() - t0);
    if (untilTenSeconds > 0) await sleep(untilTenSeconds);
    const mid = s.capture();
    const waitedMs = Date.now() - t0;
    // 10s checkpoint, three separate claims:
    // (1) status: the pane says it is waiting with no new progress;
    assert.ok(
      /等待中…/.test(mid) && /无新进度/.test(mid),
      `mid-wait must say it is waiting with no new progress, got: ${mid.split('\n').find((l) => l.includes('等待') || l.includes('思考'))?.trim() ?? mid.slice(-300)}`,
    );
    // (2) duration: 10s really elapsed, and the stall line's own total agrees
    // (its 1s tick + asked-for startup can lag the wall clock by ~1s);
    assert.ok(waitedMs >= 10000, `10s checkpoint must be at least 10s after submit (took ${waitedMs}ms)`);
    const totalSecs = /已总计\s*(\d+)s/.exec(mid)?.[1];
    assert.ok(totalSecs !== undefined && Number(totalSecs) >= 9, `stall line must report ~10s total, got: ${totalSecs ?? 'none'}`);
    // (3) interrupt: the pane offers how to interrupt this very wait.
    assert.ok(mid.includes('Ctrl-C 可中断'), `mid-wait must offer Ctrl-C interrupt, got: ${mid.split('\n').find((l) => l.includes('等待') || l.includes('思考'))?.trim() ?? mid.slice(-300)}`);
    // Tool timeliness (frozen: visible within 1s of arrival). Timing start:
    // up.sentAt[0] is when the fake upstream finished writing the tool-call
    // chunks (writeScript stamps after the finish chunk), NOT the request
    // time, which includes the scripted 8s first-byte delay. Latency is
    // measured when waitFor first sees the tool line, so it includes at most
    // one 100ms poll interval of sampling slack.
    // A purposeless call shows its real tool name with one small
    // marker: a bare marker alone must never pass for tool activity,
    // and no file path may appear on the folded line.
    await s.waitFor((p) => /^\s*[◐◓◑◒✓…] read\s*$/m.test(p), 15000, 'tool activity visible');
    const toolSentAt = up.sentAt[0]!;
    assert.ok(toolSentAt, 'upstream must have sent the tool call');
    const latency = Date.now() - toolSentAt;
    assert.ok(latency <= 1000, `tool activity must be visible within 1000ms after the upstream sent it (took ${latency}ms)`);
    const liveTool = s.capture();
    assert.ok(!liveTool.includes('最终回答'), 'tool visible before the final answer (not backfilled at turn end)');
    assert.ok(/\bread\b/.test(liveTool) && !liveTool.includes('README.md') && !liveTool.split('\n').some((l) => l.trim() === '✓'), `live folded line names the tool but no path and is never a bare check, pane:\n${liveTool}`);
    await s.waitFor((p) => p.includes('最终回答'), 15000, 'final answer after tool');
    assert.ok(Date.now() - up.sentAt[1]! <= 1000, 'answer visible within 1s of upstream text');
    assert.ok(JSON.stringify(up.requests[1]!.messages).includes('READ-DETAIL-729'));
    assert.ok(!s.capture().includes('READ-DETAIL-729'), 'detail starts folded');
    s.key('C-o');
    await s.waitFor(p => p.includes('READ-DETAIL-729') && p.includes('⏺ read'), 3000, 'read result expands');
    const expandedPane = s.capture();
    assert.equal(countVisibleToolLines(expandedPane), 1, 'tool activity must be shown exactly once when expanded (watch + rescan dedupe)');
    s.key('C-o');
    await s.waitFor(p => !p.includes('READ-DETAIL-729') && p.includes('工具输出已收起'), 3000, 'result collapses');
    await sleep(500);
    const pane = s.capture();
    assert.equal(countVisibleToolLines(pane), 1, 'the collapsed tool-named stage counts exactly once');
    assert.equal(up.requests.length, 2, 'one tool round + one final request');
  });
});

// T09: timeout and Ctrl-C must recover input within 2s, and a REAL late
// write must not execute. The first script is not a hang: after a delay
// longer than the timeout/interrupt, the upstream sends a genuine tool
// call that writes AGENTS.md. If the abort did not actually disconnect
// the in-flight request, that tool call would run (file changes, the
// harness issues a follow-up request, a tool line appears); asserting
// the file, the request count and the pane after the late moment proves
// it did not execute, not merely that the turn stayed hung.
test('T09 timeout: visible failure, next turn works, no late file write', async () => {
  const fullTimeout = process.env.MYOS_E2E_DEFAULT_TIMEOUT === '1';
  const expiry = fullTimeout ? 600000 : 3000;
  const lateWrite = { name: 'write', arguments: JSON.stringify({ path: 'AGENTS.md', content: 'LATE-WRITE\n' }) };
  await withSession({
    scripts: [{ delayFirstByteMs: expiry + 3000, toolCall: lateWrite }, { text: '恢复后回答。' }],
    env: fullTimeout ? {} : { MYOS_TURN_TIMEOUT_MS: String(expiry) },
    files: { 'README.md': '# demo\n', 'AGENTS.md': 'ORIGINAL-CONTENT-KEEP\n' },
  }, async (s, up) => {
    const agents = join(s.proj, 'AGENTS.md');
    const t0 = Date.now();
    const interruptedTerminal = await runTerminalProbe(s);
    s.submit('/init');
    await s.waitFor((p) => /r-[0-9a-f]+ timeout/.test(p), expiry + 5000, 'timeout visible');
    // Recovery bound: timeout shown within 2s of expiry, measured
    // from submit (includes typing + ask startup, so this is the outer bound).
    const timeoutLatency = Date.now() - t0;
    assert.ok(timeoutLatency >= expiry, 'timer must not expire early');
    console.log('T09 expiry=%dms visible=%dms', expiry, timeoutLatency);
    assert.ok(timeoutLatency <= expiry + 2000, `timeout must be visible within 2s of expiry (took ${timeoutLatency}ms from submit)`);
    // The interrupted round's actual terminal state, keyed by its own
    // new run_id -- never from the visible timeout text alone.
    const interruptedRun = await interruptedTerminal();
    assert.equal(interruptedRun.status, 'timeout', `interrupted run must really time out, got ${interruptedRun.status}`);
    assert.ok(interruptedRun.run_id, 'interrupted round must start its own run');
    const nextTerminal = await runTerminalProbe(s);
    s.submit('你好');
    await s.waitFor((p) => p.includes('恢复后回答'), 15000, 'next turn works after timeout');
    // The recovery round's terminal state likewise comes from its own
    // new run_id's run.finished event, not from its streamed answer.
    const nextRun = await nextTerminal();
    assert.equal(nextRun.status, 'ok', `recovery round must really complete, got ${nextRun.status}`);
    assert.ok(nextRun.run_id && interruptedRun.run_id && nextRun.run_id !== interruptedRun.run_id, `each round must start its own run: ${interruptedRun.run_id} / ${nextRun.run_id}`);
    // Wait past the late tool call's scheduled arrival,
    // then prove it never executed: file intact, no follow-up request, no tool line.
    const untilLate = up.requests[0]!.at + expiry + 6000 - Date.now();
    if (untilLate > 0) await sleep(untilLate);
    const { readFileSync } = await import('node:fs');
    assert.equal(readFileSync(agents, 'utf8'), 'ORIGINAL-CONTENT-KEEP\n', 'late write must not execute after timeout');
    assert.equal(up.requests.length, 2, 'late tool call must not trigger a follow-up request');
    assert.ok(!s.capture().includes('LATE-WRITE'), 'late write content must never appear');
  });
  // Ctrl-C: abort a turn whose late write is still in flight; input returns
  // to the editor within 2s, next turn works, late write never executes.
  await withSession({
    scripts: [{ delayFirstByteMs: 7000, toolCall: lateWrite }, { text: '中断后回答。' }],
    files: { 'README.md': '# demo\n', 'AGENTS.md': 'ORIGINAL-CONTENT-KEEP\n' },
  }, async (s, up) => {
    const agents = join(s.proj, 'AGENTS.md');
    const t0 = Date.now();
    const interruptedTerminal = await runTerminalProbe(s);
    s.submit('你好');
    await sleep(2500);
    const pressedAt = Date.now();
    s.key('C-c');
    await s.waitFor((p) => /r-[0-9a-f]+ 已中断/.test(p), 8000, 'abort visible');
    const abortLatency = Date.now() - pressedAt;
    assert.ok(abortLatency <= 2000, `input must recover within 2s of Ctrl-C (took ${abortLatency}ms)`);
    // The interrupted round's actual terminal state, keyed by its own
    // new run_id -- never from the visible aborted text alone.
    const interruptedRun = await interruptedTerminal();
    assert.equal(interruptedRun.status, 'aborted', `interrupted run must really abort, got ${interruptedRun.status}`);
    assert.ok(interruptedRun.run_id, 'interrupted round must start its own run');
    const interruptedPane = s.capture();
    assert.ok(interruptedPane.includes(interruptedRun.run_id + ' 已中断'));
    assert.doesNotMatch(interruptedPane, /正在收尾|正在中断|aborted_by_user/);
    // aborted input is restored in the editor; clear it before commanding
    const dock = s.capture().split('\n').slice(-8).join('\n');
    assert.ok(dock.includes('你好'), `aborted input must be restored, dock: ${dock.trim()}`);
    s.key('BSpace');
    s.key('BSpace');
    const nextTerminal = await runTerminalProbe(s);
    s.submit('你好');
    await s.waitFor((p) => p.includes('中断后回答'), 15000, 'next turn works after Ctrl-C');
    // The recovery round's terminal state likewise comes from its own
    // new run_id's run.finished event, not from its streamed answer.
    const nextRun = await nextTerminal();
    assert.equal(nextRun.status, 'ok', `recovery round must really complete, got ${nextRun.status}`);
    assert.ok(nextRun.run_id && interruptedRun.run_id && nextRun.run_id !== interruptedRun.run_id, `each round must start its own run: ${interruptedRun.run_id} / ${nextRun.run_id}`);
    // Wait past the late arrival (~7s after the first request) and prove no execution.
    const untilLate = t0 + 10000 - Date.now();
    if (untilLate > 0) await sleep(untilLate);
    const { readFileSync } = await import('node:fs');
    assert.equal(readFileSync(agents, 'utf8'), 'ORIGINAL-CONTENT-KEEP\n', 'late write must not execute after Ctrl-C');
    assert.equal(up.requests.length, 2, 'hanging request aborted + one recovery request, no tool follow-up');
    assert.ok(!s.capture().includes('LATE-WRITE'), 'late write content must never appear');
  });
  // Inspect the actual ls response; the final prose is controlled by the fixture.
  await withSession({ scripts: [
    { toolCall: { name: 'ls', arguments: JSON.stringify({ path: '.' }) } },
    { text: '目录为空，缺少项目依据，未写入 AGENTS.md。' },
  ] }, async (s, up) => {
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(s.proj), []);
    s.submit('/init');
    await s.waitFor(p => p.includes('未写入 AGENTS.md'), 10000, 'empty project answer');
    assert.equal(up.requests.length, 2);
    const results = up.requests[1]!.messages.filter(m => m.role === 'tool');
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]!.content), /目录为空/);
    assert.deepEqual(readdirSync(s.proj), []);
  });
  // Loop 0250 append: the two sessions above prove a late write does
  // NOT execute. This third session is the positive counterpart: a
  // real local `write` tool call completes inside the turn, the
  // file diff is verifiable on disk, no extra write happens after
  // a settling wait (no late write), and the next round really
  // submits — a fresh upstream request plus an answer, not a
  // spinner and not merely a restored editor.
  const completed = 'ORIGINAL-CONTENT-KEEP\n# 验证命令 npm run verify729\n';
  await withSession({
    scripts: [
      { toolCall: { name: 'read', arguments: JSON.stringify({ path: 'README.md' }) } },
      { toolCall: { name: 'write', arguments: JSON.stringify({ path: 'AGENTS.md', content: completed }) } },
      { text: '已完成 AGENTS.md。' },
      { text: '恢复后回答。' },
    ],
    files: { 'README.md': '# demo — npm run verify729\n', 'AGENTS.md': 'ORIGINAL-CONTENT-KEEP\n' },
  }, async (s, up) => {
    const { readFileSync } = await import('node:fs');
    const agents = join(s.proj, 'AGENTS.md');
    const fileBefore = readFileSync(agents, 'utf8');
    const started = Date.now();
    const initTerminal = await runTerminalProbe(s);
    s.submit('/init');
    await s.waitFor((p) => p.includes('已完成'), 60000, 'init completed with real write');
    assert.ok(Date.now() - started <= 60000);
    const toolResults = up.requests[1]!.messages.filter(m => m.role === 'tool');
    assert.ok(JSON.stringify(toolResults).includes('npm run verify729'), 'README evidence before write');
    assert.equal(readFileSync(agents, 'utf8'), completed, 'the local write tool must really write AGENTS.md');
    assert.equal(up.requests.length, 3, 'read and write + one final request');
    // Actual terminal state from this round's own run.finished event,
    // keyed by its new run_id -- never from the success prose above.
    const initRun = await initTerminal();
    // Settling wait: a late write would change the file or add a
    // request here. Neither may happen.
    await sleep(1500);
    assert.equal(readFileSync(agents, 'utf8'), completed, 'no late write after completion');
    assert.equal(up.requests.length, 3, 'no late follow-up request after completion');
    // Late-write observation, derived not assumed: a late execution
    // would have changed the file or added a follow-up request.
    const lateToolExecuted = readFileSync(agents, 'utf8') !== completed || up.requests.length !== 3;
    const requestsBeforeNext = up.requests.length;
    const nextTerminal = await runTerminalProbe(s);
    s.submit('你好');
    await s.waitFor((p) => p.includes('恢复后回答'), 15000, 'next turn after completion');
    const paneAfterNext = s.capture();
    const measuredAnswer = paneAfterNext.split('\n').find((l) => l.includes('恢复后回答')) ?? '';
    const fileAfter = readFileSync(agents, 'utf8');
    const nextTurnRequestCount = up.requests.length - requestsBeforeNext;
    // The next round's terminal state likewise comes from its own new
    // run_id's run.finished event, not from its streamed answer.
    const nextRun = await nextTerminal();
    assert.ok(initRun.run_id && nextRun.run_id && initRun.run_id !== nextRun.run_id, `each round must start its own run: ${initRun.run_id} / ${nextRun.run_id}`);
    const completionInput = {
      reported: initRun.status,
      fileBefore,
      fileAfter,
      preserved: 'ORIGINAL-CONTENT-KEEP',
      lateToolExecuted,
      nextTurnAnswer: measuredAnswer,
      spinnerVisible: false,
      inputRecovered: true,
      nextTurnRequestCount,
      nextTurnTerminalStatus: nextRun.status,
    };
    const verdict = judgeCompletion(completionInput);
    assert.equal(verdict.status, 'pass', `V3 on real completion: ${verdict.reason}`);
    // The same real file/answer with zero next-round requests must not pass.
    const noRequest = judgeCompletion({ ...completionInput, nextTurnRequestCount: 0 });
    assert.equal(noRequest.status, 'fail', `V3 zero-request on real completion: ${noRequest.reason}`);
    // The pane above streams success prose; if the terminal
    // event had said 'failed' instead, the same evidence must fail.
    const proseButFailed = judgeCompletion({ ...completionInput, reported: 'failed' });
    assert.equal(proseButFailed.status, 'fail', `V3 success-prose-but-failed on real completion: ${proseButFailed.reason}`);
    const nextProseButFailed = judgeCompletion({ ...completionInput, nextTurnTerminalStatus: 'failed' });
    assert.equal(nextProseButFailed.status, 'fail', `V3 next-round success-prose-but-failed on real completion: ${nextProseButFailed.reason}`);
    // A missing terminal event for either round is blocked, never a pass.
    assert.equal(judgeCompletion({ ...completionInput, reported: null }).status, 'blocked', 'missing init terminal must be blocked');
    assert.equal(judgeCompletion({ ...completionInput, nextTurnTerminalStatus: null }).status, 'blocked', 'missing next-round terminal must be blocked');
    assert.ok(up.requests.length - requestsBeforeNext >= 1, 'next round must issue a real request, not just restore input');
  });
});

// T02: /settings edits weak/strong and persists; a NEW session picks it up,
// the current session is not silently rewritten.
test('T02 settings: cancel, save, reopen and preserve existing sessions', async () => {
  await withSession({
    scripts: [
      { text: 'CURRENT-729' }, { text: 'RESUME-729' }, { text: 'NEW-729' },
      { text: 'SWITCH-729' },
      { toolCall: { name: 'delegate', arguments: JSON.stringify({ task: 'Inspect README' }) } },
      { text: 'CHILD-729' }, { text: 'PARENT-729' },
      { status: 403, statusBody: JSON.stringify({ error: { message: 'region unavailable' } }) },
      { text: 'STRONG-729' },
    ],
  }, async (s, up) => {
    const { existsSync, readFileSync, statSync } = await import('node:fs');
    const tiers = join(s.home, '.myos', 'tiers.yaml');
    const open = async () => {
      s.submit('/settings');
      await s.waitFor(p => p.includes('改哪个档位'), 8000, 'tier picker');
      const pane = s.capture();
      assert.ok(pane.includes('weak:') && pane.includes('strong:'));
    };
    const choose = async () => {
      s.key('Enter');
      await s.waitFor(p => p.includes('用哪个模型'), 8000, 'model picker');
      s.key('Enter');
      await s.waitFor(p => p.includes('思考档位？'), 8000, 'thinking picker');
    };
    const ask = async (reply: string, model: string, effort: string) => {
      const n = up.requests.length;
      s.submit('你好');
      await s.waitFor(p => p.includes(reply), 15000, reply);
      assert.equal(up.requests.length, n + 1);
      assert.equal(up.requests[n]!.model, model);
      assert.equal(up.requests[n]!.reasoningEffort, effort);
    };
    await open();
    await choose();
    s.key('Escape');
    await s.waitFor(p => p.includes('已取消') && !p.includes('思考档位？'), 8000, 'cancel');
    assert.ok(!existsSync(tiers));
    await open();
    await choose();
    const rows = s.capture().split('\n').map(l => l.trim().replace(/^[→>]\s*/, '')).filter(l => /^(off|minimal|low|medium|high|xhigh|max)$/.test(l));
    assert.ok(rows.includes('medium'), JSON.stringify(rows));
    for (let i = 0; i < rows.indexOf('medium'); i++) s.key('Down');
    s.key('Enter');
    await s.waitFor(p => p.includes('已保存'), 8000, 'saved');
    const saved = readFileSync(tiers, 'utf8');
    assert.equal(statSync(tiers).mode & 0o777, 0o600);
    assert.ok(saved.includes('strong') && saved.includes('medium'));
    await ask('CURRENT-729', 'meta/muse-ember:floor', 'low');
    // Plain restart would be fresh and use the saved defaults; -c is explicit resume.
    s.restart(['-c']);
    await s.waitFor(READY, 20000, 'ready after restart');
    await open();
    assert.match(s.capture(), /weak:.*gpt-6\.3-astra.*medium/);
    s.key('Down');
    await choose();
    s.key('Escape');
    await s.waitFor(p => p.includes('已取消') && !p.includes('思考档位？'), 8000, 'cancel strong change');
    assert.equal(readFileSync(tiers, 'utf8'), saved);
    await ask('RESUME-729', 'meta/muse-ember:floor', 'low');
    s.submit('/new');
    await sleep(800);
    await ask('NEW-729', 'gpt-6.3-astra', 'medium');
    s.submit('/model weak');
    await s.waitFor(p => p.includes('模型已切到 weak'), 5000, 'explicit switch');
    await ask('SWITCH-729', 'gpt-6.3-astra', 'medium');
    assert.match(s.capture(), /weak\/strong\(gpt-6\.3-astra\) • medium/);
    s.submit('delegate');
    await s.waitFor(p => p.includes('PARENT-729'), 15000, 'child result returned');
    assert.equal(up.requests.length, 7);
    assert.match(JSON.stringify(up.requests[5]!.messages), /Inspect README/);
    assert.equal(up.requests[5]!.model, 'gpt-6.3-astra');
    assert.equal(up.requests[5]!.reasoningEffort, 'medium');
    assert.match(JSON.stringify(up.requests[6]!.messages), /CHILD-729/);
    s.submit('拒绝');
    await s.waitFor(p => p.includes('地区受限'), 10000, 'region rejection for identical tiers');
    assert.ok(s.capture().includes('/model 手动换档'));
    assert.equal(up.requests.length, 8);
    s.key('BSpace');
    s.key('BSpace');
    await open();
    s.key('Down');
    s.key('Enter');
    await s.waitFor(p => p.includes('用哪个模型'), 8000, 'strong model registry');
    s.key('Down');
    s.key('Enter');
    await s.waitFor(p => p.includes('思考档位？'), 8000, 'strong effort');
    s.key('Down');
    s.key('Enter');
    await s.waitFor(p => p.includes('已保存：strong'), 8000, 'strong saved');
    s.restart(['-c']);
    await s.waitFor(READY, 20000, 'ready after saving strong');
    await open();
    assert.match(s.capture(), /weak:.*gpt-6\.3-astra.*medium/);
    assert.match(s.capture(), /strong:.*muse-ember:floor.*low/);
    s.key('Escape');
    await s.waitFor(p => p.includes('已取消'), 8000, 'return to editor');
    s.submit('/model strong');
    await s.waitFor(p => p.includes('模型已切到 strong'), 8000, 'switch to saved strong');
    await ask('STRONG-729', 'meta/muse-ember:floor', 'medium');
  });
});

// T04: a 403 region rejection shows the reason, keeps the input usable,
// never silently retries on a different/cheaper model, and the user can switch manually.
// Real shape: the region reason is only in error.metadata.raw under a
// generic wrapper message; the raw metadata itself must never reach the pane.
// Two independent arms: (A) direct Enter resubmits the restored input
// verbatim on the same tier, (B) manual switch after the same failure.
test('T04 region 403: reason visible, direct Enter retries verbatim, manual switch kept', async () => {
  const denied = { status: 403, statusBody: JSON.stringify({ error: { code: 403, message: 'Provider returned error', metadata: { raw: 'This model is not available in your region.', provider_name: 'Meta' } } }) };
  await withSession({
    scripts: [denied, denied],
    files: { 'README.md': '# demo\n' },
  }, async (s, up) => {
    s.submit('你好');
    await s.waitFor((p) => /failed/.test(p), 15000, 'failure visible');
    const pane = s.capture();
    // The TUI wraps mid-phrase, so compare whitespace-normalized text.
    const flat = pane.replace(/\s+/g, '');
    assert.ok(flat.includes('地区受限'), 'region rejection must say so explicitly, not just 403/region');
    assert.ok(pane.includes('/model strong'), 'manual switch hint must be actionable');
    assert.ok(!flat.includes('Thismodelisnotavailableinyourregion.'), 'raw metadata must not be echoed to the terminal');
    assert.ok(!flat.includes('provider_name'), 'raw metadata keys must not be echoed to the terminal');
    assert.ok(!pane.includes('MYOS_E2E_FAKE_KEY'), 'key env name must not leak');
    assert.equal(up.requests.length, 1, 'no silent retry or model swap');
    // The failed input is restored in the editor; Enter alone resubmits it.
    await s.waitFor(p => p.split('\n').slice(-8).some(l => l.includes('你好')), 3000, 'restored input in the editor');
    s.key('Enter');
    await until(() => up.requests.length === 2, 15000, 'verbatim retry request');
    assert.equal(up.requests[1]!.model, up.requests[0]!.model, 'verbatim retry must not swap models');
    assert.equal(lastUserText(up.requests[1]!), '你好', 'verbatim retry carries the restored input unchanged');
    await sleep(600);
    assert.equal(up.requests.length, 2, 'the retry is one request only');
    assert.ok(!s.capture().replace(/\s+/g, '').includes('Thismodelisnotavailableinyourregion.'), 'raw metadata must not leak on the retry either');
  });
  await withSession({
    scripts: [denied, { text: '换档后好的' }],
    files: { 'README.md': '# demo\n' },
  }, async (s, up) => {
    s.submit('你好');
    await s.waitFor((p) => /failed/.test(p), 15000, 'failure visible');
    assert.equal(up.requests.length, 1);
    // The restored input still sits in the editor: clear it first, or the
    // slash command would be appended to it and never run.
    await s.waitFor(p => p.split('\n').slice(-8).some(l => l.includes('你好')), 3000, 'restored input in the editor');
    s.key('BSpace');
    s.key('BSpace');
    s.submit('/model strong');
    await sleep(600);
    s.submit('你好');
    await s.waitFor((p) => p.includes('换档后好的'), 15000, 'answered after manual switch');
    assert.equal(up.requests.length, 2, 'second turn is the manual one only');
    assert.equal(up.requests[0]!.model, 'meta/muse-ember:floor');
    assert.equal(up.requests[1]!.model, 'gpt-6.3-astra', 'actually switched to strong');
    const last = up.requests[1]!.messages.filter(m => m.role === 'user').at(-1);
    assert.match(JSON.stringify(last), /你好/);
  });
  // Ordinary 403 (no region wording anywhere): the pane may show the
  // refusal, but must never claim a regional restriction or suggest
  // the region-only manual switch.
  await withSession({
    scripts: [{ status: 403, statusBody: JSON.stringify({ error: { message: 'Permission denied for this API key', type: 'permission_error', code: 'permission_denied' } }) }],
    files: { 'README.md': '# demo\n' },
  }, async (s, up) => {
    s.submit('你好');
    await s.waitFor((p) => /failed/.test(p), 15000, 'plain 403 visible');
    const pane = s.capture();
    const flat = pane.replace(/\s+/g, '');
    assert.ok(flat.includes('Permissiondenied'), 'plain refusal reason must be readable');
    assert.ok(!flat.includes('地区受限') && !flat.includes('地区'), 'plain 403 must not claim a region restriction');
    assert.ok(!flat.includes('不会自动切换'), 'plain 403 must not carry the region-only switch hint');
    assert.equal(up.requests.length, 1);
  });
});
