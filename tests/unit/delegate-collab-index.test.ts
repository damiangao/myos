/**
 * Guide-index regressions for 0283 final review (offline, faux provider,
 * real durable + SQLite): the display history keeps only the newest 100
 * handoffs, so an early guide disappears from `handoffs`. The independent
 * minimal guide index must keep that guide addressable for replay dedupe
 * (session) and for finalize validation (background), and old job documents
 * without the index field must keep working.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { resolveDelegateRoute, type DelegateRuntime } from '../../src/harness/delegate.ts';
import {
  MAX_BACKGROUND_HANDOFFS, appendBackgroundHandoff, findGuideByToolTaskId, guideIndexEntries,
  type BackgroundHandoff,
} from '../../src/harness/background.ts';
import { findSession } from '../../src/harness/home.ts';
import type { Profile } from '../../src/harness/profile.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const profile: Profile = {
  profile: 1, id: 'collab-index-test',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: { scout: { model: 'weak', thinking: 'low' } },
};

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

function setup(home = mkdtempSync(join(tmpdir(), 'myos-collab-index-'))) {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-collab-index-cwd-'));
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const rt: DelegateRuntime = {
    models, cwd,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
  };
  return { home, cwd, faux, models, rt, model: { provider: 'faux', modelId: 'weak-model' } };
}

async function openWithFx(
  home: string,
  cwd: string,
  fx: ReturnType<typeof setup>,
): Promise<HarnessSession> {
  let session: HarnessSession | undefined;
  const s = await openSession({
    home, cwd, models: fx.models, model: fx.model,
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt: fx.rt }) },
  });
  session = s;
  return s;
}

async function waitForJob(session: HarnessSession, predicate: (job: any) => boolean, label: string): Promise<any> {
  const deadline = Date.now() + 60_000;
  let last: any[] = [];
  while (Date.now() < deadline) {
    last = await session.backgroundDelegates();
    const hit = last.find(predicate);
    if (hit) return hit;
    await sleep(25);
  }
  throw new Error(`job did not satisfy ${label}: ${JSON.stringify(last.map((j) => ({ status: j.status, error: j.error, resultText: j.resultText, handoffs: j.handoffs?.length, guideIndex: j.guideIndex?.length })))}`);
}

async function waitForChildCalls(fn: () => number, label: string): Promise<void> {
  for (let i = 0; i < 400 && fn() < 1; i++) await sleep(25);
  assert.ok(fn() >= 1, label);
}

function guideHandoff(seq: number, toolTaskId: number, submissionId: number): BackgroundHandoff {
  return {
    jobId: 'bg-index0001', seq, kind: 'guide', direction: 'parent-to-child',
    text: `guide ${seq}`, ts: 1, status: 'delivered', toolTaskId, submissionId, delivery: 'steer',
  };
}

function answerHandoff(seq: number): BackgroundHandoff {
  return {
    jobId: 'bg-index0001', seq, kind: 'answer', direction: 'parent-to-child',
    text: `answer ${seq}`, ts: 1, status: 'delivered', replyTo: 1, delivery: 'signal',
  };
}

test('guide index survives the 100-record display trim and merges pre-index records', () => {
  const doc: any = { handoffSeq: 0, handoffs: [] };
  appendBackgroundHandoff(doc, guideHandoff(1, 11, 101));
  for (let seq = 2; seq <= 105; seq++) appendBackgroundHandoff(doc, answerHandoff(seq));
  assert.equal(doc.handoffs.length, MAX_BACKGROUND_HANDOFFS, 'display history is trimmed to 100');
  assert.equal(doc.handoffs.some((h: any) => h.seq === 1), false, 'early guide text history is trimmed away');
  assert.deepEqual(guideIndexEntries(doc), [{ seq: 1, toolTaskId: 11, submissionId: 101 }], 'minimal index keeps the early guide');
  assert.equal(findGuideByToolTaskId(doc, 11)?.seq, 1, 'replay dedupe finds the trimmed guide by tool task id');
  assert.equal(findGuideByToolTaskId(doc, 999), undefined, 'unknown tool task id does not dedupe');

  // Pre-index record: no guideIndex field at all, guides only in the history.
  const oldDoc: any = {
    handoffSeq: 3,
    handoffs: [
      guideHandoff(2, 7, 55),
      { jobId: 'bg-old000001', seq: 3, kind: 'question', direction: 'child-to-parent', text: 'q', ts: 1, status: 'pending', toolTaskId: 9 },
    ],
  };
  assert.deepEqual(guideIndexEntries(oldDoc), [{ seq: 2, toolTaskId: 7, submissionId: 55 }], 'old records derive guides from history');
  appendBackgroundHandoff(oldDoc, guideHandoff(4, 8, 66));
  assert.deepEqual(
    guideIndexEntries(oldDoc),
    [{ seq: 2, toolTaskId: 7, submissionId: 55 }, { seq: 4, toolTaskId: 8, submissionId: 66 }],
    'appending to an old record initializes and merges the index',
  );
  const legacy: any = { handoffs: [guideHandoff(1, 11, 101)] };
  for (let seq = 2; seq <= MAX_BACKGROUND_HANDOFFS; seq++) legacy.handoffs.push(answerHandoff(seq));
  appendBackgroundHandoff(legacy, answerHandoff(MAX_BACKGROUND_HANDOFFS + 1));
  assert.equal(legacy.handoffs.some((h: any) => h.seq === 1), false);
  assert.deepEqual(findGuideByToolTaskId(legacy, 11), { seq: 1, toolTaskId: 11, submissionId: 101 });
  assert.deepEqual(guideIndexEntries(undefined), [], 'missing state yields no guides');
  assert.equal(findGuideByToolTaskId(oldDoc, 0), undefined, 'non-positive tool task id never dedupes');
});

test('replayed guide is deduped after 100 further handoffs trim it from the display history', { timeout: 90_000 }, async () => {
  const fx = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let primaryCalls = 0;
  let followUpCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('_GUIDE_INDEX_')) {
      followUpCalls += 1;
      return fauxAssistantMessage([fauxText('GUIDED_ANSWER_INDEX_DEDUPE')]);
    }
    if (lastUser.includes('COLLAB_INDEX_DEDUPE_CHILD')) {
      primaryCalls += 1;
      await gate;
      return fauxAssistantMessage([fauxText('OLD_ANSWER_INDEX_DEDUPE')]);
    }
    if (lastUser.includes('COLLAB_INDEX_DEDUPE_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'indexdedupe', task: 'COLLAB_INDEX_DEDUPE_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_INDEX_DEDUPE_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 160 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('COLLAB_INDEX_DEDUPE_MAIN');
    assert.equal(r.answer, 'COLLAB_INDEX_DEDUPE_STARTED');
    await waitForChildCalls(() => primaryCalls, 'child primary request started');
    const running = (await s.backgroundDelegates())[0]!;
    const parentConvId = Number(findSession(fx.home, s.id)!.convId);

    const early = await s.backgroundGuide(running.jobId, 'EARLY_GUIDE_INDEX_842', { conversationId: parentConvId, toolTaskId: 424242 });
    assert.equal(early.ok, true, early.text);
    assert.equal(early.seq, 1, 'early guide is the first handoff');
    // 102 further guides push the early guide out of the 100-record history.
    for (let i = 0; i < 102; i++) {
      const filler = await s.backgroundGuide(running.jobId, `FILLER_GUIDE_INDEX_${i}`, { conversationId: parentConvId, toolTaskId: 500000 + i });
      assert.equal(filler.ok, true, filler.text);
    }
    let job = (await s.backgroundDelegates()).find((j) => j.jobId === running.jobId)!;
    assert.equal(job.handoffs!.length, MAX_BACKGROUND_HANDOFFS, 'display history stays at 100 records');
    assert.equal(job.handoffs!.some((h: any) => h.kind === 'guide' && h.seq === 1), false, 'early guide trimmed from display history');
    assert.equal(job.guideIndex!.length, 103, 'minimal index keeps every guide');
    assert.deepEqual(job.guideIndex![0], { seq: 1, toolTaskId: 424242, submissionId: job.guideIndex![0]!.submissionId });
    assert.ok((job.guideIndex![0]!.submissionId ?? 0) > 0, 'index keeps the early guide submission id');

    const replay = await s.backgroundGuide(running.jobId, 'EARLY_GUIDE_INDEX_842', { conversationId: parentConvId, toolTaskId: 424242 });
    assert.equal(replay.ok, true, replay.text);
    assert.equal(replay.seq, 1, 'replay after the trim returns the original sequence instead of delivering again');
    job = (await s.backgroundDelegates()).find((j) => j.jobId === running.jobId)!;
    assert.equal(job.guideIndex!.length, 103, 'replay adds no index entry');
    assert.equal(job.handoffs!.length, MAX_BACKGROUND_HANDOFFS, 'replay adds no display-history record');
    assert.equal(primaryCalls, 1, 'child still gated on its single primary request');

    release();
    const done = await waitForJob(s, (j) => j.status === 'ok', 'guided job ok after release');
    assert.equal(done.resultText, 'GUIDED_ANSWER_INDEX_DEDUPE');
    assert.equal(followUpCalls, 103, 'one follow-up per distinct guide; the replay delivered none');
  } finally {
    release();
    await s.close().catch(() => {});
  }
});

test('an early failed guide still fails the job after 100 further handoffs trim it from history', { timeout: 120_000 }, async () => {
  const fx = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let primaryCalls = 0;
  let earlyFollowUpCalls = 0;
  let fillerFollowUpCalls = 0;
  const handler = async (ctx: any) => {
    const msgs: any[] = ctx?.messages ?? [];
    const users = msgs.filter((m) => m?.role === 'user');
    const lastUser = users.length ? messageText(users[users.length - 1]) : '';
    const toolText = msgs.filter((m) => m?.role === 'toolResult').map(messageText).join('\n');
    if (lastUser.includes('EARLY_GUIDE_FAIL_842')) {
      earlyFollowUpCalls += 1;
      return fauxAssistantMessage([fauxText('')], { stopReason: 'error', errorMessage: 'EARLY_GUIDE_RUN_DOWN_842' });
    }
    if (lastUser.includes('FILLER_GUIDE_INDEX_842')) {
      fillerFollowUpCalls += 1;
      return fauxAssistantMessage([fauxText('FILLER_ANSWER_INDEX_842')]);
    }
    if (lastUser.includes('COLLAB_INDEX_FAIL_CHILD')) {
      primaryCalls += 1;
      await gate;
      return fauxAssistantMessage([fauxText('OLD_ANSWER_INDEX_FAIL')]);
    }
    if (lastUser.includes('COLLAB_INDEX_FAIL_MAIN')) {
      if (!toolText.includes('任务ID=bg-')) {
        return fauxAssistantMessage([fauxToolCall('delegate', {
          background: true, tasks: [{ id: 'indexfail', task: 'COLLAB_INDEX_FAIL_CHILD', role: 'scout' }],
        }, { id: 'd1' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage([fauxText('COLLAB_INDEX_FAIL_STARTED')]);
    }
    return fauxAssistantMessage([fauxText('UNEXPECTED')]);
  };
  fx.faux.setResponses(Array.from({ length: 160 }, () => handler));
  const s = await openWithFx(fx.home, fx.cwd, fx);
  try {
    const r = await s.ask('COLLAB_INDEX_FAIL_MAIN');
    assert.equal(r.answer, 'COLLAB_INDEX_FAIL_STARTED');
    await waitForChildCalls(() => primaryCalls, 'child primary request started');
    const running = (await s.backgroundDelegates())[0]!;
    const parentConvId = Number(findSession(fx.home, s.id)!.convId);

    const early = await s.backgroundGuide(running.jobId, 'EARLY_GUIDE_FAIL_842', { conversationId: parentConvId, toolTaskId: 515151 });
    assert.equal(early.ok, true, early.text);
    assert.equal(early.seq, 1, 'failing guide is the first handoff');
    for (let i = 0; i < 102; i++) {
      const filler = await s.backgroundGuide(running.jobId, `FILLER_GUIDE_INDEX_842_${i}`, { conversationId: parentConvId, toolTaskId: 600000 + i });
      assert.equal(filler.ok, true, filler.text);
    }
    const trimmed = (await s.backgroundDelegates()).find((j) => j.jobId === running.jobId)!;
    assert.equal(trimmed.handoffs!.some((h: any) => h.kind === 'guide' && h.seq === 1), false, 'early guide already trimmed before release');
    assert.equal(trimmed.guideIndex!.length, 103, 'index still holds the early guide');

    release();
    const done = await waitForJob(s, (j) => j.status === 'failed' || j.status === 'ok', 'job terminal after guided runs');
    assert.equal(done.status, 'failed', 'early failed guide must not be masked by later guides or the primary answer');
    assert.match(done.error ?? '', /引导 #1 的子运行未完成/);
    assert.match(done.error ?? '', /EARLY_GUIDE_RUN_DOWN_842/);
    assert.notEqual(done.resultText, 'OLD_ANSWER_INDEX_FAIL', 'primary answer must not become the result');
    assert.equal(done.resultRef?.answerEntryId, undefined, 'failed job must not bind the primary answer entry');
    assert.equal(earlyFollowUpCalls, 1, 'early guide follow-up ran exactly once');
    assert.ok(fillerFollowUpCalls <= 102, 'no filler guide ran more than once');
    assert.equal(done.handoffs.length, MAX_BACKGROUND_HANDOFFS);
    assert.equal(done.handoffs.some((h: any) => h.kind === 'guide' && h.seq === 1), false, 'terminal job history is still trimmed');
    assert.equal(done.guideIndex.length, 103, 'index kept all guides through finalize');
  } finally {
    release();
    await s.close().catch(() => {});
  }
});
