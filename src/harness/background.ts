/**
 * Background read-only delegation: durable task ownership for one child job.
 *
 * Why a conversation-owned background task: pi-durable excludes background
 * tasks from the parent conversation's ordinary idle wait and abort, so the
 * main session keeps accepting input while the child runs. The child
 * conversation is owned by that task, so cancelling the task cascades to the
 * child and a restart resumes the same task and submission instead of
 * creating or dispatching a second child.
 */
import { createHash } from 'node:crypto';
import {
  AgentDoc, AssistantEntry, defineDocFamily, defineSignal, defineTask, SubmissionSettled, UsageDoc,
} from '@earendil-works/pi-durable';
import { int, obj, str } from '@earendil-works/pi-schema';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { recordDelegate } from './home.ts';
import { loadPolicy } from '../route-core/index.ts';
import { createGovernorForPolicy, unregisterRoutingBinding, estimateCostFromDecision, providerReportedCost } from './routing.ts';
import { enterDelegateChildIdentity, exitDelegateChildIdentity } from './delegate-identity.ts';
import type { TaskTerminal } from './stream.ts';

export const BACKGROUND_DELEGATE_TASK_NAME = 'myos.delegate.background';

/** Default wall-clock cap for one background child job. */
export const DEFAULT_BACKGROUND_TIMEOUT_MS = 15 * 60_000;
/** Default idle window before a background job gets a reminder (no restart). */
export const DEFAULT_BACKGROUND_IDLE_REMIND_MS = 60_000;

export interface BackgroundLimits {
  timeoutMs: number;
  idleRemindMs: number;
}

/** Resolve background hard timeout and idle reminder thresholds from env plus explicit overrides. */
export function resolveBackgroundLimits(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<BackgroundLimits> = {},
): BackgroundLimits {
  const read = (raw: string | undefined, fallback: number): number => {
    if (raw == null || !raw.trim()) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  const pick = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  return {
    timeoutMs: pick(overrides.timeoutMs, read(env.MYOS_DELEGATE_BG_TIMEOUT_MS, DEFAULT_BACKGROUND_TIMEOUT_MS)),
    idleRemindMs: pick(overrides.idleRemindMs, read(env.MYOS_DELEGATE_BG_IDLE_REMIND_MS, DEFAULT_BACKGROUND_IDLE_REMIND_MS)),
  };
}

/** Durable parent-child handoff record: question, answer, or proactive guidance. */
export type BackgroundHandoffKind = 'question' | 'answer' | 'guide';
export type BackgroundHandoffStatus = 'pending' | 'answered' | 'delivered' | 'expired' | 'cancelled';

export type BackgroundHandoff = {
  jobId: string;
  /** Per-job monotonic sequence; every handoff has a task id and a sequence. */
  seq: number;
  kind: BackgroundHandoffKind;
  direction: 'child-to-parent' | 'parent-to-child';
  text: string;
  ts: number;
  status: BackgroundHandoffStatus;
  /** Tool task id of the originating tool call: parked ask_parent for questions, delegate_guide for replay dedupe. */
  toolTaskId?: number;
  /** Question sequence this answer replies to, set for answers. */
  replyTo?: number;
  /** Child conversation submission id when guidance was admitted as a steer. */
  submissionId?: number;
  delivery?: 'signal' | 'steer';
  deliveredAt?: number;
  closedAt?: number;
};

/**
 * Minimal durable guide index entry: sequence plus the ids needed to dedupe a
 * replayed guide and to validate its guided run at finalize time. Text is not
 * kept here, and this index is never trimmed, unlike the display history.
 */
export type BackgroundGuideIndexEntry = {
  seq: number;
  toolTaskId?: number;
  submissionId?: number;
};

/** Signal that wakes a parked ask_parent tool once with the parent's answer. */
export const DelegateQuestionAnswer = defineSignal({
  name: 'myos.delegate.question-answer',
  version: 1,
  schema: obj({ jobId: str(), seq: int(), text: str() }),
});

/** Stable per-job signal key for one question sequence. */
export function backgroundQuestionKey(jobId: string, seq: number): string {
  return `qa-${jobId}-${seq}`;
}

export const MAX_BACKGROUND_HANDOFFS = 100;

/** Next per-job handoff sequence, resilient to older documents missing the counter. */
export function nextBackgroundHandoffSeq(state: Partial<BackgroundJobState>): number {
  const max = (Array.isArray(state.handoffs) ? state.handoffs : [])
    .reduce((m, h) => Math.max(m, Number(h?.seq) || 0), 0);
  return Math.max(Number(state.handoffSeq) || 0, max) + 1;
}

/** Persist one handoff record, keeping open questions plus a bounded closed history. */
export function appendBackgroundHandoff(doc: BackgroundJobState, handoff: BackgroundHandoff): void {
  const all = [...(Array.isArray(doc.handoffs) ? doc.handoffs : []), handoff];
  // Index legacy guides before trimming the display history.
  doc.guideIndex = guideIndexEntries({ handoffs: all, guideIndex: doc.guideIndex });
  const pending = all.filter((h) => h.status === 'pending');
  const closed = all.filter((h) => h.status !== 'pending').slice(-Math.max(0, MAX_BACKGROUND_HANDOFFS - pending.length));
  const keep = new Set<BackgroundHandoff>([...pending, ...closed]);
  doc.handoffs = all.filter((h) => keep.has(h));
  doc.handoffSeq = Math.max(Number(doc.handoffSeq) || 0, handoff.seq);
}

/**
 * Every guide ever admitted for one job, oldest sequence first. The durable
 * index is merged with guides still present in the bounded history, so job
 * documents persisted before the index existed keep working (old records
 * simply have no index field); guides already trimmed from an old history
 * cannot be recovered and stay absent.
 */
export function guideIndexEntries(state: Partial<BackgroundJobState> | undefined): BackgroundGuideIndexEntry[] {
  if (!state) return [];
  const bySeq = new Map<number, BackgroundGuideIndexEntry>();
  const put = (seqRaw: unknown, toolTaskIdRaw: unknown, submissionIdRaw: unknown) => {
    const seq = Number(seqRaw);
    if (!Number.isInteger(seq) || seq <= 0) return;
    const entry = bySeq.get(seq) ?? { seq };
    const toolTaskId = Number(toolTaskIdRaw);
    if (Number.isInteger(toolTaskId) && toolTaskId > 0) entry.toolTaskId = toolTaskId;
    const submissionId = Number(submissionIdRaw);
    if (Number.isInteger(submissionId) && submissionId > 0) entry.submissionId = submissionId;
    bySeq.set(seq, entry);
  };
  for (const h of Array.isArray(state.handoffs) ? state.handoffs : []) {
    if (h?.kind === 'guide') put(h.seq, h.toolTaskId, h.submissionId);
  }
  for (const e of Array.isArray(state.guideIndex) ? state.guideIndex : []) {
    put(e?.seq, e?.toolTaskId, e?.submissionId);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** Find the persisted guide a replayed tool call already delivered, if any. */
export function findGuideByToolTaskId(
  state: Partial<BackgroundJobState> | undefined,
  toolTaskId: number,
): BackgroundGuideIndexEntry | undefined {
  if (!Number.isInteger(toolTaskId) || toolTaskId <= 0) return undefined;
  return guideIndexEntries(state).find((e) => e.toolTaskId === toolTaskId);
}

/** Close any still-pending parent questions when the job reaches a terminal state. */
export function closePendingHandoffs(doc: BackgroundJobState, now: number): void {
  if (!Array.isArray(doc.handoffs) || !doc.handoffs.length) return;
  doc.handoffs = doc.handoffs.map((h) =>
    h.kind === 'question' && h.status === 'pending'
      ? { ...h, status: 'cancelled' as const, closedAt: now }
      : h);
}

export interface BackgroundDelegateInput {
  jobId: string;
  parentHome: string;
  parentSessionId: string;
  parentConversationId: number;
  parentRunId: string;
  callId: string;
  slotKey: string;
  itemId: string;
  index: number;
  childConversationId: number;
  prompt: string;
  tier: 'weak' | 'strong';
  role: string;
  deliverables: string[];
  forbidden: string[];
  requestedModel: string;
  modelName: string;
  thinking: string;
  route: string;
  /** Original routing decision for routed background children. */
  decision?: import('./routing.ts').RoutingDecisionMeta;
  /** Policy/ledger paths so the background task can reconstruct the governor. */
  policyPath?: string;
  statePath?: string;
  createdAt: number;
  /** Absolute wall-clock hard deadline; 0 keeps legacy no-deadline behavior. */
  deadlineAt?: number;
  /** Idle reminder window for this job. */
  idleRemindMs?: number;
}

export interface BackgroundDelegateResult {
  jobId: string;
  durableTaskId: number;
  parentSessionId: string;
  parentConversationId: number;
  parentRunId: string;
  callId: string;
  itemId: string;
  index: number;
  childConversationId: number;
  status: TaskTerminal;
  resultRef: {
    childConversationId: number;
    answerEntryId?: number;
    notificationEntryId?: number;
  };
  notice: string;
  text?: string;
  error?: string;
  cost?: number;
  cost_estimated?: number;
  cost_source?: string;
  usage?: unknown;
  model?: string;
  decision?: import('./routing.ts').RoutingDecisionMeta;
}

export type BackgroundProgressEntry = {
  seq: number;
  text: string;
  ts: number;
};

export type BackgroundJobState = {
  jobId: string;
  durableTaskId: number;
  parentSessionId: string;
  parentConversationId: number;
  parentRunId: string;
  callId: string;
  itemId: string;
  index: number;
  childConversationId: number;
  role: string;
  model: string;
  requestedModel: string;
  modelName: string;
  thinking: string;
  deliverables: string[];
  forbidden: string[];
  status: string;
  phase: string;
  progress: string;
  progressCount: number;
  progressLog: BackgroundProgressEntry[];
  createdAt: number;
  updatedAt: number;
  startedAt: number;
  endedAt: number;
  deadlineAt: number;
  idleRemindMs: number;
  lastActivityAt: number;
  lastReminderAt: number;
  reminderCount: number;
  handoffSeq: number;
  handoffs: BackgroundHandoff[];
  /** Minimal guide index; absent on job documents persisted before it existed. */
  guideIndex: BackgroundGuideIndexEntry[];
  resultRef?: {
    childConversationId: number;
    answerEntryId?: number;
    notificationEntryId?: number;
  };
  resultText: string;
  error: string;
  notice: string;
  cost?: number;
  decision?: Record<string, any>;
  notificationEntryId?: number;
};

/** Durable view of one background job, keyed by its stable public job id. */
export const BackgroundJobDoc = defineDocFamily<BackgroundJobState, null>({
  kind: 'myos.delegate.background.job',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  family: true,
  initial: () => ({
    jobId: '', durableTaskId: 0, parentSessionId: '', parentConversationId: 0,
    parentRunId: '', callId: '', itemId: '', index: 0, childConversationId: 0,
    role: '', model: '', requestedModel: '', modelName: '', thinking: '',
    deliverables: [], forbidden: [], status: 'queued', phase: 'submit',
    progress: '', progressCount: 0, progressLog: [],
    createdAt: 0, updatedAt: 0, startedAt: 0, endedAt: 0,
    deadlineAt: 0, idleRemindMs: 0, lastActivityAt: 0, lastReminderAt: 0,
    reminderCount: 0, handoffSeq: 0, handoffs: [], guideIndex: [],
    resultText: '', error: '', notice: '',
  }),
  checkpointWhen: () => true,
});

/** Stable public id for one background item; derived from parent/call position so a replay finds the same job. */
export function backgroundJobIdFor(parentRequestId: string, callId: string, index: number, itemId: string): string {
  const digest = createHash('sha256')
    .update(`${parentRequestId}/${callId}/${index}/${itemId}`)
    .digest('hex');
  return `bg-${digest.slice(0, 8)}`;
}

export function isTerminalTaskStatus(status: string): boolean {
  return status === 'ok' || status === 'failed' || status === 'aborted' || status === 'timeout';
}

function terminalFromStatus(status: string): TaskTerminal {
  return status === 'ok' || status === 'aborted' || status === 'timeout' ? status : 'failed';
}

/** Human-facing status label for CLI and tool text. */
export function backgroundStatusLabel(status: string): string {
  switch (status) {
    case 'queued': return '排队中';
    case 'running': return '运行中';
    case 'ok': return '完成';
    case 'failed': return '失败';
    case 'aborted': return '已取消';
    case 'timeout': return '超时';
    default: return status;
  }
}

function excerpt(text: string, max = 240): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function backgroundNoticeText(
  input: Pick<BackgroundDelegateInput, 'jobId' | 'itemId' | 'role'>,
  status: string,
  text?: string,
  error?: string,
): string {
  const target = `${input.itemId}${input.role ? `/${input.role}` : ''}`;
  const detail = status === 'ok' ? excerpt(text ?? '') : excerpt(error ?? text ?? '');
  if (status === 'ok') return `✓ 后台委派 ${input.jobId}（${target}）完成${detail ? `：${detail}` : ''}`;
  if (status === 'aborted') return `⏸ 后台委派 ${input.jobId}（${target}）已取消${detail ? `：${detail}` : ''}`;
  if (status === 'timeout') return `⏸ 后台委派 ${input.jobId}（${target}）超时${detail ? `：${detail}` : ''}`;
  return `✗ 后台委派 ${input.jobId}（${target}）失败${detail ? `：${detail}` : ''}`;
}

export function backgroundQuestionNoticeText(
  info: Pick<BackgroundJobInfo, 'jobId' | 'itemId' | 'role'>,
  question: Pick<BackgroundHandoff, 'seq' | 'text'>,
): string {
  const target = `${info.itemId}${info.role ? `/${info.role}` : ''}`;
  return `？ 后台委派 ${info.jobId}（${target}）提问 #${question.seq}：${excerpt(question.text, 200)}（用 delegate_reply 或 /delegate reply ${info.jobId} ${question.seq} <答复>）`;
}

export function backgroundReminderText(
  info: Pick<BackgroundJobInfo, 'jobId' | 'itemId' | 'role'>,
  elapsedMs: number,
): string {
  const target = `${info.itemId}${info.role ? `/${info.role}` : ''}`;
  const secs = Math.max(1, Math.round(elapsedMs / 1000));
  return `⏳ 后台委派 ${info.jobId}（${target}）长时间无进展（约 ${secs} 秒），仅提醒，不自动重启；可用 delegate_status 或 /delegate status ${info.jobId} 查看，或用 delegate_cancel 停止`;
}

export function backgroundGuideText(jobId: string, seq: number, text: string): string {
  return `【父会话引导 · 任务 ${jobId} · 序号 #${seq}】${text}`;
}

function assistantText(entry: any): string {
  return assistantMessageText(assistantLastMessage(entry));
}

/** Last assistant message of an AssistantEntry, if any. */
export function assistantLastMessage(entry: any): any {
  const msgs: any[] = Array.isArray(entry?.model) ? entry.model : [];
  return msgs[msgs.length - 1];
}

function assistantMessageText(last: any): string {
  return (Array.isArray(last?.content) ? last.content : [])
    .filter((b: any) => b?.type === 'text')
    .map((b: any) => b.text ?? '')
    .join('');
}

/**
 * Why an assistant answer must not count as a completed child result:
 * empty/whitespace text, a length truncation, or a model error. Returns
 * undefined for a usable answer. The message keeps stopReason and a short
 * excerpt as failure evidence; callers must never substitute an older
 * answer for a rejected one.
 */
export function assistantAnswerProblem(last: any, text: string): string | undefined {
  if (!last) return '缺少答案记录';
  const stopReason = typeof last.stopReason === 'string' ? last.stopReason : '';
  if (stopReason === 'length') {
    const excerpt = text.trim().slice(0, 120);
    return `回答被截断（stopReason=length）${excerpt ? `：已产出片段「${excerpt}」` : '：无可用片段'}`;
  }
  if (stopReason === 'error') {
    const detail = typeof last.errorMessage === 'string' && last.errorMessage ? last.errorMessage : '模型错误';
    return `模型返回错误（stopReason=error）：${detail.slice(0, 200)}`;
  }
  if (!text.trim()) return '回答为空或仅空白';
  return undefined;
}

async function usageFor(runtime: any, childConversationId: number, context: any): Promise<{ usage?: any; cost?: number; costSource?: 'provider' | 'estimated' | 'unknown'; costEstimated?: number }> {
  try {
    const state: any = await runtime.snapshot(UsageDoc as any, childConversationId as any, context);
    if (!state) return {};
    const total: any = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0, totalFromProvider: false } };
    let hasCost = false;
    let providerSeen = false;
    let estimatedSeen = false;
    let providerTotal = 0;
    for (const bucket of [state.models ?? {}, state.tools ?? {}]) {
      for (const u of Object.values(bucket) as any[]) {
        total.input += u?.input ?? 0; total.output += u?.output ?? 0;
        total.cacheRead += u?.cacheRead ?? 0; total.cacheWrite += u?.cacheWrite ?? 0;
        total.totalTokens += u?.totalTokens ?? ((u?.input ?? 0) + (u?.output ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0));
        const c = u?.cost?.total;
        if (typeof c === 'number' && Number.isFinite(c)) {
          hasCost = true;
          total.cost.total += c;
          if (u?.cost?.totalFromProvider === true) { providerSeen = true; providerTotal += c; }
          else estimatedSeen = true;
        }
      }
    }
    if (!hasCost) {
      delete total.cost.total;
      delete total.cost.totalFromProvider;
      total.totalTokens = total.totalTokens || (total.input + total.output + total.cacheRead + total.cacheWrite);
      return { usage: total, costSource: 'unknown' as const };
    }
    total.cost.totalFromProvider = providerSeen && !estimatedSeen;
    if (providerSeen && estimatedSeen) {
      total.cost.providerTotal = providerTotal;
      total.cost.estimatedTotal = total.cost.total - providerTotal;
    }
    total.totalTokens = total.totalTokens || (total.input + total.output + total.cacheRead + total.cacheWrite);
    const cost = total.cost.totalFromProvider ? providerTotal : total.cost.total;
    return { usage: total, cost, costSource: total.cost.totalFromProvider ? 'provider' as const : 'estimated' as const };
  } catch {
    return {};
  }
}

/** Reporter events for the session's event stream; best effort and never durable. */
export type BackgroundReporterEvent =
  | { kind: 'progress'; input: BackgroundDelegateInput; durableTaskId: number; text: string; progressCount: number }
  | { kind: 'question'; input: BackgroundDelegateInput; durableTaskId: number; question: BackgroundHandoff }
  | { kind: 'terminal'; input: BackgroundDelegateInput; result: BackgroundDelegateResult };

const reporters = new Map<string, Set<(event: BackgroundReporterEvent) => void>>();

export function backgroundReporterKey(home: string, conversationId: number): string {
  return `${home}#${Number(conversationId)}`;
}

export function registerBackgroundReporter(
  home: string,
  conversationId: number,
  handler: (event: BackgroundReporterEvent) => void,
): () => void {
  const key = backgroundReporterKey(home, conversationId);
  const set = reporters.get(key) ?? new Set();
  set.add(handler);
  reporters.set(key, set);
  return () => {
    if (reporters.get(key) !== set) return;
    set.delete(handler);
    if (!set.size) reporters.delete(key);
  };
}

export function notifyBackgroundReporter(home: string, conversationId: number, event: BackgroundReporterEvent): void {
  const set = reporters.get(backgroundReporterKey(home, conversationId));
  if (!set) return;
  for (const handler of [...set]) {
    try { handler(event); } catch { /* event mirroring must not break task execution */ }
  }
}

interface TerminalExtras {
  answerEntryId?: number;
  text?: string;
  error?: string;
  cost?: number;
  cost_estimated?: number;
  cost_source?: string;
  usage?: unknown;
  model?: string;
}

/**
 * Commit one terminal job state, the parent notification entry and the job
 * document together, then mirror a best-effort event to the session reporter.
 */
async function commitTerminal(
  runtime: any,
  input: BackgroundDelegateInput,
  status: TaskTerminal,
  extras: TerminalExtras,
  context: any,
): Promise<BackgroundDelegateResult> {
  // The child turn is over once its terminal state commits; release the
  // delegate-child mark (a no-op when this job never entered one).
  exitDelegateChildIdentity(input.jobId);
  unregisterBackgroundRoutingBinding(input.jobId);
  // Confirmed-unsent lease compensation for terminal paths that never
  // dispatched (fail-closed submit, cancel before first send, submission
  // failures): releases only undispatched leases; sent claims stay.
  releaseBackgroundFirstLease(input);
  const notice = backgroundNoticeText(input, status, extras.text, extras.error);
  const durableTaskId = Number(runtime.taskId);
  let result!: BackgroundDelegateResult;
  await runtime.commit(async (tx: any) => {
    const doc = await tx.doc(BackgroundJobDoc, input.parentConversationId as any, input.jobId, null);
    const now = Date.now();
    const resultRef: BackgroundDelegateResult['resultRef'] = {
      childConversationId: input.childConversationId,
      ...(extras.answerEntryId !== undefined ? { answerEntryId: extras.answerEntryId } : {}),
    };
    const entry = await tx.appendEntry(input.parentConversationId as any, {
      kind: 'myos.delegate.notice',
      data: {
        job_id: input.jobId,
        durable_task_id: durableTaskId,
        parent_session_id: input.parentSessionId,
        parent_conversation_id: input.parentConversationId,
        parent_run_id: input.parentRunId,
        call_id: input.callId,
        task_id: input.itemId,
        index: input.index,
        role: input.role || null,
        model: extras.model ?? input.route,
        thinking: input.thinking,
        status,
        terminal: status,
        result_ref: resultRef,
        notice,
        ...(extras.error ? { error: extras.error } : {}),
      },
    });
    resultRef.notificationEntryId = Number(entry.id);
    result = {
      jobId: input.jobId,
      durableTaskId,
      parentSessionId: input.parentSessionId,
      parentConversationId: input.parentConversationId,
      parentRunId: input.parentRunId,
      callId: input.callId,
      itemId: input.itemId,
      index: input.index,
      childConversationId: input.childConversationId,
      status,
      resultRef,
      notice,
      ...(extras.text !== undefined ? { text: extras.text } : {}),
      ...(extras.error !== undefined ? { error: extras.error } : {}),
      ...(extras.cost !== undefined ? { cost: extras.cost } : {}),
      ...(extras.cost_estimated !== undefined ? { cost_estimated: extras.cost_estimated } : {}),
      ...(extras.cost_source !== undefined ? { cost_source: extras.cost_source } : {}),
      ...(extras.usage !== undefined ? { usage: extras.usage } : {}),
      ...(extras.model !== undefined ? { model: extras.model } : {}),
      ...(input.decision ? { decision: input.decision } : {}),
    };
    doc.status = status;
    doc.phase = 'done';
    doc.updatedAt = now;
    doc.endedAt = now;
    doc.notice = notice;
    doc.resultRef = resultRef;
    doc.notificationEntryId = Number(entry.id);
    closePendingHandoffs(doc, now);
    if (extras.text !== undefined) doc.resultText = extras.text;
    if (extras.error !== undefined) doc.error = extras.error;
    if (extras.cost !== undefined) doc.cost = extras.cost;
    if (input.decision) doc.decision = input.decision;
    const outcome = status === 'ok'
      ? { status: 'completed' as const, result }
      : status === 'aborted'
        ? { status: 'aborted' as const, result }
        : { status: 'failed' as const, error: { message: extras.error ?? 'background delegate failed' }, result };
    return { status: 'terminal' as const, outcome };
  }, context);
  notifyBackgroundReporter(input.parentHome, input.parentConversationId, { kind: 'terminal', input, result });
  return result;
}

/** Live routing bindings for background jobs, keyed by job id. */
const backgroundRoutingBindings = new Map<string, any>();

export function registerBackgroundRoutingBinding(input: BackgroundDelegateInput): boolean {
  if (!input.decision?.limit) return true;
  // Limited background routes are refused (fail-closed), never registered.
  // The durable submit/finalize phases cannot establish a per-generation
  // ALS scope for sends that run later on the harness loop, so no binding
  // can prove which job a send belongs to: two jobs sharing provider/model
  // would count against each other (or pass through uncounted after a
  // restart). Refusing before submit keeps every limited background send
  // from being dispatched unguarded; foreground and recipe limited routes
  // (which do run inside a durable ALS scope) are unaffected.
  return false;
}

/** Release a background first-request lease that was never dispatched.
 * Reopens the ledger from persisted paths when available; a dispatched
 * claim is never freed (the governor refuses those releases). */
export function releaseBackgroundFirstLease(input: BackgroundDelegateInput): void {
  const firstRequestId = input.decision?.firstRequestId;
  if (!firstRequestId || !input.policyPath || !input.statePath) return;
  try {
    const policy = loadPolicy(input.policyPath);
    const governor = createGovernorForPolicy(policy, input.statePath);
    try {
      governor.settle(`res-${firstRequestId}`, { status: 'unsent' });
    } finally {
      try { governor.close(); } catch { /* close is best effort */ }
    }
  } catch { /* lease expiry is the backstop */ }
}

export function unregisterBackgroundRoutingBinding(jobId: string): void {
  const binding = backgroundRoutingBindings.get(jobId);
  if (binding) {
    unregisterRoutingBinding(binding);
    backgroundRoutingBindings.delete(jobId);
    try { binding.governor?.close?.(); } catch { /* close is best effort */ }
  }
}

async function resolveChildConversationId(runtime: any, input: BackgroundDelegateInput, context: any): Promise<number> {
  try {
    const doc: any = await runtime.snapshot(BackgroundJobDoc as any, input.parentConversationId as any, input.jobId, context);
    const fromDoc = Number(doc?.childConversationId ?? 0);
    if (Number.isInteger(fromDoc) && fromDoc > 0) return fromDoc;
  } catch { /* fall back to the input binding */ }
  const fromInput = Number(input.childConversationId ?? 0);
  return Number.isInteger(fromInput) && fromInput > 0 ? fromInput : 0;
}

/**
 * Durable background delegate task:
 * submit -> park on the child's settled signal -> finalize with result and notice.
 * A restart reruns only unfinished phases; the child request id dedupes the
 * submission, and the early/stored signal survives a crash before the sleep.
 */
export const BackgroundDelegateTask = defineTask<BackgroundDelegateInput, { phase: 'submit' } | { phase: 'finalize' }, BackgroundDelegateResult>({
  name: BACKGROUND_DELEGATE_TASK_NAME,
  version: 1,
  initial: () => ({ phase: 'submit' }),
  phases: {
    submit: async (task: any, runtime: any, context: any) => {
      const input = task.input as BackgroundDelegateInput;
      const childId = await resolveChildConversationId(runtime, input, context);
      const effective: BackgroundDelegateInput = { ...input, childConversationId: childId };
      try {
        if (!childId) {
          await commitTerminal(runtime, effective, 'failed', { error: '子会话绑定缺失，未投递' }, context);
          return;
        }
        const agent: any = await runtime.snapshot(AgentDoc as any, childId as any, context).catch(() => undefined);
        const actualModel = agent?.model;
        const actualThinking = String(agent?.thinkingLevel ?? 'off');
        const actualRoute = actualModel ? `${actualModel.provider}/${actualModel.modelId}@${actualThinking}` : '?';
        if (actualRoute !== input.route) {
          await commitTerminal(runtime, effective, 'failed', {
            error: `重放路由校验失败：子会话配置 ${actualRoute} 与计划 ${input.route} 不一致，未投递`,
            model: input.route,
          }, context);
          return;
        }
        const conv = await runtime.conversation(childId as any, context);
        if (!conv) {
          await commitTerminal(runtime, effective, 'failed', { error: '子会话不存在（绑定指向已消失的会话），未投递' }, context);
          return;
        }
        // Attribution is written before submit, matching the foreground path;
        // replaying this phase overwrites the same record idempotently.
        recordDelegate(input.parentHome, {
          childConvId: childId,
          parentSessionId: input.parentSessionId,
          parentConvId: input.parentConversationId,
        });
        // Limited background routes are refused before submit (fail-closed):
        // the harness-loop child turn cannot carry a per-job ALS guard, so
        // dispatching would be uncounted or cross-counted. Unlimited
        // background children are unaffected.
        if (!registerBackgroundRoutingBinding(input)) {
          await commitTerminal(runtime, effective, 'failed', {
            error: '有限额 background route 已拒绝（后台子会话无法建立 per-request 配额守卫，未投递）',
            model: input.route,
          }, context);
          return;
        }
        // Mark the child until its terminal commit: the child turn (and
        // any guided follow-up) runs on the harness loop between the
        // submit and finalize phases, in this same process.
        enterDelegateChildIdentity(input.jobId);
        await conv.submit({
          type: 'input',
          requestId: input.slotKey,
          content: input.prompt,
          notify: { taskId: runtime.taskId, key: 'child-settled' },
        }, context);
        await runtime.commit(async (tx: any) => {
          const doc = await tx.doc(BackgroundJobDoc, input.parentConversationId as any, input.jobId, null);
          const now = Date.now();
          doc.status = 'running';
          doc.phase = 'waiting';
          doc.childConversationId = childId;
          doc.startedAt = doc.startedAt || now;
          doc.updatedAt = now;
          doc.lastActivityAt = doc.lastActivityAt || now;
          return {
            status: 'sleeping',
            ...(Number(input.deadlineAt ?? 0) > 0 ? { until: Number(input.deadlineAt) } : {}),
            checkpoint: { phase: 'finalize' },
            signals: [SubmissionSettled.key('child-settled')],
          };
        }, context);
      } catch (e) {
        if (runtime.signal?.aborted) throw e;
        const message = String((e as Error)?.message ?? e).slice(0, 300);
        await commitTerminal(runtime, effective, 'failed', { error: message }, context).catch(() => {});
      }
    },
    finalize: async (task: any, runtime: any, context: any) => {
      const base = task.input as BackgroundDelegateInput;
      // Recovery guard (restart into finalize): a persisted limited job
      // must never be finalized as if its child turn had been guarded.
      // Refuse terminally with zero new sends; completed limited work
      // stays terminal in its own record, this only blocks resuming.
      if (!registerBackgroundRoutingBinding(base)) {
        await commitTerminal(runtime, base, 'failed', {
          error: '有限额 background route 已拒绝（后台子会话无法建立 per-request 配额守卫，未投递）',
          model: base.route,
        }, context);
        return;
      }
      const childId = await resolveChildConversationId(runtime, base, context);
      const input: BackgroundDelegateInput = { ...base, childConversationId: childId || base.childConversationId };
      const signal: any = await runtime.readSignal(SubmissionSettled, 'child-settled', context).catch(() => undefined);
      const settled: any = signal?.kind === 'value' ? signal.value : undefined;
      if (!settled) {
        const deadlineAt = Number(input.deadlineAt ?? 0);
        if (deadlineAt > 0 && Number(runtime.now()) >= deadlineAt) {
          // Hard timeout stops the child and closes pending questions; it is
          // terminal and is never restarted without new authorization.
          try {
            const childConv = childId ? await runtime.conversation(childId as any, context) : undefined;
            await childConv?.abort(context).catch(() => {});
          } catch { /* aborting the child must not block the timeout terminal */ }
          const { usage, cost, costSource } = await usageFor(runtime, input.childConversationId, context);
          await commitTerminal(runtime, input, 'timeout', {
            error: `超过子任务硬时限（${deadlineAt - Number(input.createdAt || 0)}ms 配置）已停止，不自动重启`,
            ...(cost !== undefined ? { cost } : {}),
            ...(costSource !== undefined ? { cost_source: costSource } : {}),
            ...(usage !== undefined ? { usage } : {}),
          }, context);
          return;
        }
        await commitTerminal(runtime, input, 'failed', { error: '无法确认子任务结果（缺少结算信号）' }, context);
        return;
      }
      let usage: any;
      let cost: number | undefined;
      let costSource: 'provider' | 'estimated' | 'unknown' | undefined;
      const refreshUsage = async () => {
        const u = await usageFor(runtime, input.childConversationId, context);
        usage = u.usage;
        cost = u.cost;
        costSource = u.costSource;
      };
      await refreshUsage();
      if (settled.status !== 'done' || settled.answer === undefined) {
        const detail = typeof settled.detail === 'string'
          ? settled.detail
          : settled.detail !== undefined ? JSON.stringify(settled.detail).slice(0, 300) : '';
        const reason = String(settled.reason ?? settled.status ?? 'unanswered');
        const terminal: TaskTerminal = /abort|cancel|已中断|取消/.test(`${reason} ${detail}`)
          ? 'aborted'
          : /timeout|超时/i.test(`${reason} ${detail}`) ? 'timeout' : 'failed';
        const error = detail || reason;
        await commitTerminal(runtime, input, terminal, {
          error: `子任务未完成：${error}`,
          ...(cost !== undefined ? { cost } : {}),
          ...(costSource !== undefined ? { cost_source: costSource } : {}),
          ...(usage !== undefined ? { usage } : {}),
        }, context);
        return;
      }
      const answerId = Number(settled.answer);
      let text = '';
      let missing = false;
      // Guidance admitted as a child steer may start a follow-up run after the
      // primary input settles: wait for the child conversation to become idle
      // (bounded by the same hard deadline) before reading the final answer.
      const waitForChildIdle = async (): Promise<boolean> => {
        if (!childId) return false;
        try {
          const childConv = await runtime.conversation(childId as any, context);
          const deadlineAt = Number(input.deadlineAt ?? 0);
          if (!childConv) return false;
          if (deadlineAt > 0 && Number(runtime.now()) >= deadlineAt) {
            await childConv.abort(context).catch(() => {});
            return true;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = deadlineAt > 0
            ? new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(1, deadlineAt - Number(runtime.now()))); })
            : undefined;
          try {
            await (timeout ? Promise.race([childConv.waitForIdle(context), timeout]) : childConv.waitForIdle(context));
          } catch { /* guide validation below decides whether the answer is usable */ } finally {
            if (timer) clearTimeout(timer);
          }
          if (deadlineAt > 0 && Number(runtime.now()) >= deadlineAt) {
            await childConv.abort(context).catch(() => {});
            return true;
          }
        } catch { /* guide validation below decides whether the answer is usable */ }
        return false;
      };
      if (await waitForChildIdle()) {
        const { usage: timeoutUsage, cost: timeoutCost, costSource: timeoutSource } = await usageFor(runtime, input.childConversationId, context);
        const deadlineAt = Number(input.deadlineAt ?? 0);
        await commitTerminal(runtime, input, 'timeout', {
          error: `超过子任务硬时限（${deadlineAt - Number(input.createdAt || 0)}ms 配置）已停止，不自动重启`,
          ...(timeoutCost !== undefined ? { cost: timeoutCost } : {}),
          ...(timeoutSource !== undefined ? { cost_source: timeoutSource } : {}),
          ...(timeoutUsage !== undefined ? { usage: timeoutUsage } : {}),
        }, context);
        return;
      }
      let answerEntryId = answerId;
      let result!: BackgroundDelegateResult;
      const durableTaskId = Number(runtime.taskId);
      // Validate every guide submission, and each guide's own answer,
      // before reporting success: a failed guided follow-up must not be
      // masked by a later guide or by the primary answer, and a
      // successful one binds the final result to its own answer entry.
      // An empty/whitespace or length-truncated answer never counts as
      // complete either; an older answer is never substituted for it.
      let answerProblem: string | undefined;
      for (let guideAttempt = 0; ; guideAttempt++) {
        let guidePending = false;
        let guidePendingSeq = 0;
        let guideFailure: { seq: number; terminal: TaskTerminal; error: string; answerEntryId?: number } | undefined;
        let guideAnswerId: number | undefined;
        let guideAnswerSeq = 0;
        missing = false;
        answerProblem = undefined;
        // Guide follow-ups add to the same child ledger; re-read it each
        // pass so the terminal cost is the cumulative total, not the
        // primary run's cost captured before guidance ran.
        await refreshUsage();
        await runtime.commit(async (tx: any) => {
          const doc = await tx.doc(BackgroundJobDoc, input.parentConversationId as any, input.jobId, null);
          // Validate every guide ever admitted, including ones already trimmed
          // from the bounded display history: an early failed guide must not
          // be masked by a later guide or by the primary answer.
          const guides = guideIndexEntries(doc);
          for (const guide of guides) {
            let sub: any;
            const submissionId = Number(guide.submissionId ?? 0);
            if (Number.isInteger(submissionId) && submissionId > 0) {
              try { sub = await tx.submission(submissionId as any); } catch { sub = undefined; }
            }
            if (!sub) {
              try {
                sub = await tx.submissionByRequest(
                  input.childConversationId as any, `myos-handoff:${input.jobId}:${guide.seq}`,
                );
              } catch { sub = undefined; }
            }
            if (!sub) {
              guideFailure = { seq: Number(guide.seq), terminal: 'failed', error: '无法确认引导提交终态（缺少提交记录）' };
              break;
            }
            if (sub.status === 'done') {
              if (sub.answer === undefined) {
                guideFailure = { seq: Number(guide.seq), terminal: 'failed', error: '引导提交已完成但缺少答案记录' };
                break;
              }
              guideAnswerId = Number(sub.answer);
              guideAnswerSeq = Number(guide.seq);
              // Validate THIS guide's own answer before moving on: an
              // early empty/truncated guided run must fail (keeping its
              // answer entry as the failure reference), never be masked
              // by a later guide or by the primary answer.
              const guideEntry: any = await tx.entry(AssistantEntry, guideAnswerId as any);
              if (!guideEntry) {
                guideFailure = { seq: Number(guide.seq), terminal: 'failed', error: '引导子运行的结论无法读取', answerEntryId: guideAnswerId };
                break;
              }
              const guideProblem = assistantAnswerProblem(assistantLastMessage(guideEntry), assistantText(guideEntry));
              if (guideProblem) {
                guideFailure = { seq: Number(guide.seq), terminal: 'failed', error: `引导子运行的回答未计为完成：${guideProblem}`, answerEntryId: guideAnswerId };
                break;
              }
              continue;
            }
            if (sub.status === 'unanswered') {
              const detail = typeof sub.detail === 'string'
                ? sub.detail
                : sub.detail !== undefined ? JSON.stringify(sub.detail).slice(0, 300) : '';
              const reason = String(sub.reason ?? sub.status ?? 'unanswered');
              const terminal: TaskTerminal = /abort|cancel|已中断|取消/.test(`${reason} ${detail}`)
                ? 'aborted'
                : /timeout|超时/i.test(`${reason} ${detail}`) ? 'timeout' : 'failed';
              guideFailure = { seq: Number(guide.seq), terminal, error: detail || reason };
              break;
            }
            guidePending = true;
            guidePendingSeq = Number(guide.seq);
            break;
          }
          if (guidePending || guideFailure) return;
          // Only the settled submission's own answer entry counts (or the
          // last guide's, when guidance ran): scanning for the newest text
          // entry would let an older answer mask an empty/truncated one.
          if (guideAnswerId !== undefined) answerEntryId = guideAnswerId;
          // Read the child answer before appending the notice; the notice,
          // job document and terminal state land in this one commit.
          const answerEntry: any = await tx.entry(AssistantEntry, answerEntryId as any);
          if (!answerEntry) { missing = true; return; }
          text = assistantText(answerEntry);
          const problem = assistantAnswerProblem(assistantLastMessage(answerEntry), text);
          if (problem) {
            if (guideAnswerId !== undefined) {
              guideFailure = { seq: guideAnswerSeq, terminal: 'failed', error: `引导子运行的回答未计为完成：${problem}`, answerEntryId: guideAnswerId };
            } else {
              answerProblem = problem;
            }
            return;
          }
          const now = Date.now();
          const notice = backgroundNoticeText(input, 'ok', text);
          const resultRef: BackgroundDelegateResult['resultRef'] = {
            childConversationId: input.childConversationId,
            answerEntryId,
          };
          const entry = await tx.appendEntry(input.parentConversationId as any, {
            kind: 'myos.delegate.notice',
            data: {
              job_id: input.jobId,
              durable_task_id: durableTaskId,
              parent_session_id: input.parentSessionId,
              parent_conversation_id: input.parentConversationId,
              parent_run_id: input.parentRunId,
              call_id: input.callId,
              task_id: input.itemId,
              index: input.index,
              role: input.role || null,
              model: input.route,
              thinking: input.thinking,
              status: 'ok',
              terminal: 'ok',
              result_ref: resultRef,
              notice,
            },
          });
          resultRef.notificationEntryId = Number(entry.id);
          const decisionEstimate = usage !== undefined && input.decision ? estimateCostFromDecision(usage, input.decision) : undefined;
          const providerCost = usage !== undefined ? providerReportedCost(usage) : undefined;
          // Preserve the full aggregate from the ledger (provider plus
          // estimated portions); a decision estimate only fills in when
          // the ledger has no cost at all, never replaces the aggregate.
          const bestCost = cost ?? providerCost ?? decisionEstimate;
          result = {
            jobId: input.jobId,
            durableTaskId,
            parentSessionId: input.parentSessionId,
            parentConversationId: input.parentConversationId,
            parentRunId: input.parentRunId,
            callId: input.callId,
            itemId: input.itemId,
            index: input.index,
            childConversationId: input.childConversationId,
            status: 'ok',
            resultRef,
            notice,
            text,
            ...(bestCost !== undefined ? { cost: bestCost } : {}),
            ...(usage !== undefined && input.decision ? { cost_estimated: decisionEstimate, cost_source: providerCost !== undefined ? 'provider' : decisionEstimate !== undefined || cost !== undefined ? 'estimated' : 'unknown' } : costSource !== undefined && usage !== undefined ? { cost_source: costSource } : {}),
            ...(usage !== undefined ? { usage } : {}),
            model: input.route,
            ...(input.decision ? { decision: input.decision } : {}),
          };
          doc.status = 'ok';
          doc.phase = 'done';
          doc.updatedAt = now;
          doc.endedAt = now;
          doc.notice = notice;
          doc.resultRef = resultRef;
          doc.notificationEntryId = Number(entry.id);
          closePendingHandoffs(doc, now);
          doc.resultText = text;
          if (bestCost !== undefined) doc.cost = bestCost;
          if (input.decision) doc.decision = input.decision;
          return { status: 'terminal' as const, outcome: { status: 'completed' as const, result } };
        }, context);
        if (guidePending) {
          if (guideAttempt >= 3) {
            guideFailure = { seq: guidePendingSeq, terminal: 'failed', error: '引导提交未完成（等待后仍未进入终态）' };
          } else if (await waitForChildIdle()) {
            const { usage: pendingUsage, cost: pendingCost, costSource: pendingSource } = await usageFor(runtime, input.childConversationId, context);
            const deadlineAt = Number(input.deadlineAt ?? 0);
            await commitTerminal(runtime, input, 'timeout', {
              error: `超过子任务硬时限（${deadlineAt - Number(input.createdAt || 0)}ms 配置）已停止，不自动重启`,
              ...(pendingCost !== undefined ? { cost: pendingCost } : {}),
              ...(pendingSource !== undefined ? { cost_source: pendingSource } : {}),
              ...(pendingUsage !== undefined ? { usage: pendingUsage } : {}),
            }, context);
            return;
          } else {
            continue;
          }
        }
        if (guideFailure) {
          await commitTerminal(runtime, input, guideFailure.terminal, {
            error: guideFailure.seq > 0 ? `引导 #${guideFailure.seq} 的子运行未完成：${guideFailure.error}` : guideFailure.error,
            // Keep the failing guide's own answer entry as the failure
            // reference, so the rejected evidence stays addressable
            // instead of looking like an unbound failure.
            ...(guideFailure.answerEntryId !== undefined ? { answerEntryId: guideFailure.answerEntryId } : {}),
            ...(cost !== undefined ? { cost } : {}),
            ...(costSource !== undefined ? { cost_source: costSource } : {}),
            ...(usage !== undefined ? { usage } : {}),
          }, context);
          return;
        }
        if (answerProblem) {
          await commitTerminal(runtime, input, 'failed', {
            error: `子任务回答未计为完成：${answerProblem}`, answerEntryId,
            ...(cost !== undefined ? { cost } : {}),
            ...(costSource !== undefined ? { cost_source: costSource } : {}),
            ...(usage !== undefined ? { usage } : {}),
          }, context);
          return;
        }
        if (missing) {
          await commitTerminal(runtime, input, 'failed', {
            error: '子任务结论无法读取', answerEntryId,
            ...(cost !== undefined ? { cost } : {}),
            ...(costSource !== undefined ? { cost_source: costSource } : {}),
            ...(usage !== undefined ? { usage } : {}),
          }, context);
          return;
        }
        exitDelegateChildIdentity(input.jobId);
        // Success path must also release the guard registration.
        unregisterBackgroundRoutingBinding(input.jobId);
        releaseBackgroundFirstLease(input);
        notifyBackgroundReporter(input.parentHome, input.parentConversationId, { kind: 'terminal', input, result });
        return;
      }
    },
  },
  abort: async (task: any, runtime: any, context: any) => {
    const base = task.input as BackgroundDelegateInput;
    const childId = await resolveChildConversationId(runtime, base, context);
    const input: BackgroundDelegateInput = { ...base, childConversationId: childId || base.childConversationId };
    // Stop the child first, then read its ledger: usage already incurred
    // (including guided follow-ups) is a real charge. If the ledger cannot
    // be read, cost stays unknown instead of being sealed as zero.
    try {
      const childConv = childId ? await runtime.conversation(childId as any, context) : undefined;
      await childConv?.abort(context).catch(() => {});
    } catch { /* aborting the child must not block the terminal commit */ }
    const { usage, cost, costSource } = childId ? await usageFor(runtime, input.childConversationId, context) : {};
    await commitTerminal(runtime, input, 'aborted', {
      error: '已取消',
      ...(cost !== undefined ? { cost } : {}),
      ...(costSource !== undefined ? { cost_source: costSource } : {}),
      ...(usage !== undefined ? { usage } : {}),
    }, context);
  },
});

/** Normalize one task record plus its document into a queryable snapshot. */
export function backgroundJobInfoFromRecord(record: any, doc: BackgroundJobState | undefined): BackgroundJobInfo {
  const input = (record?.input ?? {}) as Partial<BackgroundDelegateInput>;
  const state = record?.state ?? {};
  const outcome = state.outcome as any;
  const result = outcome?.result as Partial<BackgroundDelegateResult> | undefined;
  let status: string;
  if (state.status === 'terminal' && outcome) {
    if (outcome.status === 'completed') status = String(result?.status ?? 'ok');
    else if (outcome.status === 'failed') status = String(result?.status ?? 'failed');
    else if (outcome.status === 'aborted') status = 'aborted';
    else status = 'failed';
  } else {
    status = doc?.status && (doc.status === 'queued' || doc.status === 'running') ? doc.status : 'running';
  }
  const terminal = isTerminalTaskStatus(status);
  const resultRef = result?.resultRef ?? doc?.resultRef;
  const error = String(
    result?.error ?? doc?.error
    ?? (state.status === 'terminal' && outcome && outcome.status !== 'completed' && outcome.status !== 'aborted'
      ? (outcome.error?.message ?? outcome.reason ?? '')
      : ''),
  ) || undefined;
  const notice = String(result?.notice ?? doc?.notice ?? '') || backgroundNoticeText({
    jobId: String(input.jobId ?? doc?.jobId ?? ''),
    itemId: String(input.itemId ?? doc?.itemId ?? ''),
    role: input.role ?? doc?.role ?? '',
  }, status, result?.text ?? doc?.resultText, error);
  return {
    jobId: String(input.jobId ?? doc?.jobId ?? ''),
    durableTaskId: Number(record?.id ?? doc?.durableTaskId ?? 0),
    parentSessionId: String(input.parentSessionId ?? doc?.parentSessionId ?? ''),
    parentConversationId: Number(input.parentConversationId ?? doc?.parentConversationId ?? 0),
    parentRunId: String(input.parentRunId ?? doc?.parentRunId ?? ''),
    callId: String(input.callId ?? doc?.callId ?? ''),
    itemId: String(input.itemId ?? doc?.itemId ?? ''),
    index: Number(input.index ?? doc?.index ?? 0),
    childConversationId: Number((Number(doc?.childConversationId) > 0 ? doc?.childConversationId : input.childConversationId) ?? 0),
    role: String(input.role ?? doc?.role ?? '') || undefined,
    model: String(input.route ?? doc?.model ?? '') || undefined,
    requestedModel: String(input.requestedModel ?? doc?.requestedModel ?? '') || undefined,
    modelName: String(input.modelName ?? doc?.modelName ?? '') || undefined,
    thinking: String(input.thinking ?? doc?.thinking ?? '') || undefined,
    deliverables: Array.isArray(doc?.deliverables) ? [...doc.deliverables] : Array.isArray(input.deliverables) ? [...input.deliverables] : [],
    forbidden: Array.isArray(doc?.forbidden) ? [...doc.forbidden] : Array.isArray(input.forbidden) ? [...input.forbidden] : [],
    status,
    terminal: terminal ? terminalFromStatus(status) : undefined,
    phase: String(state.status ?? doc?.phase ?? ''),
    progress: typeof doc?.progress === 'string' ? doc.progress : undefined,
    progressLog: Array.isArray(doc?.progressLog) ? doc.progressLog : undefined,
    resultRef,
    resultText: result?.text ?? doc?.resultText ?? undefined,
    error,
    notice,
    cost: typeof result?.cost === 'number' ? result.cost : typeof doc?.cost === 'number' ? doc.cost : undefined,
    // Display identity: capped one-line summary of the delegated task.
    ...(typeof input.prompt === 'string' && input.prompt.replace(/\s+/g, ' ').trim()
      ? { task: input.prompt.replace(/\s+/g, ' ').trim().slice(0, 100) } : {}),
    createdAt: Number(doc?.createdAt ?? input.createdAt ?? 0),
    // Reliable start only: the child start time recorded when the job began
    // running; absent (0) means not started yet, never the creation time.
    ...(doc?.startedAt ? { startedAt: doc.startedAt } : {}),
    updatedAt: Number(doc?.updatedAt ?? doc?.createdAt ?? input.createdAt ?? 0),
    endedAt: typeof record?.endedAt === 'number' ? record.endedAt : doc?.endedAt || undefined,
    deadlineAt: Number(doc?.deadlineAt ?? input.deadlineAt ?? 0) || undefined,
    idleRemindMs: Number(doc?.idleRemindMs ?? input.idleRemindMs ?? 0) || undefined,
    lastActivityAt: Number(doc?.lastActivityAt || doc?.createdAt || input.createdAt || 0) || undefined,
    lastReminderAt: Number(doc?.lastReminderAt || 0) || undefined,
    reminderCount: Number(doc?.reminderCount || 0),
    handoffSeq: Number(doc?.handoffSeq || 0),
    handoffs: Array.isArray(doc?.handoffs) ? doc.handoffs.map((h) => ({ ...h })) : [],
    guideIndex: guideIndexEntries(doc),
  };
}

/** Pending parent questions for one job, oldest sequence first. */
export function pendingBackgroundQuestions(
  info: Pick<BackgroundJobInfo, 'jobId' | 'handoffs'> | undefined,
): BackgroundHandoff[] {
  if (!info || !Array.isArray(info.handoffs)) return [];
  return info.handoffs
    .filter((h) => h.kind === 'question' && h.status === 'pending')
    .sort((a, b) => a.seq - b.seq);
}

export interface BackgroundJobInfo {
  jobId: string;
  durableTaskId: number;
  parentSessionId: string;
  parentConversationId: number;
  parentRunId: string;
  callId: string;
  itemId: string;
  index: number;
  childConversationId: number;
  role?: string;
  model?: string;
  requestedModel?: string;
  modelName?: string;
  thinking?: string;
  deliverables: string[];
  forbidden: string[];
  status: string;
  terminal?: TaskTerminal;
  phase: string;
  /** Capped one-line summary of the delegated task, for display identity. */
  task?: string;
  progress?: string;
  progressLog?: BackgroundProgressEntry[];
  resultRef?: BackgroundDelegateResult['resultRef'];
  resultText?: string;
  error?: string;
  notice: string;
  cost?: number;
  createdAt: number;
  /** Wall-clock start of the child; absent when the job has not started. */
  startedAt?: number;
  updatedAt: number;
  endedAt?: number;
  deadlineAt?: number;
  idleRemindMs?: number;
  lastActivityAt?: number;
  lastReminderAt?: number;
  reminderCount?: number;
  handoffSeq?: number;
  handoffs?: BackgroundHandoff[];
  guideIndex?: BackgroundGuideIndexEntry[];
}

export interface BackgroundNotice {
  jobId: string;
  status: string;
  text: string;
  notice: string;
  kind?: 'terminal' | 'question' | 'reminder';
  seq?: number;
}

export interface BackgroundHandoffOutcome {
  ok: boolean;
  text: string;
  seq?: number;
  status?: string;
}

export function backgroundResultRefText(info: Pick<BackgroundJobInfo, 'resultRef' | 'childConversationId'>): string {
  const ref = info.resultRef;
  const conv = ref?.childConversationId ?? info.childConversationId;
  if (!conv) return '(无)';
  const bits = [`conv:${conv}`];
  if (ref?.answerEntryId !== undefined) bits.push(`answer:${ref.answerEntryId}`);
  if (ref?.notificationEntryId !== undefined) bits.push(`notice:${ref.notificationEntryId}`);
  return bits.join('/');
}

export function formatBackgroundList(jobs: readonly BackgroundJobInfo[]): string {
  if (!jobs.length) return '没有后台委派任务';
  return jobs.map((job) => {
    const target = `${job.itemId}${job.role ? `/${job.role}` : ''}`;
    const route = job.model ? ` · ${job.model}${job.thinking ? `@${job.thinking}` : ''}` : '';
    const pending = pendingBackgroundQuestions(job);
    const pendingBits = pending.length ? ` · 待答复=${pending.map((q) => `#${q.seq}`).join(',')}` : '';
    const detail = job.status === 'ok'
      ? (job.resultText?.trim() ? ` · 结果=${excerpt(job.resultText)}` : '')
      : job.error ? ` · 错误=${excerpt(job.error)}` : job.progress ? ` · 进展=${excerpt(job.progress)}` : '';
    return `${job.jobId}  ${job.status}(${backgroundStatusLabel(job.status)})  ${target}${route}${pendingBits}  父轮次=${job.parentRunId}  结果引用=${backgroundResultRefText(job)}${detail}`;
  }).join('\n');
}

export function formatBackgroundStatus(job: BackgroundJobInfo): string {
  const pending = pendingBackgroundQuestions(job);
  const handoffs = Array.isArray(job.handoffs) ? job.handoffs.slice(-8) : [];
  const lines = [
    `后台任务 ${job.jobId}`,
    `  状态：${job.status}（${backgroundStatusLabel(job.status)}）`,
    `  任务：${job.itemId}${job.role ? `/${job.role}` : ''} · 第 ${job.index + 1} 项 · 调用 ${job.callId}`,
    `  路由：${job.model ?? '?'}${job.thinking ? ` · thinking ${job.thinking}` : ''}${job.modelName ? ` · ${job.modelName}` : ''}`,
    `  归属：会话=${job.parentSessionId} · 父轮次=${job.parentRunId} · 父会话=#${job.parentConversationId} · 持久任务=#${job.durableTaskId}`,
    `  子会话=${job.childConversationId} · 结果引用=${backgroundResultRefText(job)}`,
    ...(job.deadlineAt ? [`  硬时限：${new Date(job.deadlineAt).toISOString()}（不自动重启）`] : []),
    ...(job.deliverables.length ? [`  交付物：${job.deliverables.join('、')}`] : []),
    ...(job.forbidden.length ? [`  禁改项：${job.forbidden.join('、')}`] : []),
    ...(job.progress ? [`  最近进展：${job.progress}`] : []),
    ...(job.progressLog?.length ? [`  进展记录：${job.progressLog.slice(-5).map((p) => `#${p.seq} ${p.text}`).join(' | ')}`] : []),
    ...(pending.length ? pending.map((q) => `  待答复：#${q.seq} ${q.text}`) : []),
    ...(handoffs.length ? [`  交接记录：${handoffs.map((h) => `#${h.seq} ${h.direction === 'child-to-parent' ? '子→父' : '父→子'} ${h.kind}(${h.status}) ${excerpt(h.text, 80)}`).join(' | ')}`] : []),
    ...(job.reminderCount ? [`  无进展提醒：${job.reminderCount} 次（仅提醒，未重启）`] : []),
    ...(job.error ? [`  错误：${job.error}`] : []),
    ...(job.resultText ? [`  结果：${job.resultText.length > 2000 ? `${job.resultText.slice(0, 2000)}…` : job.resultText}`] : []),
    ...(job.cost !== undefined ? [`  费用：$${job.cost.toFixed(4)}`] : []),
    `  通知：${job.notice}`,
  ];
  return lines.join('\n');
}
