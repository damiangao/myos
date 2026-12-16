// TUI habits aligned with pi: command completion, tool lines, footer
import { test } from 'node:test';
import assert from 'node:assert';
import { SlashAutocomplete, statusLine, toolLine, SLASH_COMMANDS } from '../../src/tui/interaction.ts';

test('打 / 时补全斜杠命令，打空格后不再弹', async () => {
  const p = new SlashAutocomplete();
  const all = await p.getSuggestions(['/'], 0, 1);
  assert.equal(all?.items.length, SLASH_COMMANDS.length);

  const m = await p.getSuggestions(['/mo'], 0, 3);
  assert.deepEqual(m?.items.map((i) => i.value), ['model']);

  assert.equal(await p.getSuggestions(['/model st'], 0, 9), null, '写参数时不该再弹命令');
  assert.equal(await p.getSuggestions(['帮我看看'], 0, 4), null, '不是斜杠开头就不补全');
});

test('补全后补上一个空格，可以直接接参数', async () => {
  const p = new SlashAutocomplete();
  const r = p.applyCompletion(['/mo'], 0, 3, { value: 'model', label: '/model' });
  assert.deepEqual(r.lines, ['/model ']);
  assert.equal(r.cursorCol, 7);
});

test('工具行带名字与关键参数，过长会截断', () => {
  assert.equal(toolLine('grep', '{"pattern":"createRegistry"}'), '⏺ grep  "pattern":"createRegistry"');
  assert.equal(toolLine('ls'), '⏺ ls');
  assert.ok(toolLine('read', 'x'.repeat(400)).length <= 130, '参数过长要截断');
});

test('状态行包含目录、模型与档位', () => {
  assert.equal(statusLine({ dir: 'relay-forge', model: 'weak(deepseek-flash)', thinking: 'max' }), 'relay-forge · weak(deepseek-flash) · thinking max');
  assert.equal(statusLine({ dir: 'x' }), 'x');
});

// Tool result pairing: exact id wins, no-id falls back in call order within
// the current turn only, and an unknown id never falls back to name matching.
test('tool result pairing: same-name interleaving and unknown ids', async () => {
  const { findToolResultTarget } = await import('../../src/tui/interaction.ts');
  const calls = [
    { name: 'read', args: '{"path":"A"}', callId: 'a1' },
    { name: 'ls' },
    { name: 'read', args: '{"path":"B"}', callId: 'b1' },
  ];
  // First read result without an id pairs with A, not B.
  const first = findToolResultTarget(calls, 'read', undefined);
  assert.equal(first?.callId, 'a1');
  first!.result = { text: 'A-result', isError: false };
  // Next no-id read pairs with B.
  assert.equal(findToolResultTarget(calls, 'read', undefined)?.callId, 'b1');
  // Unknown id pairs with nothing, even though the name matches.
  assert.equal(findToolResultTarget(calls, 'read', 'unknown-id'), undefined);
  // Out-of-order results with ids pair exactly.
  const parallel = [
    { name: 'read', args: '{"path":"a"}', callId: 'p1' },
    { name: 'read', args: '{"path":"b"}', callId: 'p2' },
  ];
  const hit = findToolResultTarget(parallel, 'read', 'p2');
  assert.equal(hit?.callId, 'p2');
  hit!.result = { text: 'B', isError: false };
  // A new turn searches only its own calls: previous pending calls are unseen.
  assert.equal(findToolResultTarget([], 'read', undefined), undefined);
  assert.equal(findToolResultTarget([{ name: 'read', callId: 'old' }], 'read', 'old')?.callId, 'old');
});

test('final answer reconciles against post-tool text only', async () => {
  const { finalTextAction, finalTextToAppend } = await import('../../src/tui/interaction.ts');
  // Pre-tool text is progress; with no closing delta the whole committed
  // answer is appended after the tool, never split as a suffix.
  assert.deepEqual(finalTextAction('结论：42', ''), { kind: 'append', text: '结论：42' });
  assert.equal(finalTextToAppend('结论：42', ''), '结论：42');
  assert.deepEqual(finalTextAction('结论：42', '结论：42'), { kind: 'none' });
  assert.deepEqual(finalTextAction('结论：42', '结论'), { kind: 'append', text: '：42' });
  assert.deepEqual(finalTextAction('结论：42', '结论：42-extra'), { kind: 'none' });
  assert.deepEqual(finalTextAction('结论：42', 'diverged'), { kind: 'replace', text: '结论：42' });
  assert.equal(finalTextToAppend('结论：42', 'diverged'), '结论：42');
  assert.equal(finalTextToAppend('', '结论'), '');
});

test('15 same-name calls pair correctly in call order after Ctrl+O expansion', async () => {
  const { findToolResultTarget, expandedGroupText } = await import('../../src/tui/interaction.ts');
  const calls: { name: string; args: string; callId: string; result?: { text: string; isError: boolean } }[] = Array.from({ length: 15 }, (_, i) => ({ name: 'read', args: `{"path":"f${i}"}`, callId: `c${i}` }));
  // Results arrive reversed and out of order, keyed by id.
  for (let i = 14; i >= 0; i--) {
    const hit = findToolResultTarget(calls, 'read', `c${i}`);
    assert.equal(hit?.callId, `c${i}`);
    hit!.result = { text: `result-${i}`, isError: false };
  }
  for (let i = 0; i < 15; i++) assert.equal(calls[i]!.result?.text, `result-${i}`);
  const expanded = expandedGroupText('read', calls);
  let prev = -1;
  for (let i = 0; i < 15; i++) {
    const at = expanded.indexOf(`id=c${i}`);
    assert.ok(at > prev, `expanded order is call order at ${i}`);
    assert.ok(expanded.includes(`result-${i}`), `result ${i} stays attached`);
    prev = at;
  }
});

test('expanded view keeps full call parameters', async () => {
  const { expandedGroupText, toolResultLine } = await import('../../src/tui/interaction.ts');
  const longArgs = JSON.stringify({ content: 'x'.repeat(300) });
  const expanded = expandedGroupText('write', [{ name: 'write', args: longArgs, callId: 'w1', result: { text: 'ok', isError: false } }]);
  assert.ok(expanded.includes(longArgs), 'expanded args must not be truncated');
  const line = toolResultLine('write', 'ok', false, true, longArgs, 'w1');
  assert.ok(line.includes(longArgs), 'expanded tool line keeps full args');
});

// A purposeless phase line is neutral only: no tool name, no path, no
// statistics (those live in the expanded view). Tool names, paths and
// counts are not progress purposes and must never be dressed up as one.
test('toolPhase without a purpose is a neutral line with no tool or path', async () => {
  const { toolPhase, toolGroupLine, expandedGroupText } = await import('../../src/tui/interaction.ts');
  for (const line of [
    toolPhase('read', '{"path":"src/cli.ts"}'),
    toolPhase('ls'),
    toolPhase('read'),
    toolPhase('read', 'not-json'),
    toolPhase('grep', '{"pattern":"createRegistry"}'),
    toolPhase('bash', '{"command":"rm -rf /"}'),
    toolPhase('write', '{"path":"a.txt","content":"SECRET-BODY"}'),
  ]) {
    assert.equal(line, '⏺ 处理中…');
    assert.ok(!/read|grep|bash|write|ls|src\/cli|createRegistry|SECRET/.test(line), `neutral line must name no tool or path: ${line}`);
  }
  const calls = Array.from({ length: 15 }, (_, i) => ({ name: 'read', args: `{"path":"f${i}"}` }));
  assert.equal(toolGroupLine('read', calls), '⏺ 处理中…');
  assert.equal(toolGroupLine('read', calls.slice(0, 3)), '⏺ 处理中…');
  assert.ok(!toolGroupLine('read', calls).includes('×15') && !toolGroupLine('read', calls).includes('lines') && !toolGroupLine('read', calls).includes('f0'), 'folded line carries no statistics or targets');
  const failed = [...calls.slice(0, 3), { name: 'read', args: '{}', result: { text: 'boom', isError: true } }];
  assert.match(toolGroupLine('read', failed), /failed/);
  const expanded = expandedGroupText('read', [
    { name: 'read', args: '{"path":"a"}', callId: 'c2', result: { text: 'B\nsecond', isError: false } },
    { name: 'read', args: '{"path":"b"}', callId: 'c1', result: { text: 'A\nfirst\nthird', isError: false } },
  ]);
  assert.ok(expanded.indexOf('c2') < expanded.indexOf('c1'), 'expanded order is call order');
  assert.match(expanded, /\(2 lines, \d+ bytes\)/, 'expanded keeps statistics');
  assert.match(expanded, /\(3 lines, \d+ bytes\)/, 'expanded keeps both statistics');
  assert.ok(expanded.includes('"path":"b"') && expanded.includes('"path":"a"'), 'expanded keeps parameters');
});

// A stated purpose replaces the tool listing: the collapsed line is the
// sentence alone (no tool name, path or count), stages split on purpose
// change even for the same tool, and failures stay visible on it.
test('purpose replaces the tool listing and stages split on purpose change', async () => {
  const { toolGroupLine, expandedGroupText, sameStage } = await import('../../src/tui/interaction.ts');
  const stage = [
    { name: 'read', args: '{"path":"A.txt"}', callId: 'a1', purpose: '核对三份配置文件的来源', result: { text: 'A', isError: false } },
    { name: 'bash', args: '{"command":"echo hi"}', callId: 'b1', purpose: '核对三份配置文件的来源', result: { text: 'hi', isError: false } },
  ];
  const line = toolGroupLine('read', stage);
  assert.equal(line, '⏺ 核对三份配置文件的来源');
  assert.ok(!line.includes('read') && !line.includes('bash') && !line.includes('A.txt') && !/×|lines|bytes|等 \d+ 个/.test(line), `purpose line must carry no tool listing: ${line}`);
  assert.ok(sameStage('核对三份配置文件的来源', 'read', '核对三份配置文件的来源', 'bash'), 'same purpose, different tools: one stage');
  assert.ok(!sameStage('核对三份配置文件的来源', 'read', '换一个目的', 'read'), 'purpose change splits even the same tool');
  assert.ok(!sameStage('核对三份配置文件的来源', 'read', undefined, 'read'), 'purposeless call never merges into a purpose stage');
  assert.ok(sameStage(undefined, 'read', undefined, 'read'), 'legacy same-tool merge without purposes');
  assert.ok(!sameStage(undefined, 'read', undefined, 'bash'), 'legacy merge needs the same tool');
  const failed = [{ ...stage[0], result: { text: 'boom', isError: true } }];
  assert.match(toolGroupLine('read', failed), /核对三份配置文件的来源.*failed/);
  const expanded = expandedGroupText('read', stage);
  assert.ok(expanded.startsWith('⏺ 核对三份配置文件的来源\n'), 'expanded stage is headed by its purpose');
  assert.ok(expanded.indexOf('⏺ read') < expanded.indexOf('⏺ bash'), 'expanded keeps each call own tool name');
  assert.ok(expanded.includes('A.txt') && expanded.includes('echo hi'), 'expanded keeps call parameters');
});

test('expanded tool result keeps parameters, call id and statistics', async () => {
  const { toolResultLine } = await import('../../src/tui/interaction.ts');
  const text = toolResultLine('read', 'hello\nworld', false, true, '{"path":"a"}', 'call-9');
  const lines = text.split('\n');
  assert.match(lines[0]!, /⏺ read/);
  assert.ok(lines[0]!.includes('{"path":"a"}'), 'the header keeps the action object');
  assert.ok(lines[1]!.includes('id=call-9'), 'the metadata line keeps the call id');
  assert.match(lines[1]!, /\(2 lines, \d+ bytes\)/, 'the metadata line keeps statistics');
  assert.ok(text.includes('hello') && text.includes('world'));
});

// Expanded partitioning: each call is a header plus a metadata line
// (call id and statistics), never a single same-weight line; result
// lines share one uniform indent across the first and later calls.
test('expanded sections partition header, metadata and result with uniform indent', async () => {
  const { expandedCallSections, expandedSectionMeta, expandedGroupDetails } = await import('../../src/tui/interaction.ts');
  const calls = [
    { name: 'read', args: '{"path":"A.ts"}', callId: 'c1', result: { text: 'first\nsecond', isError: false } },
    { name: 'bash', args: '{"command":"exit 1"}', callId: 'c2', result: { text: 'boom', isError: true } },
    { name: 'ls', args: '{}' },
  ];
  const sections = expandedCallSections('read', calls);
  assert.equal(sections.length, 3);
  assert.equal(sections[0]?.name, 'read');
  assert.equal(sections[0]?.pending, false);
  assert.equal(sections[2]?.pending, true);
  assert.equal(sections[1]?.isError, true);
  assert.ok(expandedSectionMeta(sections[0]!).includes('id=c1'));
  assert.match(expandedSectionMeta(sections[0]!), /\(2 lines, \d+ bytes\)/);
  assert.equal(expandedSectionMeta(sections[2]!), 'pending');
  const details = expandedGroupDetails('read', calls);
  const lines = details.split('\n');
  // Header first, metadata second, result lines after, blank line
  // between calls: the first and later calls partition identically.
  assert.ok(lines[0]!.startsWith('⏺ read'));
  assert.ok(lines[1]!.startsWith('  id=c1'));
  assert.ok(lines[2]!.startsWith('   first') && lines[3]!.startsWith('   second'));
  assert.equal(lines[4], '', 'a blank line separates calls');
  assert.ok(lines[5]!.startsWith('⏺ bash'));
  assert.ok(lines[5]!.includes('failed'));
  assert.ok(lines[6]!.startsWith('  id=c2'));
  const indents = lines.filter((l) => l.startsWith('   ') && l.trim()).map((l) => l.length - l.trimStart().length);
  assert.ok(indents.length >= 3 && indents.every((n) => n === 3), `every result line shares one indent: ${indents.join(',')}`);
});

// Stage status is event-driven only: the current stage animates, a
// superseded stage with no paired result is awaiting (never done), a
// settled stage with no result is interrupted, and a paired failure is
// always visible. No status claims a result that has not arrived, and
// no percentage is invented anywhere.
test('stageStatus and stageTitleLine distinguish running, awaiting, done, failed and interrupted', async () => {
  const { stageStatus, stageTitleLine, expandedGroupDetails, STAGE_RUNNING_FRAMES } = await import('../../src/tui/interaction.ts');
  const pending = [{ name: 'read', purpose: '核对三份配置文件的来源' }];
  const done = [{ name: 'read', purpose: '核对三份配置文件的来源', result: { text: 'A', isError: false } }];
  const failed = [{ name: 'read', purpose: '核对三份配置文件的来源', result: { text: 'boom', isError: true } }];
  const mixed = [...failed, { name: 'bash', purpose: '核对三份配置文件的来源' }];
  // Only the current stage of a live turn is running.
  assert.equal(stageStatus(pending), 'running');
  assert.equal(stageTitleLine('read', pending, { frame: STAGE_RUNNING_FRAMES[0] }), '◐ 核对三份配置文件的来源');
  // A superseded stage whose result has not paired yet is awaiting, not done.
  assert.equal(stageStatus(pending, { advanced: true }), 'awaiting');
  assert.equal(stageTitleLine('read', pending, { advanced: true }), '… 核对三份配置文件的来源');
  assert.ok(!stageTitleLine('read', pending, { advanced: true }).includes('已完成'), 'unconfirmed results must not pretend success');
  // Once the turn ends, the same stage is interrupted instead.
  assert.equal(stageStatus(pending, { settled: true }), 'interrupted');
  assert.equal(stageTitleLine('read', pending, { settled: true }), '⏸ 核对三份配置文件的来源');
  // Paired results decide done/failed regardless of the flags.
  assert.equal(stageStatus(done), 'done');
  assert.equal(stageTitleLine('read', done), '✓ 核对三份配置文件的来源');
  assert.ok(!stageTitleLine('read', done).includes('已完成'), 'completed stages use a compact marker, not a verbose status word');
  assert.equal(stageStatus(done, { advanced: true, settled: true }), 'done');
  assert.equal(stageStatus(failed), 'failed');
  assert.equal(stageTitleLine('read', failed), '✗ 核对三份配置文件的来源 failed');
  assert.equal(stageStatus(mixed), 'failed', 'a paired failure is never hidden behind running');
  // A purposeless stage names its real tool with one small marker in
  // every state: a bare marker alone would identify no call at all.
  assert.equal(stageTitleLine('read', [{ name: 'read' }], { frame: STAGE_RUNNING_FRAMES[0] }), '◐ read');
  assert.equal(stageTitleLine('read', [{ name: 'read' }], { advanced: true }), '… read');
  assert.equal(stageTitleLine('read', [{ name: 'read' }], { settled: true }), '⏸ read');
  assert.equal(stageTitleLine('read', [{ name: 'read', result: { text: 'ok', isError: false } }]), '✓ read');
  assert.equal(stageTitleLine('read', [{ name: 'read', result: { text: 'boom', isError: true } }]), '✗ read failed');
  for (const line of [
    stageTitleLine('read', [{ name: 'read' }]),
    stageTitleLine('read', [{ name: 'read', result: { text: 'ok', isError: false } }]),
  ]) {
    assert.ok(!line.includes('处理中') && !line.includes('已完成'), `purposeless title carries no separate verbose status: ${line}`);
    assert.ok(line.trim() !== '✓' && line.trim() !== '◐', `purposeless title is never a bare marker: ${line}`);
  }
  // Titles still name no tool, path or statistic and invent no percentage.
  for (const line of [stageTitleLine('read', pending), stageTitleLine('read', pending, { advanced: true }), stageTitleLine('read', done), stageTitleLine('read', failed)]) {
    assert.ok(!/read|bash|lines|bytes|%/.test(line), `status title must stay tool-free and percentage-free: ${line}`);
  }
  // Details under the persistent title carry the calls without repeating it.
  const details = expandedGroupDetails('read', [
    { name: 'read', args: '{"path":"A.txt"}', callId: 'a1', purpose: '核对三份配置文件的来源', result: { text: 'A-body', isError: false } },
  ]);
  assert.ok(details.includes('⏺ read') && details.includes('id=a1') && details.includes('A-body'), 'details keep the paired call and result');
  assert.ok(!details.includes('核对三份配置文件的来源'), 'details must not repeat the title purpose');
});

// Model name in the footer: include the tier when it matches, otherwise provider/model
test('modelLabel 优先显示档位', async () => {
  const { modelLabel } = await import('../../src/tui/interaction.ts');
  const profile = { tiers: { weak: { provider: 'deepseek', model: 'deepseek-flash' }, strong: { provider: 'nexus-codex', model: 'gpt-6.2-sol' }, local: null } };
  assert.equal(modelLabel(profile, { provider: 'deepseek', modelId: 'deepseek-flash' }), 'weak(deepseek-flash)');
  assert.equal(modelLabel(profile, { provider: 'nexus-codex', modelId: 'gpt-6.2-sol' }), 'strong(gpt-6.2-sol)');
  assert.equal(modelLabel(profile, { provider: 'nexus-opus', modelId: 'claude-opus-5-5' }), 'nexus-opus/claude-opus-5-5');
  assert.equal(modelLabel(profile, undefined), undefined);
});

// Per-call live state: a call shows its own pending/running/result state,
// never claims success without a paired result, and an error stays failed.
test('callState never reports success before a result and labels live states', async () => {
  const { callState, callStateLabel, STAGE_RUNNING_FRAMES } = await import('../../src/tui/interaction.ts');
  assert.equal(callState({ name: 'read', liveStatus: 'pending' }), 'pending');
  assert.equal(callState({ name: 'read', liveStatus: 'running' }), 'running');
  assert.equal(callState({ name: 'read', liveStatus: 'done' }), 'awaiting', 'slot done without a result is not success');
  assert.equal(callState({ name: 'read', liveStatus: 'done' }, { advanced: true }), 'awaiting');
  assert.equal(callState({ name: 'read' }, { settled: true }), 'interrupted');
  assert.equal(callState({ name: 'read', result: { text: 'ok', isError: false } }), 'done');
  assert.equal(callState({ name: 'read', result: { text: 'boom', isError: true } }), 'failed');
  assert.equal(callState({ name: 'read', result: { text: 'ok', isError: false } }, { settled: true }), 'done');
  assert.equal(callStateLabel('running', STAGE_RUNNING_FRAMES[1]), '◓');
  assert.equal(callStateLabel('done'), '✓');
  assert.equal(callStateLabel('failed'), '✗ failed');
  assert.equal(callStateLabel('awaiting'), '…');
  assert.equal(callStateLabel('pending'), '…');
  assert.equal(callStateLabel('interrupted'), '⏸');
});

// Each call header carries its parameters and individual live status;
// collapsed headers compact long arguments while expanded ones keep all.
test('callHeaderText shows parameters and per-call status, compact vs full args', async () => {
  const { callHeaderText, compactCallArgs } = await import('../../src/tui/interaction.ts');
  const longArgs = JSON.stringify({ path: 'a.ts', content: 'x'.repeat(200) });
  const collapsed = callHeaderText({ name: 'write', args: longArgs, callId: 'w1', liveStatus: 'running' }, { expanded: false });
  assert.ok(collapsed.startsWith('⏺ write '), collapsed);
  assert.match(collapsed, /[◐◓◑◒]/, 'running header carries a compact rotating marker');
  assert.ok(collapsed.includes('…'), 'collapsed header compacts long arguments');
  const expanded = callHeaderText({ name: 'write', args: longArgs, callId: 'w1', liveStatus: 'running' }, { expanded: true });
  assert.ok(expanded.includes(longArgs), 'expanded header shows full arguments');
  const failed = callHeaderText({ name: 'bash', args: '{"command":"exit 1"}', result: { text: 'boom', isError: true } }, { expanded: false });
  assert.ok(failed.includes('failed'), failed);
  assert.equal(compactCallArgs('{ "a":   1 }', 100), '{ "a": 1 }');
});

// Collapsed call bodies show the latest 4 lines of available output (live
// or settled); expanded views can use the full output text.
test('callPreviewLines keeps the latest four lines and settles empty results', async () => {
  const { callPreviewLines, availableOutputText, outputTextLines, tailOutputLines } = await import('../../src/tui/interaction.ts');
  const running = { name: 'read', liveOutput: Array.from({ length: 7 }, (_, i) => `L${i + 1}`).join('\n') };
  assert.deepEqual(callPreviewLines(running), ['L4', 'L5', 'L6', 'L7']);
  assert.deepEqual(tailOutputLines('a\nb\nc\nd\ne\n', 4), ['b', 'c', 'd', 'e']);
  const settled = { name: 'read', liveOutput: 'old live', result: { text: 'R1\nR2\nR3\nR4\nR5', isError: false } };
  assert.equal(availableOutputText(settled), 'R1\nR2\nR3\nR4\nR5', 'the settled result wins over running output');
  assert.deepEqual(callPreviewLines(settled), ['R2', 'R3', 'R4', 'R5']);
  assert.deepEqual(outputTextLines('R1\nR2\n'), ['R1', 'R2']);
  assert.deepEqual(callPreviewLines({ name: 'read', result: { text: '', isError: false } }), ['(无文本输出)']);
  assert.deepEqual(callPreviewLines({ name: 'read', result: { text: 'only', isError: true } }), ['only']);
  assert.deepEqual(callPreviewLines({ name: 'read', liveOutput: '' }), [], 'no running output yet shows no fabricated lines');
});

// Duplicate results for an already-settled call id never target another
// same-name call; the TUI ignores them by exact id.
test('findToolResultTarget never pairs a duplicate result with a sibling', async () => {
  const { findToolResultTarget } = await import('../../src/tui/interaction.ts');
  const calls: { name: string; callId: string; result?: { text: string; isError: boolean } }[] = [
    { name: 'read', callId: 'a1' },
    { name: 'read', callId: 'b1' },
  ];
  const first = findToolResultTarget(calls, 'read', 'a1');
  assert.equal(first?.callId, 'a1');
  first!.result = { text: 'A', isError: false };
  assert.equal(findToolResultTarget(calls, 'read', 'a1'), undefined, 'a repeated id is not a fresh target');
  assert.equal(findToolResultTarget(calls, 'read', 'b1')?.callId, 'b1', 'the sibling stays paireable');
  assert.equal(findToolResultTarget(calls, 'read', 'unknown'), undefined, 'unknown id never falls back to name');
});

// Ctrl+Enter is a real editor newline binding where the terminal reports it;
// plain Enter remains submit.
test('ctrlCAction aborts an active turn and exits while idle', async () => {
  const { ctrlCAction } = await import('../../src/tui/interaction.ts');
  assert.equal(ctrlCAction(true), 'abort');
  assert.equal(ctrlCAction(false), 'exit');
});

test('Ctrl+Enter is installed as an editor newline binding', async () => {
  const { TUI_NEWLINE_KEYS, installTuiKeybindings } = await import('../../src/tui/keybindings.ts');
  assert.ok(TUI_NEWLINE_KEYS.includes('ctrl+enter'));
  installTuiKeybindings();
  const { getKeybindings, matchesKey } = await import('@earendil-works/pi-tui');
  const kb = getKeybindings();
  assert.ok(kb.matches('\x1b[13;5u', 'tui.input.newLine'), 'Kitty CSI-u Ctrl+Enter inserts a newline');
  assert.ok(kb.matches('\x1b[27;5;13~', 'tui.input.newLine'), 'xterm modifyOtherKeys Ctrl+Enter inserts a newline');
  assert.ok(matchesKey('\x1b[13;5u', 'ctrl+enter'));
  assert.ok(!kb.matches('\r', 'tui.input.newLine'), 'plain Enter remains submit, not newline');
});

// Goal startup compacts to one line with the objective once, remaining time
// and continuation count; /goal status stays detailed and goal round echoes
// never repeat the objective.
test('compactGoalStart and goalRoundDisplay keep goal startup compact and status detailed', async () => {
  const { compactGoalStart, goalRoundDisplay } = await import('../../src/tui/interaction.ts');
  const full = [
    '已启动目标（限额：5 分钟 / 续行 3 次，共最多 4 轮模型请求；范围：note.txt）。',
    '目标：写出 note.txt',
    '状态：运行中（running）',
    '轮次：续行 0/3（最多 4 轮模型请求）',
    '时限：剩余 5 分 0 秒（分钟上限 5，未到期）',
    '范围：note.txt',
    '停止判据：允许文件全部产生实际变更 / GOAL_BLOCKED / GOAL_REVIEW / 连续 2 次无新证据 / 轮次或时限',
    '已用：费用 $0.0000 · 委派 0 个',
    '项目：/tmp/proj',
  ].join('\n');
  const compact = compactGoalStart(full);
  assert.equal(compact.split('写出 note.txt').length - 1, 1, `objective must show once: ${compact}`);
  assert.ok(compact.includes('5 分钟') && compact.includes('续行 0/3'), `compact time and continuations: ${compact}`);
  assert.ok(!compact.includes('\n'), 'startup summary stays one line');
  for (const detail of ['停止判据', '项目：', '已用：', '状态：', '轮次：']) {
    assert.ok(!compact.includes(detail), `startup summary drops detailed field ${detail}: ${compact}`);
  }
  const status = '目标：写出 note.txt\n状态：运行中（running）\n停止判据：x\n项目：/tmp/proj';
  assert.equal(compactGoalStart(status), status, '/goal status passes through detailed');
  assert.equal(goalRoundDisplay('目标：写出 note.txt'), '', 'the first goal round has no echo line: the startup line already names the objective');
  assert.equal(goalRoundDisplay('目标续行 1/3：写出 note.txt'), '目标续行 1/3');
  assert.ok(!goalRoundDisplay('目标续行 1/3：写出 note.txt').includes('写出 note.txt'));
  assert.equal(goalRoundDisplay('普通显示'), '普通显示');
});

// A purpose with a recap prefix shows only the current action in every
// tool-stage display (collapsed, plain and expanded), while other text
// with the same shape is never rewritten.
test('displayPurpose strips only the explicit recap prefix from tool-stage purposes', async () => {
  const { displayPurpose, stageTitleLine, toolGroupLine, expandedGroupText } = await import('../../src/tui/interaction.ts');
  assert.equal(displayPurpose('已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加。'), '查找子代理费用该从哪累加');
  assert.equal(displayPurpose('已经确认前两份配置，正在核对第三份配置'), '核对第三份配置');
  assert.equal(displayPurpose('核对三份配置文件的来源'), '核对三份配置文件的来源', 'a plain current action passes through');
  assert.equal(displayPurpose('仓库近乎为空，正在核查分支与未提交内容。'), '仓库近乎为空，正在核查分支与未提交内容。', 'progress without a recap marker is never rewritten');
  const calls = [{ name: 'bash', purpose: '已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加。', result: { text: 'ok', isError: false } }];
  assert.equal(stageTitleLine('bash', calls), '✓ 查找子代理费用该从哪累加');
  assert.equal(toolGroupLine('bash', calls), '⏺ 查找子代理费用该从哪累加');
  assert.ok(expandedGroupText('bash', calls).startsWith('⏺ 查找子代理费用该从哪累加\n'), 'expanded heading shows the same current action once');
  assert.equal(calls[0]?.purpose, '已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加。', 'the stored purpose is never rewritten');
});

// Tool progress view: an ordinary public progress sentence carrying a
// purposeless tool's marker shows only its current action, exactly like
// the user's recap-prefixed purpose example. The original text is
// kept: switching the action-only mode off restores it verbatim, and
// text that is not a recap passes through unchanged.
test('InlineStatusText action-only mode shows only the current action and preserves the original', async () => {
  const { InlineStatusText } = await import('../../src/tui/chat.ts');
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').trim();
  for (const [original, action] of [
    ['已收到目标，正在定位文件。', '定位文件'],
    ['已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加。', '查找子代理费用该从哪累加'],
  ] as const) {
    const view = new InlineStatusText(original, {});
    view.setMarker('✓');
    const before = view.render(80).map(strip).filter(Boolean).join(' ');
    assert.ok(before.includes(original), `without action-only the full sentence renders: ${before}`);
    view.setActionOnly(true);
    const during = view.render(80).map(strip).filter(Boolean).join(' ');
    assert.ok(during.includes(action) && during.includes('✓'), `action-only shows the current action with its marker: ${during}`);
    assert.ok(!during.includes('已收到目标') && !during.includes('已摸清'), `the recap prefix is not shown in the tool progress view: ${during}`);
    view.setText(original);
    const afterSet = view.render(80).map(strip).filter(Boolean).join(' ');
    assert.ok(afterSet.includes(action) && !afterSet.includes('已收到目标') && !afterSet.includes('已摸清'), `setText keeps action-only rendering: ${afterSet}`);
    view.setActionOnly(false);
    const restored = view.render(80).map(strip).filter(Boolean).join(' ');
    assert.equal(restored, before, 'switching action-only off restores the original text verbatim');
  }
  const plain = new InlineStatusText('仓库近乎为空，正在核查分支与未提交内容。', {});
  plain.setActionOnly(true);
  plain.setMarker('✓');
  const plainOut = plain.render(80).map(strip).filter(Boolean).join(' ');
  assert.ok(plainOut.includes('仓库近乎为空，正在核查分支与未提交内容。'), `non-recap progress is never rewritten: ${plainOut}`);
});

// With no descriptive text at all (no purpose and no public
// progress) the stage title is the real tool name plus one small
// marker, for an ordinary live stage and a late backfill alike: a
// bare marker alone is never a passing title. Expanded, the stage
// title carries no marker at all, so the same call and its stage
// cannot show two checks at once; the call header keeps the one.
test('stageTitleLine names the tool for a description-less stage and drops its marker when expanded', async () => {
  const { stageTitleLine, callHeaderText } = await import('../../src/tui/interaction.ts');
  const done = [{ name: 'read', args: '{"path":"A.txt"}', result: { text: 'ok', isError: false } }];
  const failed = [{ name: 'read', result: { text: 'boom', isError: true } }];
  assert.equal(stageTitleLine('read', done), '✓ read');
  assert.equal(stageTitleLine('read', failed), '✗ read failed');
  assert.ok(!stageTitleLine('read', done).includes('处理中'));
  assert.equal(stageTitleLine('read', done, { expanded: true }), 'read', 'an expanded stage is a bare heading');
  assert.equal(stageTitleLine('read', failed, { expanded: true }), 'read', 'an expanded stage repeats no failed status');
  const purpose = [{ name: 'read', purpose: '核对三份配置文件的来源', result: { text: 'ok', isError: false } }];
  assert.equal(stageTitleLine('read', purpose, { expanded: true }), '核对三份配置文件的来源');
  const header = callHeaderText(done[0]!, { expanded: true });
  const checks = (stageTitleLine('read', done, { expanded: true }).match(/✓/g) ?? []).length + (header.match(/✓/g) ?? []).length;
  assert.equal(checks, 1, `expanded stage and its call show exactly one check: ${header}`);
});

// Narrow screens: an inline status marker must never wrap onto a line
// of its own as a bare check.
test('InlineStatusText never renders a bare marker line at narrow widths', async () => {
  const { InlineStatusText } = await import('../../src/tui/chat.ts');
  const { visibleWidth } = await import('@earendil-works/pi-tui');
  for (const width of [40, 24, 16, 10]) {
    const view = new InlineStatusText('仓库近乎为空，正在核查分支与未提交内容，已确认无其他变更。', {});
    view.setMarker('✓');
    const lines = view.render(width);
    assert.ok(lines.length > 0, `width ${width} renders text`);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: line must not overflow and wrap the marker bare: ${JSON.stringify(line)}`);
      assert.ok(line.trim() !== '✓' && line.trim() !== '✗ failed', `width ${width}: no bare marker line: ${JSON.stringify(line)}`);
    }
  }
});
