/**
 * session: drive an external AgentDriver and record results as MYOS events.
 * This file **knows no concrete agent**; switching agents only swaps the driver (driver.ts).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EventStore, type Event } from '../store/events.ts';
import type { AgentDriver } from './driver.ts';
import { piCliDriver } from './drivers/pi-cli.ts';

export interface DriverSessionOptions {
  cwd: string;
  home: string;
  message: string;
  tools?: string;
  model?: string;
  sessionId?: string;
  extraArgs?: string[];
  timeoutMs?: number;
  driver?: AgentDriver;
}

export interface DriverSessionResult {
  run_id: string;
  correlation_id: string;
  events: Event[];
  exitCode: number | null;
  stderr: string;
}

export async function runDriver(opt: DriverSessionOptions): Promise<DriverSessionResult> {
  const driver = opt.driver ?? piCliDriver;
  const store = new EventStore(opt.home);
  const run_id = `r-${randomUUID().slice(0, 8)}`;
  const correlation_id = `c-${randomUUID().slice(0, 8)}`;
  const sessionDir = join(opt.home, 'sessions');
  mkdirSync(sessionDir, { recursive: true });

  const events: Event[] = [];
  const emit = (e: { type: Event['type']; node_id?: string; payload: Record<string, unknown> }) =>
    events.push(store.append({ ...e, run_id, correlation_id }));

  emit({ type: 'run.started', payload: { via: 'host', driver: driver.name, cwd: opt.cwd } });

  const r = await driver.run({
    cwd: opt.cwd,
    message: opt.message,
    sessionId: opt.sessionId ?? `${basename(opt.cwd)}-${run_id}`,
    sessionDir,
    tools: opt.tools,
    model: opt.model,
    extraArgs: opt.extraArgs,
    timeoutMs: opt.timeoutMs,
  });

  for (const m of r.events) {
    if (m.type === 'run.started' || m.type === 'run.finished') continue; // Emitted by the host
    emit(m);
  }
  const driverFinished = r.events.find((e) => e.type === 'run.finished');
  emit({
    type: 'run.finished',
    payload: {
      status: r.exitCode === 0 ? (driverFinished?.payload.status ?? 'ok') : 'failed',
      exit_code: r.exitCode,
      driver: driver.name,
      turns: driverFinished?.payload.turns ?? 0,
      usage: r.usage,
    },
  });

  return { run_id, correlation_id, events, exitCode: r.exitCode, stderr: r.stderr };
}

function basename(p: string): string {
  const parts = p.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || 'root';
}
