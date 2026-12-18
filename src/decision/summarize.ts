/**
 * Source parsing and turn grouping.
 *
 * Pure functions over already-read text (plus an injected blob reader):
 * attribution uses seq and turn identifiers only, and run.finished never
 * participates. Both the live watch order (tool events inside the started
 * segment) and the transcript backfill order (tool events appended after
 * the terminal event) land on the turn that owns the segment.
 */
import { previewText } from './redact.ts';
import { isExecutionTool, isVerifiedCompletedTurn, textHasFailureEvidence, textHasTestPassEvidence, toolHasFailure } from './evidence.ts';

export interface SourceEvent {
  seq: number;
  ts: string;
  type: string;
  run_id: string;
  node_id?: string;
  payload: Record<string, unknown>;
}

export interface BadLine { seq: number | null; line: number; error: string }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Parse one run's events jsonl text, quarantining bad lines and foreign runs. */
export function parseEventsText(text: string, runId: string): { events: SourceEvent[]; bad: BadLine[] } {
  const events: SourceEvent[] = [];
  const bad: BadLine[] = [];
  const lines = text.split('\n');
  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      bad.push({ seq: null, line: lineNo, error: 'bad-json' });
      return;
    }
    if (!isRecord(parsed) || typeof parsed.seq !== 'number' || typeof parsed.type !== 'string' || !parsed.type) {
      const seq = isRecord(parsed) && typeof parsed.seq === 'number' ? parsed.seq : null;
      bad.push({ seq, line: lineNo, error: 'bad-envelope' });
      return;
    }
    if (parsed.run_id !== runId) {
      bad.push({ seq: parsed.seq, line: lineNo, error: 'run-mismatch' });
      return;
    }
    events.push({
      seq: parsed.seq,
      ts: typeof parsed.ts === 'string' ? parsed.ts : '',
      type: parsed.type,
      run_id: runId,
      node_id: typeof parsed.node_id === 'string' ? parsed.node_id : undefined,
      payload: isRecord(parsed.payload) ? parsed.payload : {},
    });
  });
  events.sort((a, b) => a.seq - b.seq);
  return { events, bad };
}

export interface GroupedTool {
  name: string;
  callId: string | null;
  called?: SourceEvent;
  result?: SourceEvent;
}

export interface GroupedTurn {
  turnIndex: number;
  taskIndex: number;
  nodeId: string | null;
  startSeq: number;
  input?: SourceEvent;
  /** Owning task_input event; injection turns inherit it. */
  taskInput?: SourceEvent;
  answer?: SourceEvent;
  terminal?: SourceEvent;
  attribution: 'ok' | 'missing-id' | 'mismatched' | 'conflicting';
  tools: GroupedTool[];
  artifacts: SourceEvent[];
}

const INPUT_KINDS = new Set(['task_input', 'injection']);
const TERMINAL_TYPES = new Set(['node.succeeded', 'node.failed']);

/**
 * Collapse own terminals to one unambiguous terminal type. Same-type
 * duplicates are accepted (the pi adapter emits an assistant and tool
 * node.succeeded under one turn id); differing outputs/reasons or mixed
 * succeeded+failed stay conflicting.
 */
function selectOwnTerminal(own: SourceEvent[]): { terminal?: SourceEvent; conflicting: boolean } {
  if (own.length === 0) return { conflicting: false };
  const types = new Set(own.map((e) => e.type));
  if (types.size > 1) return { conflicting: true };
  if (own.length === 1) return { terminal: own[0], conflicting: false };
  const last = own[own.length - 1]!;
  if (last.type === 'node.failed') {
    const reasons = own.map((e) => String(e.payload.reason ?? e.payload.error ?? ''));
    return new Set(reasons).size > 1 ? { conflicting: true } : { terminal: last, conflicting: false };
  }
  const outputs = own.filter((e) => typeof e.payload.output === 'string' && e.payload.output.length > 0);
  if (outputs.length === 0) return { terminal: last, conflicting: false };
  const distinct = new Set(outputs.map((e) => String(e.payload.output)));
  if (distinct.size > 1) return { conflicting: true };
  return { terminal: outputs[outputs.length - 1], conflicting: false };
}

/** Split a run's events into turn segments, one per node.started. */
export function groupTurns(events: SourceEvent[]): GroupedTurn[] {
  const starts = events.filter((e) => e.type === 'node.started');
  if (!starts.length) return [];
  const turns: GroupedTurn[] = [];
  let taskIndex = 0;
  let currentTaskInput: SourceEvent | undefined;
  starts.forEach((start, i) => {
    const from = start.seq;
    const to = i + 1 < starts.length ? starts[i + 1]!.seq : Number.POSITIVE_INFINITY;
    const prevStart = i > 0 ? starts[i - 1]!.seq : Number.NEGATIVE_INFINITY;
    const segment = events.filter((e) => e.seq >= from && e.seq < to);
    const turn: GroupedTurn = { turnIndex: i, taskIndex, nodeId: start.node_id ?? null, startSeq: from, attribution: 'ok', tools: [], artifacts: [] };
    let eventConflict = false;
    const conflicts = (e: SourceEvent) => Boolean(start.node_id) && e.node_id !== undefined && e.node_id !== start.node_id;
    // Input: the nearest input event after the previous turn started and
    // before this turn started (first turn: anything before it). A new
    // task_input starts a new task cohort; injections continue the task and
    // inherit the owning task_input text for action intent. Input events
    // carrying a conflicting node id are excluded and poison the turn.
    const inputs = events.filter((e) => e.type === 'judgment.recorded' && INPUT_KINDS.has(String(e.payload.kind)) && e.seq > prevStart && e.seq < from);
    const cleanInputs = inputs.filter((e) => {
      if (!conflicts(e)) return true;
      eventConflict = true;
      return false;
    });
    if (cleanInputs.length) turn.input = cleanInputs[cleanInputs.length - 1];
    const taskInputs = cleanInputs.filter((e) => String(e.payload.kind) === 'task_input');
    if (taskInputs.length) {
      if (i > 0) taskIndex += 1;
      currentTaskInput = taskInputs[taskInputs.length - 1];
    }
    turn.taskIndex = taskIndex;
    turn.taskInput = currentTaskInput;
    // Terminal: own terminals must agree on one type; foreign terminals
    // or mixed/differing own terminals are ambiguous: never borrow and
    // never pick an outcome arbitrarily.
    const terminals = segment.filter((e) => TERMINAL_TYPES.has(e.type));
    const own = start.node_id ? terminals.filter((e) => e.node_id === start.node_id) : [];
    const foreign = terminals.filter((e) => e.node_id !== start.node_id);
    if (!start.node_id) {
      turn.attribution = 'missing-id';
    } else if (own.length === 0 && foreign.length > 0) {
      turn.attribution = 'mismatched';
    } else if (foreign.length > 0) {
      turn.attribution = 'conflicting';
    } else {
      const selected = selectOwnTerminal(own);
      if (selected.conflicting) turn.attribution = 'conflicting';
      else {
        turn.attribution = 'ok';
        if (selected.terminal) turn.terminal = selected.terminal;
      }
    }
    if (turn.terminal?.type === 'node.succeeded') turn.answer = turn.terminal;
    // Tools and artifacts belong to the segment unless they explicitly
    // carry a conflicting node id; such a conflict poisons the whole turn.
    // Tools: pair called/result by call id, keep seq order of first sighting.
    const byCallId = new Map<string, GroupedTool>();
    const anonymous: GroupedTool[] = [];
    const slot = (ev: SourceEvent): GroupedTool => {
      const callId = typeof ev.payload.call_id === 'string' && ev.payload.call_id ? ev.payload.call_id : null;
      if (callId) {
        let t = byCallId.get(callId);
        if (!t) {
          t = { name: String(ev.payload.name ?? 'tool'), callId };
          byCallId.set(callId, t);
          turn.tools.push(t);
        }
        return t;
      }
      let t = anonymous.find((x) => x.name === String(ev.payload.name ?? 'tool') && (ev.type === 'tool.called' ? !x.called : !x.result));
      if (!t) {
        t = { name: String(ev.payload.name ?? 'tool'), callId: null };
        anonymous.push(t);
        turn.tools.push(t);
      }
      return t;
    };
    for (const e of segment) {
      if (e.type === 'node.started' || TERMINAL_TYPES.has(e.type)) continue;
      if (conflicts(e)) {
        eventConflict = true;
        continue;
      }
      if (e.type === 'tool.called') slot(e).called = e;
      else if (e.type === 'tool.result') slot(e).result = e;
      else if (e.type === 'artifact.written') turn.artifacts.push(e);
    }
    if (eventConflict) {
      turn.attribution = 'conflicting';
      turn.terminal = undefined;
      turn.answer = undefined;
    }
    turns.push(turn);
  });
  return turns;
}

const BLOB_HASH_RE = /^[0-9a-f]{16}$/;

/** Test-failure and test-pass markers live in evidence.ts; facts are scanned from the FULL result text. */

const IDENT_MAX = 64;
const NODE_ID_MAX = 64;
const REASON_MAX = 120;

function refOf(e: SourceEvent): string {
  return `seq:${e.seq}:${e.type}`;
}

type TextOutcome = { text: string } | { gap: 'missing-blob' | 'invalid-blob-ref' } | { missing: true };

function eventText(e: SourceEvent, inlineKeys: string[], blobKeys: string[], readBlob: (hash: string) => string | undefined): TextOutcome {
  // The blob is the full text; the inline field is only a preview. When a
  // blob reference is present it wins: a missing/invalid blob is a gap,
  // never a silent fall back to the preview.
  for (const k of blobKeys) {
    const v = e.payload[k];
    if (typeof v === 'string') {
      if (!BLOB_HASH_RE.test(v)) return { gap: 'invalid-blob-ref' };
      const blob = readBlob(v);
      return blob === undefined ? { gap: 'missing-blob' } : { text: blob };
    }
  }
  for (const k of inlineKeys) {
    const v = e.payload[k];
    if (typeof v === 'string') return { text: v };
  }
  return { missing: true };
}

/** Build the model-facing summary for one grouped turn; unreadable when a needed blob is absent. */
export function buildTurnSummary(
  turn: GroupedTurn,
  readBlob: (hash: string) => string | undefined,
  preview: (text: string) => string = previewText,
): import('./types.ts').TurnSummary {
  // Source node ids are arbitrary strings: redact and bound before they
  // reach the model or a stored record. Matching already happened above.
  const nodeId = turn.nodeId ? preview(turn.nodeId).slice(0, NODE_ID_MAX) : null;
  const refs: string[] = [];
  let inputPreview: string | null = null;
  let inputKind: 'task_input' | 'injection' | null = null;
  if (turn.input) {
    inputKind = String(turn.input.payload.kind) === 'injection' ? 'injection' : 'task_input';
    const out = eventText(turn.input, ['text'], [], readBlob);
    if ('text' in out) inputPreview = preview(out.text);
    else if ('gap' in out) return unreadable(turn, out.gap, nodeId);
    else inputPreview = null;
    if (inputPreview !== null) refs.push(refOf(turn.input));
  }
  let taskInputPreview: string | null = null;
  if (turn.taskInput) {
    const out = eventText(turn.taskInput, ['text'], [], readBlob);
    if ('text' in out) taskInputPreview = preview(out.text);
    else if ('gap' in out) return unreadable(turn, out.gap, nodeId);
  }
  let answerPreview: string | null = null;
  let answerRef: string | null = null;
  if (turn.answer) {
    const out = eventText(turn.answer, ['output'], ['output_blob'], readBlob);
    if ('text' in out) {
      answerPreview = preview(out.text);
      answerRef = refOf(turn.answer);
      refs.push(answerRef);
    } else if ('gap' in out) {
      return unreadable(turn, out.gap, nodeId);
    }
  }
  let toolGap: 'missing-blob' | 'invalid-blob-ref' | null = null;
  const tools: import('./types.ts').ToolFact[] = turn.tools.map((t) => {
    const src = t.result ?? t.called!;
    const out = t.result ? eventText(t.result, ['text'], ['blob'], readBlob) : ({ missing: true } as TextOutcome);
    if ('gap' in out) toolGap = out.gap;
    const fullText = 'text' in out ? out.text : '';
    refs.push(refOf(src));
    return {
      // Names and call ids are source strings too: redacted and bounded.
      name: preview(t.name).slice(0, IDENT_MAX),
      callId: t.callId === null ? null : preview(t.callId).slice(0, IDENT_MAX),
      isError: t.result ? t.result.payload.is_error === true : false,
      answered: Boolean(t.result),
      textPreview: preview(fullText),
      hasFailureEvidence: isExecutionTool(t.name) && textHasFailureEvidence(fullText),
      hasTestPassEvidence: isExecutionTool(t.name) && textHasTestPassEvidence(fullText),
      ref: refOf(src),
    };
  });
  if (toolGap) return unreadable(turn, toolGap, nodeId);
  for (const a of turn.artifacts) refs.push(refOf(a));
  const failed = turn.terminal?.type === 'node.failed';
  const succeeded = turn.terminal?.type === 'node.succeeded';
  const reasonRaw = failed ? turn.terminal?.payload.reason ?? turn.terminal?.payload.error : null;
  return {
    turnIndex: turn.turnIndex,
    taskIndex: turn.taskIndex,
    nodeId,
    startSeq: turn.startSeq,
    inputKind,
    inputPreview: inputPreview !== null ? inputPreview : (turn.input ? '' : null),
    inputRef: turn.input && inputPreview !== null ? refOf(turn.input) : null,
    taskInputPreview,
    answerPreview,
    answerRef,
    tools,
    artifactCount: turn.artifacts.length,
    terminal: succeeded ? 'succeeded' : failed ? 'failed' : null,
    // Terminal reasons may carry sensitive error text: redacted + bounded.
    terminalReason: typeof reasonRaw === 'string' ? preview(reasonRaw).slice(0, REASON_MAX) : failed ? 'unknown' : null,
    attribution: turn.attribution,
    readable: true,
    unreadableReason: null,
    refs,
  };
}

function unreadable(turn: GroupedTurn, kind: 'missing-blob' | 'invalid-blob-ref', nodeId: string | null): import('./types.ts').TurnSummary {
  return {
    turnIndex: turn.turnIndex,
    taskIndex: turn.taskIndex,
    nodeId,
    startSeq: turn.startSeq,
    inputKind: null,
    inputPreview: null,
    inputRef: null,
    taskInputPreview: null,
    answerPreview: null,
    answerRef: null,
    tools: [],
    artifactCount: 0,
    terminal: null,
    terminalReason: null,
    attribution: turn.attribution,
    readable: false,
    unreadableReason: kind,
    refs: [],
  };
}

/** Slice the bounded same-task window ending at endIndex; facts are evidence-verified. */
export function buildWindowSummary(summaries: import('./types.ts').TurnSummary[], endIndex: number, windowSize: number): import('./types.ts').WindowSummary {
  const size = Math.max(1, Math.floor(windowSize) || 1);
  // Windows never cross a task boundary: a new task_input resets the span.
  const task = summaries[endIndex]?.taskIndex ?? 0;
  let taskStart = endIndex;
  while (taskStart > 0 && summaries[taskStart - 1]!.taskIndex === task) taskStart -= 1;
  const startTurnIndex = Math.max(taskStart, endIndex - size + 1);
  const turns = summaries.slice(startTurnIndex, endIndex + 1).map((s) => {
    const trustworthy = s.readable && s.attribution === 'ok';
    const firstError = s.tools.find(toolHasFailure);
    let failedSig: string | null = null;
    if (trustworthy) {
      if (s.terminal === 'failed') failedSig = `failed:${shortHash((s.terminalReason ?? 'unknown').slice(0, 120))}`;
      else if (firstError) failedSig = `tool:${firstError.name}:${shortHash(`${firstError.name}:${firstError.textPreview.slice(0, 120)}`)}`;
    }
    return {
      turnIndex: s.turnIndex,
      // Same evidence rule as the turn-outcome judgment: verbal claims and
      // unmatched tools never count as verified completion here either.
      completed: isVerifiedCompletedTurn(s),
      failedSig,
      toolSuccess: trustworthy ? s.tools.filter((t) => t.answered && !toolHasFailure(t)).length : 0,
      readable: trustworthy,
    };
  });
  return {
    endTurnIndex: endIndex,
    startTurnIndex,
    windowSize: size,
    turns,
    refs: turns.map((t) => `turn:${t.turnIndex}`),
  };
}

function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
