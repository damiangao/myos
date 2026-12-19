/**
 * Long-lived session: open the Harness once, ask many times.
 *
 * Why: `runInHarness` opens sqlite and rebuilds the registry on every call.
 * Acceptable for one-shot commands, but reopening per message makes the TUI visibly lag.
 * It also pays off the "one Harness per recipe node" debt.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, AssistantEntry, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { calculateCost, clampThinkingLevel, type Models, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { Agent, AgentChange } from '@earendil-works/pi-durable';
import { EventStore, type Event } from '../store/events.ts';
import { buildRegistry, effectiveToolPurpose, purposeBindingKey, type HarnessPolicy } from './registry.ts';
import { hasExplicitRegionSignal, providerCauses } from './region.ts';
import { delegateSlotId, persistedTaskProgress, stripPurposeLines, watchProgress, type Progress, type TaskProgress } from './stream.ts';
import {
  BackgroundJobDoc, BACKGROUND_DELEGATE_TASK_NAME, backgroundJobInfoFromRecord, backgroundStatusLabel,
  appendBackgroundHandoff, backgroundGuideText, backgroundQuestionKey, backgroundQuestionNoticeText, findGuideByToolTaskId,
  backgroundReminderText, DelegateQuestionAnswer, formatBackgroundList, formatBackgroundStatus,
  isTerminalTaskStatus, nextBackgroundHandoffSeq, pendingBackgroundQuestions, registerBackgroundReporter,
  resolveBackgroundLimits,
  type BackgroundHandoff, type BackgroundHandoffOutcome, type BackgroundJobInfo, type BackgroundJobState,
  type BackgroundLimits, type BackgroundNotice,
} from './background.ts';
import { toolEventsFrom } from './transcript.ts';
import { MAX_DELEGATES_PER_RUN, PARENT_TIMEOUT_REASON, outcomeMeta, runDelegate, reserveDelegateSlots, runBoundDelegateSlot, delegateRunIdFor, delegateAbortForParent, delegateEventPayload, conversationUsage, type DelegateCaller, type DelegateOutcome, type DelegateRequest, type DelegateRuntime, type DelegateToolApi } from './delegate.ts';
import { wrapModelsWithRouting, registerRoutingBinding, unregisterRoutingBinding, enterMainRoutingScope, getRoutingScope, MAIN_ROUTING_SCOPE, type RoutingBinding } from './routing.ts';
import { loadContext, renderContext } from './workspace.ts';
import { readState, renderState } from './state.ts';
import { BUDGET, renderRecall, type MemoryProvider } from './memory.ts';
import { bumpSession, currentSession, findSession, findSessionByConvId, legacyDbPath, listSessions, newSessionId, readDelegates, recordDelegate, recordSession, storeDbPath, taskInputPreview } from './home.ts';
import { resolveTrust, type TrustDecision } from './trust.ts';
import { exportTraces } from '../telemetry/otlp.ts';
import { loadOtelConfig } from '../telemetry/otel-config.ts';
import {
  GOAL_BLOCKED_MARKER, GOAL_REVIEW_MARKER,
  GoalDoc, addRoundCostDelta, addTerminalBackgroundCostsToGoal, auditGoalDelegation, decideGoalBackgroundWait, decideGoalRound, emptyGoalState, goalContinuationsUsed, goalEvidence, goalFileHash,
  goalIsUnfinished, goalParentCostUsd, goalPrompt, goalQuestionKey, goalRemainingFiles, goalRoundBudgetExhausted, goalStateLabel, goalStatusText,
  goalToPendingInfo, goalToolPath, markGoalRoundDispatched, parseGoalCommand, pauseGoalInTx,
  type GoalAfterRoundResult, type GoalBackgroundWakeOutcome, type GoalCommandOutcome, type GoalDocState, type GoalNextRoundResult,
  type GoalResumeOutcome, type GoalRoundOutcome, type GoalRoundTicket, type PendingGoalInfo,
} from './goal.ts';

export interface OpenSessionOptions {
  home: string;
  cwd: string;
  model: { provider: string; modelId: string };
  models: Models;
  thinkingLevel?: ModelThinkingLevel;
  instructions?: string;
  policy?: HarnessPolicy;
  compaction?: { reserveTokens?: number; keepRecentTokens?: number; backgroundTokens?: number; enabled?: boolean };
  /** Background child hard timeout and idle reminder overrides (env MYOS_DELEGATE_BG_* otherwise). */
  backgroundLimits?: Partial<BackgroundLimits>;
  /**
   * Session id (defaults to currentSession, creating one when absent).
   * One-shot runs pass their own id so the TUI chat session stays clean.
   */
  id?: string;
  /** Project trust override (--approve / --no-approve); otherwise trust.json or deny by default */
  approve?: boolean;
  noApprove?: boolean;
  /**
   * Recovery gate for unfinished durable work in an existing store (see RecoveryReport).
   * Opening a store resumes its scheduler as a whole, so without an explicit decision
   * openSession refuses to open it at all. Absent: blocked (non-interactive default).
   */
  recoveryDecision?: RecoveryDecision;
  /** Interactive alternative to recoveryDecision; returning cancel/undefined blocks. */
  confirmRecovery?: (report: RecoveryReport) => Promise<RecoveryDecision | undefined>;
}

/** What the user (or caller) decided about unfinished work found in an existing store. */
export interface RecoveryDecision {
  action: 'continue' | 'abandon' | 'cancel';
  /**
   * Sessions the decision covers. When present it must cover every affected session;
   * a decision for only the session being opened does not authorize resuming others.
   */
  sessions?: string[];
}

export interface UnfinishedTaskInfo {
  id: number;
  kind: string;
  conversationId: number;
  /** Public session id this task belongs to, when it can be resolved. */
  sessionId?: string;
  /** Committed record status (e.g. running), as stored by durable. */
  status: string;
  /** Scheduler-derived next state from inspect (e.g. pending, blocked). */
  stateKind: string;
  blockedReason?: string;
  owner?: number;
  startedAt?: number;
}

export interface UnfinishedSubmissionInfo {
  id: number;
  conversationId: number;
  sessionId?: string;
  type: string;
  status: string;
}

/**
 * Read-only view of unfinished work in an existing store, before any writable open.
 * Produced by Harness.open({ readOnly: true }) + inspect(): it writes nothing and
 * runs nothing (resume() on that harness throws ReadOnlySession).
 */
export interface RecoveryReport {
  dbPath: string;
  targetSessionId: string;
  tasks: UnfinishedTaskInfo[];
  submissions: UnfinishedSubmissionInfo[];
  /** Running goals awaiting a host-driven continuation, including between rounds. */
  goals?: PendingGoalInfo[];
  /** Distinct public session ids that own the unfinished work. */
  affectedSessionIds: string[];
  /** Conversation ids that could not be resolved to a public session. */
  unknownConversationIds: number[];
  /** Stable fingerprint of the unfinished set, for change detection on re-check. */
  fingerprint: string;
  /** Set when the read-only check itself failed; the store must not be opened. */
  checkError?: string;
}

/** Thrown when openSession refuses to open a store with unconfirmed unfinished work. */
export class RecoveryBlockedError extends Error {
  readonly report: RecoveryReport;
  readonly reason: string;
  constructor(report: RecoveryReport, reason: string) {
    super(`未完成任务未确认，拒绝打开会话库：${reason}`);
    this.name = 'RecoveryBlockedError';
    this.report = report;
    this.reason = reason;
  }
}

/** Human-readable rendering of a report, for the terminal prompt and error messages. */
export function formatRecoveryReport(report: RecoveryReport): string {
  const lines: string[] = ['会话库里发现未完成的任务或待续目标，未确认前不会续跑：'];
  for (const t of report.tasks) {
    lines.push(`  任务 #${t.id} ${t.kind} 会话=${t.sessionId ?? `未知(conv ${t.conversationId})`} 状态=${t.status}/${t.stateKind}${t.blockedReason ? ` 阻塞=${t.blockedReason}` : ''}${t.owner !== undefined ? ` 父任务=${t.owner}` : ''}`);
  }
  for (const s of report.submissions) {
    lines.push(`  提交 #${s.id} ${s.type}/${s.status} 会话=${s.sessionId ?? `未知(conv ${s.conversationId})`}`);
  }
  for (const g of report.goals ?? []) {
    const left = Math.max(0, Math.ceil((g.until - Date.now()) / 1000));
    lines.push(`  待续目标 会话=${g.sessionId} 状态=${g.state}/${goalStateLabel(g.state)} 续行=${g.round}/${g.rounds} 剩余=${left}s 目标=${g.objective.slice(0, 60)}${g.pendingRoundId ? ` 待续轮次=${g.pendingRoundId}` : ''}${g.waitJobIds?.length ? ` 等待后台=${g.waitJobIds.join(',')}` : ''}`);
  }
  if (report.affectedSessionIds.length) lines.push(`  受影响会话：${report.affectedSessionIds.join(', ')}`);
  if (report.unknownConversationIds.length) lines.push(`  无法归属的会话：${report.unknownConversationIds.join(', ')}`);
  if (report.checkError) lines.push(`  检查失败：${report.checkError}`);
  return lines.join('\n');
}

/**
 * Fingerprint of an unfinished set: any task/submission/goal change alters it.
 * Session attribution is part of it, so rebinding or losing a sessions.json
 * / delegates.json mapping during confirmation changes the fingerprint
 * even when task/submission ids and statuses are unchanged.
 */
export function recoveryFingerprint(
  tasks: UnfinishedTaskInfo[],
  submissions: UnfinishedSubmissionInfo[],
  goals: PendingGoalInfo[] = [],
): string {
  const t = [...tasks].sort((a, b) => a.id - b.id).map((x) => [x.id, x.kind, x.conversationId, x.sessionId ?? '', x.status, x.stateKind, x.blockedReason ?? '', x.owner ?? '']);
  const s = [...submissions].sort((a, b) => a.id - b.id).map((x) => [x.id, x.conversationId, x.sessionId ?? '', x.type, x.status]);
  const g = [...goals].sort((a, b) => a.sessionId.localeCompare(b.sessionId)).map((x) => [
    x.sessionId, x.state, x.objective, x.files.join(','), x.cwd, x.round, x.rounds, x.until,
    x.pendingRoundId ?? '', x.pendingRound ?? 0, x.reason ?? '', x.costUsd ?? 0, x.delegates ?? 0,
    x.dispatched ?? 0, x.dispatchedRoundId ?? '',
    (x.waitJobIds ?? []).join(','), x.waitRoundId ?? '', (x.backgroundJobIds ?? []).join(','), (x.costedBackgroundJobs ?? []).join(','), (x.wokenQuestionKeys ?? []).join(','),
  ]);
  return JSON.stringify({ t, s, g });
}

export interface AskOptions {
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
  /** Per-turn timeout; aborts and records status='timeout' (default 120s: costs are bounded per turn) */
  timeoutMs?: number;
  /** Files brought in via `@path` this turn (recorded so the trajectory shows what was read) */
  files?: string[];
  /** Images attached this turn (sent as image content, never text) */
  images?: { path: string; mimeType: string; data: string }[];
  /** Only the first prompt carries memory (spec/memory.md §1) */
  memory?: MemoryProvider;
  /**
   * What the transcript/history shows as the user line (e.g. "/init").
   * The model still receives the full `input`. Absent: show the input itself.
   */
  displayText?: string;
  /** Stable run/request id for host-driven goal rounds, so a retried pending round dedupes at admission. */
  runId?: string;
  /** Marks this ask as a goal round whose write/edit evidence belongs to that goal. */
  goalRoundId?: string;
  /**
   * Final cancellation check after the turn's pre-submit reads and right before admission.
   * Used by tests and hosts to model Ctrl-C or a deadline arriving in that window.
   */
  onBeforeSubmit?: () => void | Promise<void>;
}

export interface AskResult {
  run_id: string;
  status: 'ok' | 'failed' | 'timeout' | 'aborted';
  answer: string;
  /** Readable failure reason (e.g. upstream 403 text); shown in the UI. */
  error?: string;
  events: Event[];
  usage: unknown;
}

/** Session-wide usage plus context fill, for the footer */
export interface SessionStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /**
   * Context used by the last request, or null when it is not known: no
   * response yet, or the only responses are from before the latest
   * compaction/reset (their usage describes the pre-compaction context).
   */
  contextTokens: number | null;
  contextWindow: number;
  autoCompact: boolean;
}

export interface HistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

export interface HarnessSession {
  /** This session's id */
  readonly id: string;
  ask(input: string, o?: AskOptions): Promise<AskResult>;
  settings(): Promise<Pick<Agent, 'model' | 'thinkingLevel'>>;
  /** Committed conversation (oldest first) replayed into the UI after a resume */
  history(limit?: number): Promise<HistoryItem[]>;
  /** Cumulative usage and context fill (footer) */
  stats(): Promise<SessionStats>;
  /** Manual compaction; resolves after the summary lands, returning what it did */
  compact(instructions?: string): Promise<{ status: CompactStatus; summaryChars: number; error?: string }>;
  /**
   * Run child conversations (the `delegate` tool's engine). Children are ordinary conversations,
   * so isolation and usage come from durable; this only records the parent-child event.
   */
  delegate(requests: DelegateRequest[], rt: DelegateRuntime, context?: any, toolApi?: DelegateToolApi): Promise<DelegateOutcome[]>;
  /** Text of the last answer (for /copy) */
  lastAnswer(): Promise<string | undefined>;
  /** Fork a new session from one user message and return the new public id */
  forkAt(entryId?: string): Promise<string>;
  /**
   * Side question (Claude Code's `/btw`): answer a question from the current context
   * **without writing history or consuming later context**. One direct model call.
   */
  sideQuestion(question: string, opts?: { signal?: AbortSignal }): Promise<string>;
  configure(change: Pick<AgentChange, 'model' | 'thinkingLevel'>): Promise<void>;
  /** Read the current goal (session-scoped durable document). */
  goalStatus(): Promise<{ state: string; objective: string; files: string[]; round: number; rounds: number; until: number; remainingMs: number; pendingRoundId?: string; reason?: string; costUsd: number; delegates: number; waitJobIds?: string[]; waitRoundId?: string }>;
  /** Parse and apply one `/goal ...` command (status/start/pause/resume/clear); `run` asks the host to drive rounds. */
  goalCommand(args: string): Promise<GoalCommandOutcome>;
  /** Return the next host-driven goal round (creating its unique persisted round id when needed). */
  goalNextRound(): Promise<GoalNextRoundResult>;
  /** Persist one finished goal round, apply stop criteria, and schedule the next round or stop. */
  goalAfterRound(ticket: GoalRoundTicket, outcome: GoalRoundOutcome): Promise<GoalAfterRoundResult>;
  /** Abort a goal round whose host ask threw; idempotent per ticket round id. */
  goalAbortRound(ticket: GoalRoundTicket | undefined, reason: string): Promise<GoalAfterRoundResult>;
  /** After reopening, report whether a confirmed pending goal should be driven by the host. */
  goalResumePending(): Promise<GoalResumeOutcome>;
  /** Check a goal waiting on background delegates: claim at most one wake when all succeeded, or stop without dispatch. */
  goalBackgroundWake(): Promise<GoalBackgroundWakeOutcome>;
  /** Pause a running/waiting goal when a new user instruction arrives (new instruction wins; old goal awaits confirmation). */
  goalOnUserInput(): Promise<void>;
  /** This session's background delegate jobs, including durable terminal records. */
  backgroundDelegates(): Promise<BackgroundJobInfo[]>;
  /** One background job by stable id, scoped to this session. */
  backgroundDelegate(id: string): Promise<BackgroundJobInfo | undefined>;
  /** Cancel one background job by stable id; refuses unknown or foreign ids. */
  cancelBackgroundDelegate(id: string): Promise<{ ok: boolean; text: string; status?: string }>;
  /** Answer one pending child question once by job id and question sequence. */
  backgroundReply(id: string, seq: number, text: string, caller?: DelegateCaller): Promise<BackgroundHandoffOutcome>;
  /** Send one proactive guidance handoff to a running child by job id. */
  backgroundGuide(id: string, text: string, caller?: DelegateCaller): Promise<BackgroundHandoffOutcome>;
  /** Query text plus structured jobs for the delegate_status tool and slash command. */
  backgroundStatus(id?: string): Promise<{ text: string; tasks: BackgroundJobInfo[]; found?: boolean }>;
  /** Parse `/delegate list|status <id>|cancel <id>`. */
  backgroundCommand(args: string): Promise<string>;
  /** Newly terminal background jobs not announced in this process yet. */
  backgroundNotices(): Promise<BackgroundNotice[]>;
  close(): Promise<void>;
}

class EmptyAnswer extends Error {}

/**
 * Upstream / report errors reach events and the terminal only after
 * redaction and field whitelisting: provider bodies can carry keys,
 * auth headers or request dumps that must never land in a trace or on
 * screen. Text is kept (so a 403 region rejection stays readable),
 * secrets are not.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(x-[a-z0-9-]*(?:key|token|secret)[a-z0-9-]*)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
}

const REGION_HINT = '（地区受限：可用 /model strong 手动换档，不会自动切换）';

/** Whitelisted display text for a provider error body: only status/code/type/message survive. */
function whitelistedFailureText(detail: Record<string, unknown>): string | undefined {
  const err = detail.error && typeof detail.error === 'object' ? detail.error as Record<string, unknown> : undefined;
  const parts: string[] = [];
  for (const src of [detail, err]) {
    if (!src) continue;
    for (const k of ['status', 'statusCode', 'code']) {
      const v = src[k];
      if (typeof v === 'number' || (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v))) parts.push(`${k}=${v}`);
    }
    if (typeof src.type === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(src.type)) parts.push(`type=${src.type}`);
  }
  const message = typeof detail.message === 'string' ? detail.message : typeof err?.message === 'string' ? err.message : typeof detail.error === 'string' ? detail.error : undefined;
  if (message) parts.push(message);
  return parts.join(' ') || undefined;
}

/**
 * A provider JSON body embedded in a failure string (the SDK stringifies
 * the parsed error body, e.g. `403: {"code":403,"message":...}`). Only a
 * body with provider fields counts; plain text falls through untouched.
 */
function parseProviderBody(text: string): { body: Record<string, unknown>; outside: string } | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  if (!Object.keys(body).some((k) => ['message', 'code', 'status', 'statusCode', 'type', 'error', 'metadata'].includes(k))) return undefined;
  return { body, outside: `${text.slice(0, start)} ${text.slice(end + 1)}` };
}

export function sanitizeFailureDetail(detail: unknown, reason?: unknown): string | undefined {
  let text: string | undefined;
  // Region signals read from metadata.raw (or from text outside an embedded
  // provider body, where the SDK appends the raw reason) steer the hint
  // only; they are never part of the displayed text.
  let signal = '';
  if (typeof detail === 'string') {
    const parsed = parseProviderBody(detail);
    if (parsed) {
      text = whitelistedFailureText(parsed.body);
      signal = [...providerCauses(parsed.body), parsed.outside].join(' ');
    } else if (detail.includes('{')) {
      // The SDK attached a raw provider body that does not parse (e.g.
      // truncated): something raw is present, but no field is trustworthy,
      // so only the generic status survives, never the raw text.
      const status = /^\s*(\d{3})\b/.exec(detail)?.[1];
      text = status ? `${status} provider error` : 'provider error';
    } else {
      text = detail;
      signal = detail;
    }
  } else if (detail && typeof detail === 'object') {
    text = whitelistedFailureText(detail as Record<string, unknown>);
    signal = providerCauses(detail as Record<string, unknown>).join(' ');
  } else if (detail != null) {
    text = String(detail);
  }
  if (!text && typeof reason === 'string' && /^[A-Za-z0-9_ -]{1,80}$/.test(reason)) text = reason;
  if (!text && hasExplicitRegionSignal(signal)) text = 'region unavailable';
  if (!text) return undefined;
  const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  const region = hasExplicitRegionSignal(signal) || hasExplicitRegionSignal(reason);
  const base = clean.slice(0, region ? 220 : 300);
  return (region ? `${base}${REGION_HINT}` : base).slice(0, 300);
}

export function sanitizeReportKind(kind: unknown): string {
  return typeof kind === 'string' && /^[a-z_][a-z0-9_]*$/.test(kind) ? kind : 'unknown';
}

export function sanitizeReportError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'unknown');
  return redactSecrets(raw).replace(/\s+/g, ' ').trim().slice(0, 300) || 'unknown';
}

/** `/compact` outcome: it wrote a summary, had nothing to summarize, or failed */
export type CompactStatus = 'compacted' | 'noop' | 'failed';

/**
 * Entries written since `sinceId`, oldest first, paging until the boundary.
 * A fixed 30-row page silently dropped results on tool-heavy turns (36 results, 22 recorded).
 */
async function entriesSince(conv: any, sinceId?: string, maxPages = 50): Promise<any[]> {
  const all: any[] = [];
  let cursor: any;
  for (let page = 0; page < maxPages; page++) {
    const got: any = await conv.entries({ order: 'descending' } as any, 100, cursor, BACKGROUND_CONTEXT);
    const items: any[] = got?.items ?? got?.entries ?? [];
    all.push(...items);
    if (!items.length || (sinceId && items.some((it) => String(it.id) === String(sinceId)))) break;
    cursor = got?.next;
    if (!cursor) break;
  }
  return all.reverse();
}

/** One entry by id: compaction writes a single row, so a short backwards scan finds it */
async function findEntry(conv: any, id: any, maxPages = 10): Promise<any> {
  let cursor: any;
  for (let page = 0; page < maxPages; page++) {
    const got: any = await conv.entries({ order: 'descending' } as any, 100, cursor, BACKGROUND_CONTEXT);
    const items: any[] = got?.items ?? got?.entries ?? [];
    const hit = items.find((it) => String(it.id) === String(id));
    if (hit) return hit;
    cursor = got?.next;
    if (!cursor || !items.length) return undefined;
  }
  return undefined;
}

/**
 * Tokens one response occupied, exactly as pi-ai's calculateContextTokens:
 * the provider total when it reports one, else every disjoint bucket.
 * pi-ai normalizes usage so input excludes cacheRead/cacheWrite (e.g.
 * OpenAI subtracts cached tokens from prompt tokens; Anthropic reports
 * them as separate counters), and reasoning/cacheWrite1h are subsets of
 * output/cacheWrite, so summing the four buckets never double-counts.
 * Omitting cacheWrite undercounts every cache-populating request.
 */
export function contextTokensFromUsage(usage: any): number {
  if (!usage) return 0;
  return usage.totalTokens || ((usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0));
}

/** Delta cost preserving provenance: provider-reported and catalog parts
 * move separately, and missing cost stays unknown (no numeric total)
 * instead of becoming NaN or a sealed zero. */
function deltaCost(total: any, before: any): any {
  const totalCost = total?.cost?.total;
  const beforeCost = before?.cost?.total;
  if (typeof totalCost !== 'number' && typeof beforeCost !== 'number') return {};
  const providerOf = (u: any): { amount: number; has: boolean } => {
    const c = u?.cost;
    if (!c || typeof c.total !== 'number') return { amount: 0, has: false };
    // Explicit provider evidence counts even when the amount is zero:
    // a reported $0 result is provider-reported, not estimated.
    const has = c.totalFromProvider === true || typeof c.providerTotal === 'number';
    if (c.totalFromProvider === true) return { amount: c.total, has };
    return { amount: typeof c.providerTotal === 'number' ? c.providerTotal : 0, has };
  };
  const providerDelta = providerOf(total).amount - providerOf(before).amount;
  const hasProvider = providerDelta !== 0 || providerOf(total).has;
  const deltaTotal = (typeof totalCost === 'number' ? totalCost : 0) - (typeof beforeCost === 'number' ? beforeCost : 0);
  const hasEstimated = deltaTotal - providerDelta !== 0;
  return {
    total: deltaTotal,
    totalFromProvider: hasProvider && !hasEstimated,
    ...(hasProvider && hasEstimated ? { providerTotal: providerDelta, estimatedTotal: deltaTotal - providerDelta } : {}),
  };
}

/** Stop reasons whose usage must not describe the live context (pi/durable agree). */
const CONTEXT_EXCLUDED_STOP = new Set(['aborted', 'error', 'deferred']);

/**
 * Whether a response's usage may describe the live context. The live path
 * and reopen recovery share this predicate, so the same transcript cannot
 * read differently before and after a reopen: a zero-token usage object is
 * no measurement at all, exactly as pi's getLastAssistantUsage requires.
 */
export function isUsableContextUsage(usage: any, stopReason?: string): boolean {
  return Boolean(usage) && !CONTEXT_EXCLUDED_STOP.has(stopReason ?? '') && contextTokensFromUsage(usage) > 0;
}

/**
 * Last usable assistant usage in entries ordered newest first, or undefined
 * when a compaction/reset head marker comes first: usage recorded before
 * that marker describes the pre-compaction context, never the live one.
 */
export function lastContextUsageFromEntries(entriesDesc: readonly any[]): any | undefined {
  for (const it of entriesDesc) {
    if (it?.kind === 'pi.compaction' || it?.kind === 'pi.reset') return undefined;
    const msgs: any[] = it?.model ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.role !== 'assistant') continue;
      if (isUsableContextUsage(m.usage, m.stopReason)) return m.usage;
    }
  }
  return undefined;
}

/** Recover the live-context usage of a reopened session from its transcript. */
async function loadLastContextUsage(conv: any, maxPages = 50): Promise<any | undefined> {
  const collected: any[] = [];
  let cursor: any;
  for (let page = 0; page < maxPages; page++) {
    const got: any = await conv.entries({ order: 'descending' } as any, 100, cursor, BACKGROUND_CONTEXT);
    const items: any[] = got?.items ?? got?.entries ?? [];
    if (!items.length) break;
    collected.push(...items);
    if (lastContextUsageFromEntries(collected) !== undefined) break;
    if (items.some((it) => it?.kind === 'pi.compaction' || it?.kind === 'pi.reset')) break;
    cursor = got?.next;
    if (!cursor) break;
  }
  return lastContextUsageFromEntries(collected);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('');
  }
  return '';
}

/**
 * Visible history items from oldest-first entries (pure, unit-testable).
 * Only human display text and model text are shown; tool rounds and
 * purpose-only messages stay out, exactly as the resumed UI expects.
 */
export function visibleHistoryItems(entriesOldestFirst: readonly any[]): HistoryItem[] {
  const out: HistoryItem[] = [];
  for (const it of entriesOldestFirst) {
    const shown = (it?.data as any)?.text;
    if (typeof shown === 'string' && shown.trim()) {
      out.push({ role: 'user', text: taskInputPreview(shown.trim()) });
      continue;
    }
    for (const m of (it?.model ?? [])) {
      const role = m?.role === 'user' ? 'user' : m?.role === 'assistant' ? 'assistant' : undefined;
      if (!role) continue;
      const text = textOf(m.content).trim();
      if (!text || !stripPurposeLines(text).trim()) continue;
      out.push({ role, text: stripPurposeLines(text).trim() });
    }
  }
  return out;
}

/**
 * Most recent `limit` visible messages, paging backwards over raw
 * entries. Tool rounds occupy raw entries but no visible slot, so a
 * fixed raw limit would push the original prompt out after ten calls;
 * paging stops only once enough visible messages are collected.
 */
export async function historyFromConversation(conv: any, limit = 12): Promise<HistoryItem[]> {
  if (limit <= 0) return [];
  const rawDesc: any[] = [];
  let cursor: any;
  for (let page = 0; page < 50; page++) {
    const got: any = await conv.entries({ order: 'descending' } as any, 100, cursor, BACKGROUND_CONTEXT);
    const items: any[] = got?.items ?? got?.entries ?? [];
    if (!items.length) break;
    rawDesc.push(...items);
    if (visibleHistoryItems([...rawDesc].reverse()).length >= limit) break;
    cursor = got?.next;
    if (!cursor) break;
  }
  return visibleHistoryItems([...rawDesc].reverse()).slice(-limit);
}

interface HarnessDeps {
  legacy: string | undefined;
  dbPath: string;
  ctxFile: ReturnType<typeof loadContext>;
  state: ReturnType<typeof readState>;
  trust: TrustDecision;
  policy: HarnessPolicy;
  registry: Awaited<ReturnType<typeof buildRegistry>>['registry'];
  extensions: Awaited<ReturnType<typeof buildRegistry>>['extensions'];
  extensionNames: Awaited<ReturnType<typeof buildRegistry>>['extensionNames'];
  external: Awaited<ReturnType<typeof buildRegistry>>['external'];
  externalErrors: Awaited<ReturnType<typeof buildRegistry>>['externalErrors'];
  purposeBindings: Awaited<ReturnType<typeof buildRegistry>>['purposeBindings'];
  progressBindings: Awaited<ReturnType<typeof buildRegistry>>['progressBindings'];
}

/** Shared assembly for the writable open and the read-only recovery check. */
async function harnessDeps(o: OpenSessionOptions, id: string): Promise<HarnessDeps> {
  const legacy = id ? legacyDbPath(o.home, id) : undefined;
  const ctxFile = loadContext(o.cwd);
  const projectRules = renderContext(ctxFile);
  const state = readState(o.cwd);
  const trust: TrustDecision = resolveTrust(o.cwd, { approve: o.approve, noApprove: o.noApprove, home: o.home.split('/harness')[0] });
  const policy: HarnessPolicy = {
    ...o.policy,
    cwd: o.cwd,
    trustProjectSkills: !trust.hasProtected || trust.granted,
    // STATE.md is static per session: it belongs in the system prompt (cache-friendly), not the user message
    // (it used to ride in the user message, so a replay drowned the real prompt in STATE text)
    rules: [projectRules, state ? renderState(state).replace(/\n+$/, '') : '', o.policy?.rules ?? '']
      .filter(Boolean).join('\n\n'),
  };
  const built = await buildRegistry(policy);
  return { legacy, dbPath: legacy ?? storeDbPath(o.home), ctxFile, state, trust, policy, ...built };
}

/** One guarded Models proxy per source Models object (shared routing registry). */
const routingModelsCache = new WeakMap<object, Models>();
function routingModels(models: Models): Models {
  let wrapped = routingModelsCache.get(models as object);
  if (!wrapped) {
    wrapped = wrapModelsWithRouting(models);
    routingModelsCache.set(models as object, wrapped);
  }
  return wrapped;
}

function harnessOptions(o: OpenSessionOptions, deps: HarnessDeps, readOnly: boolean, onReport?: (report: any) => void) {
  return {
    models: routingModels(o.models),
    registry: deps.registry,
    env: (target: any) => new NodeExecutionEnv({ cwd: target.cwd ?? o.cwd }),
    settings: { compaction: { ...DEFAULT_COMPACTION_POLICY, ...(o.compaction ?? {}) } },
    ...(readOnly ? { readOnly: true as const } : {}),
    ...(onReport ? { onReport } : {}),
  };
}

/**
 * Read-only recovery check of an existing store: opens it with readOnly: true and
 * calls inspect() only. That harness cannot resume, submit, abort or commit, so
 * the check itself neither runs unfinished work nor rewrites its records.
 */
async function readOnlyReport(o: OpenSessionOptions, deps: HarnessDeps, targetSessionId: string): Promise<RecoveryReport> {
  const base: RecoveryReport = {
    dbPath: deps.dbPath, targetSessionId, tasks: [], submissions: [], goals: [],
    affectedSessionIds: [], unknownConversationIds: [], fingerprint: recoveryFingerprint([], []),
  };
  let raw: any;
  const goalSnaps: { sessionId: string; goal: GoalDocState }[] = [];
  try {
    const ro = await Harness.open(await openNodeSqliteStorage(deps.dbPath), harnessOptions(o, deps, true), BACKGROUND_CONTEXT);
    try {
      raw = await ro.inspect(BACKGROUND_CONTEXT);
      // Goals live in session-scoped durable documents and can exist between
      // rounds with no task or submission at all; read them under the same
      // read-only open so the check still writes and runs nothing.
      const seen = new Set<string>();
      for (const sid of listSessions(o.home)) {
        seen.add(sid);
        const goal = await ro.snapshot(GoalDoc as any, sid, BACKGROUND_CONTEXT).catch(() => undefined) as GoalDocState | undefined;
        if (goal) goalSnaps.push({ sessionId: sid, goal });
      }
      if (deps.legacy && !seen.has(targetSessionId)) {
        const goal = await ro.snapshot(GoalDoc as any, targetSessionId, BACKGROUND_CONTEXT).catch(() => undefined) as GoalDocState | undefined;
        if (goal) goalSnaps.push({ sessionId: targetSessionId, goal });
      }
    } finally {
      await ro.close(BACKGROUND_CONTEXT);
    }
  } catch (e) {
    return { ...base, checkError: sanitizeReportError(e) };
  }
  // Fresh index snapshot on every check: sessions.json is re-read here, so a
  // rebind or deletion between the first check and the re-check is seen.
  const byConv = new Map<number, string>();
  for (const sid of listSessions(o.home)) {
    const rec = findSession(o.home, sid);
    if (rec) byConv.set(Number(rec.convId), sid);
  }
  const bySession = new Map<string, number>([...byConv.entries()].map(([convId, sid]) => [sid, convId]));
  // Delegate attribution (delegates.json, also re-read on every check).
  // Verifiable means: the recorded parent session id exists in sessions.json
  // and maps to exactly the recorded parent conversation id. A record that
  // fails verification is unknown, never silently trusted or overridden.
  const delegates = new Map(readDelegates(o.home).map((d) => [Number(d.childConvId), d]));
  type DelegateResolution = { status: 'absent' } | { status: 'verified'; sessionId: string } | { status: 'unverified' };
  const resolveDelegate = (convId: number): DelegateResolution => {
    const rec = delegates.get(convId);
    if (!rec) return { status: 'absent' };
    return bySession.get(rec.parentSessionId) === Number(rec.parentConvId)
      ? { status: 'verified', sessionId: rec.parentSessionId }
      : { status: 'unverified' };
  };
  const rawTasks: any[] = raw?.tasks ?? [];
  const byTaskId = new Map<number, any>(rawTasks.map((t: any) => [Number(t.record.id), t.record]));
  // A legacy file holds exactly one root conversation, so every conversation in it is the target session.
  const resolveConv = (convId: number): string | undefined => deps.legacy ? targetSessionId : byConv.get(convId);
  // Delegate children are not in sessions.json: their persisted attribution
  // (written before submit) resolves them. Only when there is no such record
  // does the owner-task chain apply (e.g. tasks spawned by a known parent
  // task); a present-but-unverifiable record stays unknown.
  const resolveTask = (record: any, seen = new Set<number>()): string | undefined => {
    const direct = resolveConv(Number(record.conversationId));
    if (direct) return direct;
    const del = resolveDelegate(Number(record.conversationId));
    if (del.status === 'verified') return del.sessionId;
    if (del.status === 'unverified') return undefined;
    const owner = record.owner === undefined ? undefined : Number(record.owner);
    if (owner === undefined || seen.has(owner)) return undefined;
    seen.add(owner);
    const ownerRecord = byTaskId.get(owner);
    return ownerRecord ? resolveTask(ownerRecord, seen) : undefined;
  };
  const tasks: UnfinishedTaskInfo[] = rawTasks.map((t: any) => {
    const sessionId = resolveTask(t.record);
    return {
      id: Number(t.record.id),
      kind: String(t.record.kind),
      conversationId: Number(t.record.conversationId),
      ...(sessionId ? { sessionId } : {}),
      status: String(t.record.state?.status ?? 'unknown'),
      stateKind: String(t.state?.kind ?? 'unknown'),
      ...(t.state?.kind === 'blocked' && t.state.reason ? { blockedReason: String(t.state.reason) } : {}),
      ...(t.record.owner !== undefined ? { owner: Number(t.record.owner) } : {}),
      ...(typeof t.record.startedAt === 'number' ? { startedAt: t.record.startedAt } : {}),
    };
  });
  const rawSubs: any[] = raw?.submissions ?? [];
  const submissions: UnfinishedSubmissionInfo[] = rawSubs.map((s: any) => {
    const convId = Number(s.conversationId);
    const direct = resolveConv(convId);
    let sessionId = direct;
    if (!sessionId) {
      const del = resolveDelegate(convId);
      if (del.status === 'verified') sessionId = del.sessionId;
      else if (del.status === 'absent') sessionId = tasks.find((t) => t.conversationId === convId)?.sessionId;
    }
    return {
      id: Number(s.id), conversationId: convId,
      ...(sessionId ? { sessionId } : {}),
      type: String(s.type), status: String(s.status),
    };
  });
  const goals: PendingGoalInfo[] = goalSnaps
    .map(({ sessionId, goal }) => goalToPendingInfo(sessionId, goal))
    .filter((g): g is PendingGoalInfo => Boolean(g));
  const unknownConversationIds = [...new Set([
    ...tasks.filter((t) => !t.sessionId).map((t) => t.conversationId),
    ...submissions.filter((s) => !s.sessionId).map((s) => s.conversationId),
  ])].sort((a, b) => a - b);
  const affectedSessionIds = [...new Set([
    ...[...tasks, ...submissions].map((x) => x.sessionId),
    ...goals.map((g) => g.sessionId),
  ].filter((x): x is string => Boolean(x)))].sort();
  return {
    ...base, tasks, submissions, goals, affectedSessionIds, unknownConversationIds,
    fingerprint: recoveryFingerprint(tasks, submissions, goals),
  };
}

/**
 * Inspect unfinished work in the store this session would open, without opening it
 * for writing. A missing store reports nothing (there is nothing to recover).
 */
export async function inspectUnfinished(o: OpenSessionOptions): Promise<RecoveryReport> {
  const targetSessionId = o.id ?? currentSession(o.home) ?? '';
  const deps = await harnessDeps(o, targetSessionId);
  if (!existsSync(deps.dbPath)) {
    return {
      dbPath: deps.dbPath, targetSessionId, tasks: [], submissions: [], goals: [],
      affectedSessionIds: [], unknownConversationIds: [], fingerprint: recoveryFingerprint([], []),
    };
  }
  return readOnlyReport(o, deps, targetSessionId);
}

export async function openSession(o: OpenSessionOptions): Promise<HarnessSession> {
  const store = new EventStore(o.home);
  const backgroundLimits = resolveBackgroundLimits(process.env, o.backgroundLimits ?? {});
  // Session identity: a public hash id mapped to durable's conversation number in sessions.json.
  // An id with no index entry but a session-<id>.sqlite is pre-upgrade; open that file directly.
  let id = o.id ?? currentSession(o.home) ?? bumpSession(o.home);
  // The delegate runtime is installed before any resume: the wrapped policy
  // delegate returns the session-owned run implementation once openSession
  // has installed it (just before harness.resume()), so a replay-safe
  // delegate call resumed by the scheduler can run its children even though
  // this function's returned session object does not exist yet. The tier
  // runtime (models, cwd, resolveTier) comes from the caller's delegate
  // closure, which must return it unconditionally.
  const installedDelegate: {
    run?: (requests: DelegateRequest[], rt: DelegateRuntime, context: any, toolApi?: DelegateToolApi) => Promise<DelegateOutcome[]>;
    rt?: DelegateRuntime;
    backgroundStatus?: (id?: string, caller?: DelegateCaller) => Promise<{ text: string; tasks: BackgroundJobInfo[]; found?: boolean }>;
    backgroundCancel?: (id: string, caller?: DelegateCaller) => Promise<{ ok: boolean; text: string; status?: string }>;
    backgroundReply?: (id: string, seq: number, text: string, caller?: DelegateCaller) => Promise<BackgroundHandoffOutcome>;
    backgroundGuide?: (id: string, text: string, caller?: DelegateCaller) => Promise<BackgroundHandoffOutcome>;
  } = {};
  const callerDelegate = o.policy?.delegate;
  const wrappedOptions: OpenSessionOptions = callerDelegate
    ? {
        ...o,
        policy: {
          ...o.policy,
          delegate: () => {
            const original = callerDelegate() as { run: any; rt: DelegateRuntime; backgroundStatus?: any; backgroundCancel?: any; backgroundReply?: any; backgroundGuide?: any } | undefined;
            if (installedDelegate.run) {
              return {
                run: installedDelegate.run,
                rt: original?.rt ?? installedDelegate.rt,
                ...(installedDelegate.backgroundStatus ? { backgroundStatus: installedDelegate.backgroundStatus } : {}),
                ...(installedDelegate.backgroundCancel ? { backgroundCancel: installedDelegate.backgroundCancel } : {}),
                ...(installedDelegate.backgroundReply ? { backgroundReply: installedDelegate.backgroundReply } : {}),
                ...(installedDelegate.backgroundGuide ? { backgroundGuide: installedDelegate.backgroundGuide } : {}),
              };
            }
            return original;
          },
        },
      }
    : o;
  const { legacy, dbPath, ctxFile, state, trust, registry, extensions, extensionNames, external, externalErrors, purposeBindings, progressBindings } = await harnessDeps(wrappedOptions, id);
  const deps: HarnessDeps = { legacy, dbPath, ctxFile, state, trust, policy: {}, registry, extensions, extensionNames, external, externalErrors, purposeBindings, progressBindings };

  mkdirSync(join(o.home, 'harness'), { recursive: true });
  const openWritable = async () => Harness.open(
    await openNodeSqliteStorage(dbPath),
    harnessOptions(o, deps, false, (report) => {
      // Surface non-fatal failures (e.g. a listener that threw and ended a watch) instead of swallowing them
      try {
        store.append({
          type: 'observation.captured',
          run_id: 'harness',
          payload: {
            kind: sanitizeReportKind(report.kind),
            error: sanitizeReportError(report.error),
          },
        });
      } catch { /* reporting must never break the host */ }
    }),
    BACKGROUND_CONTEXT,
  );

  // Recovery gate: an existing store is checked read-only before any writable open.
  // A writable open plus resume() would restart every unfinished task in the shared
  // store (not just this session's), and submit/abort/wait enable scheduling too,
  // so opening first and asking later is already a silent resume.
  let harness: Awaited<ReturnType<typeof openWritable>> | undefined;
  if (existsSync(dbPath)) {
    const report = await readOnlyReport(o, deps, id);
    if (report.checkError) throw new RecoveryBlockedError(report, `检查失败：${report.checkError}`);
    if (report.tasks.length || report.submissions.length || (report.goals?.length ?? 0) > 0) {
      if (report.unknownConversationIds.length) {
        throw new RecoveryBlockedError(report, `存在无法归属到会话的未完成任务（conv ${report.unknownConversationIds.join(', ')}），拒绝续跑`);
      }
      let decision = o.recoveryDecision;
      if (!decision && o.confirmRecovery) {
        try { decision = await o.confirmRecovery(report); } catch { decision = undefined; }
      }
      if (!decision || decision.action === 'cancel') {
        throw new RecoveryBlockedError(report, '用户未明确确认继续或放弃');
      }
      if (decision.sessions && !report.affectedSessionIds.every((s) => decision.sessions!.includes(s))) {
        throw new RecoveryBlockedError(report, `决定只覆盖会话 ${decision.sessions.join(', ')}，未覆盖受影响会话 ${report.affectedSessionIds.join(', ')}`);
      }
      // Authorization re-check: a fresh readOnlyReport re-reads sessions.json,
      // delegates.json and the owner chain from a fresh inspect, and its
      // fingerprint carries the attribution. Nothing has been opened for
      // writing yet, so blocking here resumes nothing. Missing attribution,
      // a rebind, an unknown conversation, or an affected session the
      // decision does not cover all block, whatever the fingerprint says.
      const recheck = await readOnlyReport(o, deps, id);
      if (recheck.checkError) {
        throw new RecoveryBlockedError(recheck, `复检失败：${recheck.checkError}`);
      }
      if (recheck.unknownConversationIds.length) {
        throw new RecoveryBlockedError(recheck, `复检发现无法归属到会话的未完成任务（conv ${recheck.unknownConversationIds.join(', ')}），拒绝按旧决定处理`);
      }
      const attributionOf = (r: RecoveryReport) => new Map<string, string>([
        ...r.tasks.map((t) => [`task:${t.id}`, t.sessionId ?? ''] as const),
        ...r.submissions.map((s) => [`submission:${s.id}`, s.sessionId ?? ''] as const),
      ]);
      const beforeAttr = attributionOf(report);
      const afterAttr = attributionOf(recheck);
      const attributionChanged = beforeAttr.size !== afterAttr.size
        || [...beforeAttr].some(([key, sessionId]) => afterAttr.get(key) !== sessionId);
      if (attributionChanged) {
        throw new RecoveryBlockedError(recheck, '确认期间归属发生变化（缺失或改绑），拒绝按旧决定处理');
      }
      if (recheck.fingerprint !== report.fingerprint) {
        throw new RecoveryBlockedError(recheck, '确认期间未完成任务发生变化，拒绝按旧决定处理');
      }
      if (decision.sessions && !recheck.affectedSessionIds.every((s) => decision.sessions!.includes(s))) {
        throw new RecoveryBlockedError(recheck, `复检受影响会话 ${recheck.affectedSessionIds.join(', ')} 未被决定覆盖（决定只覆盖 ${decision.sessions.join(', ')}），拒绝处理`);
      }
      if (decision.action === 'abandon') {
        // Abandon through the public API only (never by editing the durable database):
        // withdraw queued submissions and abort every live task while scheduling is
        // still paused, then resume so only abort handlers run, and verify nothing lives.
        // The re-checked set is acted on, never the stale first report.
        harness = await openWritable();
        try {
          // Abandoning unfinished work must also stop a pending goal so a later
          // open cannot silently drive its next round. This is document state,
          // not model work: zero requests follow.
          for (const g of recheck.goals ?? []) {
            await harness.commit(async (tx: any) => { await pauseGoalInTx(tx, g.sessionId, 'recovery-abandoned'); }, BACKGROUND_CONTEXT);
          }
          for (const s of recheck.submissions) await harness.abortSubmission(s.id as any, BACKGROUND_CONTEXT, s.conversationId as any);
          for (const t of recheck.tasks) await harness.abortTask(t.id as any, BACKGROUND_CONTEXT);
          harness.resume();
          // Background tasks are excluded from waitForIdle; wait explicitly for
          // each marked task so its abort handler settles before the check.
          await Promise.all(recheck.tasks.map((t) => harness!.waitForTask(t.id as any, BACKGROUND_CONTEXT).catch(() => undefined)));
          await harness.waitForIdle(BACKGROUND_CONTEXT);
          const after: any = await harness.inspect(BACKGROUND_CONTEXT);
          if ((after?.tasks?.length ?? 0) || (after?.submissions?.length ?? 0)) {
            await harness.close(BACKGROUND_CONTEXT).catch(() => {});
            harness = undefined;
            throw new RecoveryBlockedError(recheck, `放弃后仍有 ${(after?.tasks?.length ?? 0)} 个任务、${(after?.submissions?.length ?? 0)} 个提交未终止，未续跑，请按提示人工处理`);
          }
          for (const g of recheck.goals ?? []) {
            const goal = await harness.snapshot(GoalDoc as any, g.sessionId, BACKGROUND_CONTEXT) as GoalDocState | undefined;
            if (goalIsUnfinished(goal)) {
              await harness.close(BACKGROUND_CONTEXT).catch(() => {});
              harness = undefined;
              throw new RecoveryBlockedError(recheck, `放弃后目标仍未停止（会话 ${g.sessionId}），未续跑，请按提示人工处理`);
            }
          }
        } catch (e) {
          if (e instanceof RecoveryBlockedError) throw e;
          if (harness) { await harness.close(BACKGROUND_CONTEXT).catch(() => {}); harness = undefined; }
          throw new RecoveryBlockedError(recheck, `放弃失败而未续跑：${sanitizeReportError(e)}`);
        }
      }
    }
  }
  harness ??= await openWritable();

  // The parent conversation is resolved before resume: creating or opening
  // it is a commit/read that needs no scheduling, and the delegate runtime
  // installed below needs its id before the scheduler can replay anything.
  const agentInit = { model: o.model, thinkingLevel: o.thinkingLevel, extensions, instructions: o.instructions };
  let conv: any;
  if (legacy) {
    // Legacy file: it holds exactly one root conversation
    conv = await harness.root(BACKGROUND_CONTEXT, { agent: agentInit });
  } else {
    const rec = findSession(o.home, id);
    if (rec) {
      conv = await harness.conversation(rec.convId as any, BACKGROUND_CONTEXT);
      if (!conv) {
        // Indexed but missing from storage (store was deleted): rebuild as a new session rather than dead-end
        conv = await harness.createConversation({ ownership: 'independent', agent: agentInit } as any, BACKGROUND_CONTEXT);
        recordSession(o.home, { id, convId: Number(conv.id) });
      }
    } else {
      conv = await harness.createConversation({ ownership: 'independent', agent: agentInit } as any, BACKGROUND_CONTEXT);
      recordSession(o.home, { id, convId: Number(conv.id) });
    }
  }
  // Existing sessions keep their settings; clamp a level an older version wrote that the model rejects.
  const saved = await conv.agent(BACKGROUND_CONTEXT);
  const model = saved.model && o.models.getModel(saved.model.provider, saved.model.modelId);
  if (model) {
    const thinkingLevel = clampThinkingLevel(model, saved.thinkingLevel);
    if (thinkingLevel !== saved.thinkingLevel) await conv.configure({ thinkingLevel }, BACKGROUND_CONTEXT);
  }

  // Every scheduled export, not just the newest: close() must flush all of
  // them, or exiting right after a turn drops earlier turns still in flight.
  const pendingExports = new Set<Promise<unknown>>();
  /** Usage of the latest response, used to compute context fill. Recovered from the transcript on open, so a resumed session does not restart at zero. */
  let lastUsage: any = await loadLastContextUsage(conv).catch(() => undefined);
  let otelWarned = false;

  // Side-channel export for one run's events: sent only with an OTEL endpoint
  // configured; failures print one stderr line and never affect the run. Every
  // ask() exit path (normal, aborted, timed out) must call this — a run that
  // reached run.finished is a real trace even when it never submitted.
  const scheduleExport = (runEvents: Event[]) => {
    // Process env or the private otel.env file (never interactive, never
    // a secret store); none means no export.
    const otlp = loadOtelConfig();
    if (!otlp) return;
    // Not awaited: a slow endpoint would add one timeout per turn (3s default). close() waits for it.
    const p = exportTraces(runEvents, otlp).catch((e) => ({ ok: false, error: String(e) })) as Promise<any>;
    pendingExports.add(p);
    void p.then((r: any) => {
      pendingExports.delete(p);
      // It used to speak only under MYOS_OTEL_VERBOSE=1, so "never connected" stayed invisible.
      // Now each session warns at most once, including the backend's reason.
      if (r && r.ok === false && !otelWarned) {
        otelWarned = true;
        process.stderr.write(`[otel] 导出失败：${r.error}（后端可能没收到，用 MYOS_OTEL_VERBOSE=1 看更多）\n`);
      }
    });
  };
  /** Run id of the turn in flight: the parent id delegation events point at */
  let currentRunId: string | undefined;
  /** Cancellation of the turn in flight, propagated to delegated children */
  let currentAbort: AbortSignal | undefined;
  /** Children already started per parent run, for the fan-out cap */
  const delegateUsed = new Map<string, number>();
  /** Live task-progress sinks keyed by parent run id while an ask is in flight. */
  const taskProgressEmitters = new Map<string, (p: TaskProgress) => void>();
  /** Terminal background jobs already announced to this process (starts with history). */
  const announcedBackground = new Set<string>();

  /**
   * Backfill a crashed session run's terminal state and tool results, once.
   *
   * The binding is the durable submission's requestId, admitted with
   * requestId=<run_id> before any model request, so a crashed run is found
   * by id alone. Only a `done` submission is backfilled, and only the
   * transcript slice its entry..answer ids delimit: that range is provably
   * this run's, so its tool calls/results are this run's. A missing
   * binding, an unreadable store, or a slice whose ends are not in the
   * transcript records the missing evidence on the original run and
   * backfills nothing; still in-flight submissions are retried next turn.
   * Tool events already on the original run are skipped by call_id, and
   * a run with run.finished is never a candidate, so the backfill is
   * idempotent. Events are appended with the original run_id directly
   * (never through ask()'s emit, which would attribute them to the new run).
   */
  const backfillCrashedRuns = async (): Promise<void> => {
    let runIds: string[];
    try { runIds = store.runs(); } catch { return; }
    for (const crashedRunId of runIds) {
      let crashed: Event[];
      try { crashed = store.readRun(crashedRunId); } catch { continue; }
      const started = crashed.find((e) => e.type === 'run.started'
        && (e.payload as any)?.via === 'session' && (e.payload as any)?.session === id);
      if (!started) continue;
      if (crashed.some((e) => e.type === 'run.finished')) continue;
      const recordMissing = (kind: string) => {
        const recorded = crashed.some((e) => e.type === 'observation.captured' && (e.payload as any)?.kind === kind);
        if (!recorded) {
          try { store.append({ type: 'observation.captured', run_id: crashedRunId, payload: { kind, backfilled: false } }); } catch { /* evidence must not break the new turn */ }
        }
      };
      let submission: any;
      try {
        submission = await harness.commit((tx: any) => tx.submissionByRequest(conv.id, crashedRunId), BACKGROUND_CONTEXT);
      } catch {
        recordMissing('crash_backfill_unreadable');
        continue;
      }
      if (!submission) { recordMissing('crash_backfill_missing_binding'); continue; }
      if (submission.status === 'unanswered') { recordMissing('crash_backfill_no_answer'); continue; }
      if (submission.status !== 'done') continue; // queued/placed: not terminal yet
      let items: any[];
      try { items = await entriesSince(conv, undefined); } catch { recordMissing('crash_backfill_unreadable'); continue; }
      const from = items.findIndex((it) => String(it?.id) === String(submission.entry));
      const to = items.findIndex((it) => String(it?.id) === String(submission.answer));
      if (from < 0 || to < 0 || to < from) { recordMissing('crash_backfill_unbounded'); continue; }
      const existingCalls = new Set(crashed.filter((e) => e.type === 'tool.called').map((e) => String((e.payload as any)?.call_id ?? '')));
      const existingResults = new Set(crashed.filter((e) => e.type === 'tool.result').map((e) => String((e.payload as any)?.call_id ?? '')));
      for (const ev of toolEventsFrom(items.slice(from, to + 1))) {
        if (ev.kind === 'call') {
          if (ev.callId && existingCalls.has(ev.callId)) continue;
          store.append({ type: 'tool.called', run_id: crashedRunId, payload: { name: ev.name, args: ev.args, ...(ev.purpose ? { purpose: ev.purpose } : {}), ...(ev.taskCount !== undefined ? { task_count: ev.taskCount, task_ids: ev.taskIds, task_fingerprints: ev.taskFingerprints } : {}), call_id: ev.callId ?? null, source: 'transcript', backfilled: true } });
          if (ev.callId) existingCalls.add(ev.callId);
          continue;
        }
        if (ev.callId && existingResults.has(ev.callId)) continue;
        const bytes = Buffer.byteLength(ev.text);
        const inline = bytes <= 2000;
        const blob = inline ? undefined : store.blob(ev.text);
        store.append({
          type: 'tool.result', run_id: crashedRunId,
          payload: {
            name: ev.name, call_id: ev.callId ?? null, is_error: ev.isError, bytes, blocks: ev.blocks,
            ...(inline ? { text: ev.text } : { blob: blob!.hash, truncated: true }), backfilled: true,
          },
        });
        if (ev.callId) existingResults.add(ev.callId);
      }
      store.append({ type: 'run.finished', run_id: crashedRunId, payload: { status: 'ok', driver: 'myos-harness', usage: null, backfilled: true } });
    }
  };

  /**
   * The delegate engine, with two paths. The durable path (tool api present)
   * reserves slot bindings atomically, reuses bound children on a replay,
   * and returns conclusions in slot order; the legacy path (direct calls
   * without a tool api) keeps the in-memory per-run budget and runDelegate.
   * Defined before resume and installed into the delegate policy, so a
   * scheduler replay can run it before this session object exists.
   */
  const delegateImpl = async (requests: DelegateRequest[], rt: DelegateRuntime, context?: any, toolApi?: DelegateToolApi): Promise<DelegateOutcome[]> => {
    const recordAttr = (rec: { childConversationId: number; parentSessionId: string; parentConversationId: number }) => {
      recordDelegate(o.home, { childConvId: rec.childConversationId, parentSessionId: rec.parentSessionId, parentConvId: rec.parentConversationId });
    };
    const emitTaskProgress = (parentRunId: string, update: Omit<TaskProgress, 'kind'>) => {
      if (!parentRunId) return;
      // Stamp the reliable start time the first time a task is observed
      // running. Queued tasks carry no start: queue time is not runtime.
      const withStart: Omit<TaskProgress, 'kind'> = update.phase === 'running' && update.startedAt === undefined
        ? { ...update, startedAt: Date.now() }
        : update;
      const full: TaskProgress = { kind: 'task', ...withStart };
      const terminal = update.phase === 'ok' || update.phase === 'failed' || update.phase === 'aborted' || update.phase === 'timeout';
      try {
        const prior = store.readRun(parentRunId);
        const duplicate = prior.some((e) => e.type === 'task.progress'
          && Number((e.payload as any)?.index) === full.index
          && (e.payload as any)?.id === full.id
          && ((e.payload as any)?.callId ?? undefined) === (full.callId ?? undefined)
          && (e.payload as any)?.phase === full.phase
          && (terminal || (e.payload as any)?.text === full.text));
        if (duplicate) return;
      } catch { /* diagnostics must not block progress */ }
      const live = taskProgressEmitters.get(parentRunId);
      if (live) { live(full); return; }
      // Without a live consumer the event log stays capped: the full result
      // text only ever travels live for on-demand detail views.
      store.append({ type: 'task.progress', run_id: parentRunId, payload: persistedTaskProgress(full) as any });
    };
    // One-line task summary for display identity (same-named retries stay
    // distinguishable); the full task text never travels in progress events.
    const taskSummaryOf = (task: string): string | undefined => {
      const clean = task.replace(/\s+/g, ' ').trim();
      return clean ? clean.slice(0, 100) : undefined;
    };
    if (toolApi) {
      const failedAll = (error: string, parentRunId?: string): DelegateOutcome[] => {
        const outcomes = requests.map((r) => ({
          task: r.task, tier: (r.tier === 'strong' ? 'strong' : 'weak') as DelegateOutcome['tier'], role: r.role,
          ...(r.id !== undefined ? { id: r.id } : {}),
          ...(r.deliverables !== undefined ? { deliverables: r.deliverables } : {}),
          ...(r.forbidden !== undefined ? { forbidden: r.forbidden } : {}),
          status: 'failed' as const, terminal: 'failed' as const, text: '', model: '?', error,
        }));
        if (parentRunId) {
          // Emit structured terminals so Goal can audit rejected batches even when
          // the full result text is stored as a blob.
          for (const [i, req] of requests.entries()) {
            emitTaskProgress(parentRunId, {
              id: req.id ?? delegateSlotId(i), index: i, callId: toolApi.callId,
              ...(req.role ? { role: req.role } : {}),
              phase: 'failed', terminal: 'failed', error,
            });
          }
        }
        return outcomes;
      };
      if (!rt || typeof rt.resolveTier !== 'function') return failedAll('委派不可用（会话还没准备好）');
      // The parent is the session that owns the tool api's conversation, which
      // an authorized cross-session recovery may not be: opening B and resuming
      // A's delegate call must attribute the child to A, not to B. Resolved
      // before any reservation, so an unknown parent creates nothing and is
      // never fallen back to the currently open session.
      const parentConvId = Number(toolApi.conversationId);
      const parentSessionId = legacy
        ? (Number(conv.id) === parentConvId ? id : undefined)
        : findSessionByConvId(o.home, parentConvId)?.id;
      if (!parentSessionId) {
        return failedAll('无法确定父运行的归属（父会话无法唯一解析），未创建子会话');
      }
      const reservation = await reserveDelegateSlots({
        api: toolApi, requests, rt, context,
        parentSessionId, parentHome: o.home,
        backgroundLimits,
      });
      if (reservation.kind === 'unknown-parent') {
        // No slot is guessed or resubmitted without a provable parent run.
        return failedAll('无法确定父运行的归属（缺少唯一的父提交 requestId），未创建子会话');
      }
      if (reservation.kind === 'invalid') return failedAll(reservation.errors.join('\n'));
      if (reservation.kind === 'route-mismatch') return failedAll(reservation.errors.join('\n'), reservation.parentRequestId);
      if (reservation.kind === 'over-quota') {
        return failedAll(`本次运行已委派 ${reservation.used} 个，再要 ${requests.length} 个超过上限 ${MAX_DELEGATES_PER_RUN}`, reservation.parentRequestId);
      }
      const parentRunId = reservation.parentRequestId;
      // Only this session's own in-flight parent turn may cancel the children;
      // a cross-session replay (or any turn but the parent run) gets no signal.
      const signal = delegateAbortForParent({ parentSessionId, parentRunId, currentSessionId: id, currentRunId, currentAbort });
      // One event run per delegate call, across crashes: a replay appends to
      // the same run instead of recording the delegation twice.
      const runId = delegateRunIdFor(parentRunId, toolApi.callId);
      const already = store.readRun(runId);
      if (!already.some((e) => e.type === 'run.started')) {
        store.append({
          type: 'run.started', run_id: runId,
          payload: { via: 'delegate', session: parentSessionId, parent_run_id: parentRunId, call_id: toolApi.callId, count: requests.length },
        });
      }
      // Promise.all preserves slot order in the results whatever order the
      // children finish in, so the parent tool result is the atomic batch.
      const results = await Promise.all(reservation.plans.map(async (plan): Promise<DelegateOutcome> => {
        const planInfo = {
          id: plan.id, index: plan.index, callId: toolApi.callId,
          ...(taskSummaryOf(plan.req.task) ? { task: taskSummaryOf(plan.req.task) } : {}),
          ...(plan.req.role ? { role: plan.req.role } : {}),
          ...(plan.ref ? { model: `${plan.ref.provider}/${plan.ref.modelId}`, thinking: plan.ref.thinking ?? 'off' } : {}),
          ...(plan.req.deliverables ? { deliverables: plan.req.deliverables } : {}),
          ...(plan.req.forbidden ? { forbidden: plan.req.forbidden } : {}),
        };
        if (plan.background) {
          const jobId = plan.backgroundJobId!;
          const durableTaskId = plan.backgroundTaskId!;
          emitTaskProgress(parentRunId, {
            ...planInfo, phase: 'queued', background: true, jobId, durableTaskId,
          });
          // Background job run events are keyed by the stable job id, so a
          // replay appends to the same run instead of recording it twice.
          if (!store.readRun(jobId).some((e) => e.type === 'run.started')) {
            store.append({
              type: 'run.started', run_id: jobId,
              payload: {
                via: 'delegate', background: true, jobId, job_id: jobId, durable_task_id: durableTaskId,
                session: parentSessionId, parent_session_id: parentSessionId, parent_run_id: parentRunId,
                call_id: toolApi.callId, task_id: plan.id, index: plan.index,
                role: plan.req.role ?? null,
                model: plan.routeLabel ?? null,
                thinking: plan.ref?.thinking ?? 'off',
                child_conversation_id: plan.childConversationId ?? null,
              },
            });
          }
          return {
            ...outcomeMeta(plan.req, plan.ref, plan.tier),
            status: 'background', background: true,
            background_job_id: jobId, background_task_id: durableTaskId,
            text: '', model: plan.routeLabel ?? '?',
            requested_model: plan.ref ? `${plan.ref.provider}/${plan.ref.modelId}` : '?',
            ...(plan.ref?.modelName ? { model_name: plan.ref.modelName } : {}),
            thinking: plan.ref?.thinking ?? 'off',
            conversation_id: plan.childConversationId !== undefined ? String(plan.childConversationId) : undefined,
          };
        }
        emitTaskProgress(parentRunId, { ...planInfo, phase: 'running' });
        if (!plan.ref) {
          const outcome: DelegateOutcome = {
            task: plan.req.task, tier: plan.tier, role: plan.req.role,
            ...(plan.req.id !== undefined ? { id: plan.req.id } : {}),
            status: 'failed', terminal: 'failed', text: '', model: '?', error: plan.error ?? `${plan.tier} 档没有配置模型`,
          };
          emitTaskProgress(parentRunId, { ...planInfo, phase: 'failed', terminal: 'failed', error: outcome.error });
          return outcome;
        }
        const outcome = await runBoundDelegateSlot({
          harness, rt, plan, slotKey: plan.slotKey, childConversationId: plan.childConversationId!,
          parent: { sessionId: parentSessionId, conversationId: parentConvId },
          recordDelegate: recordAttr, signal, context,
          onProgress: (text) => emitTaskProgress(parentRunId, { ...planInfo, phase: 'progress', text }),
        });
        const phase: TaskProgress['phase'] = outcome.status === 'ok' ? 'ok'
          : outcome.terminal === 'aborted' ? 'aborted' : outcome.terminal === 'timeout' ? 'timeout' : 'failed';
        emitTaskProgress(parentRunId, {
          ...planInfo, phase, terminal: outcome.terminal ?? (outcome.status === 'ok' ? 'ok' : 'failed'),
          // `text` stays capped for the event log; `result` carries the full
          // live text for on-demand detail (never persisted, see emitter).
          ...(outcome.status === 'ok' ? { text: outcome.text.slice(0, 240), result: outcome.text } : { error: outcome.error }),
          ...(outcome.conversation_id ? { conversationId: outcome.conversation_id } : {}),
          ...(outcome.cost !== undefined ? { cost: outcome.cost } : {}),
        });
        return outcome;
      }));
      if (!already.some((e) => e.type === 'run.finished')) {
        const status = results.some((r) => r.status === 'failed') ? 'failed'
          : results.some((r) => r.status === 'background') ? 'background' : 'ok';
        store.append({
          type: 'run.finished', run_id: runId,
          payload: { via: 'delegate', status, parent_run_id: parentRunId, call_id: toolApi.callId, ...delegateEventPayload(results) },
        });
      }
      return results;
    }
    // Background delegation needs durable conversation ownership; the direct
    // path has no task/slot API, so refuse it instead of running silently in foreground.
    if (requests.some((r) => r.background === true)) {
      return requests.map((r) => ({
        task: r.task, tier: (r.tier === 'strong' ? 'strong' : 'weak') as DelegateOutcome['tier'], role: r.role,
        ...(r.id !== undefined ? { id: r.id } : {}),
        status: 'failed' as const, terminal: 'failed' as const, text: '', model: '?',
        error: '后台委派需要 durable 会话工具上下文，当前直接调用路径未执行',
      }));
    }
    const parentRunId = currentRunId ?? '';
    // Budget is per parent run, across every delegate call in it: two calls of five used to spend ten
    const used = delegateUsed.get(parentRunId) ?? 0;
    if (used + requests.length > MAX_DELEGATES_PER_RUN) {
      return requests.map((r) => ({
        task: r.task, tier: 'weak' as const, role: r.role, status: 'failed' as const, text: '',
        model: '?', error: `本次运行已委派 ${used} 个，再要 ${requests.length} 个超过上限 ${MAX_DELEGATES_PER_RUN}`,
      }));
    }
    delegateUsed.set(parentRunId, used + requests.length);
    // Started before the children run: a long delegation must be visible while it happens
    const runId = `r-${randomUUID().slice(0, 8)}`;
    store.append({
      type: 'run.started', run_id: runId,
      payload: { via: 'delegate', session: id, parent_run_id: parentRunId, count: requests.length },
    });
    // Each child persists its parent-child attribution (separate from
    // sessions.json, so it never appears in the ordinary session list)
    // after creation and before submit; see runDelegate.
    const results = await Promise.all(requests.map(async (r, index) => {
      const taskId = r.id ?? delegateSlotId(index);
      const info = {
        id: taskId, index,
        ...(taskSummaryOf(r.task) ? { task: taskSummaryOf(r.task) } : {}),
        ...(r.role ? { role: r.role } : {}),
        ...(r.deliverables ? { deliverables: r.deliverables } : {}),
        ...(r.forbidden ? { forbidden: r.forbidden } : {}),
      };
      emitTaskProgress(parentRunId, { ...info, phase: 'running' });
      const outcome = await runDelegate(r, rt, {
        harness, context, signal: currentAbort,
        parent: { sessionId: id, conversationId: Number(conv.id) },
        recordDelegate: recordAttr,
        onProgress: (text) => emitTaskProgress(parentRunId, { ...info, phase: 'progress', text }),
      });
      const phase: TaskProgress['phase'] = outcome.status === 'ok' ? 'ok'
        : outcome.terminal === 'aborted' ? 'aborted' : outcome.terminal === 'timeout' ? 'timeout' : 'failed';
      emitTaskProgress(parentRunId, {
        ...info, phase, terminal: outcome.terminal ?? (outcome.status === 'ok' ? 'ok' : 'failed'),
        model: outcome.model, thinking: outcome.thinking,
        ...(outcome.status === 'ok' ? { text: outcome.text.slice(0, 240), result: outcome.text } : { error: outcome.error }),
        ...(outcome.conversation_id ? { conversationId: outcome.conversation_id } : {}),
        ...(outcome.cost !== undefined ? { cost: outcome.cost } : {}),
      });
      return outcome;
    }));
    store.append({
      type: 'run.finished', run_id: runId,
      payload: { via: 'delegate', status: results.every((r) => r.status === 'ok') ? 'ok' : 'failed', parent_run_id: parentRunId, ...delegateEventPayload(results) },
    });
    return results;
  };

  /** Goal controller: host-driven rounds over the session-scoped durable goal document. */
  interface GoalRoundEvidence { baseline: Record<string, string | null>; successful: string[]; }
  const goalRoundEvidence = new Map<string, GoalRoundEvidence>();
  const readGoal = async (): Promise<GoalDocState | undefined> => {
    const g = await harness.snapshot(GoalDoc as any, id, BACKGROUND_CONTEXT) as GoalDocState | undefined;
    return g && g.state !== 'none' ? g : undefined;
  };
  const mutateGoal = async (fn: (g: GoalDocState) => void): Promise<GoalDocState | undefined> => {
    return await harness.commit(async (tx: any) => {
      const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
      fn(g);
      return JSON.parse(JSON.stringify(g)) as GoalDocState;
    }, BACKGROUND_CONTEXT);
  };
  /** Record background job ids handed off during this goal, without counting them yet. */
  const recordGoalBackgroundJobs = (g: GoalDocState, jobIds: readonly string[]): void => {
    g.backgroundJobIds = [...new Set([...(g.backgroundJobIds ?? []), ...jobIds])];
  };
  /** Add terminal background job costs to the goal total exactly once per job. */
  const addTerminalBackgroundCosts = (g: GoalDocState, jobById: ReadonlyMap<string, BackgroundJobInfo>, jobIds: readonly string[]): void => {
    addTerminalBackgroundCostsToGoal(g, jobIds.map((jobId) => {
      const job = jobById.get(jobId);
      return job ? { jobId, status: job.status, ...(job.cost !== undefined ? { cost: job.cost } : {}) } : { jobId, status: 'missing' };
    }));
  };
  const goalStopNotice = (state: string, reason: string): string => {
    const detail: Record<string, string> = {
      'files-changed': '允许文件已全部产生实际变更，待人评审',
      blocked: '模型标记 GOAL_BLOCKED',
      review: '模型标记 GOAL_REVIEW，待人评审',
      stalled: '连续两轮无新证据',
      rounds: '续行轮次已用完',
      deadline: '目标时限已到',
      aborted: '被中断',
      timeout: '单轮超时',
      'unconfirmed-delegation': '委派结果未确认',
      'delegate-failed': '委派失败',
      'background-failed': '后台委派失败或已取消，不再续派',
      'unverified-delegation': '委派结果无法核验',
      failed: '本轮失败',
    };
    return `目标停止：${goalStateLabel(state)}（${state} / ${reason}）${detail[reason] ? `：${detail[reason]}` : ''}`;
  };
  const readGoalAnswer = async (entryId: any): Promise<string | undefined> => {
    try {
      const entry: any = await harness.commit((tx: any) => tx.entry(AssistantEntry, entryId), BACKGROUND_CONTEXT);
      const msgs: any[] = entry?.model ?? [];
      const last = msgs[msgs.length - 1] ?? {};
      const text = stripPurposeLines(textOf(last.content)).trim();
      return text || undefined;
    } catch {
      return undefined;
    }
  };
  /**
   * Parent-round events plus, for cost audit only, the deterministic
   * delegate-run events of this round's delegate calls. The delegate
   * finished event lives in its own run file, so without this merge
   * the third cost source would never reach the audit in production.
   */
  const costAuditEventsForRound = (roundId: string, events: readonly any[] | undefined): any[] => {
    const merged: any[] = [...(events ?? [])];
    try {
      const callIds = new Set<string>();
      for (const ev of events ?? []) {
        if (ev?.type === 'tool.called' && ev?.payload?.name === 'delegate' && typeof ev.payload.call_id === 'string' && ev.payload.call_id) {
          callIds.add(ev.payload.call_id);
        }
      }
      for (const callId of callIds) {
        const runEvents = store.readRun(delegateRunIdFor(roundId, callId));
        if (Array.isArray(runEvents) && runEvents.length) merged.push(...runEvents);
      }
    } catch { /* delegate run lookup is a cost fallback, never a blocker */ }
    return merged;
  };
  const applyGoalOutcome = async (
    ticket: GoalRoundTicket,
    outcome: GoalRoundOutcome,
  ): Promise<GoalAfterRoundResult> => {
    const now = Date.now();
    const evidence = goalRoundEvidence.get(ticket.roundId);
    const audit = auditGoalDelegation(costAuditEventsForRound(ticket.roundId, outcome.events));
    // Background handoff statuses are read before the commit; terminal status
    // only moves forward, and the commit re-checks the waiting state so a
    // concurrent user pause/clear or another host cannot double-advance.
    const preGoalForWait = await readGoal();
    const activeWaitIds = preGoalForWait?.state === 'running' && preGoalForWait.waitJobIds?.length
      ? [...preGoalForWait.waitJobIds] : [];
    const auditBackgroundIds = audit.unresolved && !audit.failed && !audit.unverified ? audit.backgroundJobs : [];
    const costReadIds = [...new Set([
      ...activeWaitIds,
      ...(preGoalForWait?.backgroundJobIds ?? []),
      ...(preGoalForWait?.waitJobIds ?? []),
      ...audit.backgroundJobs,
    ])];
    const waitReadIds = [...new Set([...activeWaitIds, ...auditBackgroundIds])];
    const waitStatusByJob = new Map<string, string>();
    const backgroundJobById = new Map<string, BackgroundJobInfo>();
    // First acceptance of a background job must belong to this round;
    // a job from an earlier goal/round is never adopted, waited on, or costed here.
    let ownedAuditJobs = [...audit.backgroundJobs];
    let ownedCostReadIds = [...costReadIds];
    if (costReadIds.length) {
      const jobs = await readBackgroundJobs();
      const byId = new Map(jobs.map((j) => [j.jobId, j]));
      ownedAuditJobs = audit.backgroundJobs.filter((jobId) => {
        const job = byId.get(jobId);
        return Boolean(job && job.parentRunId === ticket.roundId);
      });
      const ownedSet = new Set(ownedAuditJobs);
      ownedCostReadIds = costReadIds.filter((jobId) => !audit.backgroundJobs.includes(jobId) || ownedSet.has(jobId));
      for (const jobId of ownedCostReadIds) {
        const job = byId.get(jobId);
        backgroundJobById.set(jobId, job as BackgroundJobInfo);
        waitStatusByJob.set(jobId, job?.status ?? 'missing');
      }
    }
    const ownedAuditBackgroundIds = auditBackgroundIds.filter((jobId) => ownedAuditJobs.includes(jobId));
    const backgroundStatuses = ownedAuditBackgroundIds.map((jobId) => waitStatusByJob.get(jobId) ?? 'missing');
    let result: GoalAfterRoundResult = { next: false };
    let noop = false;
    await harness.commit(async (tx: any) => {
      const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
      // Dedupe on the persisted round id: a recovery/replay or a second host
      // processing the same finished round must never advance or dispatch twice.
      if (g.state !== 'running' || g.pendingRoundId !== ticket.roundId) { noop = true; return; }
      // Count the round once it really ran; an aborted-before-submit round was
      // already left uncounted at admission time and must stay free.
      if ((outcome.status ?? 'ok') !== 'aborted') markGoalRoundDispatched(g, ticket.roundId);
      const nowHashes = goalEvidence(g.cwd, g.files);
      const changed = !g.files.length && evidence
        ? evidence.successful.some((p) => {
            const after = goalFileHash(g.cwd, p);
            const before = (evidence.baseline as Record<string, string | null>)[p];
            return after !== null && after !== (before ?? null);
          })
        : false;
      const baseInput = {
        goal: g, now, status: outcome.status ?? 'ok', answer: outcome.answer ?? '',
        nowHashes, changed,
      };
      const decision = decideGoalRound({ ...baseInput, delegate: audit });
      const parentCost = goalParentCostUsd(outcome.events, outcome.usage);
      g.lastRoundId = ticket.roundId;
      g.lastRunId = outcome.runId ?? ticket.roundId;
      g.lastStatus = outcome.status ?? 'ok';
      // Foreground subagent cost from this round's delegate terminals,
      // counted once per child by the audit; background children are
      // counted once at their terminal state below, never here.
      // Delta accounting: a partial abort backfill for this same round
      // tops up here instead of double-counting.
      addRoundCostDelta(g, ticket.roundId, (parentCost ?? 0) + (decision.addCostUsd ?? audit.addCostUsd ?? 0));
      g.delegates += decision.addDelegates;
      recordGoalBackgroundJobs(g, ownedAuditJobs);
      addTerminalBackgroundCosts(g, backgroundJobById, ownedCostReadIds);

      if (g.waitJobIds?.length) {
        // A question-wake round runs while the original background wait stays
        // active: answer the question, then resume waiting for the same jobs
        // (plus any new background handoff from this round).
        const waitIds = [...new Set([...g.waitJobIds, ...ownedAuditBackgroundIds])];
        const statuses = waitIds.map((jobId) => waitStatusByJob.get(jobId) ?? 'missing');
        const stopWait = (state: string, reason: string): void => {
          g.state = state;
          g.reason = reason;
          g.pausedAt = now;
          g.pendingRoundId = '';
          g.pendingRound = 0;
          g.pendingAt = 0;
          g.waitJobIds = [];
          g.waitRoundId = '';
          g.wokenQuestionKeys = [];
          g.lastStatus = state;
          result = { next: false, text: goalStopNotice(state, reason) };
        };
        if (audit.failed) { stopWait('delegate-failed', 'delegate-failed'); return; }
        if (audit.unverified) { stopWait('delegate-unverified', 'unverified-delegation'); return; }
        if (audit.unresolved && !ownedAuditBackgroundIds.length) {
          stopWait('paused-delegation', 'unconfirmed-delegation');
          return;
        }
        if (statuses.length !== waitIds.length) {
          stopWait('paused-delegation', 'result-unclear');
          return;
        }
        if (statuses.some((status) => status === 'failed' || status === 'aborted' || status === 'timeout')) {
          stopWait('delegate-failed', 'background-failed');
          return;
        }
        if (statuses.some((status) => status !== 'ok' && status !== 'queued' && status !== 'running')) {
          stopWait('paused-delegation', 'result-unclear');
          return;
        }
        if ((outcome.status ?? 'ok') === 'aborted') { stopWait('interrupted', 'aborted'); return; }
        if ((outcome.status ?? 'ok') === 'timeout') { stopWait('timeout', 'timeout'); return; }
        if ((outcome.status ?? 'ok') === 'failed') { stopWait('failed', 'failed'); return; }
        if (now >= g.until) { stopWait('timeout', 'deadline'); return; }
        const nextRound = g.round + 1;
        if (nextRound > g.rounds || (g.dispatched ?? 0) > g.rounds) { stopWait('limit', 'rounds'); return; }
        const answerText = String(outcome.answer ?? '').trim();
        if (answerText.endsWith(GOAL_BLOCKED_MARKER)) { stopWait('blocked', 'blocked'); return; }
        if (g.files.length && goalRemainingFiles(g, nowHashes).length === 0) { stopWait('files-ready-review', 'files-changed'); return; }
        if (!g.files.length && answerText.endsWith(GOAL_REVIEW_MARKER)) { stopWait('review', 'review'); return; }
        if (statuses.some((status) => status === 'queued' || status === 'running')) {
          g.state = 'waiting-background';
          g.reason = 'background-jobs';
          g.pausedAt = 0;
          g.round = nextRound;
          g.pendingRoundId = '';
          g.pendingRound = 0;
          g.pendingAt = 0;
          g.waitJobIds = waitIds;
          g.waitRoundId = ticket.roundId;
          g.lastStatus = 'waiting-background';
          result = {
            next: false,
            wait: true,
            text: `目标继续等待后台委派：${waitIds.join('、')}（子任务仍在运行；待答复问题用 delegate_reply；失败/取消/超时/额度耗尽不续行）`,
          };
          return;
        }
        g.state = 'running';
        g.reason = '';
        g.pausedAt = 0;
        g.round = nextRound;
        g.pendingRoundId = `g-${randomUUID().slice(0, 8)}`;
        g.pendingRound = nextRound;
        g.pendingAt = now;
        g.waitJobIds = [];
        g.waitRoundId = '';
        g.wokenQuestionKeys = [];
        g.lastStatus = 'running';
        result = { next: true };
        return;
      }

      const liveBackground = audit.unresolved && !audit.failed && !audit.unverified
        && ownedAuditJobs.length === backgroundStatuses.length
        && backgroundStatuses.some((status) => status === 'queued' || status === 'running');
      const allBackgroundOk = audit.unresolved && !audit.failed && !audit.unverified
        && ownedAuditJobs.length > 0
        && ownedAuditJobs.length === backgroundStatuses.length
        && backgroundStatuses.every((status) => status === 'ok');
      if (decision.action === 'stop' && decision.state === 'paused-delegation' && liveBackground) {
        const nextRound = g.round + 1;
        if (nextRound > g.rounds || (g.dispatched ?? 0) > g.rounds) {
          g.state = 'limit';
          g.reason = 'rounds';
          g.round = decision.round;
          g.pausedAt = now;
          g.pendingRoundId = '';
          g.pendingRound = 0;
          g.pendingAt = 0;
          g.waitJobIds = [];
          g.waitRoundId = '';
          g.wokenQuestionKeys = [];
          g.lastStatus = 'limit';
          result = { next: false, text: goalStopNotice('limit', 'rounds') };
          return;
        }
        // An explicit stop marker or any other ordinary termination in this
        // round wins over waiting: re-evaluate as if the delegation had
        // completed, and only a plain continue may enter waiting-background.
        // Otherwise a GOAL_BLOCKED round would be resurrected by a later
        // background success into one unwanted continuation request.
        const resolved = decideGoalRound({ ...baseInput, delegate: { ...audit, unresolved: false } });
        if (resolved.action === 'stop') {
          g.stale = resolved.stale;
          g.prior = resolved.prior;
          g.state = resolved.state;
          g.reason = resolved.reason;
          g.round = resolved.round;
          g.pausedAt = now;
          g.pendingRoundId = '';
          g.pendingRound = 0;
          g.pendingAt = 0;
          g.waitJobIds = [];
          g.waitRoundId = '';
          g.wokenQuestionKeys = [];
          result = { next: false, text: goalStopNotice(resolved.state, resolved.reason) };
          return;
        }
        g.state = 'waiting-background';
        g.reason = 'background-jobs';
        g.pausedAt = 0;
        g.round = nextRound;
        g.waitJobIds = [...ownedAuditJobs];
        g.waitRoundId = ticket.roundId;
        g.wokenQuestionKeys = [];
        g.pendingRoundId = '';
        g.pendingRound = 0;
        g.pendingAt = 0;
        g.lastStatus = 'waiting-background';
        g.stale = resolved.stale;
        g.prior = resolved.prior;
        result = {
          next: false,
          wait: true,
          text: `目标等待后台委派：${ownedAuditJobs.join('、')}（全部成功后自动续行；失败/取消/超时/额度耗尽不续行）`,
        };
        return;
      }
      if (decision.action === 'stop' && decision.state === 'paused-delegation'
        && ownedAuditJobs.length && backgroundStatuses.length === ownedAuditJobs.length
        && backgroundStatuses.some((status) => status === 'failed' || status === 'aborted' || status === 'timeout')) {
        g.state = 'delegate-failed';
        g.reason = 'background-failed';
        g.round = decision.round;
        g.pausedAt = now;
        g.pendingRoundId = '';
        g.pendingRound = 0;
        g.pendingAt = 0;
        g.waitJobIds = [];
        g.waitRoundId = '';
        g.wokenQuestionKeys = [];
        g.lastStatus = 'delegate-failed';
        result = { next: false, text: goalStopNotice('delegate-failed', 'background-failed') };
        return;
      }
      if (decision.action === 'stop' && decision.state === 'paused-delegation' && allBackgroundOk) {
        // The jobs already finished before this round was recorded: apply the
        // ordinary stop/continue decision as if the delegation had completed.
        const resolved = decideGoalRound({ ...baseInput, delegate: { ...audit, unresolved: false } });
        g.stale = resolved.stale;
        g.prior = resolved.prior;
        if (resolved.action === 'stop') {
          g.state = resolved.state;
          g.reason = resolved.reason;
          g.round = resolved.round;
          g.pausedAt = now;
          g.pendingRoundId = '';
          g.pendingRound = 0;
          g.pendingAt = 0;
          g.waitJobIds = [];
          g.waitRoundId = '';
          g.wokenQuestionKeys = [];
          result = { next: false, text: goalStopNotice(resolved.state, resolved.reason) };
          return;
        }
        g.state = 'running';
        g.reason = '';
        g.pausedAt = 0;
        g.round = resolved.round;
        g.pendingRoundId = `g-${randomUUID().slice(0, 8)}`;
        g.pendingRound = resolved.round;
        g.pendingAt = now;
        g.waitJobIds = [];
        g.waitRoundId = '';
        g.wokenQuestionKeys = [];
        result = { next: true };
        return;
      }
      g.stale = decision.stale;
      g.prior = decision.prior;
      if (decision.action === 'stop') {
        g.state = decision.state;
        g.reason = decision.reason;
        g.round = decision.round;
        g.pausedAt = now;
        g.pendingRoundId = '';
        g.pendingRound = 0;
        g.pendingAt = 0;
        g.waitJobIds = [];
        g.waitRoundId = '';
        g.wokenQuestionKeys = [];
        result = { next: false, text: goalStopNotice(decision.state, decision.reason) };
        return;
      }
      g.state = 'running';
      g.reason = '';
      g.pausedAt = 0;
      g.round = decision.round;
      g.pendingRoundId = `g-${randomUUID().slice(0, 8)}`;
      g.pendingRound = decision.round;
      g.pendingAt = now;
      g.waitJobIds = [];
      g.waitRoundId = '';
      g.wokenQuestionKeys = [];
      result = { next: true };
    }, BACKGROUND_CONTEXT);
    goalRoundEvidence.delete(ticket.roundId);
    if (noop) return { next: false };
    return result;
  };
  const goalCommandImpl = async (args: string): Promise<GoalCommandOutcome> => {
    const cmd = parseGoalCommand(args);
    if (cmd.kind === 'error') return { text: cmd.message };
    if (cmd.kind === 'status') { await syncGoalBackgroundCosts(); await syncGoalRoundCosts(); return { text: goalStatusText(await readGoal(), Date.now()) }; }
    if (cmd.kind === 'pause') {
      const cur = await readGoal();
      if (!cur) return { text: '没有目标' };
      const now = Date.now();
      await mutateGoal((g) => {
        g.state = 'paused'; g.reason = 'paused'; g.pausedAt = now;
        g.pendingRoundId = ''; g.pendingRound = 0; g.pendingAt = 0;
        g.waitJobIds = []; g.waitRoundId = ''; g.wokenQuestionKeys = [];
      });
      return { text: `目标已暂停：${cur.objective}` };
    }
    if (cmd.kind === 'clear') {
      const cur = await readGoal();
      if (!cur) return { text: '没有目标' };
      await harness.commit(async (tx: any) => { await tx.retireDoc(GoalDoc, id); }, BACKGROUND_CONTEXT);
      return { text: `目标已清除：${cur.objective}` };
    }
    if (cmd.kind === 'resume') {
      const cur = await readGoal();
      if (!cur) return { text: '没有目标' };
      const now = Date.now();
      if (cur.state === 'running') return { text: '目标正在运行，继续未完成的续行。', run: true };
      if (cur.state === 'waiting-background') {
        return { text: '目标正在等待后台委派完成，全部成功后自动续行；可用 /delegate cancel 停止任务或 /goal pause 暂停。', run: false };
      }
      if (cmd.minutes === undefined && cur.until <= now) {
        return { text: '目标已到时限；用 /goal resume --minutes N 延长，或重新 /goal 启动。' };
      }
      if (cmd.rounds === undefined && goalRoundBudgetExhausted(cur)) {
        return { text: '目标续行轮次已用完；用 /goal resume --rounds N 增加，或重新 /goal 启动。' };
      }
      const usedContinuations = goalContinuationsUsed(cur);
      if (cmd.rounds !== undefined && cmd.rounds <= usedContinuations) {
        return { text: `--rounds ${cmd.rounds} 必须大于已用续行 ${usedContinuations}` };
      }
      const until = cmd.minutes !== undefined ? now + cmd.minutes * 60000 : cur.until;
      const rounds = cmd.rounds ?? cur.rounds;
      const prior = JSON.stringify(goalEvidence(cur.cwd, cur.files));
      await mutateGoal((g) => {
        g.state = 'running'; g.reason = ''; g.pausedAt = 0;
        g.minutes = cmd.minutes ?? g.minutes; g.rounds = rounds; g.until = until;
        g.stale = 0; g.prior = prior;
        // Continue at the next round index derived from actually dispatched
        // rounds, so a stopped GOAL_BLOCKED round is never replayed for free.
        g.round = g.dispatched ?? 0;
        g.pendingRoundId = ''; g.pendingRound = 0; g.pendingAt = 0;
        g.waitJobIds = []; g.waitRoundId = ''; g.wokenQuestionKeys = [];
      });
      const leftMin = Math.max(1, Math.ceil((until - now) / 60000));
      return { text: `目标已恢复（剩余约 ${leftMin} 分钟，续行 ${usedContinuations}/${rounds}）。`, run: true };
    }
    // start: replace only a stopped goal; a running one must be paused or cleared first.
    const cur = await readGoal();
    if (cur && (cur.state === 'running' || cur.state === 'waiting-background')) {
      return { text: '已有运行中的目标；先 /goal pause 或 /goal clear，再启动新目标。' };
    }
    const now = Date.now();
    const base = goalEvidence(o.cwd, cmd.files);
    let created: GoalDocState = emptyGoalState();
    await harness.commit(async (tx: any) => {
      const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
      Object.assign(g, {
        ...emptyGoalState(), state: 'running', objective: cmd.objective, files: [...cmd.files], cwd: o.cwd,
        minutes: cmd.minutes, rounds: cmd.rounds, round: 0, until: now + cmd.minutes * 60000,
        startedAt: now, base, prior: JSON.stringify(base),
      });
      created = JSON.parse(JSON.stringify(g)) as GoalDocState;
    }, BACKGROUND_CONTEXT);
    return {
      text: `已启动目标（限额：${cmd.minutes} 分钟 / 续行 ${cmd.rounds} 次，共最多 ${cmd.rounds + 1} 轮模型请求；范围：${cmd.files.length ? cmd.files.join(', ') : '未限定文件'}）。\n${goalStatusText(created, now)}`,
      run: true,
    };
  };
  const goalNextRoundImpl = async (): Promise<GoalNextRoundResult> => {
    const pre = await readGoal();
    if (pre?.state === 'waiting-background') {
      const wake = await goalBackgroundWakeImpl();
      if (!wake.wake) return wake.text ? { text: wake.text } : { wait: true };
    }
    for (let pass = 0; pass < 2; pass++) {
      const g = await readGoal();
      if (!g || g.state !== 'running') return {};
      const now = Date.now();
      if (now >= g.until) {
        await mutateGoal((d) => {
          d.state = 'timeout'; d.reason = 'deadline'; d.pausedAt = now;
          d.pendingRoundId = ''; d.pendingRound = 0; d.pendingAt = 0; d.lastStatus = 'timeout';
        });
        return { text: goalStopNotice('timeout', 'deadline') };
      }
      if (g.pendingRoundId) {
        const pendingId = g.pendingRoundId;
        const pendingRound = g.pendingRound;
        const sub = await harness.commit((tx: any) => tx.submissionByRequest(conv.id, pendingId), BACKGROUND_CONTEXT).catch(() => null);
        if (sub === null || (!sub && g.dispatchedRoundId === pendingId)) {
          await mutateGoal((d) => {
            d.state = 'paused'; d.reason = 'result-unclear'; d.pausedAt = now;
            d.lastStatus = 'paused';
          });
          return { text: '无法确认目标上一轮的提交记录，已暂停，避免重复执行。' };
        }
        if (sub) {
          if (sub.status === 'done') {
            // Crash after the durable answer but before this session recorded
            // the round: read the committed answer and apply the same decision
            // offline (zero requests) instead of submitting or committing it twice.
            const answer = await readGoalAnswer(sub.answer);
            if (answer === undefined) {
              await mutateGoal((d) => {
                markGoalRoundDispatched(d, pendingId);
                d.state = 'paused'; d.reason = 'result-unclear'; d.pausedAt = now;
                d.round = pendingRound;
                d.pendingRoundId = ''; d.pendingRound = 0; d.pendingAt = 0; d.lastStatus = 'paused';
              });
              return { text: '目标上一轮结果无法查明，已暂停（paused / result-unclear）。' };
            }
            const ticket: GoalRoundTicket = { roundId: pendingId, round: pendingRound, prompt: '', display: '', objective: g.objective };
            const applied = await applyGoalOutcome(ticket, { status: 'ok', answer, runId: pendingId, events: store.readRun(pendingId) });
            if (!applied.next) return { ...(applied.text ? { text: applied.text } : {}) };
            continue;
          }
          // A still-live or terminal failed submission is not re-dispatched: the
          // durable recovery gate owns live work, and a terminal failure pauses.
          const unanswered = sub.status === 'unanswered';
          const state = unanswered ? 'failed' : 'paused-delegation';
          const reason = unanswered ? `unanswered:${String(sub.reason ?? 'unknown')}` : 'result-unclear';
          await mutateGoal((d) => {
            markGoalRoundDispatched(d, pendingId);
            d.state = state; d.reason = reason; d.pausedAt = now;
            d.round = pendingRound;
            d.pendingRoundId = ''; d.pendingRound = 0; d.pendingAt = 0;
            d.lastRoundId = pendingId; d.lastStatus = state;
          });
          return { text: `目标上一轮结果尚未确认（submission ${sub.status}），已暂停，避免重复续行。` };
        }
        // A pending round without any submission has never been admitted:
        // the persisted dispatched budget still bounds it and may stop it
        // instead of dispatching. An already submitted round settles above
        // (done) or pauses (live/failed) without reaching this dispatch, so
        // offline settlement is never blocked by an exhausted budget.
        if (pendingRound > g.rounds || (g.dispatched ?? 0) > g.rounds) {
          await mutateGoal((d) => {
            d.state = 'limit'; d.reason = 'rounds'; d.pausedAt = now;
            d.round = pendingRound;
            d.pendingRoundId = ''; d.pendingRound = 0; d.pendingAt = 0; d.lastStatus = 'limit';
          });
          return { text: goalStopNotice('limit', 'rounds') };
        }
        const pendingFiles = goalRemainingFiles(g, goalEvidence(g.cwd, g.files));
        const first = g.round === 0 && g.pendingRound === 0;
        return {
          ticket: {
            roundId: pendingId, round: pendingRound,
            prompt: await goalPromptWithQuestions(g, pendingFiles, first),
            display: first ? `目标：${g.objective.slice(0, 80)}` : `目标续行 ${g.round}/${g.rounds}：${g.objective.slice(0, 60)}`,
            objective: g.objective,
          },
        };
      }
      // `round` is the next 0-based round index and `dispatched` the count of
      // admitted rounds; max allowed index is `rounds` (first + rounds continuations).
      if (g.round > g.rounds || (g.dispatched ?? 0) > g.rounds) {
        await mutateGoal((d) => {
          d.state = 'limit'; d.reason = 'rounds'; d.pausedAt = now; d.lastStatus = 'limit';
        });
        return { text: goalStopNotice('limit', 'rounds') };
      }
      const roundId = `g-${randomUUID().slice(0, 8)}`;
      await mutateGoal((d) => {
        if (d.state !== 'running') return;
        d.pendingRoundId = roundId; d.pendingRound = d.round; d.pendingAt = now;
      });
      const next = await readGoal();
      if (!next || next.state !== 'running' || next.pendingRoundId !== roundId) return {};
      const pendingFiles = goalRemainingFiles(next, goalEvidence(next.cwd, next.files));
      const first = next.round === 0;
      return {
        ticket: {
          roundId, round: next.pendingRound,
          prompt: await goalPromptWithQuestions(next, pendingFiles, first),
          display: first ? `目标：${next.objective.slice(0, 80)}` : `目标续行 ${next.round}/${next.rounds}：${next.objective.slice(0, 60)}`,
          objective: next.objective,
        },
      };
    }
    return {};
  };
  const goalAfterRoundImpl = (ticket: GoalRoundTicket, outcome: GoalRoundOutcome): Promise<GoalAfterRoundResult> => applyGoalOutcome(ticket, outcome);
  const goalAbortRoundImpl = async (ticket: GoalRoundTicket | undefined, reason: string): Promise<GoalAfterRoundResult> => {
    const now = Date.now();
    let text: string | undefined;
    // An aborted round may already have spent parent/subagent cost; read it
    // back from the stored round (and its delegate runs) instead of losing it.
    let abortCost = 0;
    let abortBackgroundJobs: string[] = [];
    let abortJobById = new Map<string, BackgroundJobInfo>();
    // Without a ticket, backfill the currently pending round: an abort
    // between rounds must not lose a finished pending round's cost.
    let effectiveRoundId = ticket?.roundId ?? '';
    if (!ticket) {
      try { effectiveRoundId = (await readGoal())?.pendingRoundId ?? ''; } catch { effectiveRoundId = ''; }
    }
    if (effectiveRoundId) {
      try {
        const roundEvents = store.readRun(effectiveRoundId);
        const audit = auditGoalDelegation(costAuditEventsForRound(effectiveRoundId, roundEvents));
        abortCost = (goalParentCostUsd(roundEvents, undefined) ?? 0) + (audit.addCostUsd ?? 0);
        abortBackgroundJobs = audit.backgroundJobs;
        if (abortBackgroundJobs.length) {
          try {
            const jobs = await readBackgroundJobs();
            abortJobById = new Map(jobs.map((j) => [j.jobId, j]));
            abortBackgroundJobs = abortBackgroundJobs.filter((jobId) => {
              const job = abortJobById.get(jobId);
              return Boolean(job && job.parentRunId === effectiveRoundId);
            });
          } catch { /* background lookup failure must not lose foreground cost */ }
        }
      } catch { abortCost = 0; }
    }
    await harness.commit(async (tx: any) => {
      const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
      if (g.state !== 'running') return;
      if (ticket && g.pendingRoundId !== ticket.roundId) return;
      // Only add the backfilled cost if the round it was read from is still
      // the pending one; a changed pending round owns its own accounting.
      // Delta accounting lets a later query top up a late run.finished.
      if (g.pendingRoundId === effectiveRoundId) addRoundCostDelta(g, effectiveRoundId, abortCost);
      if (abortBackgroundJobs.length && g.pendingRoundId === effectiveRoundId) {
        recordGoalBackgroundJobs(g, abortBackgroundJobs);
        addTerminalBackgroundCosts(g, abortJobById, abortBackgroundJobs);
      }
      const state = reason === 'interrupted' ? 'interrupted' : reason === 'timeout' ? 'timeout' : reason === 'limit' ? 'limit' : 'failed';
      const storedReason = reason === 'interrupted' ? 'aborted' : reason;
      g.state = state; g.reason = storedReason; g.pausedAt = now;
      // Last executed round index; an unsubmitted cancelled round never deducts.
      g.round = Math.max(0, (g.dispatched ?? 0) - 1);
      g.pendingRoundId = ''; g.pendingRound = 0; g.pendingAt = 0;
      g.waitJobIds = []; g.waitRoundId = ''; g.wokenQuestionKeys = [];
      g.lastStatus = state;
      if (effectiveRoundId) g.lastRoundId = effectiveRoundId;
      text = goalStopNotice(state, storedReason);
    }, BACKGROUND_CONTEXT);
    if (ticket) goalRoundEvidence.delete(ticket.roundId);
    return { next: false, ...(text ? { text } : {}) };
  };
  const goalResumePendingImpl = async (): Promise<GoalResumeOutcome> => {
    const g = await readGoal();
    if (!g) return { run: false };
    if (g.state === 'waiting-background') {
      const wake = await goalBackgroundWakeImpl();
      if (wake.wake) return { run: true, text: wake.text };
      if (wake.text) return { run: false, text: wake.text };
      return {
        run: false,
        wait: true,
        text: `发现等待后台委派的目标：${g.objective.slice(0, 80)}（任务 ${(g.waitJobIds ?? []).join('、')}）。`,
      };
    }
    if (g.state !== 'running') return { run: false };
    return { text: `发现待续目标：${g.objective.slice(0, 80)}（续行 ${g.round}/${g.rounds}）。`, run: true };
  };
  const goalOnUserInputImpl = async (): Promise<void> => {
    const g = await readGoal();
    if (!g || (g.state !== 'running' && g.state !== 'waiting-background')) return;
    const now = Date.now();
    await mutateGoal((d) => {
      d.state = 'user-input'; d.reason = 'user-input'; d.pausedAt = now;
      d.pendingRoundId = ''; d.pendingRound = 0; d.pendingAt = 0;
      d.waitJobIds = []; d.waitRoundId = ''; d.wokenQuestionKeys = [];
    });
  };

  interface BackgroundOwner { convId: number; sessionId: string }
  const currentBackgroundOwner = (): BackgroundOwner => ({ convId: Number(conv.id), sessionId: id });
  /**
   * Resolve background ownership from the executing tool call's conversation.
   * A cross-session recovery opens B and resumes A's tool call, so scoping to
   * the open session would expose or cancel B's jobs under A's call (and hide
   * A's own). Missing or unmatched ownership fails closed.
   */
  const resolveBackgroundOwner = (caller?: DelegateCaller): BackgroundOwner | undefined => {
    if (!caller) return currentBackgroundOwner();
    const cid = Number(caller.conversationId ?? 0);
    if (!Number.isInteger(cid) || cid <= 0) return undefined;
    if (cid === Number(conv.id)) return currentBackgroundOwner();
    const rec = findSessionByConvId(o.home, cid);
    return rec ? { convId: cid, sessionId: rec.id } : undefined;
  };
  /** Read all durable background task records for one owner conversation, across every page. */
  const readBackgroundJobRecordsFor = async (ownerConvId: number): Promise<any[]> => {
    try {
      return (await harness.commit(async (tx: any) => {
        const records: any[] = [];
        let cursor: any;
        do {
          const page = await tx.scanTasks({ conversationId: ownerConvId, kind: BACKGROUND_DELEGATE_TASK_NAME }, 200, cursor);
          records.push(...(page?.items ?? []));
          cursor = page?.next;
        } while (cursor !== undefined && cursor !== null);
        return records.sort((a: any, b: any) => Number(a.id) - Number(b.id));
      }, BACKGROUND_CONTEXT)) as any[];
    } catch {
      return [];
    }
  };
  const readBackgroundJobsFor = async (owner: BackgroundOwner): Promise<BackgroundJobInfo[]> => {
    const records = await readBackgroundJobRecordsFor(owner.convId);
    const out: BackgroundJobInfo[] = [];
    for (const record of records) {
      const inputJobId = String(record?.input?.jobId ?? '');
      let doc: any;
      if (inputJobId) {
        try { doc = await harness.snapshot(BackgroundJobDoc as any, owner.convId as any, inputJobId, BACKGROUND_CONTEXT); } catch { doc = undefined; }
      }
      const info = backgroundJobInfoFromRecord(record, doc);
      if (!info.jobId) continue;
      // Ownership defense: never expose or cancel a job from another session.
      if (Number(info.parentConversationId) !== Number(owner.convId) || info.parentSessionId !== owner.sessionId) continue;
      out.push(info);
    }
    return out;
  };
  const readBackgroundJobs = (): Promise<BackgroundJobInfo[]> => readBackgroundJobsFor(currentBackgroundOwner());
  const pendingQuestionsForGoal = async (
    goal: GoalDocState | undefined,
  ): Promise<{ jobId: string; seq: number; text: string; itemId: string; role?: string }[]> => {
    if (!goal || !Array.isArray(goal.waitJobIds) || !goal.waitJobIds.length) return [];
    const jobs = await readBackgroundJobs();
    const byId = new Map(jobs.map((job) => [job.jobId, job]));
    const out: { jobId: string; seq: number; text: string; itemId: string; role?: string }[] = [];
    for (const jobId of goal.waitJobIds) {
      const job = byId.get(jobId);
      if (!job) continue;
      for (const question of pendingBackgroundQuestions(job)) {
        out.push({ jobId, seq: question.seq, text: question.text, itemId: job.itemId, ...(job.role ? { role: job.role } : {}) });
      }
    }
    return out;
  };
  const goalPromptWithQuestions = async (
    goal: GoalDocState,
    pendingFiles: readonly string[],
    first: boolean,
  ): Promise<string> => {
    const base = goalPrompt(goal, pendingFiles, first);
    const questions = await pendingQuestionsForGoal(goal);
    if (!questions.length) return base;
    return [
      base,
      '',
      '后台子任务待答复问题（用 delegate_reply 按任务 ID 和序号答复一次；需要调整方向时可用 delegate_guide 主动引导；超出授权不扩大权限）：',
      ...questions.map((q) => `- 任务 ${q.jobId} 问题序号 #${q.seq}（${q.itemId}${q.role ? `/${q.role}` : ''}）：${q.text}`),
      '每个问题只唤醒父会话一次；整体受目标轮次与时限约束，无新授权不重启子任务。',
    ].join('\n');
  };
  const backgroundDelegatesImpl = (): Promise<BackgroundJobInfo[]> => readBackgroundJobs();
  const backgroundDelegateImpl = async (jobId: string): Promise<BackgroundJobInfo | undefined> => {
    const hit = (await readBackgroundJobs()).find((j) => j.jobId === jobId);
    return hit;
  };
  const backgroundStatusImpl = async (
    jobId?: string,
    caller?: DelegateCaller,
  ): Promise<{ text: string; tasks: BackgroundJobInfo[]; found?: boolean }> => {
    const owner = resolveBackgroundOwner(caller);
    if (!owner) {
      return { text: '无权查询后台任务：无法确定调用者归属（工具调用会话未映射到唯一会话）', tasks: [], found: false };
    }
    const jobs = await readBackgroundJobsFor(owner);
    if (jobId) {
      const hit = jobs.find((j) => j.jobId === jobId);
      return hit
        ? { text: formatBackgroundStatus(hit), tasks: [hit], found: true }
        : { text: `没有这个后台任务：${jobId}`, tasks: [], found: false };
    }
    return { text: formatBackgroundList(jobs), tasks: jobs, found: true };
  };
  const cancelBackgroundDelegateImpl = async (
    jobId: string,
    caller?: DelegateCaller,
  ): Promise<{ ok: boolean; text: string; status?: string }> => {
    const owner = resolveBackgroundOwner(caller);
    if (!owner) return { ok: false, text: '无权取消后台任务：无法确定调用者归属（工具调用会话未映射到唯一会话）' };
    const jobs = await readBackgroundJobsFor(owner);
    const job = jobs.find((j) => j.jobId === jobId);
    if (!job) return { ok: false, text: `没有这个后台任务：${jobId}` };
    if (isTerminalTaskStatus(job.status)) {
      return { ok: false, text: `后台任务 ${jobId} 已终止（${backgroundStatusLabel(job.status)}），无需取消`, status: job.status };
    }
    if (Number(job.parentConversationId) !== Number(owner.convId) || job.parentSessionId !== owner.sessionId) {
      return { ok: false, text: `无权取消其他会话的后台任务：${jobId}` };
    }
    try {
      await harness.abortTask(job.durableTaskId as any, BACKGROUND_CONTEXT);
      await harness.waitForTask(job.durableTaskId as any, BACKGROUND_CONTEXT).catch(() => undefined);
    } catch (e) {
      return { ok: false, text: `取消后台任务失败：${String((e as Error)?.message ?? e).slice(0, 200)}`, status: job.status };
    }
    const after = (await readBackgroundJobsFor(owner)).find((j) => j.jobId === jobId);
    if (after && isTerminalTaskStatus(after.status)) {
      return { ok: true, text: `已停止后台任务 ${jobId}（${backgroundStatusLabel(after.status)}）`, status: after.status };
    }
    return { ok: false, text: `后台任务 ${jobId} 尚未终止（${after?.status ?? 'unknown'}）`, status: after?.status };
  };
  const normalizeHandoffText = (raw: unknown): string =>
    String(raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
  const handoffRefusal = (job: BackgroundJobInfo, action: '答复' | '引导'): string =>
    `后台任务 ${job.jobId} 已终止（${backgroundStatusLabel(job.status)}），不再下发${action}`;
  const backgroundReplyImpl = async (
    jobId: string,
    seq: number,
    rawText: string,
    caller?: DelegateCaller,
  ): Promise<BackgroundHandoffOutcome> => {
    const owner = resolveBackgroundOwner(caller);
    if (!owner) return { ok: false, text: '无权答复后台任务：无法确定调用者归属（工具调用会话未映射到唯一会话）' };
    const text = normalizeHandoffText(rawText);
    if (!Number.isInteger(seq) || seq <= 0) return { ok: false, text: '问题序号必须是正整数' };
    if (!text) return { ok: false, text: '答复内容不能为空' };
    const jobs = await readBackgroundJobsFor(owner);
    const job = jobs.find((j) => j.jobId === jobId);
    if (!job) return { ok: false, text: `没有这个后台任务：${jobId}` };
    if (Number(job.parentConversationId) !== Number(owner.convId) || job.parentSessionId !== owner.sessionId) {
      return { ok: false, text: `无权答复其他会话的后台任务：${jobId}` };
    }
    if (isTerminalTaskStatus(job.status)) return { ok: false, text: handoffRefusal(job, '答复'), status: job.status };
    let result: BackgroundHandoffOutcome = { ok: false, text: '答复未写入' };
    try {
      await harness.commit(async (tx: any) => {
        const task = await tx.task(job.durableTaskId as any);
        const doc = await tx.doc(BackgroundJobDoc, owner.convId as any, jobId, null) as BackgroundJobState;
        if (isTerminalTaskStatus(doc.status) || !task || task.state?.status === 'terminal' || task.state?.status === 'completing' || task.abortRequested) {
          result = { ok: false, text: handoffRefusal(job, '答复'), status: doc.status || job.status };
          return;
        }
        const handoffs = Array.isArray(doc.handoffs) ? doc.handoffs : [];
        const question = handoffs.find((h) => h.kind === 'question' && h.seq === seq);
        if (!question) {
          result = { ok: false, text: `后台任务 ${jobId} 没有这个提问序号：#${seq}` };
          return;
        }
        if (question.status === 'answered') {
          result = { ok: false, text: `问题 #${seq} 已答复，只送一次，不重复下发` };
          return;
        }
        if (question.status !== 'pending') {
          result = { ok: false, text: `问题 #${seq} 已关闭（${question.status}），不再下发答复` };
          return;
        }
        const toolTaskId = Number(question.toolTaskId ?? 0);
        if (!toolTaskId) {
          result = { ok: false, text: `问题 #${seq} 缺少等待中的提问任务，未下发` };
          return;
        }
        const signal = await tx.signal(
          toolTaskId as any, DelegateQuestionAnswer, backgroundQuestionKey(jobId, seq),
          { jobId, seq, text },
        );
        if (signal === 'closed' || signal === 'not_found') {
          result = { ok: false, text: `问题 #${seq} 的等待已结束，不再下发答复` };
          return;
        }
        if (signal === 'duplicate') {
          result = { ok: false, text: `问题 #${seq} 已答复，只送一次，不重复下发` };
          return;
        }
        if (signal === 'invalid') {
          result = { ok: false, text: `问题 #${seq} 答复数据无效，未下发` };
          return;
        }
        const now = Date.now();
        doc.handoffs = handoffs.map((h) =>
          h.kind === 'question' && h.seq === seq
            ? { ...h, status: 'answered' as const, deliveredAt: now, closedAt: now }
            : h);
        const answerSeq = nextBackgroundHandoffSeq(doc);
        appendBackgroundHandoff(doc, {
          jobId, seq: answerSeq, kind: 'answer', direction: 'parent-to-child', text,
          ts: now, status: 'delivered', replyTo: seq, toolTaskId, delivery: 'signal', deliveredAt: now,
        });
        doc.updatedAt = now;
        doc.lastActivityAt = now;
        await tx.appendEntry(owner.convId as any, {
          kind: 'myos.delegate.handoff',
          data: {
            job_id: jobId, durable_task_id: job.durableTaskId,
            parent_session_id: owner.sessionId, parent_run_id: job.parentRunId,
            call_id: job.callId, task_id: job.itemId, index: job.index,
            seq: answerSeq, reply_to: seq, direction: 'parent-to-child', kind: 'answer',
            text, status: 'delivered', ts: now,
          },
        });
        result = { ok: true, seq: answerSeq, text: `已答复后台任务 ${jobId} 问题 #${seq}（交接序号 #${answerSeq}），只送一次` };
      }, BACKGROUND_CONTEXT);
    } catch (e) {
      result = { ok: false, text: `答复失败：${String((e as Error)?.message ?? e).slice(0, 200)}` };
    }
    return result;
  };
  const backgroundGuideImpl = async (
    jobId: string,
    rawText: string,
    caller?: DelegateCaller,
  ): Promise<BackgroundHandoffOutcome> => {
    const owner = resolveBackgroundOwner(caller);
    if (!owner) return { ok: false, text: '无权引导后台任务：无法确定调用者归属（工具调用会话未映射到唯一会话）' };
    const toolTaskIdRaw = Number(caller?.toolTaskId ?? 0);
    const toolTaskId = Number.isInteger(toolTaskIdRaw) && toolTaskIdRaw > 0 ? toolTaskIdRaw : undefined;
    const text = normalizeHandoffText(rawText);
    if (!text) return { ok: false, text: '引导内容不能为空' };
    const jobs = await readBackgroundJobsFor(owner);
    const job = jobs.find((j) => j.jobId === jobId);
    if (!job) return { ok: false, text: `没有这个后台任务：${jobId}` };
    if (Number(job.parentConversationId) !== Number(owner.convId) || job.parentSessionId !== owner.sessionId) {
      return { ok: false, text: `无权引导其他会话的后台任务：${jobId}` };
    }
    // A replay carrying a known tool task id may still be deduped inside the
    // commit even if the job has since reached a terminal state; a fresh
    // guide (no tool task id, or an unknown one) is refused below.
    if (isTerminalTaskStatus(job.status) && !toolTaskId) return { ok: false, text: handoffRefusal(job, '引导'), status: job.status };
    const childId = Number(job.childConversationId ?? 0);
    const childConv = childId > 0 ? await harness.conversation(childId as any, BACKGROUND_CONTEXT) : undefined;
    if (!childConv) return { ok: false, text: `后台任务 ${jobId} 的子会话不可用，未下发引导` };
    let result: BackgroundHandoffOutcome = { ok: false, text: '引导未写入' };
    try {
      await harness.commit(async (tx: any) => {
        const task = await tx.task(job.durableTaskId as any);
        const convRec = await tx.conversation(childId as any);
        const doc = await tx.doc(BackgroundJobDoc, owner.convId as any, jobId, null) as BackgroundJobState;
        // Crash after this guide was persisted but before the tool returned:
        // a replay reuses the same tool task id and must not deliver again.
        if (toolTaskId) {
          // Dedupe through the durable guide index, not the bounded display
          // history: a guide trimmed after 100 handoffs still replays once.
          const existing = findGuideByToolTaskId(doc, toolTaskId);
          if (existing) {
            result = { ok: true, seq: existing.seq, text: `已向后台任务 ${jobId} 下发引导（交接序号 #${existing.seq}），只送一次` };
            return;
          }
        }
        if (isTerminalTaskStatus(doc.status) || !task || task.state?.status === 'terminal' || task.state?.status === 'completing' || task.abortRequested) {
          result = { ok: false, text: handoffRefusal(job, '引导'), status: doc.status || job.status };
          return;
        }
        if (!convRec || Number(convRec.owner?.taskId ?? 0) !== Number(job.durableTaskId)) {
          result = { ok: false, text: `后台任务 ${jobId} 的子会话归属不一致，未下发引导` };
          return;
        }
        const seq = nextBackgroundHandoffSeq(doc);
        let submissionId: number;
        try {
          submissionId = Number(await childConv.admit(tx, {
            type: 'input',
            content: backgroundGuideText(jobId, seq, text),
            requestId: `myos-handoff:${jobId}:${seq}`,
            whenBusy: 'steer',
            whenIdle: 'reject',
          }));
        } catch (e) {
          const name = String((e as { name?: string })?.name ?? '');
          result = { ok: false, text: name === 'ConversationIdle' || name === 'ConversationBusy'
            ? `后台任务 ${jobId} 的子任务当前未在运行，未下发引导`
            : `引导未准入：${String((e as Error)?.message ?? e).slice(0, 200)}` };
          return;
        }
        const now = Date.now();
        appendBackgroundHandoff(doc, {
          jobId, seq, kind: 'guide', direction: 'parent-to-child', text,
          ts: now, status: 'delivered', submissionId, delivery: 'steer', deliveredAt: now,
          ...(toolTaskId ? { toolTaskId } : {}),
        });
        doc.updatedAt = now;
        doc.lastActivityAt = now;
        await tx.appendEntry(owner.convId as any, {
          kind: 'myos.delegate.handoff',
          data: {
            job_id: jobId, durable_task_id: job.durableTaskId,
            parent_session_id: owner.sessionId, parent_run_id: job.parentRunId,
            call_id: job.callId, task_id: job.itemId, index: job.index,
            seq, direction: 'parent-to-child', kind: 'guide',
            text, status: 'delivered', ts: now, submission_id: submissionId,
            ...(toolTaskId ? { tool_task_id: toolTaskId } : {}),
          },
        });
        result = { ok: true, seq, text: `已向后台任务 ${jobId} 下发引导（交接序号 #${seq}），只送一次` };
      }, BACKGROUND_CONTEXT);
    } catch (e) {
      result = { ok: false, text: `引导失败：${String((e as Error)?.message ?? e).slice(0, 200)}` };
    }
    return result;
  };
  const backgroundCommandImpl = async (args: string): Promise<string> => {
    const t = String(args ?? '').trim();
    if (!t || t === 'list') return formatBackgroundList(await readBackgroundJobs());
    const [cmd, ...rest] = t.split(/\s+/);
    const arg = rest[0]?.trim();
    if (cmd === 'status') {
      if (!arg) return '用法：/delegate status <任务ID>';
      return (await backgroundStatusImpl(arg)).text;
    }
    if (cmd === 'cancel') {
      if (!arg) return '用法：/delegate cancel <任务ID>';
      return (await cancelBackgroundDelegateImpl(arg)).text;
    }
    if (cmd === 'reply') {
      const id = rest[0]?.trim();
      const seq = Number(rest[1]);
      const text = rest.slice(2).join(' ').trim();
      if (!id || !Number.isInteger(seq) || seq <= 0 || !text) {
        return '用法：/delegate reply <任务ID> <问题序号> <答复>';
      }
      return (await backgroundReplyImpl(id, seq, text)).text;
    }
    if (cmd === 'guide') {
      const id = rest[0]?.trim();
      const text = rest.slice(1).join(' ').trim();
      if (!id || !text) return '用法：/delegate guide <任务ID> <引导>';
      return (await backgroundGuideImpl(id, text)).text;
    }
    if (cmd === 'list') return formatBackgroundList(await readBackgroundJobs());
    return '用法：/delegate list | status <任务ID> | cancel <任务ID> | reply <任务ID> <问题序号> <答复> | guide <任务ID> <引导>';
  };
  /** Persist any finished background child cost not yet in the goal total (e.g. a goal that stopped before the wait resolved). */
  /** Top up parent+foreground cost for pending/last rounds from stored events, so late run.finished is never lost. */
  const syncGoalRoundCosts = async (): Promise<void> => {
    try {
      const g0 = await readGoal();
      if (!g0) return;
      const roundIds = [...new Set([
        g0.pendingRoundId,
        g0.lastRoundId,
        ...Object.keys(g0.roundCosts ?? {}),
      ].filter((v): v is string => Boolean(v)))];
      for (const roundId of roundIds) {
        const roundEvents = store.readRun(roundId);
        if (!roundEvents.length) continue;
        const audit = auditGoalDelegation(costAuditEventsForRound(roundId, roundEvents));
        const current = (goalParentCostUsd(roundEvents, undefined) ?? 0) + (audit.addCostUsd ?? 0);
        if (current <= 0) continue;
        await harness.commit(async (tx: any) => {
          const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
          if (g.state === 'none') return;
          // Re-check under the commit: only a round still owned by this
          // goal incarnation (pending, last, or already partially costed
          // here) may be topped up; a replaced goal must not inherit it.
          const owned = g.pendingRoundId === roundId || g.lastRoundId === roundId || Boolean(g.roundCosts && roundId in g.roundCosts);
          if (!owned) return;
          addRoundCostDelta(g, roundId, current);
        }, BACKGROUND_CONTEXT);
      }
    } catch { /* cost sync must not break status/notices */ }
  };
  const syncGoalBackgroundCosts = async (jobs?: BackgroundJobInfo[]): Promise<void> => {
    try {
      const g0 = await readGoal();
      if (!g0) return;
      const ids = [...new Set([...(g0.backgroundJobIds ?? []), ...(g0.waitJobIds ?? [])])];
      if (!ids.length) return;
      const list = jobs ?? await readBackgroundJobs();
      const byId = new Map(list.map((job) => [job.jobId, job]));
      const costed = new Set(g0.costedBackgroundJobs ?? []);
      const pending = ids.some((jobId) => {
        const job = byId.get(jobId);
        return Boolean(job && !costed.has(jobId) && isTerminalTaskStatus(job.status) && typeof job.cost === 'number' && Number.isFinite(job.cost));
      });
      if (!pending) return;
      await harness.commit(async (tx: any) => {
        const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
        if (g.state === 'none') return;
        // Re-check under the commit: only jobs still bound to the current
        // goal incarnation may be costed. A goal replaced between the
        // pre-read and this commit must not inherit the old goal's jobs.
        const bound = new Set([...(g.backgroundJobIds ?? []), ...(g.waitJobIds ?? [])]);
        const stillBound = ids.filter((jobId) => bound.has(jobId));
        if (stillBound.length) addTerminalBackgroundCosts(g, byId, stillBound);
      }, BACKGROUND_CONTEXT);
    } catch { /* cost sync must not break status/notices */ }
  };
  const backgroundNoticesImpl = async (): Promise<BackgroundNotice[]> => {
    const out: BackgroundNotice[] = [];
    const jobsList = await readBackgroundJobs();
    await syncGoalBackgroundCosts(jobsList);
    await syncGoalRoundCosts();
    for (const job of jobsList) {
      if (isTerminalTaskStatus(job.status)) {
        const key = `${job.jobId}:${job.status}`;
        if (!announcedBackground.has(key)) {
          announcedBackground.add(key);
          out.push({ jobId: job.jobId, status: job.status, kind: 'terminal', text: job.notice, notice: job.notice });
        }
        continue;
      }
      if (job.status !== 'queued' && job.status !== 'running') continue;
      for (const question of pendingBackgroundQuestions(job)) {
        const key = `${job.jobId}:question:${question.seq}`;
        if (announcedBackground.has(key)) continue;
        announcedBackground.add(key);
        const text = backgroundQuestionNoticeText(job, question);
        out.push({ jobId: job.jobId, status: 'question', kind: 'question', seq: question.seq, text, notice: text });
      }
      const idleMs = Number(job.idleRemindMs || backgroundLimits.idleRemindMs);
      if (!(idleMs > 0)) continue;
      const now = Date.now();
      const lastActivity = Number(job.lastActivityAt || job.createdAt || now);
      const lastReminder = Number(job.lastReminderAt || 0);
      if (now - lastActivity < idleMs) continue;
      if (lastReminder > 0 && now - lastReminder < idleMs) continue;
      let applied = false;
      try {
        await harness.commit(async (tx: any) => {
          const doc = await tx.doc(BackgroundJobDoc, Number(conv.id) as any, job.jobId, null) as BackgroundJobState;
          if (isTerminalTaskStatus(doc.status)) return;
          const docLastActivity = Number(doc.lastActivityAt || doc.createdAt || job.createdAt || 0);
          const docLastReminder = Number(doc.lastReminderAt || 0);
          if (now - docLastActivity < idleMs) return;
          if (docLastReminder > 0 && now - docLastReminder < idleMs) return;
          doc.lastReminderAt = now;
          doc.reminderCount = Number(doc.reminderCount || 0) + 1;
          applied = true;
        }, BACKGROUND_CONTEXT);
      } catch { applied = false; }
      if (!applied) continue;
      const text = backgroundReminderText(job, now - lastActivity);
      out.push({ jobId: job.jobId, status: 'reminder', kind: 'reminder', text, notice: text });
      try {
        store.append({
          type: 'task.notice', run_id: job.parentRunId,
          payload: {
            kind: 'task', background: true, jobId: job.jobId, job_id: job.jobId,
            durable_task_id: job.durableTaskId, parent_session_id: job.parentSessionId,
            parent_run_id: job.parentRunId, call_id: job.callId, task_id: job.itemId,
            index: job.index, phase: 'reminder', status: 'reminder', reminder: true,
            text, notice: text,
          },
        });
      } catch { /* reminder event mirroring must not break polling */ }
    }
    return out;
  };

  /** Evaluate a waiting goal once: wait, claim one bounded wake, or stop without dispatch. */
  const goalBackgroundWakeImpl = async (): Promise<GoalBackgroundWakeOutcome> => {
    const before = await readGoal();
    if (!before || before.state !== 'waiting-background') return { wake: false };
    const waitIds = Array.isArray(before.waitJobIds) ? before.waitJobIds : [];
    const roundId = before.waitRoundId;
    const jobs = await readBackgroundJobs();
    const byId = new Map(jobs.map((job) => [job.jobId, job]));
    const statuses = waitIds.map((jobId) => byId.get(jobId)?.status ?? 'missing');
    const pendingQuestions = waitIds.flatMap((jobId) => {
      const job = byId.get(jobId);
      return job ? pendingBackgroundQuestions(job).map((q) => ({ jobId, seq: q.seq })) : [];
    });
    const pre = decideGoalBackgroundWait({ goal: before, now: Date.now(), statuses, pendingQuestions });
    if (pre.action === 'wait') return { wake: false, wait: true };
    const filesReady = before.files.length > 0
      && goalRemainingFiles(before, goalEvidence(before.cwd, before.files)).length === 0;
    let outcome: GoalBackgroundWakeOutcome = { wake: false };
    let noop = false;
    await harness.commit(async (tx: any) => {
      const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
      // Re-check under the commit: a user pause/clear/new input or another
      // host's wake may already have left the waiting state.
      if (g.state !== 'waiting-background' || g.waitRoundId !== roundId) { noop = true; return; }
      const fresh = decideGoalBackgroundWait({ goal: g, now: Date.now(), statuses, pendingQuestions });
      if (fresh.action === 'wait') { noop = true; return; }
      // Count each waited background child's terminal cost exactly once,
      // whichever way this wait resolves (wake, question wake, or stop).
      recordGoalBackgroundJobs(g, waitIds);
      addTerminalBackgroundCosts(g, byId, waitIds);
      if (fresh.action === 'stop') {
        const now = Date.now();
        g.state = fresh.state;
        g.reason = fresh.reason;
        g.pausedAt = now;
        g.lastStatus = fresh.state;
        g.pendingRoundId = '';
        g.pendingRound = 0;
        g.pendingAt = 0;
        g.waitJobIds = [];
        g.waitRoundId = '';
        g.wokenQuestionKeys = [];
        outcome = { wake: false, text: goalStopNotice(fresh.state, fresh.reason) };
        return;
      }
      if (fresh.question) {
        const key = goalQuestionKey(fresh.question.jobId, fresh.question.seq);
        const woken = Array.isArray(g.wokenQuestionKeys) ? g.wokenQuestionKeys : [];
        if (woken.includes(key)) { noop = true; return; }
        const now = Date.now();
        g.wokenQuestionKeys = [...woken, key];
        g.state = 'running';
        g.reason = 'background-question';
        g.pausedAt = 0;
        g.lastStatus = 'running';
        // Keep the wait set while the parent answers; applyGoalOutcome resumes waiting.
        g.pendingRoundId = `g-${randomUUID().slice(0, 8)}`;
        g.pendingRound = g.round;
        g.pendingAt = now;
        outcome = {
          wake: true,
          question: { ...fresh.question },
          text: `后台子任务 ${fresh.question.jobId} 提问（序号 #${fresh.question.seq}），目标唤醒父会话答复一次（续行 ${g.round}/${g.rounds}）。`,
        };
        return;
      }
      if (filesReady) {
        const now = Date.now();
        g.state = 'files-ready-review';
        g.reason = 'files-changed';
        g.pausedAt = now;
        g.lastStatus = 'files-ready-review';
        g.pendingRoundId = '';
        g.pendingRound = 0;
        g.pendingAt = 0;
        g.waitJobIds = [];
        g.waitRoundId = '';
        g.wokenQuestionKeys = [];
        outcome = { wake: false, text: goalStopNotice('files-ready-review', 'files-changed') };
        return;
      }
      const now = Date.now();
      g.state = 'running';
      g.reason = '';
      g.pausedAt = 0;
      g.lastStatus = 'running';
      g.waitJobIds = [];
      g.waitRoundId = '';
      g.wokenQuestionKeys = [];
      g.pendingRoundId = `g-${randomUUID().slice(0, 8)}`;
      g.pendingRound = g.round;
      g.pendingAt = now;
      outcome = { wake: true, text: `后台委派全部成功，目标自动续行（续行 ${g.round}/${g.rounds}）。` };
    }, BACKGROUND_CONTEXT);
    if (noop) return { wake: false };
    return outcome;
  };

  // Mirror durable background task transitions into this session's event log.
  const unregisterBackgroundReporter = registerBackgroundReporter(o.home, Number(conv.id), (event) => {
    try {
      if (event.kind === 'progress') {
        const input = event.input;
        store.append({
          type: 'task.progress', run_id: input.jobId,
          payload: {
            kind: 'task', background: true, jobId: input.jobId, durable_task_id: event.durableTaskId,
            id: input.itemId, index: input.index, callId: input.callId, phase: 'progress', text: event.text,
            progressCount: event.progressCount,
            parent_session_id: input.parentSessionId, parent_run_id: input.parentRunId,
            task_id: input.itemId, role: input.role || null, model: input.route, thinking: input.thinking,
          },
        });
        return;
      }
      if (event.kind === 'question') {
        const input = event.input;
        const question = event.question;
        store.append({
          type: 'task.notice', run_id: input.parentRunId,
          payload: {
            kind: 'task', background: true, jobId: input.jobId, job_id: input.jobId,
            durable_task_id: event.durableTaskId, parent_session_id: input.parentSessionId,
            parent_run_id: input.parentRunId, call_id: input.callId, task_id: input.itemId,
            index: input.index, phase: 'question', status: 'pending', seq: question.seq,
            question: question.text,
            notice: backgroundQuestionNoticeText(
              { jobId: input.jobId, itemId: input.itemId, role: input.role },
              question,
            ),
          },
        });
        return;
      }
      const input = event.input;
      const result = event.result;
      const terminal = result.status;
      const alreadyFinished = store.readRun(input.jobId).some((e) => e.type === 'run.finished');
      if (!alreadyFinished) {
        const text = result.text?.slice(0, 240);
        store.append({
          type: 'task.progress', run_id: input.jobId,
          payload: {
            kind: 'task', background: true, jobId: input.jobId, durable_task_id: result.durableTaskId,
            id: input.itemId, index: input.index, callId: input.callId, phase: terminal, terminal,
            ...(terminal === 'ok' ? (text ? { text } : {}) : { error: result.error ?? terminal }),
            result_ref: result.resultRef,
            parent_session_id: input.parentSessionId, parent_run_id: input.parentRunId,
            task_id: input.itemId, role: input.role || null, model: input.route, thinking: input.thinking,
            ...(result.cost !== undefined ? { cost: result.cost } : {}),
          },
        });
        store.append({
          type: 'run.finished', run_id: input.jobId,
          payload: {
            via: 'delegate', background: true, status: terminal === 'ok' ? 'ok' : 'failed',
            jobId: input.jobId, job_id: input.jobId, durable_task_id: result.durableTaskId,
            parent_session_id: input.parentSessionId, parent_run_id: input.parentRunId,
            call_id: input.callId, task_id: input.itemId, result_ref: result.resultRef,
            ...(result.error ? { error: result.error } : {}),
            ...(result.cost !== undefined ? { cost: result.cost } : {}),
          },
        });
        // Completion notification is attributed to the parent run and session.
        store.append({
          type: 'task.notice', run_id: input.parentRunId,
          payload: {
            kind: 'task', background: true, jobId: input.jobId, job_id: input.jobId, durable_task_id: result.durableTaskId,
            parent_session_id: input.parentSessionId, parent_run_id: input.parentRunId,
            call_id: input.callId, task_id: input.itemId, index: input.index,
            phase: terminal, terminal, status: terminal, notice: result.notice, result_ref: result.resultRef,
            ...(result.error ? { error: result.error } : {}),
            ...(result.cost !== undefined ? { cost: result.cost } : {}),
          },
        });
      }
    } catch { /* event mirroring must never break task execution */ }
  });

  // Seed announced notices from history before resume, so already terminal
  // jobs do not spam a new process while completions after resume still notify.
  for (const job of await readBackgroundJobs()) {
    if (isTerminalTaskStatus(job.status)) announcedBackground.add(`${job.jobId}:${job.status}`);
  }

  // Install the delegate runtime, then resume: a replayed delegate call
  // must find its runtime on the first scheduler pass, not after this
  // function returns.
  installedDelegate.run = delegateImpl;
  installedDelegate.rt = (callerDelegate?.() as { rt?: DelegateRuntime } | undefined)?.rt;
  installedDelegate.backgroundStatus = backgroundStatusImpl;
  installedDelegate.backgroundCancel = cancelBackgroundDelegateImpl;
  installedDelegate.backgroundReply = backgroundReplyImpl;
  installedDelegate.backgroundGuide = backgroundGuideImpl;
  // Fail-closed recovery (Phase 1 narrowed scope): outstanding limited
  // background jobs cannot be resumed with a per-request guard, so abort
  // them before the scheduler resumes. The abort handler commits a
  // terminal failure and sends nothing; unlimited jobs are unaffected.
  // This pass only sees background task inputs; an interrupted limited
  // foreground child submission is refused at the delegate replay point
  // (runBoundDelegateSlot checks the stored decision and the existing
  // submission status before any wait/resume), not here.
  try {
    const pending: any = await harness.inspect(BACKGROUND_CONTEXT);
    for (const t of pending?.tasks ?? []) {
      const input = t?.record?.input;
      if (input?.decision?.limit) {
        await harness.abortTask(t.record.id as any, BACKGROUND_CONTEXT).catch(() => undefined);
      }
    }
  } catch { /* resume still proceeds; task phases themselves refuse limited work */ }
  harness.resume();

  return {
    id,
    backgroundDelegates: backgroundDelegatesImpl,
    backgroundDelegate: backgroundDelegateImpl,
    cancelBackgroundDelegate: cancelBackgroundDelegateImpl,
    backgroundReply: backgroundReplyImpl,
    backgroundGuide: backgroundGuideImpl,
    backgroundStatus: backgroundStatusImpl,
    backgroundCommand: backgroundCommandImpl,
    backgroundNotices: backgroundNoticesImpl,
    goalStatus: async () => {
      await syncGoalBackgroundCosts();
      await syncGoalRoundCosts();
      const g = await harness.snapshot(GoalDoc as any, id, BACKGROUND_CONTEXT) as GoalDocState | undefined;
      if (!g || g.state === 'none') return { state: 'none', objective: '', files: [], round: 0, rounds: 0, until: 0, remainingMs: 0, costUsd: 0, delegates: 0 };
      return {
        state: g.state, objective: g.objective, files: [...g.files], round: g.round, rounds: g.rounds, until: g.until,
        remainingMs: Math.max(0, g.until - Date.now()), ...(g.pendingRoundId ? { pendingRoundId: g.pendingRoundId } : {}),
        ...(g.reason ? { reason: g.reason } : {}), costUsd: g.costUsd, delegates: g.delegates,
        ...(g.waitJobIds?.length ? { waitJobIds: [...g.waitJobIds] } : {}),
        ...(g.waitRoundId ? { waitRoundId: g.waitRoundId } : {}),
      };
    },
    goalCommand: (args: string) => goalCommandImpl(args),
    goalNextRound: () => goalNextRoundImpl(),
    goalAfterRound: (ticket, outcome) => goalAfterRoundImpl(ticket, outcome),
    goalAbortRound: (ticket, reason) => goalAbortRoundImpl(ticket, reason),
    goalResumePending: () => goalResumePendingImpl(),
    goalBackgroundWake: () => goalBackgroundWakeImpl(),
    goalOnUserInput: () => goalOnUserInputImpl(),
    settings: () => conv.agent(BACKGROUND_CONTEXT),
    async history(limit = 12) {
      return historyFromConversation(conv, limit);
    },
    configure: (change) => conv.configure(change, BACKGROUND_CONTEXT),
    async ask(input: string, opts: AskOptions = {}): Promise<AskResult> {
      // Main-session turns are never counted by a scoped child guard;
      // a routed one-shot run already carries its child scope.
      if (!getRoutingScope() || getRoutingScope() === MAIN_ROUTING_SCOPE) enterMainRoutingScope();
      const run_id = opts.runId ?? `r-${randomUUID().slice(0, 8)}`;
      const correlation_id = `c-${randomUUID().slice(0, 8)}`;
      const events: Event[] = [];
      const emit = (e: { type: Event['type']; node_id?: string; payload: Record<string, unknown> }) =>
        events.push(store.append({ ...e, run_id, correlation_id }));
      // Delegate task progress reaches the live UI and the ask's event list.
      // The persisted event is stripped; the UI gets the full live object.
      taskProgressEmitters.set(run_id, (p) => {
        emit({ type: 'task.progress', payload: persistedTaskProgress(p) as any });
        opts.onProgress?.(p);
      });

      // Backfill any crashed run of this session before this turn starts
      // (this run's own event file does not exist yet, so it is never its
      // own candidate). A backfill failure never breaks the new turn.
      await backfillCrashedRuns().catch(() => {});

      // Cancellation is wired before recall so Ctrl-C during recall cannot submit a new turn.
      let aborted = false;
      let timedOut = false;
      const turnAbort = new AbortController();
      currentAbort = turnAbort.signal;
      const onAbort = () => { aborted = true; turnAbort.abort(); void conv.abort(BACKGROUND_CONTEXT).catch(() => {}); };
      // Session default matches the CLI per-turn default (10 minutes);
      // callers that pass timeoutMs (including goal rounds) override it.
      const timeoutMs = opts.timeoutMs ?? 600_000;
      const timer = setTimeout(() => {
        timedOut = true;
        // Carry the timer reason so delegated children report timeout, not user cancellation.
        turnAbort.abort(PARENT_TIMEOUT_REASON);
        void conv.abort(BACKGROUND_CONTEXT).catch(() => {});
      }, timeoutMs);
      if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      currentRunId = run_id;
      const usageBefore = await conversationUsage(harness, conv.id);
      // Recall is bounded by the same turn signal as the model call: Ctrl-C
      // and the turn timer both abort turnAbort, the provider receives it to
      // cancel its underlying work, and the race below ends the wait even if
      // a provider ignores the signal. A late recall result is discarded, so
      // nothing is submitted for this turn.
      let recall: Awaited<ReturnType<MemoryProvider['recall']>> | null = null;
      if (opts.memory && !turnAbort.signal.aborted) {
        const pending = opts.memory.recall(input, BUDGET.maxEntries, undefined, turnAbort.signal);
        const safe = pending.catch((e) => {
          // An abort-driven rejection is the turn ending, not a recall error.
          if (turnAbort.signal.aborted) return null;
          throw e;
        });
        recall = await Promise.race([
          safe,
          new Promise<null>((resolve) => {
            if (turnAbort.signal.aborted) resolve(null);
            else turnAbort.signal.addEventListener('abort', () => resolve(null), { once: true });
          }),
        ]);
      }
      const prefix = recall ? renderRecall(recall) : '';
      const { model = o.model, thinkingLevel } = await conv.agent(BACKGROUND_CONTEXT);
      // Cancelled or timed out before submission: do not send the prompt or leave an answer.
      if (aborted || timedOut) {
        const status: AskResult['status'] = timedOut ? 'timeout' : 'aborted';
        emit({
          type: 'run.started',
          payload: {
            via: 'session', session: id, driver: 'myos-harness', cwd: o.cwd,
            model: `${model.provider}/${model.modelId}`, thinking_level: thinkingLevel, extensions: extensionNames,
            context_file: ctxFile?.path,
            trust: { granted: trust.granted, source: trust.source, has_protected: trust.hasProtected },
            external_extensions: external, external_extension_errors: externalErrors,
            state_file: state ? { path: state.path, lines: state.lines, over_limit: state.overLimit } : null,
            memory: recall
              ? { on: true, provider: opts.memory?.name, entries: recall.entries.length, chars: recall.chars, truncated: recall.truncated, uris: recall.entries.map((e) => e.uri) }
              : { on: false },
          },
        });
        emit({ type: 'node.failed', node_id: 'turn-1', payload: { reason: timedOut ? 'timeout' : 'aborted_by_user', ...(timedOut ? { timeout_ms: timeoutMs } : {}) } });
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        const total = await conversationUsage(harness, conv.id);
        const usage = total && {
          input: total.input - (usageBefore?.input ?? 0),
          output: total.output - (usageBefore?.output ?? 0),
          cacheRead: total.cacheRead - (usageBefore?.cacheRead ?? 0),
          cacheWrite: total.cacheWrite - (usageBefore?.cacheWrite ?? 0),
          totalTokens: total.totalTokens - (usageBefore?.totalTokens ?? 0),
          cost: deltaCost(total, usageBefore),
        };
        emit({ type: 'run.finished', payload: { status, driver: 'myos-harness', usage: usage ?? null } });
        currentRunId = undefined;
        currentAbort = undefined;
        delegateUsed.delete(run_id);
        taskProgressEmitters.delete(run_id);
        // This path never submitted, but the trace is still real: export it.
        scheduleExport(events);
        return { run_id, status, answer: '', error: timedOut ? `timeout（${timeoutMs}ms）` : 'aborted_by_user', events, usage };
      }

      emit({
        type: 'run.started',
        payload: {
          via: 'session', session: id, driver: 'myos-harness', cwd: o.cwd,
          model: `${model.provider}/${model.modelId}`, thinking_level: thinkingLevel, extensions: extensionNames,
          context_file: ctxFile?.path,
      trust: { granted: trust.granted, source: trust.source, has_protected: trust.hasProtected },
      external_extensions: external, external_extension_errors: externalErrors,
          state_file: state ? { path: state.path, lines: state.lines, over_limit: state.overLimit } : null,
          memory: recall
            ? { on: true, provider: opts.memory?.name, entries: recall.entries.length, chars: recall.chars, truncated: recall.truncated, uris: recall.entries.map((e) => e.uri) }
            : { on: false },
        },
      });
      emit({
        type: 'judgment.recorded',
        payload: {
          kind: 'task_input',
          // Previews (`myos ls`, /resume picker) read this field: for /init
          // it must be the command the user typed, not the expanded prompt.
          text: (opts.displayText ?? input).slice(0, 2000),
          ...(opts.files?.length ? { files: opts.files } : {}),
          ...(opts.images?.length ? { images: opts.images.map((i) => ({ path: i.path, mimeType: i.mimeType })) } : {}),
        },
      });
      emit({ type: 'node.started', node_id: 'turn-1', payload: { step: 1 } });

      // Watch and transcript rescan both report tool calls and results:
      // dedupe by call id so one call is one event and one UI line, not
      // two. The map remembers the reported arguments and purpose so a
      // later rescan can still fill gaps the watch left behind.
      const seenToolCalls = new Map<string, { args?: string; purpose?: string; progress?: string; progressCovered?: boolean }>();
      // Calls without a call id are deduped across the entry watch
      // and the final rescan by their stable source position (see
      // toolSourceKey), never by tool name alone.
      const seenSourceKeys = new Map<string, { args?: string; purpose?: string; progress?: string; progressCovered?: boolean }>();
      const seenToolResults = new Set<string>();
      // Results without a call id can only be matched to rescan copies by
      // content and count; the fallback rescan must not duplicate them.
      const anonToolResults = new Map<string, number>();
      const toolResultKey = (name: string, text: string, isError: boolean) => `${name}\u0000${isError ? '1' : '0'}\u0000${text}`;
      // Goal evidence for this round: when the goal has no explicit file list,
      // remember pre-write hashes of files touched by successful write/edit
      // calls so a later round can tell real changes from claims.
      const goalAtStart = opts.goalRoundId
        ? await harness.snapshot(GoalDoc as any, id, BACKGROUND_CONTEXT).catch(() => undefined) as GoalDocState | undefined
        : undefined;
      const goalTouch = opts.goalRoundId
        ? { baseline: new Map<string, string | null>(), paths: new Map<string, string>(), successful: new Set<string>() }
        : undefined;
      const noteGoalToolCall = (name: string, argsRaw: unknown, callId?: string) => {
        if (!goalTouch || !goalAtStart || goalAtStart.files.length) return;
        if (name !== 'write' && name !== 'edit') return;
        const path = goalToolPath(argsRaw);
        if (!path) return;
        if (!goalTouch.baseline.has(path) && goalTouch.baseline.size < 48) goalTouch.baseline.set(path, goalFileHash(goalAtStart.cwd, path));
        if (callId) goalTouch.paths.set(callId, path);
      };
      const noteGoalToolResult = (name: string, isError: boolean, callId?: string) => {
        if (!goalTouch || isError) return;
        if (name !== 'write' && name !== 'edit') return;
        const path = callId ? goalTouch.paths.get(callId) : undefined;
        if (path && goalTouch.baseline.has(path)) goalTouch.successful.add(path);
      };
      const emitToolResult = (name: string, text: string, isError: boolean, callId?: string, blocks?: string[]) => {
        noteGoalToolResult(name, isError, callId);
        const bytes = Buffer.byteLength(text);
        const inline = bytes <= 2000;
        const blob = inline ? undefined : store.blob(text);
        emit({
          type: 'tool.result',
          payload: {
            name,
            call_id: callId ?? null,
            is_error: isError,
            bytes,
            blocks: blocks ?? (text ? ['text'] : []),
            ...(inline ? { text } : { blob: blob!.hash, truncated: true }),
          },
        });
        opts.onProgress?.({ kind: 'toolResult', name, text, isError, ...(callId ? { callId } : {}), ...(blocks ? { blocks } : {}) });
      };
      const onProgress = (p: Progress) => {
        // An auto-compaction replaces the context: pre-compaction usage no longer describes it.
        if (p.kind === 'compacted') lastUsage = undefined;
        if (p.kind === 'compacted') emit({ type: 'context.compacted', payload: { trigger: p.trigger, blocking: p.blocking, attempt: p.attempt } });
        if (p.kind === 'tool') {
          // The throttled live partial can lose a fast tool round's public
          // sentence before its tool slot appears. afterResponse binds the
          // committed sentence to this call id before that slot is created,
          // so the complete response's judgment is authoritative for
          // calls with an id, including "no compliant purpose": it wins
          // over the live partial's purpose, which may still be an
          // earlier round's stale fragment or a sentence that later grew
          // past the length limit. Only a call the watch reported without
          // an id keeps the watch's own purpose (see effectiveToolPurpose).
          const boundPurpose = p.callId ? purposeBindings.get(purposeBindingKey(conv.id, p.callId)) : undefined;
          const q = { ...p, purpose: effectiveToolPurpose(p.callId, p.purpose, boundPurpose) };
          if (q.callId) {
            if (seenToolCalls.has(q.callId)) return;
            // progressCovered says the live text already showed the
            // complete sentence, even though progress itself is empty:
            // the rescan below must not treat that as a gap to fill.
            seenToolCalls.set(q.callId, { args: q.args, purpose: q.purpose, progress: q.progress, progressCovered: q.progressCovered });
          } else if (q.sourceKey) {
            if (seenSourceKeys.has(q.sourceKey)) return;
            seenSourceKeys.set(q.sourceKey, { args: q.args, purpose: q.purpose, progress: q.progress, progressCovered: q.progressCovered });
          }
          // sourceKey is internal dedupe plumbing: never in the event
          // log and never forwarded to the UI.
          const stripped: Record<string, unknown> = { ...(q as Record<string, unknown>) };
          delete stripped.sourceKey;
          const forward = stripped as unknown as typeof q;
          noteGoalToolCall(q.name, q.args, q.callId);
          emit({ type: 'tool.called', payload: { name: q.name, ...(q.args ? { args: q.args } : {}), ...(q.purpose ? { purpose: q.purpose } : {}), ...(q.taskCount !== undefined ? { task_count: q.taskCount, task_ids: q.taskIds, task_fingerprints: q.taskFingerprints } : {}), call_id: q.callId ?? null, source: 'watch' } });
          opts.onProgress?.(forward);
          return;
        }
        if (p.kind === 'toolArgs') {
          // A late argument fill from the watch or rescan updates the same
          // call; the event log still records the call once.
          if (p.callId) {
            const seen = seenToolCalls.get(p.callId) ?? {};
            const boundPurpose = purposeBindings.get(purposeBindingKey(conv.id, p.callId));
            const q = { ...p, purpose: effectiveToolPurpose(p.callId, p.purpose, boundPurpose) };
            seenToolCalls.set(p.callId, {
              args: seen.args ?? q.args,
              purpose: seen.purpose ?? q.purpose,
              progress: seen.progress ?? q.progress,
              progressCovered: seen.progressCovered,
            });
            noteGoalToolCall(p.name, q.args, p.callId);
            // sourceKey is internal dedupe plumbing: never forwarded to the UI.
            const stripped: Record<string, unknown> = { ...(q as Record<string, unknown>) };
            delete stripped.sourceKey;
            opts.onProgress?.(stripped as unknown as typeof q);
          } else if (p.sourceKey) {
            // A fill for an already-reported anonymous call carries no
            // identity the UI can match: it updates the internal
            // record only. Forwarding it would create a second UI call
            // for the same call.
            const key = p.sourceKey;
            const seen = seenSourceKeys.get(key) ?? {};
            seenSourceKeys.set(key, {
              args: seen.args ?? p.args,
              purpose: seen.purpose ?? p.purpose,
              progress: seen.progress ?? p.progress,
              progressCovered: seen.progressCovered,
            });
          } else {
            opts.onProgress?.(p);
          }
          return;
        }
        if (p.kind === 'toolResult') {
          if (p.callId) {
            if (seenToolResults.has(p.callId)) return;
            seenToolResults.add(p.callId);
          } else {
            const key = toolResultKey(p.name, p.text, p.isError);
            anonToolResults.set(key, (anonToolResults.get(key) ?? 0) + 1);
          }
          emitToolResult(p.name, p.text, p.isError, p.callId, p.blocks);
          return;
        }
        opts.onProgress?.(p);
      };
      // The watch is always attached: tool calls are observability, with or without a progress callback
      const stopWatch = await watchProgress(conv, BACKGROUND_CONTEXT, onProgress, (callId) => progressBindings.get(purposeBindingKey(conv.id, callId)));

      // Newest entry before this turn: scanning stops there, so the previous turn's tools stay out.
      // Three states, never conflated: empty (positively no entries yet, so
      // every entry this turn belongs to it), after:<id> (the boundary), and
      // unknown (the read failed or carried no id). Unknown must not fall
      // back to collecting everything: that re-attributes old turns' tools
      // to this run. Unknown stops attribution at rescan time and records
      // the missing evidence instead.
      type Boundary = { kind: 'empty' } | { kind: 'after'; id: string } | { kind: 'unknown'; reason: string };
      let boundary: Boundary = { kind: 'unknown', reason: 'boundary not read' };
      try {
        const before: any = await conv.entries({ order: 'descending' } as any, 1, undefined, BACKGROUND_CONTEXT);
        const first = (before?.items ?? before?.entries ?? [])[0];
        boundary = !first ? { kind: 'empty' }
          : first.id ? { kind: 'after', id: String(first.id) }
            : { kind: 'unknown', reason: 'boundary entry has no id' };
      } catch (e) {
        boundary = { kind: 'unknown', reason: sanitizeReportError(e) };
      }
      const sinceId = boundary.kind === 'after' ? boundary.id : undefined;

      // Final pre-admission re-check: Ctrl-C or a turn timeout arriving while the
      // watch attached or the history boundary was read (and any host hook)
      // invalidates this dispatch before a submission can be admitted.
      if (opts.onBeforeSubmit) await opts.onBeforeSubmit();
      if (aborted || timedOut) {
        const status: AskResult['status'] = timedOut ? 'timeout' : 'aborted';
        emit({ type: 'node.failed', node_id: 'turn-1', payload: { reason: timedOut ? 'timeout' : 'aborted_by_user', ...(timedOut ? { timeout_ms: timeoutMs } : {}) } });
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        if (stopWatch) await stopWatch();
        const total = await conversationUsage(harness, conv.id);
        const usage = total && {
          input: total.input - (usageBefore?.input ?? 0),
          output: total.output - (usageBefore?.output ?? 0),
          cacheRead: total.cacheRead - (usageBefore?.cacheRead ?? 0),
          cacheWrite: total.cacheWrite - (usageBefore?.cacheWrite ?? 0),
          totalTokens: total.totalTokens - (usageBefore?.totalTokens ?? 0),
          cost: deltaCost(total, usageBefore),
        };
        emit({ type: 'run.finished', payload: { status, driver: 'myos-harness', usage: usage ?? null } });
        currentRunId = undefined;
        currentAbort = undefined;
        delegateUsed.delete(run_id);
        taskProgressEmitters.delete(run_id);
        // Cancelled before dispatch: same trace as the pre-submit path.
        scheduleExport(events);
        return { run_id, status, answer: '', error: timedOut ? `timeout（${timeoutMs}ms）` : 'aborted_by_user', events, usage };
      }

      let status: AskResult['status'] = 'ok';
      let answer = '';
      let failureDetail: string | undefined;
      try {
        // entry.data is what the transcript shows: the user's own words, while the model message keeps the recall prefix
        // With images, content must be a block array (pi-ai's UserMessage.content accepts string or blocks)
        const content = opts.images?.length
          ? [
              ...(prefix + input ? [{ type: 'text' as const, text: prefix + input }] : []),
              ...opts.images.map((im) => ({ type: 'image' as const, data: im.data, mimeType: im.mimeType })),
            ]
          : prefix + input;
        const sub = await conv.submit({
          type: 'input',
          // Stable durable binding for this MYOS run: the admission commit
          // persists requestId=<run_id> before any model request, so after
          // a crash the original run can be found in durable storage by
          // that id alone (see backfillCrashedRuns), without guessing from
          // prompt text. Fresh per turn, so dedup never merges two turns;
          // goal rounds pass their persisted unique round id here.
          requestId: run_id,
          content,
          entry: { kind: 'myos.user', data: { text: opts.displayText ?? input } },
        } as any, BACKGROUND_CONTEXT);
        // Count the goal round only after its submission was admitted, so a
        // cancellation in the boundary window (zero requests) stays free while
        // cross-process budgets still see every dispatched round.
        if (opts.goalRoundId) {
          await harness.commit(async (tx: any) => {
            const g = await tx.doc(GoalDoc, id, null) as GoalDocState;
            if (g.state === 'running' && g.pendingRoundId === opts.goalRoundId) {
              markGoalRoundDispatched(g, opts.goalRoundId);
            }
          }, BACKGROUND_CONTEXT);
        }
        // A cancellation landing between the pre-check and admission still
        // withdraws the placed input before it can complete or write an answer.
        if (aborted || timedOut) await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
        const settled = (await sub.wait(BACKGROUND_CONTEXT)) as any;
        if (timedOut) {
          status = 'timeout';
          emit({ type: 'node.failed', node_id: 'turn-1', payload: { reason: 'timeout', timeout_ms: timeoutMs } });
        } else if (aborted) {
          status = 'aborted';
          emit({ type: 'node.failed', node_id: 'turn-1', payload: { reason: 'aborted_by_user' } });
        } else if (settled?.status !== 'done') {
          status = 'failed';
          // Whitelisted + redacted before it reaches events or the terminal;
          // a 403 region rejection keeps its actionable manual-switch hint.
          failureDetail = sanitizeFailureDetail(settled?.detail, settled?.reason ?? settled?.status);
          emit({ type: 'node.failed', node_id: 'turn-1', payload: { reason: settled?.reason ?? settled?.status ?? 'unknown', detail: failureDetail ?? null } });
        } else {
          const entry: any = await conv.commit((tx: any) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
          const msgs: any[] = entry?.model ?? [];
          const last = msgs[msgs.length - 1] ?? {};
          // Tools used this turn, taken from toolCall blocks in the assistant message
          const toolsUsed = (Array.isArray(last.content) ? last.content : [])
            .filter((b: any) => b?.type === 'toolCall')
            .map((b: any) => String(b.name ?? ''));
          // The committed answer is display text: purpose lines are tool
          // progress, never the answer, so strip them here once. Streaming,
          // history and /copy already strip them; without this the final
          // text path re-rendered a purpose line the stream had filtered.
          // The remaining text passes through unchanged.
          answer = stripPurposeLines(textOf(last.content));
          // Record this response's usage even when its text is empty: the
          // context still grew by that request. Aborted/error and
          // zero-token responses never describe the live context, so they
          // stay out (the same predicate reopen recovery uses).
          if (isUsableContextUsage(last.usage, last.stopReason)) lastUsage = last.usage;
          if (!answer.trim()) {
            status = 'failed';
            emit({ type: 'node.failed', node_id: 'turn-1', payload: { reason: 'empty_answer', stop_reason: last.stopReason } });
          } else {
            // Cost: catalog prices times this response's usage (pi-ai's calculateCost)
            const active = last.provider && last.model
              ? o.models.getModel(last.provider, last.model)
              : undefined;
            const cost = active && last.usage ? calculateCost(active, last.usage) : undefined;
            emit({
              type: 'node.succeeded',
              node_id: 'turn-1',
              payload: {
                cost: cost ? { total: cost.total, from_provider: cost.totalFromProvider ?? false } : null,
                // Full text: inline when short, blob beyond it (a silent 2000-char cut made replay lossy)
                ...(Buffer.byteLength(answer) <= 4000
                  ? { output: answer }
                  : { output: answer.slice(0, 2000), output_blob: store.blob(answer).hash, output_bytes: Buffer.byteLength(answer) }),
                model: `${last.provider ?? ''}/${last.model ?? ''}`,
                stop_reason: last.stopReason,
                usage: last.usage ?? null,
                tools: toolsUsed,
              },
            });
          }
          void EmptyAnswer;
        }
      } catch (e) {
        if (!(e instanceof EmptyAnswer)) {
          status = 'failed';
          failureDetail = sanitizeFailureDetail((e as Error).message);
          emit({ type: 'node.failed', node_id: 'turn-1', payload: { error: failureDetail ?? 'unknown' } });
        }
      }

      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (stopWatch) await stopWatch();

      // Tool calls: the watch only sees "tool rounds in flight"; fast tools (grep/find/ls) finish between commits.
      // A transcript scan fills the gap, reading toolCalls from entries added this turn so the record always exists.
      // When the boundary is unknown, the rescan read failed, or the boundary
      // is not in the scanned entries, attribution stops and the missing
      // evidence is recorded on this run: collecting everything instead
      // would attribute previous turns' tools to this run.
      const missingEvidence = (kind: string, extra: Record<string, unknown> = {}) => {
        emit({ type: 'observation.captured', payload: { kind, ...extra } });
      };
      if (boundary.kind === 'unknown') {
        missingEvidence('transcript_boundary_unknown', { error: boundary.reason });
      } else {
        let items: any[] | undefined;
        try {
          items = await entriesSince(conv, sinceId);
        } catch (e) {
          missingEvidence('transcript_read_failed', { error: sanitizeReportError(e) });
        }
        if (items && sinceId && !items.some((it) => String(it?.id) === String(sinceId))) {
          missingEvidence('transcript_boundary_missing', { since_id: sinceId });
          items = undefined;
        }
        // One ordered pass: calls and results stay paired by call id, which the watch alone cannot do.
        // Results are inline up to 2000 bytes and a blob beyond it, so the stream stays replayable.
        for (const ev of items ? toolEventsFrom(items, sinceId) : []) {
          if (ev.kind === 'call') {
            // Already reported live by the watch: no second event or UI
            // line; a rescan report still fills arguments/purpose/progress
            // gaps the live path may have left on the same call.
            if (ev.callId && seenToolCalls.has(ev.callId)) {
              const seen = seenToolCalls.get(ev.callId)!;
              // Progress already shown live (binding) is never repeated by
              // the rescan; only a gap the live path left behind is filled.
              // A covered call counts as shown even with no progress text of
              // its own, so a fully streamed sentence is not backfilled.
              const fillProgress = ev.progress && !seen.progress && !seen.progressCovered ? ev.progress : undefined;
              if ((!seen.args && ev.args) || (!seen.purpose && ev.purpose) || fillProgress) {
                seenToolCalls.set(ev.callId, { args: seen.args ?? ev.args, purpose: seen.purpose ?? ev.purpose, progress: seen.progress ?? fillProgress, progressCovered: seen.progressCovered });
                opts.onProgress?.({ kind: 'toolArgs', name: ev.name, args: ev.args, callId: ev.callId, ...(ev.purpose ? { purpose: ev.purpose } : {}), ...(fillProgress ? { progress: fillProgress } : {}) });
              }
              continue;
            }
            // Already reported live by the watch as an anonymous call:
            // no second event or UI line. Unlike id'd calls there is no
            // gap to fill here either: the entry already supplied the
            // arguments live, and an id-less call keeps the watch's own
            // purpose (see effectiveToolPurpose).
            if (!ev.callId && ev.sourceKey && seenSourceKeys.has(ev.sourceKey)) continue;
            if (ev.callId) seenToolCalls.set(ev.callId, { args: ev.args, purpose: ev.purpose, progress: ev.progress });
            if (!ev.callId && ev.sourceKey) seenSourceKeys.set(ev.sourceKey, { args: ev.args, purpose: ev.purpose, progress: ev.progress });
            noteGoalToolCall(ev.name, ev.args, ev.callId);
            emit({ type: 'tool.called', payload: { name: ev.name, args: ev.args, ...(ev.purpose ? { purpose: ev.purpose } : {}), ...(ev.taskCount !== undefined ? { task_count: ev.taskCount, task_ids: ev.taskIds, task_fingerprints: ev.taskFingerprints } : {}), call_id: ev.callId ?? null, source: 'transcript' } });
            opts.onProgress?.({ kind: 'tool', name: ev.name, args: ev.args, callId: ev.callId, ...(ev.purpose ? { purpose: ev.purpose } : {}), ...(ev.progress ? { progress: ev.progress } : {}) });
            continue;
          }
          // Live watch results already settled these calls; the rescan is
          // only a fallback for whatever the watch missed.
          if (ev.callId) {
            if (seenToolResults.has(ev.callId)) continue;
            seenToolResults.add(ev.callId);
          } else {
            const key = toolResultKey(ev.name, ev.text, ev.isError);
            const pendingAnon = anonToolResults.get(key) ?? 0;
            if (pendingAnon > 0) {
              anonToolResults.set(key, pendingAnon - 1);
              continue;
            }
          }
          emitToolResult(ev.name, ev.text, ev.isError, ev.callId, ev.blocks);
        }
      }

      if (opts.goalRoundId && goalTouch) {
        goalRoundEvidence.set(opts.goalRoundId, {
          baseline: Object.fromEntries(goalTouch.baseline), successful: [...goalTouch.successful],
        });
      }

      const total = await conversationUsage(harness, conv.id);
      const usage = total && {
        input: total.input - (usageBefore?.input ?? 0),
        output: total.output - (usageBefore?.output ?? 0),
        cacheRead: total.cacheRead - (usageBefore?.cacheRead ?? 0),
        cacheWrite: total.cacheWrite - (usageBefore?.cacheWrite ?? 0),
        totalTokens: total.totalTokens - (usageBefore?.totalTokens ?? 0),
        cost: deltaCost(total, usageBefore),
      };
      emit({ type: 'run.finished', payload: { status, driver: 'myos-harness', usage: usage ?? null } });
      currentRunId = undefined;
      currentAbort = undefined;
      delegateUsed.delete(run_id);
      taskProgressEmitters.delete(run_id);

      scheduleExport(events);

      return { run_id, status, answer, error: failureDetail?.slice(0, 300), events, usage };
    },

    async sideQuestion(question: string, opts: { signal?: AbortSignal } = {}) {
      const { model } = await conv.agent(BACKGROUND_CONTEXT);
      if (!model) throw new Error('没有可用模型');
      const active = o.models.getModel(model.provider, model.modelId);
      if (!active) throw new Error(`模型不可用：${model.provider}/${model.modelId}`);
      const view: any = await conv.context(BACKGROUND_CONTEXT);
      const messages = [...(view?.messages ?? []), { role: 'user' as const, content: question }];
      // Direct model call, no durable submit: the answer returns to the caller and is never stored
      const msg = await routingModels(o.models).completeSimple(active, { messages } as any, opts.signal ? { signal: opts.signal } as any : undefined);
      return textOf(msg?.content).trim();
    },

    async forkAt(entryId?: string) {
      const page: any = await conv.entries({ order: 'ascending' } as any, 200, undefined, BACKGROUND_CONTEXT);
      const items: any[] = page?.items ?? page?.entries ?? [];
      const userEntries = items.filter((it: any) => (it.model ?? []).some((m: any) => m?.role === 'user'));
      // Without an entry id the last user message is used, branching from there
      const at = entryId ?? userEntries[userEntries.length - 1]?.id;
      if (!at) throw new Error('这个会话还没有可分叉的消息');
      const forked = await conv.fork(at, { ownership: 'independent' } as any, BACKGROUND_CONTEXT);
      const newId = newSessionId();
      recordSession(o.home, { id: newId, convId: Number(forked.id), parent: id });
      return newId;
    },

    delegate: delegateImpl,

    async compact(instructions?: string) {
      const taskId = await conv.compact(instructions, BACKGROUND_CONTEXT);
      // Wait for the task: the outcome (not the newest entry in the table) says what happened.
      const settled: any = await harness.waitForTask(taskId, BACKGROUND_CONTEXT).catch(() => undefined);
      const outcome = settled?.state?.outcome;
      const finish = (status: CompactStatus, summaryChars = 0, error?: string) => {
        // A landed summary replaces the context: the previous response's
        // usage describes the pre-compaction context and must not be shown.
        if (status === 'compacted') lastUsage = undefined;
        if (status !== 'noop') {
          store.append({
            type: 'context.compacted',
            run_id: `r-${randomUUID().slice(0, 8)}`,
            payload: { trigger: 'manual', instructions: instructions ?? null, status, summary_chars: summaryChars, ...(error ? { error } : {}) },
          });
        }
        return { status, summaryChars, ...(error ? { error } : {}) };
      };
      if (outcome?.status !== 'completed') {
        return finish('failed', 0, sanitizeFailureDetail(outcome?.error?.message ?? outcome?.status ?? 'unknown') ?? 'unknown');
      }
      // CompactionResult names what it wrote: an entry id, or a submission that still has to land.
      const result = outcome.result ?? {};
      let entryId: any = result.entryId;
      if (!entryId && result.submissionId) {
        const sub = await harness.submission(result.submissionId, BACKGROUND_CONTEXT);
        const placed: any = await sub?.wait(BACKGROUND_CONTEXT).catch(() => undefined);
        entryId = placed?.entry;
      }
      if (!entryId) return finish('noop'); // nothing to summarize: a no-op, not a success
      const comp = await findEntry(conv, entryId);
      if (!comp) return finish('failed', 0, '压缩条目没有出现在转写里');
      // The summary is durable's wrapper around our text: measure our text, not the wrapper.
      const wrapped = (comp.model ?? []).map((m: any) => textOf(m?.content)).join('');
      const summary = wrapped.replace(/^[\s\S]*?<summary>\n?/, '').replace(/\n?<\/summary>[\s\S]*$/, '');
      return finish('compacted', summary.length);
    },

    async lastAnswer() {
      const page: any = await conv.entries({ order: 'descending' } as any, 20, undefined, BACKGROUND_CONTEXT);
      const items: any[] = page?.items ?? page?.entries ?? [];
      for (const it of items) {
        for (const m of (it?.model ?? [])) {
          if (m?.role !== 'assistant') continue;
          const text = textOf(m.content).trim();
          // A purpose-only message is tool progress, never the answer
          if (text && stripPurposeLines(text).trim()) return stripPurposeLines(text).trim();
        }
      }
      return undefined;
    },

    async stats(): Promise<SessionStats> {
      const { model } = await conv.agent(BACKGROUND_CONTEXT);
      const active = model ? o.models.getModel(model.provider, model.modelId) : undefined;
      const sum = (await conversationUsage(harness, conv.id)) as any;
      let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
      for (const u of [sum].filter(Boolean) as any[]) {
        input += u?.input ?? 0; output += u?.output ?? 0;
        cacheRead += u?.cacheRead ?? 0; cacheWrite += u?.cacheWrite ?? 0;
      }
      // The cost harness records depends on prices carried by the model;
      cost = sum?.cost?.total ?? 0;
      return {
        input, output, cacheRead, cacheWrite, cost,
        contextTokens: lastUsage ? contextTokensFromUsage(lastUsage) : null,
        contextWindow: active?.contextWindow ?? 0,
        autoCompact: true,
      };
    },

    async close() {
      await Promise.all([...pendingExports]).catch(() => {});
      unregisterBackgroundReporter();
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}
