/**
 * Assembly point for the L2 policy layer (spec/harness.md §1).
 * Everything we can change about the harness enters here: prompt sections, tool set, permission hooks.
 */
import { createRegistry, defineExtension, section, hook, GenerationTask, ToolTask, type Registry } from '@earendil-works/pi-durable';
import { normalizeRegionFailureMessage } from './region.ts';
import { createBashTool, createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { discoverSkills, renderSkillList, createSkillTool } from './skills.ts';
import { createSearchTools } from './tools-search.ts';
import { loadExtensions } from './extensions.ts';
import { purposeOf, publicProgressOf } from './stream.ts';

export interface HarnessPolicy {
  /** Extra system prompt from a recipe (rendered in sections so only changed parts are resent, preserving the prompt cache) */
  rules?: string;
  /** Allowed tool names; undefined means all of them */
  tools?: string[];
  /** Denied shell command patterns (regex source). A hit blocks the call and records `blocked`. */
  denyShell?: string[];
  /** Directory to discover skills from (usually cwd); the skill tool and list exist only when set */
  cwd?: string;
  /** Whether project-level skills are trusted (untrusted projects use user-level skills only) */
  trustProjectSkills?: boolean;
  /** Pass false to disable image scaling in the read tool (tests or diagnostics) */
  images?: boolean;
  /**
   * Delegate hook: set once the harness exists, so the tool can start child conversations.
   * Left unset in one-shot runs without a harness and in tests that do not need it.
   */
  delegate?: () => any;
}

/**
 * Default deny rules (regex source). With no sandbox this is the only line of defense, so each segment is matched:
 * matching the whole string misses `git -C . push` (arguments in between) and flags `cat deploy.md` (substring).
 */
export const DEFAULT_DENY_SHELL = [
  // Match `push` only in git's subcommand position: `git -C . push`, `git -c k=v push`;
  // not `git commit -m "push button"`, where push is part of the message
  '\\bgit(\\s+-(C|c)\\s+\\S+)*\\s+push\\b',
  '\\bgit\\s+reset\\s+--hard\\b',
  '\\bgit\\s+clean\\s+-[a-z]*f',
  // Recursive rm of an absolute path, home, or wildcard: flags may be split (`-r -f`), targets quoted ("$HOME")
  '\\brm\\s+(?=(?:.*\\s)?-[a-zA-Z]*[rR])(?:-\\S+\\s+)*["\']?(/|~|\\$\\{?HOME\\b|\\*)',
  '\\b(npm|yarn|pnpm)\\s+(run\\s+)?deploy\\b',
  '\\bterraform\\s+apply\\b',
  '\\bkubectl\\s+(apply|delete)\\b',
];

const segmentsOf = (cmd: string) => cmd.split(/\n|&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);

/**
 * Public purpose rule: one human sentence per tool round, as public text.
 * The UI groups tool activity by this sentence only; without it, tool
 * names and paths must never be dressed up as purposes. Between rounds,
 * one ordinary sentence may report what was just learned or what comes
 * next, so progress stays public without repeating the purpose line.
 */
export const PURPOSE_RULE = [
  '工具轮公开目的：每次调用工具前，先用一行公开文本写 `【目的】一句简短人话`（例如 `【目的】排查旧会话为什么继承了旧档位`）。',
  '这行只说当前这一步在干嘛，用自然语言描述任务本身，不要写成工具清单：禁止输出 `【目的】read 正在读取 A.txt、B.txt、C.txt` 这样的工具名与文件列表，也不要把文件路径、参数或推理过程写进来，不要超过 30 字。',
  '只写当前动作，不写已完成事项的回顾前缀：禁止 `【目的】已摸清 Goal 的费用字段，正在查找子代理费用该从哪累加。` 这种「先说已做完什么，再说正在做什么」的写法，应直接写成 `【目的】查找子代理费用该从哪累加`。',
  '同一目的连续调用时重复完全相同的句子；换目的时另起一轮并改写。',
  '轮与轮之间有值得用户知道的新发现、结论或下一步时，可用一句普通公开文本说明结果或下一步（不带标记，不重复目的句）；没有新信息时不补话，避免刷屏。',
  '没有工具调用时，不要输出这一行。',
].join('');

/** Public purpose bindings keyed by conversation and tool call id. */
export type PurposeBindings = Map<string, string>;
/** Public progress bindings keyed the same way as purpose bindings. */
export type ProgressBindings = Map<string, string>;

/** Stable lookup key for one tool call's public purpose. */
export function purposeBindingKey(conversationId: unknown, callId: string): string {
  return `${String(conversationId)}:${callId}`;
}

/**
 * Effective purpose for a tool call the live watch reported.
 *
 * The complete response's per-call binding is authoritative, including
 * "no compliant purpose" (absence): a fragment cached from the live
 * partial must never fill in for a call whose binding is missing. That
 * fragment can belong to an earlier generation (a throttled watch can
 * skip the empty frame that separates rounds), or to a sentence that
 * grew past the length limit after the fragment streamed; in both
 * cases the call must show as purposeless, never as the stale text.
 * Only a call the watch reported without a call id cannot be bound at
 * all and keeps the watch's own judgment.
 */
export function effectiveToolPurpose(
  callId: string | undefined,
  watchPurpose: string | undefined,
  boundPurpose: string | undefined,
): string | undefined {
  return callId ? boundPurpose : watchPurpose;
}

/**
 * Bind the public purpose of one successful tool round to its call ids.
 * Only text blocks count; thinking blocks are never read. A round with
 * no compliant purpose or no tool calls binds nothing. When a progress
 * map is given, the round's purpose-stripped public text is bound too,
 * even without a compliant purpose, so a fast round whose live partial
 * never committed still shows its public sentence once.
 */
export function bindPurposes(message: any, conversationId: unknown, bindings: PurposeBindings, progressBindings?: ProgressBindings): void {
  if (message?.stopReason !== 'toolUse' || !Array.isArray(message.content)) return;
  const calls = message.content.filter((block: any) => block?.type === 'toolCall' && typeof block.id === 'string');
  if (!calls.length) return;
  const text = message.content
    .filter((block: any) => block?.type === 'text')
    .map((block: any) => typeof block.text === 'string' ? block.text : '')
    .join('');
  const purpose = purposeOf(text);
  const progress = publicProgressOf(text);
  for (const call of calls) {
    if (purpose) bindings.set(purposeBindingKey(conversationId, call.id), purpose);
    if (progressBindings && progress) progressBindings.set(purposeBindingKey(conversationId, call.id), progress);
  }
}

/** Returns the matching rule or undefined, judged segment by segment on shell separators */
export function checkDeny(cmd: string, deny: RegExp[]): RegExp | undefined {
  for (const seg of segmentsOf(cmd)) for (const r of deny) if (r.test(seg)) return r;
  return undefined;
}

/**
 * Image handling for the read tool: use pi-durable's Photon implementation (`./images/node`),
 * not our own decoder. Without it, images over the provider limit are sent as-is and rejected.
 * Images are prepared on a worker thread (default) so a large photo does not block the event loop.
 */
let imageProcessorPromise: Promise<any> | undefined;
async function imageProcessor(): Promise<any | undefined> {
  imageProcessorPromise ??= import('@earendil-works/pi-durable/images/node')
    .then((m: any) => m.createNodePhotonImages({ worker: true }))
    .catch(() => undefined);
  return imageProcessorPromise;
}

const ALL_TOOLS = (cwd?: string, images?: any) => [
  createReadTool(images ? { images } : undefined), createWriteTool(), createEditTool(), createBashTool(),
  // Match pi's search trio (2026-12-09): without them the model shells out to grep -r
  ...(cwd ? createSearchTools(cwd) : []),
];

export async function buildRegistry(policy: HarnessPolicy = {}): Promise<{
  registry: Registry; extensions: any[]; extensionNames: string[];
  external: { name: string; tools: string[]; path: string }[];
  externalErrors: { path: string; message: string }[];
  purposeBindings: PurposeBindings;
  progressBindings: ProgressBindings;
}> {
  const registry = createRegistry();
  const purposeBindings: PurposeBindings = new Map();
  const progressBindings: ProgressBindings = new Map();
  const allow = policy.tools?.length ? new Set(policy.tools) : null;
  // Prepare image support once during assembly (the first call starts Photon's worker)
  const images = policy.images === false ? undefined : await imageProcessor();
  const tools = ALL_TOOLS(policy.cwd, images).filter((t) => !allow || allow.has(t.name));
  // Subagents: the tool exists only when a harness can actually run children
  if (policy.delegate) {
    const {
      createDelegateTool, createDelegateStatusTool, createDelegateCancelTool, createDelegateProgressTool,
      createDelegateReplyTool, createDelegateGuideTool, createDelegateAskParentTool,
    } = await import('./delegate.ts');
    const tool = createDelegateTool({ runtime: policy.delegate });
    if (!allow || allow.has(tool.name)) tools.push(tool as any);
    const statusTool = createDelegateStatusTool({ runtime: policy.delegate });
    if (!allow || allow.has(statusTool.name)) tools.push(statusTool as any);
    const cancelTool = createDelegateCancelTool({ runtime: policy.delegate });
    if (!allow || allow.has(cancelTool.name)) tools.push(cancelTool as any);
    const replyTool = createDelegateReplyTool({ runtime: policy.delegate });
    if (!allow || allow.has(replyTool.name)) tools.push(replyTool as any);
    const guideTool = createDelegateGuideTool({ runtime: policy.delegate });
    if (!allow || allow.has(guideTool.name)) tools.push(guideTool as any);
    const progressTool = createDelegateProgressTool();
    if (!allow || allow.has(progressTool.name) || allow.has('delegate')) tools.push(progressTool as any);
    const askParentTool = createDelegateAskParentTool();
    if (!allow || allow.has(askParentTool.name) || allow.has('delegate')) tools.push(askParentTool as any);
  }

  // Permissions: one hard rule by default — no shell command with external side effects (effects.md §5)
  const deny = (policy.denyShell ?? DEFAULT_DENY_SHELL).map((p) => new RegExp(p));

  // Skills: the list goes into the system prompt (cheap); bodies load on demand via the skill tool
  const all = policy.cwd ? discoverSkills(policy.cwd) : [];
  const skills = policy.trustProjectSkills === false
    ? all.filter((s) => !policy.cwd || !s.path.startsWith(policy.cwd + '/'))
    : all;
  const skillList = renderSkillList(skills);
  if (skills.length) tools.push(createSkillTool(policy.cwd!, skills) as any);

  const { BackgroundDelegateTask } = await import('./background.ts');
  const code = defineExtension({ name: 'myos-tools', tools, tasks: [BackgroundDelegateTask] });
  const guard = defineExtension({
    name: 'myos-guard',
    sections: [
      section('myos-rules', () => [policy.rules ?? '', PURPOSE_RULE].filter(Boolean).join('\n\n'), { tag: false }),
      section('skills', () => skillList, { tag: false }),
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: (call: any) => {
          if (call?.name !== 'bash') return undefined;
          const cmd = String(call?.arguments?.command ?? '');
          const hit = checkDeny(cmd, deny);
          return hit ? { block: `命令被权限规则拦截（${hit.source}）` } : undefined;
        },
      }),
      // An explicit region rejection must fail fast, not retry: the SDK
      // wrapper text ("Provider returned error") looks transient to the
      // durable retry classifier, so normalize it before classification.
      // The rewrite carries no provider metadata and no retryable wording.
      hook(GenerationTask, {
        afterResponse: (message: any, api: any) => {
          if (message?.stopReason === 'error') {
            const normalized = normalizeRegionFailureMessage(message.errorMessage);
            if (normalized) message.errorMessage = normalized;
            return;
          }
          // The durable generation cleans up a fast response before its
          // tool slots become visible, so the live partial cannot carry
          // this sentence. Bind it here, before the slots are committed.
          bindPurposes(message, api?.conversationId, purposeBindings, progressBindings);
        },
      }),
    ],
  });
  const extensions: any[] = [code, guard];
  const extensionNames: string[] = [code.name, guard.name];

  // Extension point: let the agent add tools to MYOS itself (extensions.ts)
  const ext = policy.cwd
    ? await loadExtensions(policy.cwd, { allowProject: policy.trustProjectSkills !== false })
    : { loaded: [], errors: [] };
  const external: { name: string; tools: string[]; path: string }[] = [];
  for (const e of ext.loaded) {
    const ex = defineExtension({ name: `ext-${e.name}`, tools: e.tools });
    registry.install(ex);
    extensions.push(ex);
    extensionNames.push(ex.name);
    external.push({ name: e.name, tools: e.tools.map((t: any) => String(t?.name ?? '?')), path: e.path });
  }

  registry.install(code);
  registry.install(guard);

  return { registry, extensions, extensionNames, external, externalErrors: ext.errors, purposeBindings, progressBindings };
}
