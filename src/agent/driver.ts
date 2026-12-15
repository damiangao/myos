/**
 * AgentDriver: the only boundary between MYOS and a concrete agent implementation.
 *
 * Switching agents (pi, claude, our own loop, the pi SDK) means adding one driver file;
 * host / store / runtime / eval stay untouched.
 *
 * Design point: a driver returns results **already mapped to MYOS events**, not raw records.
 * Otherwise each driver's format leaks into the host and the boundary is fictive.
 */
import type { EventType } from '../store/events.ts';

export interface MappedEvent {
  type: EventType;
  node_id?: string;
  payload: Record<string, unknown>;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  /** Money as reported by the provider or driver; MYOS only reconciles it, never trusts it */
  costReported?: number;
}

export interface DriverRunOptions {
  cwd: string;
  message: string;
  sessionId: string;
  sessionDir: string;
  tools?: string;
  model?: string;
  extraArgs?: string[];
  timeoutMs?: number;
}

export interface DriverResult {
  exitCode: number | null;
  stderr: string;
  events: MappedEvent[];
  usage: TokenUsage[];
}

export interface AgentDriver {
  readonly name: string;
  run(opts: DriverRunOptions): Promise<DriverResult>;
}
