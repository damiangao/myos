// Manual compaction: it writes a summary, says so once, and never invents success.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';

const big = 'y'.repeat(6000);

function eventsOf(home: string): any[] {
  return readdirSync(join(home, 'events'))
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(home, 'events', f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

async function longSession(summaryStep: 'text' | 'error') {
  const faux = fauxProvider({});
  const models = createModels(); models.setProvider(faux.provider);
  const m = faux.getModel();
  const home = mkdtempSync(join(tmpdir(), 'compact-'));
  const s = await openSession({
    home, cwd: '/tmp', models, model: { provider: m.provider, modelId: m.id },
    compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 2000 },
  });
  faux.setResponses([...Array.from({ length: 8 }, () => fauxAssistantMessage([fauxText('ok')])),
    summaryStep === 'text'
      ? fauxAssistantMessage([fauxText('SUMMARY-TEXT-1234567890')])
      : fauxAssistantMessage([fauxText('')], { stopReason: 'error', errorMessage: 'summary provider down' })]);
  for (let i = 0; i < 8; i++) await s.ask(`segment ${i} ${big}`);
  return { s, home, faux };
}

test('compact summarizes once and records the summary', async () => {
  const { s, home } = await longSession('text');
  const r = await s.compact('summarize in one line');
  await s.close();
  assert.equal(r.status, 'compacted');
  assert.ok(r.summaryChars > 0, JSON.stringify(r));
  const ev = eventsOf(home).filter((e) => e.type === 'context.compacted');
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.payload.status, 'compacted');
  assert.equal(ev[0]!.payload.trigger, 'manual');
});

test('a second compact with nothing new is a no-op, not a success', async () => {
  const { s, home, faux } = await longSession('text');
  await s.compact('first');
  const requestsAfterFirst = faux.state.callCount;
  const second = await s.compact('second, nothing new happened');
  await s.close();
  assert.equal(second.status, 'noop');
  // No model call, no second success event: it used to report the previous summary again
  assert.equal(faux.state.callCount, requestsAfterFirst);
  assert.equal(eventsOf(home).filter((e) => e.type === 'context.compacted').length, 1);
});

test('a failed summarization is reported as failed, not as "nothing to compact"', async () => {
  const { s, home } = await longSession('error');
  const r = await s.compact('try anyway');
  await s.close();
  assert.equal(r.status, 'failed');
  assert.match(String(r.error), /summar/i);
  const ev = eventsOf(home).filter((e) => e.type === 'context.compacted');
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.payload.status, 'failed');
});
