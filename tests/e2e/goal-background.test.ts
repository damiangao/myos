/**
 * Fullscreen (tmux alt screen) offline Goal/background scenarios with a
 * controlled loopback upstream:
 * 1. A Goal round that hands work to a background delegate waits without
 *    dispatching, and the completion of the background job wakes the Goal
 *    exactly once (one continuation round, then the ordinary stop).
 * 2. An ordinary (non-Goal) background delegate only prints a completion
 *    notice; it never dispatches another model request.
 * 3. A new foreground instruction submitted while the Goal waits is
 *    answered, pauses the Goal, and the later background completion does
 *    not continue the old objective.
 * 4. A fullscreen background child asks its parent a question; the notice
 *    is visible in the live pane, the user replies with /delegate reply,
 *    and the child completes with the parent answer (no extra requests).
 *
 * The upstream handler is controlled from the test: child requests are
 * gated until the test releases them, every request is recorded, and an
 * unexpected request is counted instead of being hidden. The driver's temp
 * profile has weak/strong tiers but no role mappings, so these background
 * tasks use the legacy string form and route through the weak tier.
 * Run directly with: node --test tests/e2e/goal-background.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { startFakeUpstream, type ScriptEntry } from './fake-upstream.ts';
import { MyosSession } from './driver.ts';

const TARGET = process.env.MYOS_E2E_TARGET ?? process.cwd();
const READY = (p: string) => p.includes('会话已就绪');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((b: any) => typeof b?.text === 'string' ? b.text : '').join('');
  }
  return '';
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
  const users = messages.filter((m) => m?.role === 'user');
  return users.length ? messageText(users[users.length - 1]) : '';
}

async function until(pred: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(25);
  }
  throw new Error(`timeout waiting for: ${what}`);
}

test('fullscreen Goal waits on a background delegate and completion wakes exactly one continuation round', { timeout: 60_000 }, async () => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let parentCalls = 0;
  let childRequests = 0;
  let continuationRequests = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    if (lastUser.includes('E2E_GOAL_BG_CHILD')) {
      childRequests += 1;
      await childGate;
      return { text: 'E2E_CHILD_DONE_982' };
    }
    if (lastUser.includes('继续目标的授权步骤')) {
      continuationRequests += 1;
      return { text: 'E2E_GOAL_CONTINUED_982 GOAL_REVIEW' };
    }
    if (lastUser.includes('E2E_GOAL_BG_MAIN')) {
      parentCalls += 1;
      if (parentCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({
              background: true,
              tasks: ['E2E_GOAL_BG_CHILD 后台调查'],
            }),
          },
        };
      }
      return { text: 'E2E_GOAL_WAITING_982' };
    }
    unexpected += 1;
    return { text: 'E2E_UNEXPECTED_982' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('/goal --minutes 5 --rounds 2 E2E_GOAL_BG_MAIN 后台调查');
    await s.waitFor(
      (p) => p.includes('目标等待后台委派：bg-') && p.includes('E2E_GOAL_WAITING_982'),
      20000,
      'goal waiting for background delegate',
    );
    const waitingPane = s.capture();
    assert.match(waitingPane, /目标等待后台委派：bg-[0-9a-f]{8}/, `waiting pane shows stable job id:\n${waitingPane}`);
    assert.match(waitingPane, /全部成功后自动续行/, `waiting pane explains the wake rule:\n${waitingPane}`);
    assert.equal(parentCalls, 2, 'goal round parent requests only (handoff + final text)');
    assert.equal(continuationRequests, 0, 'no continuation while the background child is gated');
    await sleep(800);
    assert.equal(continuationRequests, 0, 'wake timer polls without dispatching while the child runs');

    releaseChild();
    await s.waitFor(
      (p) => p.includes('E2E_GOAL_CONTINUED_982') && p.includes('目标停止：待人评审'),
      20000,
      'single auto-continuation stops for review',
    );
    assert.equal(continuationRequests, 1, 'all-success background completion wakes exactly one continuation round');
    assert.equal(childRequests, 1, 'background child made one request');
    assert.equal(parentCalls, 2, 'only the first goal round parent requests ran');
    const settledRequests = up.requests.length;
    await sleep(1500);
    assert.equal(up.requests.length, settledRequests, 'no repeated wake dispatches another model request');
    assert.equal(continuationRequests, 1, 'wake remains claimed only once across later timer ticks');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    releaseChild();
    await s.stop();
  }
});

test('fullscreen ordinary background delegate only prints a completion notice and makes no extra model request', { timeout: 60_000 }, async () => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let mainCalls = 0;
  let childRequests = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    if (lastUser.includes('E2E_NORMAL_CHILD')) {
      childRequests += 1;
      await childGate;
      return { text: 'E2E_NORMAL_CHILD_DONE_982' };
    }
    if (lastUser.includes('E2E_NORMAL_MAIN')) {
      mainCalls += 1;
      if (mainCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({
              background: true,
              tasks: ['E2E_NORMAL_CHILD 后台调查'],
            }),
          },
        };
      }
      return { text: 'E2E_NORMAL_HANDOFF_982' };
    }
    unexpected += 1;
    return { text: 'E2E_UNEXPECTED_982' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('E2E_NORMAL_MAIN 普通后台调查');
    await s.waitFor((p) => p.includes('E2E_NORMAL_HANDOFF_982'), 20000, 'ordinary handoff result');
    await until(() => childRequests === 1, 10000, 'background child request started');
    assert.equal(mainCalls, 2, 'ordinary turn made its two parent requests (tool call + final answer)');
    const beforeRelease = up.requests.length;
    assert.equal(beforeRelease, 3, 'recorded requests are two parent turns plus the gated child');

    releaseChild();
    await s.waitFor(
      (p) => p.includes('✓ 后台委派 bg-') && p.includes('E2E_NORMAL_CHILD_DONE_982'),
      20000,
      'completion notice visible in the live transcript',
    );
    await sleep(1500);
    assert.equal(up.requests.length, beforeRelease, 'ordinary background completion must not dispatch any model request');
    assert.equal(mainCalls, 2, 'no follow-up parent turn was requested');
    assert.equal(childRequests, 1, 'child completed with its single request');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    releaseChild();
    await s.stop();
  }
});

test('fullscreen background child asks, the parent replies in the pane, and the child completes', { timeout: 60_000 }, async () => {
  let mainCalls = 0;
  let childCalls = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const messages = Array.isArray(body.messages) ? body.messages as any[] : [];
    const lastUser = lastUserText(body);
    const allText = messages.map(messageText).join('\n');
    if (lastUser.includes('E2E_COLLAB_CHILD')) {
      childCalls += 1;
      if (allText.includes('E2E_PARENT_ANSWER_842')) {
        return { text: 'E2E_CHILD_DONE_842' };
      }
      return { toolCall: { name: 'ask_parent', arguments: JSON.stringify({ text: 'E2E_CHILD_QUESTION_842' }) } };
    }
    if (lastUser.includes('E2E_COLLAB_MAIN')) {
      mainCalls += 1;
      if (!allText.includes('任务ID=bg-')) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({ background: true, tasks: ['E2E_COLLAB_CHILD 后台提问'] }),
          },
        };
      }
      return { text: 'E2E_COLLAB_HANDOFF_842' };
    }
    unexpected += 1;
    return { text: 'E2E_UNEXPECTED_842' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('E2E_COLLAB_MAIN 后台提问');
    await s.waitFor((p) => p.includes('E2E_COLLAB_HANDOFF_842'), 20000, 'ordinary background handoff result');
    await s.waitFor(
      (p) => p.includes('提问 #1') && p.includes('E2E_CHILD_QUESTION_842'),
      20000,
      'child question notice visible in the fullscreen pane',
    );
    const asked = /？ 后台委派 (bg-[0-9a-f]{8})/.exec(s.capture());
    assert.ok(asked, `question notice shows a job id:\n${s.capture()}`);
    const jobId = asked[1]!;
    assert.ok(s.capture().includes(`/delegate reply ${jobId} 1`), 'question notice shows the reply form');

    s.submit(`/delegate reply ${jobId} 1 E2E_PARENT_ANSWER_842`);
    await s.waitFor((p) => p.includes(`已答复后台任务 ${jobId} 问题 #1`), 20000, 'parent reply handoff printed in the pane');
    await s.waitFor(
      (p) => p.includes(`✓ 后台委派 ${jobId}`) && p.includes('E2E_CHILD_DONE_842'),
      20000,
      'child completion with the parent answer visible in the pane',
    );
    s.submit(`/delegate status ${jobId}`);
    await s.waitFor(
      (p) => p.includes(`后台任务 ${jobId}`) && p.includes('交接记录') && p.includes('question(answered)') && p.includes('answer(delivered)'),
      10000,
      'status shows the answered question and delivered answer handoffs',
    );
    assert.equal(mainCalls, 2, 'ordinary turn made its two parent requests (tool call + final answer)');
    assert.equal(childCalls, 2, 'child asked once and resumed once for the parent answer');
    const settledRequests = up.requests.length;
    await sleep(1500);
    assert.equal(up.requests.length, settledRequests, 'no model request after the child completed');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
  } finally {
    await s.stop();
  }
});

test('fullscreen waiting Goal: a new foreground instruction is answered, pauses the Goal, and later completion never continues it', { timeout: 60_000 }, async () => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
  let releaseAnswer!: () => void;
  const answerGate = new Promise<void>((resolve) => { releaseAnswer = resolve; });
  let parentCalls = 0;
  let childRequests = 0;
  let foregroundRequests = 0;
  let continuationRequests = 0;
  let unexpected = 0;
  const handler = async (body: Record<string, unknown>): Promise<ScriptEntry> => {
    const lastUser = lastUserText(body);
    if (lastUser.includes('E2E_WAIT_CHILD')) {
      childRequests += 1;
      await childGate;
      return { text: 'E2E_WAIT_CHILD_DONE_982' };
    }
    if (lastUser.includes('继续目标的授权步骤')) {
      continuationRequests += 1;
      return { text: 'E2E_UNEXPECTED_CONTINUE_982' };
    }
    if (lastUser.includes('E2E_WAIT_NEW_INSTRUCTION')) {
      foregroundRequests += 1;
      await answerGate;
      return { text: 'E2E_WAIT_ANSWERED_982' };
    }
    if (lastUser.includes('E2E_WAIT_GOAL_MAIN')) {
      parentCalls += 1;
      if (parentCalls === 1) {
        return {
          toolCall: {
            name: 'delegate',
            arguments: JSON.stringify({
              background: true,
              tasks: ['E2E_WAIT_CHILD 后台调查'],
            }),
          },
        };
      }
      return { text: 'E2E_WAIT_WAITING_982' };
    }
    unexpected += 1;
    return { text: 'E2E_UNEXPECTED_982' };
  };
  const up = await startFakeUpstream([], handler);
  const s = new MyosSession({ target: TARGET, upstream: up });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    s.submit('/goal --minutes 5 --rounds 2 E2E_WAIT_GOAL_MAIN 后台调查');
    await s.waitFor(
      (p) => p.includes('目标等待后台委派：bg-') && p.includes('E2E_WAIT_WAITING_982'),
      20000,
      'goal waiting for background delegate',
    );
    assert.match(s.capture(), /目标等待后台委派：bg-[0-9a-f]{8}/);
    assert.equal(continuationRequests, 0);

    s.submit('E2E_WAIT_NEW_INSTRUCTION 先回答这个');
    await until(() => foregroundRequests === 1, 10000, 'new instruction request started while goal waits');
    assert.equal(continuationRequests, 0, 'new instruction must not continue the old goal');

    // Completion happens while the new foreground instruction is still in
    // flight: the paused goal must not be woken or continued afterwards.
    releaseChild();
    await sleep(1200);
    releaseAnswer();
    await s.waitFor((p) => p.includes('E2E_WAIT_ANSWERED_982'), 20000, 'new instruction answered after background completion');
    // The paused goal still receives the ordinary completion notice, but no
    // continuation round may be dispatched for it.
    await s.waitFor((p) => p.includes('✓ 后台委派 bg-'), 20000, 'completion notice after the goal was paused');
    const settledRequests = up.requests.length;
    await sleep(1500);
    assert.equal(continuationRequests, 0, 'later background completion must not continue the paused old goal');
    assert.equal(up.requests.length, settledRequests, 'no model request after the paused goal completion notice');
    assert.equal(parentCalls, 2, 'only the first goal round parent requests ran');
    assert.equal(childRequests, 1, 'background child made its single request');
    assert.equal(foregroundRequests, 1, 'new foreground instruction made its single request');
    assert.equal(unexpected, 0, 'no unexpected model request was served');
    s.submit('/goal status');
    await s.waitFor((p) => p.includes('新指令优先，原目标待确认'), 10000, 'goal stayed paused after completion');
    assert.ok(s.capture().includes('新指令优先，原目标待确认'), `goal stayed paused after completion:\n${s.capture()}`);
  } finally {
    releaseChild();
    releaseAnswer();
    await s.stop();
  }
});
