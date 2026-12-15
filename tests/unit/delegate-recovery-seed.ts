/**
 * Seed helper for session-recovery.test.ts (not a test itself).
 * Opens a session, starts a turn where the parent delegates to a child
 * whose faux response never arrives, then stays alive until killed. The
 * child conversation was created and submitted (its delegates.json
 * attribution was written before submit), so a kill leaves a delegate
 * child's unfinished work attributed to the parent, exactly like a crash
 * mid-delegation.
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
faux.setResponses([
  fauxAssistantMessage([fauxToolCall('delegate', { task: 'slow child' }, { id: 'd1' })], { stopReason: 'toolUse' }),
  async () => {
    // The child's request has started: its attribution record already
    // exists, because runDelegate records before submitting.
    writeFileSync(readyFile, 'started');
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  },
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
await s.ask('delegate a slow child');
