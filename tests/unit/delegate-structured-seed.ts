/**
 * Seed helper for structured delegate recovery tests (not a test itself).
 * Opens a session, dispatches a structured batch and hangs both children
 * after their requests started, so a SIGKILL leaves two bound structured
 * slots with persisted route metadata. Optional argv[4] selects `same-route`
 * (both children share one route) instead of the default two-role batch.
 */
import { writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';
import { resolveDelegateRoute, type DelegateRuntime } from '../../src/harness/delegate.ts';
import type { Profile } from '../../src/harness/profile.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;
const mode = process.argv[4] ?? 'roles';

const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
const models = createModels();
models.setProvider(faux.provider);
const profile: Profile = {
  profile: 1, id: 'structured-recovery',
  tiers: {
    weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
    strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
    local: null,
  },
  judge: { provider: 'faux', model: 'strong-model' },
  roles: {
    scout: { model: 'weak', thinking: 'low' },
    reviewer: { model: 'strong', thinking: 'high' },
  },
};
let started = 0;
const hangingChild = async () => {
  started += 1;
  writeFileSync(readyFile, String(started));
  await new Promise<never>(() => {});
  return fauxAssistantMessage([fauxText('never')]);
};
const tasks = mode === 'same-route'
  ? [
      { id: 'a', task: 'slow structured A', deliverables: ['a-out'], forbidden: ['AGENTS.md'], role: 'scout' },
      { id: 'b', task: 'slow structured B', deliverables: ['b-out'], forbidden: ['spec/**'], role: 'scout' },
    ]
  : [
      { id: 'a', task: 'slow structured A', deliverables: ['a-out'], forbidden: ['AGENTS.md'], role: 'scout' },
      { id: 'b', task: 'slow structured B', deliverables: ['b-out'], forbidden: ['spec/**'], role: 'reviewer' },
    ];
faux.setResponses([
  fauxAssistantMessage([fauxToolCall('delegate', { tasks }, { id: 'd1' })], { stopReason: 'toolUse' }),
  hangingChild,
  hangingChild,
]);
const rt: DelegateRuntime = {
  models, cwd: '/tmp',
  resolveTier: (tier) => tier === 'strong'
    ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
    : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
  resolveRoute: (req) => resolveDelegateRoute(req, { profile }),
};
let session: HarnessSession | undefined;
const s = await openSession({
  home, cwd: '/tmp', models, model: { provider: 'faux', modelId: 'weak-model' },
  policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
});
session = s;
writeFileSync(readyFile + '.session', s.id);
await s.ask('delegate structured two children');
