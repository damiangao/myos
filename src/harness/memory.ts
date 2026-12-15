/**
 * Memory recall (spec/memory.md).
 *
 * Three hard rules:
 * 1. Only in the first user message prefix, never in the system prompt — dynamic content breaks the prompt cache.
 * 2. Budgeted: truncation is allowed but must be recorded (never silent).
 * 3. Always disabled for evaluation (otherwise the two arms receive different inputs).
 */
import { execFile } from 'node:child_process';

export interface MemoryEntry { uri: string; abstract: string; score: number }
export interface MemoryRecall {
  entries: MemoryEntry[];
  chars: number;
  truncated: boolean;
  error?: string;
}

export interface MemoryProvider {
  readonly name: string;
  recall(query: string, limit: number, timeoutMs?: number, signal?: AbortSignal): Promise<MemoryRecall>;
}

export const BUDGET = {
  maxEntries: 5,
  maxChars: 4000,
  maxEntryChars: 1200,
  /** Relevance floor: below it this is not a recall. With nothing relevant, nothing beats something wrong. */
  minScore: 0.35,
};

const EMPTY = (error?: string): MemoryRecall => ({ entries: [], chars: 0, truncated: false, error });

/** Parse `ov find` human output: fragile, replace once upstream offers --json */
export function parseOvFind(out: string): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  const blocks = out.split(/\n(?=\d+\.\s)/);
  for (const b of blocks) {
    const head = /score\s+([\d.]+)/.exec(b);
    const uri = /(viking:\/\/\S+)/.exec(b);
    if (!uri) continue;
    const lines = b.split('\n');
    const uriIdx = lines.findIndex((l) => l.includes(uri[1]));
    const abstract = lines.slice(uriIdx + 1).join(' ').replace(/\s+/g, ' ').trim();
    entries.push({ uri: uri[1], abstract, score: head ? Number(head[1]) : 0 });
  }
  return entries;
}

export function clip(entries: MemoryEntry[]): MemoryRecall {
  const kept: MemoryEntry[] = [];
  let chars = 0;
  let truncated = false;
  for (const e of entries.slice(0, BUDGET.maxEntries)) {
    const body = e.abstract.length > BUDGET.maxEntryChars ? e.abstract.slice(0, BUDGET.maxEntryChars) : e.abstract;
    if (e.abstract.length > BUDGET.maxEntryChars) truncated = true;
    if (chars + body.length > BUDGET.maxChars) { truncated = true; break; }
    kept.push({ ...e, abstract: body });
    chars += body.length;
  }
  if (entries.length > kept.length) truncated = true;
  return { entries: kept, chars, truncated };
}

export class OpenVikingMemory implements MemoryProvider {
  readonly name = 'openviking';
  // Note: Node type stripping rejects constructor parameter properties (`private readonly x`); declare fields explicitly.
  private readonly bin: string;
  constructor(bin = 'ov') { this.bin = bin; }

  async recall(query: string, limit = BUDGET.maxEntries, timeoutMs = 20_000, signal?: AbortSignal): Promise<MemoryRecall> {
    return new Promise((resolve) => {
      // The signal kills the child process, so an abort does not leave a recall running past Ctrl-C.
      execFile(this.bin, ['find', '-n', String(limit), '--context-type', 'memory', '-t', String(BUDGET.minScore), query], { timeout: timeoutMs, maxBuffer: 1 << 20, ...(signal ? { signal } : {}) },
        (err, stdout) => {
          if (err) return resolve(EMPTY(err.message.slice(0, 200)));
          // Filter again on the client: some backends ignore the CLI threshold
          const entries = parseOvFind(stdout).filter((e) => e.score >= BUDGET.minScore);
          if (!entries.length) return resolve(EMPTY('no relevant results'));
          resolve(clip(entries));
        });
    });
  }
}

/** For evaluation: recall nothing, keep the interface shape */
export const NoMemory: MemoryProvider = { name: 'none', async recall() { return EMPTY(); } };

export function renderRecall(r: MemoryRecall): string {
  if (!r.entries.length) return '';
  const body = r.entries.map((e, i) => `${i + 1}. [${e.score.toFixed(2)}] ${e.abstract}`).join('\n');
  return `以下是与本次任务相关的既往记录（仅供参照，可能过时）：\n${body}\n\n---\n\n`;
}
