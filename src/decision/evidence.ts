/**
 * Evidence rules shared by turn-level judgments and the stagnation window.
 *
 * The fake model and the window builder must agree on what counts as a
 * verified completion, otherwise the window could report progress for a
 * turn whose own outcome was unknown. These predicates read only the
 * redacted/limited summary and structured facts extracted locally.
 */
import type { TurnSummary } from './types.ts';

const CHANGE_INTENT_RE = /\b(fix|repair|patch|implement|change|update|add|create|write|edit|delete|remove|rename|refactor)\b|修复|实现|修改|更改|更新|添加|新增|写入|新建|创建|删除|重命名|重构/i;
const TEST_INTENT_RE = /\b(tests?|testing|run|execute|build|deploy)\b|测试|运行|执行|构建|部署/i;
const READ_INTENT_RE = /\b(read|reading|search|grep|find|show|list|inspect)\b|读取|查找|搜索|查看/i;
// Only an explicitly question-shaped input is an information task. Any
// other wording with no recognized action is unknown, never "just a question".
const INFO_QUESTION_RE = /^\s*(?:what|why|how|which|who|when|where|explain|describe)\b|^\s*(?:is|are|does|do|can|could)\b[^?!.。]*[?？]\s*$/i;
const INFO_QUESTION_ZH_RE = /^\s*(?:请问|解释|说明)|(?:什么|为什么|怎么|如何|是否)[^。.!！]*[?？]\s*$/;

const CHANGE_TOOLS = new Set(['write', 'edit']);
const EXECUTION_TOOLS = new Set(['bash', 'test']);
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);

/** Failure markers, including counted failures without flagging "0 failed", "fail 0" or "0 failing". */
const FAILURE_MARKERS_CS = /\bFAIL(?:ED)?\b|\bAssertionError\b|✗/;
const FAILURE_MARKERS_CI = /\bnot ok\b|\bassertionerror\b|\bexit(?:ed)?\s+(?:with\s+)?code\s*[:=]?\s*[1-9]\d*\b|\b[1-9]\d*\s+(?:tests?\s+)?fail(?:ed|ing|ures?)?\b|\bfail(?:ed|ures?)?\s*[:=]?\s*[1-9]\d*\b|(?<!\b0\s)(?<!no\s)\bfailing\s+(?:tests?|checks?)\b|测试失败|用例失败/i;

/** Test-pass markers; a bare "ok" is not a passing result. */
const TEST_PASS_RE = /\b(?:all\s+)?tests?\s+pass(?:ed|ing)?\b|\btests?\s*:\s*[1-9]\d*\s+pass(?:ed|ing)\b|\b[1-9]\d*\s+pass(?:ed|ing)\b|(?:^|\s)PASS(?:\s|:|$)|✓|✔|#\s*pass\s+[1-9]\d*|\b(?:ok|pass)\s+[1-9]\d*\b|test result:\s*ok|测试(?:全部)?通过|全部通过/i;

export interface TaskActions {
  change: boolean;
  test: boolean;
  read: boolean;
}

export type TaskIntent =
  | { kind: 'actions'; actions: TaskActions }
  | { kind: 'information' }
  | { kind: 'unknown' };

/** Execution/test tools whose output can prove or contradict execution facts. */
export function isExecutionTool(name: string): boolean {
  return EXECUTION_TOOLS.has(name.toLowerCase());
}

/** Detect which actions a task input asks for; info questions need none. */
export function taskActions(inputPreview: string): TaskActions {
  return {
    change: CHANGE_INTENT_RE.test(inputPreview),
    test: TEST_INTENT_RE.test(inputPreview),
    read: READ_INTENT_RE.test(inputPreview),
  };
}

function hasAnyAction(a: TaskActions): boolean {
  return a.change || a.test || a.read;
}

/**
 * Resolve the task's action intent from the owning task_input. An injection
 * inherits that intent; explicit actions in the injection only add
 * requirements (they never relax the inherited ones). Unrecognized intent
 * is unknown rather than an information question.
 */
export function taskIntentOf(s: Pick<TurnSummary, 'taskInputPreview' | 'inputPreview' | 'inputKind'>): TaskIntent {
  const taskText = (s.taskInputPreview ?? '').trim();
  const base = taskActions(taskText);
  let actions = base;
  if (s.inputKind === 'injection' && s.inputPreview) {
    const injected = taskActions(s.inputPreview);
    actions = { change: base.change || injected.change, test: base.test || injected.test, read: base.read || injected.read };
  }
  if (hasAnyAction(actions)) return { kind: 'actions', actions };
  if (INFO_QUESTION_RE.test(taskText) || INFO_QUESTION_ZH_RE.test(taskText)) return { kind: 'information' };
  return { kind: 'unknown' };
}

export function textHasFailureEvidence(text: string): boolean {
  return FAILURE_MARKERS_CS.test(text) || FAILURE_MARKERS_CI.test(text);
}

export function textHasTestPassEvidence(text: string): boolean {
  return TEST_PASS_RE.test(text);
}

/**
 * A tool counts as failed on an explicit is_error flag, or on a failure
 * marker in the output of an execution/test tool. Source reads and searches
 * may legitimately contain the word "FAILED".
 */
export function toolHasFailure(t: TurnSummary['tools'][number]): boolean {
  return t.isError || (isExecutionTool(t.name) && t.hasFailureEvidence);
}

function cleanSuccess(t: TurnSummary['tools'][number]): boolean {
  return t.answered && !toolHasFailure(t);
}

export function hasChangeEvidence(s: TurnSummary): boolean {
  return s.artifactCount > 0 || s.tools.some((t) => cleanSuccess(t) && CHANGE_TOOLS.has(t.name));
}

export function hasTestEvidence(s: TurnSummary): boolean {
  return s.tools.some((t) => cleanSuccess(t) && isExecutionTool(t.name) && (t.hasTestPassEvidence || textHasTestPassEvidence(t.textPreview)));
}

export function hasReadEvidence(s: TurnSummary): boolean {
  return s.tools.some((t) => cleanSuccess(t) && READ_TOOLS.has(t.name));
}

export function actionsHaveEvidence(s: TurnSummary, actions: TaskActions): boolean {
  if (actions.change && !hasChangeEvidence(s)) return false;
  if (actions.test && !hasTestEvidence(s)) return false;
  if (actions.read && !hasReadEvidence(s)) return false;
  return true;
}

/** Every detected task action needs matching evidence; info tasks need none; unknown intent fails closed. */
export function actionEvidenceSatisfied(s: TurnSummary): boolean {
  const intent = taskIntentOf(s);
  if (intent.kind === 'unknown') return false;
  if (intent.kind === 'information') return true;
  return actionsHaveEvidence(s, intent.actions);
}

/** Verified completion: one rule for turn-outcome and the window fact. */
export function isVerifiedCompletedTurn(s: TurnSummary): boolean {
  if (s.attribution !== 'ok' || !s.readable) return false;
  if (!s.inputPreview || !s.answerPreview) return false;
  if (s.terminal !== 'succeeded') return false;
  if (s.tools.some(toolHasFailure)) return false;
  return actionEvidenceSatisfied(s);
}
