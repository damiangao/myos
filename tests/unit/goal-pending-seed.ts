/**
 * Seed helper for goal-recovery.test.ts (not a test itself).
 * Creates a running session goal with one finished round and a persisted
 * pending continuation round, but never submits that pending round; then
 * waits to be killed. This is the crash window between rounds where only the
 * goal document exists (no durable task or submission).
 */
import { writeFileSync } from 'node:fs';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import { openSession } from '../../src/harness/session.ts';

const home = process.argv[2]!;
const readyFile = process.argv[3]!;
const cwd = process.argv[4] ?? '/tmp';

const faux = fauxProvider({});
const models = createModels();
models.setProvider(faux.provider);
const m = faux.getModel();

const s = await openSession({ home, cwd, models, model: { provider: m.provider, modelId: m.id } });
const started = await s.goalCommand('--minutes 5 --rounds 3 写 note.txt :: note.txt');
if (!started.run) throw new Error(`goal did not start: ${started.text}`);
const first = await s.goalNextRound();
if (!first.ticket) throw new Error('missing first goal ticket');
// Record a plan-only first round: no files changed, so the goal continues and
// persists the next pending round id before this process is killed.
const advanced = await s.goalAfterRound(first.ticket, {
  status: 'ok', answer: '计划：下一步写 note.txt', runId: first.ticket.roundId, events: [],
});
if (!advanced.next) throw new Error(`goal did not schedule the pending round: ${advanced.text}`);
const status = await s.goalStatus();
writeFileSync(readyFile, JSON.stringify({
  sessionId: s.id,
  pendingRoundId: status.pendingRoundId,
  round: status.round,
  rounds: status.rounds,
  until: status.until,
  objective: status.objective,
  files: status.files,
}));
await new Promise<never>(() => { setInterval(() => {}, 1000); });
