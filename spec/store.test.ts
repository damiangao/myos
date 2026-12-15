// assert: after 100 events a reopen shows strictly increasing seq with no gaps
// assert: deleting index.sqlite and rebuilding from jsonl yields the same query results
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../src/store/events.ts';
import { Index, rebuildIndex } from '../src/store/index.ts';

test('seq 严格递增且无缺口', () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-store-'));
  const s1 = new EventStore(home);
  for (let i = 0; i < 100; i++) s1.append({ type: 'node.started', run_id: 'r1', payload: { i } });
  const s2 = new EventStore(home); // reopen
  s2.append({ type: 'run.finished', run_id: 'r1', payload: {} });
  const seqs = s2.readRun('r1').map((e) => e.seq);
  assert.equal(seqs.length, 101);
  seqs.forEach((s, i) => assert.equal(s, i + 1, `第 ${i} 条 seq 应为 ${i + 1}，实际 ${s}`));
});

test('index 可从 jsonl 全量重建', () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-idx-'));
  const store = new EventStore(home);
  for (let i = 0; i < 10; i++) store.append({ type: 'node.succeeded', run_id: 'rA', node_id: `n${i}`, payload: { i } });
  store.append({ type: 'run.finished', run_id: 'rA', payload: { status: 'ok' } });

  const idx1 = new Index(home);
  for (const e of store.readRun('rA')) idx1.put(e);
  const before = idx1.byRun('rA');
  idx1.close();

  rmSync(join(home, 'index.sqlite'));
  const idx2 = rebuildIndex(home);
  const after = idx2.byRun('rA');
  idx2.close();

  assert.deepEqual(after, before);
  assert.equal(after.length, 11);
});
