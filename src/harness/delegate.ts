/**
 * `delegate`: run a child conversation and bring its conclusion back (M2 subagent, tiers A+B).
 *
 * Why a tool and not an orchestration layer (docs/plan/m2-subagent.md): the child is an ordinary
 * durable conversation, so isolation, usage accounting and recovery come from what already exists.
 * Borrowed from pi-subagents: same-shaped tool, weak tier by default, a hard cap on spawns per run,
 * no memory recall in the child, and parallel children placed in one call.
 */
import { createHash } from 'node:crypto';
import { configure, defineDocFamily, defineTool, LiveDoc } from '@earendil-works/pi-durable';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import { AssistantEntry, UsageDoc } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { calculateCost, type Models } from '@earendil-works/pi-ai';

export type DelegateTier = 'weak' | 'strong';

export interface DelegateRequest {
  task: string;
  tier?: DelegateTier;
  role?: string;
}

export interface DelegateOutcome {
  task: string;
  tier: DelegateTier;
  role?: string;
  status: 'ok' | 'failed';
  text: string;
  error?: string;
  model: string;
  conversation_id?: string;
  usage?: unknown;
  cost?: number;
}

export interface DelegateRuntime {
  /** Models used for the child (same registry as the parent) */
  models: Models;
  cwd: string;
  /** Resolve a tier to a concrete model ref plus the thinking level configured for that tier */
  resolveTier: (tier: DelegateTier) => { provider: string; modelId: string; thinking?: string } | undefined;
  rules?: string;
}

const ROLE_PROMPTS: Record<string, string> = {
  scout: '你是侦察兵：只做定位与事实收集，给出文件路径、行号和最短结论，不做方案设计。',
  researcher: '你是调研员：查清一个问题的现状与取舍，给出来源（文件/命令输出），结论要能被复核。',
  reviewer: '你是评审者：只找问题和反例，按严重程度排序，每条给出复现或依据。',
};

export const MAX_DELEGATES_PER_RUN = 8;

/**
 * Durable slot bindings for delegated children, one member per parent run.
 *
 * Why a document and not the in-memory counter: a crash loses memory, so a
 * replayed delegate call would spend the quota twice and create a second
 * child for the same slot. The member is keyed by the parent submission's
 * requestId (the MYOS run id, admitted with the parent turn), and holds the
 * cumulative count plus slotKey -> child conversation id, written in the
 * same atomic commit that creates the child conversation. A replay reads
 * the binding back and reuses it instead of creating or charging again.
 */
interface DelegateSlotsState {
  used: number;
  slots: Record<string, number>;
}

export const DelegateSlotsDoc = defineDocFamily({
  kind: 'myos.delegate.slots',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  family: true,
  initial: () => ({ used: 0, slots: {} }) satisfies DelegateSlotsState,
  checkpointWhen: () => true,
});

/**
 * Stable identity of one delegate slot within a parent run: the parent
 * requestId, the tool call id, the slot position, and a digest of the exact
 * arguments. A replay of the same tool call derives the same key, so it
 * finds the same child; different arguments are a different slot.
 */
export function delegateSlotKey(parentRequestId: string, callId: string, req: DelegateRequest, index: number): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([req.task, req.tier ?? 'weak', req.role ?? null]))
    .digest('hex');
  return `delegate:${parentRequestId}:${callId}:${index}:${digest}`;
}

/** Deterministic MYOS event run id for one delegate call, so a replay appends to the same run instead of a second one. */
export function delegateRunIdFor(parentRequestId: string, callId: string): string {
  return `r-${createHash('sha256').update(`${parentRequestId}/${callId}`).digest('hex').slice(0, 8)}`;
}

/**
 * The cancellation signal a delegate replay may use: only the current turn's
 * signal, and only when that turn is the delegate's own parent run. A replay
 * resumed by another session's open (or between turns) has no parent signal to
 * borrow; its children stop through tool-task ownership instead of by a
 * foreign session's abort.
 */
export function delegateAbortForParent(args: {
  parentSessionId: string; parentRunId: string;
  currentSessionId: string; currentRunId?: string; currentAbort?: AbortSignal;
}): AbortSignal | undefined {
  return args.currentAbort && args.parentSessionId === args.currentSessionId && Boolean(args.parentRunId) && args.parentRunId === args.currentRunId
    ? args.currentAbort
    : undefined;
}

/** The slice of the tool execution api the durable delegate path needs. */
export interface DelegateToolApi {
  conversationId: number;
  callId: string;
  taskId: any;
  commit: (change: (tx: any) => any, context: any) => Promise<any>;
  snapshot?: (token: any, conversationId: any, key: any, context: any) => Promise<any>;
}

/** One child conversation: fresh context, its own usage, no memory recall */
export async function runDelegate(
  req: DelegateRequest,
  rt: DelegateRuntime,
  host: {
    harness: any; context?: any; signal?: AbortSignal;
    /** Parent session/conversation this child belongs to, when the caller knows it (the session does). */
    parent?: { sessionId: string; conversationId: number };
    /**
     * Persist the parent-child attribution for the child conversation.
     * Called after the child conversation is created and before it is
     * submitted; if it throws, the child is aborted and never submitted,
     * so no unattributed unfinished work can exist.
     */
    recordDelegate?: (rec: { childConversationId: number; parentSessionId: string; parentConversationId: number }) => void | Promise<void>;
  },
): Promise<DelegateOutcome> {
  const harness = host.harness;
  /** Parent-side cancellation: the child must stop when the parent turn is interrupted */
  const context = host.context ?? BACKGROUND_CONTEXT;
  const signal = host.signal;
  if (signal?.aborted) {
    return { task: req.task, tier: req.tier === 'strong' ? 'strong' : 'weak', role: req.role, status: 'failed', text: '', model: '?', error: '父轮次已中断' };
  }
  const tier: DelegateTier = req.tier === 'strong' ? 'strong' : 'weak';
  const ref = rt.resolveTier(tier);
  if (!ref) {
    return { task: req.task, tier, role: req.role, status: 'failed', text: '', error: `${tier} 档没有配置模型`, model: '?' };
  }
  const label = `${ref.provider}/${ref.modelId}`;
  let conv: any;
  const accounting = async () => {
    const usage = conv ? await conversationUsage(harness, conv.id) : undefined;
    return { usage, cost: usageCost(usage) };
  };
  try {
    conv = await harness.createConversation({
      ownership: 'independent',
      agent: {
        model: { provider: ref.provider, modelId: ref.modelId },
        thinkingLevel: ref.thinking,
        instructions: [rt.rules ?? '', ROLE_PROMPTS[req.role ?? ''] ?? ''].filter(Boolean).join('\n\n'),
        extensions: [{ name: 'myos-tools' }, { name: 'myos-guard' }],
        tools: ['read', 'grep', 'find', 'ls', 'skill'].map((name) => ({ name })),
      },
    } as any, context);
    signal?.throwIfAborted();
    // Attribution before submit: a crash after submit must leave a record
    // recovery can verify (parent session id -> parent conversation id in
    // sessions.json). A crash before this point leaves no submitted work.
    if (host.parent && host.recordDelegate) {
      await host.recordDelegate({
        childConversationId: Number(conv.id),
        parentSessionId: host.parent.sessionId,
        parentConversationId: host.parent.conversationId,
      });
    }
    let abortChild: Promise<void> | undefined;
    const onParentAbort = () => { abortChild ??= conv.abort(BACKGROUND_CONTEXT).catch(() => {}); };
    signal?.addEventListener('abort', onParentAbort, { once: true });
    let settled: any;
    try {
      const sub = await conv.submit({ type: 'input', content: req.task }, context);
      if (signal?.aborted) {
        await conv.abort(BACKGROUND_CONTEXT);
        signal.throwIfAborted();
      }
      settled = await sub.wait(context);
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
      await abortChild;
    }
    if (settled?.status !== 'done') {
      // `reason` is a short code (model_error); the message says what actually went wrong
      const detail = settled?.detail ?? settled?.error?.message ?? settled?.reason ?? settled?.status ?? 'unknown';
      return {
        task: req.task, tier, role: req.role, status: 'failed', text: '', model: label,
        conversation_id: String(conv.id), error: String(detail), ...await accounting(),
      };
    }
    const entry: any = await conv.commit((tx: any) => tx.entry(AssistantEntry, settled.answer), context);
    const msgs: any[] = entry?.model ?? [];
    const last = msgs[msgs.length - 1] ?? {};
    const text = (Array.isArray(last.content) ? last.content : [])
      .filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('');
    // The child's own ledger: every request it made, not just the last one
    const usage = await conversationUsage(harness, conv.id);
    return {
      task: req.task, tier, role: req.role, status: 'ok', text, model: `${last.provider ?? ref.provider}/${last.model ?? ref.modelId}`,
      conversation_id: String(conv.id), usage: usage ?? last.usage ?? null,
      cost: usage ? usageCost(usage) : estimateCost(rt.models, last),
    };
  } catch (e) {
    // Cancelled or failed: the child must not keep running after its parent stopped caring
    if (conv) await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
    return {
      task: req.task, tier, role: req.role, status: 'failed', text: '',
      model: label, conversation_id: conv ? String(conv.id) : undefined, error: String((e as Error)?.message ?? e).slice(0, 300),
      ...await accounting(),
    };
  }
}

/** The child conversation's agent change: the same tools, extensions and instructions as the legacy path. */
function childAgentChange(rt: DelegateRuntime, req: DelegateRequest, ref: { provider: string; modelId: string; thinking?: string }): any {
  return {
    model: { provider: ref.provider, modelId: ref.modelId },
    thinkingLevel: ref.thinking,
    instructions: [rt.rules ?? '', ROLE_PROMPTS[req.role ?? ''] ?? ''].filter(Boolean).join('\n\n'),
    extensions: [{ name: 'myos-tools' }, { name: 'myos-guard' }],
    tools: ['read', 'grep', 'find', 'ls', 'skill'].map((name) => ({ name })),
  };
}

export interface DelegateSlotPlan {
  req: DelegateRequest;
  index: number;
  tier: DelegateTier;
  ref: { provider: string; modelId: string; thinking?: string } | undefined;
  slotKey: string;
  childConversationId?: number;
}

export type DelegateReservation =
  | { kind: 'unknown-parent' }
  | { kind: 'over-quota'; parentRequestId: string; used: number }
  | { kind: 'ready'; parentRequestId: string; plans: DelegateSlotPlan[] };

/**
 * Atomically reserve one delegate batch in the parent tool call's commit.
 *
 * The parent requestId is read from the live run's inputs (the submission
 * admitted with requestId=<MYOS run id>); it is never guessed from prompt
 * text, and a run without exactly one such requestId reserves nothing.
 * For every slot without a binding yet, the child conversation is created
 * (owned by this tool task, so an abort of the call aborts the child), its
 * agent is configured, and the slot -> child id binding is written, all in
 * this one commit: a crash either leaves the whole batch bound or none of
 * it. The cumulative count is only charged for newly bound slots, so a
 * replay of the same call charges nothing again.
 */
export async function reserveDelegateSlots(args: {
  api: DelegateToolApi;
  requests: DelegateRequest[];
  rt: DelegateRuntime;
  context: any;
}): Promise<DelegateReservation> {
  const { api, requests, rt, context } = args;
  return api.commit(async (tx: any) => {
    // Every table read happens before the first table write in this commit.
    const live: any = await tx.doc(LiveDoc, api.conversationId);
    const inputs: any[] = live?.run?.inputs ?? [];
    const requestIds = new Set<string>();
    for (const inputId of inputs) {
      const rec: any = await tx.submission(inputId);
      if (rec?.requestId) requestIds.add(String(rec.requestId));
    }
    if (requestIds.size !== 1) return { kind: 'unknown-parent' } as DelegateReservation;
    const parentRequestId = [...requestIds][0]!;
    const slotsDoc: any = await tx.doc(DelegateSlotsDoc, api.conversationId, parentRequestId, parentRequestId);
    const slots: Record<string, number> = slotsDoc.slots ?? {};
    const used = Number(slotsDoc.used ?? 0);
    const plans: DelegateSlotPlan[] = requests.map((req, index) => {
      const tier: DelegateTier = req.tier === 'strong' ? 'strong' : 'weak';
      return {
        req, index, tier,
        ref: rt.resolveTier(tier),
        slotKey: delegateSlotKey(parentRequestId, api.callId, req, index),
      };
    });
    const fresh = plans.filter((p) => p.ref && slots[p.slotKey] === undefined);
    if (used + fresh.length > MAX_DELEGATES_PER_RUN) {
      return { kind: 'over-quota', parentRequestId, used } as DelegateReservation;
    }
    for (const plan of fresh) {
      const record: any = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
      const childId = Number(record.id);
      await configure(tx, childId as any, childAgentChange(rt, plan.req, plan.ref!));
      slots[plan.slotKey] = childId;
      plan.childConversationId = childId;
    }
    for (const plan of plans) {
      if (plan.childConversationId === undefined && slots[plan.slotKey] !== undefined) {
        plan.childConversationId = Number(slots[plan.slotKey]);
      }
    }
    slotsDoc.slots = slots;
    slotsDoc.used = used + fresh.length;
    return { kind: 'ready', parentRequestId, plans } as DelegateReservation;
  }, context);
}

/**
 * Run one durably bound delegate slot: reuse its child conversation, submit
 * only when no submission exists under the stable slot key, otherwise wait
 * on the existing one, and read the conclusion from its AssistantEntry.
 * A settled submission is never resubmitted, so a replay cannot duplicate
 * the child's model call; outcomes come back in slot order by the caller.
 */
export async function runBoundDelegateSlot(args: {
  harness: any;
  rt: DelegateRuntime;
  plan: DelegateSlotPlan;
  slotKey: string;
  childConversationId: number;
  parent: { sessionId: string; conversationId: number };
  recordDelegate?: (rec: { childConversationId: number; parentSessionId: string; parentConversationId: number }) => void | Promise<void>;
  signal?: AbortSignal;
  context: any;
}): Promise<DelegateOutcome> {
  const { harness, rt, plan, parent, signal, context } = args;
  const { req, tier } = plan;
  const ref = plan.ref!;
  const label = `${ref.provider}/${ref.modelId}`;
  const childId = args.childConversationId;
  const failed = async (error: string): Promise<DelegateOutcome> => {
    const usage = await conversationUsage(harness, childId);
    return {
      task: req.task, tier, role: req.role, status: 'failed', text: '', model: label,
      conversation_id: String(childId), error, usage, cost: usageCost(usage),
    };
  };
  if (signal?.aborted) return failed('父轮次已中断');
  let conv: any;
  let existing: any;
  try {
    conv = await harness.conversation(childId as any, context);
    if (!conv) return failed('子会话不存在（槽位绑定指向已消失的会话），未重建');
    // An existing submission under the slot key is this slot's one and only
    // child turn: wait on it instead of submitting again. A failed lookup
    // is not a miss: submitting on a guess could duplicate the child turn.
    existing = await harness.commit(
      (tx: any) => tx.submissionByRequest(childId, args.slotKey), context,
    );
  } catch (e) {
    return failed(`无法确认子提交状态，未重投：${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  let settled: any;
  let abortChild: Promise<void> | undefined;
  const onParentAbort = () => { abortChild ??= conv.abort(BACKGROUND_CONTEXT).catch(() => {}); };
  signal?.addEventListener('abort', onParentAbort, { once: true });
  try {
    if (existing) {
      const sub: any = await harness.submission(existing.id, context);
      if (!sub) return failed('子提交已消失，未重投');
      settled = await sub.wait(context);
    } else {
      // Attribution before submit: a crash after submit must leave a record
      // recovery can verify. If recording fails, the child is aborted and
      // never submitted, so no unattributed unfinished work can exist.
      if (args.recordDelegate) {
        try {
          await args.recordDelegate({
            childConversationId: childId,
            parentSessionId: parent.sessionId,
            parentConversationId: parent.conversationId,
          });
        } catch (e) {
          await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
          return failed(String((e as Error)?.message ?? e).slice(0, 300));
        }
      }
      signal?.throwIfAborted();
      const sub: any = await conv.submit({ type: 'input', requestId: args.slotKey, content: req.task }, context);
      if (signal?.aborted) {
        await conv.abort(BACKGROUND_CONTEXT);
        signal.throwIfAborted();
      }
      settled = await sub.wait(context);
    }
  } catch (e) {
    if (conv) await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
    return failed(String((e as Error)?.message ?? e).slice(0, 300));
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    await abortChild;
  }
  if (settled?.status !== 'done') {
    const detail = settled?.detail ?? settled?.error?.message ?? settled?.reason ?? settled?.status ?? 'unknown';
    return failed(String(detail));
  }
  let entry: any;
  try {
    entry = await conv.commit((tx: any) => tx.entry(AssistantEntry, settled.answer), context);
  } catch (e) {
    return failed(`子结论读取失败：${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  const msgs: any[] = entry?.model ?? [];
  const last = msgs[msgs.length - 1] ?? {};
  const text = (Array.isArray(last.content) ? last.content : [])
    .filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('');
  const usage = await conversationUsage(harness, childId);
  return {
    task: req.task, tier, role: req.role, status: 'ok', text, model: `${last.provider ?? ref.provider}/${last.model ?? ref.modelId}`,
    conversation_id: String(childId), usage: usage ?? last.usage ?? null,
    cost: usage ? usageCost(usage) : estimateCost(rt.models, last),
  };
}

/** Durable keeps one usage ledger per conversation: sum its buckets */
export async function conversationUsage(harness: any, conversationId: any): Promise<any | undefined> {
  try {
    const state: any = await harness.snapshot(UsageDoc, conversationId, BACKGROUND_CONTEXT);
    if (!state) return undefined;
    const total: any = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
    for (const bucket of [state.models ?? {}, state.tools ?? {}]) {
      for (const u of Object.values(bucket) as any[]) {
        total.input += u?.input ?? 0; total.output += u?.output ?? 0;
        total.cacheRead += u?.cacheRead ?? 0; total.cacheWrite += u?.cacheWrite ?? 0;
        total.cost.total += u?.cost?.total ?? 0;
      }
    }
    total.totalTokens = total.input + total.output + total.cacheRead + total.cacheWrite;
    return total;
  } catch { return undefined; }
}

function usageCost(usage: any): number | undefined {
  const total = usage?.cost?.total;
  return typeof total === 'number' ? total : undefined;
}

/** Catalog prices x this response's usage: the same numbers the footer shows */
function estimateCost(models: Models, last: any): number | undefined {
  try {
    const m = models.getModel(last?.provider, last?.model);
    return m && last?.usage ? calculateCost(m, last.usage).total : undefined;
  } catch { return undefined; }
}

/**
 * The tool. Children run concurrently when several tasks arrive in one call, which is the
 * "parallel" half of the feature; a single `task` is the common case.
 */
export interface DelegateHost {
  /** Runs the children and records the parent-child event (the session owns both) */
  run: (requests: DelegateRequest[], rt: DelegateRuntime, context: any, toolApi?: DelegateToolApi) => Promise<DelegateOutcome[]>;
  rt: DelegateRuntime;
}

export function createDelegateTool(opts: { runtime: () => DelegateHost | undefined }) {
  return defineTool({
    name: 'delegate',
    description:
      '把一件独立的事交给子会话去做（默认 weak 档），拿回它的结论。适合扫描、调研、并行核查；'
      + '子会话看不到本会话的上下文，所以任务要写全。多个子任务用 tasks 并行，最多 8 个。',
    parameters: obj({
      task: opt(str({ description: '一个子任务（与 tasks 二选一）' })),
      tasks: opt(arr(str({ description: '任务' }), { description: '多个子任务，并行执行' })),
      tier: opt(str({ description: 'weak（默认）或 strong；升档要显式说' })),
      role: opt(str({ description: '可选角色：scout / researcher / reviewer' })),
    }),
    // Replay-safe only because execution is idempotent: every child is bound
    // to a stable slot before it is submitted, so a rerun after a crash
    // reuses the bound children and waits on their submissions instead of
    // creating or submitting again. Without that, durable would deliver an
    // interrupted error and the child's conclusion would be orphaned.
    replay: 'safe',
    execute: async (a: { task?: string; tasks?: string[]; tier?: string; role?: string }, api: any, context?: any) => {
      const live = opts.runtime();
      if (!live) { api.output('委派不可用（会话还没准备好）'); return { isError: true }; }
      const list = [...(a.tasks ?? []), ...(a.task ? [a.task] : [])].map((t) => t.trim()).filter(Boolean);
      if (!list.length) { api.output('用法：task 或 tasks 至少给一个'); return { isError: true }; }
      if (list.length > MAX_DELEGATES_PER_RUN) {
        api.output(`一次最多 ${MAX_DELEGATES_PER_RUN} 个子任务（收到 ${list.length}）`);
        return { isError: true };
      }
      const tier = (a.tier === 'strong' ? 'strong' : 'weak') as DelegateTier;
      const started = Date.now();
      const results = await live.run(list.map((task) => ({ task, tier, role: a.role })), live.rt, context, api);
      const body = results.map((r, i) => {
        const head = `#${i + 1} ${r.status === 'ok' ? '完成' : '失败'} · ${r.tier} · ${r.model}`
          + `${r.role ? ` · ${r.role}` : ''}${r.cost !== undefined ? ` · $${r.cost.toFixed(4)}` : ''}`;
        return `${head}\n${r.status === 'ok' ? r.text.trim() || '(空回答)' : `失败原因：${r.error}`}`;
      }).join('\n\n');
      api.output(body);
      // Structured detail rides in the result so events and later measurement see the same numbers
      return { delegates: results, elapsed_ms: Date.now() - started } as any;
    },
  });
}

/** Round-trip summary for the event stream: no prompt bodies, just what a run cost and produced */
export function delegateEventPayload(results: DelegateOutcome[]): Record<string, unknown> {
  return {
    count: results.length,
    children: results.map((r) => ({
      task: r.task.slice(0, 120), tier: r.tier, role: r.role ?? null, status: r.status,
      model: r.model, conversation_id: r.conversation_id ?? null,
      cost: r.cost ?? null, error: r.error ?? null,
      usage: r.usage ?? null,
    })),
  };
}

