/**
 * Seed helper for crash-replay.test.ts (not a test itself).
 * Opens a session, starts a turn where ONE parent reply carries two
 * independent delegate tool calls (d1 and d2, not one batched call), and
 * stays alive until killed once both child requests have started. The
 * ready file holds the number of child requests that have started, so the
 * test can kill only after both independent calls reserved their slots
 * and both child submissions were admitted.
 */
import { writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;

const faux = fauxProvider({});
const models = createModels();
models.setProvider(faux.provider);
const m = faux.getModel();
let started = 0;
const hangingChild = async () => {
  started += 1;
  // Both child requests have started: a kill now leaves two independently
  // bound, submitted children whose conclusions must still reach the parent.
  writeFileSync(readyFile, String(started));
  await new Promise<never>(() => {});
  return fauxAssistantMessage([fauxText('never')]);
};
faux.setResponses([
  fauxAssistantMessage([
    fauxToolCall('delegate', { task: 'parallel child A' }, { id: 'd1' }),
    fauxToolCall('delegate', { task: 'parallel child B' }, { id: 'd2' }),
  ], { stopReason: 'toolUse' }),
  hangingChild,
  hangingChild,
]);

const rt = {
  models, cwd: '/tmp',
  resolveTier: () => ({ provider: m.provider, modelId: m.id }),
};
let session: HarnessSession | undefined;
const s = await openSession({
  home, cwd: '/tmp', models, model: { provider: m.provider, modelId: m.id },
  policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
});
session = s;
writeFileSync(readyFile + '.session', s.id);
await s.ask('delegate two independent calls');
