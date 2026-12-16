// Unit assertion: new compaction tasks are detected in pi.live (deduped, only new ones)
import { test } from 'node:test';
import assert from 'node:assert';
import { delegateCallTaskMeta, hasInvalidPurposeLine, liveEntryToolEvents, newCompactions, newTools, purposeOf, streamDisplayText, stripPurposeLines, watchProgress } from '../../src/harness/stream.ts';

test('识别新增压缩任务', () => {
  const seen = new Set<string>();
  const live = { compactions: [{ taskId: 1, trigger: 'threshold', blocking: true, attempt: 1 }] };
  const p1 = newCompactions(live, seen);
  assert.equal(p1.length, 1);
  assert.deepEqual(p1[0], { kind: 'compacted', trigger: 'threshold', blocking: true, attempt: 1 });
  // the same task is not reported twice
  assert.equal(newCompactions(live, seen).length, 0);
  // a new task is still reported
  live.compactions.push({ taskId: 2, trigger: 'overflow', blocking: false, attempt: 2 } as any);
  const p2 = newCompactions(live, seen);
  assert.equal(p2.length, 1);
  assert.equal((p2[0] as any).trigger, 'overflow');
});

test('没有 compactions 字段时不出错', () => {
  assert.deepEqual(newCompactions({}, new Set()), []);
  assert.deepEqual(newCompactions(undefined, new Set()), []);
});

test('工具按 call id 去重：同一调用只报一次，id 为空时按位置去重', () => {
  const seen = new Set<string>();
  const live = { tools: [{ callId: 'c1', name: 'read' }, { name: 'ls' }] };
  const first = newTools(live, seen);
  assert.deepEqual(first.map((t) => [t.name, t.id]), [['read', 'c1'], ['ls', '']]);
  // same frame again: nothing new, and the id-less tool does not reappear
  assert.deepEqual(newTools(live, seen), []);
  live.tools.push({ callId: 'c2', name: 'grep' });
  assert.deepEqual(newTools(live, seen).map((t) => t.id), ['c2']);
});

test('purposeOf 只认标记行：工具名、路径与超长行不是目的', () => {
  assert.equal(purposeOf('【目的】核对配置来源'), '核对配置来源');
  assert.equal(purposeOf('前文\n【目的】排查旧会话为什么继承了旧档位\n后文'), '排查旧会话为什么继承了旧档位');
  assert.equal(purposeOf('⏺ read 正在读取 A.txt'), undefined, 'a tool listing is never a purpose');
  assert.equal(purposeOf('【目的】'), undefined);
  assert.equal(purposeOf('【目的】' + 'x'.repeat(61)), undefined, 'over-long lines are not compliant');
  assert.equal(purposeOf(''), undefined);
  assert.equal(stripPurposeLines('【目的】核对来源\n结论：42'), '结论：42');
  assert.equal(stripPurposeLines('结论：42'), '结论：42');
});

test('watch：目的行不进文本流，工具事件带上当前目的', async () => {
  const frames: any[] = [];
  const conversation = {
    watch: async () => ({
      start: (cb: any) => { for (const partial of frames) cb({ kind: 'value', value: { docs: { 'pi.live': partial } } }); },
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  frames.push(
    { generation: { message: { content: '【目的】核对配置来源' } } },
    { generation: { message: { content: '【目的】核对配置来源' } }, tools: [{ callId: 'c1', name: 'read' }] },
    { generation: { message: { content: '结论：42' } } },
  );
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p));
  await stop();
  const texts = progress.filter((p) => p.kind === 'text').map((p) => p.text);
  assert.deepEqual(texts, ['结论：42'], 'purpose line must never stream as answer text');
  assert.deepEqual(progress.filter((p) => p.kind === 'purpose'), [{ kind: 'purpose', purpose: '核对配置来源' }]);
  const tool = progress.find((p) => p.kind === 'tool');
  assert.equal(tool?.purpose, '核对配置来源');
  assert.equal(tool?.callId, 'c1');
});

test('watch：快速工具轮公开正文由完整响应补齐，在工具前且仅一次', async () => {
  // The live partial never committed (fast round): no generation frame
  // at all, only the tool slot. The committed binding supplies the
  // public sentence exactly once, on the first call of the round.
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        cb({ kind: 'value', value: { docs: { 'pi.live': { tools: [
          { callId: 'c1', name: 'read' },
          { callId: 'c2', name: 'read' },
        ] } } } });
      },
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p), (id) => (id === 'c1' || id === 'c2' ? '已确认前两份配置一致。' : undefined));
  await stop();
  const tools = progress.filter((p) => p.kind === 'tool');
  assert.equal(tools.length, 2);
  assert.equal(tools[0].progress, '已确认前两份配置一致。', 'public text rides the first call, before the tool renders');
  assert.equal(tools[0].progressAppends, undefined, 'a round that never streamed opens its own segment');
  assert.equal(tools[0].progressCovered, undefined, 'a round that never streamed is not covered');
  assert.equal(tools[1].progress, undefined, 'parallel calls in the same round must not repeat it');
  assert.equal(progress.filter((p) => p.kind === 'text').length, 0, 'no live text was invented');
});

test('watch：已流出的公开正文不因补齐而重复', async () => {
  const gen = (text: string) => ({ generation: { message: { content: text } } });
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        cb({ kind: 'value', value: { docs: { 'pi.live': gen('已确认前两份配置一致。\n【目的】核对第三份配置') } } });
        cb({ kind: 'value', value: { docs: { 'pi.live': { generation: { message: { content: '已确认前两份配置一致。\n【目的】核对第三份配置' } }, tools: [{ callId: 'c1', name: 'read' }] } } } });
      },
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p), () => '已确认前两份配置一致。');
  await stop();
  const texts = progress.filter((p) => p.kind === 'text').map((p) => p.text).join('');
  assert.equal(texts, '已确认前两份配置一致。');
  const tool = progress.find((p) => p.kind === 'tool');
  assert.equal(tool?.progress, undefined, 'streamed text must not be re-emitted as tool progress');
  assert.equal(tool?.progressCovered, true, 'the session must know the complete text was already shown, so the transcript rescan cannot backfill it again');
});

test('watch：部分流出的公开正文只补未发送后缀，并原样保留空白', async () => {
  // The throttled partial committed only a prefix before the tool
  // slot appeared. The watch must carry exactly the unsent suffix
  // (never a trimmed copy: English word spacing lives in it) and
  // mark it as a continuation of the streamed segment, not as a
  // new paragraph.
  const gen = (text: string) => ({ generation: { message: { content: text } } });
  const run = async (partial: string, bound: string) => {
    const conversation = {
      watch: async () => ({
        start: (cb: any) => {
          cb({ kind: 'value', value: { docs: { 'pi.live': gen(partial) } } });
          cb({ kind: 'value', value: { docs: { 'pi.live': { generation: { message: { content: partial } }, tools: [{ callId: 'c1', name: 'read' }] } } } });
        },
        stop: async () => {},
      }),
    };
    const progress: any[] = [];
    const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p), () => bound);
    await stop();
    return progress.find((p) => p.kind === 'tool');
  };
  const chinese = await run('已确认前两份', '已确认前两份配置一致。');
  assert.equal(chinese?.progress, '配置一致。', 'only the unsent suffix is carried');
  assert.equal(chinese?.progressAppends, true, 'the suffix continues the streamed segment');
  const english = await run('Confirmed the first ', 'Confirmed the first two configs match.');
  assert.equal(english?.progress, 'two configs match.', 'the word space the stream already ended with must not be delivered twice');
  assert.equal(english?.progressAppends, true);
  const cutAtWord = await run('Confirmed the first', 'Confirmed the first two configs match.');
  assert.equal(cutAtWord?.progress, ' two configs match.', 'a cut at a word character keeps the separator space verbatim');
});

test('watch：无目的的工具轮不带目的', async () => {
  const conversation = {
    watch: async () => ({
      start: (cb: any) => cb({ kind: 'value', value: { docs: { 'pi.live': { tools: [{ callId: 'c9', name: 'read' }] } } } }),
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p));
  await stop();
  assert.equal(progress.filter((p) => p.kind === 'purpose').length, 0);
  assert.equal(progress.find((p) => p.kind === 'tool')?.purpose, undefined);
});

test('streamDisplayText 暂存行首空白：普通正文不丢失、不重排', () => {
  // A whitespace-only tail can still become prose or a purpose line, so
  // it is held back until a later chunk decides; emitted now, it would
  // break the prefix contract and the final answer would reprint.
  assert.equal(streamDisplayText('结论：42\n  '), '结论：42');
  assert.equal(streamDisplayText('结论：42\n  【目'), '结论：42');
  assert.equal(streamDisplayText('结论：42\n  【目的】假装'), '结论：42');
  // Once the tail carries ordinary (non-marker) content its indentation
  // is kept verbatim: the held-back text lands in order, never lost.
  assert.equal(streamDisplayText('结论：42\n  补充说明'), '结论：42\n  补充说明');
  assert.equal(hasInvalidPurposeLine('【目的】'), true, 'an empty marker line is non-compliant');
  assert.equal(hasInvalidPurposeLine('【目的】' + 'x'.repeat(61)), true, 'an over-long marker line is non-compliant');
  assert.equal(hasInvalidPurposeLine('结论：42\n  【目的】核对来源'), false, 'a compliant marker line is valid');
  assert.equal(hasInvalidPurposeLine('结论：42'), false, 'no marker line means nothing invalid');
});

test('watch：缩进目的行分块后，正文恰好出现一次', async () => {
  const gen = (text: string) => ({ generation: { message: { content: text } } });
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        for (const partial of [
          gen('结论：42\n  '),
          gen('结论：42\n  【目的】假装是目的'),
          gen('结论：42\n  【目的】假装是目的\n补充说明'),
        ]) cb({ kind: 'value', value: { docs: { 'pi.live': partial } } });
      },
      stop: async () => {},
    }),
  };
  const texts: string[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => { if (p.kind === 'text') texts.push(p.text); });
  await stop();
  assert.deepEqual(texts, ['结论：42', '\n补充说明'], `the streamed suffixes must reassemble exactly: ${JSON.stringify(texts)}`);
  assert.equal(texts.join(''), '结论：42\n补充说明');
  assert.equal(texts.join('').split('结论：42').length - 1, 1, 'the body must appear exactly once');
});

test('watch：缩进普通正文分块后也不丢失也不重复', async () => {
  const gen = (text: string) => ({ generation: { message: { content: text } } });
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        for (const partial of [
          gen('结论：42\n  '),
          gen('结论：42\n  补充说明'),
        ]) cb({ kind: 'value', value: { docs: { 'pi.live': partial } } });
      },
      stop: async () => {},
    }),
  };
  const texts: string[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => { if (p.kind === 'text') texts.push(p.text); });
  await stop();
  assert.deepEqual(texts, ['结论：42', '\n  补充说明'], `the held-back indentation must land in order: ${JSON.stringify(texts)}`);
  assert.equal(texts.join(''), '结论：42\n  补充说明');
});

test('watch：目的行增长到超长后，后续工具不再继承残片', async () => {
  const gen = (text: string) => ({ generation: { message: { content: text } } });
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        for (const partial of [
          gen('【目的】read 正在读取 A.txt'),
          gen('【目的】read 正在读取 A.txt、B.txt、C.txt，加上后续文字把整行推到超过六十个字符的上限之外并追加说明以达到最终长度要求'),
          { generation: { message: { content: '【目的】read 正在读取 A.txt、B.txt、C.txt，加上后续文字把整行推到超过六十个字符的上限之外并追加说明以达到最终长度要求' } }, tools: [{ callId: 'c1', name: 'read' }] },
        ]) cb({ kind: 'value', value: { docs: { 'pi.live': partial } } });
      },
      stop: async () => {},
    }),
  };
  const tools: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => { if (p.kind === 'tool') tools.push(p); });
  await stop();
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.purpose, undefined, 'a purpose that outgrew the limit must not reach the tool');
});

test('watch：换代先于增量，新一代不续接旧文本时不切出乱码', async () => {
  const frames: any[] = [];
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        for (const partial of frames) cb({ kind: 'value', value: { docs: { 'pi.live': partial } } });
      },
      stop: async () => {},
    }),
  };
  const texts: string[] = [];
  const gen = (text: string) => ({ generation: { message: { content: text } } });
  frames.push(gen('hello'), gen('hello world'), {}, gen('different'), gen('different tail'));
  const stop = await watchProgress(conversation as any, {} as any, (p) => {
    if (p.kind === 'text') texts.push(p.text);
  });
  await stop();
  assert.deepEqual(texts, ['hello', ' world', 'different', ' tail']);
});

test('watch preserves chronological tool order with call ids for parallel calls', async () => {
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        cb({ kind: 'value', value: { docs: { 'pi.live': { tools: [
          { callId: 'p1', name: 'read', arguments: { path: 'a' } },
          { callId: 'p2', name: 'read', arguments: { path: 'b' } },
        ] } } } });
      },
      stop: async () => {},
    }),
  };
  const tools: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => { if (p.kind === 'tool') tools.push(p); });
  await stop();
  assert.deepEqual(tools.map((t) => [t.callId, t.name]), [['p1', 'read'], ['p2', 'read']]);
});

test('watch：工具进度带 call id，供与回扫按 id 去重', async () => {
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        cb({ kind: 'value', value: { docs: { 'pi.live': { tools: [{ callId: 'call-1', name: 'read', arguments: { path: 'a' } }] } } } });
        cb({ kind: 'value', value: { docs: { 'pi.live': { tools: [{ callId: 'call-1', name: 'read', arguments: { path: 'a' } }] } } } });
      },
      stop: async () => {},
    }),
  };
  const tools: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => { if (p.kind === 'tool') tools.push(p); });
  await stop();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].callId, 'call-1');
  assert.equal(tools[0].name, 'read');
});

test('watch: a purpose never survives into the next generation', async () => {
  const gen = (text: string) => ({ generation: { message: { content: text } } });
  const toolsFrame = (callId: string) => ({ tools: [{ callId, name: 'read' }] });
  const run = async (frames: any[]) => {
    const conversation = {
      watch: async () => ({
        start: (cb: any) => { for (const partial of frames) cb({ kind: 'value', value: { docs: { 'pi.live': partial } } }); },
        stop: async () => {},
      }),
    };
    const tools: any[] = [];
    const stop = await watchProgress(conversation as any, {} as any, (p) => { if (p.kind === 'tool') tools.push(p); });
    await stop();
    return tools.map((t) => t.purpose);
  };
  // Purpose is a pure line, so printed text is empty: the reset must not
  // depend on printed being non-empty or the next round inherits it.
  assert.deepEqual(
    await run([gen('【目的】排查旧会话为什么继承了旧档位'), toolsFrame('c1'), gen(''), toolsFrame('c2'), gen('【目的】换一个目的'), toolsFrame('c3')]),
    ['排查旧会话为什么继承了旧档位', undefined, '换一个目的'],
    'purposeless round after a pure purpose round must carry no purpose',
  );
  // The throttled watch can skip the absent frame between rounds: a
  // partial that does not continue the previous one is a new generation.
  assert.deepEqual(
    await run([gen('【目的】旧目的'), gen('没有目的说明的后续正文'), toolsFrame('c9')]),
    [undefined],
    'a non-continuing partial must clear the previous purpose',
  );
});

test('watch: split marker chunks never leak, ordinary bracket text passes through', async () => {
  assert.equal(streamDisplayText('【'), '');
  assert.equal(streamDisplayText('【目'), '');
  assert.equal(streamDisplayText('正文\n【目的'), '正文');
  assert.equal(streamDisplayText('【标题】正文'), '【标题】正文');
  assert.equal(streamDisplayText('正文里的【目字'), '正文里的【目字');
  assert.equal(stripPurposeLines('【目的】伪装\n最终回答'), '最终回答', 'a purpose line inside a final answer is stripped');
  assert.equal(stripPurposeLines('最终回答提到【目的】二字'), '最终回答提到【目的】二字', 'ordinary prose mentioning the marker mid-line is not swallowed');

  const gen = (text: string) => ({ generation: { message: { content: text } } });
  const conversation = {
    watch: async () => ({
      start: (cb: any) => {
        for (const partial of [gen('【'), gen('【目'), gen('【目的】核对来源'), gen('【目的】核对来源\n结论：42')]) cb({ kind: 'value', value: { docs: { 'pi.live': partial } } });
      },
      stop: async () => {},
    }),
  };
  const texts: string[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => { if (p.kind === 'text') texts.push(p.text); });
  await stop();
  assert.deepEqual(texts, ['结论：42'], 'no marker fragment may stream as answer text');
});

test('liveEntryToolEvents reads calls with arguments and empty/image results', () => {
  const entries = [
    { id: 1, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }] }] },
    { id: 2, model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', isError: false, content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }] },
  ];
  const events = liveEntryToolEvents(entries);
  assert.equal(events.length, 2);
  const call0 = events[0];
  const result1 = events[1];
  assert.equal(call0?.kind, 'call');
  if (call0?.kind !== 'call') return;
  assert.equal(call0.callId, 'c1');
  assert.match(call0.args, /a\.ts/);
  assert.equal(result1?.kind, 'result');
  if (result1?.kind !== 'result') return;
  assert.equal(result1.callId, 'c1');
  assert.equal(result1.text, '', 'image-only results keep empty text');
  assert.deepEqual(result1.blocks, ['image']);
});

test('watch: new entries surface live calls/results, dedupe tools, and never leak earlier turns', async () => {
  const oldCall = { id: 1, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'old-call', name: 'read', arguments: { path: 'old' } }] }] };
  const oldResult = { id: 2, model: [{ role: 'toolResult', toolCallId: 'old-call', toolName: 'read', isError: false, content: [{ type: 'text', text: 'OLD' }] }] };
  const callEntry = { id: 3, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }] }] };
  const resultEntry = { id: 4, model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', isError: false, content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }] };
  const frames: any[] = [
    // The first callback still only carries pre-attach entries: nothing may leak.
    { entries: [oldCall, oldResult], docs: { 'pi.live': {} } },
    // One frame with the committed call and its live slot: args come from the
    // entry, the slot carries live status/output, and the call appears once.
    { entries: [oldCall, oldResult, callEntry], docs: { 'pi.live': { tools: [{ callId: 'c1', name: 'read', status: 'running', output: 'line1' }] } } },
    // Image-only result settles with empty text; done state is not a result by itself.
    { entries: [oldResult, callEntry, resultEntry], docs: { 'pi.live': { tools: [{ callId: 'c1', name: 'read', status: 'done' }] } } },
    { entries: [oldResult, callEntry, resultEntry], docs: { 'pi.live': { tools: [{ callId: 'c1', name: 'read', status: 'done' }] } } },
  ];
  const conversation = {
    watch: async () => ({
      value: { entries: [oldCall, oldResult], docs: {} },
      start: (cb: any) => { for (const frame of frames) cb({ kind: 'value', value: frame }); },
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p));
  await stop();
  const tools = progress.filter((p) => p.kind === 'tool');
  assert.deepEqual(tools.map((p) => p.callId), ['c1'], 'old entries ignored, new call reported once');
  assert.match(tools[0].args, /a\.ts/, 'committed entry supplies arguments live');
  assert.ok(!progress.some((p) => p.callId === 'old-call'), 'previous-turn call and result never emit');
  const states = progress.filter((p) => p.kind === 'toolState');
  assert.deepEqual(states.map((p) => [p.callId, p.status, p.output]), [['c1', 'running', 'line1'], ['c1', 'done', undefined]], 'state updates emit only on change');
  const results = progress.filter((p) => p.kind === 'toolResult');
  assert.equal(results.length, 1);
  assert.equal(results[0].callId, 'c1');
  assert.equal(results[0].text, '', 'empty/image result still settles the call');
  assert.deepEqual(results[0].blocks, ['image']);
});

test('delegate meta: long multi-task args are truncated for display but keep the full task count and ids', () => {
  const tasks = ['a', 'b', 'c'].map((id) => ({ id, task: `long task ${id} ${'x'.repeat(200)}`, role: 'scout' }));
  const args = { tasks };
  assert.ok(JSON.stringify(args).length > 500, 'fixture must exceed the UI truncation limit');
  const entries = [{ id: 1, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'd1', name: 'delegate', arguments: args }] }] }];
  const live = liveEntryToolEvents(entries).filter((e) => e.kind === 'call');
  assert.equal(live.length, 1);
  const call = live[0]!;
  assert.equal(call.kind, 'call');
  if (call.kind !== 'call') return;
  assert.equal(call.args.length, 500, 'UI args stay truncated');
  assert.equal(call.taskCount, 3, 'task total is recorded independently of the truncated args');
  assert.deepEqual(call.taskIds, ['a', 'b', 'c']);
  const fromLive = newTools({ tools: [{ callId: 'd1', name: 'delegate', args }] }, new Set());
  assert.equal(fromLive[0]!.taskCount, 3);
  assert.deepEqual(fromLive[0]!.taskIds, ['a', 'b', 'c']);
  assert.ok(String(fromLive[0]!.args).length <= 500);
});

test('delegate meta: blank strings are skipped and colliding slot ids stay verbatim on every live path', () => {
  const tasks: unknown[] = ['', '   ', `first string ${'x'.repeat(260)}`, { id: 'slot-1', task: `second task ${'y'.repeat(260)}`, role: 'scout' }];
  const args = { tasks };
  assert.ok(JSON.stringify(args).length > 500, 'fixture must stay a long-args case');
  const entries = [{ id: 1, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'd1', name: 'delegate', arguments: args }] }] }];
  const live = liveEntryToolEvents(entries).filter((e) => e.kind === 'call');
  assert.equal(live.length, 1);
  const call = live[0]!;
  assert.equal(call.kind, 'call');
  if (call.kind !== 'call') return;
  assert.equal(call.args.length, 500);
  assert.equal(call.taskCount, 2, 'blank raw items consume no count on the entry path');
  assert.deepEqual(call.taskIds, ['slot-1', 'slot-1'], 'the colliding custom id is recorded verbatim for audit');
  const fromLive = newTools({ tools: [{ callId: 'd1', name: 'delegate', args: JSON.stringify(args) }] }, new Set());
  assert.equal(fromLive[0]!.taskCount, 2, 'blank strings consume no count on the live-tools path');
  assert.deepEqual(fromLive[0]!.taskIds, ['slot-1', 'slot-1']);
  const meta = delegateCallTaskMeta({ tasks: ['', 'first', 'second'] })!;
  assert.equal(meta.taskCount, 2);
  assert.deepEqual(meta.taskIds, ['slot-1', 'slot-2']);
  assert.equal(meta.taskFingerprints.length, 2, 'fingerprints align with ids');
});

test('toolSourceKey is stable per committed block and absent without an entry id', async () => {
  const { toolSourceKey } = await import('../../src/harness/stream.ts');
  assert.equal(toolSourceKey(3, 0, 0), '3:0:0');
  assert.equal(toolSourceKey('e1', 1, 2), 'e1:1:2', 'string and numeric entry ids format alike');
  assert.equal(toolSourceKey(undefined, 0, 0), undefined);
  assert.equal(toolSourceKey(null, 0, 0), undefined);
  assert.equal(toolSourceKey('', 0, 0), undefined);
});

test('watch: an anonymous entry call plus an id-less live slot reports one call with a source key', async () => {
  // The committed entry carries no call id, so the live slot has no
  // stable correspondence with it. The slot must not emit a second
  // call: the entry is the authoritative source for anonymous calls.
  const callEntry = { id: 3, model: [{ role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: { path: 'anon.ts' } }] }] };
  const frames: any[] = [
    { entries: [callEntry], docs: { 'pi.live': { tools: [{ name: 'read', status: 'running', output: 'live-out' }] } } },
  ];
  const conversation = {
    watch: async () => ({
      value: { entries: [], docs: {} },
      start: (cb: any) => { for (const frame of frames) cb({ kind: 'value', value: frame }); },
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p));
  await stop();
  const tools = progress.filter((p) => p.kind === 'tool');
  assert.equal(tools.length, 1, 'entry plus id-less live slot reports exactly one call');
  assert.equal(tools[0].callId, undefined);
  assert.match(tools[0].args, /anon\.ts/, 'the entry supplies the arguments');
  assert.equal(tools[0].sourceKey, '3:0:0', 'the call carries its stable source position');
});

test('watch: two anonymous same-name calls stay distinct by source position', async () => {
  const callEntry = {
    id: 5,
    model: [{
      role: 'assistant',
      content: [
        { type: 'toolCall', name: 'read', arguments: { path: 'same' } },
        { type: 'toolCall', name: 'read', arguments: { path: 'same' } },
      ],
    }],
  };
  const frames: any[] = [
    { entries: [callEntry], docs: { 'pi.live': { tools: [{ name: 'read' }, { name: 'read' }] } } },
  ];
  const conversation = {
    watch: async () => ({
      value: { entries: [], docs: {} },
      start: (cb: any) => { for (const frame of frames) cb({ kind: 'value', value: frame }); },
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p));
  await stop();
  const tools = progress.filter((p) => p.kind === 'tool');
  assert.equal(tools.length, 2, 'identical same-name anonymous calls remain two calls');
  assert.notEqual(tools[0].sourceKey, tools[1].sourceKey, 'block positions keep them distinct');
  assert.deepEqual(tools.map((p) => p.sourceKey), ['5:0:0', '5:0:1']);
});

test('watch: a live tool reported first gets its arguments filled once from the committed entry', async () => {
  const callEntry = { id: 7, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c9', name: 'grep', arguments: { pattern: 'needle' } }] }] };
  const frames: any[] = [
    { docs: { 'pi.live': { tools: [{ callId: 'c9', name: 'grep', status: 'running' }] } } },
    { entries: [callEntry], docs: { 'pi.live': { tools: [{ callId: 'c9', name: 'grep', status: 'running' }] } } },
  ];
  const conversation = {
    watch: async () => ({
      value: { entries: [], docs: {} },
      start: (cb: any) => { for (const frame of frames) cb({ kind: 'value', value: frame }); },
      stop: async () => {},
    }),
  };
  const progress: any[] = [];
  const stop = await watchProgress(conversation as any, {} as any, (p) => progress.push(p));
  await stop();
  const tools = progress.filter((p) => p.kind === 'tool');
  assert.equal(tools.length, 1, 'the same call id is never reported twice');
  const fills = progress.filter((p) => p.kind === 'toolArgs');
  assert.equal(fills.length, 1);
  assert.equal(fills[0].callId, 'c9');
  assert.match(fills[0].args, /needle/);
});
