// Unit assertion: judgement capture (verbatim text, bound to a run, readable back)
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addNote, readFeedback, latestRunId } from '../../src/harness/feedback.ts';
import { EventStore } from '../../src/store/events.ts';

test('判断写入事件流且可回读', () => {
  const home = mkdtempSync(join(tmpdir(), 'fb-'));
  const store = new EventStore(home);
  store.append({ type: 'run.started', run_id: 'r-abc', payload: {} });

  const r = addNote({ home, text: '这里少了分页', excerpt: '列表接口' });
  assert.equal(r.runId, 'r-abc');            // binds to the most recent run automatically
  assert.equal(latestRunId(home), 'r-abc');

  const evs = store.readRun('r-abc').filter((e) => e.type === 'judgment.recorded');
  assert.equal(evs.length, 1);
  assert.equal((evs[0].payload as any).text, '这里少了分页');   // verbatim text is untouched
  assert.equal((evs[0].payload as any).target.run_id, 'r-abc');
  assert.equal((evs[0].payload as any).confirmed, false);

  const rows = readFeedback(home);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'open');
});

test('没有 run 时记为 unbound，不丢内容', () => {
  const home = mkdtempSync(join(tmpdir(), 'fb2-'));
  const r = addNote({ home, text: '场外想到的' });
  assert.equal(r.runId, 'unbound');
  assert.equal(readFeedback(home)[0].text, '场外想到的');
});

// --- review #1: two stores writing at once must not collide on seq ---
test('两个 EventStore 交替写，seq 必须唯一递增', async () => {
  const { EventStore } = await import('../../src/store/events.ts');
  const { rebuildIndex } = await import('../../src/store/index.ts');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'seq-'));
  const tui = new EventStore(home);          // the one a long-lived session holds
  tui.append({ type: 'run.started', run_id: 'r-a', payload: {} });
  addNote({ home, text: '这里少了分页' });    // another process or entry point
  tui.append({ type: 'run.finished', run_id: 'r-a', payload: {} });

  const all = [...new EventStore(home).runs()].flatMap((r) => new EventStore(home).readRun(r));
  const seqs = all.map((e) => e.seq);
  assert.equal(new Set(seqs).size, seqs.length, `seq 撞号：${seqs.join(',')}`);
  assert.deepEqual([...seqs].sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(rebuildIndex(home).count(), all.length, '重建索引后事件数变少 = 有事件被覆盖');
});

// --- review #2: newest run by time, not by name ---
test('latestRunId 按 mtime 而不是字典序', async () => {
  const { EventStore } = await import('../../src/store/events.ts');
  const { latestRunId } = await import('../../src/harness/feedback.ts');
  const { mkdtempSync, utimesSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'latest-'));
  const s = new EventStore(home);
  s.append({ type: 'run.started', run_id: 'r-f0000000', payload: {} });   // highest name
  s.append({ type: 'run.started', run_id: 'r-10000000', payload: {} });   // most recent time
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(home, 'events', 'r-f0000000.jsonl'), old, old);
  assert.equal(latestRunId(home), 'r-10000000');
});

// --- review #9: whatever ls lists, show must find ---
test('locateRun 在项目 home 里找到 run，找不到返回 undefined', async () => {
  const { EventStore } = await import('../../src/store/events.ts');
  const { locateRun, projectHome } = await import('../../src/harness/home.ts');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const base = mkdtempSync(join(tmpdir(), 'base-'));
  const cwd = mkdtempSync(join(tmpdir(), 'proj-'));
  process.env.MYOS_HOME = base;
  try {
    const home = projectHome(cwd);
    new EventStore(home).append({ type: 'run.started', run_id: 'r-abc12345', payload: {} });
    assert.equal(locateRun('r-abc12345', { home, cwd }), home);
    assert.equal(locateRun('r-nope', { home, cwd }), undefined);
  } finally {
    delete process.env.MYOS_HOME;
  }
});
