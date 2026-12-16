/**
 * Seed helper for the cross-session background ownership regression (not a
 * test itself). Session A dispatches one read-only background job whose child
 * request hangs, then starts a second turn whose model request hangs after it
 * is admitted. Killing the process leaves A's unfinished turn plus the live
 * background task for an authorized cross-session recovery opened as B.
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
  if (lastUser.includes('CROSS_A_CHILD')) {
    childStarted = true;
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  }
  if (lastUser.includes('CROSS_A_START')) {
    if (!toolText.includes('任务ID=bg-')) {
      return fauxAssistantMessage([fauxToolCall('delegate', {
        background: true, tasks: ['CROSS_A_CHILD'],
      }, { id: 'd1' })], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage([fauxText('CROSS_A_STARTED')]);
  }
  if (lastUser.includes('CROSS_A_TOOLS')) {
    writeFileSync(readyFile, 'waiting');
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  }
  return fauxAssistantMessage([fauxText('UNEXPECTED')]);
};
faux.setResponses(Array.from({ length: 20 }, () => handler));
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
const first = await s.ask('CROSS_A_START');
if (first.answer !== 'CROSS_A_STARTED') throw new Error(`bad start: ${first.answer}`);
let jobId = '';
for (let i = 0; i < 200 && !(jobId && childStarted); i++) {
  const jobs = await s.backgroundDelegates();
  jobId = jobs[0]?.jobId ?? '';
  await new Promise((r) => setTimeout(r, 25));
}
if (!jobId || !childStarted) throw new Error('background child never started');
// Start a second turn whose model call hangs after admission; the waiting
// process is killed there, leaving an unfinished parent generation in A.
void s.ask('CROSS_A_TOOLS').catch(() => {});
for (let i = 0; i < 200; i++) {
  const { existsSync } = await import('node:fs');
  if (existsSync(readyFile)) break;
  await new Promise((r) => setTimeout(r, 25));
}
writeFileSync(readyFile + '.info', JSON.stringify({ sessionId: s.id, jobId }));
setInterval(() => {}, 1000);
