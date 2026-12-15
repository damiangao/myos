/**
 * Seed helper for crash-replay.test.ts (not a test itself).
 * Opens a session, runs one bash tool call whose side effect appends a line
 * to counter.txt in the work dir, then starts the follow-up model request
 * and stays alive until killed. The ready file is written when that
 * follow-up request starts, i.e. after the tool executed and its result
 * reached the model. The live watch may already have recorded the tool
 * result; the turn's final rescan and terminal state have not run yet.
 */
import { writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;
const cwd = process.argv[4]!;

const faux = fauxProvider({});
const models = createModels();
models.setProvider(faux.provider);
const m = faux.getModel();
faux.setResponses([
  fauxAssistantMessage(
    [fauxToolCall('bash', { command: "printf 'x\\n' >> counter.txt; echo tool-done" }, { id: 'tool-1' })],
    { stopReason: 'toolUse' },
  ),
  async () => {
    writeFileSync(readyFile, 'tool-executed-next-request-started');
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  },
]);

const s = await openSession({ home, cwd, models, model: { provider: m.provider, modelId: m.id } });
writeFileSync(readyFile + '.session', s.id);
await s.ask('run the counter tool');
