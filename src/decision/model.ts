/**
 * Shared decision model contract.
 *
 * Every model (local fake today, a network model later) speaks the same
 * interface; replay enforces version, cancellation, timeout and the
 * structural output check uniformly, so a model cannot bypass them.
 * The model only ever sees redacted summaries and the refs it may cite.
 */
import { createHash } from 'node:crypto';
import { COMPLETION_VALUES, STAGNATION_VALUES, TURN_OUTCOME_VALUES, type JudgmentName, type TurnSummary, type WindowSummary } from './types.ts';
import { redactText } from './redact.ts';

export interface DecideInput {
  judgment: JudgmentName;
  turn?: TurnSummary;
  window?: WindowSummary;
  allowedRefs: string[];
  signal: AbortSignal;
}

export interface DecideOutput {
  value: string;
  reason: string;
  refs: string[];
}

export interface DecisionModel {
  readonly name: string;
  readonly version: string;
  decide(input: DecideInput): Promise<DecideOutput>;
}

export const MAX_REASON_CHARS = 200;

export function valuesFor(judgment: JudgmentName): readonly string[] {
  if (judgment === 'turn-outcome') return TURN_OUTCOME_VALUES;
  if (judgment === 'completion-evidence') return COMPLETION_VALUES;
  return STAGNATION_VALUES;
}

export type Validated = { ok: true; value: string; reason: string; refs: string[] } | { ok: false; error: string };

/**
 * Structural output check: enum value, string reason (clamped to a short
 * reason), refs drawn only from the allowed set. Anything else is an
 * isolated invalid output, never coerced into a business judgment.
 */
export function validateDecisionOutput(judgment: JudgmentName, output: unknown, allowedRefs: readonly string[]): Validated {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return { ok: false, error: 'invalid-output: not an object' };
  const o = output as Record<string, unknown>;
  if (typeof o.value !== 'string' || !valuesFor(judgment).includes(o.value)) return { ok: false, error: `invalid-output: value ${JSON.stringify(o.value)} not allowed for ${judgment}` };
  if (typeof o.reason !== 'string' || !o.reason.trim()) return { ok: false, error: 'invalid-output: missing reason' };
  const refs = Array.isArray(o.refs) ? o.refs : [];
  if (!Array.isArray(o.refs) || refs.some((r) => typeof r !== 'string')) return { ok: false, error: 'invalid-output: refs must be strings' };
  const allowed = new Set(allowedRefs);
  const foreign = refs.filter((r) => !allowed.has(r as string));
  if (foreign.length) return { ok: false, error: `invalid-output: foreign ref ${foreign[0]}` };
  // Reasons are persisted: redact before storage, the model never owns them raw.
  return { ok: true, value: o.value, reason: redactText(o.reason).slice(0, MAX_REASON_CHARS), refs: refs as string[] };
}

/** Stable stringify: object keys sorted recursively. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

/** Fingerprint of a summary: any source change changes the dedupe key. */
export function fingerprint(summary: unknown): string {
  return createHash('sha256').update(canonical(summary)).digest('hex');
}

/** Stable dedupe key from the replay dimensions (run, turn/window, judgment, fingerprint, version). */
export function dedupeKey(parts: Record<string, unknown>): string {
  return createHash('sha256').update(canonical(parts)).digest('hex');
}
