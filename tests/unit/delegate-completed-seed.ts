/**
 * Seed helper for crash-replay.test.ts (not a test itself).
 * Resumes a crashed delegate turn with `continue`: the bound child runs to
 * completion and its conclusion is committed as the parent's tool result,
 * then the parent's resumed generation hangs (ready file). Killing here
 * leaves a completed child whose parent never produced its final answer;
 * the next resume must reuse the committed result without rerunning the child.
 */
import { writeFileSync } from 'node:fs';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { openSession, type HarnessSession } from '../../src/harness/session.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;
const sessionId = process.argv[4]!;

const faux = fauxProvider({});
const models = createModels();
models.setProvider(faux.provider);
const m = faux.getModel();
const textOfMsg = (msg: any): string => typeof msg?.content === 'string' ? msg.content
  : (Array.isArray(msg?.content) ? msg.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('') : '');
const factory = async (ctx: any) => {
  const msgs: any[] = ctx?.messages ?? [];
  const hasToolResult = msgs.some((msg: any) => msg?.role === 'toolResult');
  if (hasToolResult) {
    // Child done, tool result committed to the parent, parent generation
    // in flight and never answered.
    writeFileSync(readyFile, 'parent-hanging');
    await new Promise<never>(() => {});
    return fauxAssistantMessage([fauxText('never')]);
  }
  return fauxAssistantMessage([fauxText('child-echo:slow child')]);
};
faux.setResponses([factory, factory, factory]);

const rt = {
  models, cwd: '/tmp',
  resolveTier: () => ({ provider: m.provider, modelId: m.id }),
};
let session: HarnessSession | undefined;
const s = await openSession({
  home, cwd: '/tmp', models, model: { provider: m.provider, modelId: m.id }, id: sessionId,
  recoveryDecision: { action: 'continue' },
  policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
});
session = s;
await new Promise<never>(() => {});
