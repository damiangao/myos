/**
 * Seed helper for crash-replay.test.ts (not a test itself).
 * Opens a session and starts a delegate turn, then stays alive until killed.
 * The test replaces harness/delegates.json with a FIFO before spawning: the
 * first attribution read inside recordDelegate blocks on it, so a kill leaves
 * exactly the reserved-but-unsubmitted state (slot bound, child created, no
 * submission, no delegates.json record) that a cross-session replay must
 * attribute to the real parent.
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
