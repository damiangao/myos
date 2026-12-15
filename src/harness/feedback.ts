/**
 * Judgement capture (spec/judgment.md).
 *
 * "The fuel is judgement, not logs": the event stream records what happened, but **why it was wrong** only a human can say.
 * Without this entry point, try -> feedback -> no improvement; the chain breaks here.
 *
 * Three constraints:
 * 1. The original text is never rewritten (`text` is stored verbatim); structure is additive.
 * 2. It must bind to a concrete run and artifact (otherwise "which version was rejected, and why" is unrecoverable).
 * 3. It must be readable immediately (`myos feedback`), else it was never recorded.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EventStore } from '../store/events.ts';

export interface NoteOptions {
  home: string;
  text: string;
  /** Which run this binds to; defaults to the most recent run in this home */
  runId?: string;
  /** Which part of the artifact (optional, for locating it when building cases later) */
  excerpt?: string;
  kind?: 'verdict' | 'note';
}

/**
 * Most recent run: **by file mtime**, not by name.
 *
 * run_id is a random string (`r-` + 8 hex); directory order in `readdirSync` has nothing to do with time:
 * with a newer `r-10...` present, the old implementation returned `r-f0...`, binding judgements to the wrong run.
 */
export function latestRunId(home: string): string | undefined {
  const dir = join(home, 'events');
  if (!existsSync(dir)) return undefined;
  let best: { id: string; mtime: number } | undefined;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    try {
      const m = statSync(join(dir, f)).mtimeMs;
      if (!best || m > best.mtime) best = { id: f.replace(/\.jsonl$/, ''), mtime: m };
    } catch { /* 文件刚被删掉 */ }
  }
  return best?.id;
}

/** Append one judgement, returning the event and where it landed */
export function addNote(o: NoteOptions): { runId: string; seq: number; inbox: string } {
  const runId = o.runId ?? latestRunId(o.home) ?? 'unbound';
  const store = new EventStore(o.home);
  const ev = store.append({
    type: 'judgment.recorded',
    run_id: runId,
    payload: {
      kind: o.kind ?? 'verdict',
      text: o.text,                 // verbatim, never normalized
      target: { run_id: runId, excerpt: o.excerpt ?? null },
      confirmed: false,
      at: new Date().toISOString(),
    },
  });

  // Second entry point: a human-readable inbox for reviewing items one by one
  const inboxDir = join(o.home, 'feedback');
  mkdirSync(inboxDir, { recursive: true });
  const inbox = join(inboxDir, 'inbox.jsonl');
  appendFileSync(inbox, JSON.stringify({
    ts: new Date().toISOString(), run_id: runId, text: o.text, excerpt: o.excerpt ?? null,
    status: 'open', seq: ev.seq,
  }) + '\n');
  return { runId, seq: ev.seq, inbox };
}

export interface FeedbackRow { ts: string; run_id: string; text: string; excerpt?: string | null; status: string }

export function readFeedback(home: string, limit = 20): FeedbackRow[] {
  const p = join(home, 'feedback', 'inbox.jsonl');
  if (!existsSync(p)) return [];
  const rows = readFileSync(p, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l) as FeedbackRow; } catch { return null; } })
    .filter(Boolean) as FeedbackRow[];
  return rows.slice(-limit);
}
