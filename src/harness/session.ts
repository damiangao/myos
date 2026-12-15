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
import { stripPurposeLines, watchProgress, type Progress } from './stream.ts';
import { toolEventsFrom } from './transcript.ts';
import { MAX_DELEGATES_PER_RUN, runDelegate, reserveDelegateSlots, runBoundDelegateSlot, delegateRunIdFor, delegateAbortForParent, delegateEventPayload, conversationUsage, type DelegateOutcome, type DelegateRequest, type DelegateRuntime, type DelegateToolApi } from './delegate.ts';
import { loadContext, renderContext } from './workspace.ts';
import { readState, renderState } from './state.ts';
import { BUDGET, renderRecall, type MemoryProvider } from './memory.ts';
import { bumpSession, currentSession, findSession, findSessionByConvId, legacyDbPath, listSessions, newSessionId, readDelegates, recordDelegate, recordSession, storeDbPath, taskInputPreview } from './home.ts';
import { resolveTrust, type TrustDecision } from './trust.ts';
import { configFromEnv, exportTraces } from '../telemetry/otlp.ts';

export interface OpenSessionOptions {
  home: string;
  cwd: string;
  model: { provider: string; modelId: string };
  models: Models;
  thinkingLevel?: ModelThinkingLevel;
  instructions?: string;
  policy?: HarnessPolicy;
  compaction?: { reserveTokens?: number; keepRecentTokens?: number; backgroundTokens?: number; enabled?: boolean };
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
  const lines: string[] = ['会话库里发现未完成的任务，未确认前不会续跑：'];
  for (const t of report.tasks) {
    lines.push(`  任务 #${t.id} ${t.kind} 会话=${t.sessionId ?? `未知(conv ${t.conversationId})`} 状态=${t.status}/${t.stateKind}${t.blockedReason ? ` 阻塞=${t.blockedReason}` : ''}${t.owner !== undefined ? ` 父任务=${t.owner}` : ''}`);
  }
  for (const s of report.submissions) {
    lines.push(`  提交 #${s.id} ${s.type}/${s.status} 会话=${s.sessionId ?? `未知(conv ${s.conversationId})`}`);
  }
  if (report.affectedSessionIds.length) lines.push(`  受影响会话：${report.affectedSessionIds.join(', ')}`);
  if (report.unknownConversationIds.length) lines.push(`  无法归属的会话：${report.unknownConversationIds.join(', ')}`);
  if (report.checkError) lines.push(`  检查失败：${report.checkError}`);
  return lines.join('\n');
}

/**
 * Fingerprint of an unfinished set: any task/submission change alters it.
 * Session attribution is part of it, so rebinding or losing a sessions.json
 * / delegates.json mapping during confirmation changes the fingerprint
 * even when task/submission ids and statuses are unchanged.
 */
export function recoveryFingerprint(tasks: UnfinishedTaskInfo[], submissions: UnfinishedSubmissionInfo[]): string {
  const t = [...tasks].sort((a, b) => a.id - b.id).map((x) => [x.id, x.kind, x.conversationId, x.sessionId ?? '', x.status, x.stateKind, x.blockedReason ?? '', x.owner ?? '']);
  const s = [...submissions].sort((a, b) => a.id - b.id).map((x) => [x.id, x.conversationId, x.sessionId ?? '', x.type, x.status]);
  return JSON.stringify({ t, s });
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
  /** Context actually used by the last request (input + cacheRead + output) */
  contextTokens: number;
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

function harnessOptions(o: OpenSessionOptions, deps: HarnessDeps, readOnly: boolean, onReport?: (report: any) => void) {
  return {
    models: o.models,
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
    dbPath: deps.dbPath, targetSessionId, tasks: [], submissions: [],
    affectedSessionIds: [], unknownConversationIds: [], fingerprint: recoveryFingerprint([], []),
  };
  let raw: any;
  try {
    const ro = await Harness.open(await openNodeSqliteStorage(deps.dbPath), harnessOptions(o, deps, true), BACKGROUND_CONTEXT);
    try {
      raw = await ro.inspect(BACKGROUND_CONTEXT);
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
  const unknownConversationIds = [...new Set([
    ...tasks.filter((t) => !t.sessionId).map((t) => t.conversationId),
    ...submissions.filter((s) => !s.sessionId).map((s) => s.conversationId),
  ])].sort((a, b) => a - b);
  const affectedSessionIds = [...new Set([...tasks, ...submissions].map((x) => x.sessionId).filter((x): x is string => Boolean(x)))].sort();
  return {
    ...base, tasks, submissions, affectedSessionIds, unknownConversationIds,
    fingerprint: recoveryFingerprint(tasks, submissions),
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
      dbPath: deps.dbPath, targetSessionId, tasks: [], submissions: [],
      affectedSessionIds: [], unknownConversationIds: [], fingerprint: recoveryFingerprint([], []),
    };
  }
  return readOnlyReport(o, deps, targetSessionId);
}

export async function openSession(o: OpenSessionOptions): Promise<HarnessSession> {
  const store = new EventStore(o.home);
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
  const installedDelegate: { run?: (requests: DelegateRequest[], rt: DelegateRuntime, context: any, toolApi?: DelegateToolApi) => Promise<DelegateOutcome[]>; rt?: DelegateRuntime } = {};
  const callerDelegate = o.policy?.delegate;
  const wrappedOptions: OpenSessionOptions = callerDelegate
    ? {
        ...o,
        policy: {
          ...o.policy,
          delegate: () => {
            const original = callerDelegate() as { run: any; rt: DelegateRuntime } | undefined;
            if (installedDelegate.run) return { run: installedDelegate.run, rt: original?.rt ?? installedDelegate.rt };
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
    if (report.tasks.length || report.submissions.length) {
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
          for (const s of recheck.submissions) await harness.abortSubmission(s.id as any, BACKGROUND_CONTEXT, s.conversationId as any);
          for (const t of recheck.tasks) await harness.abortTask(t.id as any, BACKGROUND_CONTEXT);
          harness.resume();
          await harness.waitForIdle(BACKGROUND_CONTEXT);
          const after: any = await harness.inspect(BACKGROUND_CONTEXT);
          if ((after?.tasks?.length ?? 0) || (after?.submissions?.length ?? 0)) {
            await harness.close(BACKGROUND_CONTEXT).catch(() => {});
            harness = undefined;
            throw new RecoveryBlockedError(recheck, `放弃后仍有 ${(after?.tasks?.length ?? 0)} 个任务、${(after?.submissions?.length ?? 0)} 个提交未终止，未续跑，请按提示人工处理`);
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

  let pendingExport: Promise<unknown> | null = null;
  /** Usage of the latest response, used to compute context fill */
  let lastUsage: any;
  let otelWarned = false;
  /** Run id of the turn in flight: the parent id delegation events point at */
  let currentRunId: string | undefined;
  /** Cancellation of the turn in flight, propagated to delegated children */
  let currentAbort: AbortSignal | undefined;
  /** Children already started per parent run, for the fan-out cap */
  const delegateUsed = new Map<string, number>();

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
          store.append({ type: 'tool.called', run_id: crashedRunId, payload: { name: ev.name, args: ev.args, ...(ev.purpose ? { purpose: ev.purpose } : {}), call_id: ev.callId ?? null, source: 'transcript', backfilled: true } });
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
    if (toolApi) {
      const failedAll = (error: string): DelegateOutcome[] => requests.map((r) => ({
        task: r.task, tier: (r.tier === 'strong' ? 'strong' : 'weak') as DelegateOutcome['tier'], role: r.role,
        status: 'failed' as const, text: '', model: '?', error,
      }));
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
      const reservation = await reserveDelegateSlots({ api: toolApi, requests, rt, context });
      if (reservation.kind === 'unknown-parent') {
        // No slot is guessed or resubmitted without a provable parent run.
        return failedAll('无法确定父运行的归属（缺少唯一的父提交 requestId），未创建子会话');
      }
      if (reservation.kind === 'over-quota') {
        return failedAll(`本次运行已委派 ${reservation.used} 个，再要 ${requests.length} 个超过上限 ${MAX_DELEGATES_PER_RUN}`);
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
      const results = await Promise.all(reservation.plans.map(async (plan) => {
        if (!plan.ref) {
          return { task: plan.req.task, tier: plan.tier, role: plan.req.role, status: 'failed' as const, text: '', model: '?', error: `${plan.tier} 档没有配置模型` };
        }
        return runBoundDelegateSlot({
          harness, rt, plan, slotKey: plan.slotKey, childConversationId: plan.childConversationId!,
          parent: { sessionId: parentSessionId, conversationId: parentConvId },
          recordDelegate: recordAttr, signal, context,
        });
      }));
      if (!already.some((e) => e.type === 'run.finished')) {
        store.append({
          type: 'run.finished', run_id: runId,
          payload: { via: 'delegate', status: results.every((r) => r.status === 'ok') ? 'ok' : 'failed', parent_run_id: parentRunId, call_id: toolApi.callId, ...delegateEventPayload(results) },
        });
      }
      return results;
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
    const results = await Promise.all(requests.map((r) => runDelegate(r, rt, {
      harness, context, signal: currentAbort,
      parent: { sessionId: id, conversationId: Number(conv.id) },
      recordDelegate: recordAttr,
    })));
    store.append({
      type: 'run.finished', run_id: runId,
      payload: { via: 'delegate', status: results.every((r) => r.status === 'ok') ? 'ok' : 'failed', parent_run_id: parentRunId, ...delegateEventPayload(results) },
    });
    return results;
  };

  // Install the delegate runtime, then resume: a replayed delegate call
  // must find its runtime on the first scheduler pass, not after this
  // function returns.
  installedDelegate.run = delegateImpl;
  installedDelegate.rt = (callerDelegate?.() as { rt?: DelegateRuntime } | undefined)?.rt;
  harness.resume();

  return {
    id,
    settings: () => conv.agent(BACKGROUND_CONTEXT),
    async history(limit = 12) {
      return historyFromConversation(conv, limit);
    },
    configure: (change) => conv.configure(change, BACKGROUND_CONTEXT),
    async ask(input: string, opts: AskOptions = {}): Promise<AskResult> {
      const run_id = `r-${randomUUID().slice(0, 8)}`;
      const correlation_id = `c-${randomUUID().slice(0, 8)}`;
      const events: Event[] = [];
      const emit = (e: { type: Event['type']; node_id?: string; payload: Record<string, unknown> }) =>
        events.push(store.append({ ...e, run_id, correlation_id }));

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
      const timeoutMs = opts.timeoutMs ?? 120_000;
      const timer = setTimeout(() => {
        timedOut = true;
        turnAbort.abort();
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
          cost: { total: total.cost.total - (usageBefore?.cost.total ?? 0) },
        };
        emit({ type: 'run.finished', payload: { status, driver: 'myos-harness', usage: usage ?? null } });
        currentRunId = undefined;
        currentAbort = undefined;
        delegateUsed.delete(run_id);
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
      const emitToolResult = (name: string, text: string, isError: boolean, callId?: string, blocks?: string[]) => {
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
          emit({ type: 'tool.called', payload: { name: q.name, ...(q.args ? { args: q.args } : {}), ...(q.purpose ? { purpose: q.purpose } : {}), call_id: q.callId ?? null, source: 'watch' } });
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
          // prompt text. Fresh per turn, so dedup never merges two turns.
          requestId: run_id,
          content,
          entry: { kind: 'myos.user', data: { text: opts.displayText ?? input } },
        } as any, BACKGROUND_CONTEXT);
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
          if (!answer.trim()) {
            status = 'failed';
            emit({ type: 'node.failed', node_id: 'turn-1', payload: { reason: 'empty_answer', stop_reason: last.stopReason } });
          } else {
            // Cost: catalog prices times this response's usage (pi-ai's calculateCost)
            const active = last.provider && last.model
              ? o.models.getModel(last.provider, last.model)
              : undefined;
            const cost = active && last.usage ? calculateCost(active, last.usage) : undefined;
            if (last.usage) lastUsage = last.usage;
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
            emit({ type: 'tool.called', payload: { name: ev.name, args: ev.args, ...(ev.purpose ? { purpose: ev.purpose } : {}), call_id: ev.callId ?? null, source: 'transcript' } });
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

      const total = await conversationUsage(harness, conv.id);
      const usage = total && {
        input: total.input - (usageBefore?.input ?? 0),
        output: total.output - (usageBefore?.output ?? 0),
        cacheRead: total.cacheRead - (usageBefore?.cacheRead ?? 0),
        cacheWrite: total.cacheWrite - (usageBefore?.cacheWrite ?? 0),
        totalTokens: total.totalTokens - (usageBefore?.totalTokens ?? 0),
        cost: { total: total.cost.total - (usageBefore?.cost.total ?? 0) },
      };
      emit({ type: 'run.finished', payload: { status, driver: 'myos-harness', usage: usage ?? null } });
      currentRunId = undefined;
      currentAbort = undefined;
      delegateUsed.delete(run_id);

      // Side-channel export: sent only with an OTEL endpoint configured; failures print one stderr line and never affect the run
      const otlp = configFromEnv();
      if (otlp) {
        // Not awaited: a slow endpoint would add one timeout per turn (3s default). close() waits for it.
        pendingExport = exportTraces(events, otlp).catch((e) => ({ ok: false, error: String(e) })) as Promise<any>;
        void pendingExport.then((r: any) => {
          // It used to speak only under MYOS_OTEL_VERBOSE=1, so "never connected" stayed invisible.
          // Now each session warns at most once, including the backend's reason.
          if (r && r.ok === false && !otelWarned) {
            otelWarned = true;
            process.stderr.write(`[otel] 导出失败：${r.error}（后端可能没收到，用 MYOS_OTEL_VERBOSE=1 看更多）\n`);
          }
        });
      }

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
      const msg = await o.models.completeSimple(active, { messages } as any, opts.signal ? { signal: opts.signal } as any : undefined);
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
      const last = lastUsage ?? {};
      return {
        input, output, cacheRead, cacheWrite, cost,
        contextTokens: (last.input ?? 0) + (last.cacheRead ?? 0) + (last.output ?? 0),
        contextWindow: active?.contextWindow ?? 0,
        autoCompact: true,
      };
    },

    async close() {
      if (pendingExport) await pendingExport.catch(() => {});
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}
