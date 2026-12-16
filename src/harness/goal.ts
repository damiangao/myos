/**
 * Goal: an explicit, durable objective for one MYOS session.
 *
 * Why a session document: a goal spans many `session.ask` turns and process
 * restarts, so its original wording, scope, limits, evidence baseline and
 * pending continuation must survive independently of in-memory state. The
 * host drives the next round only after the previous round really ended;
 * durable's onYield hook never auto-continues (docs/plan/agent-workflow.md).
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { defineDocFamily } from '@earendil-works/pi-durable';
import { delegateCallTaskMeta } from './stream.ts';

export const GOAL_BLOCKED_MARKER = 'GOAL_BLOCKED';
export const GOAL_REVIEW_MARKER = 'GOAL_REVIEW';
export const GOAL_DEFAULT_MINUTES = 60;
export const GOAL_DEFAULT_ROUNDS = 10;
export const GOAL_MAX_MINUTES = 120;
export const GOAL_MAX_ROUNDS = 20;
export const GOAL_MAX_FILES = 12;

export const GOAL_STOP_CRITERIA_TEXT =
  '允许文件全部产生实际变更 / GOAL_BLOCKED / GOAL_REVIEW / 连续 2 次无新证据 / 轮次或时限';

/** Persisted per-session goal state. All fields are JSON-safe; absent values use empty string or 0. */
export type GoalDocState = {
  state: string;
  objective: string;
  files: string[];
  cwd: string;
  minutes: number;
  rounds: number;
  round: number;
  until: number;
  startedAt: number;
  pausedAt: number;
  reason: string;
  base: string[];
  prior: string;
  stale: number;
  costUsd: number;
  delegates: number;
  pendingRoundId: string;
  pendingRound: number;
  pendingAt: number;
  lastRoundId: string;
  lastRunId: string;
  lastStatus: string;
  /** Number of rounds actually dispatched (admitted to durable), across restarts. */
  dispatched: number;
  /** Round id whose dispatch is already counted, so retries never count twice. */
  dispatchedRoundId: string;
  /** Stable background job ids the goal is waiting on after a delegated round. */
  waitJobIds: string[];
  /** Parent round id whose background delegates the goal is waiting on. */
  waitRoundId: string;
  /** Background jobs handed off during this goal, so their terminal cost is counted once. */
  backgroundJobIds: string[];
  /** Background jobs whose terminal cost is already included in costUsd. */
  costedBackgroundJobs: string[];
  /** Per-round parent+foreground cost already included in costUsd, so late-arriving run events add only the delta. */
  roundCosts: Record<string, number>;
  /** Question keys (`jobId:seq`) already used for a bounded question wake in this wait. */
  wokenQuestionKeys: string[];
};

export function emptyGoalState(): GoalDocState {
  return {
    state: 'none',
    objective: '',
    files: [],
    cwd: '',
    minutes: 0,
    rounds: 0,
    round: 0,
    until: 0,
    startedAt: 0,
    pausedAt: 0,
    reason: '',
    base: [],
    prior: '',
    stale: 0,
    costUsd: 0,
    delegates: 0,
    pendingRoundId: '',
    pendingRound: 0,
    pendingAt: 0,
    lastRoundId: '',
    lastRunId: '',
    lastStatus: '',
    dispatched: 0,
    dispatchedRoundId: '',
    waitJobIds: [],
    waitRoundId: '',
    backgroundJobIds: [],
    costedBackgroundJobs: [],
    roundCosts: {},
    wokenQuestionKeys: [],
  };
}

/** Session-scoped document family keyed by the public session id. */
export const GoalDoc = defineDocFamily<GoalDocState, null>({
  kind: 'myos.goal',
  version: 1,
  scope: 'session',
  family: true,
  initial: () => emptyGoalState(),
  checkpointWhen: () => true,
});

/** Count one dispatched round exactly once in the durable document. */
export function markGoalRoundDispatched(goal: GoalDocState, roundId: string): boolean {
  if (!roundId || goal.dispatchedRoundId === roundId) return false;
  goal.dispatched = (goal.dispatched ?? 0) + 1;
  goal.dispatchedRoundId = roundId;
  return true;
}

/** Continuation rounds already consumed by dispatched rounds (first round is free). */
export function goalContinuationsUsed(goal: Pick<GoalDocState, 'dispatched'>): number {
  return Math.max(0, (goal.dispatched ?? 0) - 1);
}

/** Whether every allowed model round (rounds + 1) has already been dispatched. */
export function goalRoundBudgetExhausted(goal: Pick<GoalDocState, 'dispatched' | 'rounds'>): boolean {
  return (goal.dispatched ?? 0) > goal.rounds;
}

/** Whether a stored goal still expects host-driven continuation or background waiting. */
export function goalIsUnfinished(goal: GoalDocState | undefined): boolean {
  return Boolean(goal && (goal.state === 'running' || goal.state === 'waiting-background'));
}

/** Validates the file scope shared by start parsing and manifest checks. */
export function validGoalFiles(files: unknown): files is string[] {
  return Array.isArray(files) && files.length <= GOAL_MAX_FILES && files.every((f) =>
    typeof f === 'string' && f.trim() !== '' && !isAbsolute(f) && !f.split('/').includes('..'));
}

export type GoalCommand =
  | { kind: 'status' }
  | { kind: 'pause' }
  | { kind: 'clear' }
  | { kind: 'resume'; minutes?: number; rounds?: number }
  | { kind: 'start'; objective: string; minutes: number; rounds: number; files: string[] }
  | { kind: 'error'; message: string };

function parseLimit(name: 'minutes' | 'rounds', raw: string): number | undefined {
  if (!/^[1-9]\d*$/.test(raw)) return undefined;
  const n = Number(raw);
  const max = name === 'minutes' ? GOAL_MAX_MINUTES : GOAL_MAX_ROUNDS;
  return Number.isInteger(n) && n >= 1 && n <= max ? n : undefined;
}

/**
 * Parse `/goal ...` arguments.
 * Grammar: status | pause | clear | resume [--minutes N] [--rounds N] |
 *          [--minutes N --rounds N] <objective> [:: file1,file2]
 */
export function parseGoalCommand(args: string): GoalCommand {
  const a = args.trim();
  if (!a || a === 'status') return { kind: 'status' };
  if (a === 'pause') return { kind: 'pause' };
  if (a === 'clear') return { kind: 'clear' };
  if (/^resume(?:\s|$)/.test(a)) {
    let rest = a.slice('resume'.length).trim();
    const input: { minutes?: number; rounds?: number } = {};
    const seen = new Set<string>();
    while (rest.startsWith('--')) {
      const match = /^--(minutes|rounds)\s+(\S+)(?:\s+|$)/.exec(rest);
      if (!match || seen.has(match[1]!)) {
        return { kind: 'error', message: '用法：/goal resume [--minutes 1..120] [--rounds 1..20]' };
      }
      const value = parseLimit(match[1] as 'minutes' | 'rounds', match[2]!);
      if (value === undefined) {
        return { kind: 'error', message: '用法：/goal resume [--minutes 1..120] [--rounds 1..20]' };
      }
      seen.add(match[1]!);
      input[match[1] as 'minutes' | 'rounds'] = value;
      rest = rest.slice(match[0].length);
    }
    if (rest.trim()) return { kind: 'error', message: '用法：/goal resume [--minutes 1..120] [--rounds 1..20]' };
    return { kind: 'resume', ...input };
  }
  let rest = a;
  const minutes = GOAL_DEFAULT_MINUTES;
  const rounds = GOAL_DEFAULT_ROUNDS;
  const limits = { minutes, rounds };
  const seen = new Set<string>();
  while (rest.startsWith('--')) {
    const match = /^--(minutes|rounds)\s+(\S+)(?:\s+|$)/.exec(rest);
    if (!match || seen.has(match[1]!)) {
      return { kind: 'error', message: 'Invalid goal limits' };
    }
    const value = parseLimit(match[1] as 'minutes' | 'rounds', match[2]!);
    if (value === undefined) return { kind: 'error', message: 'Invalid goal limits' };
    seen.add(match[1]!);
    limits[match[1] as 'minutes' | 'rounds'] = value;
    rest = rest.slice(match[0].length);
  }
  const parts = rest.split('::');
  if (parts.length > 2) return { kind: 'error', message: 'Invalid goal' };
  const objective = parts[0]!.trim();
  const list = parts[1];
  const files = list === undefined ? [] : list.split(',').map((f) => f.trim());
  if (!objective || !validGoalFiles(files) || files.some((f) => !f)) return { kind: 'error', message: 'Invalid goal' };
  return { kind: 'start', objective, minutes: limits.minutes, rounds: limits.rounds, files };
}

/** Content hash of a goal-scoped file; null when absent, empty, too large or outside cwd. */
export function goalFileHash(cwd: string, name: string): string | null {
  try {
    const path = realpathSync(resolve(cwd, name));
    const rel = relative(realpathSync(cwd), path);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
    const stat = statSync(path);
    if (!stat.isFile() || !stat.size || stat.size > 1048576) return null;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

/** Current evidence hashes for the goal's allowed files; '' marks a missing hash. */
export function goalEvidence(cwd: string, files: readonly string[]): string[] {
  return files.map((f) => goalFileHash(cwd, f) ?? '');
}

/** Allowed files that are still missing or unchanged since the goal started. */
export function goalRemainingFiles(goal: Pick<GoalDocState, 'files' | 'base'>, nowHashes: readonly string[]): string[] {
  return goal.files.filter((_, i) => !nowHashes[i] || nowHashes[i] === goal.base[i]);
}

/** Stop candidate paths extracted from a write/edit tool call's JSON arguments. */
export function goalToolPath(argsRaw: unknown): string | undefined {
  if (typeof argsRaw !== 'string' || !argsRaw.trim()) return undefined;
  try {
    const parsed = JSON.parse(argsRaw);
    const path = parsed?.path ?? parsed?.file_path;
    return typeof path === 'string' && path ? path : undefined;
  } catch {
    return undefined;
  }
}

export interface GoalDelegateAudit {
  calls: number;
  addDelegates: number;
  unresolved: boolean;
  failed: boolean;
  unverified: boolean;
  /** Stable ids rejected before start (parameter refusal, nothing executed) with no later verified correction for the same id and original-task fingerprint yet. */
  rejectedIds: string[];
  /** Structured task ids whose result lines reported completion. */
  completedIds: string[];
  /** Structured task ids whose result lines reported failure/interruption/timeout. */
  failedIds: string[];
  /** Stable background job ids handed off by this round's delegate calls. */
  backgroundJobs: string[];
  /** Delegate (subagent) cost incurred in this round, counted once per child. */
  addCostUsd: number;
}

interface DelegateCallExpectation {
  /** Known task total, or undefined when the recorded identity cannot be trusted. */
  count?: number;
  /** Known stable task ids, in batch order, when recorded. */
  ids?: string[];
  /** Per-item original-task fingerprints, aligned with ids, when recorded. */
  fingerprints?: string[];
  /** True when a present args string is unparseable (e.g. UI-truncated): completeness is unverifiable. */
  unknown: boolean;
}

/**
 * Expected delegate batch for one call. The independent task_count/task_ids
 * recorded from the full arguments win; only short legacy events fall back
 * to parsing args. An unparseable args string is unknown, never a count of
 * 1: a >500-char multi-task call truncated for display would otherwise
 * look like a single task and a missing terminal would pass as complete.
 */
function delegateCallExpectation(payload: Record<string, unknown>): DelegateCallExpectation {
  const hasRecorded = payload.task_count !== undefined && payload.task_count !== null;
  const recordedCount = hasRecorded ? Number(payload.task_count) : NaN;
  const recordedIds = Array.isArray(payload.task_ids)
    ? payload.task_ids.filter((v): v is string => typeof v === 'string' && Boolean(v))
    : undefined;
  const rawFingerprints = payload.task_fingerprints ?? payload.taskFingerprints ?? payload.fingerprints;
  const recordedFingerprints = Array.isArray(rawFingerprints)
    && rawFingerprints.every((v): v is string => typeof v === 'string' && Boolean(v))
    ? rawFingerprints as string[]
    : undefined;
  if (Number.isInteger(recordedCount) && recordedCount >= 0) {
    const ids = recordedIds?.length ? recordedIds.slice(0, recordedCount) : undefined;
    let fingerprints = recordedFingerprints && ids && recordedFingerprints.length === ids.length
      ? recordedFingerprints.slice(0, recordedCount)
      : undefined;
    if (!fingerprints && ids) {
      // Older recorded events may carry ids without fingerprints while the
      // (short) args are still parseable: recover fingerprints from them
      // only when they describe exactly the recorded batch.
      const argsRaw = payload.args;
      const meta = typeof argsRaw === 'string' && argsRaw.trim() ? delegateCallTaskMeta(argsRaw) : undefined;
      if (meta && meta.taskIds.length === ids.length && meta.taskIds.every((v, i) => v === ids[i])) {
        fingerprints = meta.taskFingerprints;
      }
    }
    return {
      count: recordedCount,
      ...(ids ? { ids } : {}),
      ...(fingerprints ? { fingerprints } : {}),
      unknown: false,
    };
  }
  const argsRaw = payload.args;
  // A call without task arguments executes zero items; never guess 1.
  if (typeof argsRaw !== 'string' || !argsRaw.trim()) return { count: 0, unknown: false };
  // The one shared parser: blank skipping and slot numbering match execution
  // and the live/rescan recorders, so the fallback cannot drift from them.
  const meta = delegateCallTaskMeta(argsRaw);
  if (meta) return {
    count: meta.taskCount,
    ...(meta.taskIds.length ? { ids: meta.taskIds } : {}),
    ...(meta.taskIds.length ? { fingerprints: meta.taskFingerprints } : {}),
    unknown: false,
  };
  return { unknown: true };
}

/** Numeric USD amount, or undefined when absent/non-finite/negative. */
function numericUsd(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Extract a USD cost from a usage/cost shaped object; undefined when unknown. */
function extractCostUsd(source: any): number | undefined {
  if (source === null || source === undefined) return undefined;
  if (typeof source === 'number' || typeof source === 'string') return numericUsd(source);
  if (typeof source === 'object') {
    return numericUsd(source.cost) ?? numericUsd(source.cost?.total) ?? numericUsd(source.usage?.cost?.total) ?? numericUsd(source.usage?.cost);
  }
  return undefined;
}

/**
 * Parent (main-session) cost of one goal round. The live ask already returns
 * this as outcome.usage; offline reconciliation only has the stored
 * run.finished event, so fall back to that event instead of losing the
 * parent cost. A delegate run's finished event is never the parent.
 */
export function goalParentCostUsd(events: readonly any[] | undefined, usage?: unknown): number | undefined {
  const direct = extractCostUsd(usage);
  if (direct !== undefined) return direct;
  let found: number | undefined;
  for (const ev of events ?? []) {
    if (ev?.type !== 'run.finished') continue;
    const payload = ev?.payload ?? {};
    if (payload.via === 'delegate') continue;
    const cost = extractCostUsd(payload.usage) ?? extractCostUsd(payload);
    if (cost !== undefined) found = cost;
  }
  return found;
}

/** Parse stable IDs and statuses from delegate result lines; legacy lines keep working. */
function parseDelegateResultLines(text: string): { count: number; completedIds: string[]; failedIds: string[]; failed: boolean; costs: { slot: number; id: string; cost: number }[] } {
  const completedIds: string[] = [];
  const failedIds: string[] = [];
  const costs: { slot: number; id: string; cost: number }[] = [];
  let count = 0;
  let failed = false;
  for (const line of text.split('\n')) {
    const match = /^#(\d+)\s+(完成|失败|已中断|超时)(.*)$/.exec(line);
    if (!match) continue;
    count += 1;
    const status = match[2]!;
    const idMatch = /\bid=([^\s]+?)(?=\s·\s|\s|$)/.exec(match[3] ?? '');
    const id = idMatch?.[1] ?? `#${match[1]}`;
    const costMatch = /\$\s*([0-9]+(?:\.[0-9]+)?)/.exec(match[3] ?? '');
    const cost = costMatch ? numericUsd(costMatch[1]) : undefined;
    if (cost !== undefined) costs.push({ slot: Number(match[1]), id, cost });
    if (status === '完成') completedIds.push(id);
    else { failedIds.push(id); failed = true; }
  }
  return { count, completedIds, failedIds, failed, costs };
}

/** Background job ids from delegate result *head* lines only. Body text may quote an old id; a head line is the tool's own handoff record. */
function parseBackgroundHeadJobs(text: string): string[] {
  const jobs: string[] = [];
  for (const line of text.split('\n')) {
    if (!/^#\d+\s+已转入后台\b/.test(line)) continue;
    const match = /任务ID=(bg-[A-Za-z0-9_-]+)/.exec(line);
    if (match?.[1]) jobs.push(match[1]);
  }
  return jobs;
}

const DELEGATE_TERMINAL_PHASES = new Set(['ok', 'failed', 'aborted', 'timeout']);

interface StructuredTaskTerminal {
  id: string;
  phase: string;
  terminal: string;
  failed: boolean;
}

/** Inspect one round's tool events for delegate calls whose results are missing or failed. */
export function auditGoalDelegation(events: readonly any[] | undefined): GoalDelegateAudit {
  const calls = new Map<string, DelegateCallExpectation>();
  const results = new Map<string, { failed: boolean; text: string; count: number; completedIds: string[]; failedIds: string[]; isError: boolean; bgJobs: string[] }>();
  const terminalsByCall = new Map<string, Map<string, StructuredTaskTerminal>>();
  const backgroundCalls = new Set<string>();
  let anonymousCalls = 0;
  let anonymousResults = 0;
  let addDelegates = 0;
  const completedIds: string[] = [];
  const failedIds: string[] = [];
  const resultSeqByCall = new Map<string, number>();
  const terminalSeqByCall = new Map<string, number>();
  let eventSeq = 0;
  const backgroundJobs: string[] = [];
  const backgroundJobSet = new Set<string>();
  const addBackgroundJob = (value: unknown) => {
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (!id || backgroundJobSet.has(id)) return;
    backgroundJobSet.add(id);
    backgroundJobs.push(id);
  };
  // Subagent cost, counted once per child. Structured numeric costs
  // (terminal progress / delegate finished children) win over the
  // rounded `$x` amount in result text, so text records are merged
  // only when no structured record for the same child exists.
  interface CostRecord { conv?: string; callId?: string; index?: number; id?: string; cost: number; }
  const costRecords: CostRecord[] = [];
  const textCostRecords: CostRecord[] = [];
  const sameChild = (a: CostRecord, b: CostRecord): boolean => {
    if (a.conv && b.conv) return a.conv === b.conv;
    if (a.callId && b.callId && a.callId !== b.callId) return false;
    // Both index and id must agree when both are present: an OR would merge
    // different children that share only a slot or only a (duplicate) id.
    // Legacy result ids are `#<slot>`, terminal ids are `slot-<slot>`.
    const norm = (id: string) => (id.startsWith('#') ? `slot-${id.slice(1)}` : id);
    const indexMatch = a.index !== undefined && b.index !== undefined ? a.index === b.index : undefined;
    const idMatch = a.id && b.id ? norm(a.id) === norm(b.id) : undefined;
    if (indexMatch !== undefined && idMatch !== undefined) return indexMatch && idMatch;
    if (indexMatch !== undefined) return indexMatch;
    if (idMatch !== undefined) return idMatch;
    return false;
  };
  const addCostRecord = (rec: CostRecord) => {
    if (costRecords.some((r) => sameChild(r, rec))) return;
    costRecords.push(rec);
  };
  const addChildCosts = (payload: Record<string, unknown>) => {
    const children = Array.isArray(payload.children) ? payload.children : Array.isArray(payload.delegates) ? payload.delegates : undefined;
    if (!children) return;
    const callId = typeof payload.call_id === 'string' ? payload.call_id : typeof payload.callId === 'string' ? payload.callId : undefined;
    for (const [childIndex, child] of (children as any[]).entries()) {
      if (child?.background === true) continue; // background children are costed by job, not here
      const cost = extractCostUsd(child);
      if (cost === undefined) continue;
      const conv = typeof child?.conversation_id === 'string' ? child.conversation_id : typeof child?.conversationId === 'string' ? child.conversationId : undefined;
      const childId = typeof child?.id === 'string' && child.id ? child.id : undefined;
      const index = Number.isInteger(child?.index) ? Number(child.index) : childIndex;
      addCostRecord({ ...(conv ? { conv } : {}), ...(callId ? { callId } : {}), ...(index !== undefined ? { index } : {}), ...(childId ? { id: childId } : {}), cost });
    }
  };
  for (const ev of events ?? []) {
    const seq = eventSeq++;
    const payload = ev?.payload ?? {};
    addChildCosts(payload);
    if (ev?.type === 'task.progress') {
      // Structured terminal progress is the authoritative delegate outcome,
      // independent of whether the result text was stored inline or as a blob.
      if (payload.kind !== undefined && payload.kind !== 'task') continue;
      const callId = typeof payload.callId === 'string' ? payload.callId : '';
      // A background handoff emits a non-terminal progress event; remember
      // the call and its job ids so a Goal can wait for those exact jobs.
      if (callId && payload.background === true) backgroundCalls.add(callId);
      if (payload.background === true) addBackgroundJob(payload.jobId ?? payload.job_id);
      const phase = typeof payload.phase === 'string' ? payload.phase : '';
      if (!DELEGATE_TERMINAL_PHASES.has(phase)) continue;
      const terminal = typeof payload.terminal === 'string' && payload.terminal ? payload.terminal : phase;
      const index = Number.isInteger(payload.index) ? Number(payload.index) : undefined;
      const id = typeof payload.id === 'string' && payload.id ? payload.id : `#${(index ?? 0) + 1}`;
      const terminalCost = payload.background === true ? undefined : extractCostUsd(payload);
      if (terminalCost !== undefined) {
        const conv = typeof payload.conversationId === 'string' ? payload.conversationId : typeof payload.conversation_id === 'string' ? payload.conversation_id : undefined;
        addCostRecord({ ...(conv ? { conv } : {}), ...(callId ? { callId } : {}), ...(index !== undefined ? { index } : {}), id, cost: terminalCost });
      }
      if (!callId) continue;
      let bucket = terminalsByCall.get(callId);
      if (!bucket) { bucket = new Map(); terminalsByCall.set(callId, bucket); }
      bucket.set(JSON.stringify([index ?? null, id]), { id, phase, terminal, failed: phase !== 'ok' || terminal !== 'ok' });
      terminalSeqByCall.set(callId, Math.max(terminalSeqByCall.get(callId) ?? -1, seq));
      continue;
    }
    if (ev?.type === 'tool.called' && payload.name === 'delegate') {
      const expectation = delegateCallExpectation(payload);
      const id = typeof payload.call_id === 'string' ? payload.call_id : '';
      if (!id) {
        addDelegates += expectation.count ?? 0;
        anonymousCalls++;
        continue;
      }
      calls.set(id, expectation);
    } else if (ev?.type === 'tool.result' && payload.name === 'delegate') {
      const text = typeof payload.text === 'string' ? payload.text : '';
      const bgHeadJobs = parseBackgroundHeadJobs(text);
      // Structured background progress is authoritative for this call; only
      // fall back to head-line ids when no structured handoff was recorded.
      const idForBg = typeof payload.call_id === 'string' ? payload.call_id : '';
      if (!backgroundCalls.has(idForBg)) for (const jobId of bgHeadJobs) addBackgroundJob(jobId);
      const parsed = parseDelegateResultLines(text);
      const failed = Boolean(payload.is_error) || parsed.failed || /失败原因：/.test(text) || /已中断|超时/.test(text) && /终态=(?:aborted|timeout)/.test(text);
      const id = typeof payload.call_id === 'string' ? payload.call_id : '';
      for (const c of parsed.costs) {
        textCostRecords.push({ ...(id ? { callId: id } : {}), index: c.slot - 1, id: c.id, cost: c.cost });
      }
      if (!id) { anonymousResults++; continue; }
      results.set(id, { ...parsed, failed, text, isError: Boolean(payload.is_error), bgJobs: bgHeadJobs });
      resultSeqByCall.set(id, Math.max(resultSeqByCall.get(id) ?? -1, seq));
    }
  }
  let unresolved = anonymousCalls > anonymousResults;
  let failed = false;
  let unverified = false;
  // Stable ids refused before start (parameter rejection: the tool returned
  // an error with no terminals and no executed result lines, so no child
  // was ever created). They are not execution failures; a rejected pair is
  // cleared only by a complete verified success that happens LATER in
  // event order for the same stable id AND the same original-task
  // fingerprint. A success before the rejection, a different task text
  // reusing the id, or a success without a recorded fingerprint clears
  // nothing. Routing and deliverables are not part of the fingerprint, so
  // a retry that only adjusts the route or supplies deliverables clears.
  interface IdentityPair { id: string; fingerprint?: string }
  interface CallIdentityRecord { seq: number; rejected: IdentityPair[]; corrected: IdentityPair[] }
  const callRecords: CallIdentityRecord[] = [];
  const identityPairsOf = (call: DelegateCallExpectation): IdentityPair[] =>
    (call.ids ?? []).map((id, i) => ({
      id,
      ...(call.fingerprints?.[i] ? { fingerprint: call.fingerprints[i] } : {}),
    }));
  for (const [id, call] of calls) {
    // Outcome time: when this call's result and terminals were observed,
    // so corrections are ordered by completion, not by dispatch.
    const record: CallIdentityRecord = {
      seq: Math.max(resultSeqByCall.get(id) ?? -1, terminalSeqByCall.get(id) ?? -1),
      rejected: [],
      corrected: [],
    };
    callRecords.push(record);
    // Count the expected batch (0 for all-blank rejected calls); an unknown
    // total contributes only its observed terminals as a floor, never 1.
    addDelegates += call.count ?? (terminalsByCall.get(id)?.size ?? 0);
    if (!results.has(id)) { unresolved = true; continue; }
    const r = results.get(id)!;
    const terminals = terminalsByCall.get(id);
    const isBackgroundHandoff = backgroundCalls.has(id) || r.bgJobs.length > 0;
    if (isBackgroundHandoff && !terminals?.size) {
      // A background handoff has no result yet: it is pending, not complete
      // and not a verified success. A Goal round must not pass early on it.
      if (r.isError) failed = true;
      else unresolved = true;
      continue;
    }
    if (terminals?.size) {
      if (r.isError) failed = true;
      // Per-call terminal check: every recorded task id needs its own
      // terminal; a size-only check would let a wrong id stand in for
      // a missing one, and an unknown total can never pass as complete.
      if (call.unknown) unverified = true;
      else if (call.ids) {
        // Count each id with its multiplicity: duplicate ids (a custom id
        // colliding with a slot label) need one terminal per occurrence.
        const expectedCounts = new Map<string, number>();
        for (const expected of call.ids) expectedCounts.set(expected, (expectedCounts.get(expected) ?? 0) + 1);
        const actualCounts = new Map<string, number>();
        for (const t of terminals.values()) actualCounts.set(t.id, (actualCounts.get(t.id) ?? 0) + 1);
        for (const [expected, n] of expectedCounts) if ((actualCounts.get(expected) ?? 0) < n) unverified = true;
        for (const [terminalId, n] of actualCounts) if ((expectedCounts.get(terminalId) ?? 0) < n) unverified = true;
        if (call.count !== undefined && terminals.size < call.count) unverified = true;
      } else if (call.count !== undefined && terminals.size < call.count) unverified = true;
      for (const t of terminals.values()) {
        if (t.failed) { failed = true; failedIds.push(t.id); } else completedIds.push(t.id);
      }
      const callAllOk = [...terminals.values()].every((t) => !t.failed);
      let callCompleteOk = callAllOk && !r.isError && !call.unknown;
      if (callCompleteOk && call.ids) {
        const expectedCounts = new Map<string, number>();
        for (const expected of call.ids) expectedCounts.set(expected, (expectedCounts.get(expected) ?? 0) + 1);
        const actualCounts = new Map<string, number>();
        for (const t of terminals.values()) actualCounts.set(t.id, (actualCounts.get(t.id) ?? 0) + 1);
        for (const [expected, n] of expectedCounts) if ((actualCounts.get(expected) ?? 0) !== n) callCompleteOk = false;
        for (const [terminalId, n] of actualCounts) if ((expectedCounts.get(terminalId) ?? 0) !== n) callCompleteOk = false;
      }
      if (callCompleteOk && call.count !== undefined && terminals.size !== call.count) callCompleteOk = false;
      // A complete verified success for the expected (id, fingerprint)
      // pairs: the identity a later correction scan may clear with.
      if (callCompleteOk) record.corrected.push(...identityPairsOf(call));
    } else if (r.isError && !call.unknown && r.count === 0) {
      // Not-started parameter rejection: no terminals and no executed
      // result lines means the tool refused before creating any child.
      // Keep the stable ids pending until the same (id, fingerprint) is
      // corrected and completes successfully later; a different id, a
      // different task text under the same id, or an earlier success
      // clears nothing.
      if (call.ids?.length) {
        record.rejected.push(...identityPairsOf(call));
      } else if ((call.count ?? 0) > 0) {
        // A known total without stable ids cannot be corrected by identity:
        // it stays unverified instead of passing as complete.
        unverified = true;
      }
      // A zero-expected call (e.g. all-blank tasks) executed nothing and has
      // no stable id to correct, so it neither fails nor blocks the goal.
    } else {
      if (r.failed) failed = true;
      if (call.unknown || !r.text.trim()) unverified = true;
      if (!call.unknown && call.count !== undefined && r.count !== call.count) unverified = true;
      completedIds.push(...r.completedIds);
      failedIds.push(...r.failedIds);
    }
  }
  for (const [id] of results) if (!calls.has(id)) unverified = true;
  // Sequential identity scan in outcome-time order: a correction only
  // clears rejections observed before it, for the same id and the same
  // original-task fingerprint; a rejection after a success stays pending.
  let pendingRejected: IdentityPair[] = [];
  for (const record of [...callRecords].sort((a, b) => a.seq - b.seq)) {
    pendingRejected.push(...record.rejected);
    for (const corrected of record.corrected) {
      if (!corrected.fingerprint) continue;
      pendingRejected = pendingRejected.filter(
        (p) => !(p.id === corrected.id && p.fingerprint === corrected.fingerprint),
      );
    }
  }
  const uncorrectedRejected: string[] = [];
  for (const p of pendingRejected) if (!uncorrectedRejected.includes(p.id)) uncorrectedRejected.push(p.id);
  if (uncorrectedRejected.length) unverified = true;
  // Text amounts are a legacy fallback only. A structured record for the
  // same call+slot wins outright; a text slot outside the recorded batch
  // or with an id that matches no expected task is body-quoted noise, not
  // a child. This keeps old text-only events working without letting
  // arbitrary answer text invent a charge.
  const normCostId = (id: string) => (id.startsWith('#') ? `slot-${id.slice(1)}` : id);
  for (const rec of textCostRecords) {
    const structuredSameSlot = costRecords.some((r) => {
      if (r.callId && rec.callId && r.callId !== rec.callId) return false;
      if (!r.callId && !rec.callId) return r.index === rec.index;
      return r.callId === rec.callId && r.index === rec.index;
    });
    if (structuredSameSlot) continue;
    const expectation = rec.callId ? calls.get(rec.callId) : undefined;
    if (expectation) {
      if (expectation.count !== undefined && (rec.index === undefined || rec.index < 0 || rec.index >= expectation.count)) continue;
      if (expectation.ids?.length && rec.id) {
        // The text id must be the expected id for *this* slot; a known id
        // belonging to another slot is a quoted line, not this child.
        const expectedAtSlot = expectation.ids[rec.index ?? -1];
        if (!expectedAtSlot || normCostId(expectedAtSlot) !== normCostId(rec.id)) continue;
      }
    }
    addCostRecord(rec);
  }
  const addCostUsd = costRecords.reduce((sum, r) => sum + r.cost, 0);
  return { calls: calls.size + anonymousCalls, addDelegates, unresolved, failed, unverified, rejectedIds: uncorrectedRejected, completedIds, failedIds, backgroundJobs, addCostUsd };
}

export interface GoalDecision {
  action: 'continue' | 'stop';
  state: string;
  reason: string;
  round: number;
  stale: number;
  prior: string;
  pendingFiles: string[];
  addDelegates: number;
  addCostUsd: number;
}

export interface GoalDecisionInput {
  goal: GoalDocState;
  now: number;
  status: string;
  answer: string;
  nowHashes: string[];
  changed: boolean;
  delegate: GoalDelegateAudit;
}

/**
 * Pure stop/continue decision for one finished goal round, mirroring
 * ~/.pi/agent/extensions/goal.ts: terminal cancellation/failure stops the
 * goal; observable file evidence, stop markers, stale rounds, continuation
 * rounds and the absolute deadline decide otherwise.
 */
export function decideGoalRound(input: GoalDecisionInput): GoalDecision {
  const { goal, now, status, answer, nowHashes, changed, delegate } = input;
  const pendingFiles = goalRemainingFiles(goal, nowHashes);
  const stop = (state: string, reason: string, extra: Partial<GoalDecision> = {}): GoalDecision => ({
    action: 'stop', state, reason, round: goal.round, stale: goal.stale, prior: goal.prior, pendingFiles, addDelegates: delegate.addDelegates, addCostUsd: delegate.addCostUsd ?? 0, ...extra,
  });
  if (status === 'aborted') return stop('interrupted', 'aborted');
  if (status === 'timeout') return stop('timeout', 'timeout');
  if (status === 'failed') return stop('failed', 'failed');
  if (now >= goal.until) return stop('timeout', 'deadline');
  if (delegate.unresolved) return stop('paused-delegation', 'unconfirmed-delegation');
  if (delegate.failed) return stop('delegate-failed', 'delegate-failed');
  if (delegate.unverified) return stop('delegate-unverified', 'unverified-delegation');
  const text = answer.trim();
  if (text.endsWith(GOAL_BLOCKED_MARKER)) return stop('blocked', 'blocked');
  if (goal.files.length && !pendingFiles.length) return stop('files-ready-review', 'files-changed');
  if (!goal.files.length && text.endsWith(GOAL_REVIEW_MARKER)) return stop('review', 'review');
  const key = JSON.stringify(nowHashes);
  const stale = !changed && goal.prior === key ? goal.stale + 1 : 0;
  if (stale >= 2) return stop('limit', 'stalled', { stale, prior: key });
  if (goal.round >= goal.rounds) return stop('limit', 'rounds', { stale, prior: key });
  return {
    action: 'continue',
    state: 'running',
    reason: '',
    round: goal.round + 1,
    stale,
    prior: key,
    pendingFiles,
    addDelegates: delegate.addDelegates,
    addCostUsd: delegate.addCostUsd ?? 0,
  };
}

export type GoalBackgroundWaitDecision =
  | { action: 'wait' }
  | { action: 'wake'; question?: { jobId: string; seq: number } }
  | { action: 'stop'; state: string; reason: string };

/** Stable key for one child question inside a goal wait. */
export function goalQuestionKey(jobId: string, seq: number): string {
  return `${jobId}:${seq}`;
}

/**
 * Pure wake decision for a goal waiting on background delegate jobs.
 * Every waited job succeeding (ok) wakes the next goal round once; a live job
 * with a new unanswered parent question wakes once per question sequence (the
 * caller persists the claimed key); failed/aborted/timed-out/missing jobs,
 * expired deadline, or exhausted round quota stop without dispatch.
 */
export function decideGoalBackgroundWait(input: {
  goal: Pick<GoalDocState, 'until' | 'round' | 'rounds' | 'dispatched' | 'waitJobIds' | 'wokenQuestionKeys'>;
  now: number;
  statuses: readonly string[];
  pendingQuestions?: readonly { jobId: string; seq: number }[];
}): GoalBackgroundWaitDecision {
  const { goal, now, statuses } = input;
  if (now >= goal.until) return { action: 'stop', state: 'timeout', reason: 'deadline' };
  if (goal.round > goal.rounds || (goal.dispatched ?? 0) > goal.rounds) {
    return { action: 'stop', state: 'limit', reason: 'rounds' };
  }
  const expected = Array.isArray(goal.waitJobIds) ? goal.waitJobIds : [];
  if (!expected.length || statuses.length !== expected.length) {
    return { action: 'stop', state: 'paused-delegation', reason: 'result-unclear' };
  }
  if (statuses.some((status) => status === 'failed' || status === 'aborted' || status === 'timeout')) {
    return { action: 'stop', state: 'delegate-failed', reason: 'background-failed' };
  }
  if (statuses.every((status) => status === 'ok')) return { action: 'wake' };
  if (statuses.every((status) => status === 'ok' || status === 'queued' || status === 'running')) {
    const woken = new Set(Array.isArray(goal.wokenQuestionKeys) ? goal.wokenQuestionKeys : []);
    const waiting = new Set(expected);
    const nextQuestion = (input.pendingQuestions ?? [])
      .filter((q) => waiting.has(q.jobId) && !woken.has(goalQuestionKey(q.jobId, q.seq)))
      .sort((a, b) => a.seq - b.seq)[0];
    if (nextQuestion) return { action: 'wake', question: { jobId: nextQuestion.jobId, seq: nextQuestion.seq } };
    return { action: 'wait' };
  }
  return { action: 'stop', state: 'paused-delegation', reason: 'result-unclear' };
}

export interface PendingGoalInfo {
  sessionId: string;
  state: string;
  objective: string;
  files: string[];
  cwd: string;
  round: number;
  rounds: number;
  until: number;
  pendingRoundId?: string;
  pendingRound?: number;
  reason?: string;
  costUsd?: number;
  delegates?: number;
  dispatched?: number;
  dispatchedRoundId?: string;
  waitJobIds?: string[];
  waitRoundId?: string;
  backgroundJobIds?: string[];
  costedBackgroundJobs?: string[];
  wokenQuestionKeys?: string[];
}

export function goalToPendingInfo(sessionId: string, goal: GoalDocState | undefined): PendingGoalInfo | undefined {
  if (!goalIsUnfinished(goal)) return undefined;
  const g = goal!;
  return {
    sessionId,
    state: g.state,
    objective: g.objective,
    files: [...g.files],
    cwd: g.cwd,
    round: g.round,
    rounds: g.rounds,
    until: g.until,
    ...(g.pendingRoundId ? { pendingRoundId: g.pendingRoundId } : {}),
    ...(g.pendingRound ? { pendingRound: g.pendingRound } : {}),
    ...(g.reason ? { reason: g.reason } : {}),
    costUsd: g.costUsd,
    delegates: g.delegates,
    dispatched: g.dispatched ?? 0,
    dispatchedRoundId: g.dispatchedRoundId ?? '',
    ...(g.waitJobIds?.length ? { waitJobIds: [...g.waitJobIds] } : {}),
    ...(g.waitRoundId ? { waitRoundId: g.waitRoundId } : {}),
    ...(g.backgroundJobIds?.length ? { backgroundJobIds: [...g.backgroundJobIds] } : {}),
    ...(g.costedBackgroundJobs?.length ? { costedBackgroundJobs: [...g.costedBackgroundJobs] } : {}),
    ...(g.wokenQuestionKeys?.length ? { wokenQuestionKeys: [...g.wokenQuestionKeys] } : {}),
  };
}

/**
 * Add terminal background child costs to a goal total exactly once per job.
 * Running jobs and jobs without a known cost are left for a later call;
 * already-costed jobs are never counted again. Returns the amount added.
 */
export function addTerminalBackgroundCostsToGoal(
  goal: Pick<GoalDocState, 'costUsd' | 'costedBackgroundJobs'>,
  jobs: readonly { jobId: string; status: string; cost?: number }[],
): number {
  const costed = new Set(goal.costedBackgroundJobs ?? []);
  let added = 0;
  for (const job of jobs) {
    if (!job.jobId || costed.has(job.jobId)) continue;
    if (job.status !== 'ok' && job.status !== 'failed' && job.status !== 'aborted' && job.status !== 'timeout') continue;
    if (typeof job.cost !== 'number' || !Number.isFinite(job.cost) || job.cost < 0) continue;
    goal.costUsd += job.cost;
    added += job.cost;
    costed.add(job.jobId);
  }
  goal.costedBackgroundJobs = [...costed];
  return added;
}

/**
 * Add the not-yet-accounted delta of one round's parent+foreground cost.
 * A round whose events arrive late (abort grace expiry, crash before
 * run.finished) is topped up on the next query instead of being lost,
 * and a repeated query never adds the same amount twice. Returns the delta.
 */
export function addRoundCostDelta(
  goal: Pick<GoalDocState, 'costUsd' | 'roundCosts'>,
  roundId: string,
  currentCost: number,
): number {
  if (!roundId || !Number.isFinite(currentCost) || currentCost <= 0) return 0;
  goal.roundCosts = goal.roundCosts ?? {};
  const recorded = goal.roundCosts[roundId] ?? 0;
  const delta = currentCost - recorded;
  if (delta <= 0) return 0;
  goal.costUsd += delta;
  goal.roundCosts[roundId] = currentCost;
  return delta;
}

export function goalStateLabel(state: string): string {
  switch (state) {
    case 'running': return '运行中';
    case 'waiting-background': return '等待后台委派';
    case 'paused': return '已暂停';
    case 'paused-delegation': return '等待或核查委派结果';
    case 'delegate-failed': return '委派失败';
    case 'delegate-unverified': return '委派结果无法核验';
    case 'blocked': return '已阻塞';
    case 'review': return '待人评审';
    case 'files-ready-review': return '文件已变更，待人评审';
    case 'limit': return '达到停止判据';
    case 'timeout': return '已超时';
    case 'interrupted': return '已中断';
    case 'failed': return '失败';
    case 'user-input': return '新指令优先，原目标待确认';
    case 'none': return '无目标';
    default: return state;
  }
}

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

/** Human-readable status for `/goal` and status output. */
export function goalStatusText(goal: GoalDocState | undefined, now: number): string {
  if (!goal || goal.state === 'none') {
    return '没有目标。用法：/goal [--minutes 1..120 --rounds 1..20] <目标> [:: 文件1,文件2] | /goal status | pause | resume [--minutes N] | clear';
  }
  const lines = [
    `目标：${goal.objective}`,
    `状态：${goalStateLabel(goal.state)}（${goal.state}${goal.reason ? ` / ${goal.reason}` : ''}）`,
    `轮次：续行 ${goal.round}/${goal.rounds}（最多 ${goal.rounds + 1} 轮模型请求）`,
    `时限：剩余 ${formatDuration(goal.until - now)}（分钟上限 ${goal.minutes}，${goal.until <= now ? '已到期' : '未到期'}）`,
    `范围：${goal.files.length ? goal.files.join(', ') : '（未限定文件，按实际改动与停止标记判断）'}`,
    `停止判据：${GOAL_STOP_CRITERIA_TEXT}`,
    `已用：费用 $${goal.costUsd.toFixed(4)} · 委派 ${goal.delegates} 个`,
    `项目：${goal.cwd}`,
  ];
  if (goal.state === 'waiting-background') {
    lines.push(`等待后台委派：${(goal.waitJobIds ?? []).join('、') || '（无）'}（全部成功后自动续行；失败/取消/超时/额度耗尽不续行）`);
  }
  if (goal.pendingRoundId) lines.push(`待续：轮次 ${goal.pendingRound} · id ${goal.pendingRoundId}`);
  return lines.join('\n');
}

/** Model-facing prompt for one goal round. */
export function goalPrompt(goal: GoalDocState, pendingFiles: readonly string[], first: boolean): string {
  const scope = goal.files.length
    ? `允许新建或修改的文件（最多 ${goal.files.length} 个）：${JSON.stringify(goal.files)}。尚未完成或未变更的文件：${JSON.stringify(pendingFiles)}。`
    : '没有限定可修改的文件；只在用户授权范围内行动。';
  const stage = first
    ? '这是目标的第一轮：先确认最小步骤并开始执行，不要在没有阻塞时提前停下。'
    : `继续目标的授权步骤（续行 ${goal.round}/${goal.rounds}）。`;
  return [
    `目标：${goal.objective}`,
    scope,
    stage,
    '只在授权范围内工作，跳过受阻步骤；不要扩大范围，也不要把新增需求当成已授权。',
    '用户明确要求独立评审时，把评审本身用 delegate 交给只读子任务真实执行（结构化 reviewer 角色），不要由主会话自评代替；没有明确的独立评审要求时不要额外委派评审。',
    `没有可执行的授权步骤时以 ${GOAL_BLOCKED_MARKER} 结尾；可以交付评审时以 ${GOAL_REVIEW_MARKER} 结尾。`,
  ].join('\n');
}

/** Pause a running goal in an existing durable transaction, used by recovery abandon. */
export async function pauseGoalInTx(tx: any, sessionId: string, reason: string): Promise<void> {
  const doc = await tx.doc(GoalDoc, sessionId, null);
  if (doc.state === 'none' || (doc.state !== 'running' && doc.state !== 'waiting-background')) return;
  doc.state = 'paused';
  doc.reason = reason;
  doc.pausedAt = Date.now();
  doc.pendingRoundId = '';
  doc.pendingRound = 0;
  doc.pendingAt = 0;
  doc.waitJobIds = [];
  doc.waitRoundId = '';
  doc.wokenQuestionKeys = [];
}

export interface GoalRoundTicket {
  roundId: string;
  round: number;
  prompt: string;
  display: string;
  objective: string;
}

export interface GoalRoundOutcome {
  status?: string;
  answer?: string;
  runId?: string;
  events?: readonly any[];
  usage?: unknown;
}

export interface GoalCommandOutcome {
  text?: string;
  run?: boolean;
}

export interface GoalResumeOutcome {
  text?: string;
  run?: boolean;
  wait?: boolean;
}

export interface GoalBackgroundWakeOutcome {
  wake: boolean;
  text?: string;
  wait?: boolean;
  question?: { jobId: string; seq: number };
}

export interface GoalNextRoundResult {
  ticket?: GoalRoundTicket;
  text?: string;
  wait?: boolean;
}

export interface GoalAfterRoundResult {
  next: boolean;
  text?: string;
  wait?: boolean;
}

export interface GoalUiAskResult {
  ok: boolean;
  text: string;
  status?: string;
  runId?: string;
  events?: readonly any[];
  usage?: unknown;
  note?: string;
}

export type GoalUiAsk = (prompt: string, display: string, opts: { runId: string; goalRound: true; signal?: AbortSignal }) => Promise<GoalUiAskResult>;

export interface GoalLoopHost {
  goalNextRound(): Promise<GoalNextRoundResult>;
  goalAfterRound(ticket: GoalRoundTicket, outcome: GoalRoundOutcome): Promise<GoalAfterRoundResult>;
  goalAbortRound(ticket: GoalRoundTicket | undefined, reason: string): Promise<GoalAfterRoundResult>;
}

/**
 * Host-driven continuation loop: ask one round, let the durable goal decide,
 * and only start the next round when it explicitly says continue. The loop
 * never runs an aborted/failed/timed-out round again, and has a hard bound
 * so a bug in decision code cannot spin forever. When `signal` aborts (even
 * while a host callback is blocked between rounds), the loop stops without
 * waiting for the stale host result and persists an interrupted goal.
 */
export async function runGoalLoop(
  host: GoalLoopHost,
  ask: GoalUiAsk,
  print: (text: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const aborted = () => Boolean(signal?.aborted);
  const stopInterrupted = async (ticket?: GoalRoundTicket) => {
    const stopped = await host.goalAbortRound(ticket, 'interrupted');
    if (stopped.text) print(stopped.text);
  };
  const waitOrAbort = async <T>(work: Promise<T>): Promise<{ aborted: true } | { aborted: false; value: T }> => {
    if (!signal) return { aborted: false, value: await work };
    if (signal.aborted) return { aborted: true };
    return await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ aborted: true });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ aborted: false, value });
        },
        (e) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(e);
        },
      );
    });
  };

  const settleWork = async (work: Promise<unknown>): Promise<void> => {
    // Bounded grace for an aborted ask to write its final usage/events, so
    // the abort backfill reads a complete round instead of a partial one.
    // A host that ignores the signal must not hang cancellation forever.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, 1500); })]);
    } catch { /* the aborted work's own outcome is discarded either way */ }
    if (timer) clearTimeout(timer);
  };
  for (let step = 0; step < 128; step++) {
    if (aborted()) { await stopInterrupted(); return; }
    const nextCall = await waitOrAbort(host.goalNextRound());
    if (nextCall.aborted) { await stopInterrupted(); return; }
    const next = nextCall.value;
    if (next.text) print(next.text);
    if (next.wait) return;
    if (!next.ticket) return;
    if (aborted()) { await stopInterrupted(next.ticket); return; }
    const ticket = next.ticket;
    let outcome: GoalRoundOutcome;
    try {
      const askWork = signal
        ? ask(ticket.prompt, ticket.display, { runId: ticket.roundId, goalRound: true, signal })
        : ask(ticket.prompt, ticket.display, { runId: ticket.roundId, goalRound: true });
      const r = signal ? await waitOrAbort(askWork) : await waitOrAbort(askWork);
      if (r.aborted) { await settleWork(askWork); await stopInterrupted(ticket); return; }
      const result = r.value;
      outcome = {
        status: result.status ?? (result.ok ? 'ok' : 'failed'),
        answer: result.text ?? '',
        runId: result.runId ?? ticket.roundId,
        events: result.events,
        usage: result.usage,
      };
    } catch (e) {
      const stopped = await host.goalAbortRound(ticket, aborted() ? 'interrupted' : 'failed');
      if (stopped.text) print(stopped.text);
      throw e;
    }
    if (aborted()) { await stopInterrupted(ticket); return; }
    const stepCall = await waitOrAbort(host.goalAfterRound(ticket, outcome));
    if (stepCall.aborted) { await stopInterrupted(); return; }
    const stepResult = stepCall.value;
    if (stepResult.text) print(stepResult.text);
    if (stepResult.wait) return;
    if (!stepResult.next) return;
  }
  const stopped = await host.goalAbortRound(undefined, 'limit');
  if (stopped.text) print(stopped.text);
}
