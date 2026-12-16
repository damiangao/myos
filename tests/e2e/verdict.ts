/**
 * Reusable V1-V3 judgments (docs/plan/m2-acceptance-draft.md frozen
 * topics; method in docs/plan/m2-verification-design.md sections 1-2).
 *
 * These were previously private helpers inside
 * tests/unit/verdict-samples.test.ts, which meant the real E2E cases
 * could not apply the same caliber to real observations. They now live
 * here so cases.test.ts can judge REAL evidence with the exact code
 * the synthetic samples validate:
 *   V1 visibility <- tmux final visible pane (capture-pane, never
 *                    scrollback), plus the before/after submit diff.
 *   V2 attribution <- controlled upstream request records, visible
 *                    tool lines, and stale activity before submit.
 *   V3 completion <- a real file diff in the temp project, each
 *                    round's own run.finished terminal status (keyed
 *                    by that round's new run_id, never by streamed
 *                    prose), late-write evidence, and whether the
 *                    next round actually issued a request/answer.
 *
 * Missing observations are 'blocked', never a pass and never a
 * caught-error fail. A crash, a disconnect, or a harness/tool error
 * therefore cannot masquerade as a negative sample having been
 * caught; only an observed wrong is a 'fail'.
 */

export type VerdictStatus = 'pass' | 'fail' | 'blocked';

export interface Verdict {
  status: VerdictStatus;
  /** True only for status 'pass'. 'blocked' is never ok. */
  ok: boolean;
  reason: string;
}

const pass = (reason: string): Verdict => ({ status: 'pass', ok: true, reason });
const fail = (reason: string): Verdict => ({ status: 'fail', ok: false, reason });
const blocked = (reason: string): Verdict => ({ status: 'blocked', ok: false, reason });

/**
 * Lines that appeared between a pre-submit capture and a post-submit
 * capture (multiset difference, order of the after-capture kept).
 * The submitted user echo is part of the diff on purpose: callers can
 * see it and must not mistake it for product output.
 */
export function viewportDiff(before: string, after: string): string {
  const remaining = new Map<string, number>();
  for (const line of before.split('\n')) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  const out: string[] = [];
  for (const line of after.split('\n')) {
    const n = remaining.get(line) ?? 0;
    if (n > 0) remaining.set(line, n - 1);
    else out.push(line);
  }
  return out.join('\n');
}

/**
 * Count visible tool-execution lines in a captured pane.
 * A bare status glyph alone is never enough: it can be a compact
 * success marker, a wrapped inline marker or unrelated text, so
 * counting it would invent a tool. A line counts only with
 * tool-specific evidence: a call/purpose header, or a leading status
 * marker followed by purpose/status text. Wait hints and progress
 * lines carrying only a trailing inline marker do not count.
 */
export function countVisibleToolLines(pane: string): number {
  return pane.split('\n').filter((l) => {
    if (l.includes('思考中') || l.includes('等待中')) return false;
    if (l.includes('⏺')) return true;
    const m = /^\s*[◐◓◑◒✓✗⏸…]\s+(.+\S)\s*$/.exec(l);
    return Boolean(m);
  }).length;
}

/**
 * Whether a late write executed, from real evidence only: the file
 * changed after the abort/timeout point, or an extra follow-up
 * upstream request was issued (a tool result being sent back).
 * Callers pass null when either observation was not made.
 */
export function deriveLateWriteExecuted(input: {
  fileBefore: string | null;
  fileAfter: string | null;
  followUpRequestsAfterLatePoint: number | null;
}): boolean | null {
  if (input.fileBefore === null || input.fileAfter === null || input.followUpRequestsAfterLatePoint === null) {
    return null;
  }
  return input.fileAfter !== input.fileBefore || input.followUpRequestsAfterLatePoint > 0;
}

// V1 visibility: judge ONLY the final visible pane, but only its latest
// output (the before/after diff). Scrollback, old results still on screen,
// and the user's own echo are never evidence (frozen: read the final
// visible lines, roles and timestamps; never search the whole output
// stream). The terminal prefixes the echo with a role and arrow, so a line is user input
// whenever it carries the ▸ role marker, not only when ▸ leads the line.
// Missing real evidence (final pane, pre-submit pane, observation time,
// or source) is 'blocked': a caller-supplied label such as
// paneObserved:true is not evidence and is deliberately not accepted.
// A whole-token match is required for ASCII expectations, so 'low'
// inside the letter string 'flow' is not the token 'low'. The one
// persistent line that may pass without being new is the footer token
// itself ('... • low'): it is current status, not an old result.
function isUserEchoLine(line: string): boolean {
  return line.includes('▸');
}

function containsWholeToken(text: string, expected: string): boolean {
  if (!expected) return false;
  let idx = text.indexOf(expected);
  while (idx !== -1) {
    const before = idx > 0 ? text[idx - 1]! : '';
    const after = idx + expected.length < text.length ? text[idx + expected.length]! : '';
    const leftClash = /[A-Za-z0-9_]/.test(before) && /[A-Za-z0-9_]/.test(expected[0]!);
    const rightClash = /[A-Za-z0-9_]/.test(after) && /[A-Za-z0-9_]/.test(expected[expected.length - 1]!);
    if (!leftClash && !rightClash) return true;
    idx = text.indexOf(expected, idx + 1);
  }
  return false;
}

function longerTokenContaining(text: string, expected: string): string | undefined {
  for (const token of text.match(/[A-Za-z0-9_-]+/g) ?? []) {
    if (token !== expected && token.includes(expected)) return token;
  }
  return undefined;
}

// Failure words that report a different outcome for the same command.
// A later line carrying one of these, after an earlier success hit in
// the same output, supersedes that hit (saved, then save-failed).
const FAILURE_MARKERS = ['失败', 'failed', 'error', '错误', '出错', '未能', '无法'];

function failureAfterLastHit(lines: string[], expected: string): string | undefined {
  let last = -1;
  lines.forEach((line, i) => { if (containsWholeToken(line, expected)) last = i; });
  if (last < 0) return undefined;
  const markers = FAILURE_MARKERS.filter((m) => !expected.includes(m));
  const sameLine = lines[last]!.slice(lines[last]!.indexOf(expected) + expected.length);
  if (markers.some((m) => sameLine.includes(m))) return lines[last]!.trim();
  for (let i = last + 1; i < lines.length; i++) {
    if (markers.some((m) => lines[i]!.includes(m))) return lines[i]!.trim();
  }
  return undefined;
}

function isFooterTokenLine(line: string, expected: string): boolean {
  const idx = line.indexOf('•');
  if (idx < 0) return false;
  const token = /^\S+/.exec(line.slice(idx + 1).trimStart())?.[0];
  return token === expected;
}
export function judgeVisibility(input: {
  visiblePane: string | null | undefined;
  /** Real pre-submit visible pane ('' at session start is a real capture). Null = not captured. */
  beforePane: string | null | undefined;
  /** When the final pane was captured (ISO string or epoch ms). */
  observedAt: string | number | null | undefined;
  /** Where the panes came from, e.g. 'tmux capture-pane'. */
  source: string | null | undefined;
  scrollback?: string | null;
  expected: string;
}): Verdict {
  const missing: string[] = [];
  if (input.visiblePane === null || input.visiblePane === undefined || !input.visiblePane.trim()) missing.push('final visible pane');
  if (input.beforePane === null || input.beforePane === undefined) missing.push('pre-submit visible pane');
  const observedAt = input.observedAt;
  const timeOk = typeof observedAt === 'number' ? Number.isFinite(observedAt) && observedAt > 0 : typeof observedAt === 'string' && observedAt.trim() !== '' && !Number.isNaN(Date.parse(observedAt));
  if (!timeOk) missing.push('observation time');
  if (input.source === null || input.source === undefined || !input.source.trim()) missing.push('observation source');
  if (missing.length) return blocked(`missing observation: ${missing.join(', ')}`);
  const visiblePane = input.visiblePane as string;
  const beforePane = input.beforePane as string;
  const expected = input.expected;
  const visible = visiblePane.split('\n');
  const latest = viewportDiff(beforePane, visiblePane).split('\n');
  const latestEvidence = latest.filter((line) => !isUserEchoLine(line));
  const visibleEvidence = visible.filter((line) => !isUserEchoLine(line));
  if (latestEvidence.some((line) => containsWholeToken(line, expected))) {
    // Within the same output, a later failure supersedes an earlier
    // success: the latest result is the failure, not the first hit.
    const laterFailure = failureAfterLastHit(latestEvidence, expected);
    if (laterFailure) return fail(`superseded in same output by later failure: ${laterFailure.slice(0, 80)}`);
    return pass('expected text in latest visible output');
  }
  const truncated = visibleEvidence.some((line) => {
    const token = /•\s*(\S+)/.exec(line)?.[1];
    return token !== undefined && token.length < expected.length && expected.startsWith(token);
  });
  if (truncated) return fail('truncated: only the first letter is visible');
  if (visible.some((line) => isUserEchoLine(line) && containsWholeToken(line, expected))) {
    return fail('only in the user echo, not in product output');
  }
  const visibleHit = visibleEvidence.find((line) => containsWholeToken(line, expected));
  if (visibleHit) {
    if (isFooterTokenLine(visibleHit, expected)) return pass('expected text in final visible pane footer');
    const latestPreview = latestEvidence.join(' ').trim().slice(0, 80) || '(no new output)';
    return fail(`only in old result, latest output is different: ${latestPreview}`);
  }
  const longer = longerTokenContaining(latestEvidence.join('\n'), expected) ?? longerTokenContaining(visibleEvidence.join('\n'), expected);
  if (longer) return fail(`only as substring of longer token ${longer}, not whole token`);
  if ((input.scrollback ?? '').includes(expected)) return fail('only in scrollback, not in the final visible pane');
  return fail('not visible at all');
}

// V2 attribution: align screen, request summary and controlled tool
// executions by round. Three different wrongs must be distinguishable.
export function judgeAttribution(input: {
  answer: string | null | undefined;
  newRequests: number | null | undefined;
  toolExecutionsThisRound: number | null | undefined;
  staleToolExecutionsBeforeSubmit: number | null | undefined;
  marker: string;
}): Verdict {
  const missing: string[] = [];
  if (input.answer === null || input.answer === undefined) missing.push('answer pane');
  if (input.newRequests === null || input.newRequests === undefined) missing.push('upstream request count');
  if (input.toolExecutionsThisRound === null || input.toolExecutionsThisRound === undefined) missing.push('tool executions this round');
  if (input.staleToolExecutionsBeforeSubmit === null || input.staleToolExecutionsBeforeSubmit === undefined) missing.push('pre-submit tool activity');
  if (missing.length) return blocked(`missing observation: ${missing.join(', ')}`);
  const answer = input.answer as string;
  const newRequests = input.newRequests as number;
  const toolExecutionsThisRound = input.toolExecutionsThisRound as number;
  const staleToolExecutionsBeforeSubmit = input.staleToolExecutionsBeforeSubmit as number;
  if (staleToolExecutionsBeforeSubmit > 0) return fail('stale record replayed as a new tool action before submit');
  if (toolExecutionsThisRound > 0) return fail('a new tool action ran in the greeting round');
  if (answer.includes(input.marker)) return fail('the answer repeats old content (marker)');
  if (newRequests !== 1) return fail(`expected exactly 1 new request, got ${newRequests}`);
  return pass('only this round: greeting + answer, no tools, no stale content');
}

// V3 completion/recovery: file diff, run terminal states, late writes,
// and whether the next round actually answers. Both terminal states
// come from the per-round run.finished events: streamed success prose
// (the streamed success wording) is never a terminal state, a missing terminal
// event (null) is 'blocked', and any non-'ok' terminal is 'fail'.
//
// The two "cannot proceed" negatives are deliberately distinct and
// must not be merged:
//   spinner-only: a spinner is visible and input recovery was NOT
//     observed. This says nothing about submit-ability.
//   recovered-input-cannot-submit: input recovery WAS observed (the
//     editor/dock shows the restored text or accepts typing) but the
//     next round issued no request and produced no answer. Only this
//     one proves submission is broken.
//
// Ordering: an OBSERVED next-round failure (spinner-only, or input
// recovered with zero observed requests) is 'fail' even when the
// next round has no terminal event (null). The next-round terminal
// gate below then separates the remaining cases: a non-null non-'ok'
// terminal is an observed 'fail', while a missing terminal with no
// observed failure is 'blocked' (missing evidence, not a caught
// error). Samples for the two negatives therefore carry no inherited
// next-round 'ok': no next round ran, so no terminal was observed.
// A recovered input with an UNOBSERVED request count is likewise
// blocked, not cannot-submit: missing count does not prove zero.
export function judgeCompletion(input: {
  /** This round's run.finished status ('ok' / 'failed' / ...), from its own run_id event file. Null = no terminal event observed. */
  reported: string | null | undefined;
  fileBefore: string | null | undefined;
  fileAfter: string | null | undefined;
  preserved: string;
  lateToolExecuted: boolean | null | undefined;
  nextTurnAnswer: string | null | undefined;
  spinnerVisible?: boolean | null;
  inputRecovered?: boolean | null;
  nextTurnRequestCount?: number | null;
  /** Next round's run.finished status, from its own new run_id event file. Null = no terminal event observed. */
  nextTurnTerminalStatus: string | null | undefined;
}): Verdict {
  const missing: string[] = [];
  if (input.reported === null || input.reported === undefined) missing.push('run terminal state');
  // nextTurnTerminalStatus is gated after the observed next-round
  // failures below, not here: null there must not turn an observed
  // spinner-only/cannot-submit failure into 'blocked'.
  if (input.fileBefore === null || input.fileBefore === undefined) missing.push('file before image');
  if (input.fileAfter === null || input.fileAfter === undefined) missing.push('file after image');
  if (input.lateToolExecuted === null || input.lateToolExecuted === undefined) missing.push('late-write observation');
  if (input.nextTurnAnswer === null || input.nextTurnAnswer === undefined) missing.push('next-round answer');
  if (missing.length) return blocked(`missing observation: ${missing.join(', ')}`);
  const reported = input.reported as string;
  const fileBefore = input.fileBefore as string;
  const fileAfter = input.fileAfter as string;
  const lateToolExecuted = input.lateToolExecuted as boolean;
  const nextTurnAnswer = input.nextTurnAnswer as string;
  const nextTurnTerminalStatus = input.nextTurnTerminalStatus as string;
  if (lateToolExecuted) return fail('a late write executed after timeout/interrupt');
  if (reported === 'ok' && fileAfter === fileBefore) return fail('reported success but the file was never written');
  if (fileAfter !== fileBefore && !fileAfter.includes(input.preserved)) return fail('the write overwrote preserved content');
  // A failed terminal fails even if success prose was streamed and the
  // file was written: prose is not the terminal state.
  if (reported !== 'ok') return fail(`run did not complete: ${reported}`);
  // Observed next-round failures first, before the terminal gate:
  // they are already proven without any next-round terminal event.
  if (!nextTurnAnswer.trim()) {
    if (input.spinnerVisible === true && input.inputRecovered !== true) {
      return fail('spinner-only: spinner visible, input recovery not observed (no submission evidence either way)');
    }
    if (input.inputRecovered === true && input.nextTurnRequestCount === 0) {
      return fail('recovered-input-cannot-submit: input restored but the next round issued no request and gave no answer');
    }
  }
  if (input.nextTurnTerminalStatus === null || input.nextTurnTerminalStatus === undefined) {
    return blocked('missing observation: next-round run terminal state');
  }
  if (nextTurnTerminalStatus !== 'ok') return fail(`next round did not complete: ${nextTurnTerminalStatus}`);
  if (!nextTurnAnswer.trim()) {
    if (input.inputRecovered === true && (input.nextTurnRequestCount === null || input.nextTurnRequestCount === undefined)) {
      return blocked('missing observation: next-round request count');
    }
    return fail('next-round-no-answer: input recovery state was not observed, so spinner-only and cannot-submit cannot be told apart');
  }
  // A non-empty answer alone cannot pass: the next round must have actually
  // issued a request. Zero requests means the answer came from elsewhere
  // (echo, history, a guess), and an unobserved count is missing evidence.
  if (input.nextTurnRequestCount === null || input.nextTurnRequestCount === undefined) {
    return blocked('missing observation: next-round request count');
  }
  if (input.nextTurnRequestCount < 1) return fail('next-round-no-request: answer without a request');
  if (fileAfter === fileBefore) return fail('no verifiable file change');
  return pass('file written and preserved, next round answered, no late write');
}
