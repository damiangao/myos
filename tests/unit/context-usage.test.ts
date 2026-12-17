// Context occupancy: cache buckets are disjoint, compaction invalidates
// pre-compaction usage, and a reopened session recovers the live number.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession, contextTokensFromUsage, isUsableContextUsage, lastContextUsageFromEntries } from '../../src/harness/session.ts';
import { usageParts } from '../../src/tui/footer.ts';

test('context tokens follow pi-ai: total, else input+output+cacheRead+cacheWrite', () => {
  // Cache-populating request: the whole prompt sits in cacheWrite, so
  // dropping it reports an (almost) empty context for a full one.
  assert.equal(contextTokensFromUsage({ input: 0, output: 1, cacheRead: 0, cacheWrite: 3175, totalTokens: 3176 }), 3176);
  assert.equal(contextTokensFromUsage({ input: 100, output: 10, cacheRead: 2000, cacheWrite: 500 }), 2610);
  // No provider total: the four disjoint buckets sum, with no double count.
  assert.equal(contextTokensFromUsage({ input: 0, output: 1, cacheRead: 1673, cacheWrite: 3050, totalTokens: 0 }), 4724);
  // Reasoning and cacheWrite1h are subsets of output/cacheWrite, never extra.
  assert.equal(contextTokensFromUsage({ input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 15, totalTokens: 30 }), 30);
  // A provider total wins over the bucket sum, exactly as upstream does.
  assert.equal(contextTokensFromUsage({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, totalTokens: 999 }), 999);
  assert.equal(contextTokensFromUsage(undefined), 0);
  // Zero-token usage is no measurement, on the live and reopen paths alike.
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  assert.equal(isUsableContextUsage(zero, 'stop'), false);
  assert.equal(isUsableContextUsage({ ...zero, totalTokens: 5 }, 'stop'), true);
  assert.equal(isUsableContextUsage({ ...zero, totalTokens: 5 }, 'error'), false);
  assert.equal(isUsableContextUsage(undefined, 'stop'), false);
});

test('transcript scan: last valid assistant wins, a head marker invalidates older usage', () => {
  const assistant = (usage: any, stopReason = 'stop') => ({ kind: 'pi.assistant', model: [{ role: 'assistant', stopReason, usage }] });
  const live = { input: 5, output: 5, cacheRead: 90, cacheWrite: 10, totalTokens: 110 };
  const stale = { input: 5, output: 5, cacheRead: 900, cacheWrite: 100, totalTokens: 1010 };
  assert.equal(lastContextUsageFromEntries([assistant(live), assistant(stale)]), live);
  assert.equal(lastContextUsageFromEntries([{ kind: 'pi.compaction', model: [{ role: 'user' }] }, assistant(stale)]), undefined);
  assert.equal(lastContextUsageFromEntries([{ kind: 'pi.reset', model: [] }, assistant(stale)]), undefined);
  // A post-compaction assistant after the marker is the live one again.
  assert.equal(lastContextUsageFromEntries([assistant(live), { kind: 'pi.compaction', model: [] }, assistant(stale)]), live);
  // Aborted/error responses never describe the live context.
  assert.equal(lastContextUsageFromEntries([assistant(stale, 'error'), assistant(live)]), live);
  assert.equal(lastContextUsageFromEntries([assistant(stale, 'aborted')]), undefined);
  // A zero-token newest response is skipped, not shown as a measured 0:
  // live tracking and reopen recovery share isUsableContextUsage, so both
  // fall back to the earlier valid measurement (or stay unknown).
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  assert.equal(lastContextUsageFromEntries([assistant(zero), assistant(live)]), live);
  assert.equal(lastContextUsageFromEntries([assistant(zero)]), undefined);
  assert.equal(lastContextUsageFromEntries([]), undefined);
});

test('footer shows ? for unknown context, never a measured-looking 0%', () => {
  const base = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextWindow: 128000, autoCompact: true };
  assert.deepEqual(usageParts({ ...base, contextTokens: null }), ['?/128k (auto)']);
  assert.deepEqual(usageParts({ ...base, contextTokens: 64000 }), ['50%/128k (auto)']);
});

async function fauxSession(responses: any[]) {
  const faux = fauxProvider({});
  const models = createModels(); models.setProvider(faux.provider);
  const m = faux.getModel();
  const home = mkdtempSync(join(tmpdir(), 'context-usage-'));
  const opts = {
    home, cwd: '/tmp', models,
    model: { provider: m.provider, modelId: m.id },
    compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 2000 },
  };
  const s = await openSession(opts as any);
  faux.setResponses(responses);
  return { s, home, opts, faux };
}

function finishedTotal(r: any): number {
  return (r.events.find((e: any) => e.type === 'run.finished')?.payload as any).usage.totalTokens;
}

test('stats match the provider total through cache write/read, compaction, and reopen', async () => {
  const big = 'y'.repeat(6000);
  const { s, opts } = await fauxSession([
    fauxAssistantMessage([fauxText('ok')]),
    fauxAssistantMessage([fauxText('ok')]),
    fauxAssistantMessage([fauxText('ok')]),
    fauxAssistantMessage([fauxText('SUMMARY-TEXT-1234567890')]),
    fauxAssistantMessage([fauxText('after')]),
  ]);
  try {
    // First request is all cacheWrite; second mixes cacheRead+cacheWrite.
    // The oracle is the provider total on run.finished, not a hand sum.
    for (let i = 0; i < 3; i++) {
      const r = await s.ask(`segment ${i} ${big}`);
      assert.equal((await s.stats()).contextTokens, finishedTotal(r), `ask ${i}`);
    }
    const before = (await s.stats()).contextTokens;
    assert.ok(typeof before === 'number' && before > 0);

    const compacted = await s.compact('summarize');
    assert.equal(compacted.status, 'compacted');
    // Pre-compaction usage describes the old context: unknown, not stale.
    assert.equal((await s.stats()).contextTokens, null);

    // The same holds after a reopen: a compacted session stays unknown
    // until a post-compaction response lands.
    const id = s.id;
    await s.close();
    const reopened = await openSession({ ...(opts as any), id });
    assert.equal((await reopened.stats()).contextTokens, null);
    const r = await reopened.ask('after compact question');
    assert.equal((await reopened.stats()).contextTokens, finishedTotal(r));
    await reopened.close();

    // Reopening a session with a live post-compaction response recovers it
    // from the transcript instead of restarting at zero.
    const again = await openSession({ ...(opts as any), id });
    assert.equal((await again.stats()).contextTokens, finishedTotal(r));
    await again.close();
  } catch (e) {
    await s.close().catch(() => {});
    throw e;
  }
});
