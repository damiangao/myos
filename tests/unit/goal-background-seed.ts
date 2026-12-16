/**
 * Seed helper for the Goal waiting recovery test (not a test itself).
 * Opens a session, runs one goal round that hands a read-only item to a
 * durable background task, waits until the goal is in waiting-background,
 * writes the ids, and stays alive so the caller can SIGKILL it.
 */
import { writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import type { DelegateRuntime } from '../../src/harness/delegate.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;
const cwd = process.argv[4] ?? '/tmp';

const faux = fauxProvider({ models: [{ id: 'weak-model' }] });
const models = createModels();
models.setProvider(faux.provider);
let childStarted = false;
const handler = async (ctx: any) => {
  const msgs = ctx?.messages ?? [];
  const users = msgs.filter((m: any) => m?.role === 'user');
  const last = users[users.length - 1];
  const lastUser = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
  const toolText = msgs.filter((m: any) => m?.role === 'toolResult')
    .map((m: any) => typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')).join('\n');
  if (lastUser.includes('GOAL_RECOVERY_CHILD')) {
    childStarted = true;
    writeFileSync(readyFile + '.child', 'started');
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  }
  if (lastUser.includes('GOAL_RECOVERY_MAIN')) {
    if (!toolText.includes('任务ID=bg-')) {
      return fauxAssistantMessage([fauxToolCall('delegate', {
        background: true, tasks: ['GOAL_RECOVERY_CHILD'],
      }, { id: 'd1' })], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage([fauxText('已交给后台')]);
  }
  if (lastUser.includes('继续目标的授权步骤')) {
    return fauxAssistantMessage([fauxText('SHOULD_NOT_CONTINUE_IN_SEED')]);
  }
  return fauxAssistantMessage([fauxText('UNEXPECTED')]);
};
faux.setResponses(Array.from({ length: 15 }, () => handler));
const rt: DelegateRuntime = {
  models, cwd,
  resolveTier: () => ({ provider: 'faux', modelId: 'weak-model', thinking: 'low' }),
};
let session: HarnessSession | undefined;
const s = await openSession({
  home, cwd, models, model: { provider: 'faux', modelId: 'weak-model' },
  policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
});
session = s;
const cmd = await s.goalCommand('--minutes 5 --rounds 3 GOAL_RECOVERY_MAIN 后台恢复');
if (!cmd.run) throw new Error(`goal did not start: ${JSON.stringify(cmd)}`);
const next = await s.goalNextRound();
const ticket = next.ticket;
if (!ticket) throw new Error(`no first goal ticket: ${JSON.stringify(next)}`);
const r = await s.ask(ticket.prompt, { runId: ticket.roundId, goalRoundId: ticket.roundId, displayText: ticket.display });
const after = await s.goalAfterRound(ticket, { status: r.status, answer: r.answer, runId: r.run_id, events: r.events, usage: r.usage });
if (!after.wait) throw new Error(`goal did not enter wait: ${JSON.stringify(after)}`);
let jobId = '';
for (let i = 0; i < 200 && !(jobId && childStarted); i++) {
  const jobs = await s.backgroundDelegates();
  jobId = jobs[0]?.jobId ?? '';
  await new Promise((r) => setTimeout(r, 25));
}
if (!jobId || !childStarted) throw new Error('background child never started');
writeFileSync(readyFile + '.info', JSON.stringify({
  sessionId: s.id, jobId, roundId: ticket.roundId, objective: 'GOAL_RECOVERY_MAIN 后台恢复',
}));
writeFileSync(readyFile, 'ready');
setInterval(() => {}, 1000);
