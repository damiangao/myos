/**
 * Interactive TUI (`myos` with no arguments lands here).
 *
 * Why it must exist: `myos chat` restarts the process and recalls memory on every message, which wears thin;
 * and without a TUI adoption stays at zero — the first step to replacing Orca is wanting to stay inside it.
 *
 * Built on pi-tui (pi's own UI library); no custom renderer.
 */
import { CombinedAutocompleteProvider, Container, Editor, Markdown, MouseRegion, ProcessTerminal, ScrollView, SelectList, Spacer, Text, TuiAltScreen, TuiMainScreen, VStack, matchesKey, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { handleSlash, HELP } from './commands.ts';
import { SLASH_COMMANDS, findFd, expandedCallSections, expandedSectionMeta, stageStatus, stageTitleLine, stageInlineMarker, displayPurpose, STAGE_RUNNING_FRAMES, sameStage, findToolResultTarget, finalTextAction, ctrlCAction, callState, callStateLabel, compactCallArgs, availableOutputText, outputTextLines, taskProgressLine, compactGoalStart, goalRoundDisplay, applyPanelProgress, applyPanelBackground, panelSummaryLine, panelPage, type ToolCallRec, type PanelTask } from './interaction.ts';
import { installTuiKeybindings } from './keybindings.ts';
import { Footer } from './footer.ts';
import { addNote } from '../harness/feedback.ts';
import type { TaskProgress, ToolStateUpdate } from '../harness/stream.ts';
import type { BackgroundJobInfo, BackgroundNotice } from '../harness/background.ts';
import {
  runGoalLoop,
  type GoalAfterRoundResult, type GoalBackgroundWakeOutcome, type GoalCommandOutcome, type GoalNextRoundResult,
  type GoalResumeOutcome, type GoalRoundOutcome, type GoalRoundTicket,
} from '../harness/goal.ts';
import { editorThemeFor, terminalThemes, red } from './theme.ts';

/**
 * Markdown progress text with an optional compact status marker appended to
 * its last line. Keeping the marker on the same line keeps public progress
 * and tool state compact and avoids an orphan status line.
 *
 * When the block carries a purposeless tool's marker it renders in
 * action-only mode: a recap-prefixed progress sentence shows only its
 * current action (the same display-only transform as a tool purpose).
 * The stored text is never rewritten and the mode can be switched off,
 * so the original sentence and any final answer stay verbatim.
 */
export class InlineStatusText implements Component {
  private readonly markdown: Markdown;
  private rawText: string;
  private marker = '';
  private actionOnly = false;
  constructor(text: string, theme: any) {
    this.rawText = text;
    this.markdown = new Markdown(text, 1, 0, theme);
  }
  private displayText(text: string): string {
    return this.actionOnly ? displayPurpose(text) : text;
  }
  setText(text: string): void {
    this.rawText = text;
    this.markdown.setText(this.displayText(text));
  }
  setActionOnly(enabled: boolean): void {
    if (this.actionOnly === enabled) return;
    this.actionOnly = enabled;
    this.markdown.setText(this.displayText(this.rawText));
  }
  setMarker(marker: string): void {
    if (this.marker === marker) return;
    this.marker = marker;
  }
  invalidate(): void {
    this.markdown.invalidate();
  }
  render(width: number): readonly string[] {
    const marker = this.marker;
    const reserve = marker ? visibleWidth(marker) + 1 : 0;
    const contentWidth = Math.max(1, width - reserve);
    const lines = this.markdown.render(contentWidth);
    if (!marker || !lines.length) return lines;
    let idx = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i]!.replace(/\x1b\[[0-9;]*m/g, '').trim()) { idx = i; break; }
    }
    if (idx < 0) return lines;
    // Narrow screen: never let the marker wrap onto a line of its own.
    // If the last text line cannot fit the marker within width, omit
    // the marker for this render instead of showing a bare check.
    const lastTrimmed = lines[idx]!.replace(/\s+$/, '');
    if (visibleWidth(lastTrimmed) + 1 + visibleWidth(marker) > width) return lines;
    const out = lines.map((line, i) => {
      if (i === idx) {
        const trimmed = line.replace(/\s+$/, '');
        const used = visibleWidth(trimmed) + 1 + visibleWidth(marker);
        return trimmed + ' ' + marker + ' '.repeat(Math.max(0, width - used));
      }
      return line + ' '.repeat(Math.max(0, width - visibleWidth(line)));
    });
    return out;
  }
}

export interface ChatTuiOptions {
  /** Run in the main screen instead of the alt screen */
  inline?: boolean;
  /** Absolute cwd used for @file completion */
  absCwd?: string;
  /** Image bytes pasted with Ctrl+V */
  onImage?: (bytes: Uint8Array) => void;
  /** Footer display: current directory (optional) */
  cwd?: string;
  /** Current session id shown in the footer, matching the --resume printed on exit */
  sessionId?: string;
  /** Committed conversation, replayed on entry so a resumed session shows what came before */
  loadHistory?: () => Promise<{ role: 'user' | 'assistant'; text: string }[]>;
  /** Session list for the /resume picker (used when no argument is given) */
  listSessions?: () => Promise<{ id: string; label: string }[]>;
  /** Selectable models for the /model picker (used when no argument is given) */
  listModels?: (registry?: boolean) => Promise<{ id: string; name: string; description?: string }[]>;
  /** Called after a session switch (/new, /resume, /reload) to replay history and refresh the footer */
  onSessionSwitched?: (fn: () => void) => void;
  /** Model and thinking level the footer starts with */
  modelLabel?: string;
  thinkingLabel?: string;
  /** Refetched after each turn so the footer can show usage, cost and context fill */
  status?: () => Promise<{ model?: string; thinking?: string; session?: string; usage?: import('./footer.ts').FooterUsage }>;
  /** Current git branch (footer line 1, as pi shows it) */
  branch?: string;
  /** Startup hints (uninitialized project, trust not granted) rendered inside the UI, so building the screen does not wipe them */
  hints?: string[];
  /**
   * Project trust prompt. Passed only when protected resources exist and no decision is saved.
   * Why ask: `.claude/skills` and `.myos/extensions` steer the model or execute code,
   * so loading them automatically in an untrusted repo lets someone else's repo change your agent.
   */
  trust?: {
    paths: string[];
    /** After the user chooses: returns one line to show. On 'memory' the caller writes trust.json */
    choose: (choice: 'once' | 'always' | 'deny') => Promise<string>;
  };
  title: string;
  /** Project home that judgements are written to */
  home: string;
  ctx?: {
    newSession: () => Promise<string>;
    resume: (id?: string) => Promise<string>;
    model: (name?: string) => Promise<string>;
    thinking: (level?: string) => Promise<string>;
    routes?: (name?: string) => Promise<string>;
    thinkingOptions?: () => Promise<{ current: string; levels: string[] } | null>;
    tierList?: () => Promise<{ tier: string; provider: string; model: string; thinking: string; overridden: boolean }[]>;
    thinkingLevelsFor?: (modelName: string) => Promise<string[]>;
    saveTier?: (tier: 'weak' | 'strong', modelName: string, thinking: string) => Promise<string>;
    trust: () => Promise<string>;
    reload: () => Promise<string>;
    treeList: () => Promise<{ id: string; depth: number; label: string; description: string }[]>;
    fork: () => Promise<string>;
    clone: () => Promise<string>;
    btw: (question: string) => Promise<string>;
    name: (name?: string) => Promise<string>;
    session: () => Promise<string>;
    settings: () => Promise<string>;
    hotkeys: () => Promise<string>;
    template: (name: string, args: string) => Promise<string | undefined>;
    skillAsCommand: (name: string, args: string) => Promise<string | undefined>;
    compact: (instructions?: string) => Promise<string>;
    copy: () => Promise<string>;
    export: (dir?: string) => Promise<string>;
    goal?: (args: string) => Promise<GoalCommandOutcome>;
    goalNextRound?: () => Promise<GoalNextRoundResult>;
    goalAfterRound?: (ticket: GoalRoundTicket, outcome: GoalRoundOutcome) => Promise<GoalAfterRoundResult>;
    goalAbortRound?: (ticket: GoalRoundTicket | undefined, reason: string) => Promise<GoalAfterRoundResult>;
    goalResumePending?: () => Promise<GoalResumeOutcome>;
    goalBackgroundWake?: () => Promise<GoalBackgroundWakeOutcome>;
    background?: (args: string) => Promise<string>;
    backgroundNotices?: () => Promise<BackgroundNotice[]>;
    /** Read-only background snapshot for the persistent subagent panel; never consumes notices. */
    backgroundDelegates?: () => Promise<BackgroundJobInfo[]>;
  };
  /** Handle one message and return the final answer; onProgress streams deltas */
  ask: (
    text: string,
    onProgress: (delta: string) => void,
    signal: AbortSignal,
    onTool: (name: string, args?: string, callId?: string, purpose?: string, progress?: string, progressAppends?: boolean, state?: ToolStateUpdate) => void,
    onToolResult?: (name: string, text: string, isError: boolean, callId?: string) => void,
    display?: string,
    askOpts?: { runId?: string; goalRound?: boolean },
    onTask?: (task: TaskProgress) => void,
  ) => Promise<{ ok: boolean; text: string; note?: string; status?: string; runId?: string; events?: readonly any[]; usage?: unknown }>;
  onExit?: () => void | Promise<void>;
}

/**
 * Stall line for a turn with no new progress for over 5s. States how
 * long we have waited, how to interrupt, and the last real progress —
 * never a guess about what the upstream is doing.
 */
export function stallMessage(totalSecs: number, idleSecs: number, lastProgress: string): string {
  return `等待中… ${idleSecs}s 无新进度（已总计 ${totalSecs}s，最近：${lastProgress}；Ctrl-C 可中断）`;
}

export async function startChatTui(opt: ChatTuiOptions): Promise<void> {
  installTuiKeybindings();
  // Appearance-aware themes: light terminals get readable amber titles and soft purple code.
  const themes = await terminalThemes();
  const mdTheme = themes.markdown;
  const listTheme = themes.selectList;
  // All summary, border and hint colors derive from these themes (never fixed ANSI or dim).
  const hint = (s: string) => mdTheme.quote(s);
  const warn = (s: string) => mdTheme.heading(s);
  const titleStyle = (s: string) => mdTheme.heading(s);
  // Grey italic phase lines: pi italic is identity, so add SGR 3 explicitly (muted + italic stays readable).
  // The reset is SGR 23 (italic only), never a bare reset: a bare reset would clear the stage block background.
  const phaseStyle = (s: string) => `\x1b[3m${hint(s)}\x1b[23m`;
  const toolNameStyle = (s: string) => `\x1b[1m${mdTheme.heading(s)}\x1b[22m`;
  // Scoped foreground only (SGR 39), for the same background-survival reason as the phase line.
  const errorStyle = (s: string) => `\x1b[31m${s}\x1b[39m`;
  // Only fullscreen (alt screen) scrolls: the transcript goes into a ScrollView driven by PageUp/PageDown.
  // Without a real terminal (pipes, tests) fall back to the main screen; startup must not fail.
  const terminal = new ProcessTerminal();
  let tui: TuiAltScreen | TuiMainScreen;
  const fullscreen = () => {
    try { return new TuiAltScreen(terminal); } catch { return undefined; }
  };
  const alt = opt.inline ? undefined : fullscreen();
  tui = alt ?? new TuiMainScreen(terminal);
  const out = new Container();
  const editor = new Editor(tui, editorThemeFor((s: string) => mdTheme.codeBlockBorder(s)) as any, { paddingX: 1 });

  // Layout mirrors pi's chat-viewport: a scrollable transcript above a fixed dock holding editor + footer
  const footer = new Footer(hint);
  const titleText = new Text(titleStyle(opt.title), 1, 0);
  out.addChild(titleText);
  out.addChild(new Text(hint('Enter 发送 · Ctrl+Enter 换行（终端支持时）· Ctrl-C 中断，空闲时退出'), 1, 0));
  for (const h of opt.hints ?? []) out.addChild(new Text(warn(h), 1, 0));

  // Persistent subagent panel: a compact view above the editor that only
  // re-renders in place, so polling never rebuilds the editor or wipes a draft.
  // Fold state and per-task detail expansion live here, not in the model state.
  let panelTasks: PanelTask[] = [];
  let panelCollapsed = false;
  let panelTurn = 0;
  let panelOffset = 0;
  const panelExpanded = new Set<string>();
  const panelDetailOffsets = new Map<string, number>();
  const panelMaxLines = (): number => {
    const rows = terminal.rows || 24;
    if (rows <= 10) return 2;
    if (rows <= 16) return 3;
    if (rows <= 22) return 4;
    return 6;
  };
  const panelBox = new Container();
  const panelHeader = new Text(hint(panelSummaryLine([])), 1, 0);
  const renderPanel = (): void => {
    // No tasks yet: the panel stays hidden rather than printing an empty
    // summary row below the waiting hint on every idle screen.
    if (!panelTasks.length) {
      for (const child of [...panelBox.children]) panelBox.removeChild(child);
      return;
    }
    const width = terminal.columns || 80;
    const maxLines = panelMaxLines();
    const page = panelPage(panelTasks, {
      collapsed: panelCollapsed,
      expandedKeys: panelExpanded,
      width: Math.max(10, width - 2),
      maxLines,
      offset: panelOffset,
      detailOffsets: panelDetailOffsets,
    });
    panelOffset = page.offset;
    const suffix = alt ? '（点击）' : '';
    // Text has one column of padding each side; keep the header on one row.
    const header = `${panelCollapsed ? '▸' : '▾'} ${panelSummaryLine(panelTasks, { width: Math.max(10, width - 14) })}${suffix}`;
    panelHeader.setText(hint(header));
    // Rebuild only this panel's rows; the editor component is never touched.
    for (const child of [...panelBox.children]) panelBox.removeChild(child);
    const click = (kind: 'fold' | 'task' | 'prev' | 'next' | 'dprev' | 'dnext', key?: string, advance?: number) => (event: any) => {
      if (event.type !== 'click' || event.button !== 'left') return undefined;
      if (kind === 'fold') panelCollapsed = !panelCollapsed;
      else if (kind === 'task' && key) {
        // One selected task owns the detail view; selecting another moves
        // the selection, collapsing returns to the unchanged list page.
        if (panelExpanded.has(key)) { panelExpanded.delete(key); panelDetailOffsets.delete(key); }
        else { panelExpanded.clear(); panelExpanded.add(key); }
      } else if (kind === 'prev') panelOffset = Math.max(0, page.offset - page.pageSize);
      else if (kind === 'next') panelOffset = page.offset + page.pageSize;
      else if ((kind === 'dprev' || kind === 'dnext') && key) {
        // Advance by the lines this page actually showed: never skip a line.
        const step = Math.max(1, advance ?? 1);
        const cur = panelDetailOffsets.get(key) ?? 0;
        panelDetailOffsets.set(key, Math.max(0, cur + (kind === 'dnext' ? step : -step)));
      }
      renderPanel();
      tui.requestRender();
      return { handled: true, render: true };
    };
    if (alt) {
      panelBox.addChild(new MouseRegion(panelHeader, click('fold')));
    } else {
      panelBox.addChild(panelHeader);
    }
    // Lines after the summary (panelPage lines[0] is the same summary).
    for (let i = 1; i < page.lines.length; i++) {
      const text = page.lines[i]!;
      const line = new Text(hint(text), 1, 0);
      const taskKey = page.taskKeys[i];
      const nav = page.nav[i];
      const detailKey = page.detailKeys[i];
      if (alt && taskKey) panelBox.addChild(new MouseRegion(line, click('task', taskKey)));
      else if (alt && nav) panelBox.addChild(new MouseRegion(line, click(nav, detailKey ?? undefined, page.detailAdvance[i] ?? undefined)));
      else panelBox.addChild(line);
    }
  };
  renderPanel();

  let transcript: ScrollView | undefined;
  if (alt) {
    // As in pi's chat-viewport: scrollable transcript, fixed dock (editor + footer)
    transcript = new ScrollView(out, { follow: 'end', primary: true, overscroll: 'chain', scrollbar: 'auto' });
    const dock = new VStack([
      { component: panelBox, shrink: 1, minSize: 0 },
      { component: editor, shrink: 1, minSize: 3 },
      { component: footer, shrink: 1, minSize: 0 },
    ]);
    // The alt screen does not use addChild: it wants a layoutRoot (pi mounts fullscreenLayoutRoot the same way)
    alt.setLayoutRoot(new VStack([
      { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: 'auto', grow: 0, shrink: 1, minSize: 1 },
    ]));
  } else {
    // The main screen has no scroll layout engine: a ScrollView gets height 0 there, so stack plainly
    tui.addChild(out);
    tui.addChild(panelBox);
    tui.addChild(editor);
    tui.addChild(footer);
  }
  tui.setFocus(editor);

  // Completion uses pi-tui's CombinedAutocompleteProvider: slash commands and @file paths together;
  // the hand-written SlashAutocomplete only completed commands (see docs/plan/pi-scan.md)
  // File completion needs `fd` (pi's design: without it only commands complete); probed once
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(SLASH_COMMANDS, opt.absCwd ?? process.cwd(), findFd()));

  let busy = false;
  let ctl: AbortController | undefined;
  let driveCtl: AbortController | undefined;
  // The active turn's loader pin, shared so transcript lines added
  // outside runAsk (Ctrl+O, busy and paste hints) also keep the
  // waiting hint at the newest (last) position.
  let pinActiveLoader: (() => void) | undefined;
  let noticeTimer: ReturnType<typeof setInterval> | undefined;
  let goalWakeTimer: ReturnType<typeof setInterval> | undefined;
  let panelTimer: ReturnType<typeof setInterval> | undefined;

  const exit = async () => {
    if (noticeTimer) clearInterval(noticeTimer);
    if (goalWakeTimer) clearInterval(goalWakeTimer);
    if (panelTimer) clearInterval(panelTimer);
    await opt.onExit?.();
    tui.stop();
    process.exit(0);
  };

  /** `/resume` with no argument opens a picker (pi and Claude Code let you choose, not memorize hashes) */
  const pickSession = async (query?: string) => {
    if (query) return (await opt.ctx?.resume(query)) ?? '不支持';
    const sessions = (await opt.listSessions?.()) ?? [];
    if (!sessions.length) return '还没有会话';
    // Same as pi: always show the picker, even for one entry; predictable and keeps search discoverable

    return new Promise<string>((resolve) => {
      const list = new SelectList(
        sessions.map((s) => ({ value: s.id, label: s.id, description: s.label })),
        Math.min(sessions.length, 10),
        listTheme,
      );
      const hintEl = new Text(hint('切到哪个会话？（输入可筛选 · ↑↓ 选 · Enter 确认 · Esc 取消）'), 1, 0);
      out.addChild(hintEl);
      out.addChild(list);
      tui.setFocus(list);
      tui.requestRender();

      // Type to filter: pi's session picker searches too; arrow-key-only is unusable
      let query = '';
      const onType = (data: string): any => {
        if (matchesKey(data, 'ctrl+c')) return undefined;
        if (data === '\r' || data === '\n') return undefined; // if (data === '\r' || data === '\n') return undefined; // let SelectList handle it
        if (data === '\x1b') return undefined;                 // if (data === '\x1b') return undefined;                 // Esc goes to onCancel
        if (data === '\x7f') { query = query.slice(0, -1); }
        else if (/^[\x20-\x7e\u4e00-\u9fff]+$/.test(data)) { query += data; }
        else return undefined;
        list.setFilter(query);
        hintEl.setText(hint(`筛选：${query || '（全部）'}　↑↓ 选 · Enter 确认 · Esc 取消`));
        tui.requestRender();
        return { consume: true };
      };
      const offType = tui.addInputListener(onType);

      const done = async (id?: string) => {
        offType();          // offType();          // without this, typing after a cancel keeps feeding the filter
        out.removeChild(list);
        out.removeChild(hintEl);
        tui.setFocus(editor);
        tui.requestRender();
        if (!id) { resolve('已取消'); return; }
        resolve((await opt.ctx?.resume(id)) ?? '不支持');
      };
      list.onSelect = (item) => { void done(item.value); };
      list.onCancel = () => { void done(); };
    });
  };

  /** `/model` picker: list plus type-to-filter (pi's /model is a picker too) */
  const pickModel = async (name?: string) => {
    if (name) return (await opt.ctx?.model(name)) ?? '不支持';
    const models = (await opt.listModels?.()) ?? [];
    if (!models.length) return '没有可选模型';
    return new Promise<string>((resolve) => {
      const list = new SelectList(
        models.map((m) => ({ value: m.id, label: m.name, description: m.description })),
        Math.min(models.length, 10),
        listTheme,
      );
      const hintEl = new Text(hint('换哪个模型？（输入可筛选 · ↑↓ 选 · Enter 确认 · Esc 取消）'), 1, 0);
      out.addChild(hintEl);
      out.addChild(list);
      tui.setFocus(list);
      tui.requestRender();

      let query = '';
      const onType = (data: string): any => {
        if (data === '\r' || data === '\n' || data === '\x1b') return undefined;
        if (data === '\x7f') query = query.slice(0, -1);
        else if (/^[\x20-\x7e\u4e00-\u9fff]+$/.test(data)) query += data;
        else return undefined;
        list.setFilter(query);
        hintEl.setText(hint(`筛选：${query || '（全部）'}　↑↓ 选 · Enter 确认 · Esc 取消`));
        tui.requestRender();
        return { consume: true };
      };
      const offType = tui.addInputListener(onType);
      const done = async (id?: string) => {
        offType();
        out.removeChild(list);
        out.removeChild(hintEl);
        tui.setFocus(editor);
        tui.requestRender();
        if (!id) { resolve('已取消'); return; }
        resolve((await opt.ctx?.model(id)) ?? '不支持');
      };
      list.onSelect = (item) => { void done(item.value); };
      list.onCancel = () => { void done(); };
    });
  };

  // Tool placeholders: one block per stage, created at call time and filled
  // in place by call id. Each stage keeps a persistent title (purpose plus
  // its observable status) and, while expanded, individual call blocks;
  // every call has its own expand/collapse with live status and output.
  // `advanced` marks a stage a later stage or the answer text has
  // superseded; `settled` marks its turn as over. Both only ever move
  // forward, and both are driven by events, never by guessing.
  type ToolCallView = {
    rec: ToolCallRec;
    comp: Container;
    header: Text;
    details: Text;
    expanded: boolean;
  };
  type ToolGroup = {
    name: string;
    calls: ToolCallRec[];
    callViews: ToolCallView[];
    comp: Container;
    title: Text;
    expanded: boolean;
    advanced: boolean;
    settled: boolean;
    /** Preceding public progress line carrying this stage's compact marker, when present. */
    inlineHost?: InlineStatusText;
    /** Detaches the inline host when a late purpose takes over the stage title. */
    inlineDetach?: () => void;
  };
  const toolGroups: ToolGroup[] = [];
  let toolsExpanded = false;
  const currentFrame = () => STAGE_RUNNING_FRAMES[Math.floor(Date.now() / 1000) % STAGE_RUNNING_FRAMES.length];
  // Highlighted read output is cached per call: the one-second tick must never
  // re-highlight a large file body, only a result that actually changed.
  const highlightCache = new WeakMap<ToolCallRec, { text: string; lines: string[] }>();
  const readPathOf = (name: string, args?: string): string | undefined => {
    if (name !== 'read' || !args) return undefined;
    try {
      const parsed = JSON.parse(args);
      const pth = parsed?.path ?? parsed?.file_path;
      return typeof pth === 'string' && pth ? pth : undefined;
    } catch {
      return undefined;
    }
  };
  const outputLinesFor = (call: ToolCallRec, name: string, args: string | undefined, text: string): string[] => {
    const rawLines = outputTextLines(text);
    if (name === 'read') {
      const path = readPathOf(name, args);
      const lang = path && themes.languageFromPath ? themes.languageFromPath(path) : undefined;
      if (lang && themes.highlightCode) {
        const hit = highlightCache.get(call);
        if (hit && hit.text === text) return hit.lines;
        const lines = themes.highlightCode(text.replace(/\t/g, '   '), lang).slice(0, rawLines.length);
        highlightCache.set(call, { text, lines });
        return lines;
      }
    }
    return rawLines.map((l) => hint(l));
  };
  const callMetaText = (call: ToolCallRec): string => {
    if (call.result) {
      const section = expandedCallSections(call.name, [call])[0];
      return section ? expandedSectionMeta(section) : 'pending';
    }
    return call.callId ? `id=${call.callId}` : '';
  };
  const styleCallHeader = (call: ToolCallRec, expanded: boolean, g: ToolGroup, frame: string): string => {
    const state = callState(call, { settled: g.settled, advanced: g.advanced });
    const args = expanded ? (call.args ?? '') : compactCallArgs(call.args);
    const head = `${hint('⏺ ')}${toolNameStyle(call.name)}${args ? ` ${hint(args)}` : ''}`;
    const suffix = `  ${callStateLabel(state, frame)}`;
    return `${head}${state === 'failed' ? errorStyle(suffix) : hint(suffix)}`;
  };
  const applyToolState = (call: ToolCallRec, state?: ToolStateUpdate): void => {
    if (!state) return;
    call.liveStatus = state.status;
    if (state.output !== undefined) call.liveOutput = state.output;
    if (state.droppedLines !== undefined) call.droppedLines = state.droppedLines;
    if (state.droppedBytes !== undefined) call.droppedBytes = state.droppedBytes;
  };
  const renderCallView = (g: ToolGroup, view: ToolCallView, frame = currentFrame()): void => {
    const call = view.rec;
    const state = callState(call, { settled: g.settled, advanced: g.advanced });
    const available = availableOutputText(call);
    const lines = available !== undefined ? outputLinesFor(call, call.name, call.args, available) : [];
    const preview = lines.slice(-4);
    if (!g.expanded) {
      view.header.setText('');
      // Completed tools stay collapsed; only in-flight and failed calls keep
      // their latest four lines visible without requiring an expansion click.
      if (state === 'running' || state === 'failed') {
        view.details.setText(preview.length ? preview.map((l) => `   ${l}`).join('\n') : '');
      } else {
        view.details.setText('');
      }
      return;
    }
    view.header.setText(styleCallHeader(call, view.expanded, g, frame));
    if (view.expanded) {
      const meta = callMetaText(call);
      const out = meta ? [`  ${hint(meta)}`] : [];
      if (lines.length) for (const l of lines) out.push(`   ${l}`);
      else if (call.result) out.push(`   ${hint('(无文本输出)')}`);
      view.details.setText(out.join('\n'));
      return;
    }
    if (state === 'running' || state === 'failed') {
      if (preview.length) view.details.setText(preview.map((l) => `   ${l}`).join('\n'));
      else view.details.setText(state === 'failed' && call.result ? `   ${hint('(无文本输出)')}` : '');
      return;
    }
    view.details.setText('');
  };
  const renderGroup = (g: ToolGroup, frame = currentFrame()): void => {
    const status = stageStatus(g.calls, { settled: g.settled, advanced: g.advanced });
    const failed = g.calls.filter((c) => c.result?.isError).length;
    if (g.inlineHost) {
      // No separate title line: while collapsed the marker rides the
      // preceding progress line; while expanded the per-call headers
      // carry the markers, so the same call never shows two checks.
      g.title.setText('');
      if (g.expanded) {
        g.inlineHost.setMarker('');
      } else {
        const marker = stageInlineMarker(status, { frame, failed });
        g.inlineHost.setMarker(status === 'failed' ? errorStyle(marker) : hint(marker));
      }
    } else {
      // Collapsed, the title is the purpose or the real tool name
      // with one small marker and stays clickable; expanded, it is
      // that same heading without a marker, and the call headers
      // below carry the only checks.
      const line = stageTitleLine(g.name, g.calls, {
        settled: g.settled,
        advanced: g.advanced,
        frame,
        expanded: g.expanded,
      });
      if (!g.expanded && status === 'failed') g.title.setText(errorStyle(line));
      else g.title.setText(phaseStyle(line));
    }
    for (const view of g.callViews) renderCallView(g, view, frame);
  };
  const addCallView = (g: ToolGroup, call: ToolCallRec): ToolCallView => {
    const header = new Text('', 1, 0);
    const details = new Text('', 1, 0);
    const comp = new Container();
    const view: ToolCallView = { rec: call, comp, header, details, expanded: toolsExpanded };
    if (alt) {
      comp.addChild(new MouseRegion(header, (event) => {
        if (event.type !== 'click' || event.button !== 'left') return undefined;
        if (transcript) transcript.scrollTo(transcript.scrollTop, { disableFollow: true });
        view.expanded = !view.expanded;
        renderCallView(g, view);
        tui.requestRender();
        return { handled: true, render: true };
      }));
    } else {
      comp.addChild(header);
    }
    comp.addChild(details);
    g.callViews.push(view);
    g.comp.addChild(comp);
    renderCallView(g, view);
    return view;
  };
  const renderToolBlocks = () => {
    const frame = currentFrame();
    for (const g of toolGroups) renderGroup(g, frame);
    tui.requestRender();
  };

  /** `/tree`: an actual picker over the session tree, not a flat text dump */
  const pickTree = async () => {
    const rows = (await opt.ctx?.treeList?.()) ?? [];
    if (!rows.length) return '还没有会话';
    return new Promise<string>((resolve) => {
      const list = new SelectList(
        rows.map((r) => ({ value: r.id, label: r.label, description: r.description })),
        Math.min(rows.length, 12),
        listTheme,
      );
      const hintEl = new Text(hint('会话树（会话级：Enter 切到该会话 · ↑↓ 选 · Esc 取消；分支折叠与逐条消息定位还没做）'), 1, 0);
      out.addChild(hintEl);
      out.addChild(list);
      tui.setFocus(list);
      tui.requestRender();
      const done = async (id?: string) => {
        out.removeChild(list);
        out.removeChild(hintEl);
        tui.setFocus(editor);
        tui.requestRender();
        if (!id) { resolve('已取消'); return; }
        resolve((await opt.ctx?.resume(id)) ?? '不支持');
      };
      list.onSelect = (item) => { void done(item.value); };
      list.onCancel = () => { void done(); };
    });
  };

  /** `/thinking` with no argument opens a picker over the model's supported levels */
  const pickThinking = async () => {
    const opts = await opt.ctx?.thinkingOptions?.();
    if (!opts || !opts.levels.length) return (await opt.ctx?.thinking()) ?? '不支持';
    return new Promise<string>((resolve) => {
      const list = new SelectList(
        opts.levels.map((l) => ({ value: l, label: l === opts.current ? `${l}（当前）` : l, description: '' })),
        Math.min(opts.levels.length, 10),
        listTheme,
      );
      const hintEl = new Text(hint('思考档位（↑↓ 选 · Enter 确认 · Esc 取消）'), 1, 0);
      out.addChild(hintEl);
      out.addChild(list);
      tui.setFocus(list);
      tui.requestRender();
      const done = async (level?: string) => {
        out.removeChild(list);
        out.removeChild(hintEl);
        tui.setFocus(editor);
        tui.requestRender();
        if (!level) { resolve('已取消'); return; }
        resolve((await opt.ctx?.thinking(level)) ?? '不支持');
      };
      list.onSelect = (item) => { void done(item.value); };
      list.onCancel = () => { void done(); };
    });
  };

  /** One SelectList step; resolves the chosen value or undefined on cancel. */
  const pickOne = (items: { value: string; label: string; description: string }[], hintText: string) =>
    new Promise<string | undefined>((resolve) => {
      const list = new SelectList(items, Math.min(items.length, 10), listTheme);
      const hintEl = new Text(hint(hintText), 1, 0);
      out.addChild(hintEl);
      out.addChild(list);
      tui.setFocus(list);
      tui.requestRender();
      const done = (v?: string) => { out.removeChild(list); out.removeChild(hintEl); tui.setFocus(editor); tui.requestRender(); resolve(v); };
      list.onSelect = (item) => done(item.value);
      list.onCancel = () => done();
    });

  /** `/settings`: pick tier → model → thinking level, then persist to ~/.myos/tiers.yaml */
  const pickSettings = async () => {
    const tiers = await opt.ctx?.tierList?.() ?? [];
    if (!tiers.length) return (await opt.ctx?.settings()) ?? '不支持';
    const tier = await pickOne(
      tiers.map((t) => ({ value: t.tier, label: `${t.tier}: ${t.provider}/${t.model} · ${t.thinking}${t.overridden ? '（你的覆盖）' : ''}`, description: '' })),
      '改哪个档位？（↑↓ 选 · Enter 确认 · Esc 取消）',
    );
    if (!tier) return '已取消';
    const models = await opt.listModels?.(true) ?? [];
    if (!models.length) return '没有可选模型';
    const model = await pickOne(
      models.map((m) => ({ value: m.id, label: m.name, description: m.description ?? '' })),
      '用哪个模型？（↑↓ 选 · Enter 确认 · Esc 取消）',
    );
    if (!model) return '已取消';
    const levels = await opt.ctx?.thinkingLevelsFor?.(model) ?? [];
    if (!levels.length) return '该模型没有思考档位';
    const level = await pickOne(levels.map((l) => ({ value: l, label: l, description: '' })), '思考档位？（↑↓ 选 · Enter 确认 · Esc 取消）');
    if (!level) return '已取消';
    return (await opt.ctx?.saveTier?.(tier as 'weak' | 'strong', model, level)) ?? '不支持';
  };

  const refreshStatus = async () => {
    const info = await opt.status?.();
    // The heading follows the model/thinking actually in effect (status
    // already carries them); it must not keep showing the startup tier.
    if (info?.model && opt.cwd) {
      const withThinking = info.model.includes('•') ? info.model : `${info.model} · ${info.thinking ?? 'off'}`;
      titleText.setText(titleStyle(`MYOS · ${opt.cwd} · ${withThinking}`));
    }
    footer.set({
      pwd: `${opt.cwd ?? ''}${opt.branch ? ` (${opt.branch})` : ''}${(info?.session ?? opt.sessionId) ? ` · ${info?.session ?? opt.sessionId}` : ''}`,
      model: info?.model ?? opt.modelLabel ?? '',
      usage: info?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: null, contextWindow: 0, autoCompact: true },
    });
    tui.requestRender();
  };

  const printLine = (message?: string) => {
    out.addChild(new Text(hint(message ?? '不支持'), 1, 0));
    pinActiveLoader?.();
    void refreshStatus();
    return message ?? '不支持';
  };

  const runAsk = async (text: string, display?: string, askOpts?: { runId?: string; goalRound?: boolean }, outerSignal?: AbortSignal) => {
    // Each turn is a fresh identity scope for foreground tasks: the same
    // slot name in a later turn must never overwrite an earlier task.
    panelTurn += 1;
    const turn = panelTurn;
    const shownDisplay = askOpts?.goalRound && display ? goalRoundDisplay(display) : (display ?? text);
    // A goal first round has no echo line: the compact startup line
    // already names the objective (goalRoundDisplay returns '').
    if (shownDisplay) out.addChild(new Text(hint('你 ▸ ') + shownDisplay.slice(0, 200), 1, 0));
    const taskContainer = new Container();
    out.addChild(taskContainer);
    type TextBlock = { kind: 'text'; comp: Component; view: InlineStatusText; text: string; spacer?: Spacer; group?: ToolGroup };
    type Block = TextBlock | { kind: 'tool'; group: ToolGroup };
    const makeTextBlock = (initial: string): TextBlock => {
      const view = new InlineStatusText(initial, mdTheme);
      const block: TextBlock = { kind: 'text', comp: view, view, text: initial };
      if (alt) {
        block.comp = new MouseRegion(view, (event) => {
          if (event.type !== 'click' || event.button !== 'left') return undefined;
          const g = block.group;
          if (!g || g.inlineHost !== view) return undefined;
          if (transcript) transcript.scrollTo(transcript.scrollTop, { disableFollow: true });
          g.expanded = !g.expanded;
          renderGroup(g);
          tui.requestRender();
          return { handled: true, render: true };
        });
      }
      return block;
    };
    const liveBlock = makeTextBlock('');
    out.addChild(liveBlock.comp);
    const loader = new Text(hint(`${STAGE_RUNNING_FRAMES[0]} 思考中…`), 1, 0);
    out.addChild(loader);
    const pinLoader = () => {
      if (!out.children.includes(loader) || out.children[out.children.length - 1] === loader) return;
      out.removeChild(loader);
      out.addChild(loader);
    };
    pinActiveLoader = pinLoader;
    // Show elapsed seconds: without it, "thinking" and "hung" look identical.
    // Before any progress arrives, say what we are waiting on (upstream silence), not just "thinking".
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    let lastProgress = '尚无任何进度';
    // The stall line shows the last progress verbatim, so it must never
    // carry a tool name or path: a tool round is reported as its public
    // purpose, or — with no purpose stated — as the neutral activity
    // description the folded stage line carries.
    const noteProgress = (label: string) => { lastProgressAt = Date.now(); lastProgress = label; };
    const tick = setInterval(() => {
      const now = Date.now();
      const secs = Math.round((now - startedAt) / 1000);
      const idleSecs = Math.round((now - lastProgressAt) / 1000);
      const message = idleSecs > 5
        ? stallMessage(secs, idleSecs, lastProgress)
        : `思考中… ${secs}s（Ctrl-C 可中断）`;
      const frame = STAGE_RUNNING_FRAMES[Math.floor(now / 1000) % STAGE_RUNNING_FRAMES.length];
      loader.setText(hint(`${frame} ${message}`));
      pinLoader();
      // Re-render every stage each tick so the executing stage's marker
      // keeps rotating; settled stages keep identical text and cost
      // nothing (Text.setText ignores unchanged text).
      renderToolBlocks();
    }, 1000);
    const turnCtl = new AbortController();
    ctl = turnCtl;
    const onOuterAbort = () => turnCtl.abort();
    if (outerSignal) {
      if (outerSignal.aborted) turnCtl.abort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    turnCtl.signal.addEventListener('abort', () => {
      clearInterval(tick);
      loader.setText(warn('正在中断…'));
      tui.requestRender();
    }, { once: true });

    // Segmented timeline: text and tool blocks stay in actual chronological order.
    // Text appends to the last text block (a new block after tools); each tool call
    // creates its placeholder in place, and results fill it by call id so the final
    // answer never overwrites earlier segments.
    const blocks: Block[] = [liveBlock];
    // Pairing scope is this turn only: groups also accumulate in toolGroups
    // for the Ctrl+O view, but a later turn must never fill an earlier
    // turn's pending calls (and vice versa).
    const turnGroups: ToolGroup[] = [];
    let lastText = blocks[0] as Extract<Block, { kind: 'text' }>;
    // Starting a new stage supersedes every earlier stage of this turn:
    // they stopped executing, but until their results pair they are only
    // awaiting backfill, never done. Only the newest stage animates.
    const supersedeEarlier = () => {
      for (const g of turnGroups) {
        if (!g.advanced) { g.advanced = true; renderGroup(g); }
      }
    };
    const appendText = (delta: string) => {
      const last = blocks[blocks.length - 1];
      if (!last || last.kind !== 'text') {
        // Text after a tool block is the answer (or a later segment): one
        // blank line separates it from the progress group, while
        // consecutive stages stay compact. The spacer travels with the
        // text when the final segment moves to the end.
        let spacer: Spacer | undefined;
        if (last?.kind === 'tool') {
          spacer = new Spacer(1);
          out.addChild(spacer);
          supersedeEarlier();
        }
        const created = makeTextBlock('');
        created.spacer = spacer;
        out.addChild(created.comp);
        blocks.push(created);
        lastText = created;
      }
      lastText.text += delta;
      lastText.view.setText(lastText.text);
      pinLoader();
    };
    // Public text a fast round missed live: shown once, in its own
    // segment before the tool. It never becomes lastText, so the
    // committed answer still reconciles only against the trailing
    // segment and moveFinalToEnd still orders progress < tool < answer.
    const showProgress = (progress: string, beforeToolGroup?: ToolGroup, progressAppends?: boolean): TextBlock | undefined => {
      if (progressAppends) {
        // The unsent suffix of a partly streamed sentence: continue
        // the text segment that carried its prefix, verbatim, so the
        // sentence reads whole on one line. Anything else (no such
        // segment) falls through to a standalone segment below.
        const idx = beforeToolGroup
          ? blocks.findIndex((b) => b.kind === 'tool' && b.group === beforeToolGroup) - 1
          : blocks.length - 1;
        const target = idx >= 0 ? blocks[idx] : undefined;
        if (target && target.kind === 'text' && target.text.trim()) {
          if (!progress || target.text.endsWith(progress)) {
            noteProgress(target.text.trim());
            return target;
          }
          target.text += progress;
          target.view.setText(target.text);
          noteProgress(target.text.trim());
          return target;
        }
      }
      const text = progress.trim();
      if (!text) return undefined;
      const beforeIdx = beforeToolGroup ? blocks.findIndex((b) => b.kind === 'tool' && b.group === beforeToolGroup) : -1;
      const prevIdx = beforeIdx >= 0 ? beforeIdx - 1 : blocks.length - 1;
      const prev = prevIdx >= 0 ? blocks[prevIdx] : undefined;
      if (prev && prev.kind === 'text') {
        const prevText = prev.text.trim();
        if (prevText === text || prevText.endsWith(text)) {
          noteProgress(prevText);
          return prev;
        }
      }
      noteProgress(text);
      const block = makeTextBlock(text);
      if (beforeIdx < 0) {
        out.addChild(block.comp);
        blocks.push(block);
        pinLoader();
        return block;
      }
      blocks.splice(beforeIdx, 0, block);
      const tail = blocks.slice(beforeIdx + 1);
      for (const b of tail) {
        if (b.kind === 'text') { if (b.spacer) out.removeChild(b.spacer); out.removeChild(b.comp); }
        else out.removeChild(b.group.comp);
      }
      out.addChild(block.comp);
      for (const b of tail) {
        if (b.kind === 'text') { if (b.spacer) out.addChild(b.spacer); out.addChild(b.comp); }
        else out.addChild(b.group.comp);
      }
      pinLoader();
      return block;
    };
    // Fold a purposeless stage's marker onto a descriptive progress
    // block. Binding is display-only: the block keeps its original
    // text, rendered action-only while it carries the marker.
    const bindInlineHost = (group: ToolGroup, host: TextBlock | undefined): void => {
      if (!host || group.inlineHost || host.group) return;
      if (group.calls.some((c) => c.purpose)) return;
      group.inlineHost = host.view;
      host.group = group;
      host.view.setActionOnly(true);
      group.inlineDetach = () => {
        if (host.group === group) host.group = undefined;
        host.view.setActionOnly(false);
        host.view.setMarker('');
      };
    };
    // Late results land in tool blocks that already sit before the final text segment.
    const moveFinalToEnd = () => {
      const idx = blocks.indexOf(lastText);
      if (idx < 0 || idx === blocks.length - 1) return;
      blocks.splice(idx, 1);
      blocks.push(lastText);
      if (lastText.spacer) { out.removeChild(lastText.spacer); out.addChild(lastText.spacer); }
      out.removeChild(lastText.comp);
      out.addChild(lastText.comp);
      pinLoader();
    };
    // One block per stage. In fullscreen the persistent title sits in a
    // MouseRegion that handles only a left click (toggle this stage) and
    // passes everything else through, so drag selection and the editor
    // keep their behavior; plain mode gets no region at all. Dispatch
    // follows rendered (wrapped) heights and scroll offset on its own,
    // so no coordinate is ever hardcoded here.
    const createGroup = (name: string, call: ToolCallRec): ToolGroup => {
      supersedeEarlier();
      const title = new Text('', 1, 0);
      const comp = new Container();
      const group: ToolGroup = {
        name,
        calls: [call],
        callViews: [],
        comp,
        title,
        expanded: toolsExpanded,
        advanced: false,
        settled: false,
      };
      // A purposeless tool round after public progress folds its compact
      // status marker onto that progress line instead of adding an orphan
      // status line beneath it. A late unmatched result rebinds the same
      // way; with no descriptive progress block at all the stage title
      // itself names the tool, so its marker is never a bare orphan.
      const prev = blocks[blocks.length - 1];
      const host = !call.purpose && prev && prev.kind === 'text' && prev.text.trim() ? prev : undefined;
      bindInlineHost(group, host);
      if (alt) {
        comp.addChild(new MouseRegion(title, (event) => {
          if (event.type !== 'click' || event.button !== 'left') return undefined;
          // Keep the viewport where it is: follow-end must not yank the
          // title away when the details grow beneath it.
          if (transcript) transcript.scrollTo(transcript.scrollTop, { disableFollow: true });
          group.expanded = !group.expanded;
          renderGroup(group);
          return { handled: true, render: true };
        }));
      } else {
        comp.addChild(title);
      }
      toolGroups.push(group);
      turnGroups.push(group);
      addCallView(group, call);
      renderGroup(group);
      out.addChild(comp);
      blocks.push({ kind: 'tool', group });
      pinLoader();
      return group;
    };
    const taskViews = new Map<string, Text>();
    const onTask = (task: TaskProgress) => {
      const key = `${task.callId ?? ''}:${task.index}:${task.id}`;
      const line = taskProgressLine(task);
      noteProgress(`${task.id} ${task.phase}`);
      panelTasks = applyPanelProgress(panelTasks, task, turn);
      renderPanel();
      const existing = taskViews.get(key);
      if (existing) existing.setText(hint(line));
      else {
        const view = new Text(hint(line), 1, 0);
        taskViews.set(key, view);
        taskContainer.addChild(view);
      }
      tui.requestRender();
    };
    let result: Awaited<ReturnType<ChatTuiOptions['ask']>>;
    try {
      const r = await opt.ask(text, (delta) => {
        noteProgress('收到模型文本');
        appendText(delta);
        tui.requestRender();
      }, turnCtl.signal, (name, args, callId, purpose, progress, progressAppends, state) => {
        noteProgress(purpose ?? progress ?? '处理中…');
        // A rescan may fill arguments/purpose, and live state updates the
        // same record in place by call id instead of creating a second block.
        if (callId) {
          for (const g of turnGroups) {
            const existing = g.calls.find((c) => c.callId === callId);
            if (existing) {
              if (args) existing.args = args;
              if (purpose) {
                existing.purpose = purpose;
                if (g.inlineHost) {
                  g.inlineDetach?.();
                  g.inlineHost = undefined;
                  g.inlineDetach = undefined;
                }
              }
              applyToolState(existing, state);
              if (progress && !existing.progress) {
                existing.progress = progress;
                // A late progress backfill rebinds the marker onto the
                // progress block it just placed before this stage, so a
                // purposeless stage never keeps a bare marker line.
                bindInlineHost(g, showProgress(progress, g, progressAppends));
              }
              renderGroup(g);
              tui.requestRender();
              return;
            }
          }
        }
        // A live state update with no matching call/id has nothing to
        // attach to; never guess by name.
        if (state && !args && !purpose && !progress) {
          tui.requestRender();
          return;
        }
        // Missed public text sits in its own segment before this tool;
        // the text block also splits the stage, as live text would.
        // A suffix instead continues the streamed segment in place.
        if (progress) showProgress(progress, undefined, progressAppends);
        const rec: ToolCallRec = { callId, name, args, purpose, ...(progress ? { progress } : {}) };
        applyToolState(rec, state);
        // Merge into the previous stage when adjacent with the identical
        // purpose (any tool), else start a new stage: a purpose change
        // splits even the same tool into its own segment.
        const last = blocks[blocks.length - 1];
        if (last && last.kind === 'tool' && sameStage(last.group.calls[0]?.purpose, last.group.name, purpose, name)) {
          last.group.calls.push(rec);
          addCallView(last.group, rec);
          renderGroup(last.group);
        } else {
          createGroup(name, rec);
        }
        tui.requestRender();
      }, (name, toolText, isError, callId) => {
        noteProgress('处理中…');
        // Exact id pairing first: a duplicate result for an already-settled
        // call is ignored (never a second block, never a sibling match).
        if (callId) {
          const all = turnGroups.flatMap((g) => g.calls);
          const existing = all.find((c) => c.callId === callId);
          if (existing) {
            if (!existing.result) {
              existing.result = { text: toolText, isError };
              const owner = turnGroups.find((g) => g.calls.includes(existing));
              if (owner) renderGroup(owner);
            }
            tui.requestRender();
            return;
          }
        }
        // Without an id, pair with the earliest pending same-name call in
        // call order; an unknown id never falls back to name matching.
        const found = findToolResultTarget(turnGroups.flatMap((g) => g.calls), name, callId);
        if (found) {
          found.result = { text: toolText, isError };
          const owner = turnGroups.find((g) => g.calls.includes(found));
          if (owner) renderGroup(owner);
        } else {
          // A result with no matching call (fast tool missed by the watch) gets its own block,
          // rebound onto descriptive progress when present and naming the tool when none is.
          createGroup(name, { callId, name, result: { text: toolText, isError } });
        }
        tui.requestRender();
      }, display, askOpts, onTask);
      result = r;
      // Watch updates may lag behind the committed answer: align only the
      // trailing (post-tool) segment, never a pre-tool progress segment, so
      // a final answer that arrived partially before a tool is not split.
      if (r.text) {
        const last = blocks[blocks.length - 1];
        const trailing = last && last.kind === 'text' ? last.text : '';
        const action = finalTextAction(r.text, trailing);
        if (action.kind === 'append') appendText(action.text);
        else if (action.kind === 'replace' && last && last.kind === 'text') {
          last.text = r.text;
          last.view.setText(r.text);
          lastText.text = r.text;
        } else if (action.kind === 'replace') appendText(action.text);
        moveFinalToEnd();
      }
      if (r.note) { out.addChild(new Text(hint(r.note), 1, 0)); pinLoader(); }
      // A failed turn must not eat the user's input: put it back for a retry or edit.
      // Slash commands are not restored: the user just ran them, and appending
      // their next text would corrupt it into an unknown command.
      if (!r.ok && !(display ?? text).startsWith('/') && !editor.getText()) editor.setText(display ?? text);
    } finally {
      clearInterval(tick);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
      if (ctl === turnCtl) ctl = undefined;
      if (pinActiveLoader === pinLoader) pinActiveLoader = undefined;
      // The turn is over: a stage still without a paired result was
      // interrupted, never a success. Late results (if any) still flip
      // their stage to done/failed through the pairing above.
      for (const g of turnGroups) { g.settled = true; renderGroup(g); }
      out.removeChild(loader);
      await refreshStatus();
    }
    return result!;
  };

  /** Print a goal command result and, when requested, drive host continuation rounds. */
  const driveGoal = async (outcome: GoalCommandOutcome | GoalResumeOutcome) => {
    if (outcome.text) printLine(compactGoalStart(outcome.text));
    if (!outcome.run) return;
    if (!opt.ctx?.goalNextRound || !opt.ctx.goalAfterRound || !opt.ctx.goalAbortRound) {
      printLine('目标控制不可用');
      return;
    }
    // The controller covers the whole drive lifecycle, including the gap
    // between a finished ask and the next ticket, so Ctrl-C there cancels
    // instead of being swallowed or exiting.
    const controller = new AbortController();
    driveCtl = controller;
    try {
      await runGoalLoop({
        goalNextRound: opt.ctx.goalNextRound,
        goalAfterRound: opt.ctx.goalAfterRound,
        goalAbortRound: opt.ctx.goalAbortRound,
      }, async (prompt, display, askOpts) => runAsk(prompt, display, askOpts, controller.signal), (line) => printLine(line), controller.signal);
    } finally {
      if (driveCtl === controller) driveCtl = undefined;
    }
  };

  editor.onSubmit = async (raw: string) => {
    const text = String(raw ?? '').trim();
    if (!text) return;
    // The Editor clears itself before calling onSubmit: while busy the text must go back,
    // otherwise the user's typing vanishes (measured once: /thinking off submitted during /reload)
    if (busy) {
      editor.setText?.(text);
      out.addChild(new Text(hint('（还在忙上一条：内容已放回输入框，稍后回车再发）'), 1, 0));
      pinActiveLoader?.();
      tui.requestRender();
      return;
    }
    busy = true;
    // Follow this submission, but respect any subsequent user scroll while it runs.
    transcript?.scrollToEnd();
    editor.addToHistory(text);
    try {
      const show = (message?: string) => {
        out.addChild(new Text(hint(message ?? '不支持'), 1, 0));
        pinActiveLoader?.();
        void refreshStatus();
        return message ?? '不支持';
      };
      const handled = await handleSlash(text, {
        ask: runAsk,
        exit,
        state: () => show('（用 `myos state` 查看）'),
        help: () => out.addChild(new Text(HELP, 1, 0)),
        newSession: async () => { show(await opt.ctx?.newSession()); },
        resume: async (n) => { show(await pickSession(n)); },
        reload: async () => { show(await opt.ctx?.reload()); },
        trust: async () => { show(await opt.ctx?.trust()); },
        model: async (name) => { show(await pickModel(name)); },
        thinking: async (level) => { show(level ? await opt.ctx?.thinking(level) : await pickThinking()); },
        routes: async (name) => { show(await opt.ctx?.routes?.(name) ?? '未配置 route 绑定'); },
        fork: async () => show(await opt.ctx?.fork()),
        clone: async () => show(await opt.ctx?.clone()),
        tree: async () => show(await pickTree()),
        btw: async (q) => {
          // Side questions use an overlay: answers never enter the transcript and vanish on close (as in Claude Code /btw)
          const body = await opt.ctx?.btw(q) ?? '不支持';
          const box = new Text(
            `${warn('旁问')}${hint('（不写入历史，按任意键关闭）')}\n\n${body}\n`,
            1, 1,
          );
          const handle = (tui as any).showOverlay?.(box, { anchor: 'center', width: '80%' } as any);
          const off = tui.addInputListener(() => { off(); handle?.hide?.(); tui.setFocus(editor); tui.requestRender(); return { consume: true }; });
          return '';
        },
        name: async (n) => show(await opt.ctx?.name(n)),
        session: async () => show(await opt.ctx?.session()),
        settings: async () => show(await pickSettings()),
        hotkeys: async () => show(await opt.ctx?.hotkeys()),
        treeList: () => opt.ctx?.treeList?.() ?? Promise.resolve([]),
        template: (name, args) => opt.ctx?.template?.(name, args) ?? Promise.resolve(undefined),
        skillAsCommand: (name, args) => opt.ctx?.skillAsCommand?.(name, args) ?? Promise.resolve(undefined),
        compact: async (i) => show(await opt.ctx?.compact(i)),
        copy: async () => show(await opt.ctx?.copy()),
        export: async (d) => show(await opt.ctx?.export(d)),
        goal: async (args) => {
          const outcome = await opt.ctx?.goal?.(args);
          if (!outcome) { printLine('不支持'); return; }
          await driveGoal(outcome);
        },
        delegate: async (args) => {
          show(await opt.ctx?.background?.(args));
        },
        note: (text) => {
          if (!text) { show('用法：/note 这里少了分页'); return; }
          const r = addNote({ home: opt.home, text });
          show(`已记下（run=${r.runId}）`);
        },
      });
      if (!handled) await runAsk(text);
    } catch (e) {
      out.addChild(new Text(red('失败：') + String((e as Error).message).slice(0, 300), 1, 0));
    } finally {
      busy = false;
      tui.requestRender();
    }
  };

  tui.addInputListener((data: string) => {
    // Ctrl+V pastes an image (pi's app.clipboard.pasteImage); with no image the key passes through
    if (matchesKey(data, 'ctrl+v')) {
      void (async () => {
        const { getNativeClipboard } = await import('@earendil-works/pi-tui');
        const img = await getNativeClipboard()?.getImage?.().catch(() => undefined);
        if (!img || !img.length) return;
        opt.onImage?.(new Uint8Array(img));
        out.addChild(new Text(hint(`[图片] 已贴入 ${Math.round(img.length / 1024)} KB，随下一条消息发出`), 1, 0));
        pinActiveLoader?.();
        tui.requestRender();
      })();
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+o')) {
      // Global toggle resets every stage and call to the same state,
      // wiping per-stage/per-call click choices; titles and statuses stay.
      toolsExpanded = !toolsExpanded;
      for (const g of toolGroups) {
        g.expanded = toolsExpanded;
        for (const v of g.callViews) v.expanded = toolsExpanded;
      }
      renderToolBlocks();
      out.addChild(new Text(hint(toolsExpanded ? '（工具输出已展开，Ctrl+O 收起）' : '（工具输出已收起）'), 1, 0));
      pinActiveLoader?.();
      return { consume: true };
    }
    if (!matchesKey(data, 'ctrl+c')) return;
    if (ctrlCAction(Boolean(ctl || driveCtl)) === 'abort') {
      if (ctl) ctl.abort();
      else driveCtl?.abort();
    } else if (!busy) void editor.onSubmit?.('/exit');
    return { consume: true };
  });

  tui.start();

  const replayHistory = async () => {
    const items = (await opt.loadHistory?.()) ?? [];
    if (!items.length) return;
    out.addChild(new Text(hint(`── 之前的对话（最近 ${items.length} 条） ──`), 1, 0));
    for (const m of items) {
      const body = m.text.length > 600 ? `${m.text.slice(0, 600)}…` : m.text;
      out.addChild(new Text(m.role === 'user' ? hint('你 ▸ ') + body : body, 1, 0));
    }
    out.addChild(new Text(hint('────────────────────────────'), 1, 0));
    tui.requestRender();
  };

  // Replay the previous conversation on resume; a blank screen reads as lost context
  void replayHistory();
  // Replay again after a session switch (/new, /resume)
  opt.onSessionSwitched?.(() => { void replayHistory(); void refreshStatus(); });

  out.addChild(new Text(hint('（会话已就绪）'), 1, 0));
  // A resumed session may carry a different thinking level than the profile default: refresh at startup
  void refreshStatus();
  // A reopened session may carry a confirmed pending goal between rounds:
  // drive it once through the same host loop, bounded by persisted quota.
  if (opt.ctx?.goalResumePending) {
    void (async () => {
      let locked = false;
      try {
        const outcome = await opt.ctx!.goalResumePending!();
        if (outcome?.run) { busy = true; locked = true; }
        if (outcome?.run || outcome?.text) await driveGoal(outcome);
      } catch (e) {
        printLine(red('失败：') + String((e as Error).message).slice(0, 300));
      } finally {
        if (locked) { busy = false; tui.requestRender(); }
      }
    })();
  }

  // Background job completion notices land in the transcript while idle.
  if (opt.ctx?.backgroundNotices) {
    let noticeBusy = false;
    noticeTimer = setInterval(async () => {
      if (noticeBusy || busy || ctl || driveCtl) return;
      noticeBusy = true;
      try {
        for (const notice of await opt.ctx!.backgroundNotices!()) {
          out.addChild(new Text(hint(notice.text), 1, 0));
          tui.requestRender();
        }
      } catch { /* polling must never break the TUI */ } finally {
        noticeBusy = false;
      }
    }, 300);
    noticeTimer.unref?.();
  }

  // A goal waiting on background delegates wakes once when all succeeded.
  // Waiting leaves the editor free: foreground input pauses the goal through
  // the normal new-input path before this timer's next eligible tick.
  if (opt.ctx?.goalBackgroundWake) {
    let wakeBusy = false;
    let pendingWake: { wake: boolean; text?: string } | undefined;
    goalWakeTimer = setInterval(async () => {
      if (wakeBusy || busy || ctl || driveCtl) return;
      wakeBusy = true;
      try {
        let wake: GoalBackgroundWakeOutcome;
        if (pendingWake) {
          wake = pendingWake;
          pendingWake = undefined;
        } else {
          wake = await opt.ctx!.goalBackgroundWake!();
        }
        if (busy || ctl || driveCtl) {
          if (wake.wake || wake.text) pendingWake = wake;
          return;
        }
        if (wake.wake) {
          busy = true;
          try { await driveGoal({ run: true, ...(wake.text ? { text: wake.text } : {}) }); } finally { busy = false; tui.requestRender(); }
        } else if (wake.text) {
          printLine(wake.text);
        }
      } catch { /* wake polling must never break the TUI */ } finally {
        wakeBusy = false;
      }
    }, 300);
    goalWakeTimer.unref?.();
  }

  // Panel polling reads only the background snapshot: it never consumes
  // notices and never wakes the goal, so it cannot add a model request.
  // It runs while busy too, so background updates land during a long turn.
  {
    let panelBusy = false;
    // Skip the repaint entirely when nothing changed: a blind full render
    // every 500ms can land between a mouse press and its release.
    let lastSignature = '';
    panelTimer = setInterval(async () => {
      if (panelBusy) return;
      panelBusy = true;
      try {
        if (opt.ctx?.backgroundDelegates) {
          panelTasks = applyPanelBackground(panelTasks, await opt.ctx.backgroundDelegates());
        }
        const signature = panelTasks.length
          ? `${panelTasks.length}:${panelCollapsed}:${panelOffset}:${[...panelExpanded].join(',')}:${panelTasks.map((t) => `${t.key}:${t.status}:${t.endedAt ?? 0}`).join('|')}:${Math.floor(Date.now() / 1000)}`
          : '';
        if (signature === lastSignature) return;
        lastSignature = signature;
        renderPanel();
        tui.requestRender();
      } catch { /* panel polling must never break the TUI */ } finally {
        panelBusy = false;
      }
    }, 500);
    panelTimer.unref?.();
  }

  if (opt.trust) void askTrust(opt.trust);

  /** Asked once at startup, defaulting to "do not load", matching Claude Code and pi */
  async function askTrust(trust: NonNullable<ChatTuiOptions['trust']>) {
    const list = new SelectList(
      [
        { value: 'deny', label: '这次不加载', description: '只读这个目录的文本文件；skills 与扩展都不生效' },
        { value: 'once', label: '加载一次', description: '本次会话生效；下次进这个目录还会再问' },
        { value: 'always', label: '加载并记住', description: `写进 ~/.myos/trust.json；以后不再问这个目录` },
      ],
      3,
      {
        ...listTheme,
      },
    );
    out.addChild(new Text(warn('这个目录里有会影响 agent 的东西：'), 1, 0));
    for (const p of trust.paths.slice(0, 6)) out.addChild(new Text(hint('  ' + p), 1, 0));
    if (trust.paths.length > 6) out.addChild(new Text(hint(`  …还有 ${trust.paths.length - 6} 处`), 1, 0));
    out.addChild(new Text(hint('它们会指挥模型或执行代码。要不要加载？'), 1, 0));
    out.addChild(list);
    tui.setFocus(list);
    tui.requestRender();

    const finish = async (choice: 'once' | 'always' | 'deny') => {
      out.removeChild(list);
      out.addChild(new Text(hint(await trust.choose(choice)), 1, 0));
      tui.setFocus(editor);
      tui.requestRender();
    };
    list.onSelect = (item) => { void finish(item.value as 'once' | 'always' | 'deny'); };
    // Esc means do not load (the conservative default)
    list.onCancel = () => { void finish('deny'); };
  }
}
