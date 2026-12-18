/**
 * Frozen OpenRouter Decisions protocol for the free decider model.
 *
 * The adapter speaks one fixed protocol and nothing is negotiable at
 * runtime: a single allowed model, a fixed HTTPS host, a fixed request
 * shape (model + redacted capped state + one frozen noul question
 * object per allowed value), a 0.5 selection threshold, strict response
 * validation, and pinned provider/version identity. Anything that
 * cannot be explained under these rules is an error, never a business
 * judgment. There is no chat-completions fallback anywhere.
 *
 * The wire envelope (a Decisions body carrying `model`, `state` and a
 * `questions` object, answered with `model`, `provider`, an `answers`
 * object of noul probabilities and `usage.cost`) is frozen here and
 * pinned by offline tests. A real response that does not match it must
 * fail closed and be reported, not reinterpreted.
 */
import { previewText, redactText } from './redact.ts';
import { valuesFor } from './model.ts';
import type { DecideOutput } from './model.ts';
import type { JudgmentName } from './types.ts';

export class OpenRouterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterError';
  }
}

export const OPENROUTER_ALLOWED_MODELS: readonly string[] = ['perplexity/pplx-decider-v1.3:free'];
export const OPENROUTER_ADAPTER_PROTOCOL_VERSION = 'or-proto-v2';
export const OPENROUTER_RULE_VERSION = 'r2';
/** A value wins only when its probability reaches this threshold. */
export const OPENROUTER_THRESHOLD = 0.5;
/** Minimum spacing between consecutive inference requests, in milliseconds. */
export const OPENROUTER_MIN_SPACING_MS = 3200;
/** OpenRouter mode rejects timeouts below this, so rate-limit waits are not mistaken for network timeouts. */
export const OPENROUTER_MIN_TIMEOUT_MS = 10000;
export const OPENROUTER_DEFAULT_MAX_REQUESTS = 20;
export const OPENROUTER_MAX_REQUESTS_LIMIT = 100;
/** Budget headroom: at most two precheck GETs plus one optional postcheck GET. */
export const OPENROUTER_HTTP_OVERHEAD = 3;
/** Remaining free quota must exceed the planned HTTP cap by this margin. */
export const OPENROUTER_QUOTA_MARGIN = 20;
export const OPENROUTER_API_BASE = 'https://openrouter.ai';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isAllowedOpenRouterModel(modelId: string): boolean {
  return OPENROUTER_ALLOWED_MODELS.includes(modelId);
}

export function assertAllowedOpenRouterModel(modelId: string): string {
  if (!isAllowedOpenRouterModel(modelId)) {
    throw new OpenRouterError(`openrouter model not allowed: ${redactText(modelId)}`);
  }
  return modelId;
}

/** Validate the inference-attempt cap; the range is enforced before any credential read or network. */
export function validateOpenRouterMaxRequests(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > OPENROUTER_MAX_REQUESTS_LIMIT) {
    throw new OpenRouterError(`openrouter maxRequests out of range (1..${OPENROUTER_MAX_REQUESTS_LIMIT})`);
  }
  return value;
}

/** Path of the endpoints lookup for one model id (segments encoded, slashes kept). */
export function openRouterEndpointsPath(modelId: string): string {
  const path = modelId.split('/').map((s) => encodeURIComponent(s).replaceAll('%3A', ':')).join('/');
  return `/api/v1/models/${path}/endpoints`;
}

export interface OpenRouterQuestion {
  type: 'noul';
  instructions: string;
  criteria: { true: string; false: string };
}

interface FrozenQuestionText {
  instructions: string;
  whenTrue: string;
  whenFalse: string;
}

/**
 * Frozen Chinese question text per judgment and candidate value. The
 * wording is ours (no official fixed Chinese exists), aligned with the
 * L0 contract and frozen here plus in golden tests; identical on every
 * request, changed only together with the rule version.
 */
export const OPENROUTER_QUESTION_TEXTS: Record<JudgmentName, Record<string, FrozenQuestionText>> = {
  'turn-outcome': {
    completed: {
      instructions: '判断该轮是否完成：轮次终端为成功、答案非空，并且有与任务动作匹配的工具结果证据；执行类任务不得只靠自述完成。',
      whenTrue: '轮次终端成功，答案非空，且每类任务动作都有匹配的工具证据。',
      whenFalse: '终端非成功、答案为空，或任一任务动作缺少匹配证据。',
    },
    'partially-completed': {
      instructions: '判断该轮是否部分完成：已给出答复但存在未完成部分，例如工具失败或仅部分动作有证据。',
      whenTrue: '已给出答案，但存在工具失败或部分动作缺少证据。',
      whenFalse: '全部动作均有证据（完成），或未形成答案（未完成或失败）。',
    },
    blocked: {
      instructions: '判断该轮是否中断阻塞：轮次以超时或用户中断等阻塞原因终止。',
      whenTrue: '轮次终止原因为 timeout 或 aborted_by_user 等中断原因。',
      whenFalse: '轮次未以中断原因终止。',
    },
    failed: {
      instructions: '判断该轮是否失败：轮次终端为失败且原因不是中断类。',
      whenTrue: '轮次终端为 node.failed 且原因不是中断类。',
      whenFalse: '轮次终端为成功，或以中断原因阻塞。',
    },
    unknown: {
      instructions: '判断该轮证据是否不足：缺输入、缺终端、答案空或不可读、轮次归属不明确时无法判定。',
      whenTrue: '缺输入、缺终端、答案为空或不可读，或轮次归属不明确。',
      whenFalse: '输入、终端与答案齐全且归属明确。',
    },
  },
  'completion-evidence': {
    supported: {
      instructions: '核对答案的完成声明是否被证据支持：声明的每类动作都须有匹配证据。',
      whenTrue: '答案有完成声明，且声明的每类动作都有匹配证据。',
      whenFalse: '答案无声明，或声明的任一类动作缺少匹配证据。',
    },
    'insufficient-evidence': {
      instructions: '判断完成声明是否证据不足：答案口头宣称完成但缺少匹配证据。',
      whenTrue: '答案有完成声明，但至少一类动作缺少匹配证据。',
      whenFalse: '声明被证据支持，或答案不存在完成声明。',
    },
    contradicted: {
      instructions: '判断完成声明是否被结果矛盾：有完成声明但终端失败或工具结果失败。',
      whenTrue: '答案有完成声明，且终端失败或存在工具失败。',
      whenFalse: '答案无完成声明，或结果没有失败。',
    },
    'not-applicable': {
      instructions: '判断答案是否未做完成声明：答案不含完成类表述时无需核对。',
      whenTrue: '答案不含任何完成声明。',
      whenFalse: '答案含有完成声明。',
    },
    unknown: {
      instructions: '判断证据是否不足：缺输入、无答案或无终端、归属不明确时无法核对声明。',
      whenTrue: '缺输入、无答案或无终端，或轮次归属不明确。',
      whenFalse: '输入、答案与终端齐全且归属明确。',
    },
  },
  'progress-stagnation': {
    progress: {
      instructions: '判断窗口是否在进展：末轮须经证据核验为完成（成功终端、输入、非空答案、无工具失败、归属 ok、任务动作证据匹配）。',
      whenTrue: '末轮经证据核验为完成。',
      whenFalse: '末轮未通过完成核验。',
    },
    stagnated: {
      instructions: '判断窗口是否停滞：末两轮失败签名相同，且窗口内没有成功工具结果和完成轮。',
      whenTrue: '末两轮失败签名相同，且窗口内零成功工具结果、无完成轮。',
      whenFalse: '末两轮失败签名不同，或窗口内有成功工具或完成轮。',
    },
    unknown: {
      instructions: '判断窗口证据是否不足：可读轮次少于 2 个或窗口含不可读轮次时无法判定。',
      whenTrue: '可读轮次少于 2 个，或窗口内含不可读轮次。',
      whenFalse: '同任务窗口内至少有 2 个可读轮次。',
    },
  },
};

/** Frozen questions: one noul object per allowed value, keyed by value, in value order. */
export function buildOpenRouterQuestions(judgment: JudgmentName): Record<string, OpenRouterQuestion> {
  const questions: Record<string, OpenRouterQuestion> = {};
  for (const value of valuesFor(judgment)) {
    const text = OPENROUTER_QUESTION_TEXTS[judgment][value]!;
    questions[value] = { type: 'noul', instructions: text.instructions, criteria: { true: text.whenTrue, false: text.whenFalse } };
  }
  return questions;
}

/** Redacted, length-capped state: the frozen serialization of one summary. */
export function buildOpenRouterState(summary: unknown): string {
  return previewText(JSON.stringify(summary ?? null));
}

export interface OpenRouterRequest {
  model: string;
  state: string;
  questions: Record<string, OpenRouterQuestion>;
}

/** Build the only request shape the adapter ever sends; no other fields are added. */
export function buildOpenRouterRequest(modelId: string, judgment: JudgmentName, summary: unknown): OpenRouterRequest {
  return {
    model: assertAllowedOpenRouterModel(modelId),
    state: buildOpenRouterState(summary),
    questions: buildOpenRouterQuestions(judgment),
  };
}

function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/**
 * Read the remaining free quota from a key payload, in the frozen order:
 * outer `remaining`, then `free_model_daily_requests`, then a derivable
 * outer `limit - used`. A present-but-invalid field never falls back to a
 * later field. `free_model_daily_requests` may be a single non-negative
 * integer (legacy fixture shape) or the real nested quota object
 * (`{ used, limit, remaining }`), whose own `remaining` wins when
 * present and whose `limit - used` difference is used otherwise.
 * Anything unreadable returns null and must fail closed.
 */
export function parseOpenRouterQuota(data: unknown): number | null {
  if (!isRecord(data)) return null;
  if ('remaining' in data) return isNonNegativeInteger(data.remaining) ? data.remaining : null;
  if ('free_model_daily_requests' in data) {
    const quota = data.free_model_daily_requests;
    if (isNonNegativeInteger(quota)) return quota;
    if (isRecord(quota)) {
      if ('remaining' in quota) return isNonNegativeInteger(quota.remaining) ? quota.remaining : null;
      if (isNonNegativeInteger(quota.limit) && isNonNegativeInteger(quota.used) && quota.limit >= quota.used) {
        return quota.limit - quota.used;
      }
    }
    return null;
  }
  if (isNonNegativeInteger(data.limit) && isNonNegativeInteger(data.used) && data.limit >= data.used) {
    return data.limit - data.used;
  }
  return null;
}

function isExplicableZero(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v) && v === 0;
  if (typeof v === 'string') {
    if (!v.trim()) return false;
    const n = Number(v);
    return Number.isFinite(n) && n === 0;
  }
  return false;
}

const PRICING_KEYS = new Set(['prompt', 'completion', 'request', 'discount']);

/**
 * Zero price: `prompt` and `completion` must be present and explicably
 * zero; `request` and `discount` default to zero when absent and must
 * be zero when present. Any other fee key is rejected conservatively,
 * even when it is zero.
 */
export function isOpenRouterZeroPrice(pricing: unknown): boolean {
  if (!isRecord(pricing)) return false;
  for (const key of Object.keys(pricing)) {
    if (!PRICING_KEYS.has(key)) return false;
  }
  if (!isExplicableZero(pricing.prompt) || !isExplicableZero(pricing.completion)) return false;
  if ('request' in pricing && !isExplicableZero(pricing.request)) return false;
  if ('discount' in pricing && !isExplicableZero(pricing.discount)) return false;
  return true;
}

export interface OpenRouterPinned {
  model: string;
  provider: string;
}

/**
 * Validate the endpoints precheck payload (the raw `data` object) and
 * pin one provider: `id` must be exactly the allowed request model,
 * `architecture.output_modalities` must include `decisions`, there must
 * be exactly one endpoint whose `model_id` matches the allowed request
 * model and whose provider is named, and pricing must be a zero price.
 */
export function parseOpenRouterEndpoints(data: unknown): OpenRouterPinned {
  if (!isRecord(data) || typeof data.id !== 'string' || !isAllowedOpenRouterModel(data.id)) {
    throw new OpenRouterError('openrouter precheck: endpoint lookup did not return the allowed model');
  }
  if (!isRecord(data.architecture) || !Array.isArray(data.architecture.output_modalities) || !data.architecture.output_modalities.includes('decisions')) {
    throw new OpenRouterError('openrouter precheck: model does not offer decisions');
  }
  if (!Array.isArray(data.endpoints) || data.endpoints.length !== 1) {
    throw new OpenRouterError('openrouter precheck: expected exactly one available endpoint');
  }
  const endpoint = data.endpoints[0] as unknown;
  if (!isRecord(endpoint)) {
    throw new OpenRouterError('openrouter precheck: endpoint provider is not pinned');
  }
  if (endpoint.model_id !== data.id) {
    throw new OpenRouterError('openrouter precheck: endpoint model id does not match the allowed model');
  }
  if (typeof endpoint.provider_name !== 'string' || !endpoint.provider_name.trim()) {
    throw new OpenRouterError('openrouter precheck: endpoint provider is not pinned');
  }
  if (!isOpenRouterZeroPrice(endpoint.pricing)) {
    throw new OpenRouterError('openrouter precheck: endpoint pricing is not an explicable zero');
  }
  return { model: data.id, provider: endpoint.provider_name };
}

/**
 * Canonical response model rule: the request base (the allowed model
 * without `:free`) itself, or that base plus a `-YYYYMMDD` snapshot of
 * exactly eight digits. Anything else is guessed scope and is rejected.
 */
export function isCanonicalOpenRouterResponseModel(responseModel: unknown, requestModel: string): boolean {
  if (typeof responseModel !== 'string') return false;
  const base = requestModel.replace(/:free$/, '');
  if (responseModel === base) return true;
  if (!responseModel.startsWith(`${base}-`)) return false;
  return /^\d{8}$/.test(responseModel.slice(base.length + 1));
}

/**
 * Validate one Decisions response and map it to a business output.
 *
 * `usage.cost` is checked first and must be the finite number exactly
 * 0; any cost anomaly locks all later network instead of surfacing as a
 * business error. `model` must satisfy the canonical base/snapshot
 * rule and `provider` must equal the precheck-pinned provider (both
 * required). `answers` must be an object covering exactly the frozen
 * question keys, each a `noul` answer with a finite probability in
 * [0, 1]: anything else is a model error, never a business unknown.
 * Exactly one value at or above the threshold wins (an explicit
 * `unknown` selection is kept distinct); zero or multiple hits abstain
 * into business `unknown` marked `abstain`. Reasons come from a local
 * template only and refs stay empty.
 */
export function parseOpenRouterInference(
  json: unknown,
  judgment: JudgmentName,
  requestModel: string,
  expectedProvider: string,
): DecideOutput {
  if (!isRecord(json)) throw new OpenRouterError(`openrouter ${judgment}: response is not an object`);
  if (!isRecord(json.usage) || typeof json.usage.cost !== 'number' || !Number.isFinite(json.usage.cost) || json.usage.cost !== 0) {
    throw new OpenRouterError(`openrouter ${judgment}: usage cost is not exactly zero`);
  }
  if (!isCanonicalOpenRouterResponseModel(json.model, requestModel)) {
    throw new OpenRouterError(`openrouter ${judgment}: response model does not match the canonical base or snapshot rule`);
  }
  if (typeof json.provider !== 'string' || json.provider !== expectedProvider) {
    throw new OpenRouterError(`openrouter ${judgment}: response provider does not match the pinned provider`);
  }
  const allowed = valuesFor(judgment);
  if (!isRecord(json.answers)) {
    throw new OpenRouterError(`openrouter ${judgment}: answers coverage does not match the frozen questions`);
  }
  const answerKeys = Object.keys(json.answers);
  if (answerKeys.length !== allowed.length || !allowed.every((v) => answerKeys.includes(v))) {
    throw new OpenRouterError(`openrouter ${judgment}: answers coverage does not match the frozen questions`);
  }
  const scored: { value: string; probability: number }[] = [];
  for (const value of allowed) {
    const entry = (json.answers as Record<string, unknown>)[value] as unknown;
    if (!isRecord(entry) || entry.type !== 'noul') {
      throw new OpenRouterError(`openrouter ${judgment}: answer for ${value} is not a noul answer`);
    }
    if (typeof entry.noul !== 'number' || !Number.isFinite(entry.noul) || entry.noul < 0 || entry.noul > 1) {
      throw new OpenRouterError(`openrouter ${judgment}: probability for ${value} is missing, non-finite, or out of bounds`);
    }
    scored.push({ value, probability: entry.noul });
  }
  const hits = scored.filter((s) => s.probability >= OPENROUTER_THRESHOLD);
  if (hits.length === 1) {
    const hit = hits[0]!;
    if (hit.value === 'unknown') {
      return { value: 'unknown', reason: `openrouter ${judgment}: explicit-unknown (p=${hit.probability})`, refs: [] };
    }
    return { value: hit.value, reason: `openrouter ${judgment}: selected ${hit.value} (p=${hit.probability})`, refs: [] };
  }
  if (hits.length === 0) {
    return { value: 'unknown', reason: `openrouter ${judgment}: abstain (no value at or above ${OPENROUTER_THRESHOLD})`, refs: [] };
  }
  return { value: 'unknown', reason: `openrouter ${judgment}: abstain (multiple values at or above ${OPENROUTER_THRESHOLD})`, refs: [] };
}

function slug(s: string): string {
  return redactText(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '');
}

/**
 * Traceable version: adapter protocol, rule version, pinned provider and
 * the canonical base model (the request model without `:free`), never a
 * response snapshot suffix. The provider slug is truncated so the whole
 * string stays within the replay normalization bound of 64 characters.
 * Question or rule changes must bump the rule version so old records are
 * never silently deduped against new behavior.
 */
export function buildOpenRouterVersion(provider: string, baseModel: string): string {
  const providerSlug = slug(provider).slice(0, 14).replace(/[._-]+$/, '') || 'provider';
  const modelSlug = slug(baseModel.replace(/:free$/, '')).replace(/[._-]+$/, '');
  return `${OPENROUTER_ADAPTER_PROTOCOL_VERSION}.${OPENROUTER_RULE_VERSION}.${providerSlug}.${modelSlug}`;
}
