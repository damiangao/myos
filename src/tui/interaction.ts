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
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { AutocompleteItem, AutocompleteProvider, SlashCommand } from '@earendil-works/pi-tui';
import type { LiveToolStatus, TaskProgress } from '../harness/stream.ts';
import type { BackgroundJobInfo } from '../harness/background.ts';
import { HELP } from './commands.ts';

/** Slash command list: name, one-line description, argument hint. Shares its source with `HELP` to avoid double maintenance. */
export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'init', description: '读仓库并写 AGENTS.md' },
  { name: 'model', description: '换模型（不带参数列全部）', argumentHint: '[名字|provider/model]' },
  { name: 'routes', description: '只读查看 route 绑定、固定角色与解释（policy: 限定策略 route）', argumentHint: '[name|policy:<name>]' },
  { name: 'thinking', description: '查看或设置思考档位', argumentHint: '[档位]' },
  { name: 'new', description: '开一个新会话' },
  { name: 'resume', description: '切到第 n 个会话', argumentHint: '<n>' },
  { name: 'reload', description: '重载扩展与 skills' },
  { name: 'trust', description: '记住这个目录的项目信任' },
  { name: 'note', description: '记下判断', argumentHint: '<一句话>' },
  { name: 'goal', description: '显式目标：自动续行、查看、暂停、恢复、清除', argumentHint: '[选项] <目标> | status | pause | resume | clear' },
  { name: 'delegate', description: '查看或停止后台委派任务', argumentHint: '[list|status <id>|cancel <id>]' },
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

/** One public line for a delegated task update; terminal phases are explicit. */
export function taskProgressLine(p: TaskProgress): string {
  const bg = p.background === true;
  const label = bg ? '后台委派' : '子任务';
  const job = bg && p.jobId ? ` [${p.jobId}${p.durableTaskId !== undefined ? ` #${p.durableTaskId}` : ''}]` : '';
  const target = `${p.id}${p.role ? `/${p.role}` : ''}${job}`;
  const route = [p.model, p.thinking ? `thinking ${p.thinking}` : undefined].filter(Boolean).join(' · ');
  const detail = p.text?.trim() || p.error?.trim();
  if (p.phase === 'ok') return `✓ ${label} ${target}${route ? `（${route}）` : ''} 完成${detail ? `：${detail}` : ''}`;
  if (p.phase === 'aborted') return `⏸ ${label} ${target}${route ? `（${route}）` : ''} 已中断${detail ? `：${detail}` : ''}`;
  if (p.phase === 'timeout') return `⏸ ${label} ${target}${route ? `（${route}）` : ''} 超时${detail ? `：${detail}` : ''}`;
  if (p.phase === 'failed') return `✗ ${label} ${target}${route ? `（${route}）` : ''} 失败${detail ? `：${detail}` : ''}`;
  if (p.phase === 'progress') return `… ${label} ${target}：${detail ?? ''}`;
  if (p.phase === 'queued') return bg ? `⏳ ${label} ${target}${route ? `（${route}）` : ''} 已启动` : `· ${label} ${target} 排队中`;
  return `▶ ${label} ${target}${route ? `（${route}）` : ''} 进行中${detail ? `：${detail}` : ''}`;
}

/** Persistent subagent panel: display state derived only from observed events.
 *
 * Why pure helpers: the panel refreshes on a timer and must never rebuild
 * the editor or guess execution from absence. Every field here comes from a
 * TaskProgress event or a background snapshot; a missing start time stays
 * unknown and is never replaced by a creation time. Execution success is
 * separate from any review conclusion: no verdict is ever inferred from
 * result text, so a successful execution never displays as review-passed.
 */
export type PanelStatus = 'queued' | 'running' | 'waiting' | 'ok' | 'failed' | 'aborted' | 'timeout';

export interface PanelTask {
  /** Stable identity: background by jobId; foreground by turn plus call/index/id. */
  key: string;
  id: string;
  /** Capped one-line summary of the delegated task (display identity). */
  task?: string;
  role?: string;
  model?: string;
  thinking?: string;
  status: PanelStatus;
  background: boolean;
  jobId?: string;
  turn?: number;
  /** Stable attempt ordinal within its turn + slot id (1-based). */
  attempt?: number;
  /** Reliable start (ms epoch); absent means unknown, never a creation time. */
  startedAt?: number;
  endedAt?: number;
  progressText?: string;
  error?: string;
  resultText?: string;
  /** Structured pending parent question, when the child waits for an answer. */
  pendingQuestion?: { seq: number; text: string };
  /** First-seen order, for stable display. */
  seq: number;
}

export function panelStatusForPhase(phase: string): PanelStatus {
  if (phase === 'queued') return 'queued';
  if (phase === 'ok') return 'ok';
  if (phase === 'failed') return 'failed';
  if (phase === 'aborted') return 'aborted';
  if (phase === 'timeout') return 'timeout';
  return 'running';
}

export function panelTaskKeyForProgress(p: TaskProgress, turn: number): string {
  if (p.background && p.jobId) return `bg:${p.jobId}`;
  return `fg:${turn}:${p.callId ?? ''}:${p.index}:${p.id}`;
}

/** Collapse whitespace and cap length so one task always fits one row. */
export function panelTruncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

export function panelTaskFromProgress(p: TaskProgress, turn: number, seq: number): PanelTask {
  return {
    key: panelTaskKeyForProgress(p, turn),
    id: p.id,
    ...(p.role ? { role: p.role } : {}),
    ...(p.model ? { model: p.model } : {}),
    ...(p.thinking ? { thinking: p.thinking } : {}),
    status: panelStatusForPhase(p.phase),
    background: p.background === true,
    ...(p.jobId ? { jobId: p.jobId } : {}),
    turn,
    ...(p.task ? { task: p.task } : {}),
    ...(p.startedAt !== undefined ? { startedAt: p.startedAt } : {}),
    // A terminal success carries the completed summary, not live progress;
    // the live-only full result wins when present so detail views keep the
    // original text (the capped summary remains the event-log copy).
    ...(p.phase === 'ok' && (p.result?.trim() || p.text?.trim()) ? { resultText: (p.result?.trim() || p.text!.trim()) } : {}),
    ...(p.phase !== 'ok' && p.text?.trim() ? { progressText: p.text.trim() } : {}),
    ...(p.error?.trim() ? { error: p.error.trim() } : {}),
    seq,
  };
}

/**
 * Merge one live foreground/background progress event into the panel state.
 * Same slot in a later turn gets a new key and never overwrites history;
 * a terminal event stamps the end time and the completed summary is kept.
 */
export function applyPanelProgress(tasks: readonly PanelTask[], p: TaskProgress, turn: number, now: number = Date.now()): PanelTask[] {
  const key = panelTaskKeyForProgress(p, turn);
  const at = tasks.findIndex((t) => t.key === key);
  const seq = at >= 0 ? tasks[at]!.seq : tasks.length;
  const next = panelTaskFromProgress(p, turn, seq);
  if (at < 0) {
    // Attempts of the same slot within one turn keep a stable ordinal, so
    // identical retries (same role, task and route) stay distinguishable.
    next.attempt = tasks.filter((t) => t.turn === turn && t.id === p.id && !t.background).length + 1;
    if ((next.status === 'ok' || next.status === 'failed' || next.status === 'aborted' || next.status === 'timeout') && next.endedAt === undefined) next.endedAt = now;
    return [...tasks, next];
  }
  const prev = tasks[at]!;
  const terminal = next.status === 'ok' || next.status === 'failed' || next.status === 'aborted' || next.status === 'timeout';
  const merged: PanelTask = {
    ...prev,
    ...next,
    seq: prev.seq,
    attempt: prev.attempt,
    startedAt: prev.startedAt ?? next.startedAt,
    progressText: next.progressText ?? prev.progressText,
    error: next.error ?? prev.error,
    ...(terminal ? { endedAt: prev.endedAt ?? now } : {}),
  };
  const out = [...tasks];
  out[at] = merged;
  return out;
}

/** Project one durable background snapshot into a panel task (read-only). */
export function panelTaskFromBackground(job: BackgroundJobInfo, seq: number): PanelTask {
  const pending = (job.handoffs ?? []).filter((h) => h.kind === 'question' && h.status === 'pending').sort((a, b) => a.seq - b.seq);
  let status = panelStatusForPhase(job.status);
  if (status === 'running' && pending.length) status = 'waiting';
  return {
    key: `bg:${job.jobId}`,
    id: job.itemId,
    ...(job.role ? { role: job.role } : {}),
    ...(job.model ? { model: job.model } : {}),
    ...(job.thinking ? { thinking: job.thinking } : {}),
    status,
    background: true,
    jobId: job.jobId,
    ...(job.task ? { task: job.task } : {}),
    ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
    ...(job.endedAt !== undefined ? { endedAt: job.endedAt } : {}),
    ...(job.progress?.trim() ? { progressText: job.progress.trim() } : {}),
    ...(job.error?.trim() ? { error: job.error.trim() } : {}),
    ...(job.resultText?.trim() ? { resultText: job.resultText.trim() } : {}),
    ...(pending[0] ? { pendingQuestion: { seq: pending[0].seq, text: pending[0].text } } : {}),
    seq,
  };
}

/**
 * Reconcile the full background snapshot by jobId. Jobs absent from the
 * snapshot keep their foreground-derived entry; each job is stored once
 * however many times it is polled, and retries are independent jobs.
 */
export function applyPanelBackground(tasks: readonly PanelTask[], jobs: readonly BackgroundJobInfo[]): PanelTask[] {
  const out = [...tasks];
  for (const job of jobs) {
    const key = `bg:${job.jobId}`;
    const at = out.findIndex((t) => t.key === key);
    const seq = at >= 0 ? out[at]!.seq : out.length;
    const next = panelTaskFromBackground(job, seq);
    if (at < 0) out.push(next);
    else {
      const prev = out[at]!;
      out[at] = {
        ...prev,
        ...next,
        seq: prev.seq,
        // The snapshot's real start time is authoritative; a queue stamp
        // from the foreground event must never stand in for it.
        startedAt: next.startedAt ?? prev.startedAt,
        progressText: next.progressText ?? prev.progressText,
        error: next.error ?? prev.error,
        resultText: next.resultText ?? prev.resultText,
        // Answered or closed questions must not linger on the task.
        pendingQuestion: next.pendingQuestion,
      };
    }
  }
  return out;
}

export function formatPanelElapsed(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m${String(secs % 60).padStart(2, '0')}s`;
  return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}m`;
}

/** Runtime duration: queued has not started; without a start time it is unknown, never creation-based. */
export function panelDuration(task: PanelTask, now: number = Date.now()): string {
  if (task.status === 'queued') return '排队中';
  if (task.startedAt === undefined) return '时长未知';
  const end = task.endedAt ?? now;
  return formatPanelElapsed(Math.max(0, end - task.startedAt));
}

export function panelStatusLabel(status: PanelStatus): string {
  switch (status) {
    case 'queued': return '排队中';
    case 'running': return '运行中';
    case 'waiting': return '等待父答复';
    case 'ok': return '执行完成';
    case 'failed': return '失败';
    case 'aborted': return '已中断';
    case 'timeout': return '超时';
  }
}

export function panelStatusGlyph(status: PanelStatus): string {
  switch (status) {
    case 'queued': return '⏳';
    case 'running': return '●';
    case 'waiting': return '？';
    case 'ok': return '✓';
    case 'failed': return '✗';
    case 'aborted': return '⏸';
    case 'timeout': return '⏸';
  }
}

/**
 * One compact row: task summary, turn/attempt identity, role/model, duration
 * and structured status. Result text never appears on the row: the original
 * result is viewable only in the detail.
 */
export function panelTaskLine(task: PanelTask, opts: { now?: number; width?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const target = `${task.id}${task.role ? `/${task.role}` : ''}${task.background ? (task.jobId ? ` · ${task.jobId}` : '') : `${task.turn !== undefined ? ` · 第${task.turn}轮` : ''}${task.attempt !== undefined ? `·第${task.attempt}次` : ''}`}`;
  const route = [task.model, task.thinking ? `thinking ${task.thinking}` : undefined].filter(Boolean).join(' · ');
  const activity = task.pendingQuestion ? `问题 #${task.pendingQuestion.seq}：${panelTruncate(task.pendingQuestion.text, 40)}`
    : task.error ? panelTruncate(task.error, 40)
    : task.progressText ? panelTruncate(task.progressText, 40) : '';
  const summary = task.task ? panelTruncate(task.task, 30) : '';
  // The task purpose sits right after the identity: it is the primary
  // way to tell same-named attempts apart, so the route must not push it
  // off a narrow row.
  const bits = [
    `${panelStatusGlyph(task.status)} ${target}`,
    summary || undefined,
    panelStatusLabel(task.status),
    panelDuration(task, now),
    route || undefined,
    activity || undefined,
  ].filter(Boolean);
  const line = bits.join(' · ');
  return opts.width && opts.width > 0 ? truncateToWidth(line, opts.width) : line;
}

/** Live one-line summary of the whole panel, shown while folded. */
export function panelSummaryLine(tasks: readonly PanelTask[], opts: { now?: number; width?: number } = {}): string {
  const now = opts.now ?? Date.now();
  if (!tasks.length) return '子代理 · 无任务';
  const running = tasks.filter((t) => t.status === 'running').length;
  const waiting = tasks.filter((t) => t.status === 'waiting').length;
  const queued = tasks.filter((t) => t.status === 'queued').length;
  const ok = tasks.filter((t) => t.status === 'ok').length;
  const terminal = tasks.filter((t) => t.status === 'failed' || t.status === 'aborted' || t.status === 'timeout').length;
  const active = tasks.filter((t) => t.status === 'running' || t.status === 'waiting' || t.status === 'queued');
  const names = active.slice(0, 2).map((t) => `${t.id}${t.role ? `/${t.role}` : ''}`);
  const rest = active.length > 2 ? ` 等${active.length}个` : '';
  const line = `子代理 · ${running}运行中 · ${waiting}等待父答复 · ${queued}排队 · ${ok}执行完成 · ${terminal}失败/中断/超时${names.length ? `（${names.join('、')}${rest}）` : ''}`;
  return opts.width && opts.width > 0 ? truncateToWidth(line, opts.width) : line;
}

/** Wrap one text line to the display width (wide chars count double). */
export function wrapPanelLine(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  for (const segment of text.split('\n')) {
    if (visibleWidth(segment) <= width) { out.push(segment); continue; }
    let cur = '';
    for (const ch of segment) {
      if (cur && visibleWidth(cur + ch) > width) { out.push(cur); cur = ch; }
      else cur += ch;
    }
    out.push(cur);
  }
  return out;
}

/**
 * Detail lines for one expanded task: result or error with every line kept
 * and wrapped to the display width, never a verdict. Nothing is dropped:
 * paging through the detail reaches every middle line and every tail.
 * The most recent computation is memoised so a long result is not
 * re-wrapped on every panel tick.
 */
let lastDetailCache: { key: string; width: number | undefined; result: string; lines: string[] } | undefined;
export function panelTaskDetailLines(task: PanelTask, width?: number): string[] {
  const resultKey = task.resultText ?? '';
  if (lastDetailCache && lastDetailCache.key === task.key && lastDetailCache.width === width && lastDetailCache.result === resultKey) {
    return lastDetailCache.lines;
  }
  const lines: string[] = [];
  const push = (text: string) => {
    const wrapped = width ? wrapPanelLine(text, width) : text.split('\n');
    for (const l of wrapped) lines.push(`  ${l}`);
  };
  if (task.pendingQuestion) push(`等待父答复 #${task.pendingQuestion.seq}：${task.pendingQuestion.text}`);
  if (task.progressText) push(`进展：${task.progressText}`);
  if (task.resultText) {
    const raw = task.resultText.replace(/\r\n/g, '\n').split('\n');
    push(`结果（${raw.length} 行）：`);
    for (const l of raw) push(l);
  }
  if (task.error) push(`错误：${task.error}`);
  if (task.jobId) push(`jobId=${task.jobId}`);
  lastDetailCache = { key: task.key, width, result: resultKey, lines };
  return lines;
}

/** Display order: active tasks first, then the newest terminal attempts. */
export function panelSorted(tasks: readonly PanelTask[]): PanelTask[] {
  return [...tasks].sort((a, b) => {
    const rank = (t: PanelTask) => t.status === 'queued' || t.status === 'running' || t.status === 'waiting' ? 0 : 1;
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return ra === 0 ? a.seq - b.seq : b.seq - a.seq;
  });
}

export type PanelNav = 'prev' | 'next' | 'dprev' | 'dnext';

export interface PanelPage {
  lines: string[];
  /** Parallel to lines: the task key for task rows, null otherwise. */
  taskKeys: (string | null)[];
  /** Navigation markers parallel to lines. */
  nav: (PanelNav | null)[];
  /** Task key for detail pager rows, parallel to lines. */
  detailKeys: (string | null)[];
  /** Detail lines actually shown per task on this page, parallel to lines (at dnext rows). */
  detailAdvance: (number | null)[];
  /** True while one task's detail owns the panel (list pager hidden). */
  detailMode: boolean;
  /** The selected task in detail mode, when present. */
  selectedKey?: string;
  offset: number;
  pageSize: number;
  total: number;
}

/**
 * One bounded panel page with navigation. The page capacity reserves rows
 * for the header plus both pager rows, so every middle page holds the same
 * number of tasks and no task is skipped or repeated across pages.
 * An expanded task owns the panel (detail mode): the list pager and other
 * tasks hide, the selected task keeps its row, and collapsing it returns
 * to the same list page (offset preserved). Detail contents are never
 * dropped: `detailOffsets` pages through every line with the pager rows
 * reserved before the take is computed, so the down entry always exists
 * while more lines remain and advancing never skips a line. A terminal
 * shorter than 4 panel rows cannot show detail lines and degrades to
 * the task row only. The caller caps maxLines from the terminal height
 * (at most 6 rows).
 */
export function panelPage(
  tasks: readonly PanelTask[],
  opts: { collapsed?: boolean; expandedKeys?: ReadonlySet<string>; width?: number; maxLines?: number; now?: number; offset?: number; detailOffsets?: ReadonlyMap<string, number> } = {},
): PanelPage {
  const maxLines = Math.max(1, Math.min(6, opts.maxLines ?? 6));
  const now = opts.now ?? Date.now();
  const width = opts.width;
  const summary = panelSummaryLine(tasks, { now, width });
  const done = (p: Partial<PanelPage>): PanelPage => ({ lines: [summary], taskKeys: [null], nav: [null], detailKeys: [null], detailAdvance: [null], detailMode: false, offset: 0, pageSize: 1, total: tasks.length, ...p });
  if (opts.collapsed || !tasks.length) return done({});
  const sorted = panelSorted(tasks);
  const expanded = opts.expandedKeys ?? new Set<string>();
  const pageSize = Math.max(1, maxLines - 3);
  const maxOffset = Math.max(0, Math.ceil(sorted.length / pageSize) - 1) * pageSize;
  const offset = Math.min(Math.max(0, opts.offset ?? 0), maxOffset);
  const lines: string[] = [summary];
  const taskKeys: (string | null)[] = [null];
  const nav: (PanelNav | null)[] = [null];
  const detailKeys: (string | null)[] = [null];
  const detailAdvance: (number | null)[] = [null];
  // Detail mode: one selected task owns the panel; the list and its
  // pager hide so detail rows are never squeezed by fixed placeholders.
  const selected = sorted.find((t) => expanded.has(t.key));
  if (selected) {
    lines.push(panelTaskLine(selected, { now, width }));
    taskKeys.push(selected.key);
    nav.push(null);
    detailKeys.push(null);
    detailAdvance.push(null);
    const budget = Math.max(0, maxLines - 2);
    const details = panelTaskDetailLines(selected, width ? Math.max(10, width - 2) : undefined);
    const dOffset = Math.min(Math.max(0, opts.detailOffsets?.get(selected.key) ?? 0), Math.max(0, details.length - 1));
    let rows = 0;
    const showPrev = dOffset > 0;
    const more = dOffset + 1 < details.length;
    let take = Math.min(Math.max(0, budget - (showPrev ? 1 : 0) - (more ? 1 : 0)), Math.max(0, details.length - dOffset));
    // A tiny panel still shows at least one line: drop the up entry
    // before dropping content, so paging never stalls with take = 0.
    let prevShown = showPrev;
    if (take < 1 && details.length - dOffset > 0 && budget >= 1) {
      prevShown = false;
      take = Math.min(Math.max(0, budget - 1), Math.max(0, details.length - dOffset));
    }
    if (prevShown && rows + 1 <= budget) {
      lines.push('↑ 上（点击）');
      taskKeys.push(null);
      nav.push('dprev');
      detailKeys.push(selected.key);
      detailAdvance.push(take);
      rows += 1;
    }
    for (let i = 0; i < take && rows + 1 <= budget; i++) {
      lines.push(details[dOffset + i]!);
      taskKeys.push(null);
      nav.push(null);
      detailKeys.push(null);
      detailAdvance.push(null);
      rows += 1;
    }
    if (dOffset + take < details.length && rows + 1 <= budget) {
      lines.push(width ? truncateToWidth(`↓ 下（点击，还有 ${details.length - dOffset - take} 行）`, width) : `↓ 下（点击，还有 ${details.length - dOffset - take} 行）`);
      taskKeys.push(null);
      nav.push('dnext');
      detailKeys.push(selected.key);
      detailAdvance.push(take);
      rows += 1;
    }
    return { lines, taskKeys, nav, detailKeys, detailAdvance, detailMode: true, selectedKey: selected.key, offset, pageSize, total: sorted.length };
  }
  const page = sorted.slice(offset, offset + pageSize);
  if (offset > 0) {
    lines.push(width ? truncateToWidth('↑ 前一页（点击）', width) : '↑ 前一页（点击）');
    taskKeys.push(null);
    nav.push('prev');
    detailKeys.push(null);
    detailAdvance.push(null);
  }
  const hasNext = offset + pageSize < sorted.length;
  const budget = Math.max(0, maxLines - lines.length - (hasNext ? 1 : 0));
  let rows = 0;
  for (const task of page) {
    if (rows + 1 > budget) break;
    lines.push(panelTaskLine(task, { now, width }));
    taskKeys.push(task.key);
    nav.push(null);
    detailKeys.push(null);
    detailAdvance.push(null);
    rows += 1;
  }
  if (hasNext) {
    lines.push(width ? truncateToWidth(`↓ 后一页（点击，还有 ${sorted.length - offset - pageSize} 个）`, width) : `↓ 后一页（点击，还有 ${sorted.length - offset - pageSize} 个）`);
    taskKeys.push(null);
    nav.push('next');
    detailKeys.push(null);
    detailAdvance.push(null);
  }
  return { lines, taskKeys, nav, detailKeys, detailAdvance, detailMode: false, offset, pageSize, total: sorted.length };
}

/**
 * Panel rows for the current fold state. Collapsed is always the summary
 * line; expanded is header plus a bounded task list with pager rows.
 */
export function panelLines(
  tasks: readonly PanelTask[],
  opts: { collapsed?: boolean; expandedKeys?: ReadonlySet<string>; width?: number; maxLines?: number; now?: number; offset?: number; detailOffsets?: ReadonlyMap<string, number> } = {},
): string[] {
  return panelPage(tasks, opts).lines;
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

/**
 * Display form of a tool-stage purpose: only the current action.
 *
 * The model sometimes writes a recap of finished work before the
 * current action (a completed-work clause, then a currently-doing
 * clause); the stage title shows only the current action. This is a
 * display-only, restrained transform for explicit tool-stage purposes:
 * other text (public progress, the committed answer, Markdown) and the
 * stored purpose itself are never rewritten, and a recap clause is
 * dropped only for that explicit template.
 */
export function displayPurpose(purpose: string): string {
  const m = /^([^，,。；;]+)[，,。；;]\s*(?:现在正在|接下来正在|目前正在|正在|正)(.+)$/.exec(purpose.trim());
  if (!m) return purpose;
  const recap = m[1]!;
  const current = m[2]!.trim().replace(/[。\.]+$/, '');
  if (!current) return purpose;
  const past = /(已|已经|刚|摸清|查清|确认|完成|看完|读完|找完|核完|对完|查完|写完|改完)/.test(recap);
  return past ? current : purpose;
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
  const line = purpose ? `⏺ ${displayPurpose(purpose)}` : toolPhase();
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
  if (state === 'pending') return '…';
  if (state === 'running') return frame ?? STAGE_RUNNING_FRAMES[0];
  if (state === 'awaiting') return '…';
  if (state === 'done') return '✓';
  if (state === 'failed') return '✗ failed';
  return '⏸';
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

/** Compact status marker shared by standalone stage titles and inline progress markers. */
export function stageInlineMarker(
  status: StageStatus,
  opts: { frame?: string; failed?: number } = {},
): string {
  if (status === 'running') return opts.frame ?? STAGE_RUNNING_FRAMES[0];
  if (status === 'done') return '✓';
  if (status === 'failed') return `✗ failed${opts.failed && opts.failed > 1 ? ` ×${opts.failed}` : ''}`;
  if (status === 'awaiting') return '…';
  return '⏸';
}

/**
 * Persistent title line for one stage: the public purpose when present,
 * otherwise the real tool name, plus one compact observable status
 * marker. A title with no purpose and no public progress names the
 * tool (for example `✓ read`): a bare marker would identify no call
 * and leave an orphan check with nothing to click. No path,
 * statistic or separate verbose status word appears, and a result
 * that has not been paired is never claimed as done.
 *
 * An expanded stage carries no marker here: the per-call headers
 * below it carry the per-call markers, so the same call and its
 * stage never show two checks (or two spinners) at once. The title
 * stays as the clickable heading with the purpose or tool name only.
 */
export function stageTitleLine(
  name: string,
  calls: readonly ToolCallRec[],
  opts: { settled?: boolean; advanced?: boolean; frame?: string; expanded?: boolean } = {},
): string {
  const status = stageStatus(calls, opts);
  const rawPurpose = calls.find((c) => c.purpose)?.purpose;
  const ident = rawPurpose ? displayPurpose(rawPurpose) : name;
  if (opts.expanded) return ident;
  const failed = calls.filter((c) => c.result?.isError).length;
  const marker = stageInlineMarker(status, { frame: opts.frame, failed });
  return status === 'failed' ? `✗ ${ident} failed${failed > 1 ? ` ×${failed}` : ''}` : `${marker} ${ident}`;
}

/**
 * Compact startup summary for a newly started goal: one line with the
 * objective once, remaining time and continuation count. Full details
 * stay on `/goal status`; other goal command texts pass through unchanged.
 */
export function compactGoalStart(text: string): string {
  if (!text.startsWith('已启动目标')) return text;
  const objective = /^目标：(.+)$/m.exec(text)?.[1]?.trim();
  if (!objective) return text;
  const rounds = /^轮次：续行 (\d+)\/(\d+)/m.exec(text);
  const minutes = /^已启动目标（限额：(\d+) 分钟/m.exec(text)?.[1]
    ?? /^时限：.*分钟上限 (\d+)/m.exec(text)?.[1];
  const bits = [
    minutes ? `剩余 ${minutes} 分钟` : undefined,
    rounds ? `续行 ${rounds[1]}/${rounds[2]}` : undefined,
  ].filter(Boolean);
  return `已启动目标：${objective}${bits.length ? `（${bits.join(' · ')}）` : ''}`;
}

/**
 * Goal round echo shown in the transcript without repeating the objective.
 * The first round has no echo line: the compact startup line already
 * names the objective, so a first-round echo would only repeat it.
 * Continuation rounds keep their compact label.
 */
export function goalRoundDisplay(display: string): string {
  const d = display.trim();
  if (/^目标：/.test(d)) return '';
  if (/^目标续行/.test(d)) return d.split('：')[0] ?? d;
  return display;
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
  if (purpose) lines.push(`⏺ ${displayPurpose(purpose)}`);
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
