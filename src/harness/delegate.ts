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
import { arr, bool, int, obj, opt, str, union } from '@earendil-works/pi-schema';
import { AssistantEntry, UsageDoc } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { calculateCost, getSupportedThinkingLevels, type Models } from '@earendil-works/pi-ai';
import {
  resolveConfiguredModel, THINKING_LEVELS,
  type ModelRef, type Profile, type ThinkingLevelName,
} from './profile.ts';
import { delegateCallTaskMeta, delegateSlotId, type TaskProgress, type TaskTerminal } from './stream.ts';
import { withDelegateChildIdentity } from './delegate-identity.ts';
import {
  BACKGROUND_DELEGATE_TASK_NAME, BackgroundDelegateTask, BackgroundJobDoc, backgroundJobIdFor,
  appendBackgroundHandoff, assistantAnswerProblem, backgroundQuestionKey, DelegateQuestionAnswer,
  isTerminalTaskStatus, nextBackgroundHandoffSeq, notifyBackgroundReporter, resolveBackgroundLimits,
  type BackgroundDelegateInput, type BackgroundHandoff, type BackgroundHandoffOutcome, type BackgroundJobState,
  type BackgroundLimits,
} from './background.ts';

export type DelegateTier = 'weak' | 'strong';
export type DelegateStatus = 'ok' | 'failed' | 'background';

export interface DelegateRequest {
  task: string;
  tier?: DelegateTier;
  /** True when the caller explicitly chose a tier. An explicit weak is a
   * deliberate downgrade and must not be overridden by a role default;
   * only an implicit (default) tier lets role routing win. */
  tierExplicit?: boolean;
  role?: string;
  /** Stable per-item id from a structured task item. */
  id?: string;
  /** Expected deliverables for a structured task. */
  deliverables?: string[];
  /** Paths or areas that must not be changed (forbidden changes). */
  forbidden?: string[];
  /** Per-item configured model name (overrides the role default). */
  model?: string;
  /** Per-item thinking level (overrides the role default). */
  thinking?: string;
  /** True for structured items; legacy string tasks leave this unset. */
  structured?: boolean;
  /** Hand the item to a durable background task and return its stable id immediately. */
  background?: boolean;
}

export interface DelegateOutcome {
  task: string;
  tier: DelegateTier;
  role?: string;
  status: DelegateStatus;
  /** Explicit terminal state: ok / failed / aborted / timeout. */
  terminal?: TaskTerminal;
  text: string;
  error?: string;
  model: string;
  /** Structured item identity and route metadata, when present. */
  id?: string;
  deliverables?: string[];
  forbidden?: string[];
  thinking?: string;
  requested_model?: string;
  model_name?: string;
  conversation_id?: string;
  usage?: unknown;
  cost?: number;
  /** Background handoff identity; set only when status is 'background'. */
  background?: boolean;
  background_job_id?: string;
  background_task_id?: number;
}

export interface DelegateResolvedRoute {
  provider: string;
  modelId: string;
  thinking?: string;
  modelName?: string;
  prompt?: string;
}

export type DelegateRouteResolution =
  | ({ ok: true } & DelegateResolvedRoute)
  | { ok: false; error: string };

export interface DelegateRuntime {
  /** Models used for the child (same registry as the parent) */
  models: Models;
  cwd: string;
  /** Resolve a tier to a concrete model ref plus the thinking level configured for that tier */
  resolveTier: (tier: DelegateTier) => { provider: string; modelId: string; thinking?: string } | undefined;
  /** Resolve one structured item's role defaults and explicit model/thinking override */
  resolveRoute?: (req: DelegateRequest) => DelegateRouteResolution;
  rules?: string;
}

/** Built-in role prompts, still usable by legacy delegate role strings. */
export const ROLE_PROMPTS: Record<string, string> = {
  scout: '你是侦察兵：只做定位与事实收集，给出文件路径、行号和最短结论，不做方案设计。',
  researcher: '你是调研员：查清一个问题的现状与取舍，给出来源（文件/命令输出），结论要能被复核。',
  reviewer: '你是评审者：只找问题和反例，按严重程度排序，每条给出复现或依据。',
  search: '你是检索员：只做定位与证据收集，给出文件路径、行号和最短结论，不做方案设计。',
  design: '你是设计者：给出方案、取舍和可验证的完成条件，只提交建议，不直接修改文件。',
  review: '你是评审者：只找问题和反例，按严重程度排序，每条给出复现或依据。',
  test: '你是测试分析者：给出可复核的检查项和失败证据，不修改工作区文件。',
  implement: '你是实现顾问：当前子任务是只读的，请给出最小改动建议和验证步骤，不直接修改文件。',
  docs: '你是文档分析者：根据实际代码给出准确的说明要点和示例，不修改工作区文件。',
};

const CHILD_PROGRESS_RULE = '你是只读子任务：只能读取、搜索和汇报，不得修改文件或运行 shell。需要公开进展时调用 report_progress 工具（参数 text），用一句简短人话说明发现或下一步，不要包含私有推理或密钥。';
const BACKGROUND_CHILD_COLLAB_RULE = '需要父会话决定或缺少授权信息时调用 ask_parent 工具（参数 text）提问并等待答复；收到父会话引导时按引导调整，但不得扩大只读权限或修改文件。';

export const MAX_DELEGATES_PER_RUN = 8;
const MAX_ID_CHARS = 64;

/** Public progress handlers for child conversations in this process. */
const childProgressHandlers = new Map<number, (text: string) => void>();

/** Register a live progress sink for one child conversation; returns its unregister function. */
export function registerChildProgress(childConversationId: number, handler: (text: string) => void): () => void {
  const id = Number(childConversationId);
  childProgressHandlers.set(id, handler);
  return () => { if (childProgressHandlers.get(id) === handler) childProgressHandlers.delete(id); };
}

/** Child-only tool that reports one short public progress line to the parent session. */
export function createDelegateProgressTool() {
  return defineTool({
    name: 'report_progress',
    description: '子任务向父会话上报一句公开进展（仅委派子任务可用；不要包含推理或密钥）。',
    parameters: obj({
      text: opt(str({ description: '一句简短公开进展' })),
      message: opt(str({ description: 'text 的别名' })),
      progress: opt(str({ description: 'text 的别名' })),
    }),
    replay: 'safe',
    execute: async (a: { text?: string; message?: string; progress?: string }, api: any, context?: any) => {
      const raw = [a?.text, a?.message, a?.progress].find((v) => typeof v === 'string' && v.trim());
      if (!raw) { api.output?.('用法：report_progress 需要一句 text'); return { isError: true }; }
      const text = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
      const handler = childProgressHandlers.get(Number(api?.conversationId));
      if (handler) {
        handler(text);
        api.output?.(`已上报进展：${text}`);
        return { reported: true } as any;
      }
      // Background children have no in-process waiter: persist the progress
      // into the job document under the owning background task.
      if (api?.commit && api?.conversationId !== undefined && typeof context !== 'undefined') {
        try {
          const outcome: any = await api.commit(async (tx: any) => {
            const conv = await tx.conversation(api.conversationId);
            const ownerTaskId = conv?.owner?.taskId;
            if (ownerTaskId === undefined) return { rejected: 'not-background' };
            const task = await tx.task(ownerTaskId);
            if (!task || task.kind !== BACKGROUND_DELEGATE_TASK_NAME) return { rejected: 'not-background' };
            const input = task.input as BackgroundDelegateInput;
            const doc = await tx.doc(BackgroundJobDoc, input.parentConversationId as any, input.jobId, null);
            if (isTerminalTaskStatus(doc.status) || task.state?.status === 'terminal') {
              return { rejected: 'terminated', jobId: input.jobId };
            }
            if (doc.progress === text) {
              return { reported: true, changed: false, input, progressCount: doc.progressCount ?? 0, durableTaskId: Number(ownerTaskId) };
            }
            const now = Date.now();
            doc.progress = text;
            doc.progressCount = (doc.progressCount ?? 0) + 1;
            doc.progressLog = [
              ...(Array.isArray(doc.progressLog) ? doc.progressLog : []),
              { seq: doc.progressCount, text, ts: now },
            ].slice(-20);
            doc.updatedAt = now;
            doc.lastActivityAt = now;
            return { reported: true, changed: true, input, progressCount: doc.progressCount, durableTaskId: Number(ownerTaskId) };
          }, context);
          if (outcome?.rejected === 'terminated') {
            api.output?.('后台委派任务已终止，拒收进展');
            return { isError: true } as any;
          }
          if (outcome?.reported) {
            if (outcome.changed) {
              notifyBackgroundReporter(outcome.input.parentHome, outcome.input.parentConversationId, {
                kind: 'progress', input: outcome.input, durableTaskId: outcome.durableTaskId,
                text, progressCount: outcome.progressCount,
              });
            }
            api.output?.(`已上报进展：${text}`);
            return { reported: true, progressCount: outcome.progressCount } as any;
          }
        } catch {
          /* fall through to the generic refusal */
        }
      }
      api.output?.('只有委派子任务可以上报进展');
      return { isError: true };
    },
  });
}

/** Child-only tool: persist one durable question and park until the parent answers it. */
export function createDelegateAskParentTool() {
  return defineTool({
    name: 'ask_parent',
    description: '向父会话提问并等待答复（仅后台委派子任务可用）。参数 text 写清需要父会话决定的问题；任务取消或硬时限到达时等待结束。',
    parameters: obj({
      text: opt(str({ description: '需要父会话回答的问题' })),
      question: opt(str({ description: 'text 的别名' })),
    }),
    replay: 'safe',
    execute: async (a: { text?: string; question?: string }, api: any, context?: any) => {
      const raw = [a?.text, a?.question].find((v) => typeof v === 'string' && v.trim());
      if (!raw) { api.output?.('用法：ask_parent 需要一句 text'); return { isError: true }; }
      const text = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
      const checkpoint = api?.checkpoint as { jobId?: string; seq?: number; toolTaskId?: number } | undefined;
      const readAnswer = async (jobId: string, seq: number) => {
        try {
          return await api.readSignal?.(DelegateQuestionAnswer, backgroundQuestionKey(jobId, seq), context);
        } catch {
          return undefined;
        }
      };
      const park = (jobId: string, seq: number) => ({
        kind: 'sleep' as const,
        checkpoint: { jobId, seq, toolTaskId: Number(api.taskId) },
        signals: [DelegateQuestionAnswer.key(backgroundQuestionKey(jobId, seq))],
      });
      if (api?.wake && checkpoint?.jobId && checkpoint?.seq) {
        const state = await readAnswer(checkpoint.jobId, checkpoint.seq);
        if (state?.kind === 'value') {
          api.output?.(`父会话答复（#${checkpoint.seq}）：${state.value.text}`);
          return { answered: true, seq: checkpoint.seq, answer: state.value.text };
        }
        if (api.wake.reason === 'signal' || state?.kind === 'expired') {
          api.output?.(`父会话未答复问题 #${checkpoint.seq}`);
          return { answered: false, seq: checkpoint.seq, isError: true } as any;
        }
        // Other wakes (for example a registry publication) keep waiting on the same key.
        return park(checkpoint.jobId, checkpoint.seq);
      }
      if (!api?.commit || api?.conversationId === undefined || typeof context === 'undefined') {
        api.output?.('只有后台委派子任务可以向父会话提问');
        return { isError: true };
      }
      let outcome: any;
      try {
        outcome = await api.commit(async (tx: any) => {
          const conv = await tx.conversation(api.conversationId);
          const ownerTaskId = conv?.owner?.taskId;
          if (ownerTaskId === undefined) return { rejected: 'not-background' };
          const task = await tx.task(ownerTaskId);
          if (!task || task.kind !== BACKGROUND_DELEGATE_TASK_NAME) return { rejected: 'not-background' };
          const input = task.input as BackgroundDelegateInput;
          const doc = await tx.doc(BackgroundJobDoc, input.parentConversationId as any, input.jobId, null) as BackgroundJobState;
          if (isTerminalTaskStatus(doc.status) || task.state?.status === 'terminal' || task.abortRequested) {
            return { rejected: 'terminated', jobId: input.jobId };
          }
          const existing = (Array.isArray(doc.handoffs) ? doc.handoffs : [])
            .find((h) => h.kind === 'question' && Number(h.toolTaskId) === Number(api.taskId));
          let seq: number;
          if (existing) {
            if (existing.status === 'cancelled' || existing.status === 'expired') {
              return { rejected: 'terminated', jobId: input.jobId };
            }
            seq = existing.seq;
          } else {
            seq = nextBackgroundHandoffSeq(doc);
            const now = Number(api.now?.() ?? Date.now());
            const question: BackgroundHandoff = {
              jobId: input.jobId, seq, kind: 'question', direction: 'child-to-parent', text,
              ts: now, status: 'pending', toolTaskId: Number(api.taskId),
            };
            appendBackgroundHandoff(doc, question);
            doc.updatedAt = now;
            doc.lastActivityAt = now;
            await tx.appendEntry(input.parentConversationId as any, {
              kind: 'myos.delegate.handoff',
              data: {
                job_id: input.jobId, durable_task_id: Number(ownerTaskId),
                parent_session_id: input.parentSessionId, parent_run_id: input.parentRunId,
                call_id: input.callId, task_id: input.itemId, index: input.index,
                seq, direction: 'child-to-parent', kind: 'question', text, status: 'pending', ts: now,
              },
            });
          }
          return {
            ok: true, jobId: input.jobId, seq, input, durableTaskId: Number(ownerTaskId),
            parentHome: input.parentHome, parentConversationId: input.parentConversationId,
            created: !existing, text,
          };
        }, context);
      } catch (e) {
        outcome = { rejected: 'error', message: String((e as Error)?.message ?? e).slice(0, 200) };
      }
      if (outcome?.rejected === 'terminated') {
        api.output?.('后台委派任务已终止，拒收提问');
        return { isError: true };
      }
      if (outcome?.rejected) {
        api.output?.(outcome.rejected === 'not-background'
          ? '只有后台委派子任务可以向父会话提问'
          : `向父会话提问失败：${outcome.message ?? outcome.rejected}`);
        return { isError: true };
      }
      if (outcome.created) {
        const now = Number(api.now?.() ?? Date.now());
        notifyBackgroundReporter(outcome.parentHome, outcome.parentConversationId, {
          kind: 'question', input: outcome.input, durableTaskId: outcome.durableTaskId,
          question: {
            jobId: outcome.jobId, seq: outcome.seq, kind: 'question', direction: 'child-to-parent',
            text: outcome.text, ts: now, status: 'pending', toolTaskId: Number(api.taskId),
          },
        });
      }
      // An answer may have arrived before the park was stored; reuse it instead of parking.
      const early = await readAnswer(outcome.jobId, outcome.seq);
      if (early?.kind === 'value') {
        api.output?.(`父会话答复（#${outcome.seq}）：${early.value.text}`);
        return { answered: true, seq: outcome.seq, answer: early.value.text };
      }
      return park(outcome.jobId, outcome.seq);
    },
  });
}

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
export interface DelegateSlotBinding {
  childConversationId: number;
  /** Actual route the child was configured with: provider/modelId@thinking. */
  route: string;
  /** Digest of the original task fields plus resolved route, for replay verification. */
  fingerprint: string;
  id?: string | null;
  role?: string | null;
  model?: string | null;
  provider?: string | null;
  thinking?: string | null;
  structured?: boolean;
  index?: number;
  background?: boolean;
  backgroundTaskId?: number;
  backgroundJobId?: string;
}

interface DelegateSlotsState {
  used: number;
  slots: Record<string, number>;
  /** Route/fingerprint verification metadata per slot, alongside the numeric bindings. */
  bindings?: Record<string, DelegateSlotBinding>;
}

export const DelegateSlotsDoc = defineDocFamily({
  kind: 'myos.delegate.slots',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  family: true,
  initial: () => ({ used: 0, slots: {}, bindings: {} }) satisfies DelegateSlotsState,
  checkpointWhen: () => true,
});

function terminalOf(error?: string, status?: string): TaskTerminal {
  const s = `${status ?? ''} ${error ?? ''}`.toLowerCase();
  if (/abort|cancel|已中断|中断|取消/.test(s)) return 'aborted';
  if (/timeout|超时/.test(s)) return 'timeout';
  return 'failed';
}

export function outcomeMeta(req: DelegateRequest, ref: DelegateResolvedRoute | undefined, tier: DelegateTier) {
  const label = ref ? `${ref.provider}/${ref.modelId}` : '?';
  return {
    task: req.task,
    tier,
    ...(req.role ? { role: req.role } : {}),
    ...(req.id !== undefined ? { id: req.id } : {}),
    ...(req.deliverables !== undefined ? { deliverables: [...req.deliverables] } : {}),
    ...(req.forbidden !== undefined ? { forbidden: [...req.forbidden] } : {}),
    thinking: ref?.thinking ?? 'off',
    requested_model: label,
    ...(ref?.modelName ? { model_name: ref.modelName } : {}),
  };
}

/**
 * Stable identity of one delegate slot within a parent run: the parent
 * requestId, the tool call id, the slot position, and a digest of the exact
 * arguments. A replay of the same tool call derives the same key, so it
 * finds the same child; different arguments are a different slot.
 */
export function delegateSlotKey(parentRequestId: string, callId: string, req: DelegateRequest, index: number): string {
  const background = req.background === true ? true : null;
  const payload = isStructuredRequest(req)
    ? [req.task, req.tier ?? null, req.tierExplicit ?? null, req.role ?? null, req.id ?? null, req.deliverables ?? null, req.forbidden ?? null, req.model ?? null, req.thinking ?? null, background]
    : [req.task, req.tier ?? 'weak', req.tierExplicit ?? null, req.role ?? null, background];
  const digest = createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
  return `delegate:${parentRequestId}:${callId}:${index}:${digest}`;
}

export function isStructuredRequest(req: DelegateRequest): boolean {
  return Boolean(req.structured || req.id !== undefined || req.model !== undefined || req.thinking !== undefined || req.deliverables !== undefined || req.forbidden !== undefined);
}

/** Route one structured item from its role default and explicit model/thinking overrides. */
export function resolveDelegateRoute(
  req: Pick<DelegateRequest, 'role' | 'model' | 'thinking'>,
  ctx: { profile: Profile; models?: Models; tiers?: Partial<Record<'weak' | 'strong' | 'local', ModelRef | null>> },
): DelegateRouteResolution {
  const profile: Profile = ctx.tiers
    ? { ...ctx.profile, tiers: { ...ctx.profile.tiers, ...ctx.tiers } as Profile['tiers'] }
    : ctx.profile;
  const role = req.role?.trim();
  if (!role) return { ok: false, error: '结构化任务缺少 role' };
  const roleDef = profile.roles?.[role];
  const builtin = ROLE_PROMPTS[role];
  if (!roleDef && !builtin) return { ok: false, error: `未知角色：${role}` };
  const explicitModel = req.model?.trim();
  const roleModel = roleDef?.model?.trim();
  const modelName = explicitModel || roleModel;
  if (!modelName) return { ok: false, error: `角色 ${role} 未配置默认模型，任务也未指定 model` };
  const configured = resolveConfiguredModel(profile, modelName);
  if (!configured) return { ok: false, error: `未配置的模型：${modelName}（角色 ${role}）` };
  const ref = configured.ref;
  const explicitThinking = req.thinking?.trim();
  const roleThinking = roleDef?.thinking?.trim();
  const preferred = explicitThinking
    || (explicitModel ? (ref.thinking ?? 'off') : (roleThinking ?? ref.thinking ?? 'off'));
  if (!THINKING_LEVELS.includes(preferred as ThinkingLevelName)) {
    return { ok: false, error: `思考档位无效：${preferred}（可用：${THINKING_LEVELS.join(' / ')}）` };
  }
  const declared = ref.thinkingLevels?.length ? new Set<string>(ref.thinkingLevels) : undefined;
  if (declared && !declared.has(preferred)) {
    return { ok: false, error: `思考档位 ${preferred} 不受模型 ${ref.provider}/${ref.model} 支持（可用：${[...declared].join(' / ')}）` };
  }
  if (ctx.models) {
    const active = ctx.models.getModel(ref.provider, ref.model);
    if (!active) return { ok: false, error: `模型不可用：${ref.provider}/${ref.model}` };
    // Non-reasoning models support only `off`; never accept an unsupported level.
    const levels = getSupportedThinkingLevels(active);
    if (levels.length && !levels.includes(preferred as any)) {
      return { ok: false, error: `思考档位 ${preferred} 不受模型 ${ref.provider}/${ref.model} 支持（可用：${levels.join(' / ')}）` };
    }
  }
  return {
    ok: true,
    provider: ref.provider,
    modelId: ref.model,
    thinking: preferred,
    modelName: configured.name,
    ...(roleDef?.prompt?.trim() ? { prompt: roleDef.prompt.trim() } : {}),
  };
}

export interface DelegatePlan {
  req: DelegateRequest;
  index: number;
  tier: DelegateTier;
  structured: boolean;
  id: string;
  ref?: DelegateResolvedRoute;
  routeLabel?: string;
  fingerprint: string;
  slotKey?: string;
  childConversationId?: number;
  background: boolean;
  backgroundTaskId?: number;
  backgroundJobId?: string;
  error?: string;
}

export interface DelegatePlanResult {
  plans: DelegatePlan[];
  errors: string[];
}

function delegateFingerprint(req: DelegateRequest, ref: DelegateResolvedRoute): string {
  return createHash('sha256').update(JSON.stringify({
    task: req.task,
    tier: req.tier ?? null,
    tierExplicit: req.tierExplicit ?? null,
    role: req.role ?? null,
    id: req.id ?? null,
    deliverables: req.deliverables ?? null,
    forbidden: req.forbidden ?? null,
    model: req.model ?? null,
    thinking: req.thinking ?? null,
    background: req.background === true,
    route: `${ref.provider}/${ref.modelId}@${ref.thinking ?? 'off'}`,
  })).digest('hex');
}

/** Resolve every request's concrete route/slot identity before any durable write. */
export function planDelegateRequests(requests: DelegateRequest[], rt: DelegateRuntime): DelegatePlanResult {
  const errors: string[] = [];
  // Final ids include synthesized slot labels: a custom id equal to a
  // legacy string task's slot label is a duplicate, not a second task.
  const seenFinalIds = new Set<string>();
  const plans: DelegatePlan[] = requests.map((req, index) => {
    const structured = isStructuredRequest(req);
    const rawId = typeof req.id === 'string' ? req.id.trim() : '';
    const id = rawId || delegateSlotId(index);
    let ref: DelegateResolvedRoute | undefined;
    let error: string | undefined;
    let roleRouted = false;
    if (structured) {
      if (!rawId) error = '结构化任务缺少稳定 id';
      else if (/\s/.test(rawId) || rawId.length > MAX_ID_CHARS) error = `任务 ID 无效：${rawId}`;
      else if (seenFinalIds.has(rawId)) error = `重复的任务 ID：${rawId}`;
      else seenFinalIds.add(rawId);
      if (!error) {
        if (!rt || typeof rt.resolveRoute !== 'function') {
          error = `结构化任务 ${id} 无法路由：当前运行时未配置角色路由`;
        } else {
          const resolved = rt.resolveRoute(req);
          if (!resolved) error = `结构化任务 ${id} 无法路由`;
          else if (resolved.ok) ref = { provider: resolved.provider, modelId: resolved.modelId, thinking: resolved.thinking ?? 'off', modelName: resolved.modelName, prompt: resolved.prompt };
          else error = resolved.error;
        }
      }
    } else {
      // A legacy slot label can also collide with an earlier custom id.
      if (seenFinalIds.has(id)) error = `重复的任务 ID：${id}`;
      else seenFinalIds.add(id);
      const tier: DelegateTier = req.tier === 'strong' ? 'strong' : 'weak';
      // A present tier from a direct caller is explicit unless the caller
      // recorded otherwise; normalized tool arguments always record it.
      const explicitTier = req.tierExplicit ?? req.tier !== undefined;
      // Legacy role routing: like structured items, a role with a profile
      // default routes to that model/thinking. Any explicit tier (weak or
      // strong) is an explicit override and keeps winning over the role
      // default; only an implicit default tier lets the role route. A
      // missing/unconfigured role default (or a runtime without route
      // resolution) safely falls back to the legacy tier route instead of
      // failing the task.
      if (!error && !explicitTier && req.role?.trim() && rt && typeof rt.resolveRoute === 'function') {
        const resolvedRoute = rt.resolveRoute(req);
        if (resolvedRoute?.ok) {
          ref = { provider: resolvedRoute.provider, modelId: resolvedRoute.modelId, thinking: resolvedRoute.thinking ?? 'off', modelName: resolvedRoute.modelName, prompt: resolvedRoute.prompt };
          roleRouted = true;
        } else if (req.model?.trim() || req.thinking?.trim()) {
          // An explicit model/thinking override that cannot be honored
          // must fail, never silently fall back to the tier route.
          error = resolvedRoute?.error ?? `任务 ${id} 无法路由`;
        }
      }
      if (!error && !ref) {
        const resolved = rt && typeof rt.resolveTier === 'function' ? rt.resolveTier(tier) : undefined;
        if (resolved) ref = { provider: resolved.provider, modelId: resolved.modelId, thinking: resolved.thinking ?? 'off', modelName: tier };
        else error = `${tier} 档没有配置模型`;
      }
    }
    if (ref && (!ref.provider || !ref.modelId)) { error = `结构化任务 ${id} 路由缺少 provider/model`; ref = undefined; }
    if (error && structured && !/^结构化任务/.test(error)) error = `任务 ${id}：${error}`;
    const tier: DelegateTier = (structured || roleRouted)
      ? (ref?.modelName === 'strong' ? 'strong' : 'weak')
      : (req.tier === 'strong' ? 'strong' : 'weak');
    return {
      req: { ...req, id: structured ? req.id : undefined },
      index, tier, structured, id, ref, background: req.background === true,
      ...(ref ? { routeLabel: `${ref.provider}/${ref.modelId}@${ref.thinking ?? 'off'}`, fingerprint: delegateFingerprint(req, ref) } : { fingerprint: '' }),
      ...(error ? { error } : {}),
    };
  });
  for (const plan of plans) if (plan.error) errors.push(plan.error);
  return { plans, errors };
}

/** Validate structured requests (ids, fields, configured routes) before any child exists or is charged. */
export function preflightDelegateRequests(requests: DelegateRequest[], rt: DelegateRuntime): string[] {
  const seen = new Set<string>();
  const errors: string[] = [];
  for (const req of requests) {
    if (!isStructuredRequest(req)) continue;
    if (!req.id?.trim()) errors.push('结构化任务缺少稳定 id');
    else if (seen.has(req.id.trim())) errors.push(`重复的任务 ID：${req.id.trim()}`);
    else seen.add(req.id.trim());
    if (!req.role?.trim()) errors.push(`结构化任务 ${req.id ?? '?'} 缺少 role`);
  }
  const planned = planDelegateRequests(requests, rt);
  for (const e of planned.errors) if (!errors.includes(e)) errors.push(e);
  return errors;
}

function normalizeStringList(value: unknown, field: string, errors: string[], id: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) { errors.push(`任务 ${id} 的 ${field} 必须是非空字符串或字符串数组`); return undefined; }
    out.push(item.trim());
  }
  return out;
}

export interface NormalizedDelegateArgs {
  requests: DelegateRequest[];
  error?: string;
}

/** Normalize legacy string tasks and structured task objects from the delegate tool arguments. */
export function normalizeDelegateArgs(a: Record<string, unknown>): NormalizedDelegateArgs {
  const tier: DelegateTier = a.tier === 'strong' ? 'strong' : 'weak';
  // Presence, not value, marks explicitness: an explicit weak must survive
  // normalization so role routing cannot override it later, while an
  // absent tier stays implicit and lets the role default route.
  const tierExplicit = typeof a.tier === 'string' && Boolean(a.tier.trim());
  const topRole = typeof a.role === 'string' && a.role.trim() ? a.role.trim() : undefined;
  if (a.background !== undefined && typeof a.background !== 'boolean') {
    return { requests: [], error: 'background 必须是布尔值' };
  }
  const background = a.background === true;
  const errors: string[] = [];
  const requests: DelegateRequest[] = [];
  const items: unknown[] = [];
  if (a.tasks !== undefined) {
    if (!Array.isArray(a.tasks)) return { requests: [], error: 'tasks 必须是数组' };
    items.push(...a.tasks);
  }
  if (a.task !== undefined) items.push(a.task);
  for (const raw of items) {
    if (typeof raw === 'string') {
      const task = raw.trim();
      if (!task) continue;
      requests.push({ task, tier, tierExplicit, ...(topRole ? { role: topRole } : {}), ...(background ? { background: true } : {}) });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push('任务项必须是字符串或结构化对象');
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const rawIdValue = obj.id ?? obj.step_id ?? obj.stepId;
    const id = typeof rawIdValue === 'string' ? rawIdValue.trim() : '';
    if (!id) { errors.push('结构化任务缺少稳定 id'); continue; }
    if (id.length > MAX_ID_CHARS || /\s/.test(id)) { errors.push(`任务 ID 无效：${id}`); continue; }
    const task = typeof obj.task === 'string' ? obj.task.trim() : '';
    if (!task) { errors.push(`结构化任务 ${id} 缺少 task`); continue; }
    const role = typeof obj.role === 'string' ? obj.role.trim() : '';
    if (!role) { errors.push(`结构化任务 ${id} 缺少 role`); continue; }
    const deliverables = normalizeStringList(obj.deliverables ?? obj.deliverable, 'deliverables', errors, id);
    const forbidden = normalizeStringList(
      obj.forbidden ?? obj.forbidden_changes ?? obj.forbiddenChanges ?? obj.forbid
        ?? obj.noTouch ?? obj.dontTouch ?? (obj as any).禁改项,
      'forbidden', errors, id,
    );
    const model = obj.model === undefined ? undefined : typeof obj.model === 'string' ? obj.model.trim() : '';
    if (obj.model !== undefined && !model) errors.push(`结构化任务 ${id} 的 model 无效`);
    const thinking = obj.thinking === undefined ? undefined : typeof obj.thinking === 'string' ? obj.thinking.trim() : '';
    if (obj.thinking !== undefined && !thinking) errors.push(`结构化任务 ${id} 的 thinking 无效`);
    requests.push({
      task, tier, tierExplicit, role, id, structured: true,
      ...(background ? { background: true } : {}),
      ...(deliverables !== undefined ? { deliverables } : {}),
      ...(forbidden !== undefined ? { forbidden } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    });
  }
  if (errors.length) return { requests: [], error: errors.join('\n') };
  // Duplicate final ids come from the one shared parser: a custom id that
  // equals a legacy string task's synthesized slot label is a duplicate.
  const meta = delegateCallTaskMeta(a);
  if (meta) {
    const seenFinalIds = new Set<string>();
    for (const finalId of meta.taskIds) {
      if (seenFinalIds.has(finalId)) return { requests: [], error: `重复的任务 ID：${finalId}` };
      seenFinalIds.add(finalId);
    }
  }
  if (!requests.length) return { requests: [], error: '用法：task 或 tasks 至少给一个' };
  return { requests };
}

/** Task prompt sent to a child: legacy stays verbatim; structured carries id, task, deliverables and forbidden items. */
export function childTaskPrompt(req: DelegateRequest): string {
  if (!isStructuredRequest(req)) return req.task;
  const lines = [`【结构化任务】id=${req.id}`, `原始需求：${req.task}`];
  if (req.deliverables?.length) lines.push('交付物：', ...req.deliverables.map((d) => `- ${d}`));
  if (req.forbidden?.length) lines.push('禁改项（不得修改；发现冲突只报告）：', ...req.forbidden.map((d) => `- ${d}`));
  if (req.role) lines.push(`角色：${req.role}`);
  lines.push('当前是只读子任务：只能读取、搜索和汇报，不得修改文件、执行写命令或再委派。');
  return lines.join('\n');
}

function childPrompts(rt: DelegateRuntime, req: DelegateRequest, route?: DelegateResolvedRoute, background = false): string[] {
  return [
    rt.rules ?? '', ROLE_PROMPTS[req.role ?? ''] ?? '', route?.prompt ?? '', CHILD_PROGRESS_RULE,
    ...(background ? [BACKGROUND_CHILD_COLLAB_RULE] : []),
  ].filter(Boolean);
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

/** Abort reason set by the parent turn timer so child terminals distinguish timeout from cancellation. */
export const PARENT_TIMEOUT_REASON = 'parent-turn-timeout';

/** Terminal state for a child stopped by its parent turn: timeout when the timer fired, otherwise aborted. */
function parentAbortTerminal(signal: AbortSignal | undefined): TaskTerminal {
  if (!signal?.aborted) return 'failed';
  const reason: any = signal.reason;
  const code = typeof reason === 'string' ? reason : typeof reason?.message === 'string' ? reason.message : '';
  return code === PARENT_TIMEOUT_REASON ? 'timeout' : 'aborted';
}

function parentAbortError(signal: AbortSignal | undefined): string {
  return parentAbortTerminal(signal) === 'timeout' ? '父轮次已超时' : '父轮次已中断';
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
    /** Live public progress reported by the child through report_progress. */
    onProgress?: (text: string) => void;
  },
): Promise<DelegateOutcome> {
  const harness = host.harness;
  /** Parent-side cancellation: the child must stop when the parent turn is interrupted */
  const context = host.context ?? BACKGROUND_CONTEXT;
  const signal = host.signal;
  const planned = planDelegateRequests([req], rt);
  const plan = planned.plans[0]!;
  if (signal?.aborted) {
    return { ...outcomeMeta(req, plan.ref, plan.tier), status: 'failed', terminal: parentAbortTerminal(signal), text: '', model: '?', error: parentAbortError(signal) };
  }
  const tier: DelegateTier = plan.tier;
  const ref = plan.ref;
  if (!ref) {
    return { ...outcomeMeta(req, undefined, tier), status: 'failed', terminal: 'failed', text: '', error: plan.error ?? `${tier} 档没有配置模型`, model: '?' };
  }
  const label = `${ref.provider}/${ref.modelId}`;
  let conv: any;
  let unregisterProgress: (() => void) | undefined;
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
        instructions: childPrompts(rt, req, ref).join('\n\n'),
        extensions: [{ name: 'myos-tools' }, { name: 'myos-guard' }],
        tools: ['read', 'grep', 'find', 'ls', 'skill', 'report_progress'].map((name) => ({ name })),
      },
    } as any, context);
    if (host.onProgress) unregisterProgress = registerChildProgress(Number(conv.id), host.onProgress);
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
      // The whole child turn runs under the delegate-child identity, so a
      // budget guard can tell this same-process child from its parent.
      settled = await withDelegateChildIdentity(async () => {
        // Re-check after attribution: a parent timeout/cancel that landed
        // while recordDelegate was in flight must not admit a child turn.
        signal?.throwIfAborted();
        const sub = await conv.submit({ type: 'input', content: childTaskPrompt(req) }, context);
        if (signal?.aborted) {
          await conv.abort(BACKGROUND_CONTEXT);
          signal.throwIfAborted();
        }
        return sub.wait(context);
      });
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
      await abortChild;
    }
    if (settled?.status !== 'done') {
      // `reason` is a short code (model_error); the message says what actually went wrong
      const detail = settled?.detail ?? settled?.error?.message ?? settled?.reason ?? settled?.status ?? 'unknown';
      return {
        ...outcomeMeta(req, ref, tier), status: 'failed',
        terminal: signal?.aborted ? parentAbortTerminal(signal) : terminalOf(String(detail), settled?.status),
        text: '', model: label, conversation_id: String(conv.id),
        error: signal?.aborted ? parentAbortError(signal) : String(detail), ...await accounting(),
      };
    }
    const entry: any = await conv.commit((tx: any) => tx.entry(AssistantEntry, settled.answer), context);
    const msgs: any[] = entry?.model ?? [];
    const last = msgs[msgs.length - 1] ?? {};
    const text = (Array.isArray(last.content) ? last.content : [])
      .filter((b: any) => b?.type === 'text').map((b: any) => b.text ?? '').join('');
    // An empty/whitespace or length-truncated child answer is a failure with
    // its evidence kept, never a completed result (and never an older answer).
    const problem = assistantAnswerProblem(last, text);
    if (problem) {
      const usage = await conversationUsage(harness, conv.id);
      return {
        ...outcomeMeta(req, ref, tier), status: 'failed', terminal: 'failed', text: '',
        model: label, conversation_id: String(conv.id),
        error: `子任务回答未计为完成：${problem}`,
        usage: usage ?? last.usage ?? null,
        cost: usage ? usageCost(usage) : estimateCost(rt.models, last),
      };
    }
    // The child's own ledger: every request it made, not just the last one
    const usage = await conversationUsage(harness, conv.id);
    return {
      ...outcomeMeta(req, ref, tier), status: 'ok', terminal: 'ok', text, model: `${last.provider ?? ref.provider}/${last.model ?? ref.modelId}`,
      conversation_id: String(conv.id), usage: usage ?? last.usage ?? null,
      cost: usage ? usageCost(usage) : estimateCost(rt.models, last),
    };
  } catch (e) {
    // Cancelled or failed: the child must not keep running after its parent stopped caring
    if (conv) await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
    const message = String((e as Error)?.message ?? e).slice(0, 300);
    return {
      ...outcomeMeta(req, ref, tier), status: 'failed', terminal: signal?.aborted ? parentAbortTerminal(signal) : terminalOf(message), text: '',
      model: label, conversation_id: conv ? String(conv.id) : undefined,
      error: signal?.aborted ? parentAbortError(signal) : message,
      ...await accounting(),
    };
  } finally {
    unregisterProgress?.();
  }
}

/** The child conversation's agent change: read-only tools plus progress, and ask_parent for background jobs. */
function childAgentChange(rt: DelegateRuntime, req: DelegateRequest, ref: DelegateResolvedRoute, background = false): any {
  const names = ['read', 'grep', 'find', 'ls', 'skill', 'report_progress', ...(background ? ['ask_parent'] : [])];
  return {
    model: { provider: ref.provider, modelId: ref.modelId },
    thinkingLevel: ref.thinking,
    instructions: childPrompts(rt, req, ref, background).join('\n\n'),
    extensions: [{ name: 'myos-tools' }, { name: 'myos-guard' }],
    tools: names.map((name) => ({ name })),
  };
}

export interface DelegateSlotPlan extends DelegatePlan {
  slotKey: string;
  childConversationId?: number;
}

export type DelegateReservation =
  | { kind: 'unknown-parent' }
  | { kind: 'invalid'; errors: string[] }
  | { kind: 'route-mismatch'; errors: string[]; parentRequestId: string }
  | { kind: 'over-quota'; parentRequestId: string; used: number;
      // The request count feeds the user-facing quota refusal.
      count?: number }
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
  /** Parent session identity and home for background task attribution. */
  parentSessionId?: string;
  parentHome?: string;
  /** Hard timeout and idle reminder thresholds for background jobs. */
  backgroundLimits?: Partial<BackgroundLimits>;
}): Promise<DelegateReservation> {
  const { api, requests, rt, context } = args;
  const backgroundLimits = resolveBackgroundLimits(process.env, args.backgroundLimits ?? {});
  const planned = planDelegateRequests(requests, rt);
  if (planned.errors.length) return { kind: 'invalid', errors: planned.errors };
  if (requests.some((r) => r.background === true) && (!args.parentSessionId || !args.parentHome)) {
    return { kind: 'invalid', errors: ['后台委派缺少父会话归属，未创建子会话'] };
  }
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
    const bindings: Record<string, DelegateSlotBinding> = slotsDoc.bindings ?? {};
    const used = Number(slotsDoc.used ?? 0);
    const plans: DelegateSlotPlan[] = planned.plans.map((plan) => ({
      ...plan,
      slotKey: delegateSlotKey(parentRequestId, api.callId, plan.req, plan.index),
    }));
    // Verify every existing binding before creating or writing anything: a
    // changed route or a slot value no longer pointing at its bound child must
    // fail closed, never reuse or misdeliver a child.
    const mismatches: string[] = [];
    for (const plan of plans) {
      const binding = bindings[plan.slotKey];
      if (slots[plan.slotKey] === undefined) {
        // A binding without its slot value is an inconsistent replay state:
        // fail closed instead of minting a second child for the same slot.
        if (binding) {
          mismatches.push(`任务 ${plan.id}：重放绑定校验失败（槽位缺少子会话绑定 ${String(binding.childConversationId)}），未复用`);
        }
        continue;
      }
      if (!binding) {
        if (plan.structured) mismatches.push(`任务 ${plan.id}：重放校验失败（槽位缺少路由绑定记录），未复用`);
        continue;
      }
      const slotChildId = Number(slots[plan.slotKey]);
      const boundChildId = Number(binding.childConversationId);
      if (!Number.isInteger(slotChildId) || slotChildId <= 0 || !Number.isInteger(boundChildId) || boundChildId <= 0 || slotChildId !== boundChildId) {
        mismatches.push(`任务 ${plan.id}：重放绑定校验失败（槽位子会话 ${String(slots[plan.slotKey])} 与绑定记录 ${String(binding.childConversationId)} 不一致），未复用`);
        continue;
      }
      if (binding.route !== plan.routeLabel || binding.fingerprint !== plan.fingerprint) {
        mismatches.push(`任务 ${plan.id}：重放路由校验失败（原 ${binding.route}，现 ${plan.routeLabel}），未复用`);
        continue;
      }
      if (plan.background) {
        const boundTaskId = Number(binding.backgroundTaskId);
        if (binding.background !== true || !Number.isInteger(boundTaskId) || boundTaskId <= 0 || !binding.backgroundJobId) {
          mismatches.push(`任务 ${plan.id}：重放绑定校验失败（缺少后台任务绑定记录），未复用`);
          continue;
        }
        plan.backgroundTaskId = boundTaskId;
        plan.backgroundJobId = binding.backgroundJobId;
      } else if (binding.background === true) {
        mismatches.push(`任务 ${plan.id}：重放绑定校验失败（原为后台任务，现为前台），未复用`);
      }
    }
    if (mismatches.length) return { kind: 'route-mismatch', errors: mismatches, parentRequestId } as DelegateReservation;
    const fresh = plans.filter((p) => slots[p.slotKey] === undefined);
    if (used + fresh.length > MAX_DELEGATES_PER_RUN) {
      return { kind: 'over-quota', parentRequestId, used, count: requests.length } as DelegateReservation;
    }
    // Acquire every fresh background job document before the first table
    // write; its id is derived from the parent call so a replay finds it.
    const backgroundDocs = new Map<string, { jobId: string; doc: any }>();
    for (const plan of fresh) {
      if (!plan.background) continue;
      const jobId = backgroundJobIdFor(parentRequestId, api.callId, plan.index, plan.id);
      const doc = await tx.doc(BackgroundJobDoc, api.conversationId, jobId, null);
      backgroundDocs.set(plan.slotKey, { jobId, doc });
    }
    for (const plan of fresh) {
      if (plan.background) {
        const { jobId, doc } = backgroundDocs.get(plan.slotKey)!;
        const ref = plan.ref!;
        const now = Date.now();
        const deadlineAt = now + backgroundLimits.timeoutMs;
        const input: BackgroundDelegateInput = {
          jobId,
          parentHome: args.parentHome!,
          parentSessionId: args.parentSessionId!,
          parentConversationId: Number(api.conversationId),
          parentRunId: parentRequestId,
          callId: api.callId,
          slotKey: plan.slotKey,
          itemId: plan.id,
          index: plan.index,
          childConversationId: 0,
          prompt: childTaskPrompt(plan.req),
          tier: plan.tier,
          role: plan.req.role ?? '',
          deliverables: [...(plan.req.deliverables ?? [])],
          forbidden: [...(plan.req.forbidden ?? [])],
          requestedModel: `${ref.provider}/${ref.modelId}`,
          modelName: ref.modelName ?? '',
          thinking: ref.thinking ?? 'off',
          route: plan.routeLabel!,
          createdAt: now,
          deadlineAt,
          idleRemindMs: backgroundLimits.idleRemindMs,
        };
        // A conversation-owned background task survives the parent turn and
        // its abort; the child conversation is owned by that task so a cancel
        // cascades to the child and restart resumes the same task.
        const taskId = await tx.createTask(BackgroundDelegateTask, input, {
          ownership: { kind: 'conversation' },
          conversationId: api.conversationId,
          background: true,
        });
        const record: any = await tx.createConversation({ ownership: { kind: 'task', taskId } });
        const childId = Number(record.id);
        await configure(tx, childId as any, childAgentChange(rt, plan.req, ref, true));
        slots[plan.slotKey] = childId;
        bindings[plan.slotKey] = {
          childConversationId: childId,
          route: plan.routeLabel!,
          fingerprint: plan.fingerprint,
          id: plan.req.id ?? null,
          role: plan.req.role ?? null,
          model: ref.modelId,
          provider: ref.provider,
          thinking: ref.thinking ?? 'off',
          structured: plan.structured,
          index: plan.index,
          background: true,
          backgroundTaskId: Number(taskId),
          backgroundJobId: jobId,
        };
        plan.childConversationId = childId;
        plan.backgroundTaskId = Number(taskId);
        plan.backgroundJobId = jobId;
        Object.assign(doc, {
          jobId,
          durableTaskId: Number(taskId),
          parentSessionId: args.parentSessionId!,
          parentConversationId: Number(api.conversationId),
          parentRunId: parentRequestId,
          callId: api.callId,
          itemId: plan.id,
          index: plan.index,
          childConversationId: childId,
          role: plan.req.role ?? '',
          model: plan.routeLabel!,
          requestedModel: `${ref.provider}/${ref.modelId}`,
          modelName: ref.modelName ?? '',
          thinking: ref.thinking ?? 'off',
          deliverables: [...(plan.req.deliverables ?? [])],
          forbidden: [...(plan.req.forbidden ?? [])],
          status: 'queued',
          phase: 'submit',
          progress: '',
          progressCount: 0,
          progressLog: [],
          createdAt: now,
          updatedAt: now,
          startedAt: 0,
          endedAt: 0,
          deadlineAt,
          idleRemindMs: backgroundLimits.idleRemindMs,
          lastActivityAt: now,
          lastReminderAt: 0,
          reminderCount: 0,
          handoffSeq: 0,
          handoffs: [],
          resultText: '',
          error: '',
          notice: '',
        });
        continue;
      }
      const record: any = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
      const childId = Number(record.id);
      await configure(tx, childId as any, childAgentChange(rt, plan.req, plan.ref!));
      slots[plan.slotKey] = childId;
      bindings[plan.slotKey] = {
        childConversationId: childId,
        route: plan.routeLabel!,
        fingerprint: plan.fingerprint,
        id: plan.req.id ?? null,
        role: plan.req.role ?? null,
        model: plan.ref!.modelId,
        provider: plan.ref!.provider,
        thinking: plan.ref!.thinking ?? 'off',
        structured: plan.structured,
        index: plan.index,
      };
      plan.childConversationId = childId;
    }
    for (const plan of plans) {
      if (plan.childConversationId === undefined && slots[plan.slotKey] !== undefined) {
        plan.childConversationId = Number(slots[plan.slotKey]);
      }
    }
    slotsDoc.slots = slots;
    slotsDoc.bindings = bindings;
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
  /** Live public progress reported by the child through report_progress. */
  onProgress?: (text: string) => void;
}): Promise<DelegateOutcome> {
  const { harness, rt, plan, parent, signal, context } = args;
  const { req, tier } = plan;
  const ref = plan.ref!;
  const label = `${ref.provider}/${ref.modelId}`;
  const childId = args.childConversationId;
  const failed = async (error: string, terminal?: TaskTerminal): Promise<DelegateOutcome> => {
    const usage = await conversationUsage(harness, childId);
    return {
      ...outcomeMeta(req, ref, tier), status: 'failed', terminal: terminal ?? (signal?.aborted ? parentAbortTerminal(signal) : terminalOf(error)),
      text: '', model: label, conversation_id: String(childId), error, usage, cost: usageCost(usage),
    };
  };
  if (signal?.aborted) return failed(parentAbortError(signal), parentAbortTerminal(signal));
  let conv: any;
  let existing: any;
  try {
    conv = await harness.conversation(childId as any, context);
    if (!conv) return failed('子会话不存在（槽位绑定指向已消失的会话），未重建');
    // Replay verification: the child agent must still be configured with the
    // plan's actual route and thinking level before any existing or new turn runs.
    if (plan.structured && typeof conv.agent === 'function') {
      try {
        const agent = await conv.agent(BACKGROUND_CONTEXT);
        const actualModel = agent?.model;
        const actualThinking = String(agent?.thinkingLevel ?? 'off');
        if (!actualModel || actualModel.provider !== ref.provider || actualModel.modelId !== ref.modelId) {
          return failed(`重放路由校验失败：子会话配置 ${actualModel ? `${actualModel.provider}/${actualModel.modelId}` : '?'} 与计划 ${label} 不一致，未重投`, 'failed');
        }
        if (actualThinking !== String(ref.thinking ?? 'off')) {
          return failed(`重放路由校验失败：子会话思考档位 ${actualThinking} 与计划 ${ref.thinking ?? 'off'} 不一致，未重投`, 'failed');
        }
      } catch (e) {
        return failed(`重放路由校验失败：无法读取子会话配置（${String((e as Error)?.message ?? e).slice(0, 120)}），未重投`, 'failed');
      }
    }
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
  const unregisterProgress = args.onProgress ? registerChildProgress(childId, args.onProgress) : undefined;
  const onParentAbort = () => { abortChild ??= conv.abort(BACKGROUND_CONTEXT).catch(() => {}); };
  signal?.addEventListener('abort', onParentAbort, { once: true });
  try {
    if (existing) {
      const sub: any = await harness.submission(existing.id, context);
      if (!sub) return failed('子提交已消失，未重投');
      settled = await withDelegateChildIdentity(() => sub.wait(context));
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
      settled = await withDelegateChildIdentity(async () => {
        signal?.throwIfAborted();
        const sub: any = await conv.submit({ type: 'input', requestId: args.slotKey, content: childTaskPrompt(req) }, context);
        if (signal?.aborted) {
          await conv.abort(BACKGROUND_CONTEXT);
          signal.throwIfAborted();
        }
        return sub.wait(context);
      });
    }
  } catch (e) {
    if (conv) await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
    return failed(signal?.aborted ? parentAbortError(signal) : String((e as Error)?.message ?? e).slice(0, 300));
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    await abortChild;
    unregisterProgress?.();
  }
  if (settled?.status !== 'done') {
    const detail = String(settled?.detail ?? settled?.error?.message ?? settled?.reason ?? settled?.status ?? 'unknown');
    const terminal: TaskTerminal = signal?.aborted
      ? parentAbortTerminal(signal)
      : settled?.status === 'aborted' || /aborted/i.test(String(settled?.status)) ? 'aborted' : terminalOf(detail, settled?.status);
    return failed(signal?.aborted ? parentAbortError(signal) : detail, terminal);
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
  // Same rejection rule as the direct foreground path: an empty/whitespace
  // or length-truncated answer fails with evidence, never counts as ok.
  const problem = assistantAnswerProblem(last, text);
  if (problem) return failed(`子任务回答未计为完成：${problem}`);
  const usage = await conversationUsage(harness, childId);
  return {
    ...outcomeMeta(req, ref, tier), status: 'ok', terminal: 'ok', text, model: `${last.provider ?? ref.provider}/${last.model ?? ref.modelId}`,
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
/** The tool call's conversation, used to resolve caller ownership instead of the open session. */
export interface DelegateCaller {
  conversationId?: number;
  /** Durable tool task id of the executing call; a replay reuses it, so persisted delivery can dedupe on it. */
  toolTaskId?: number;
}

export interface DelegateHost {
  /** Runs the children and records the parent-child event (the session owns both) */
  run: (requests: DelegateRequest[], rt: DelegateRuntime, context: any, toolApi?: DelegateToolApi) => Promise<DelegateOutcome[]>;
  rt: DelegateRuntime;
  /** Query the caller's background jobs (or one job by stable id), scoped by caller ownership. */
  backgroundStatus?: (id?: string, caller?: DelegateCaller) => Promise<{ text: string; tasks: any[]; found?: boolean }>;
  /** Cancel one of the caller's background jobs; refuses foreign or unknown ids. */
  backgroundCancel?: (id: string, caller?: DelegateCaller) => Promise<{ ok: boolean; text: string; status?: string }>;
  /** Answer one pending child question once, scoped by caller ownership. */
  backgroundReply?: (id: string, seq: number, text: string, caller?: DelegateCaller) => Promise<BackgroundHandoffOutcome>;
  /** Send one proactive guidance message to a running child, scoped by caller ownership. */
  backgroundGuide?: (id: string, text: string, caller?: DelegateCaller) => Promise<BackgroundHandoffOutcome>;
}

/** Caller ownership derived from the executing tool call's conversation. */
function toolCaller(api: any): DelegateCaller | undefined {
  const conversationId = Number(api?.conversationId ?? 0);
  if (!(Number.isInteger(conversationId) && conversationId > 0)) return undefined;
  const toolTaskId = Number(api?.taskId ?? 0);
  return Number.isInteger(toolTaskId) && toolTaskId > 0 ? { conversationId, toolTaskId } : { conversationId };
}

export function createDelegateTool(opts: { runtime: () => DelegateHost | undefined }) {
  const taskItem = obj({
    id: opt(str({ description: '稳定任务 ID（同批唯一）' })),
    task: opt(str({ description: '原始需求' })),
    deliverables: opt(union([str(), arr(str())])),
    forbidden: opt(union([str(), arr(str())])),
    role: opt(str({ description: '角色（需在 profile roles 配置或有内置提示词）' })),
    model: opt(str({ description: '已配置模型名（weak / strong / 命名模型）；省略用角色默认' })),
    thinking: opt(str({ description: '思考档位：off/minimal/low/medium/high/xhigh/max' })),
  });
  const taskEntry = union([str({ description: '任务文本（旧用法）' }), taskItem]);
  return defineTool({
    name: 'delegate',
    description:
      '把独立的事交给只读子会话去做，拿回结论。旧用法传 task/tasks 字符串（默认 weak）；'
      + '结构化并行任务在 tasks 里传带 id、task、deliverables、forbidden、role、model、thinking 的对象，'
      + '角色默认模型来自 profile roles，逐项 model/thinking 必须指向已配置模型。最多 8 个。'
      + '用户明确要求独立评审时，把评审本身交给结构化 reviewer 只读子任务真实执行，不要主会话自评；普通任务不要额外委派评审。'
      + '显式传 background: true 会立即返回稳定后台任务 ID 让主会话继续，用 delegate_status / delegate_cancel 查看或停止。',
    parameters: obj({
      task: opt(union([str({ description: '一个子任务（与 tasks 二选一）' }), taskItem])),
      tasks: opt(arr(taskEntry, { description: '多个子任务（字符串或结构化对象），并行执行' })),
      tier: opt(str({ description: 'weak（默认）或 strong；升档要显式说' })),
      role: opt(str({ description: '旧字符串任务的角色：scout / researcher / reviewer 等' })),
      background: opt(bool({ description: '显式后台委派：立即返回稳定任务 ID，主会话可继续处理新输入' })),
    }),
    // Replay-safe only because execution is idempotent: every child is bound
    // to a stable slot before it is submitted, so a rerun after a crash
    // reuses the bound children and waits on their submissions instead of
    // creating or submitting again. Without that, durable would deliver an
    // interrupted error and the child's conclusion would be orphaned.
    replay: 'safe',
    execute: async (a: Record<string, unknown>, api: any, context?: any) => {
      const live = opts.runtime();
      if (!live) { api.output('委派不可用（会话还没准备好）'); return { isError: true }; }
      const normalized = normalizeDelegateArgs(a ?? {});
      if (normalized.error) { api.output(normalized.error); return { isError: true }; }
      const requests = normalized.requests;
      if (requests.length > MAX_DELEGATES_PER_RUN) {
        api.output(`一次最多 ${MAX_DELEGATES_PER_RUN} 个子任务（收到 ${requests.length}）`);
        return { isError: true };
      }
      const errors = preflightDelegateRequests(requests, live.rt);
      if (errors.length) { api.output(errors.join('\n')); return { isError: true }; }
      const started = Date.now();
      const results = await live.run(requests, live.rt, context, api);
      const body = results.map((r, i) => {
        const structured = r.id !== undefined;
        const isBg = r.status === 'background';
        const terminal = r.terminal ?? (r.status === 'ok' ? 'ok' : terminalOf(r.error));
        const word = isBg ? '已转入后台' : r.status === 'ok' ? '完成' : '失败';
        const bgBits = isBg
          ? ` · 任务ID=${r.background_job_id ?? '?'}${r.background_task_id !== undefined ? ` · 后台任务=#${r.background_task_id}` : ''}`
          : '';
        const head = structured
          ? `#${i + 1} ${word} · id=${r.id} · role=${r.role ?? '?'} · ${r.tier} · ${r.model}`
            + `${r.thinking ? ` · thinking=${r.thinking}` : ''}${isBg ? bgBits : ` · 终态=${terminal}`}`
            + `${!isBg && r.cost !== undefined ? ` · $${r.cost.toFixed(4)}` : ''}`
          : `#${i + 1} ${word} · ${r.tier} · ${r.model}`
            + `${r.role ? ` · ${r.role}` : ''}${r.thinking ? ` · thinking=${r.thinking}` : ''}${isBg ? bgBits : r.cost !== undefined ? ` · $${r.cost.toFixed(4)}` : ''}`;
        const meta: string[] = [];
        if (structured && r.deliverables?.length) meta.push(`交付物：${r.deliverables.join('、')}`);
        if (structured && r.forbidden?.length) meta.push(`禁改项：${r.forbidden.join('、')}`);
        const result = isBg
          ? `已转入后台，主会话可继续；用 delegate_status 或 /delegate status ${r.background_job_id ?? ''} 查看，用 delegate_cancel 取消。`
          : r.status === 'ok' ? r.text.trim() || '(空回答)' : `失败原因：${r.error}`;
        return [head, ...meta, result].join('\n');
      }).join('\n\n');
      api.output(body);
      // Structured detail rides in the result so events and later measurement see the same numbers
      return { delegates: results, elapsed_ms: Date.now() - started } as any;
    },
  });
}

/** Model-facing query for this session's background delegate jobs. */
export function createDelegateStatusTool(opts: { runtime: () => DelegateHost | undefined }) {
  return defineTool({
    name: 'delegate_status',
    description: '查看当前会话的后台委派任务：稳定任务 ID、状态、进度、结果引用与父归属；传 id 查看单个任务。',
    parameters: obj({
      id: opt(str({ description: '后台任务 ID（例如 bg-1234abcd）；省略列出全部' })),
    }),
    replay: 'safe',
    execute: async (a: { id?: string }, api: any) => {
      const live = opts.runtime();
      if (!live?.backgroundStatus) { api.output('后台任务查询不可用（会话还没准备好）'); return { isError: true }; }
      const caller = toolCaller(api);
      if (!caller) { api.output('无法确定调用者归属（缺少工具调用的会话），拒绝查询后台任务'); return { isError: true, tasks: [] } as any; }
      const id = typeof a?.id === 'string' ? a.id.trim() : undefined;
      const out = await live.backgroundStatus(id, caller);
      api.output(out.text || '没有后台委派任务');
      if (out.found === false) return { isError: true, tasks: out.tasks ?? [] } as any;
      return { tasks: out.tasks } as any;
    },
  });
}

/** Model-facing cancel for one background delegate job owned by this session. */
export function createDelegateCancelTool(opts: { runtime: () => DelegateHost | undefined }) {
  return defineTool({
    name: 'delegate_cancel',
    description: '停止当前会话的指定后台委派任务（按稳定任务 ID）；已终止或不属于本会话的任务不会被重复取消。',
    parameters: obj({
      id: str({ description: '后台任务 ID（例如 bg-1234abcd）' }),
    }),
    replay: 'safe',
    execute: async (a: { id?: string }, api: any) => {
      const live = opts.runtime();
      if (!live?.backgroundCancel) { api.output('后台任务取消不可用（会话还没准备好）'); return { isError: true }; }
      const caller = toolCaller(api);
      if (!caller) { api.output('无法确定调用者归属（缺少工具调用的会话），拒绝取消后台任务'); return { isError: true }; }
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      if (!id) { api.output('用法：delegate_cancel 需要后台任务 ID'); return { isError: true }; }
      const out = await live.backgroundCancel(id, caller);
      api.output(out.text);
      return { ok: out.ok, status: out.status ?? null, ...(out.ok ? {} : { isError: true }) } as any;
    },
  });
}

/** Model-facing answer to one pending background child question (task id + question sequence). */
export function createDelegateReplyTool(opts: { runtime: () => DelegateHost | undefined }) {
  return defineTool({
    name: 'delegate_reply',
    description: '回答当前会话后台子任务的一条待答复提问：按稳定任务 ID 和问题序号答复一次；已答复、已终止或不属于本会话的提问会被拒绝，不重复下发。',
    parameters: obj({
      id: str({ description: '后台任务 ID（例如 bg-1234abcd）' }),
      seq: int({ description: '问题序号（从子任务提问通知中取得）' }),
      text: str({ description: '给子任务的答复' }),
    }),
    replay: 'safe',
    execute: async (a: { id?: string; seq?: number; text?: string }, api: any) => {
      const live = opts.runtime();
      if (!live?.backgroundReply) { api.output('后台任务答复不可用（会话还没准备好）'); return { isError: true }; }
      const caller = toolCaller(api);
      if (!caller) { api.output('无法确定调用者归属（缺少工具调用的会话），拒绝答复后台任务'); return { isError: true }; }
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      const seq = Number(a?.seq);
      const text = typeof a?.text === 'string' ? a.text.trim() : '';
      if (!id || !Number.isInteger(seq) || seq <= 0 || !text) {
        api.output('用法：delegate_reply 需要 id、正整数 seq 和 text');
        return { isError: true };
      }
      const out = await live.backgroundReply(id, seq, text, caller);
      api.output(out.text);
      return { ok: out.ok, seq: out.seq ?? null, ...(out.ok ? {} : { isError: true }) } as any;
    },
  });
}

/** Model-facing proactive guidance for one running background child. */
export function createDelegateGuideTool(opts: { runtime: () => DelegateHost | undefined }) {
  return defineTool({
    name: 'delegate_guide',
    description: '向当前会话仍在运行的后台子任务发送一条引导（按稳定任务 ID 持久化并只下发一次）；已取消或已终止的任务拒收。',
    parameters: obj({
      id: str({ description: '后台任务 ID（例如 bg-1234abcd）' }),
      text: str({ description: '给子任务的引导' }),
    }),
    replay: 'safe',
    execute: async (a: { id?: string; text?: string }, api: any) => {
      const live = opts.runtime();
      if (!live?.backgroundGuide) { api.output('后台任务引导不可用（会话还没准备好）'); return { isError: true }; }
      const caller = toolCaller(api);
      if (!caller) { api.output('无法确定调用者归属（缺少工具调用的会话），拒绝引导后台任务'); return { isError: true }; }
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      const text = typeof a?.text === 'string' ? a.text.trim() : '';
      if (!id || !text) {
        api.output('用法：delegate_guide 需要 id 和 text');
        return { isError: true };
      }
      const out = await live.backgroundGuide(id, text, caller);
      api.output(out.text);
      return { ok: out.ok, seq: out.seq ?? null, ...(out.ok ? {} : { isError: true }) } as any;
    },
  });
}

/** Round-trip summary for the event stream: no prompt bodies, just what a run cost and produced */
export function delegateEventPayload(results: DelegateOutcome[]): Record<string, unknown> {
  return {
    count: results.length,
    children: results.map((r) => ({
      task: r.task.slice(0, 120), tier: r.tier, role: r.role ?? null, status: r.status,
      terminal: r.terminal ?? null, id: r.id ?? null, thinking: r.thinking ?? null,
      model: r.model, requested_model: r.requested_model ?? null, model_name: r.model_name ?? null,
      conversation_id: r.conversation_id ?? null,
      cost: r.cost ?? null, error: r.error ?? null,
      usage: r.usage ?? null,
      ...(r.background === true ? { background: true, job_id: r.background_job_id ?? null, durable_task_id: r.background_task_id ?? null } : {}),
    })),
  };
}

