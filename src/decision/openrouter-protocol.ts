/**
 * Frozen OpenRouter judgment protocol for the free decider model.
 *
 * The adapter speaks one fixed protocol and nothing is negotiable at
 * runtime: a single allowed model, a fixed HTTPS host, a fixed request
 * shape (model + redacted capped state + one frozen question per allowed
 * value), a 0.5 selection threshold, strict response validation, and
 * pinned provider/model/version identity. Anything that cannot be
 * explained under these rules is an error, never a business judgment.
 *
 * The wire envelope (an OpenRouter chat-completions style body carrying
 * `model`, `state` and `questions`, answered with `model`, `provider`,
 * per-question probabilities and `usage.cost`) is frozen here and pinned
 * by offline tests. A real response that does not match it must fail
 * closed and be reported, not reinterpreted.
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
export const OPENROUTER_ADAPTER_PROTOCOL_VERSION = 'or-proto-v1';
export const OPENROUTER_RULE_VERSION = 'r1';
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

/** Frozen questions: exactly one per allowed value for the judgment, in value order. */
export function buildOpenRouterQuestions(judgment: JudgmentName): { value: string }[] {
  return valuesFor(judgment).map((value) => ({ value }));
}

/** Redacted, length-capped state: the frozen serialization of one summary. */
export function buildOpenRouterState(summary: unknown): string {
  return previewText(JSON.stringify(summary ?? null));
}

export interface OpenRouterRequest {
  model: string;
  state: string;
  questions: { value: string }[];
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
 * `remaining`, then `free_model_daily_requests`, then a derivable
 * `limit - used`. A field that is present but invalid is untrusted on
 * its own and never falls back to a later field; anything unreadable
 * returns null and must fail closed before any inference.
 */
export function parseOpenRouterQuota(data: unknown): number | null {
  if (!isRecord(data)) return null;
  if ('remaining' in data) return isNonNegativeInteger(data.remaining) ? data.remaining : null;
  if ('free_model_daily_requests' in data) return isNonNegativeInteger(data.free_model_daily_requests) ? data.free_model_daily_requests : null;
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

/**
 * Zero price means exactly the three public fees - input, output and
 * request - are present and all explicably zero. Unknown extra fee keys
 * are rejected conservatively instead of ignored.
 */
export function isOpenRouterZeroPrice(pricing: unknown): boolean {
  if (!isRecord(pricing)) return false;
  if (Object.keys(pricing).sort().join(',') !== 'completion,prompt,request') return false;
  return isExplicableZero(pricing.prompt) && isExplicableZero(pricing.completion) && isExplicableZero(pricing.request);
}

export interface OpenRouterPinned {
  model: string;
  provider: string;
}

/**
 * Validate the endpoints precheck payload and pin one provider: the model
 * must match exactly, there must be exactly one endpoint, its provider must
 * be named, and its pricing must be an explicable zero on all three fees.
 */
export function parseOpenRouterEndpoints(data: unknown): OpenRouterPinned {
  if (!isRecord(data) || typeof data.model !== 'string' || !isAllowedOpenRouterModel(data.model)) {
    throw new OpenRouterError('openrouter precheck: endpoint lookup did not return the allowed model');
  }
  if (!Array.isArray(data.endpoints) || data.endpoints.length !== 1) {
    throw new OpenRouterError('openrouter precheck: expected exactly one available endpoint');
  }
  const endpoint = data.endpoints[0] as unknown;
  if (!isRecord(endpoint) || typeof endpoint.provider_name !== 'string' || !endpoint.provider_name.trim()) {
    throw new OpenRouterError('openrouter precheck: endpoint provider is not pinned');
  }
  if (!isOpenRouterZeroPrice(endpoint.pricing)) {
    throw new OpenRouterError('openrouter precheck: endpoint pricing is not an explicable zero');
  }
  return { model: data.model, provider: endpoint.provider_name };
}

/**
 * Validate one inference response and map it to a business output.
 *
 * Identity (`model`, `provider`) must equal the precheck-pinned values and
 * `usage.cost` must be the finite number exactly 0 before any question is
 * read. Questions must cover the allowed set exactly once with finite
 * probabilities in [0, 1]: anything else is a model error, never a
 * business unknown. Exactly one value at or above the threshold wins
 * (an explicit `unknown` selection is kept distinct); zero or multiple
 * hits abstain into business `unknown` marked `abstain`. Reasons come from
 * a local template only and refs stay empty: the protocol returns no free
 * text and no evidence citations.
 */
export function parseOpenRouterInference(
  json: unknown,
  judgment: JudgmentName,
  expectedModel: string,
  expectedProvider: string,
): DecideOutput {
  if (!isRecord(json)) throw new OpenRouterError(`openrouter ${judgment}: response is not an object`);
  if (json.model !== expectedModel) throw new OpenRouterError(`openrouter ${judgment}: response model does not match the pinned model`);
  if (json.provider !== expectedProvider) throw new OpenRouterError(`openrouter ${judgment}: response provider does not match the pinned provider`);
  if (!isRecord(json.usage) || typeof json.usage.cost !== 'number' || !Number.isFinite(json.usage.cost) || json.usage.cost !== 0) {
    throw new OpenRouterError(`openrouter ${judgment}: usage cost is not exactly zero`);
  }
  const allowed = valuesFor(judgment);
  if (!Array.isArray(json.questions) || json.questions.length !== allowed.length) {
    throw new OpenRouterError(`openrouter ${judgment}: question coverage does not match the allowed values`);
  }
  const scored: { value: string; probability: number }[] = [];
  const seen = new Set<string>();
  for (const entry of json.questions as unknown[]) {
    if (!isRecord(entry) || typeof entry.value !== 'string' || !allowed.includes(entry.value as never) || seen.has(entry.value)) {
      throw new OpenRouterError(`openrouter ${judgment}: unexpected question value`);
    }
    seen.add(entry.value);
    if (typeof entry.probability !== 'number' || !Number.isFinite(entry.probability) || entry.probability < 0 || entry.probability > 1) {
      throw new OpenRouterError(`openrouter ${judgment}: probability for ${entry.value} is missing, non-finite, or out of bounds`);
    }
    scored.push({ value: entry.value, probability: entry.probability });
  }
  if (seen.size !== allowed.length) throw new OpenRouterError(`openrouter ${judgment}: question coverage does not match the allowed values`);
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
 * canonical response model. The provider slug is truncated so the whole
 * string stays within the replay normalization bound of 64 characters.
 * Question or rule changes must bump the rule version so old records are
 * never silently deduped against new behavior.
 */
export function buildOpenRouterVersion(provider: string, canonicalModel: string): string {
  const providerSlug = slug(provider).slice(0, 14).replace(/[._-]+$/, '') || 'provider';
  const modelSlug = slug(canonicalModel).replace(/[._-]+$/, '');
  return `${OPENROUTER_ADAPTER_PROTOCOL_VERSION}.${OPENROUTER_RULE_VERSION}.${providerSlug}.${modelSlug}`;
}
