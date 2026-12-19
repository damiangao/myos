/** One-shot run: open, ask, close. The TUI reuses a long-lived session via openSession. */
import { randomUUID } from 'node:crypto';
import { openSession, type AskOptions } from './session.ts';
import type { Progress } from './stream.ts';
import type { MemoryProvider } from './memory.ts';
import type { Event } from '../store/events.ts';
import type { Models, ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { HarnessPolicy } from './registry.ts';
import { wrapModelsWithRouting, createRoutingModelsRegistry, runWithRoutingScope, providerReportedCost, type RoutingBinding } from './routing.ts';

export interface HarnessRunOptions {
  home: string;
  cwd: string;
  input: string;
  model: { provider: string; modelId: string };
  models: Models;
  policy?: HarnessPolicy;
  instructions?: string;
  thinkingLevel?: ModelThinkingLevel;
  timeoutMs?: number;
  onProgress?: (p: Progress) => void;
  memory?: MemoryProvider;
  signal?: AbortSignal;
  compaction?: { reserveTokens?: number; keepRecentTokens?: number; backgroundTokens?: number; enabled?: boolean };
  /** Project trust override (same as --approve) */
  approve?: boolean;
  /** Routed dispatch: registers this decision for per-request quota enforcement. */
  routing?: RoutingBinding;
}

export interface HarnessRunResult {
  run_id: string;
  correlation_id: string;
  events: Event[];
  status: 'ok' | 'failed' | 'timeout' | 'aborted';
  answer: string;
  usage: unknown;
  decision?: import('./routing.ts').RoutingDecisionMeta;
  cost_estimated?: number;
  cost_source?: 'provider' | 'estimated' | 'unknown';
}

export async function runInHarness(o: HarnessRunOptions): Promise<HarnessRunResult> {
  const registry = createRoutingModelsRegistry();
  if (o.routing) registry.bindings.push(o.routing);
  const models = o.routing ? wrapModelsWithRouting(o.models, registry) : o.models;
  const s = await openSession({
    home: o.home, cwd: o.cwd, model: o.model, models,
    // Every one-shot run gets its own store:
    // - sharing the TUI session mixes recipe output into chat history (review #7)
    // - sharing one 'runs' store chains every `myos chat` and recipe node into an ever-growing conversation,
    // leaking one run into the next (measured: a second chat remembered the first one's number)
    // Same as `pi -p`: a one-shot run is a new session. Transcripts stay on disk for later trajectories.
    id: `run-${randomUUID().slice(0, 8)}`,
    instructions: o.instructions, policy: o.policy, compaction: o.compaction, approve: o.approve,
    thinkingLevel: o.thinkingLevel,
  });
  try {
    const ask = () => s.ask(o.input, { onProgress: o.onProgress, memory: o.memory, signal: o.signal, timeoutMs: o.timeoutMs });
    const r = o.routing?.scopeId ? await runWithRoutingScope(o.routing.scopeId, ask) : await ask();
    const correlation_id = String((r.events.find((e) => (e as any).correlation_id) as any)?.correlation_id ?? '');
    const { estimateCostFromDecision } = await import('./routing.ts');
    const estimated = o.routing ? estimateCostFromDecision(r.usage, o.routing.decision) : undefined;
    const providerCost = providerReportedCost(r.usage);
    const catalogTotal = (r.usage as any)?.cost?.total;
    return {
      run_id: r.run_id, correlation_id, events: r.events, status: r.status, answer: r.answer, usage: r.usage,
      ...(o.routing ? { decision: o.routing.decision } : {}),
      ...(estimated !== undefined ? { cost_estimated: estimated } : {}),
      ...(o.routing ? { cost_source: providerCost !== undefined ? 'provider' : estimated !== undefined || typeof catalogTotal === 'number' ? 'estimated' : 'unknown' } : {}),
    };
  } finally {
    await s.close();
  }
}
