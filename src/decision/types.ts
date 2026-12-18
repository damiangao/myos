/**
 * Decision L0 offline observer types.
 *
 * The observer replays real pi-durable projection events read-only and
 * records three judgments. Records are observer-local: they never feed
 * into execution, permissions, recovery, cost or delivery.
 */
export type JudgmentName = 'turn-outcome' | 'completion-evidence' | 'progress-stagnation';

export const TURN_OUTCOME_VALUES = ['completed', 'partially-completed', 'blocked', 'failed', 'unknown'] as const;
export const COMPLETION_VALUES = ['supported', 'insufficient-evidence', 'contradicted', 'not-applicable', 'unknown'] as const;
export const STAGNATION_VALUES = ['progress', 'stagnated', 'unknown'] as const;

/** Sentinel value for isolated failures; kept distinct from business unknown. */
export const ERROR_VALUE = 'error';

/** One tool call paired with its result, as seen in the projection events. */
export interface ToolFact {
  name: string;
  callId: string | null;
  isError: boolean;
  /** True when a tool.result was observed for this call. */
  answered: boolean;
  textPreview: string;
  /** Structured fact extracted locally from the full result text (tail-safe). */
  hasFailureEvidence: boolean;
  /** Structured test-pass fact extracted locally from the full result text. */
  hasTestPassEvidence: boolean;
  ref: string;
}

/** Redacted, length-limited summary of one ended turn; all the model sees. */
export interface TurnSummary {
  turnIndex: number;
  /** Task cohort; a new task_input starts a new cohort and resets windows. */
  taskIndex: number;
  nodeId: string | null;
  startSeq: number;
  /** The turn's own latest input event kind; null when the turn had no input. */
  inputKind: 'task_input' | 'injection' | null;
  inputPreview: string | null;
  inputRef: string | null;
  /**
   * Redacted preview of the owning task_input text; injection turns inherit
   * it so task action intent survives continuation messages.
   */
  taskInputPreview: string | null;
  answerPreview: string | null;
  answerRef: string | null;
  tools: ToolFact[];
  artifactCount: number;
  terminal: 'succeeded' | 'failed' | null;
  terminalReason: string | null;
  /**
   * Attribution quality: 'ok' (one unambiguous terminal type for this
   * turn and no conflict), 'mismatched' (only other turns' terminals
   * present), 'conflicting' (mixed types, differing duplicate payloads or
   * an event carrying another node id), 'missing-id' (turn start carried
   * no id). Anything but ok is judged unknown.
   */
  attribution: 'ok' | 'missing-id' | 'mismatched' | 'conflicting';
  /** False when a needed blob could not be read; turn judgments become error records. */
  readable: boolean;
  unreadableReason: string | null;
  refs: string[];
}

/** Per-turn facts the stagnation window is judged from. */
export interface WindowTurnFact {
  turnIndex: number;
  completed: boolean;
  /** Stable failure signature, or null when the turn did not fail. */
  failedSig: string | null;
  toolSuccess: number;
  readable: boolean;
}

/** Redacted, length-limited window of same-task turns ending at one turn. */
export interface WindowSummary {
  endTurnIndex: number;
  startTurnIndex: number;
  windowSize: number;
  turns: WindowTurnFact[];
  refs: string[];
}

export interface WindowRef {
  start: number;
  end: number;
  size: number;
}

/**
 * One stored observer record: a business judgment, or an isolated error
 * (value 'error' with error_kind). Fingerprint and version make replays
 * idempotent at the observer level without touching the source.
 */
export interface DecisionRecord {
  key: string;
  run_id: string;
  ts: string;
  judgment?: JudgmentName;
  turn?: string;
  window?: WindowRef;
  seq?: number;
  value: string;
  error_kind?: string;
  reason: string;
  refs: string[];
  model_version: string;
  input_fingerprint: string;
}

export interface ReplaySummary {
  runId: string;
  turns: number;
  written: number;
  duplicates: number;
  errors: number;
  records: DecisionRecord[];
}
