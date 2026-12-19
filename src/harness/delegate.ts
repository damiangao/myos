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
  isPhysicalModelName, resolveConfiguredModel, THINKING_LEVELS,
  type ModelRef, type Profile, type ThinkingLevelName,
} from './profile.ts';
import { delegateCallTaskMeta, delegateSlotId, type TaskProgress, type TaskTerminal } from './stream.ts';
import { withDelegateChildIdentity } from './delegate-identity.ts';
import { estimateCostFromDecision, providerReportedCost, selectRoutePriority } from './routing.ts';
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
  /** Per-item route binding (policy route name); an explicit model still wins. */
  route?: string;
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
  /** Estimated cost from routing decision pricing; provider-reported cost stays in `cost`. */
  cost_estimated?: number;
  /** `provider` when cost came from the provider, `estimated` from decision pricing, `unknown` when neither is known. */
  cost_source?: 'provider' | 'estimated' | 'unknown';
  /** Sanitized routing decision metadata, when the child was routed. */
  decision?: import('./routing.ts').RoutingDecisionMeta;
  /** Non-fatal routing diagnostics (e.g. shadowed-route). */
  diagnostics?: string[];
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
  /** True when this resolution came from a routing policy route. */
  viaRoute?: boolean;
  /** Sanitized routing decision metadata, when routed. */
  decision?: import('./routing.ts').RoutingDecisionMeta;
  /** Non-fatal routing diagnostics (e.g. shadowed-route). */
  diagnostics?: string[];
}

export type DelegateRouteResolution =
  | ({ ok: true } & DelegateResolvedRoute)
  | { ok: false; error: string; /** True when a configured route failed: callers must fail closed, never fall back to static. */ configuredRoute?: boolean; /** True when the selected fixed physical role binding failed: shorthand callers must fail closed, never fall back to a tier. */ fixedRole?: boolean };

export interface DelegateRuntime {
  /** Models used for the child (same registry as the parent) */
  models: Models;
  cwd: string;
  /** Resolve a tier to a concrete model ref plus the thinking level configured for that tier */
  resolveTier: (tier: DelegateTier) => { provider: string; modelId: string; thinking?: string } | undefined;
  /** Resolve one structured item's role defaults and explicit model/thinking override */
  resolveRoute?: (req: DelegateRequest) => DelegateRouteResolution;
  /** Resolve a tier's configured route, when any (checked after role routes). */
  resolveTierRoute?: (tier: DelegateTier) => DelegateRouteResolution | undefined;
  rules?: string;
  /** Host routing hooks (Card 5): register a routed decision for per-request quota enforcement while its child runs. */
  withRoutingDecision?: (decision: import('./routing.ts').RoutingDecisionMeta, fn: () => Promise<any>, ctx?: { slotKey?: string }) => Promise<any>;
  /** Policy/ledger paths for routed background dispatch (reconstructed by the background task). */
  routingPaths?: { policyPath?: string; statePath?: string };
  /** Static route-existence check for preflight (no dynamic quota). */
  validateRoute?: (routeName: string) => string | undefined;
  /** Static per-request validation for preflight (role/model config, no quota/lease). */
  validateRequest?: (req: DelegateRequest) => string | undefined;
  /** Release a claimed first-request lease when durable commit fails. */
  releaseRoutingLease?: (decision: import('./routing.ts').RoutingDecisionMeta | undefined) => void;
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
  /** Original routing decision, reused verbatim on replay (never re-resolved). */
  decision?: import('./routing.ts').RoutingDecisionMeta;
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
    ...(ref?.decision ? { decision: ref.decision } : {}),
    ...(ref?.diagnostics?.length ? { diagnostics: [...ref.diagnostics] } : {}),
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
  // Argument identity includes the requested route only when present:
  // changing only req.route derives a different key (and fails replay
  // verification) even when the new route resolves to the same physical
  // model, while a request without a route keeps its pre-routing slot
  // identity byte-for-byte so existing bindings remain replayable.
  const hasRoute = req.route !== undefined && req.route !== null;
  const payload = isStructuredRequest(req)
    ? [req.task, req.tier ?? null, req.tierExplicit ?? null, req.role ?? null, req.id ?? null, req.deliverables ?? null, req.forbidden ?? null, req.model ?? null, req.thinking ?? null, ...(hasRoute ? [req.route] : []), background]
    : [req.task, req.tier ?? 'weak', req.tierExplicit ?? null, req.role ?? null, ...(hasRoute ? [req.route] : []), background];
  const digest = createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
  return `delegate:${parentRequestId}:${callId}:${index}:${digest}`;
}

/** Alternate slot key used by an interim format that always included the
 * route slot (even when null). Replay lookup tries it when the primary
 * (legacy-preserving) key finds no binding, so bindings written by that
 * format are still found and verified instead of minting a second child. */
export function delegateSlotKeyAlternate(parentRequestId: string, callId: string, req: DelegateRequest, index: number): string | undefined {
  if (req.route !== undefined && req.route !== null) return undefined;
  const background = req.background === true ? true : null;
  const payload = isStructuredRequest(req)
    ? [req.task, req.tier ?? null, req.tierExplicit ?? null, req.role ?? null, req.id ?? null, req.deliverables ?? null, req.forbidden ?? null, req.model ?? null, req.thinking ?? null, null, background]
    : [req.task, req.tier ?? 'weak', req.tierExplicit ?? null, req.role ?? null, null, background];
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return `delegate:${parentRequestId}:${callId}:${index}:${digest}`;
}

export function isStructuredRequest(req: DelegateRequest): boolean {
  return Boolean(req.structured || req.id !== undefined || req.model !== undefined || req.thinking !== undefined || req.route !== undefined || req.deliverables !== undefined || req.forbidden !== undefined);
}

/** Route one structured item from its role default and explicit model/thinking overrides. */
export function resolveDelegateRoute(
  req: Pick<DelegateRequest, 'role' | 'model' | 'thinking'> & Partial<Pick<DelegateRequest, 'tier' | 'tierExplicit' | 'route'>>,
  ctx: {
    profile: Profile; originalProfile?: Profile; models?: Models; tiers?: Partial<Record<'weak' | 'strong' | 'local', ModelRef | null>>;
    routingResolve?: (routeName: string, thinking?: string) => import('./routing.ts').RoutingResolveResult;
    credentialAvailable?: (account: string, provider: string) => boolean;
    now?: () => number;
  },
): DelegateRouteResolution {
  const originalProfile = ctx.originalProfile ?? ctx.profile;
  const profile: Profile = ctx.tiers
    ? { ...ctx.profile, tiers: { ...ctx.profile.tiers, ...ctx.tiers } as Profile['tiers'] }
    : ctx.profile;
  const role = req.role?.trim();
  if (!role) return { ok: false, error: '结构化任务缺少 role' };
  const roleDef = profile.roles?.[role];
  const builtin = ROLE_PROMPTS[role];
  if (!roleDef && !builtin && !req.route?.trim()) return { ok: false, error: `未知角色：${role}` };
  const explicitModel = req.model?.trim();
  const roleModel = roleDef?.model?.trim();
  const tierName = req.tier as 'weak' | 'strong' | 'local' | undefined;
  const tierExplicit = !!(tierName && (req.tierExplicit ?? req.tier !== undefined));
  const tierRouteForTier = tierName ? profile.routing?.tierRoutes?.[tierName] : undefined;
  const perTaskRoute = req.route?.trim() || undefined;
  const roleRoute = roleDef?.route?.trim() || undefined;
  // Single spending-boundary precedence (routing.selectRoutePriority):
  // explicit model > explicit tier (tierRoute or static, never role/recipe
  // route) > per-task route > physical role model > role route >
  // tierRoute > static. A role route shadowed by its own concrete model
  // is never resolved.
  const roleModelPhysical = Boolean(roleModel && isPhysicalModelName(profile, roleModel));
  const priority = selectRoutePriority({
    explicitModel, tier: tierName, tierExplicit,
    perTaskRoute, roleRoute, tierRoute: tierRouteForTier, roleModel, roleModelPhysical,
  });
  // Fixed-role failures must fail closed on every caller path: only when
  // the physical role model is the selected source (no explicit override).
  const fixedRole = Boolean(roleModelPhysical && !explicitModel && !tierExplicit && priority.kind === 'role-model-static');
  const fail = (error: string): DelegateRouteResolution => ({ ok: false, error, ...(fixedRole ? { fixedRole: true } : {}) });
  const routeName = priority.routeName;
  const diagnostics: string[] = [];
  if (priority.kind === 'explicit-model' && priority.shadowedRoutes.length) {
    diagnostics.push(`shadowed-route: explicit model ${explicitModel} wins over route ${priority.shadowedRoutes.join(',')}`);
  } else if (priority.kind === 'role-model-static' && priority.shadowedRoutes.length) {
    diagnostics.push(`shadowed-route: role ${role} concrete model ${roleModel} wins over route ${priority.shadowedRoutes.join(',')}`);
  } else if ((priority.kind === 'explicit-tier-route' || priority.kind === 'explicit-tier-static') && priority.shadowedRoutes.length) {
    diagnostics.push(`shadowed-route: explicit tier wins over route ${priority.shadowedRoutes.join(',')}`);
  }
  if (routeName) {
    let routed: import('./routing.ts').RoutingResolveResult;
    if (ctx.routingResolve) routed = ctx.routingResolve(routeName, req.thinking?.trim() || undefined);
    else {
      // Imported lazily to keep this module's static surface unchanged for
      // profiles without routing; the adapter itself stays side-effect free
      // until a route is actually bound.
      const routing = (globalThis as any).__myosRoutingForTest as typeof import('./routing.ts') | undefined;
      routed = routing
        ? routing.resolveRoutingRoute(profile, routeName, { models: ctx.models, credentialAvailable: ctx.credentialAvailable, now: ctx.now, thinking: req.thinking?.trim() || undefined })
        : { ok: false, error: `route ${routeName} 无法解析：尚未接入路由运行时`, diagnostics: [] };
    }
    if (!routed.ok || !routed.decision) return { ok: false, error: routed.error ?? `route ${routeName} 无法解析`, configuredRoute: true };
    const d = routed.decision;
    const physicalProvider = (d as any).providerId ?? d.provider;
    return {
      ok: true, provider: physicalProvider, modelId: d.model, thinking: d.thinking, modelName: routeName,
      viaRoute: true, decision: { route: d.route, offer: d.offer, provider: d.provider, ...((d as any).providerId ? { providerId: (d as any).providerId } : {}), account: d.account, model: d.model, thinking: d.thinking, ...(d.price ? { price: d.price } : {}), priceFactor: d.priceFactor, policyRev: d.policyRev, ...(d.limit ? { limit: d.limit } : {}), ...((d as any).firstRequestId ? { firstRequestId: (d as any).firstRequestId } : {}), reasons: d.reasons.map((r) => `${r.code}: ${r.message}`) },
      // Routed roles keep their custom instructions exactly like static
      // resolution does (childPrompts consumes route.prompt).
      ...(roleDef?.prompt?.trim() ? { prompt: roleDef.prompt.trim() } : {}),
      diagnostics: [...diagnostics, ...routed.diagnostics],
    };
  }
  // Explicit tier with no tierRoute, or a shadowed role, resolves to the
  // static concrete tier/model below (never to the role route).
  const modelName = explicitModel || (tierExplicit && tierName ? tierName : undefined) || roleModel || (tierName ? tierName : undefined);
  if (!modelName) return fail(`角色 ${role} 未配置默认模型，任务也未指定 model`);
  // Direct physical names resolve against the original registration set so
  // a tier override cannot unregister a fixed role whose physical model
  // was only registered via the original tier. Tier aliases and named
  // aliases keep using the effective profile so an override moves them.
  const lookupProfile = isPhysicalModelName(profile, modelName) ? originalProfile : profile;
  const configured = resolveConfiguredModel(lookupProfile, modelName);
  if (!configured) return fail(`未配置的模型：${modelName}（角色 ${role}）`);
  const ref = configured.ref;
  const explicitThinking = req.thinking?.trim();
  const roleThinking = roleDef?.thinking?.trim();
  // An explicit static tier keeps its own tier thinking: a fixed role's
  // thinking (e.g. high) must not leak into an explicit weak/strong pick.
  // A legal manual thinking level still wins over both.
  const tierStatic = Boolean(tierExplicit && tierName && !explicitModel);
  const preferred = explicitThinking
    || ((explicitModel || tierStatic) ? (ref.thinking ?? 'off') : (roleThinking ?? ref.thinking ?? 'off'));
  if (!THINKING_LEVELS.includes(preferred as ThinkingLevelName)) {
    return fail(`思考档位无效：${preferred}（可用：${THINKING_LEVELS.join(' / ')}）`);
  }
  const declared = ref.thinkingLevels?.length ? new Set<string>(ref.thinkingLevels) : undefined;
  if (declared && !declared.has(preferred)) {
    return fail(`思考档位 ${preferred} 不受模型 ${ref.provider}/${ref.model} 支持（可用：${[...declared].join(' / ')}）`);
  }
  if (ctx.models) {
    const active = ctx.models.getModel(ref.provider, ref.model);
    if (!active) return fail(`模型不可用：${ref.provider}/${ref.model}`);
    // Non-reasoning models support only `off`; never accept an unsupported level.
    const levels = getSupportedThinkingLevels(active);
    if (levels.length && !levels.includes(preferred as any)) {
      return fail(`思考档位 ${preferred} 不受模型 ${ref.provider}/${ref.model} 支持（可用：${levels.join(' / ')}）`);
    }
  }
  return {
    ok: true,
    provider: ref.provider,
    modelId: ref.model,
    thinking: preferred,
    modelName: configured.name,
    ...(roleDef?.prompt?.trim() ? { prompt: roleDef.prompt.trim() } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

export interface DelegatePlan {
  req: DelegateRequest;
  index: number;
  tier: DelegateTier;
  structured: boolean;
  id: string;
  ref?: DelegateResolvedRoute;
  decision?: import('./routing.ts').RoutingDecisionMeta;
  diagnostics?: string[];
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

function delegateFingerprintLegacy(req: DelegateRequest, ref: DelegateResolvedRoute): string {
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
    requestedRoute: req.route ?? null,
    background: req.background === true,
    route: `${ref.provider}/${ref.modelId}@${ref.thinking ?? 'off'}`,
  })).digest('hex');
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
    // Requested route is part of argument identity only when present: a
    // changed route that resolves to the same physical model still fails
    // replay verification, while routeless requests keep their legacy
    // fingerprint so old bindings verify unchanged.
    ...(req.route !== undefined && req.route !== null ? { requestedRoute: req.route } : {}),
    background: req.background === true,
    route: `${ref.provider}/${ref.modelId}@${ref.thinking ?? 'off'}`,
  })).digest('hex');
}

/** Resolve every request's concrete route/slot identity before any durable write.
 * `reuse` supplies the original routed resolution for replayed slots: a
 * replay must reuse the stored decision even if time/quota/policy changed. */
export function planDelegateRequests(
  requests: DelegateRequest[],
  rt: DelegateRuntime,
  opts?: { reuse?: (req: DelegateRequest, index: number) => DelegateResolvedRoute | undefined },
): DelegatePlanResult {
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
      const reused = !error ? opts?.reuse?.(req, index) : undefined;
      if (!error && reused) {
        ref = reused;
      } else if (!error) {
        if (!rt || typeof rt.resolveRoute !== 'function') {
          error = `结构化任务 ${id} 无法路由：当前运行时未配置角色路由`;
        } else {
          const resolved = rt.resolveRoute(req);
          if (!resolved) error = `结构化任务 ${id} 无法路由`;
          else if (resolved.ok) ref = { provider: resolved.provider, modelId: resolved.modelId, thinking: resolved.thinking ?? 'off', modelName: resolved.modelName, prompt: resolved.prompt, viaRoute: resolved.viaRoute, decision: resolved.decision, diagnostics: resolved.diagnostics };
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
      const reusedLegacy = !error ? opts?.reuse?.(req, index) : undefined;
      if (!error && reusedLegacy) {
        ref = reusedLegacy;
        roleRouted = true;
      } else if (!error && req.role?.trim() && rt && typeof rt.resolveRoute === 'function') {
        const resolvedRoute = rt.resolveRoute(req);
        // An explicit tier keeps winning over role defaults, but a tier
        // route configured for that tier is honored (viaRoute).
        if (resolvedRoute?.ok && (!explicitTier || resolvedRoute.viaRoute)) {
          ref = { provider: resolvedRoute.provider, modelId: resolvedRoute.modelId, thinking: resolvedRoute.thinking ?? 'off', modelName: resolvedRoute.modelName, prompt: resolvedRoute.prompt, viaRoute: resolvedRoute.viaRoute, decision: resolvedRoute.decision, diagnostics: resolvedRoute.diagnostics };
          roleRouted = true;
        } else if (resolvedRoute && !resolvedRoute.ok && ((resolvedRoute as any).configuredRoute || ((resolvedRoute as any).fixedRole && !explicitTier))) {
          // A configured route or fixed physical role that is unavailable
          // fails closed: never silently fall back to the static tier route.
          // An explicit tier above already wins, so it may still use the tier.
          error = (resolvedRoute as any).error ?? `任务 ${id} 无法路由`;
        } else if (!explicitTier && (req.model?.trim() || req.thinking?.trim())) {
          // An explicit model/thinking override that cannot be honored
          // must fail, never silently fall back to the tier route.
          error = (resolvedRoute as any)?.error ?? `任务 ${id} 无法路由`;
        }
      }
      if (!error && !ref && rt && typeof rt.resolveTierRoute === 'function') {
        const tierRouted = rt.resolveTierRoute(tier);
        if (tierRouted) {
          if (tierRouted.ok) ref = { provider: tierRouted.provider, modelId: tierRouted.modelId, thinking: tierRouted.thinking ?? 'off', modelName: tierRouted.modelName, viaRoute: tierRouted.viaRoute, decision: tierRouted.decision, diagnostics: tierRouted.diagnostics };
          else error = tierRouted.error;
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
      ...(ref?.decision ? { decision: ref.decision } : {}),
      ...(ref?.diagnostics?.length ? { diagnostics: ref.diagnostics } : {}),
      ...(ref ? { routeLabel: `${ref.provider}/${ref.modelId}@${ref.thinking ?? 'off'}`, fingerprint: delegateFingerprint(req, ref) } : { fingerprint: '' }),
      ...(error ? { error } : {}),
    };
  });
  for (const plan of plans) if (plan.error) errors.push(plan.error);
  return { plans, errors };
}

/** Structural preflight only: ids, fields and static role/model shape.
 * Dynamic quota/health and current route existence must not be checked
 * here: reserveDelegateSlots reads stored bindings first, reuses them
 * verbatim, and only then applies fresh policy checks. Checking the
 * current policy here would reject a replay whose stored route was
 * since renamed or deleted, and would reject roleless legacy tasks
 * that have no role to validate. Fresh route existence/quota/lease
 * admission is enforced at durable reserve time instead. */
export function preflightDelegateRequests(requests: DelegateRequest[], rt: DelegateRuntime, opts?: { deferConfigValidation?: boolean }): string[] {
  const seen = new Set<string>();
  const errors: string[] = [];
  // Final ids include synthesized legacy slot labels: a custom id equal
  // to a legacy slot label is a duplicate, not a second identity.
  requests.forEach((req, index) => {
    const structured = isStructuredRequest(req);
    const finalId = structured ? (typeof req.id === 'string' ? req.id.trim() : '') : delegateSlotId(index);
    if (finalId) {
      if (seen.has(finalId)) errors.push(`重复的任务 ID：${finalId}`);
      else seen.add(finalId);
    }
    if (!structured) return;
    if (!req.id?.trim()) errors.push('结构化任务缺少稳定 id');
    if (!req.role?.trim()) errors.push(`结构化任务 ${req.id ?? '?'} 缺少 role`);
    if (req.route !== undefined && !req.route?.trim()) errors.push(`结构化任务 ${req.id ?? '?'} 的 route 无效`);
  });
  // Static role/model validation without dynamic quota or lease claims:
  // hosts with routing provide validateRequest; legacy runtimes without
  // routing fall back to planning (which for them is purely static).
  // Only structured tasks carry a role: roleless legacy delegation
  // (delegate({task:'x'})) must never be rejected for missing role.
  // Deferred mode (the delegate tool path): configuration-dependent
  // validation is skipped here so reserveDelegateSlots can read stored
  // bindings first; fresh requests still fail closed during planning.
  if (opts?.deferConfigValidation) return errors;
  if (typeof rt.validateRequest === 'function') {
    for (const req of requests) {
      if (!isStructuredRequest(req)) continue;
      const problem = rt.validateRequest(req);
      if (problem && !errors.includes(problem)) errors.push(problem);
    }
  } else if (rt && typeof rt.resolveRoute === 'function') {
    const planned = planDelegateRequests(requests, rt);
    // Preflight must stay pure: planning may claim a first-request lease
    // on hosts whose resolver does, so release every lease it claimed.
    for (const plan of planned.plans) {
      if (plan.decision?.firstRequestId) {
        try { rt.releaseRoutingLease?.(plan.decision); } catch { /* lease expiry is the backstop */ }
      }
    }
    for (const e of planned.errors) {
      // Dynamic quota/lease/route-existence failures are not preflight
      // errors: they are decided at durable reserve time against stored
      // bindings first, so a replay whose route was since deleted still
      // reuses its stored decision. Fresh failures still fail closed
      // there. Static role/model errors remain preflight errors.
      if (/没有可用候选|quota exhausted|first-lease|未知 route|无法解析/i.test(e)) continue;
      if (!errors.includes(e)) errors.push(e);
    }
  }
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
    const route = obj.route === undefined ? undefined : typeof obj.route === 'string' ? obj.route.trim() : '';
    if (obj.route !== undefined && !route) errors.push(`结构化任务 ${id} 的 route 无效`);
    requests.push({
      task, tier, tierExplicit, role, id, structured: true,
      ...(background ? { background: true } : {}),
      ...(deliverables !== undefined ? { deliverables } : {}),
      ...(forbidden !== undefined ? { forbidden } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      ...(route ? { route } : {}),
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
  const releaseLease = () => {
    try { rt.releaseRoutingLease?.(plan.decision); } catch { /* lease expiry is the backstop */ }
  };
  if (signal?.aborted) {
    releaseLease();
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
      // Routed children additionally run under per-request quota enforcement.
      settled = await withRouting(rt, plan.decision, () => withDelegateChildIdentity(async () => {
        // Re-check after attribution: a parent timeout/cancel that landed
        // while recordDelegate was in flight must not admit a child turn.
        signal?.throwIfAborted();
        const sub = await conv.submit({ type: 'input', content: childTaskPrompt(req) }, context);
        if (signal?.aborted) {
          await conv.abort(BACKGROUND_CONTEXT);
          signal.throwIfAborted();
        }
        return sub.wait(context);
      }));
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
      await abortChild;
    }
    if (settled?.status !== 'done') {
      // Non-throwing failure: compensate an undispatched first lease
      // (release is a no-op once dispatched, so this cannot free a send).
      releaseLease();
      // `reason` is a short code (model_error); the message says what actually went wrong
      const detail = settled?.detail ?? settled?.error?.message ?? settled?.reason ?? settled?.status ?? 'unknown';
      const acc = await accounting();
      return withDecisionCosts({
        ...outcomeMeta(req, ref, tier), status: 'failed',
        terminal: signal?.aborted ? parentAbortTerminal(signal) : terminalOf(String(detail), settled?.status),
        text: '', model: label, conversation_id: String(conv.id),
        error: signal?.aborted ? parentAbortError(signal) : String(detail), ...acc,
      }, acc.usage, rt.models, plan.decision);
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
      releaseLease();
      const usage = await conversationUsage(harness, conv.id);
      return withDecisionCosts({
        ...outcomeMeta(req, ref, tier), status: 'failed', terminal: 'failed', text: '',
        model: label, conversation_id: String(conv.id),
        error: `子任务回答未计为完成：${problem}`,
        usage: usage ?? last.usage ?? null,
        cost: usage ? usageCost(usage) : estimateCost(rt.models, last),
      }, usage ?? last.usage, rt.models, plan.decision);
    }
    // The child's own ledger: every request it made, not just the last one
    const usage = await conversationUsage(harness, conv.id);
    return withDecisionCosts({
      ...outcomeMeta(req, ref, tier), status: 'ok', terminal: 'ok', text, model: `${last.provider ?? ref.provider}/${last.model ?? ref.modelId}`,
      conversation_id: String(conv.id), usage: usage ?? last.usage ?? null,
      cost: usage ? usageCost(usage) : estimateCost(rt.models, last),
    }, usage ?? last.usage, rt.models, plan.decision);
  } catch (e) {
    // Cancelled or failed: the child must not keep running after its parent stopped caring
    releaseLease();
    if (conv) await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
    const message = String((e as Error)?.message ?? e).slice(0, 300);
    const acc = await accounting();
    return withDecisionCosts({
      ...outcomeMeta(req, ref, tier), status: 'failed', terminal: signal?.aborted ? parentAbortTerminal(signal) : terminalOf(message), text: '',
      model: label, conversation_id: conv ? String(conv.id) : undefined,
      error: signal?.aborted ? parentAbortError(signal) : message,
      ...acc,
    }, acc.usage, rt.models, plan.decision);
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
  // Replay reuse: read existing bindings first (read-only commit) so a
  // replayed slot reuses its stored routing decision verbatim, even if the
  // current time, quota or policy would now choose differently. This read
  // creates nothing and reserves nothing.
  let reuseMap = new Map<number, DelegateResolvedRoute>();
  try {
    const peek: any = await api.commit(async (tx: any) => {
      const live: any = await tx.doc(LiveDoc, api.conversationId);
      const inputs: any[] = live?.run?.inputs ?? [];
      const requestIds = new Set<string>();
      for (const inputId of inputs) {
        const rec: any = await tx.submission(inputId);
        if (rec?.requestId) requestIds.add(String(rec.requestId));
      }
      if (requestIds.size !== 1) return undefined;
      const parentRequestId = [...requestIds][0]!;
      const slotsDoc: any = await tx.doc(DelegateSlotsDoc, api.conversationId, parentRequestId, parentRequestId);
      return { parentRequestId, bindings: (slotsDoc.bindings ?? {}) as Record<string, DelegateSlotBinding>, slots: (slotsDoc.slots ?? {}) as Record<string, number> };
    }, context);
    if (peek) {
      requests.forEach((req, index) => {
        // Stored bindings are read before any config-dependent validation:
        // a replay reuses them verbatim even if the role/route config has
        // since changed. The legacy-preserving primary key is tried first,
        // then the interim always-with-route-slot key; an explicit route
        // never falls back to a routeless binding.
        const keys = [delegateSlotKey(peek.parentRequestId, api.callId, req, index), delegateSlotKeyAlternate(peek.parentRequestId, api.callId, req, index)].filter((k): k is string => Boolean(k));
        for (const slotKey of keys) {
          const binding = peek.bindings[slotKey];
          if (!binding || peek.slots[slotKey] === undefined) continue;
          if (binding.decision?.policyRev && binding.decision.offer) {
            reuseMap.set(index, {
              provider: (binding.decision as any).providerId ?? binding.decision.provider, modelId: binding.decision.model, thinking: binding.decision.thinking,
              modelName: binding.decision.route, viaRoute: true, decision: binding.decision,
            });
          } else if (binding.provider && binding.model) {
            // Static (unrouted) replays also reuse their stored physical
            // ref, so a role removed after dispatch cannot block replay.
            reuseMap.set(index, {
              provider: binding.provider, modelId: binding.model, thinking: binding.thinking ?? 'off',
              modelName: binding.route, viaRoute: false,
            });
          }
          break;
        }
      });
    }
  } catch { /* a failed peek falls through to fresh planning; the atomic commit still verifies bindings */ }
  const planned = planDelegateRequests(requests, rt, {
    reuse: (_req, index) => reuseMap.get(index),
  });
  // First-request leases claimed during fresh planning are compensated
  // (released as unsent) whenever the durable commit does not bind them.
  const releaseFreshLeases = () => {
    for (const plan of planned.plans) {
      if (plan.decision?.firstRequestId && !reuseMap.has(plan.index)) {
        try { rt.releaseRoutingLease?.(plan.decision); } catch { /* lease expiry is the backstop */ }
      }
    }
  };
  if (planned.errors.length) { releaseFreshLeases(); return { kind: 'invalid', errors: planned.errors }; }
  if (requests.some((r) => r.background === true) && (!args.parentSessionId || !args.parentHome)) {
    releaseFreshLeases();
    return { kind: 'invalid', errors: ['后台委派缺少父会话归属，未创建子会话'] };
  }
  let committed: DelegateReservation;
  try {
    committed = await api.commit(async (tx: any) => {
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
    const plans: DelegateSlotPlan[] = planned.plans.map((plan) => {
      // Resolve against stored bindings under either slot identity format
      // (legacy-preserving primary, interim alternate); fresh slots use the
      // primary key. An explicit route never resolves to a routeless key.
      const primary = delegateSlotKey(parentRequestId, api.callId, plan.req, plan.index);
      const alternate = delegateSlotKeyAlternate(parentRequestId, api.callId, plan.req, plan.index);
      const slotKey = alternate && bindings[alternate] !== undefined ? alternate : primary;
      return { ...plan, slotKey };
    });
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
      if (binding.decision && (!binding.decision.policyRev || !binding.decision.offer || !binding.decision.account)) {
        mismatches.push(`任务 ${plan.id}：重放路由校验失败（存储决策不完整：缺少 policyRev/offer/account），未复用`);
        continue;
      }
      const fingerprintOk = binding.fingerprint === plan.fingerprint
        || (plan.ref !== undefined && binding.fingerprint === delegateFingerprintLegacy(plan.req, plan.ref));
      if (binding.route !== plan.routeLabel || !fingerprintOk) {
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
          ...(plan.decision ? { decision: plan.decision } : {}),
          ...(rt.routingPaths?.policyPath ? { policyPath: rt.routingPaths.policyPath } : {}),
          ...(rt.routingPaths?.statePath ? { statePath: rt.routingPaths.statePath } : {}),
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
          ...(plan.decision ? { decision: plan.decision } : {}),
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
        ...(plan.decision ? { decision: plan.decision } : {}),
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
  } catch (e) {
    releaseFreshLeases();
    throw e;
  }
  if (committed.kind !== 'ready') releaseFreshLeases();
  return committed;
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
  const releaseLease = () => {
    // Confirmed-unsent lease compensation: release is a no-op once the
    // lease is dispatched/settled (the governor refuses to free a sent
    // claim), so this is safe on every failed path, including after sends.
    try { rt.releaseRoutingLease?.(plan.decision); } catch { /* lease expiry is the backstop */ }
  };
  const failed = async (error: string, terminal?: TaskTerminal): Promise<DelegateOutcome> => {
    releaseLease();
    const usage = await conversationUsage(harness, childId);
    return withDecisionCosts({
      ...outcomeMeta(req, ref, tier), status: 'failed', terminal: terminal ?? (signal?.aborted ? parentAbortTerminal(signal) : terminalOf(error)),
      text: '', model: label, conversation_id: String(childId), error, usage, cost: usageCost(usage),
    }, usage, rt.models, plan.decision);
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
      // Settled submissions (done/unanswered) are replayable previews:
      // waiting on them returns immediately with no new send. An
      // unsettled (queued/placed) submission under a limited decision is
      // interrupted foreground work whose per-request guard cannot be
      // proven after the interruption, so it is refused here — before any
      // wait/resume or new submit — with zero new sends. The child
      // conversation is aborted so the scheduler does not run the placed
      // submission after this slot returns failed. This is a delegate-point
      // refusal, not a cross-crash per-HTTP guarantee: it does not claim
      // to undo sends a scheduler race may already have started before
      // this check (Phase 1 narrowed scope).
      const existingStatus = (existing as any)?.status;
      const existingSettled = existingStatus === 'done' || existingStatus === 'unanswered';
      if (plan.decision?.limit && !existingSettled) {
        await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
        return failed(`有限额 route ${plan.decision.route}/${plan.decision.offer} 中断的前台 generation 未完成（submission ${String(existingStatus ?? 'unknown')}），拒绝恢复续行，未发送新请求`, 'failed');
      }
      const sub: any = await harness.submission(existing.id, context);
      if (!sub) return failed('子提交已消失，未重投');
      settled = await withRouting(rt, plan.decision, () => withDelegateChildIdentity(() => sub.wait(context)), { slotKey: args.slotKey });
      // Note: a replayed slot reuses its stored decision; waiting on a
      // settled existing submission sends no new provider request, so no
      // new reservation is made (the wrapper only reserves per actual send).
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
      settled = await withRouting(rt, plan.decision, () => withDelegateChildIdentity(async () => {
        signal?.throwIfAborted();
        const sub: any = await conv.submit({ type: 'input', requestId: args.slotKey, content: childTaskPrompt(req) }, context);
        if (signal?.aborted) {
          await conv.abort(BACKGROUND_CONTEXT);
          signal.throwIfAborted();
        }
        return sub.wait(context);
      }), { slotKey: args.slotKey });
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
  return withDecisionCosts({
    ...outcomeMeta(req, ref, tier), status: 'ok', terminal: 'ok', text, model: `${last.provider ?? ref.provider}/${last.model ?? ref.modelId}`,
    conversation_id: String(childId), usage: usage ?? last.usage ?? null,
    cost: usage ? usageCost(usage) : estimateCost(rt.models, last),
  }, usage ?? last.usage, rt.models, plan.decision);
}

/** Durable keeps one usage ledger per conversation: sum its buckets.
 * Cost provenance is preserved per bucket (model vs tool): provider-reported
 * totals (explicit `totalFromProvider === true`) are summed separately from
 * catalog estimates, and a ledger with no numeric cost stays unknown (no
 * cost.total) instead of an initial zero. The returned total keeps the
 * merged aggregate existing consumers read; the `modelUsage`/`toolUsage`
 * subtotals keep each bucket's tokens and cost provenance so decision
 * pricing can reprice model usage without repricing tool usage. */
export async function conversationUsage(harness: any, conversationId: any): Promise<any | undefined> {
  try {
    const state: any = await harness.snapshot(UsageDoc, conversationId, BACKGROUND_CONTEXT);
    if (!state) return undefined;
    const aggregateBucket = (entries: any[]) => {
      const usage: any = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0, totalFromProvider: false } };
      let hasCost = false;
      let providerCost = 0;
      let providerSeen = false;
      let estimatedSeen = false;
      let rawTotalTokens = 0;
      for (const u of entries) {
        usage.input += u?.input ?? 0; usage.output += u?.output ?? 0;
        usage.cacheRead += u?.cacheRead ?? 0; usage.cacheWrite += u?.cacheWrite ?? 0;
        rawTotalTokens += u?.totalTokens ?? ((u?.input ?? 0) + (u?.output ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0));
        const c = u?.cost?.total;
        if (typeof c === 'number' && Number.isFinite(c)) {
          hasCost = true;
          usage.cost.total += c;
          if (u?.cost?.totalFromProvider === true) { providerSeen = true; providerCost += c; }
          else estimatedSeen = true;
        }
      }
      if (!hasCost) {
        delete usage.cost.total;
        delete usage.cost.totalFromProvider;
      } else {
        // Provider-reported only when every contributing cost is provider:
        // a mixed total contains estimates and must not be labeled provider.
        usage.cost.totalFromProvider = providerSeen && !estimatedSeen;
        if (providerSeen && estimatedSeen) {
          usage.cost.providerTotal = providerCost;
          usage.cost.estimatedTotal = usage.cost.total - providerCost;
        }
      }
      usage.totalTokens = rawTotalTokens || (usage.input + usage.output + usage.cacheRead + usage.cacheWrite);
      return { usage, hasCost, providerSeen, estimatedSeen, providerCost, rawTotalTokens };
    };
    const models = aggregateBucket(Object.values(state.models ?? {}) as any[]);
    const tools = aggregateBucket(Object.values(state.tools ?? {}) as any[]);
    const total: any = {
      input: models.usage.input + tools.usage.input,
      output: models.usage.output + tools.usage.output,
      cacheRead: models.usage.cacheRead + tools.usage.cacheRead,
      cacheWrite: models.usage.cacheWrite + tools.usage.cacheWrite,
      totalTokens: 0,
      cost: { total: 0, totalFromProvider: false },
      modelUsage: models.usage,
      toolUsage: tools.usage,
    };
    total.totalTokens = (models.rawTotalTokens + tools.rawTotalTokens) || (total.input + total.output + total.cacheRead + total.cacheWrite);
    if (!(models.hasCost || tools.hasCost)) {
      delete total.cost.total;
      delete total.cost.totalFromProvider;
      return total;
    }
    total.cost.total = (typeof models.usage.cost.total === 'number' ? models.usage.cost.total : 0)
      + (typeof tools.usage.cost.total === 'number' ? tools.usage.cost.total : 0);
    const providerSeen = models.providerSeen || tools.providerSeen;
    const estimatedSeen = models.estimatedSeen || tools.estimatedSeen;
    total.cost.totalFromProvider = providerSeen && !estimatedSeen;
    if (providerSeen && estimatedSeen) {
      total.cost.providerTotal = models.providerCost + tools.providerCost;
      total.cost.estimatedTotal = total.cost.total - total.cost.providerTotal;
    }
    return total;
  } catch { return undefined; }
}

/** Numeric total cost regardless of provenance (catalog estimate fallback). */
function usageCost(usage: any): number | undefined {
  const total = usage?.cost?.total;
  return typeof total === 'number' ? total : undefined;
}

/** Attach decision metadata and split cost by bucket provenance (once).
 * Only `totalFromProvider === true` evidence counts as provider-reported;
 * decision/catalog totals are estimates, and missing cost stays unknown.
 * Model and tool usage are priced separately: input without a bucket
 * split (assistant entry usage) is model usage only. */
function withDecisionCosts(outcome: DelegateOutcome, usage: any, models: Models, decision: import('./routing.ts').RoutingDecisionMeta | undefined): DelegateOutcome {
  if (!decision) return outcome;
  const bucketed = usage?.modelUsage !== undefined && usage?.toolUsage !== undefined;
  const modelUsage = usage?.modelUsage ?? usage;
  const toolUsage = usage?.toolUsage;
  const tokensOf = (u: any) => (u?.input ?? 0) + (u?.output ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
  const portionsOf = (u: any) => ({
    provider: providerReportedCost(u) ?? (typeof u?.cost?.providerTotal === 'number' ? u.cost.providerTotal : undefined),
    estimated: typeof u?.cost?.estimatedTotal === 'number' ? u.cost.estimatedTotal : undefined,
    catalog: typeof u?.cost?.total === 'number' ? u.cost.total : undefined,
  });
  // Model portion: provider evidence (including an explicitly reported
  // zero) stays provider and is never replaced by an estimate. Wholly
  // non-provider model usage is repriced from decision pricing (price x
  // factor, once): the catalog total without the route factor must not
  // win, and a missing offer price stays unknown (a catalog 0 must not
  // mask it). A model bucket mixed within itself keeps its catalog
  // estimated portion because its tokens cannot be split by provenance.
  // An empty bucketed model bucket (no tokens, no cost) is neutral.
  const modelPortions = portionsOf(modelUsage);
  let modelProvider: number | undefined;
  let modelEstimated: number | undefined;
  let modelUnknown = false;
  if (modelPortions.provider !== undefined && modelPortions.estimated !== undefined) {
    modelProvider = modelPortions.provider;
    modelEstimated = modelPortions.estimated;
  } else if (modelPortions.provider !== undefined) {
    modelProvider = modelPortions.provider;
  } else if (bucketed && tokensOf(modelUsage) === 0 && modelPortions.catalog === undefined) {
    // Empty model bucket: no model cost contribution.
  } else {
    const decisionEstimate = estimateCostFromDecision(modelUsage, decision);
    if (decisionEstimate !== undefined) modelEstimated = decisionEstimate;
    else modelUnknown = true;
  }
  // Tool portion: retained as reported or catalog-estimated, never
  // repriced at decision prices. Used tool tokens with no cost evidence
  // are unknown; an empty tool bucket is neutral.
  const toolPortions = portionsOf(toolUsage);
  let toolProvider: number | undefined;
  let toolEstimated: number | undefined;
  let toolUnknown = false;
  if (toolUsage) {
    if (toolPortions.provider !== undefined && toolPortions.estimated !== undefined) {
      toolProvider = toolPortions.provider;
      toolEstimated = toolPortions.estimated;
    } else if (toolPortions.provider !== undefined) {
      toolProvider = toolPortions.provider;
    } else if (toolPortions.catalog !== undefined) {
      toolEstimated = toolPortions.catalog;
    } else if (tokensOf(toolUsage) > 0) {
      toolUnknown = true;
    }
  }
  if (modelUnknown || toolUnknown) {
    return {
      ...outcome, decision,
      cost: undefined as any,
      cost_source: 'unknown' as DelegateOutcome['cost_source'],
    };
  }
  const hasEstimated = modelEstimated !== undefined || toolEstimated !== undefined;
  const estimatedTotal = (modelEstimated ?? 0) + (toolEstimated ?? 0);
  const totalCost = (modelProvider ?? 0) + estimatedTotal + (toolProvider ?? 0);
  if (hasEstimated) {
    return {
      ...outcome, decision,
      cost: totalCost,
      cost_source: 'estimated' as DelegateOutcome['cost_source'],
      cost_estimated: estimatedTotal,
    };
  }
  if (modelProvider !== undefined || toolProvider !== undefined) {
    return {
      ...outcome, decision,
      cost: totalCost,
      cost_source: 'provider' as DelegateOutcome['cost_source'],
    };
  }
  // No cost evidence at all (e.g. empty usage): unknown, never zero.
  return {
    ...outcome, decision,
    cost: undefined as any,
    cost_source: 'unknown' as DelegateOutcome['cost_source'],
  };
}

/** Run a routed child body under the host's per-request enforcement hook when present. */
async function withRouting<T>(rt: DelegateRuntime, decision: import('./routing.ts').RoutingDecisionMeta | undefined, fn: () => Promise<T>, ctx?: { slotKey?: string }): Promise<T> {
  if (decision?.limit && !rt.withRoutingDecision) {
    // A limited decision without its per-request enforcement hook must
    // fail closed before any send, never run unguarded.
    throw new Error(`有限额 route ${decision.route}/${decision.offer} 缺少 per-request 配额守卫，未投递`);
  }
  if (decision && rt.withRoutingDecision) return rt.withRoutingDecision(decision, fn, ctx);
  return fn();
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
      const errors = preflightDelegateRequests(requests, live.rt, { deferConfigValidation: true });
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
      cost: r.cost ?? null, cost_estimated: r.cost_estimated ?? null, cost_source: r.cost_source ?? null,
      decision: r.decision ?? null, diagnostics: r.diagnostics ?? null, error: r.error ?? null,
      usage: r.usage ?? null,
      ...(r.background === true ? { background: true, job_id: r.background_job_id ?? null, durable_task_id: r.background_task_id ?? null } : {}),
    })),
  };
}

