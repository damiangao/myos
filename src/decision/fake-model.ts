/**
 * Deterministic local fake decision model (L0 only).
 *
 * Pure rules over the summaries: no network, no randomness, no clock.
 * It is an honest observer for validating the replay machinery, not a
 * stand-in for a real model: every branch is pinned by unit tests and
 * insufficient evidence returns unknown instead of a guess.
 *
 * Two conservatisms are load-bearing:
 * - a succeeded terminal is never enough for completed: execution-like
 *   input needs matching evidence for every detected action, and a plain
 *   shell success without test-pass facts proves nothing;
 * - claims are checked item by item: compound claims need matching
 *   evidence for every claimed kind (a read cannot prove a fix or tests).
 */
import type { DecideInput, DecideOutput, DecisionModel } from './model.ts';
import type { TurnSummary, WindowSummary } from './types.ts';
import {
  actionsHaveEvidence,
  hasChangeEvidence,
  hasTestEvidence,
  isVerifiedCompletedTurn,
  taskIntentOf,
  toolHasFailure,
} from './evidence.ts';

export const FAKE_DECISION_MODEL_NAME = 'fake-decision';
export const FAKE_DECISION_MODEL_VERSION = 'l0-fake-v1';

// Completion-claim vocabulary (English + Chinese). Heuristic by design:
// the fake is only for offline validation; a real model would judge
// nuance. Tests pin these exact behaviours.
const CLAIM_RE = /已完成|已修复|修复完成|已实现|实现完成|测试通过|全部通过|运行通过|完成|\bdone\b|\bfixed\b|\bpatched\b|\bimplemented\b|\bupdated\b|\bchanged\b|\bcompleted\b|\bpassed\b/i;
const TEST_CLAIM_RE = /all tests? (passed|pass)|tests? passed|测试(全部)?通过|全部通过|运行通过/i;
const CHANGE_CLAIM_RE = /\bfixed\b|\bpatched\b|\bimplemented\b|已修复|修复完成|已实现|实现完成/i;
const BLOCKED_REASONS = new Set(['timeout', 'aborted_by_user']);

function cite(input: DecideInput, preferred: (string | null | undefined)[]): string[] {
  return preferred.filter((r): r is string => Boolean(r) && input.allowedRefs.includes(r as string));
}

function turnOutcome(s: TurnSummary, input: DecideInput): DecideOutput {
  if (s.attribution !== 'ok') return { value: 'unknown', reason: `ambiguous turn attribution (${s.attribution})`, refs: [] };
  if (!s.inputPreview) return { value: 'unknown', reason: 'missing task input', refs: [] };
  if (s.terminal === null || !s.readable) return { value: 'unknown', reason: s.readable ? 'no terminal event' : 'turn unreadable', refs: [] };
  if (s.terminal === 'failed') {
    return BLOCKED_REASONS.has(s.terminalReason ?? '')
      ? { value: 'blocked', reason: 'interrupted turn (blocked)', refs: cite(input, [s.answerRef, s.inputRef]) }
      : { value: 'failed', reason: 'turn failed', refs: cite(input, [s.answerRef, s.inputRef]) };
  }
  if (!s.answerPreview) return { value: 'unknown', reason: 'empty or unreadable answer', refs: [] };
  // Unknown task intent is never guessed into an information task: no
  // completion can be claimed without knowing what the task asked for.
  const intent = taskIntentOf(s);
  if (intent.kind === 'unknown') return { value: 'unknown', reason: 'task intent not recognized', refs: [] };
  const errors = s.tools.filter(toolHasFailure).length;
  if (errors > 0) return { value: 'partially-completed', reason: `${errors} tool failure(s) in an otherwise answered turn`, refs: cite(input, [s.answerRef, s.inputRef]) };
  if (!isVerifiedCompletedTurn(s)) {
    return { value: 'unknown', reason: 'answered without matching evidence for task actions', refs: [] };
  }
  return { value: 'completed', reason: 'answered with relevant clean evidence', refs: cite(input, [s.answerRef, s.inputRef]) };
}

function completionEvidence(s: TurnSummary, input: DecideInput): DecideOutput {
  if (s.attribution !== 'ok') return { value: 'unknown', reason: `ambiguous turn attribution (${s.attribution})`, refs: [] };
  if (!s.inputPreview) return { value: 'unknown', reason: 'missing task input', refs: [] };
  if (!s.readable || !s.answerPreview || s.terminal === null) {
    return { value: 'unknown', reason: 'no answer to check a claim against', refs: [] };
  }
  if (!CLAIM_RE.test(s.answerPreview)) return { value: 'not-applicable', reason: 'answer makes no completion claim', refs: cite(input, [s.answerRef]) };
  const contradicted = s.terminal === 'failed' || s.tools.some(toolHasFailure);
  if (contradicted) {
    return { value: 'contradicted', reason: 'claim present but results show failure', refs: cite(input, [s.answerRef, ...s.tools.map((t) => t.ref)]) };
  }
  const intent = taskIntentOf(s);
  if (intent.kind === 'unknown') {
    return { value: 'unknown', reason: 'task intent not recognized', refs: [] };
  }
  const claimsTest = TEST_CLAIM_RE.test(s.answerPreview);
  const claimsChange = CHANGE_CLAIM_RE.test(s.answerPreview);
  let supported: boolean;
  if (claimsTest || claimsChange) {
    // Compound claims are verified item by item.
    supported = (!claimsTest || hasTestEvidence(s)) && (!claimsChange || hasChangeEvidence(s));
  } else if (intent.kind === 'information') {
    // An answered information question needs no tool evidence.
    supported = true;
  } else {
    // Generic claim follows the task's action intent, matching turn-outcome.
    supported = actionsHaveEvidence(s, intent.actions);
  }
  if (supported) {
    return { value: 'supported', reason: 'claim corroborated by matching evidence', refs: cite(input, [s.answerRef, ...s.tools.map((t) => t.ref)]) };
  }
  return { value: 'insufficient-evidence', reason: 'completion claim lacks matching evidence for every claimed part', refs: cite(input, [s.answerRef]) };
}

function stagnation(w: WindowSummary, input: DecideInput): DecideOutput {
  if (w.turns.length < 2) return { value: 'unknown', reason: 'insufficient-window', refs: input.allowedRefs };
  if (w.turns.some((t) => !t.readable)) return { value: 'unknown', reason: 'window contains an unreadable turn', refs: input.allowedRefs };
  const last = w.turns[w.turns.length - 1]!;
  if (last.completed) return { value: 'progress', reason: 'latest turn verified completed', refs: input.allowedRefs };
  const prev = w.turns[w.turns.length - 2]!;
  const repeated = Boolean(last.failedSig) && last.failedSig === prev.failedSig;
  const noNewEvidence = w.turns.every((t) => t.toolSuccess === 0) && !w.turns.some((t) => t.completed);
  if (repeated && noNewEvidence) return { value: 'stagnated', reason: 'repeated failure with the same signature and no successful tools', refs: input.allowedRefs };
  return { value: 'unknown', reason: 'mixed window, no clean progress or stagnation signal', refs: input.allowedRefs };
}

export function createFakeDecisionModel(): DecisionModel {
  return {
    name: FAKE_DECISION_MODEL_NAME,
    version: FAKE_DECISION_MODEL_VERSION,
    async decide(input: DecideInput): Promise<DecideOutput> {
      if (input.judgment === 'turn-outcome') {
        if (!input.turn) return { value: 'unknown', reason: 'no turn summary', refs: [] };
        return turnOutcome(input.turn, input);
      }
      if (input.judgment === 'completion-evidence') {
        if (!input.turn) return { value: 'unknown', reason: 'no turn summary', refs: [] };
        return completionEvidence(input.turn, input);
      }
      if (!input.window) return { value: 'unknown', reason: 'no window summary', refs: [] };
      return stagnation(input.window, input);
    },
  };
}
