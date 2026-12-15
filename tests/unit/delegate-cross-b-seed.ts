/**
 * Seed helper for crash-replay.test.ts (not a test itself).
 * Opens session B with an explicit continue covering A and B, so the
 * scheduler replays A's reserved delegate call under B's delegate runtime.
 * The resumed child hangs (ready file), then this process starts and aborts
 * a B turn of its own: B's cancellation must not reach A's child. Stays
 * alive until killed, leaving the second crash for the recovery check.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;
const aSessionId = process.argv[4]!;
const bSessionId = process.argv[5]!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const faux = fauxProvider({});
const models = createModels();
models.setProvider(faux.provider);
const m = faux.getModel();
const textOfMsg = (msg: any): string => typeof msg?.content === 'string' ? msg.content
  : (Array.isArray(msg?.content) ? msg.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('') : '');
const factory = async (ctx: any) => {
  const msgs: any[] = ctx?.messages ?? [];
  const users = msgs.filter((msg: any) => msg?.role === 'user');
  const lastUser = users.length ? textOfMsg(users[users.length - 1]).trim() : '';
  if (lastUser === 'B turn') {
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  }
  // A's resumed child: started means B's replay submitted it (attribution
  // already written); it hangs so the test can crash B under it.
  writeFileSync(readyFile, 'started');
  await new Promise<never>(() => {});
  return fauxAssistantMessage([fauxText('never')]);
};
faux.setResponses([factory, factory, factory, factory]);

const rt = {
  models, cwd: '/tmp',
  resolveTier: () => ({ provider: m.provider, modelId: m.id }),
};
let session: any;
const s = await openSession({
  home, cwd: '/tmp', models, model: { provider: m.provider, modelId: m.id }, id: bSessionId,
  recoveryDecision: { action: 'continue', sessions: [aSessionId, bSessionId] },
  policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
});
session = s;
for (let i = 0; i < 200 && !existsSync(readyFile); i++) await sleep(50);
const ctl = new AbortController();
// Abort before the B turn can submit: the ask settles as aborted and leaves
// no B task behind, while A's replayed child (already started) is mid-flight.
const bAsk = s.ask('B turn', { signal: ctl.signal }).catch(() => {});
ctl.abort();
await Promise.race([bAsk, sleep(3_000)]);
writeFileSync(readyFile + '.b-aborted', 'done');
await new Promise<never>(() => {});
