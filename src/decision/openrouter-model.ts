/**
 * OpenRouter free-model DecisionModel adapter (explicit opt-in only).
 *
 * The default and fake paths never reach this module. Only an explicit
 * `openrouter:<allowed-model>` selection reads the credential once (from
 * ~/.pi/agent/auth.json, `openrouter.key`) into memory, runs two precheck
 * GETs (key/quota, then endpoints/pricing/provider), pins the provider
 * and canonical model, and only then serves judgments serially.
 *
 * Every HTTP attempt is counted before it is sent against one budget:
 * the inference-attempt cap (default 20, hard 100) plus three headroom
 * requests for the two prechecks and one optional postcheck. Inferences
 * are spaced at least 3.2s apart, never retried, and any non-2xx,
 * network, unreadable, mismatched, or nonzero-cost response locks the
 * adapter so later calls make zero fetches. Errors only carry static
 * labels and HTTP statuses: never the credential, headers, or body.
 * Precheck and postcheck GETs carry no deadline of their own;
 * `--timeout-ms` only bounds the replay-driven inference calls.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  OPENROUTER_API_BASE,
  OPENROUTER_DEFAULT_MAX_REQUESTS,
  OPENROUTER_HTTP_OVERHEAD,
  OPENROUTER_MIN_SPACING_MS,
  OPENROUTER_QUOTA_MARGIN,
  OpenRouterError,
  assertAllowedOpenRouterModel,
  validateOpenRouterMaxRequests,
  openRouterEndpointsPath,
  buildOpenRouterRequest,
  parseOpenRouterQuota,
  parseOpenRouterEndpoints,
  parseOpenRouterInference,
  buildOpenRouterVersion,
} from './openrouter-protocol.ts';
import type { DecideInput, DecideOutput, DecisionModel } from './model.ts';

export const OPENROUTER_KEY_URL = `${OPENROUTER_API_BASE}/api/v1/key`;
export const OPENROUTER_INFERENCE_URL = `${OPENROUTER_API_BASE}/api/v1/chat/completions`;
export const OPENROUTER_MODEL_NAME = 'openrouter-decision';

export function openRouterEndpointsUrl(modelId: string): string {
  return `${OPENROUTER_API_BASE}${openRouterEndpointsPath(modelId)}`;
}

export interface OpenRouterFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: string;
}

export interface OpenRouterFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/** Structural fetch subset; production defaults to the global fetch, tests inject a fake. */
export type OpenRouterFetch = (url: string, init?: OpenRouterFetchInit) => Promise<OpenRouterFetchResponse>;

const defaultFetch: OpenRouterFetch = (url, init) => fetch(url, init as RequestInit);

/**
 * One HTTP budget per adapter session: inference attempts (including
 * failures) capped at maxRequests, total attempts capped at
 * maxRequests + 3 (two prechecks + one optional postcheck). Attempts are
 * reserved before sending; once either cap is reached nothing is sent.
 */
export class OpenRouterHttpBudget {
  readonly maxRequests: number;
  readonly maxTotalHttp: number;
  httpUsed = 0;
  inferenceUsed = 0;

  constructor(maxRequests: number) {
    this.maxRequests = validateOpenRouterMaxRequests(maxRequests);
    this.maxTotalHttp = maxRequests + OPENROUTER_HTTP_OVERHEAD;
  }

  reserveHttp(): boolean {
    if (this.httpUsed >= this.maxTotalHttp) return false;
    this.httpUsed += 1;
    return true;
  }

  reserveInference(): boolean {
    if (this.inferenceUsed >= this.maxRequests || this.httpUsed >= this.maxTotalHttp) return false;
    this.inferenceUsed += 1;
    this.httpUsed += 1;
    return true;
  }
}

export function defaultOpenRouterAuthPath(): string {
  return join(homedir(), '.pi', 'agent', 'auth.json');
}

/** Read the credential from the injected auth file text; the file content never appears in errors. */
export function readOpenRouterKeyFromText(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpenRouterError('openrouter credential invalid: auth file is not valid JSON');
  }
  const root: Record<string, unknown> = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  const section: Record<string, unknown> = typeof root.openrouter === 'object' && root.openrouter !== null && !Array.isArray(root.openrouter) ? (root.openrouter as Record<string, unknown>) : {};
  if (typeof section.key !== 'string' || !section.key) {
    throw new OpenRouterError('openrouter credential missing: auth file has no openrouter key');
  }
  return section.key;
}

export function readOpenRouterKeyFromFile(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new OpenRouterError('openrouter credential missing: auth file cannot be read');
  }
  return readOpenRouterKeyFromText(text);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function abortError(): Error {
  return new Error('openrouter request aborted');
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Settle the fetch promise against the caller's signal so any fetch implementation respects cancellation. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface OpenRouterModelOptions {
  modelId: string;
  maxRequests?: number;
  fetchImpl?: OpenRouterFetch;
  readKey?: () => string;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface OpenRouterDecisionModel extends DecisionModel {
  /** One optional quota re-check; counted against the budget, single-use, refused while locked. */
  postcheck(): Promise<number>;
}

export async function createOpenRouterDecisionModel(options: OpenRouterModelOptions): Promise<OpenRouterDecisionModel> {
  // Validation precedes any credential read or network: the model id and cap
  // are checked first so a typo never touches the credential or the wire.
  const modelId = assertAllowedOpenRouterModel(options.modelId);
  const maxRequests = validateOpenRouterMaxRequests(options.maxRequests ?? OPENROUTER_DEFAULT_MAX_REQUESTS);
  const readKey = options.readKey ?? (() => readOpenRouterKeyFromFile(defaultOpenRouterAuthPath()));
  const key = readKey();
  if (typeof key !== 'string' || !key) {
    throw new OpenRouterError('openrouter credential missing: no API key read into memory');
  }
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const budget = new OpenRouterHttpBudget(maxRequests);
  const authHeaders = { Authorization: `Bearer ${key}` };

  const fetchData = async (url: string, label: string): Promise<unknown> => {
    if (!budget.reserveHttp()) throw new OpenRouterError('openrouter request budget exhausted');
    let response: OpenRouterFetchResponse;
    try {
      response = await fetchImpl(url, { method: 'GET', headers: { ...authHeaders }, redirect: 'manual' });
    } catch {
      throw new OpenRouterError(`openrouter ${label}: network failure`);
    }
    if (!response.ok) throw new OpenRouterError(`openrouter ${label}: http ${response.status}`);
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new OpenRouterError(`openrouter ${label}: response is not readable JSON`);
    }
    return isRecord(json) && isRecord(json.data) ? json.data : undefined;
  };

  // Precheck 1: authentication and the free-quota floor. Insufficient or
  // untrusted quota fails here with zero inference requests.
  const remaining = parseOpenRouterQuota(await fetchData(OPENROUTER_KEY_URL, 'key precheck'));
  if (remaining === null) throw new OpenRouterError('openrouter key precheck: untrusted quota payload');
  if (remaining < budget.maxTotalHttp + OPENROUTER_QUOTA_MARGIN) {
    throw new OpenRouterError('openrouter key precheck: free quota is below the required floor');
  }
  // Precheck 2: the model is allowed, has exactly one endpoint, its provider
  // can be pinned, and all public fees are an explicable zero.
  const pinned = parseOpenRouterEndpoints(await fetchData(openRouterEndpointsUrl(modelId), 'endpoints precheck'));

  let locked: string | null = null;
  let lastInferenceStart: number | null = null;
  let postcheckDone = false;
  const lock = (kind: string): never => {
    locked = kind;
    throw new OpenRouterError(`openrouter adapter locked after ${kind}`);
  };

  const model: OpenRouterDecisionModel = {
    name: OPENROUTER_MODEL_NAME,
    version: buildOpenRouterVersion(pinned.provider, pinned.model),
    async decide(input: DecideInput): Promise<DecideOutput> {
      if (locked) throw new OpenRouterError(`openrouter adapter locked after ${locked}`);
      const summary = input.judgment === 'progress-stagnation' ? input.window : input.turn;
      if (!summary) throw new OpenRouterError(`openrouter ${input.judgment}: missing summary`);
      const signal = input.signal;
      // Lock synchronously on abort so a caller that has already moved to the
      // next judgment (e.g. after a replay timeout) can never send another
      // inference while this one is still settling.
      const onAbort = () => {
        locked = 'aborted';
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (lastInferenceStart !== null) {
          const wait = OPENROUTER_MIN_SPACING_MS - (now() - lastInferenceStart);
          if (wait > 0) {
            try {
              await sleep(wait, signal);
            } catch {
              locked = 'aborted';
              throw new OpenRouterError('openrouter adapter locked after aborted');
            }
          }
        }
        if (locked) throw new OpenRouterError(`openrouter adapter locked after ${locked}`);
        if (signal.aborted) {
          locked = 'aborted';
          throw new OpenRouterError('openrouter adapter locked after aborted');
        }
        if (!budget.reserveInference()) throw new OpenRouterError('openrouter request budget exhausted');
        lastInferenceStart = now();
        const request = buildOpenRouterRequest(modelId, input.judgment, summary);
        let response: OpenRouterFetchResponse;
        try {
          response = await withAbort(
            fetchImpl(OPENROUTER_INFERENCE_URL, {
              method: 'POST',
              headers: { ...authHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify(request),
              signal,
              redirect: 'manual',
            }),
            signal,
          );
        } catch {
          locked = 'network-failure';
          throw new OpenRouterError(`openrouter ${input.judgment}: network failure`);
        }
        if (!response.ok) lock(`http-${response.status}`);
        let json: unknown;
        try {
          json = await withAbort(response.json(), signal);
        } catch {
          locked = 'invalid-response';
          throw new OpenRouterError(`openrouter ${input.judgment}: response is not readable JSON`);
        }
        try {
          return parseOpenRouterInference(json, input.judgment, pinned.model, pinned.provider);
        } catch (e) {
          locked = 'invalid-response';
          throw e instanceof OpenRouterError ? e : new OpenRouterError(`openrouter ${input.judgment}: invalid response`);
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
    async postcheck(): Promise<number> {
      if (locked) throw new OpenRouterError(`openrouter adapter locked after ${locked}`);
      if (postcheckDone) throw new OpenRouterError('openrouter postcheck already done');
      postcheckDone = true;
      try {
        const quota = parseOpenRouterQuota(await fetchData(OPENROUTER_KEY_URL, 'postcheck'));
        if (quota === null) throw new OpenRouterError('openrouter postcheck: untrusted quota payload');
        return quota;
      } catch (e) {
        locked = 'postcheck-failure';
        throw e instanceof OpenRouterError ? e : new OpenRouterError('openrouter postcheck: network failure');
      }
    },
  };
  return model;
}
