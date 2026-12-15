/** Long-lived REPL without a TUI (pipes, remote, debugging). Shares the same HarnessSession as the TUI. */
import { createInterface } from 'node:readline';
import { handleSlash, HELP } from './commands.ts';
import { sameStage, toolGroupLine, toolPhase, findToolResultTarget, finalTextToAppend, type ToolCallRec } from './interaction.ts';
import type { ToolStateUpdate } from '../harness/stream.ts';

import { addNote } from '../harness/feedback.ts';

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
  };
  ask: (
    text: string,
    onDelta: (d: string) => void,
    signal: AbortSignal,
    onTool?: (name: string, args?: string, callId?: string, purpose?: string, progress?: string, progressAppends?: boolean, state?: ToolStateUpdate) => void,
    onToolResult?: (name: string, text: string, isError: boolean, callId?: string) => void,
    display?: string,
  ) => Promise<{ ok: boolean; text: string; note?: string }>;
  onExit?: () => Promise<void> | void;
}

export async function startPlain(o: PlainOptions): Promise<void> {
  process.stdout.write(o.title + '\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  let ctl: AbortController | undefined;

  const interrupt = () => {
    if (ctl) ctl.abort();
    else rl.close();
  };
  process.on('SIGINT', interrupt);
  rl.once('close', () => process.off('SIGINT', interrupt));

  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    ctl = new AbortController();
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
      const text = progress.trim();
      if (!text) return;
      flushPending();
      process.stdout.write(`\n${text}\n`);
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
    // Shared turn ending for slash and ordinary input: flush the pending
    // tool line, then append only what the committed answer still owes
    // after the trailing segment. Only the run-note tail differs.
    const finishTurn = (r: { text: string; note?: string }, noteTail: (r: { text: string; note?: string }) => string) => {
      flushPending();
      const suffix = finalTextToAppend(r.text, trailing);
      if (suffix) process.stdout.write(suffix);
      process.stdout.write(noteTail(r));
    };
    try {
      const handled = await handleSlash(text, {
        ask: async (prompt, display) => { trailing = ''; const r = await o.ask(prompt, onDelta, ctl!.signal, onPlainTool, onPlainToolResult, display); finishTurn(r, (res) => (res.note ? `\n${res.note}` : '') + '\n'); },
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
        note: (text) => {
          if (!text) { process.stdout.write('用法：/note 这里少了分页\n'); return; }
          const r = addNote({ home: o.home, text });
          process.stdout.write(`已记下（run=${r.runId}）\n`);
        },
      });
      if (handled) continue;
      trailing = '';
      const r = await o.ask(text, onDelta, ctl.signal, onPlainTool, onPlainToolResult);
      finishTurn(r, (res) => `\n${res.note ?? ''}\n\n`);
    } catch (e) {
      process.stdout.write(`失败：${(e as Error).message.slice(0, 200)}\n\n`);
    } finally {
      ctl = undefined;
    }
  }
  await o.onExit?.();
}
