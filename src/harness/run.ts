/** One-shot run: open, ask, close. The TUI reuses a long-lived session via openSession. */
import { randomUUID } from 'node:crypto';
import { openSession, type AskOptions } from './session.ts';
import type { Progress } from './stream.ts';
import type { MemoryProvider } from './memory.ts';
import type { Event } from '../store/events.ts';
import type { Models, ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { HarnessPolicy } from './registry.ts';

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
}

export interface HarnessRunResult {
  run_id: string;
  correlation_id: string;
  events: Event[];
  status: 'ok' | 'failed' | 'timeout' | 'aborted';
  answer: string;
  usage: unknown;
}

export async function runInHarness(o: HarnessRunOptions): Promise<HarnessRunResult> {
  const s = await openSession({
    home: o.home, cwd: o.cwd, model: o.model, models: o.models,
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
    const r = await s.ask(o.input, { onProgress: o.onProgress, memory: o.memory, signal: o.signal, timeoutMs: o.timeoutMs });
    const correlation_id = String((r.events.find((e) => (e as any).correlation_id) as any)?.correlation_id ?? '');
    return { run_id: r.run_id, correlation_id, events: r.events, status: r.status, answer: r.answer, usage: r.usage };
  } finally {
    await s.close();
  }
}
