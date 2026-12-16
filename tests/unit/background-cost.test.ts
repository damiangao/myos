/**
 * Background terminal cost: abort reads the child ledger (cumulative,
 * including guided follow-ups) instead of sealing a missing cost as zero.
 * Offline, mock runtime, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { BackgroundDelegateTask } from '../../src/harness/background.ts';

test('background abort costs the cumulative child ledger, not a missing zero', async () => {
  const input: any = {
    jobId: 'bg-abortcost',
    parentSessionId: 's1',
    parentConversationId: 11,
    parentRunId: 'r-parent',
    callId: 'd1',
    itemId: 'task1',
    index: 0,
    route: 'faux/weak-model@low',
    thinking: 'low',
    childConversationId: 42,
    parentHome: '/tmp',
    slotKey: 'slot-key',
    prompt: 'child task',
    deadlineAt: 0,
  };
  let childAborted = false;
  let capturedDoc: any;
  let capturedOutcome: any;
  const runtime: any = {
    taskId: 7,
    snapshot: async (...args: any[]) => {
      // (family, parentConvId, jobId, ctx) -> job doc; (family, childId, ctx) -> usage ledger
      if (args.length >= 4) return { childConversationId: 42 };
      return { models: { m: { input: 300, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } } }, tools: {} };
    },
    conversation: async () => ({ abort: async () => { childAborted = true; } }),
    commit: async (fn: any) => {
      const doc: any = {};
      const tx: any = {
        doc: async () => doc,
        appendEntry: async () => ({ id: 99 }),
      };
      const returned = await fn(tx);
      capturedDoc = doc;
      capturedOutcome = returned?.outcome;
      return returned;
    },
  };
  await (BackgroundDelegateTask as any).definition.abort({ input }, runtime, {});
  assert.equal(childAborted, true, 'child conversation is aborted before costing');
  assert.equal(capturedOutcome?.result?.cost, 0.05, 'cumulative ledger cost (0.02 primary + 0.03 guided) is terminal cost');
  assert.equal(capturedDoc?.cost, 0.05, 'job document carries the same cumulative cost');
  assert.equal(capturedOutcome?.result?.usage?.cost?.total, 0.05);
});
