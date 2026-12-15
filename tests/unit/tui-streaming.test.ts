// Streaming callback regressions through the real plain REPL: scripted
// onProgress/onTool callbacks drive startPlain in a child process, so the
// pairing and final-answer logic is exercised as the product runs it rather
// than as a helper in isolation. The fullscreen TUI shares these helpers;
// its blocks timeline is covered by the helper tests in tui-interaction.
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLAIN = new URL('../../src/tui/plain.ts', import.meta.url).pathname;

function runPlain(childBody: string, input: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'plain-stream-'));
  const child = join(dir, 'child.mjs');
  writeFileSync(child, `import { startPlain } from 'file://${PLAIN}';\n${childBody}\n`);
  const r = spawnSync(process.execPath, ['--experimental-strip-types', child], {
    input, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(r.status, 0, `plain child failed: ${(r.stderr ?? '').slice(-800)}`);
  return r.stdout ?? '';
}

test('plain: final answer after a tool block is never split or lost', () => {
  // Text before the tool, then no delta after it: the committed answer
  // must appear whole after the tool phase line, not as a suffix only.
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool, onToolResult) => {
        onDelta('结论');
        onTool('read', JSON.stringify({ path: 'A' }), 'a1');
        onTool('ls');
        onTool('read', JSON.stringify({ path: 'B' }), 'b1');
        onToolResult('read', 'A-result', false, undefined);
        return { ok: true, text: '结论：42' };
      },
    });
  `, 'hi\n');
  assert.ok(out.includes('结论：42'), `final answer lost or split: ${JSON.stringify(out)}`);
});

test('plain: indented purpose chunks print the final body exactly once', () => {
  // The watch holds back a trailing line whose use is not decided (see
  // streamDisplayText): the first two deltas carry the body up to the
  // held-back tail, then only the next line. The committed answer
  // extends the trailing text, so nothing may be reprinted: the body
  // appears exactly once.
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, _onTool) => {
        onDelta('结论：42');
        onDelta('\\n补充说明');
        return { ok: true, text: '结论：42\\n补充说明' };
      },
    });
  `, 'hi\n');
  assert.equal(out.split('结论：42').length - 1, 1, `the final body must appear exactly once: ${JSON.stringify(out)}`);
  assert.ok(out.includes('结论：42' + String.fromCharCode(10) + '补充说明'), JSON.stringify(out));
});

test('plain: a progress suffix continues the streamed sentence without splitting it', () => {
  // The committed public sentence streamed only its prefix before
  // the tool slot appeared; the watch carries the exact suffix and
  // marks it as a continuation. Plain mode must write it inline,
  // verbatim, so the sentence reads whole on one line, before the
  // tool phase line.
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool) => {
        onDelta('已确认前两份');
        onTool('read', JSON.stringify({ path: 'A' }), 'a1', '核对第三份配置', '配置一致。', true);
        return { ok: true, text: 'done' };
      },
    });
  `, 'hi\n');
  assert.ok(out.includes('已确认前两份配置一致。'), `the suffix must continue the streamed prefix: ${JSON.stringify(out)}`);
  assert.ok(!out.includes('\n配置一致。'), `the suffix must not open its own paragraph: ${JSON.stringify(out)}`);
  assert.ok(out.indexOf('已确认前两份配置一致。') < out.indexOf('核对第三份配置'), `progress must sit before the tool stage: ${JSON.stringify(out)}`);
});

test('plain: separate tool rounds can share a progress suffix', () => {
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool) => {
        onDelta('第一份');
        onTool('read', '{}', 'a', '检查第一份', '配置一致。', true);
        onDelta('第二份');
        onTool('read', '{}', 'b', '检查第二份', '配置一致。', true);
        return { ok: true, text: 'done' };
      },
    });
  `, 'hi\n');
  for (const text of ['第一份配置一致。', '第二份配置一致。']) assert.equal(out.split(text).length, 2, out);
});

test('plain: a progress suffix keeps its leading word space', () => {
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool) => {
        onDelta('Confirmed the first');
        onTool('read', JSON.stringify({ path: 'A' }), 'a1', undefined, ' two configs match.', true);
        return { ok: true, text: 'done' };
      },
    });
  `, 'hi\n');
  assert.ok(out.includes('Confirmed the first two configs match.'), `the space at the cut must survive: ${JSON.stringify(out)}`);
});

test('plain: anonymous slot updates do not create phases or split text', () => {
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool) => {
        onDelta('start');
        onTool('bash', undefined, undefined, undefined, undefined, undefined, { status: 'running' });
        onDelta('end');
        return { ok: true, text: 'startend' };
      },
    });
  `, 'hi\n');
  assert.doesNotMatch(out, /⏺ 处理中/);
  assert.match(out, /startend/);
});

test('plain: argument fill for a known call id updates it instead of duplicating it', () => {
  // The live watch reports the call without arguments; the transcript
  // rescan later fills them. The second report must update the same
  // call, so it stays one (neutral, purposeless) phase line and its
  // argument never reaches the folded line.
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool) => {
        onTool('read', undefined, 'a1');
        onTool('read', JSON.stringify({ path: 'A' }), 'a1');
        onDelta('done');
        return { ok: true, text: 'done' };
      },
    });
  `, 'hi\n');
  const lines = out.split('\n').filter((l) => l.includes('⏺ 处理中'));
  assert.equal(lines.length, 1, `one call must stay one phase line: ${JSON.stringify(out)}`);
  assert.ok(!out.includes('⏺ read'), `purposeless folded line must name no tool: ${JSON.stringify(out)}`);
});

test('plain: the first purpose prints immediately, before the turn ends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plain-stream-'));
  const child = join(dir, 'child.mjs');
  writeFileSync(child, `import { startPlain } from 'file://${PLAIN}';
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool) => {
        onTool('read', JSON.stringify({ path: 'A' }), 'a1', '排查旧会话为什么继承了旧档位');
        await new Promise((r) => setTimeout(r, 600));
        onDelta('done');
        return { ok: true, text: 'done' };
      },
    });
  `);
  const proc = spawn(process.execPath, ['--experimental-strip-types', child]);
  let out = '';
  proc.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
  proc.stdin.end('hi\n');
  const deadline = Date.now() + 10000;
  while (!out.includes('排查旧会话为什么继承了旧档位') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(out.includes('排查旧会话为什么继承了旧档位'), `purpose must print while the turn is still running: ${JSON.stringify(out)}`);
  assert.equal(proc.exitCode, null, 'purpose must arrive before the ask returns');
  assert.ok(!out.includes('done'), 'purpose must arrive before any answer text');
  await new Promise((resolve, reject) => { proc.once('exit', resolve); proc.once('error', reject); });
  assert.ok(out.includes('done'));
});

test('plain: late tool failure after final text does not split the answer', () => {
  // Reviewer reproduction: a read(A) call, then the first half of the
  // final text streams, then the transcript rescan reports read(A)
  // failed. The failure line is a new tool block, so the committed
  // answer must appear whole after it, never as a bare suffix.
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool, onToolResult) => {
        onTool('read', JSON.stringify({ path: 'A' }), 'a1');
        onDelta('结论');
        onToolResult('read', 'boom', true, 'a1');
        return { ok: true, text: '结论：42' };
      },
    });
  `, 'hi\n');
  const failedAt = out.indexOf('failed');
  const answerAt = out.indexOf('结论：42');
  assert.ok(failedAt >= 0, `late failure must stay visible: ${JSON.stringify(out)}`);
  assert.ok(answerAt > failedAt, `committed answer must follow the failure whole, never split: ${JSON.stringify(out)}`);
  assert.ok(out.indexOf('结论：42', failedAt) === answerAt, 'answer must not also appear split before the failure');
});

test('plain: slash ask late tool failure also keeps the answer whole', () => {
  // Same late-failure shape through the slash path, which shares the
  // turn-ending logic with ordinary input.
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool, onToolResult) => {
        onTool('read', JSON.stringify({ path: 'A' }), 'a1');
        onDelta('结论');
        onToolResult('read', 'boom', true, 'a1');
        return { ok: true, text: '结论：42' };
      },
    });
  `, '/init\n');
  const failedAt = out.indexOf('failed');
  const answerAt = out.indexOf('结论：42');
  assert.ok(failedAt >= 0, `slash late failure must stay visible: ${JSON.stringify(out)}`);
  assert.ok(answerAt > failedAt, `slash committed answer must follow the failure whole: ${JSON.stringify(out)}`);
});

test('plain: slash ask also completes the committed answer', () => {
  // /init drives the ask through the slash path; it must reconcile the
  // committed answer the same way as an ordinary message.
  const out = runPlain(`
    await startPlain({
      title: 'T', home: '/tmp',
      ask: async (_text, onDelta, _sig, onTool) => {
        onDelta('结论');
        onTool('read', JSON.stringify({ path: 'A' }), 'a1');
        return { ok: true, text: '结论：42' };
      },
    });
  `, '/init\n');
  assert.ok(out.includes('结论：42'), `slash final answer lost: ${JSON.stringify(out)}`);
});
