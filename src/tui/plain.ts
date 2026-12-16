/** Long-lived REPL without a TUI (pipes, remote, debugging). Shares the same HarnessSession as the TUI. */
import { createInterface } from 'node:readline';
import { handleSlash, HELP } from './commands.ts';
import { sameStage, toolGroupLine, toolPhase, findToolResultTarget, finalTextToAppend, taskProgressLine, type ToolCallRec } from './interaction.ts';
import type { TaskProgress, ToolStateUpdate } from '../harness/stream.ts';
import type { BackgroundNotice } from '../harness/background.ts';
import {
  runGoalLoop,
  type GoalAfterRoundResult, type GoalBackgroundWakeOutcome, type GoalCommandOutcome, type GoalNextRoundResult,
  type GoalResumeOutcome, type GoalRoundOutcome, type GoalRoundTicket,
} from '../harness/goal.ts';

import { addNote } from '../harness/feedback.ts';

export interface PlainAskResult {
  ok: boolean;
  text: string;
  note?: string;
  status?: string;
  runId?: string;
  events?: readonly any[];
  usage?: unknown;
}

export interface PlainOptions {
  title: string;
  /** Project home that judgements are written to */
  home: string;
  /** Session controls (/new /resume /model /thinking) */
  ctx?: {
    newSession: () => Promise<string>;
    resume: (id?: string) => Promise<string>;
    model: (name?: string) => Promise<string>;
    thinking: (level?: string) => Promise<string>;
    thinkingOptions?: () => Promise<{ current: string; levels: string[] } | null>;
    tierList?: () => Promise<{ tier: string; provider: string; model: string; thinking: string; overridden: boolean }[]>;
    thinkingLevelsFor?: (modelName: string) => Promise<string[]>;
    saveTier?: (tier: 'weak' | 'strong', modelName: string, thinking: string) => Promise<string>;
    trust: () => Promise<string>;
    reload: () => Promise<string>;
    treeList: () => Promise<{ id: string; depth: number; label: string; description: string }[]>;
    fork: () => Promise<string>;
    clone: () => Promise<string>;
    tree: () => Promise<string>;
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
  };
  ask: (
    text: string,
    onDelta: (d: string) => void,
    signal: AbortSignal,
    onTool?: (name: string, args?: string, callId?: string, purpose?: string, progress?: string, progressAppends?: boolean, state?: ToolStateUpdate) => void,
    onToolResult?: (name: string, text: string, isError: boolean, callId?: string) => void,
    display?: string,
    askOpts?: { runId?: string; goalRound?: boolean },
    onTask?: (task: TaskProgress) => void,
  ) => Promise<PlainAskResult>;
  onExit?: () => Promise<void> | void;
}

export async function startPlain(o: PlainOptions): Promise<void> {
  process.stdout.write(o.title + '\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  let ctl: AbortController | undefined;
  let driveCtl: AbortController | undefined;
  let activeDrive: Promise<void> | undefined;
  let goalWakeBusy = false;
  let pendingGoalWake: { wake: boolean; text?: string } | undefined;

  const interrupt = () => {
    // While a goal drive is between rounds there is no per-turn controller:
    // SIGINT must cancel the drive, not close the REPL.
    if (ctl) ctl.abort();
    else if (driveCtl) driveCtl.abort();
    else rl.close();
  };
  process.on('SIGINT', interrupt);
  rl.once('close', () => process.off('SIGINT', interrupt));

  // Completion notices from durable background jobs are printed while idle;
  // during a turn they are queued so output lines never interleave.
  const pendingNotices: string[] = [];
  let noticeBusy = false;
  const flushPendingNotices = () => {
    if (ctl || driveCtl) return;
    while (pendingNotices.length) process.stdout.write(`\n${pendingNotices.shift()}\n`);
  };
  const noticeTimer = o.ctx?.backgroundNotices
    ? setInterval(async () => {
        if (noticeBusy) return;
        noticeBusy = true;
        try {
          const notices = await o.ctx!.backgroundNotices!();
          for (const notice of notices) {
            if (ctl || driveCtl) pendingNotices.push(notice.text);
            else process.stdout.write(`\n${notice.text}\n`);
          }
        } catch { /* notice polling must never break the REPL */ } finally {
          noticeBusy = false;
        }
      }, 200)
    : undefined;
  noticeTimer?.unref?.();

  /**
   * Run one plain turn and print its streamed/final output. Each call creates
   * its own abort controller and tool-view state, so a goal continuation round
   * is an ordinary turn that can be interrupted and does not leak UI state.
   */
  const runOneTurn = async (
    text: string,
    display: string | undefined,
    askOpts: { runId?: string; goalRound?: boolean } | undefined,
    noteTail: (r: PlainAskResult) => string,
    outerSignal?: AbortSignal,
  ): Promise<PlainAskResult> => {
    const turnCtl = new AbortController();
    ctl = turnCtl;
    const onOuterAbort = () => turnCtl.abort();
    if (outerSignal) {
      if (outerSignal.aborted) turnCtl.abort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    // Text after the last tool block of this ask: the only segment the
    // committed answer may be reconciled against, never the whole turn.
    let trailing = '';
    // Adjacent same-tool calls merge into one phase line; successes stay silent beyond it.
    let pending: { name: string; calls: ToolCallRec[]; printedText?: string } | null = null;
    // Every group of this turn stays pairable after its line has been
    // flushed, so a late result never falls through to a later group.
    const turnGroups: { name: string; calls: ToolCallRec[] }[] = [];
    // A new stage prints at once, without waiting for the next stage,
    // text or turn end: a single-purpose turn would otherwise show no
    // progress at all while it runs. The line stays open (no newline)
    // so a later failure can still append its suffix to the same line.
    const printPendingNow = () => {
      if (!pending || pending.printedText) return;
      pending.printedText = toolGroupLine(pending.name, pending.calls);
      process.stdout.write(`\n  ${pending.printedText}`);
    };
    const flushPending = () => {
      if (!pending) return;
      const line = toolGroupLine(pending.name, pending.calls);
      if (pending.printedText) {
        if (line.startsWith(pending.printedText)) process.stdout.write(line.slice(pending.printedText.length));
        process.stdout.write('\n');
      } else {
        process.stdout.write(`\n  ${line}\n`);
      }
      pending = null;
    };
    // Missed public text prints once, before its tool, and never
    // counts as trailing answer text for the committed reconcile.
    // A suffix instead continues the streamed line inline, verbatim.
    const showPlainProgress = (progress: string, progressAppends?: boolean) => {
      if (progressAppends) {
        process.stdout.write(progress);
        return;
      }
      const text2 = progress.trim();
      if (!text2) return;
      flushPending();
      process.stdout.write(`\n${text2}\n`);
    };
    const onPlainTool = (name: string, args?: string, callId?: string, purpose?: string, progress?: string, progressAppends?: boolean, state?: ToolStateUpdate) => {
      if (state) return;
      // A rescan filling the arguments (and purpose) of an
      // already-reported call is not a new tool block: update in place.
      if (callId) {
        const existing = turnGroups.flatMap((g) => g.calls).find((c) => c.callId === callId);
        if (existing) {
          if (args) existing.args = args;
          if (purpose) existing.purpose = purpose;
          if (progress && !existing.progress) {
            existing.progress = progress;
            showPlainProgress(progress, progressAppends);
          }
          return;
        }
      }
      if (progress) showPlainProgress(progress, progressAppends);
      trailing = '';
      // Adjacent calls with the identical purpose are one stage (any
      // tool); a purpose change splits even the same tool.
      if (pending && sameStage(pending.calls[0]?.purpose, pending.name, purpose, name)) {
        pending.calls.push({ callId, name, args, purpose, progress });
      } else {
        flushPending();
        pending = { name, calls: [{ callId, name, args, purpose, progress }] };
        turnGroups.push(pending);
        printPendingNow();
      }
    };
    const onPlainToolResult = (name: string, _text: string, isError: boolean, callId?: string) => {
      const hit = findToolResultTarget(turnGroups.flatMap((g) => g.calls), name, callId);
      if (hit) hit.result = { text: _text, isError };
      if (isError) {
        // Failures stay visible even when collapsed groups would hide them.
        // A late failure line is a tool block of its own: the text streamed
        // before it is no longer the trailing segment, so the committed
        // answer must be appended whole after it instead of as a suffix.
        if (pending && hit && pending.calls.includes(hit)) flushPending();
        else process.stdout.write(`\n  ${toolPhase(name, hit?.args)} failed\n`);
        trailing = '';
      }
      // Success pairs silently: its phase line is already correct.
    };
    const onDelta = (d: string) => { trailing += d; flushPending(); process.stdout.write(d); };
    const onPlainTask = (task: TaskProgress) => {
      flushPending();
      process.stdout.write(`\n  ${taskProgressLine(task)}\n`);
    };
    // Shared turn ending for slash, goal rounds and ordinary input: flush the pending
    // tool line, then append only what the committed answer still owes
    // after the trailing segment.
    const finishTurn = (r: PlainAskResult) => {
      flushPending();
      const suffix = finalTextToAppend(r.text, trailing);
      if (suffix) process.stdout.write(suffix);
      process.stdout.write(noteTail(r));
    };
    try {
      const r = await o.ask(text, onDelta, turnCtl.signal, onPlainTool, onPlainToolResult, display, askOpts, onPlainTask);
      finishTurn(r);
      return r;
    } finally {
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
      if (ctl === turnCtl) ctl = undefined;
      flushPendingNotices();
    }
  };

  const normalTail = (r: PlainAskResult) => `\n${r.note ?? ''}\n\n`;
  const slashTail = (r: PlainAskResult) => (r.note ? `\n${r.note}` : '') + '\n';

  const driveGoal = async (outcome: GoalCommandOutcome | GoalResumeOutcome) => {
    if (outcome.text) process.stdout.write(outcome.text + '\n');
    if (!outcome.run) return;
    if (!o.ctx?.goalNextRound || !o.ctx.goalAfterRound || !o.ctx.goalAbortRound) {
      process.stdout.write('目标控制不可用\n');
      return;
    }
    // Cover the whole drive lifecycle: Ctrl-C in the gap between ask end and
    // the next ticket aborts this controller instead of closing the REPL.
    const controller = new AbortController();
    driveCtl = controller;
    try {
      await runGoalLoop({
        goalNextRound: o.ctx.goalNextRound,
        goalAfterRound: o.ctx.goalAfterRound,
        goalAbortRound: o.ctx.goalAbortRound,
      }, async (prompt, display, askOpts) => {
        const r = await runOneTurn(prompt, display, askOpts, normalTail, controller.signal);
        return r;
      }, (line) => process.stdout.write(line + '\n'), controller.signal);
    } finally {
      if (driveCtl === controller) driveCtl = undefined;
      flushPendingNotices();
    }
  };

  // A reopened session may carry a confirmed pending goal between rounds:
  // drive it once through the same host loop (bounded by persisted quota).
  try {
    const pending = await o.ctx?.goalResumePending?.();
    if (pending?.text || pending?.run) await driveGoal(pending ?? {});
  } catch (e) {
    process.stdout.write(`失败：${(e as Error).message.slice(0, 200)}\n\n`);
  }

  // While a goal waits for background delegates, the input loop stays free.
  // This timer checks the durable wait set; a successful all-ok transition
  // claims at most one wake and runs the continuation as a drive.
  const goalWakeTimer = o.ctx?.goalBackgroundWake
    ? setInterval(async () => {
        if (goalWakeBusy || activeDrive || ctl || driveCtl) return;
        goalWakeBusy = true;
        try {
          let wake: GoalBackgroundWakeOutcome;
          if (pendingGoalWake) {
            wake = pendingGoalWake;
            pendingGoalWake = undefined;
          } else {
            wake = await o.ctx!.goalBackgroundWake!();
          }
          if (activeDrive || ctl || driveCtl) {
            if (wake.wake || wake.text) pendingGoalWake = wake;
            return;
          }
          if (wake.wake) {
            activeDrive = driveGoal({ run: true, ...(wake.text ? { text: wake.text } : {}) });
            try { await activeDrive; } finally { activeDrive = undefined; flushPendingNotices(); }
          } else if (wake.text) {
            process.stdout.write(`\n${wake.text}\n`);
            flushPendingNotices();
          }
        } catch { /* wake polling must never break the REPL */ } finally {
          goalWakeBusy = false;
        }
      }, 200)
    : undefined;
  goalWakeTimer?.unref?.();

  for await (const line of rl) {
    // A background wake may start a goal drive while input is arriving: wait
    // until polling settles or its drive finishes, so a user turn never runs
    // concurrently with a goal round.
    for (;;) {
      if (activeDrive) { await activeDrive.catch(() => {}); continue; }
      if (!goalWakeBusy) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const text = line.trim();
    if (!text) continue;
    try {
      const handled = await handleSlash(text, {
        ask: (prompt, display) => runOneTurn(prompt, display, undefined, slashTail),
        exit: async () => { await o.onExit?.(); process.exit(0); },
        state: () => process.stdout.write('（用 `myos state` 查看，或 /init 让 agent 维护）\n'),
        help: () => process.stdout.write(HELP + '\n'),
        newSession: async () => { process.stdout.write(((await o.ctx?.newSession()) ?? '不支持') + '\n'); },
        resume: async (n) => { process.stdout.write(((await o.ctx?.resume(n)) ?? '不支持') + '\n'); },
        reload: async () => { process.stdout.write(((await o.ctx?.reload()) ?? '不支持') + '\n'); },
        trust: async () => { process.stdout.write(((await o.ctx?.trust()) ?? '不支持') + '\n'); },
        model: async (name) => { process.stdout.write(((await o.ctx?.model(name)) ?? '不支持') + '\n'); },
        thinking: async (level) => { process.stdout.write(((await o.ctx?.thinking(level)) ?? '不支持') + '\n'); },
        fork: async () => { const s = ((await o.ctx?.fork()) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        clone: async () => { const s = ((await o.ctx?.clone()) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        tree: async () => { const s = ((await o.ctx?.tree()) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        treeList: () => o.ctx?.treeList?.() ?? Promise.resolve([]),
        btw: async (q) => {
          const s = ((await o.ctx?.btw(q)) ?? '不支持');
          process.stdout.write('旁问（不写入历史）：\n' + s + '\n\n');
          return s;
        },
        name: async (n) => { const s = ((await o.ctx?.name(n)) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        session: async () => { const s = ((await o.ctx?.session()) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        settings: async () => { const s = ((await o.ctx?.settings()) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        hotkeys: async () => { const s = ((await o.ctx?.hotkeys()) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        template: (name, args) => o.ctx?.template?.(name, args) ?? Promise.resolve(undefined),
        skillAsCommand: (name, args) => o.ctx?.skillAsCommand?.(name, args) ?? Promise.resolve(undefined),
        compact: async (i) => { const s = ((await o.ctx?.compact(i)) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        copy: async () => { const s = ((await o.ctx?.copy()) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        export: async (d) => { const s = ((await o.ctx?.export(d)) ?? '不支持'); process.stdout.write(s + '\n'); return s; },
        goal: async (args) => {
          const outcome = await o.ctx?.goal?.(args);
          if (!outcome) { process.stdout.write('不支持\n'); return; }
          await driveGoal(outcome);
        },
        delegate: async (args) => {
          process.stdout.write(((await o.ctx?.background?.(args)) ?? '不支持') + '\n');
        },
        note: (text2) => {
          if (!text2) { process.stdout.write('用法：/note 这里少了分页\n'); return; }
          const r = addNote({ home: o.home, text: text2 });
          process.stdout.write(`已记下（run=${r.runId}）\n`);
        },
      });
      if (handled) continue;
      await runOneTurn(text, undefined, undefined, normalTail);
    } catch (e) {
      process.stdout.write(`失败：${(e as Error).message.slice(0, 200)}\n\n`);
    }
  }
  if (noticeTimer) clearInterval(noticeTimer);
  if (goalWakeTimer) clearInterval(goalWakeTimer);
  await o.onExit?.();
}
