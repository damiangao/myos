#!/usr/bin/env node
/**
 * Explicit, read-only Decision L0 replay entry point.
 *
 * Nothing calls this implicitly: judgments are produced only when a
 * human (or a test) runs this script against an isolated snapshot.
 * Usage:
 *   node scripts/decision-replay.ts --snapshot-root <dir> --run <run_id> --out <dir> [--model fake] [--window 5] [--timeout-ms 30000]
 */
import { runReplay, ReplayError } from '../src/decision/replay.ts';
import { createFakeDecisionModel } from '../src/decision/fake-model.ts';

function usage(message: string): never {
  console.error(`decision-replay: ${message}`);
  console.error('usage: node scripts/decision-replay.ts --snapshot-root <dir> --run <run_id> --out <dir> [--model fake] [--window 5] [--timeout-ms 30000]');
  process.exit(2);
}

function parseArgs(argv: string[]): { snapshotRoot: string; runId: string; outDir: string; model?: string; window?: number; timeoutMs?: number } {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help') usage('help');
    if (!a.startsWith('--')) usage(`unknown argument: ${a}`);
    const key = a.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) usage(`missing value for --${key}`);
    out[key] = value;
    i++;
  }
  if (!out['snapshot-root']) usage('missing --snapshot-root');
  if (!out['run']) usage('missing --run');
  if (!out['out']) usage('missing --out');
  const window = out['window'] === undefined ? undefined : Number(out['window']);
  if (window !== undefined && (!Number.isInteger(window) || window < 1)) usage('invalid --window');
  const timeoutMs = out['timeout-ms'] === undefined ? undefined : Number(out['timeout-ms']);
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) usage('invalid --timeout-ms');
  return { snapshotRoot: out['snapshot-root']!, runId: out['run']!, outDir: out['out']!, ...(out['model'] ? { model: out['model'] } : {}), ...(window !== undefined ? { window } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

const args = parseArgs(process.argv.slice(2));
if (args.model !== undefined && args.model !== 'fake') {
  usage('L0 ships only the local fake model (no network path exists)');
}
const model = createFakeDecisionModel();
try {
  const summary = await runReplay({ snapshotRoot: args.snapshotRoot, runId: args.runId, outDir: args.outDir, model, ...(args.window !== undefined ? { windowSize: args.window } : {}), ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}) });
  console.log(JSON.stringify({ runId: summary.runId, model: model.version, turns: summary.turns, written: summary.written, duplicates: summary.duplicates, errors: summary.errors }, null, 1));
  process.exit(0);
} catch (e) {
  if (e instanceof ReplayError) {
    console.error(`decision-replay: ${e.message}`);
    process.exit(2);
  }
  console.error(`decision-replay: ${String((e as Error)?.message ?? e)}`);
  process.exit(2);
}
