/**
 * Seed helper for background delegate recovery tests (not a test itself).
 * Opens a session, hands one read-only item to a background durable task and
 * lets its child request start, then stays alive so the caller can SIGKILL it.
 */
import { renameSync, writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { resolveDelegateRoute, type DelegateRuntime } from '../../src/harness/delegate.ts';
import type { Profile } from '../../src/harness/profile.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;
const cwd = process.argv[4] ?? '/tmp';

const faux = fauxProvider({ models: [{ id: 'weak-model' }] });
const models = createModels();
models.setProvider(faux.provider);
const profile: Profile = {
  profile: 1, id: 'background-recovery',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: { scout: { model: 'weak', thinking: 'low' } },
};
let started = 0;
const hangingChild = async () => {
  started += 1;
  writeFileSync(readyFile, String(started));
  await new Promise<never>(() => {});
  return fauxAssistantMessage([fauxText('never')]);
};
const handler = async (ctx: any) => {
  const msgs: any[] = ctx?.messages ?? [];
  const users = msgs.filter((m: any) => m?.role === 'user');
  const last = users[users.length - 1];
  const lastUser = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
  const toolText = msgs.filter((m: any) => m?.role === 'toolResult')
    .map((m: any) => typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')).join('\n');
  if (lastUser.includes('BG_RECOVER_CHILD')) return hangingChild();
  if (lastUser.includes('BG_RECOVER_MAIN')) {
    if (!toolText.includes('任务ID=bg-')) {
      return fauxAssistantMessage([fauxToolCall('delegate', {
        background: true,
        tasks: [{ id: 'recover', task: 'BG_RECOVER_CHILD', role: 'scout' }],
      }, { id: 'd1' })], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage([fauxText('BG_RECOVER_STARTED')]);
  }
  return fauxAssistantMessage([fauxText('UNEXPECTED')]);
};
faux.setResponses(Array.from({ length: 20 }, () => handler));
const rt: DelegateRuntime = {
  models, cwd,
  resolveTier: () => ({ provider: 'faux', modelId: 'weak-model', thinking: 'low' }),
  resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
};
let session: HarnessSession | undefined;
const s = await openSession({
  home, cwd, models, model: { provider: 'faux', modelId: 'weak-model' },
  policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
});
session = s;
await s.ask('BG_RECOVER_MAIN');
const jobs = await s.backgroundDelegates();
const job = jobs[0];
writeFileSync(readyFile + '.info.tmp', JSON.stringify({
  sessionId: s.id,
  jobId: job?.jobId ?? '',
  durableTaskId: job?.durableTaskId ?? 0,
  childConversationId: job?.childConversationId ?? 0,
}));
renameSync(readyFile + '.info.tmp', readyFile + '.info');
// Keep the seeding process alive until the test kills it.
setInterval(() => {}, 1000);
