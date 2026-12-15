/**
 * Seed helper for session-recovery.test.ts (not a test itself).
 * Opens a session, starts a turn whose faux response never arrives, then
 * stays alive until the parent kills it. A killed process leaves a running
 * task in the shared store, exactly like a crash or a closed terminal.
 */
import { writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;

const faux = fauxProvider({});
const models = createModels();
models.setProvider(faux.provider);
const m = faux.getModel();
faux.setResponses([
  async () => {
    writeFileSync(readyFile, 'started');
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  },
]);

const s = await openSession({ home, cwd: '/tmp', models, model: { provider: m.provider, modelId: m.id } });
writeFileSync(readyFile + '.session', s.id);
await s.ask('hanging turn');
