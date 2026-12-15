// Session summaries come from the event stream: first prompt plus last activity, with no new state files
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionSummaries, setCurrentSession, taskInputPreview } from '../../src/harness/home.ts';

function home() {
  const h = mkdtempSync(join(tmpdir(), 'sum-'));
  mkdirSync(join(h, 'harness'), { recursive: true });
  mkdirSync(join(h, 'events'), { recursive: true });
  return h;
}

test('首句话与最后活动都从事件流算出来', () => {
  const h = home();
  // two sessions, one sqlite each (summaries only check whether files exist)
  writeFileSync(join(h, 'harness', 'session-aaaa1111.sqlite'), '');
  writeFileSync(join(h, 'harness', 'session-bbbb2222.sqlite'), '');
  const ev = (lines: any[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(h, 'events', 'r-1.jsonl'), ev([
    { seq: 1, ts: '2026-12-10T01:00:00.000Z', type: 'run.started', run_id: 'r-1', payload: { session: 'aaaa1111' } },
    { seq: 2, ts: '2026-12-10T01:00:00.100Z', type: 'judgment.recorded', run_id: 'r-1', payload: { kind: 'task_input', text: '帮我看下分页' } },
  ]));
  writeFileSync(join(h, 'events', 'r-2.jsonl'), ev([
    { seq: 1, ts: '2026-12-10T03:00:00.000Z', type: 'run.started', run_id: 'r-2', payload: { session: 'bbbb2222' } },
    { seq: 2, ts: '2026-12-10T03:00:00.100Z', type: 'judgment.recorded', run_id: 'r-2', payload: { kind: 'task_input', text: '写个 README' } },
  ]));

  const rows = sessionSummaries(h);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.id, 'bbbb2222', '最近的排前面');
  assert.equal(rows[0]!.firstText, '写个 README');
  assert.equal(rows[1]!.firstText, '帮我看下分页');
  assert.equal(rows[0]!.runs, 1);
});

test('/init 的 task_input 预览只显示命令，不显示展开后的内部提示词', () => {
  assert.equal(taskInputPreview('请为当前仓库写一份 AGENTS.md（若已存在则在其基础上补充，不要覆盖已有内容）。\n\n先读仓库：目录结构'), '/init');
  assert.equal(taskInputPreview('帮我看下分页'), '帮我看下分页');
  // and through sessionSummaries: a pre-fix stream carrying the expanded prompt
  const h = home();
  writeFileSync(join(h, 'harness', 'session-init0001.sqlite'), '');
  const ev = (lines: any[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(h, 'events', 'r-i.jsonl'), ev([
    { seq: 1, ts: '2026-12-10T01:00:00.000Z', type: 'run.started', run_id: 'r-i', payload: { session: 'init0001' } },
    { seq: 2, ts: '2026-12-10T01:00:00.100Z', type: 'judgment.recorded', run_id: 'r-i', payload: { kind: 'task_input', text: '请为当前仓库写一份 AGENTS.md（若已存在则在其基础上补充，不要覆盖已有内容）。\n\n先读仓库：目录结构、README' } },
  ]));
  assert.equal(sessionSummaries(h)[0]!.firstText, '/init');
});

test('没有事件的老会话仍然列出（用文件 mtime，只缺预览）', () => {
  const h = home();
  writeFileSync(join(h, 'harness', 'session-legacy.sqlite'), '');
  const rows = sessionSummaries(h);
  assert.deepEqual(rows.map((r) => r.id), ['legacy']);
  assert.equal(rows[0]!.firstText, undefined);
});

test('会话名进 meta 文件，不进事件流', async () => {
  const { setSessionName, getSessionName, sessionSummaries } = await import('../../src/harness/home.ts');
  const h = home();
  writeFileSync(join(h, 'harness', 'session-named001.sqlite'), '');
  assert.equal(getSessionName(h, 'named001'), undefined);
  setSessionName(h, 'named001', '分页需求');
  assert.equal(getSessionName(h, 'named001'), '分页需求');
  assert.equal(sessionSummaries(h)[0]!.name, '分页需求');
  setSessionName(h, 'named001', undefined);
  assert.equal(getSessionName(h, 'named001'), undefined);
});
