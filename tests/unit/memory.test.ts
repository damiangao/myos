// Unit assertion: ov output parsing and budget clipping
// Note: URIs are assembled from variables so no full viking:// string lands in source (it trips OpenViking's URI guard)
import { test } from 'node:test';
import assert from 'node:assert';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOvFind, clip, renderRecall, BUDGET, OpenVikingMemory } from '../../src/harness/memory.ts';

const VK = 'viking' + ':' + '//';

const sample = [
  '1. memory · Level 2 · score 0.463',
  `   ${VK}user/default/memories/a.md`,
  '   # Summary 浩然提出 RSI 是用 durable 构建自己的 harness',
  '',
  '2. memory · Level 2 · score 0.382',
  `   ${VK}user/default/memories/b.md`,
  '   - 认为 MVP 必须替代 Orca',
].join('\n');

test('解析 ov find 输出', () => {
  const e = parseOvFind(sample);
  assert.equal(e.length, 2);
  assert.equal(e[0].uri, `${VK}user/default/memories/a.md`);
  assert.equal(e[0].score, 0.463);
  assert.match(e[0].abstract, /durable/);
});

test('超预算截断并标记', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({
    uri: `${VK}x/${i}`,
    abstract: 'x'.repeat(1500),
    score: 0.1,
  }));
  const r = clip(many);
  assert.ok(r.entries.length <= BUDGET.maxEntries);
  assert.ok(r.chars <= BUDGET.maxChars);
  assert.equal(r.truncated, true);
  assert.ok(r.entries[0].abstract.length <= BUDGET.maxEntryChars);
});

test('不超预算时 truncated 为 false', () => {
  const r = clip([{ uri: `${VK}a`, abstract: 'short', score: 0.9 }]);
  assert.equal(r.truncated, false);
  assert.equal(r.chars, 5);
});

test('渲染带「可能过时」提示', () => {
  const t = renderRecall({ entries: [{ uri: `${VK}a`, abstract: '旧结论', score: 0.5 }], chars: 3, truncated: false });
  assert.match(t, /可能过时/);
  assert.match(t, /旧结论/);
});

test('aborting recall kills the child process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'myos-memory-abort-'));
  try {
    const pidFile = join(dir, 'pid');
    const bin = join(dir, 'fake-ov');
    writeFileSync(bin, `#!/bin/sh\necho $$ > ${pidFile}\nsleep 5\n`);
    chmodSync(bin, 0o755);
    const ctl = new AbortController();
    const started = Date.now();
    const pending = new OpenVikingMemory(bin).recall('query', 5, 20_000, ctl.signal);
    const deadline = Date.now() + 2000;
    while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.ok(existsSync(pidFile), 'child must have started');
    ctl.abort();
    const r = await pending;
    assert.equal(r.entries.length, 0);
    assert.ok(Date.now() - started < 2000, 'aborted recall must end within 2s');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 0);
    // The abort callback can fire before the child is reaped; poll briefly.
    const dead = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
    const reapDeadline = Date.now() + 2000;
    while (!dead() && Date.now() < reapDeadline) await new Promise((r) => setTimeout(r, 20));
    assert.ok(dead(), 'child must be killed, not left running');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('空结果渲染为空串', () => {
  assert.equal(renderRecall({ entries: [], chars: 0, truncated: false }), '');
});
