#!/usr/bin/env node
/**
 * Explicit, read-only Decision L0 replay entry point.
 *
 * Nothing calls this implicitly: judgments are produced only when a
 * human (or a test) runs this script against an isolated snapshot.
 * The default is the local fake model (no network, no credentials).
 * The OpenRouter free model is opt-in only via
 * `--model openrouter:perplexity/pplx-decider-v1.3:free`, which then
 * reads the credential and runs quota/pricing prechecks before replay.
 * Usage:
 *   node scripts/decision-replay.ts --snapshot-root <dir> --run <run_id> --out <dir> [--model fake] [--window 5] [--timeout-ms 30000] [--max-requests 20]
 */
import { runReplay, ReplayError } from '../src/decision/replay.ts';
import { createFakeDecisionModel } from '../src/decision/fake-model.ts';
import { createOpenRouterDecisionModel } from '../src/decision/openrouter-model.ts';
import { OPENROUTER_ALLOWED_MODELS, OPENROUTER_MAX_REQUESTS_LIMIT, OPENROUTER_MIN_TIMEOUT_MS, OpenRouterError } from '../src/decision/openrouter-protocol.ts';

function usage(message: string): never {
  console.error(`decision-replay: ${message}`);
  console.error('usage: node scripts/decision-replay.ts --snapshot-root <dir> --run <run_id> --out <dir> [--model fake|openrouter:perplexity/pplx-decider-v1.3:free] [--window 5] [--timeout-ms 30000] [--max-requests 20]');
  process.exit(2);
}

type ModelSpec = { kind: 'fake' } | { kind: 'openrouter'; modelId: string };

function resolveModelSpec(spec: string | undefined): ModelSpec {
  if (spec === undefined || spec === 'fake') return { kind: 'fake' };
  if (spec.startsWith('openrouter:')) {
    const modelId = spec.slice('openrouter:'.length);
    if (!OPENROUTER_ALLOWED_MODELS.includes(modelId)) {
      usage(`model not allowed: ${spec}`);
    }
    return { kind: 'openrouter', modelId };
  }
  usage(`unknown model: ${spec}`);
}

function parseArgs(argv: string[]): { snapshotRoot: string; runId: string; outDir: string; model?: string; window?: number; timeoutMs?: number; maxRequests?: number } {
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
  const maxRequests = out['max-requests'] === undefined ? undefined : Number(out['max-requests']);
  return { snapshotRoot: out['snapshot-root']!, runId: out['run']!, outDir: out['out']!, ...(out['model'] !== undefined ? { model: out['model'] } : {}), ...(window !== undefined ? { window } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(maxRequests !== undefined ? { maxRequests } : {}) };
}

const args = parseArgs(process.argv.slice(2));
const spec = resolveModelSpec(args.model);
// Model, cap, and timeout are validated before any credential read or network.
if (args.maxRequests !== undefined && (!Number.isInteger(args.maxRequests) || args.maxRequests < 1 || args.maxRequests > OPENROUTER_MAX_REQUESTS_LIMIT)) {
  usage(`invalid --max-requests (1..${OPENROUTER_MAX_REQUESTS_LIMIT})`);
}
if (spec.kind === 'openrouter' && args.timeoutMs !== undefined && args.timeoutMs < OPENROUTER_MIN_TIMEOUT_MS) {
  usage(`--timeout-ms must be >= ${OPENROUTER_MIN_TIMEOUT_MS} for OpenRouter`);
}
try {
  // Only the explicit OpenRouter path constructs the network adapter; the
  // fake path stays synchronous and never reads credentials or sends a
  // request. Credential and precheck failures land in the same catch below
  // so they exit 2 with a clean message instead of an unhandled rejection.
  const model = spec.kind === 'openrouter'
    ? await createOpenRouterDecisionModel({ modelId: spec.modelId, ...(args.maxRequests !== undefined ? { maxRequests: args.maxRequests } : {}) })
    : createFakeDecisionModel();
  const summary = await runReplay({ snapshotRoot: args.snapshotRoot, runId: args.runId, outDir: args.outDir, model, ...(args.window !== undefined ? { windowSize: args.window } : {}), ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}) });
  console.log(JSON.stringify({ runId: summary.runId, model: model.version, turns: summary.turns, written: summary.written, duplicates: summary.duplicates, errors: summary.errors }, null, 1));
  process.exit(0);
} catch (e) {
  if (e instanceof ReplayError || e instanceof OpenRouterError) {
    console.error(`decision-replay: ${e.message}`);
    process.exit(2);
  }
  console.error(`decision-replay: ${String((e as Error)?.message ?? e)}`);
  process.exit(2);
}
