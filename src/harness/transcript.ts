/**
 * Transcript to events (pure, unit-testable).
 *
 * Why extracted: the watch progress callback only sees tool rounds still in flight;
 * fast tools (grep/find/ls) often finish between commits, so the transcript is scanned too.
 * This logic used to live inside `session.ask()` (review #12), where it could not be tested alone.
 *
 * Hard constraint (review #8): take only entries added during this turn.
 * Without that boundary, a turn that calls no tools still records the previous turn's tools —
 * and the tool sequence is the input for attribution and solidification later.
 */
import { delegateCallTaskMeta, purposeOf, publicProgressOf, toolSourceKey } from './stream.ts';
export interface TranscriptEntry {
  id?: string;
  model?: readonly unknown[];
  value?: { model?: readonly unknown[] };
}

export interface ToolCall { name: string; args: string }

export function entriesModelOf(it: TranscriptEntry): readonly unknown[] {
  const msgs = it?.value?.model ?? it?.model ?? [];
  return Array.isArray(msgs) ? msgs : [];
}

/**
 * Tool calls in transcript order; entries older than `sinceId` are ignored.
 * `sinceId` undefined means the caller positively knows there were no
 * entries before this turn (an empty session). A `sinceId` that is not in
 * the list is unknown, not empty: nothing is attributed, so old turns are
 * never re-observed under a new run (the caller records the missing
 * evidence).
 */
export function toolCallsFrom(entries: readonly TranscriptEntry[], sinceId?: string): ToolCall[] {
  if (sinceId && !entries.some((it) => String(it?.id) === String(sinceId))) return [];
  const perEntry: ToolCall[][] = [];
  for (const it of entries) {
    if (sinceId && String(it?.id) === String(sinceId)) break;   // stop at this turn's boundary
    const one: ToolCall[] = [];
    for (const m of entriesModelOf(it)) {
      const content = (m as any)?.content;
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === 'toolCall' && b?.name) {
          one.push({ name: String(b.name), args: JSON.stringify(b.arguments ?? {}).slice(0, 500) });
        }
      }
    }
    perEntry.push(one);
  }
  // entries arrive newest-first: reverse the entry order and keep each entry's own call order
  return perEntry.reverse().flat();
}

/** Tool names used this turn (deduped, order preserved) */
export function toolNamesOf(calls: readonly ToolCall[]): string[] {
  return [...new Set(calls.map((c) => c.name))];
}

export interface ToolResult {
  name: string;
  text: string;
  isError: boolean;
}

/**
 * Tool results from the transcript, newest-first input handled like toolCallsFrom.
 * A result entry's `model` is `[ToolResultMessage]`; diagnostics are appended to its text.
 */
export function toolResultsFrom(entries: readonly TranscriptEntry[], sinceId?: string): ToolResult[] {
  if (sinceId && !entries.some((it) => String(it?.id) === String(sinceId))) return [];
  const perEntry: ToolResult[][] = [];
  for (const it of entries) {
    if (sinceId && String(it?.id) === String(sinceId)) break;
    const one: ToolResult[] = [];
    for (const m of entriesModelOf(it)) {
      if ((m as any)?.role !== 'toolResult') continue;
      const text = textOfBlocks((m as any).content);
      if (!text) continue;
      one.push({ name: String((m as any).toolName ?? 'tool'), text, isError: Boolean((m as any).isError) });
    }
    perEntry.push(one);
  }
  return perEntry.flat();
}

function textOfBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('');
}

export type ToolEvent =
  // A call carries the public purpose sentence of its own message when
  // the model wrote one: only text in the same message
  // binds, never a neighbouring round's sentence.
  | { kind: 'call'; callId?: string; sourceKey?: string; name: string; args: string; purpose?: string; progress?: string; taskCount?: number; taskIds?: string[]; taskFingerprints?: string[] }
  | { kind: 'result'; callId?: string; name: string; text: string; isError: boolean; blocks: string[] };

/**
 * Tool calls and results in transcript order, paired by call id.
 *
 * Why one pass: emitting calls and results separately lost the interleaving (two `read` results
 * were recorded before their calls) and dropped results whose text was empty (images).
 * Input must be oldest-first (as `entriesSince` returns); the walk stops at this turn's boundary.
 * `sinceId` undefined means the caller positively knows there were no
 * entries before this turn (an empty session), so every entry belongs to
 * it. A `sinceId` that is not in the list is unknown, not empty: nothing
 * is attributed and the caller records the missing evidence. Collecting
 * everything on a missing boundary re-observed every previous turn's
 * tools under the new run.
 */
export function toolEventsFrom(entries: readonly TranscriptEntry[], sinceId?: string): ToolEvent[] {
  if (sinceId && !entries.some((it) => String(it?.id) === String(sinceId))) return [];
  const perEntry: ToolEvent[][] = [];
  // Input is oldest-first and `sinceId` is the last entry BEFORE this turn, so
  // this turn's entries are the ones AFTER the boundary. (Breaking at the
  // boundary instead collected every previous turn's tools under the new run
  // and missed this turn's results: duplicate observation, in the wrong run.)
  let pastBoundary = !sinceId;
  for (const it of entries) {
    if (!pastBoundary) {
      if (String(it?.id) === String(sinceId)) pastBoundary = true;
      continue;
    }
    const one: ToolEvent[] = [];
    const msgs = entriesModelOf(it);
    for (let mi = 0; mi < msgs.length; mi++) {
      const m: any = msgs[mi];
      if (m?.role === 'toolResult') {
        const blocks = (Array.isArray(m.content) ? m.content : [])
          .map((b: any) => String(b?.type ?? 'unknown'));
        one.push({
          kind: 'result',
          callId: m.toolCallId ? String(m.toolCallId) : undefined,
          name: String(m.toolName ?? 'tool'),
          text: textOfBlocks(m.content),
          isError: Boolean(m.isError),
          blocks,
        });
        continue;
      }
      const fullText = textOfBlocks(m?.content);
      const purpose = purposeOf(fullText);
      // Public progress is per round, not per call: only the first call
      // of the message carries it, so parallel calls never repeat it.
      // The transcript rescan re-derives it from the committed message
      // for rounds the live watch missed entirely.
      const progress = publicProgressOf(fullText);
      let progressCarried = false;
      const content = Array.isArray(m?.content) ? m.content : [];
      for (let bi = 0; bi < content.length; bi++) {
        const b = content[bi];
        if (b?.type === 'toolCall' && b?.name) {
          const carryProgress = Boolean(progress && !progressCarried);
          if (carryProgress) progressCarried = true;
          const sourceKey = toolSourceKey((it as any)?.id, mi, bi);
          const meta = String(b.name) === 'delegate' ? delegateCallTaskMeta(b.arguments ?? {}) : undefined;
          one.push({
            kind: 'call',
            callId: b.id ? String(b.id) : undefined,
            ...(sourceKey ? { sourceKey } : {}),
            name: String(b.name),
            args: JSON.stringify(b.arguments ?? {}).slice(0, 500),
            ...(purpose ? { purpose } : {}),
            ...(carryProgress ? { progress } : {}),
            ...(meta ? { taskCount: meta.taskCount, taskIds: meta.taskIds, taskFingerprints: meta.taskFingerprints } : {}),
          });
        }
      }
    }
    perEntry.push(one);
  }
  return perEntry.flat();
}

/** Bytes, not characters: a 1000-character Chinese result is 3000 bytes and must not be inlined */
export function toolResultBytes(text: string): number {
  return Buffer.byteLength(text);
}
