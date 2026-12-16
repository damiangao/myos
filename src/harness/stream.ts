/**
 * Progress visibility: turn durable's conversation watch into progress events a CLI can use.
 *
 * Why: one chat turn can take 30s or more; without progress the terminal looks frozen.
 * Source: `pi.live.generation.message` (throttled in-flight reply) and `pi.live.tools` (tool rounds).
 */
import { createHash } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';

export type Progress =
  | { kind: 'text'; text: string }
  // A public purpose sentence for the tool round in flight:
  // the model's own public text, never private reasoning. Carried on the
  // tool events that follow; tool rounds without one carry none.
  | { kind: 'purpose'; purpose: string }
  // `sourceKey` is the internal stable identity of one committed
  // toolCall block (transcript entry id + model-message index +
  // toolCall block index). It exists only to dedupe calls that carry
  // no call id across the entry watch and the final rescan; it is
  // never displayed and never written to the event log.
  // `progress` is public committed text (purpose-stripped) that the
  // throttled live partial may have missed for a fast tool round; it is
  // shown once, before the tool, and never carries private reasoning.
  // `progressAppends` marks the exact unsent suffix of a partly streamed
  // sentence: consumers append it verbatim to the segment already
  // streamed, never as a new paragraph. `progressCovered` marks a
  // sentence the live text already showed in full, so the transcript
  // rescan must backfill nothing for this call.
  // `taskCount`/`taskIds`/`taskFingerprints` are the delegate batch identity
  // recorded from the full arguments before any UI truncation: Goal auditing
  // counts and pairs terminals from these, never from the truncated `args`.
  | { kind: 'tool'; name: string; args?: string; callId?: string; sourceKey?: string; purpose?: string; progress?: string; progressAppends?: boolean; progressCovered?: boolean; taskCount?: number; taskIds?: string[]; taskFingerprints?: string[] }
  // Arguments (and purpose) filled by the transcript rescan for a call the
  // live watch already reported without them: an update to that call,
  // never a second tool observation.
  | { kind: 'toolArgs'; name: string; args?: string; callId?: string; sourceKey?: string; purpose?: string; progress?: string; progressAppends?: boolean; progressCovered?: boolean; taskCount?: number; taskIds?: string[]; taskFingerprints?: string[] }
  | { kind: 'toolResult'; name: string; text: string; isError: boolean; callId?: string; blocks?: string[] }
  // Live per-call state from `pi.live.tools`: status and the retained
  // running output, so each call shows its own progress before the turn
  // ends. Never a result: success/failure is only settled by toolResult.
  | { kind: 'toolState'; name: string; callId?: string; status: LiveToolStatus; output?: string; droppedLines?: number; droppedBytes?: number }
  | { kind: 'generation'; attempt: number }
  | { kind: 'retry'; error: string }
  | { kind: 'compacted'; trigger: string; blocking: boolean; attempt: number }
  | TaskProgress;

/** Terminal state of one delegated task, explicit for UI and Goal decisions. */
export type TaskTerminal = 'ok' | 'failed' | 'aborted' | 'timeout';

/** Public runtime progress for one delegated task (never private reasoning or secrets). */
export interface TaskProgress {
  /** Reliable start time (ms epoch) stamped when the task began running.
   * Absent means unknown: consumers must never substitute a creation time. */
  startedAt?: number;
  /** Capped one-line summary of the delegated task, for display identity. */
  task?: string;
  /** Live-only full result text (never persisted to the event log): the
   * stored `text` stays capped while detail views read this on demand. */
  result?: string;
  kind: 'task';
  /** Stable task id (structured item id, or a slot label for legacy string tasks). */
  id: string;
  index: number;
  callId?: string;
  phase: 'queued' | 'running' | 'progress' | 'ok' | 'failed' | 'aborted' | 'timeout';
  role?: string;
  model?: string;
  thinking?: string;
  deliverables?: string[];
  forbidden?: string[];
  text?: string;
  error?: string;
  terminal?: TaskTerminal;
  conversationId?: string;
  cost?: number;
  /** True for a background handoff item; `jobId` is its stable public task id. */
  background?: boolean;
  jobId?: string;
  durableTaskId?: number;
}

/**
 * Persistence-safe projection of a task progress event: the live-only full
 * result is stripped and `text` stays capped, so the event log never carries
 * the full child answer. UI consumers receive the original object instead.
 */
export function persistedTaskProgress(p: TaskProgress): TaskProgress {
  const copy = { ...p, text: p.text?.slice(0, 240) } as unknown as Record<string, unknown>;
  delete copy.result;
  return copy as unknown as TaskProgress;
}

/** Delegate batch identity taken from the full tool arguments (never the truncated UI string). */
export interface DelegateCallTaskMeta {
  taskCount: number;
  taskIds: string[];
  /** Per-item original-task fingerprints, aligned with taskIds (see delegateTaskFingerprint). */
  taskFingerprints: string[];
}

/**
 * Fingerprint of one delegate item's original task content: the task text
 * plus its forbidden constraints, hashed. Routing (role, tier, model and
 * thinking) and deliverables are deliberately excluded, so a retry that
 * only adjusts the route or supplies missing deliverables keeps the same
 * fingerprint and can still be recognised as the same task, while a
 * different task text reusing the same stable id does not.
 */
export function delegateTaskFingerprint(item: unknown): string {
  let taskText = '';
  let forbidden: unknown = null;
  if (typeof item === 'string') {
    taskText = item.trim();
  } else if (item && typeof item === 'object' && !Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    taskText = typeof obj.task === 'string' ? obj.task.trim() : '';
    const rawForbidden = obj.forbidden ?? obj.forbidden_changes ?? obj.forbiddenChanges ?? obj.forbid
      ?? obj.noTouch ?? obj.dontTouch ?? (obj as any).禁改项;
    if (Array.isArray(rawForbidden)) {
      forbidden = rawForbidden.map((v) => (typeof v === 'string' ? v.trim() : v));
    } else if (typeof rawForbidden === 'string') {
      forbidden = [rawForbidden.trim()];
    } else if (rawForbidden !== undefined && rawForbidden !== null) {
      forbidden = rawForbidden;
    }
  }
  return createHash('sha256').update(JSON.stringify([taskText, forbidden])).digest('hex');
}

/** Stable slot label for the legacy string task at this kept (executed) position. */
export function delegateSlotId(index: number): string {
  return `slot-${index + 1}`;
}

/**
 * Extract a delegate call's task total and stable task ids from its full
 * arguments (object or JSON string). Returns undefined when the arguments
 * carry no task/tasks or cannot be parsed (for example a UI string already
 * truncated to 500 chars): callers must not guess a count of 1 from that.
 *
 * This is the single task parser shared by execution validation, live/rescan
 * recording and Goal audit fallback: blank string tasks are skipped exactly
 * as normalizeDelegateArgs skips them, so the recorded count and slot ids
 * are numbered over executed tasks only, never over raw argument positions.
 */
export function delegateCallTaskMeta(args: unknown): DelegateCallTaskMeta | undefined {
  let parsed: any = args;
  if (typeof args === 'string') {
    if (!args.trim()) return undefined;
    try { parsed = JSON.parse(args); } catch { return undefined; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const taskIds: string[] = [];
  const taskFingerprints: string[] = [];
  let hadTaskField = false;
  const pushItem = (item: unknown) => {
    // A blank string task never executes, so it consumes no slot and no count.
    if (typeof item === 'string' && !item.trim()) return;
    const index = taskIds.length;
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const raw = (item as any).id ?? (item as any).step_id ?? (item as any).stepId;
      taskIds.push(typeof raw === 'string' && raw.trim() ? raw.trim() : delegateSlotId(index));
    } else {
      taskIds.push(delegateSlotId(index));
    }
    taskFingerprints.push(delegateTaskFingerprint(item));
  };
  if (parsed.tasks !== undefined) {
    hadTaskField = true;
    if (Array.isArray(parsed.tasks)) for (const item of parsed.tasks) pushItem(item);
  }
  if (parsed.task !== undefined && parsed.task !== null) {
    hadTaskField = true;
    pushItem(parsed.task);
  }
  // A call whose task/tasks fields hold only blank strings executes zero
  // items; report an explicit 0 instead of letting audit guess 1 or unknown.
  if (!hadTaskField) return undefined;
  return { taskCount: taskIds.length, taskIds, taskFingerprints };
}

/** Per-call live status reported by pi.live.tools. */
export type LiveToolStatus = 'pending' | 'running' | 'sleeping' | 'waiting' | 'done';
/** One live state update for a call; `done` here is only the slot state, never a confirmed result. */
export interface ToolStateUpdate {
  status: LiveToolStatus;
  output?: string;
  droppedLines?: number;
  droppedBytes?: number;
}


/** Public purpose marker prefix: the model writes one human sentence per tool round. */
export const PURPOSE_MARKER = '【目的】';
/** Maximum length of a compliant purpose sentence; longer lines are not purposes. */
export const PURPOSE_MAX_CHARS = 60;

/**
 * Extract the public purpose sentence from model text: the first line
 * starting with the marker, trimmed. Only this marker counts: tool
 * names, paths and argument dumps are never purposes, and a line that
 * is too long or empty is not compliant. Never reads thinking.
 */
export function purposeOf(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(PURPOSE_MARKER)) continue;
    const purpose = trimmed.slice(PURPOSE_MARKER.length).trim();
    return purpose && purpose.length <= PURPOSE_MAX_CHARS ? purpose : undefined;
  }
  return undefined;
}

/**
 * Whether the text carries a marker line that fails the purpose rules
 * (empty, or over the length limit). Such a line can be the
 * continuation of a fragment that was valid a moment ago: the watch
 * must drop the cached fragment rather than keep binding it to later
 * tool calls, or the UI would show a purpose the full response has
 * already outgrown.
 */
export function hasInvalidPurposeLine(text: string): boolean {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(PURPOSE_MARKER)) continue;
    const purpose = trimmed.slice(PURPOSE_MARKER.length).trim();
    return !purpose || purpose.length > PURPOSE_MAX_CHARS;
  }
  return false;
}

/**
 * Remove purpose lines from streamed text: purpose sentences are tool
 * progress, never part of the answer, so they must not render as reply
 * text or pollute history. Lines without the marker pass through.
 */
export function stripPurposeLines(text: string): string {
  return text.split('\n').filter((line) => !line.trim().startsWith(PURPOSE_MARKER)).join('\n');
}

/**
 * Public progress text of a complete tool round: purpose-stripped and
 * trimmed public text only. Thinking blocks are never read here; callers
 * pass text blocks alone.
 */
export function publicProgressOf(text: string): string {
  return stripPurposeLines(text).trim();
}

/**
 * Display text for a streamed partial: purpose lines are dropped, and a
 * trailing line whose use is not yet decided is held back until a later
 * chunk decides whether it is a purpose or ordinary text (a whitespace-
 * only tail, or a prefix of the marker). Emitting a whitespace tail now
 * would break the prefix contract the moment that line turns out to be
 * an indented purpose line. Ordinary text is kept verbatim once it
 * carries non-marker content; nothing is dropped or reordered.
 */
export function streamDisplayText(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith(PURPOSE_MARKER)) continue;
    const isLast = i === lines.length - 1;
    if (isLast && (!trimmed || (trimmed.length < PURPOSE_MARKER.length && PURPOSE_MARKER.startsWith(trimmed)))) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function textOf(message: any): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('');
}

function entriesModelOf(entry: any): readonly any[] {
  const msgs = entry?.value?.model ?? entry?.model ?? [];
  return Array.isArray(msgs) ? msgs : [];
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('');
}

/**
 * Stable internal identity for one committed toolCall block: the
 * transcript entry id plus the model-message index plus the toolCall
 * block index within that message. Two sources reading the same
 * committed entry (the live ConversationView watch and the final
 * transcript rescan) must agree on this key so a call without a call
 * id can still be recognised as the same call, while two same-name
 * calls in distinct positions stay distinct. Undefined when the
 * entry carries no id, in which case no caller can claim a match.
 */
export function toolSourceKey(entryId: unknown, messageIndex: number, blockIndex: number): string | undefined {
  if (entryId === undefined || entryId === null || entryId === '') return undefined;
  return `${String(entryId)}:${messageIndex}:${blockIndex}`;
}

export interface LiveEntryCall {
  kind: 'call';
  callId?: string;
  sourceKey?: string;
  name: string;
  args: string;
  taskCount?: number;
  taskIds?: string[];
  taskFingerprints?: string[];
}

export interface LiveEntryResult {
  kind: 'result';
  callId?: string;
  name: string;
  text: string;
  isError: boolean;
  blocks: string[];
}

export type LiveEntryToolEvent = LiveEntryCall | LiveEntryResult;

/**
 * Calls and results from freshly appended ConversationView entries.
 * Kept in this module (not transcript.ts) to avoid an import cycle:
 * transcript.ts imports the purpose helpers from here. Results are
 * emitted even when their text is empty (images) so the call id still
 * settles the call; pairing stays by call id only.
 */
export function liveEntryToolEvents(entries: readonly any[]): LiveEntryToolEvent[] {
  const out: LiveEntryToolEvent[] = [];
  for (const entry of entries) {
    const msgs = entriesModelOf(entry);
    for (let mi = 0; mi < msgs.length; mi++) {
      const msg = msgs[mi];
      if (msg?.role === 'toolResult') {
        const blocks = (Array.isArray(msg.content) ? msg.content : [])
          .map((b: any) => String(b?.type ?? 'unknown'));
        out.push({
          kind: 'result',
          ...(msg.toolCallId ? { callId: String(msg.toolCallId) } : {}),
          name: String(msg.toolName ?? 'tool'),
          text: contentText(msg.content),
          isError: Boolean(msg.isError),
          blocks,
        });
        continue;
      }
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (let bi = 0; bi < content.length; bi++) {
        const b = content[bi];
        if (b?.type === 'toolCall' && b?.name) {
          const sourceKey = toolSourceKey((entry as any)?.id, mi, bi);
          const meta = String(b.name) === 'delegate' ? delegateCallTaskMeta(b.arguments ?? {}) : undefined;
          out.push({
            kind: 'call',
            ...(b.id ? { callId: String(b.id) } : {}),
            ...(sourceKey ? { sourceKey } : {}),
            name: String(b.name),
            args: JSON.stringify(b.arguments ?? {}).slice(0, 500),
            ...(meta ? { taskCount: meta.taskCount, taskIds: meta.taskIds, taskFingerprints: meta.taskFingerprints } : {}),
          });
        }
      }
    }
  }
  return out;
}

function liveToolStatusOf(raw: unknown): LiveToolStatus {
  return raw === 'pending' || raw === 'sleeping' || raw === 'waiting' || raw === 'done' ? raw : 'running';
}

/**
 * Attach to a conversation and push new text/tool progress to onProgress.
 * Returns stop().
 */
/**
 * New tool calls from pi.live (pure, unit-testable).
 * `id` is the real call id ('' when live provides none) so callers can
 * dedupe the watch against the transcript rescan by call id; the
 * internal dedupe key falls back to the tool's position in live.tools,
 * which is stable across frames because that list only grows.
 */
export function newTools(live: any, seen: Set<string>): { name: string; id: string; args?: string; taskCount?: number; taskIds?: string[]; taskFingerprints?: string[] }[] {
  const out: { name: string; id: string; args?: string; taskCount?: number; taskIds?: string[]; taskFingerprints?: string[] }[] = [];
  const tools: any[] = live?.tools ?? [];
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    const id = String(t?.callId ?? t?.id ?? t?.call?.id ?? '');
    const name = String(t?.name ?? t?.call?.name ?? 'tool');
    const key = id || `${name}:${i}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rawArgs = t?.args ?? t?.arguments ?? t?.call?.arguments;
    const args = typeof rawArgs === 'string' ? rawArgs : rawArgs != null ? JSON.stringify(rawArgs).slice(0, 500) : undefined;
    const meta = name === 'delegate' && rawArgs != null ? delegateCallTaskMeta(rawArgs) : undefined;
    out.push({ name, id, args, ...(meta ? { taskCount: meta.taskCount, taskIds: meta.taskIds, taskFingerprints: meta.taskFingerprints } : {}) });
  }
  return out;
}

/** New compaction tasks from pi.live (pure, unit-testable) */
export function newCompactions(live: any, seen: Set<string>): Progress[] {
  const out: Progress[] = [];
  for (const c of (live?.compactions ?? [])) {
    const key = String(c.taskId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'compacted', trigger: String(c.trigger), blocking: Boolean(c.blocking), attempt: Number(c.attempt ?? 1) });
  }
  return out;
}

export async function watchProgress(
  conversation: any,
  context: Context,
  onProgress: (p: Progress) => void,
  progressFor?: (callId: string) => string | undefined,
): Promise<() => Promise<void>> {
  const watch = await conversation.watch(context);
  let printed = '';
  let hadGeneration = false;
  let prevPartial = '';
  let lastPurpose: string | undefined;
  const seenCompactions = new Set<string>();
  const seenTools = new Set<string>();
  // The view's initial entries belong to earlier turns. Seeding from the
  // attachment value guarantees the first callback can never replay them.
  const initialEntries = (watch as any)?.value?.entries;
  let seenEntryIds: Set<string> | undefined = Array.isArray(initialEntries)
    ? new Set<string>(initialEntries.map((it: any) => (it?.id === undefined ? '' : String(it.id))).filter(Boolean))
    : undefined;
  // Calls already reported (by id) and their arguments, shared by the
  // entry and live.tools sources so one call is never reported twice.
  const reportedCalls = new Map<string, { args?: string; taskCount?: number; taskIds?: string[]; taskFingerprints?: string[] }>();
  const liveStates = new Map<string, ToolStateUpdate>();

  const emitToolCall = (name: string, id: string, args?: string, sourceKey?: string, meta?: { taskCount?: number; taskIds?: string[]; taskFingerprints?: string[] }) => {
    let progress: string | undefined;
    let progressAppends = false;
    let progressCovered = false;
    if (id) {
      const bound = progressFor?.(id)?.trim();
      if (bound) {
        const already = printed.trim();
        if (bound === already) {
          // Fully streamed: carry no text, but say so. Without the
          // flag the session sees an empty progress and the rescan
          // backfills the whole sentence a second time.
          progressCovered = true;
        } else if (already && bound.startsWith(already)) {
          // Partly streamed: carry only the unsent suffix.
          // Trimming it would eat the word space at the cut, and
          // opening a new segment would split the sentence. The
          // streamed text may itself end with that same space, so
          // whitespace both sides already share is dropped once,
          // never twice and never at the cost of the separator.
          const rest = bound.slice(already.length);
          const shared = Math.min((/(\s*)$/.exec(printed)?.[1] ?? '').length, (/^(\s*)/.exec(rest)?.[1] ?? '').length);
          const suffix = rest.slice(shared);
          if (suffix) { progress = suffix; progressAppends = true; }
          else progressCovered = true;
        } else {
          progress = bound;
        }
        if (progress) printed = bound;
      }
    }
    onProgress({ kind: 'tool', name, args, callId: id || undefined, ...(sourceKey ? { sourceKey } : {}), ...(lastPurpose ? { purpose: lastPurpose } : {}), ...(progress ? { progress, ...(progressAppends ? { progressAppends: true } : {}) } : {}), ...(progressCovered ? { progressCovered: true } : {}), ...(meta?.taskCount !== undefined ? { taskCount: meta.taskCount, taskIds: meta.taskIds, taskFingerprints: meta.taskFingerprints } : {}) });
  };

  watch.start(async (call: any) => {
    if (call?.kind !== 'value') return;
    const view = call.value;
    const live = view?.docs?.['pi.live'];

    if (live) {
      // Generation change first, increment second: a new generation must
      // reset both the printed offset and the purpose before any suffix is
      // sliced or tool is reported. The reset must not depend on printed:
      // a pure purpose round strips to empty printed text, so gating on it
      // let that purpose survive into the next purposeless round. A new
      // generation is an absent-to-present transition or a partial that
      // does not continue the previous generation's partial (the throttled
      // watch can skip the absent frame between rounds).
      const hasGeneration = Boolean(live.generation);
      const partial = textOf(live.generation?.message);
      if (hasGeneration && (!hadGeneration || (prevPartial && !partial.startsWith(prevPartial)))) {
        printed = '';
        lastPurpose = undefined;
      }
      hadGeneration = hasGeneration;
      if (hasGeneration) prevPartial = partial;

      // Public purpose of this round, stashed before tool events so the
      // calls below carry it: the partial text is authoritative here and
      // the transcript rescan later re-derives the same binding. A
      // same-line continuation can turn a valid fragment invalid (empty
      // or over-long): the cache must then be dropped, or a later tool
      // would still inherit a purpose the full response has outgrown.
      const purposeNow = purposeOf(partial);
      if (purposeNow) {
        if (purposeNow !== lastPurpose) {
          lastPurpose = purposeNow;
          onProgress({ kind: 'purpose', purpose: purposeNow });
        }
      } else if (hasInvalidPurposeLine(partial)) {
        lastPurpose = undefined;
      }

      // In-flight reply: emit only the newly appended suffix of the
      // purpose-stripped display text, so a purpose line never renders
      // as answer text.
      const display = streamDisplayText(partial);
      if (display.startsWith(printed) && display.length > printed.length) {
        onProgress({ kind: 'text', text: display.slice(printed.length) });
        printed = display;
      }

      // Compaction: report each new task in pi.live.compactions once
      for (const p of newCompactions(live, seenCompactions)) onProgress(p);
    }

    // Committed entries appended after the watch attached: calls arrive
    // with their real arguments, results settle calls immediately (even
    // empty/image ones), and earlier turns' entries never leak in. When
    // the initial view was unreadable, treat the first observed window as
    // history rather than attributing previous turns to this one.
    const entries = view?.entries;
    if (Array.isArray(entries)) {
      if (seenEntryIds === undefined) {
        seenEntryIds = new Set<string>(entries.map((it: any) => (it?.id === undefined ? '' : String(it.id))).filter(Boolean));
      } else {
        const fresh: any[] = [];
        for (const it of entries) {
          if (it?.id === undefined) continue;
          const id = String(it.id);
          if (seenEntryIds.has(id)) continue;
          seenEntryIds.add(id);
          fresh.push(it);
        }
        for (const ev of liveEntryToolEvents(fresh)) {
          if (ev.kind === 'call') {
            const id = ev.callId ?? '';
            if (id && reportedCalls.has(id)) {
              const seen = reportedCalls.get(id)!;
              if (ev.args && seen.args !== ev.args) {
                seen.args = ev.args;
                onProgress({ kind: 'toolArgs', name: ev.name, args: ev.args, callId: id, ...(lastPurpose ? { purpose: lastPurpose } : {}), ...(ev.taskCount !== undefined ? { taskCount: ev.taskCount, taskIds: ev.taskIds, taskFingerprints: ev.taskFingerprints } : {}) });
              }
              continue;
            }
            emitToolCall(ev.name, id, ev.args, ev.sourceKey, ev.taskCount !== undefined ? { taskCount: ev.taskCount, taskIds: ev.taskIds, taskFingerprints: ev.taskFingerprints } : undefined);
            if (id) {
              reportedCalls.set(id, { args: ev.args, ...(ev.taskCount !== undefined ? { taskCount: ev.taskCount, taskIds: ev.taskIds, taskFingerprints: ev.taskFingerprints } : {}) });
              seenTools.add(id);
            }
            continue;
          }
          onProgress({
            kind: 'toolResult',
            name: ev.name,
            text: ev.text,
            isError: ev.isError,
            ...(ev.callId ? { callId: ev.callId } : {}),
            ...(ev.blocks.length ? { blocks: ev.blocks } : {}),
          });
        }
      }
    }

    if (!live) return;

    // Tool rounds: report only new calls, each bound to the current purpose.
    // A fast round can end before the throttled partial commit fires, so its
    // public text never streamed; the committed binding (afterResponse)
    // supplies it here, before the tool, emitting only what the live
    // suffix has not already shown. Parallel calls of one round share it;
    // marking it printed makes later calls in the same round skip it.
    for (const t of newTools(live, seenTools)) {
      // Without a call id there is no stable correspondence with the
      // committed entry: this slot cannot be the same call as any
      // entry call anyone can prove. Emitting it here would repeat
      // the entry's anonymous call as a second event and UI line, so
      // id-less live slots never emit `tool`; the transcript entry
      // (and the final rescan) is the authoritative source for them.
      if (!t.id) continue;
      if (reportedCalls.has(t.id)) {
        const seen = reportedCalls.get(t.id)!;
        if (t.args && seen.args !== t.args) {
          seen.args = t.args;
          onProgress({ kind: 'toolArgs', name: t.name, args: t.args, callId: t.id, ...(lastPurpose ? { purpose: lastPurpose } : {}), ...(t.taskCount !== undefined ? { taskCount: t.taskCount, taskIds: t.taskIds, taskFingerprints: t.taskFingerprints } : {}) });
        }
        continue;
      }
      emitToolCall(t.name, t.id, t.args, undefined, t.taskCount !== undefined ? { taskCount: t.taskCount, taskIds: t.taskIds, taskFingerprints: t.taskFingerprints } : undefined);
      if (t.id) reportedCalls.set(t.id, { args: t.args, ...(t.taskCount !== undefined ? { taskCount: t.taskCount, taskIds: t.taskIds, taskFingerprints: t.taskFingerprints } : {}) });
    }

    // Per-call live status/output from pi.live.tools. Emit only on change
    // so repeated frames cost nothing. Slot status `done` is not a result:
    // only a paired toolResult settles success or failure.
    const tools: any[] = live.tools ?? [];
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      const id = String(t?.callId ?? t?.id ?? t?.call?.id ?? '');
      const name = String(t?.name ?? t?.call?.name ?? 'tool');
      const key = id || `${name}:${i}`;
      const next: ToolStateUpdate = {
        status: liveToolStatusOf(t?.status),
        ...(typeof t?.output === 'string' ? { output: t.output } : {}),
        ...(typeof t?.droppedLines === 'number' ? { droppedLines: t.droppedLines } : {}),
        ...(typeof t?.droppedBytes === 'number' ? { droppedBytes: t.droppedBytes } : {}),
      };
      const prev = liveStates.get(key);
      if (prev
        && prev.status === next.status
        && prev.output === next.output
        && prev.droppedLines === next.droppedLines
        && prev.droppedBytes === next.droppedBytes) continue;
      liveStates.set(key, next);
      onProgress({ kind: 'toolState', name, ...(id ? { callId: id } : {}), ...next });
    }
  });

  return async () => { try { await watch.stop(); } catch { /* 已停 */ } };
}
