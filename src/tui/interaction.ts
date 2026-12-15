/**
 * TUI interaction habits, aligned with existing harnesses (2026-12-09).
 *
 * Why its own file: feature parity proves "it can"; habit parity decides "will anyone use it".
 * Every item follows pi's and Claude Code's conventions; nothing invented:
 * - `Editor` already browses history with the arrow keys once submissions call `addToHistory`
 * - `Editor` already does shift+enter / ctrl+j / ctrl+enter newlines and tab completion once given an autocompleteProvider
 * - Tool calls must be **visible** (pi renders the tool name and key arguments inline)
 * - A footer must show model, thinking level and directory, or the user cannot tell who they are talking to
 */
import { statSync } from 'node:fs';
import type { AutocompleteItem, AutocompleteProvider, SlashCommand } from '@earendil-works/pi-tui';
import type { LiveToolStatus } from '../harness/stream.ts';
import { HELP } from './commands.ts';

/** Slash command list: name, one-line description, argument hint. Shares its source with `HELP` to avoid double maintenance. */
export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'init', description: '读仓库并写 AGENTS.md' },
  { name: 'model', description: '换模型（不带参数列全部）', argumentHint: '[名字|provider/model]' },
  { name: 'thinking', description: '查看或设置思考档位', argumentHint: '[档位]' },
  { name: 'new', description: '开一个新会话' },
  { name: 'resume', description: '切到第 n 个会话', argumentHint: '<n>' },
  { name: 'reload', description: '重载扩展与 skills' },
  { name: 'trust', description: '记住这个目录的项目信任' },
  { name: 'note', description: '记下判断', argumentHint: '<一句话>' },
  { name: 'state', description: '看 STATE.md 的机器段' },
  { name: 'exit', description: '退出' },
];

/**
 * A minimal provider that only completes slash commands.
 *
 * Why not `CombinedAutocompleteProvider`: it also completes file paths, while MYOS's input
 * sends a single sentence, so path suggestions only add noise. The combined provider is used now that file completion exists.
 */
export class SlashAutocomplete implements AutocompleteProvider {
  triggerCharacters = ['/'];
  private readonly commands: SlashCommand[];

  constructor(commands: SlashCommand[] = SLASH_COMMANDS) {
    this.commands = commands;
  }

  async getSuggestions(lines: string[], cursorLine: number, _cursorCol: number): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
    const line = lines[cursorLine] ?? '';
    if (!line.startsWith('/')) return null;
    // Once a space is typed the user is writing arguments: stop offering the command list
    if (/\s/.test(line)) return null;
    const prefix = line.slice(1).toLowerCase();
    const items = this.commands
      .filter((c) => c.name.startsWith(prefix))
      .map((c) => ({ value: c.name, label: `/${c.name}`, description: c.description }));
    return items.length ? { items, prefix } : null;
  }

  applyCompletion(lines: string[], cursorLine: number, _cursorCol: number, item: AutocompleteItem): { lines: string[]; cursorLine: number; cursorCol: number } {
    const next = [...lines];
    next[cursorLine] = `/${item.value} `;
    return { lines: next, cursorLine, cursorCol: next[cursorLine].length };
  }
}

/**
 * Footer: `directory | model | thinking level | session id`.
 * The session id is included so it matches the `myos --resume <id>` printed on exit.
 */
export function statusLine(parts: { dir: string; model?: string; thinking?: string; session?: string }): string {
  const bits = [
    parts.dir,
    parts.model,
    parts.thinking ? `thinking ${parts.thinking}` : undefined,
    parts.session,
  ].filter(Boolean);
  return bits.join(' · ');
}

/** One-line tool summary: name plus key arguments, truncated past the width (the full content stays in events). */
export function toolLine(name: string, args?: string): string {
  const brief = (args ?? '')
    .replace(/\s+/g, ' ')
    .replace(/^\{|\}$/g, '')
    .slice(0, 120);
  return brief ? `⏺ ${name}  ${brief}` : `⏺ ${name}`;
}

/**
 * Neutral collapsed phase line for a call with no stated purpose: it
 * must never be dressed up as a tool listing. Tool names, paths and
 * statistics belong to the Ctrl+O expanded view, never to this line.
 * The arguments are accepted for call-site compatibility and ignored.
 */
export function toolPhase(_name?: string, _args?: string): string {
  return '⏺ 处理中…';
}

/**
 * Pair a tool result with the call it belongs to.
 *
 * Actual pi-durable events carry `toolCallId` on toolResult messages and
 * `callId` on live tool calls ('' when live provides none), so a result with
 * an id must pair only by that id; guessing by tool name would attach a read
 * of file B to a call for file A. A result without an id can only be
 * guessing, so it falls back to the earliest pending call of the same name
 * in call order, and callers must pass only the current turn's calls so one
 * turn can never fill another turn's pending calls.
 */
export function findToolResultTarget(
  calls: readonly ToolCallRec[],
  name: string,
  callId?: string,
): ToolCallRec | undefined {
  if (callId) return calls.find((c) => c.callId === callId && !c.result);
  return calls.find((c) => c.name === name && !c.result);
}

/**
 * Reconcile the committed final answer with the trailing text segment.
 *
 * The trailing segment is the text shown after the last tool block, not the
 * whole streamed turn: text streamed before a tool call is progress, not the
 * final answer. Comparing the answer with the whole turn would only append
 * the suffix after the tool block and split the answer across the tool.
 * When there is no trailing segment the full committed answer is appended,
 * so the answer is never lost; when it diverged, the caller replaces the
 * trailing segment with the committed answer.
 */
export type FinalTextAction =
  | { kind: 'none' }
  | { kind: 'append'; text: string }
  | { kind: 'replace'; text: string };
export function finalTextAction(committed: string, trailing: string): FinalTextAction {
  if (!committed) return { kind: 'none' };
  if (!trailing) return { kind: 'append', text: committed };
  if (committed === trailing || trailing.startsWith(committed)) return { kind: 'none' };
  if (committed.startsWith(trailing)) return { kind: 'append', text: committed.slice(trailing.length) };
  return { kind: 'replace', text: committed };
}

/**
 * Plain-mode form of {@link finalTextAction}: trailing text already went to
 * stdout and cannot be retracted, so a diverged trailing segment still gets
 * the full committed answer appended after it instead of replacing it.
 */
export function finalTextToAppend(committed: string, trailing: string): string {
  const action = finalTextAction(committed, trailing);
  return action.kind === 'append' || action.kind === 'replace' ? action.text : '';
}

/**
 * A single tool call with its optional result, keyed by call id when known.
 * `purpose` is the model's public purpose sentence for the round that
 * made this call; calls without one carry no purpose and are never
 * guessed one.
 */
export interface ToolCallRec {
  callId?: string;
  name: string;
  args?: string;
  purpose?: string;
  /** Public committed text missed by the live partial; shown once before the tool. */
  progress?: string;
  /** Live slot state and retained running output from pi.live.tools. */
  liveStatus?: LiveToolStatus;
  liveOutput?: string;
  droppedLines?: number;
  droppedBytes?: number;
  result?: { text: string; isError: boolean };
}

/**
 * Whether a new call continues the previous stage: a stated purpose
 * continues only an identical purpose sentence (any tool), while a
 * purposeless call keeps the legacy same-tool merge. A purpose change
 * always starts a new stage, even for the same tool.
 */
export function sameStage(prevPurpose: string | undefined, prevName: string, purpose: string | undefined, name: string): boolean {
  if (purpose) return prevPurpose === purpose;
  return !prevPurpose && prevName === name;
}

/** Result statistics for the expanded view: line count and byte length. */
export function toolStats(text: string): { lines: number; bytes: number } {
  return { lines: text.split('\n').length, bytes: Buffer.byteLength(text) };
}

/**
 * Merged phase line for one stage: a stated purpose replaces the tool
 * listing entirely, while a purposeless stage is only the neutral line.
 * Neither names a tool or a path; errors stay visible and successes show
 * only the phase, never result statistics.
 */
export function toolGroupLine(_name: string, calls: readonly ToolCallRec[]): string {
  const failed = calls.filter((c) => c.result?.isError).length;
  const purpose = calls.find((c) => c.purpose)?.purpose;
  const line = purpose ? `⏺ ${purpose}` : toolPhase();
  return failed ? `${line}${failed > 1 ? ` failed ×${failed}` : ' failed'}` : line;
}

/**
 * Observable status of one stage, driven only by events already seen:
 * - `running`: the latest stage of a live turn, still awaiting a result.
 * - `awaiting`: a later stage (or the answer text) has already started, so
 *   this stage stopped executing, but its result has not been paired yet;
 *   it is never dressed up as a success.
 * - `done` / `failed`: every call carries a paired result.
 * - `interrupted`: the turn ended with a call still unconfirmed.
 * A paired failure is always reported, never hidden behind a status.
 */
export type StageStatus = 'running' | 'done' | 'failed' | 'awaiting' | 'interrupted';
export function stageStatus(
  calls: readonly ToolCallRec[],
  opts: { settled?: boolean; advanced?: boolean } = {},
): StageStatus {
  const failed = calls.some((c) => c.result?.isError);
  const pending = calls.some((c) => !c.result);
  if (!pending) return failed ? 'failed' : 'done';
  if (failed) return 'failed';
  if (opts.settled) return 'interrupted';
  if (opts.advanced) return 'awaiting';
  return 'running';
}

/**
 * Frames for the executing stage's marker, rotated by the caller on each
 * tick. Only the current stage animates: earlier stages are awaiting,
 * never spinning alongside it. No percentage is ever invented: the marker
 * only says this stage is the one in flight.
 */
export const STAGE_RUNNING_FRAMES = ['◐', '◓', '◑', '◒'];

/** Observable state of one call inside a stage; never success without a paired result. */
export type ToolCallState = 'pending' | 'running' | 'awaiting' | 'done' | 'failed' | 'interrupted';

export function callState(call: ToolCallRec, opts: { settled?: boolean; advanced?: boolean } = {}): ToolCallState {
  if (call.result) return call.result.isError ? 'failed' : 'done';
  if (opts.settled) return 'interrupted';
  if (call.liveStatus === 'done') return 'awaiting';
  if (call.liveStatus === 'running' || call.liveStatus === 'sleeping' || call.liveStatus === 'waiting') return 'running';
  if (call.liveStatus === 'pending') return opts.advanced ? 'awaiting' : 'pending';
  return opts.advanced ? 'awaiting' : 'running';
}

export function ctrlCAction(hasActiveTurn: boolean): 'abort' | 'exit' {
  return hasActiveTurn ? 'abort' : 'exit';
}

export function callStateLabel(state: ToolCallState, frame?: string): string {
  if (state === 'pending') return '排队中';
  if (state === 'running') return `${frame ?? STAGE_RUNNING_FRAMES[0]} 执行中`;
  if (state === 'awaiting') return '等待结果';
  if (state === 'done') return '✓ 已完成';
  if (state === 'failed') return 'failed';
  return '已中断';
}

/** Compact arguments for a collapsed call header; expanded headers keep the full string. */
export function compactCallArgs(args?: string, max = 100): string {
  if (!args) return '';
  const compact = args.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

/** Plain header for one call: tool name, its parameters and its own live status. */
export function callHeaderText(
  call: ToolCallRec,
  opts: { expanded?: boolean; settled?: boolean; advanced?: boolean; frame?: string } = {},
): string {
  const state = callState(call, opts);
  const args = opts.expanded ? (call.args ?? '') : compactCallArgs(call.args);
  return `⏺ ${call.name}${args ? ` ${args}` : ''}  ${callStateLabel(state, opts.frame)}`;
}

/** Output available for a call: the settled result wins; running output is the fallback. */
export function availableOutputText(call: ToolCallRec): string | undefined {
  if (call.result) return call.result.text;
  return call.liveOutput;
}

/** Normalize output into lines, dropping only a trailing empty line from a final newline. */
export function outputTextLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Latest `max` lines of output text (default 4). */
export function tailOutputLines(text: string, max = 4): string[] {
  const lines = outputTextLines(text);
  return max > 0 ? lines.slice(-max) : lines;
}

/** Collapsed call body: latest 4 lines of available output; empty settled output stays visible. */
export function callPreviewLines(call: ToolCallRec, max = 4): string[] {
  const text = availableOutputText(call);
  if (text === undefined) return [];
  const lines = tailOutputLines(text, max);
  if (lines.length === 0) return call.result ? ['(无文本输出)'] : [];
  return lines;
}

/**
 * Persistent title line for one stage: the public purpose (or the neutral
 * activity line) plus its observable status. Still names no tool, path or
 * statistic, and never claims a result that has not been paired.
 */
export function stageTitleLine(
  _name: string,
  calls: readonly ToolCallRec[],
  opts: { settled?: boolean; advanced?: boolean; frame?: string } = {},
): string {
  const status = stageStatus(calls, opts);
  const purpose = calls.find((c) => c.purpose)?.purpose;
  if (!purpose) {
    if (status === 'running') return `${opts.frame ?? STAGE_RUNNING_FRAMES[0]} 处理中…`;
    if (status === 'done') return '✓ 已完成';
    if (status === 'awaiting') return '⏺ 等待结果';
    if (status === 'interrupted') return '⏸ 已中断';
    return '✗ 处理失败';
  }
  if (status === 'running') return `${opts.frame ?? STAGE_RUNNING_FRAMES[0]} ${purpose}（执行中）`;
  if (status === 'done') return `✓ ${purpose}（已完成）`;
  if (status === 'failed') {
    const failed = calls.filter((c) => c.result?.isError).length;
    return `✗ ${purpose} failed${failed > 1 ? ` ×${failed}` : ''}`;
  }
  if (status === 'awaiting') return `⏺ ${purpose}（结果待回填）`;
  return `⏸ ${purpose}（中断）`;
}

/**
 * One call in the expanded view as structured parts: the header carries
 * the action (tool name and its object), the metadata line carries the
 * call id and statistics, and the output lines carry the paired result.
 * The display layer styles each part separately; the plain renderers
 * below join them so both views always agree.
 */
export interface ExpandedCallSection {
  name: string;
  callId?: string;
  args?: string;
  pending: boolean;
  isError: boolean;
  resultText?: string;
  stats?: { lines: number; bytes: number };
}

/** Partition each call of a stage into header, metadata and result parts, in call order. */
export function expandedCallSections(name: string, calls: readonly ToolCallRec[]): ExpandedCallSection[] {
  return calls.map((c) => ({
    name: c.name || name,
    callId: c.callId,
    args: c.args,
    pending: !c.result,
    isError: Boolean(c.result?.isError),
    resultText: c.result?.text,
    stats: c.result ? toolStats(c.result.text) : undefined,
  }));
}

/** Metadata line content for one section: the call id plus its statistics (or the pending marker). */
export function expandedSectionMeta(section: ExpandedCallSection): string {
  const idPart = section.callId ? `id=${section.callId}` : undefined;
  const statsPart = section.stats ? `(${section.stats.lines} lines, ${section.stats.bytes} bytes)` : 'pending';
  return [idPart, statsPart].filter(Boolean).join(' ');
}

/** Plain lines for one section: header, metadata, then every result line with a uniform indent. */
function renderCallSection(section: ExpandedCallSection): string[] {
  const argsPart = section.args ? ` ${section.args}` : '';
  const errMark = section.isError ? ' failed' : '';
  const lines = [`⏺ ${section.name}${argsPart}${errMark}`, `  ${expandedSectionMeta(section)}`];
  if (section.resultText !== undefined) {
    for (const l of section.resultText.split('\n')) lines.push(`   ${l}`);
  }
  return lines;
}

/** One section per call for the expanded view, in call order, blank-line separated. */
function expandedCallLines(name: string, calls: readonly ToolCallRec[]): string[] {
  const sections = expandedCallSections(name, calls);
  const lines: string[] = [];
  sections.forEach((section, i) => {
    if (i > 0) lines.push('');
    lines.push(...renderCallSection(section));
  });
  return lines;
}

/**
 * Expanded block for one group: the purpose heads it, then every call
 * keeps its parameters, call id, statistics and its paired result.
 */
export function expandedGroupText(name: string, calls: readonly ToolCallRec[]): string {
  const lines: string[] = [];
  // The stage's purpose heads its expansion; each call keeps its own
  // tool name (a stage can span different tools).
  const purpose = calls.find((c) => c.purpose)?.purpose;
  if (purpose) lines.push(`⏺ ${purpose}`);
  return [...lines, ...expandedCallLines(name, calls)].join('\n');
}

/**
 * Details shown under the persistent title when one stage is expanded:
 * the same per-call lines as {@link expandedGroupText} without its purpose
 * heading, so the title is never printed twice.
 */
export function expandedGroupDetails(name: string, calls: readonly ToolCallRec[]): string {
  return expandedCallLines(name, calls).join('\n');
}

/**
 * Model name in the footer: `weak(deepseek-flash)` when it matches a tier, otherwise `provider/model`.
 * Showing only provider/model drops the most asked question: which tier am I on.
 */
export function modelLabel(
  profile: { tiers: Record<string, { provider: string; model: string } | null> },
  model: { provider: string; modelId: string } | undefined,
): string | undefined {
  if (!model) return undefined;
  const matches = ['weak', 'strong', 'local'].filter(tier => {
    const ref = profile.tiers[tier];
    return ref && ref.provider === model.provider && ref.model === model.modelId;
  });
  if (matches.length) return matches.join('/') + '(' + model.modelId + ')';
  return `${model.provider}/${model.modelId}`;
}

/** `HELP`'s first line is used as the hint so the two texts cannot drift */
export const HELP_HEADER = HELP.split('\n')[0];

/**
 * File completion needs an `fd` binary (by design in pi's `CombinedAutocompleteProvider`:
 * suggestions only with an fdPath, otherwise it returns nothing). Probed once; without it only commands complete.
 */
export function findFd(): string | undefined {
  for (const bin of ['fd', 'fdfind']) {
    const found = whichSync(bin);
    if (found) return found;
  }
  return undefined;
}

function whichSync(bin: string): string | undefined {
  const paths = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const dir of paths) {
    const candidate = `${dir}/${bin}`;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* 不在这个目录 */ }
  }
  return undefined;
}

/**
 * One collapsed line for a tool result, Claude Code style: a `|_` marker plus the first useful line.
 * Full output stays in the event stream (or its blob); the UI never prints it all.
 * Expanded output keeps the call parameters and statistics alongside the result.
 */
export function toolResultLine(name: string, text: string, isError: boolean, expanded = false, args?: string, callId?: string): string {
  if (expanded) {
    return renderCallSection({ name, callId, args, pending: false, isError, resultText: text, stats: toolStats(text) }).join('\n');
  }
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '(无文本输出)';
  const body = first.length > 120 ? `${first.slice(0, 120)}…` : first;
  const lines = text.split('\n').filter((l) => l.trim()).length;
  const more = lines > 1 ? `  (+${lines - 1} 行)` : '';
  return `${isError ? 'x' : '|_'} ${body}${more}`;
}
