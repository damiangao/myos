/**
 * Fake-upstream regression tests: an unscripted request must be
 * visible (never a repeated last script), and close() must resolve
 * promptly even with a hung connection, and be idempotent.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { startFakeUpstream } from './fake-upstream.ts';

async function postChat(port: number): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fake', messages: [{ role: 'user', content: 'hi' }] }),
  });
  return { status: res.status, body: await res.text() };
}

test('scripted reply is served once; the next request is a visible 500, not a repeat', async () => {
  const up = await startFakeUpstream([{ text: 'only-once' }]);
  try {
    const first = await postChat(up.port);
    assert.equal(first.status, 200);
    assert.ok(first.body.includes('only-once'));
    const extra = await postChat(up.port);
    assert.equal(extra.status, 500, `extra request must not be silently served, got ${extra.status}`);
    assert.ok(extra.body.includes('unexpected extra request'));
    assert.equal(up.requests.length, 2, 'the extra request is still recorded for assertions');
  } finally {
    await up.close();
  }
});

test('close() resolves promptly with a hung connection and is idempotent', async () => {
  const up = await startFakeUpstream([{ hang: true }]);
  const pending = fetch(`http://127.0.0.1:${up.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fake', messages: [{ role: 'user', content: 'hi' }] }),
  }).then(() => 'resolved', () => 'rejected');
  // Let the request reach the server before closing.
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  await up.close();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `close() took ${elapsed}ms with a hung socket`);
  await up.close();
  const outcome = await pending;
  assert.equal(outcome, 'rejected', 'the hung request must be torn down, not left open');
});

test('no request is accepted after close()', async () => {
  const up = await startFakeUpstream([{ text: 'gone' }]);
  await up.close();
  await assert.rejects(() => postChat(up.port));
});
