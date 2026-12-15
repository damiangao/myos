/**
 * Offline trial budget guard (MYOS real-trial cost control, local verification only).
 *
 * Role: a preloadable Node `fetch` guard for trial runs. It is NOT a product
 * component and it does not make real upstream calls safe. Non-local hosts
 * are always denied, for these reasons:
 * - default deny: missing/invalid pricing, or pricing with unknown extra
 *   cost fields, denies every request before anything is sent.
 * - cross-process persistent budget: a JSON ledger file guarded by a
 *   directory lock. Each request atomically pre-charges its worst-case
 *   estimate before sending; the charge is never refunded, not even when
 *   the request fails or times out.
 * - whole-trial caps (defaults): 6 requests including retries and
 *   delegates, USD 1.00 cumulative, 120s task wall clock, 1000 cumulative
 *   output tokens, 32KiB per-request input body bound.
 * - input tokens are bounded by the body byte count (one token per byte is
 *   a verifiable upper bound: every token encodes at least one byte). The
 *   old bytes/4 heuristic could under-count and is not used.
 * - output is reserved in flight: the ledger's reservedOutputTokens is
 *   charged atomically before sending, and the actual outbound JSON body
 *   is forced to carry max_tokens or max_completion_tokens capped at this
 *   request's fair slice of the cumulative cap. The six fair slices sum to
 *   exactly 1000, so six requests can never reserve or emit more than 1000
 *   output tokens in total, even if reported usage is unknown or lying.
 * - a request body that is not a JSON object, or whose existing output
 *   cap is not a positive integer, cannot be verified and is denied.
 * - usage is parsed from real SDK responses, including SSE streams: the
 *   response body is passed through byte-for-byte while usage chunks are
 *   observed, so the stream is never dropped or buffered to the end.
 *   A response whose usage cannot be confirmed increments
 *   unknownOutputResponses; it is never reported as zero actual output.
 * - the task deadline is persisted in the ledger when the guard is
 *   installed, so a restarted process on the same ledger cannot reset the
 *   120s window. The timeout timer runs until the response body has been
 *   fully consumed, not just until the headers arrive, so a slow body
 *   after the headers is aborted too.
 * - redirects are rejected: `redirect: 'error'` is forced, and a 3xx
 *   response status is rejected as well.
 * - only a local fake upstream (localhost) is allowed, so real requests
 *   stay disabled even when pricing is provided. The opt-in
 *   `allowedHosts` option replaces that allowlist, so the default stays
 *   loopback-only; `reserveInputTokens` / `minChargeMicroUsd` are opt-in
 *   pre-charge floors (full-context reserve), defaulting to byte-only.
 *
 * Preload usage (trial startup only):
 *   MYOS_TRIAL_GUARD=1 MYOS_TRIAL_BUDGET_FILE=/tmp/trial-budget.json \
 *   MYOS_TRIAL_PRICING_JSON='{"inputUsdPerMillionTokens":1,"outputUsdPerMillionTokens":2}' \
 *   node --import ./scripts/trial-budget-guard.mjs <trial-entry>
 * Without MYOS_TRIAL_GUARD=1, importing this module installs nothing.
 * Limit overrides in install options exist for offline tests only; the
 * preload path always uses the defaults above.
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TRIAL_BUDGET_LIMITS = Object.freeze({
  maxRequests: 6,
  maxCostMicroUsd: 1_000_000,
  taskMs: 120_000,
  maxOutputTokens: 1000,
  maxInputBytesPerRequest: 32_768,
});

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const PRICING_KEYS = new Set(['inputUsdPerMillionTokens', 'outputUsdPerMillionTokens', 'currency']);
const OUTPUT_CAP_KEYS = ['max_tokens', 'max_completion_tokens'];

export class TrialBudgetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TrialBudgetError';
    this.code = code;
  }
}

/**
 * Parse verified pricing. Returns null (deny everything) when the pricing is
 * missing, malformed, non-positive, or carries unknown extra cost fields.
 */
export function parseTrialPricing(value) {
  let v = value;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  for (const key of Object.keys(v)) {
    if (!PRICING_KEYS.has(key)) return null;
  }
  if ('currency' in v && v.currency !== 'USD') return null;
  const input = v.inputUsdPerMillionTokens;
  const output = v.outputUsdPerMillionTokens;
  if (!Number.isFinite(input) || !Number.isFinite(output) || input <= 0 || output <= 0) return null;
  return { inputUsdPerMillionTokens: input, outputUsdPerMillionTokens: output };
}

function emptyLedger() {
  return {
    version: 1,
    count: 0,
    chargedMicroUsd: 0,
    reservedOutputTokens: 0,
    actualOutputTokens: 0,
    unknownOutputResponses: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    deadlineMs: null,
  };
}

/**
 * Read the shared ledger. A missing file means a fresh trial (zeros) for
 * plain reads; `requireExisting` (used inside the pre-charge lock after
 * install-time initialization) rejects a missing file instead, so an
 * initialized ledger that vanished mid-run is never silently recreated.
 * A corrupt file is a hard error so a damaged budget can never reset to zero.
 */
export function readTrialBudgetLedger(ledgerPath, requireExisting = false) {
  let text;
  try {
    text = readFileSync(ledgerPath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      if (requireExisting) {
        throw new TrialBudgetError('budget-ledger-missing', 'trial budget ledger was initialized but is now missing; refusing to recreate it');
      }
      return emptyLedger();
    }
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TrialBudgetError('budget-ledger-corrupt', 'trial budget ledger is corrupt; refusing to continue');
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
    throw new TrialBudgetError('budget-ledger-corrupt', 'trial budget ledger has an unknown shape; refusing to continue');
  }
  return { ...emptyLedger(), ...parsed };
}

function writeTrialBudgetLedger(ledgerPath, ledger) {
  ledger.updatedAtMs = Date.now();
  const tmpPath = `${ledgerPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(ledger));
  renameSync(tmpPath, ledgerPath);
}

/**
 * Create the ledger file on first install so the shared deadline survives a
 * restart even when no request was ever sent. `wx` makes creation atomic:
 * the first process to install wins, later processes keep its deadline.
 */
function ensureTrialBudgetLedger(ledgerPath, startedAtMs, deadlineMs) {
  const ledger = { ...emptyLedger(), createdAtMs: startedAtMs, updatedAtMs: startedAtMs, deadlineMs };
  try {
    const fd = openSync(ledgerPath, 'wx');
    try {
      writeSync(fd, JSON.stringify(ledger));
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (!e || e.code !== 'EEXIST') throw e;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Cross-process mutual exclusion around the ledger via a lock directory. */
async function withLedgerLock(ledgerPath, fn) {
  const lockDir = `${ledgerPath}.lock`;
  const deadlineMs = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 10_000) {
          rmSync(lockDir, { recursive: true, force: true });
        }
      } catch { /* lock vanished meanwhile; retry */ }
      if (Date.now() > deadlineMs) {
        throw new TrialBudgetError('budget-lock-timeout', 'trial budget ledger lock timed out');
      }
      await sleep(10);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * Byte length of a request body, or null when it cannot be measured
 * (streams, FormData, Blob, ...). Unknown sizes are denied, never guessed.
 */
function inputBytesOf(body) {
  if (body == null) return 0;
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return Buffer.byteLength(body.toString());
  }
  if (typeof body === 'object' && (Array.isArray(body) || body.constructor === Object || body.constructor === undefined)) {
    try {
      return Buffer.byteLength(JSON.stringify(body) ?? '');
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Worst-case estimate in micro-USD: input tokens are bounded by the byte
 * count (one token per byte, a verifiable upper bound), and the output
 * allowance is this request's fair slice of the cumulative output cap, so
 * the estimate never under-charges a request. An opt-in
 * `reserveInputTokens` floor (e.g. a full context window) can raise the
 * input side above the byte count, and `minChargeMicroUsd` floors the
 * whole estimate; both default to off.
 * (micro-USD = tokens * USD-per-million-tokens, the 1e6 factors cancel.)
 */
function estimateMicroUsd(pricing, inputBytes, outputAllowance, reserveInputTokens = 0, minChargeMicroUsd = 0) {
  const inputTokens = Math.max(inputBytes, reserveInputTokens);
  return Math.max(minChargeMicroUsd, Math.max(0, Math.ceil(
    inputTokens * pricing.inputUsdPerMillionTokens + outputAllowance * pricing.outputUsdPerMillionTokens,
  )));
}

/**
 * This request's fair slice of the cumulative output cap. The slices for
 * request indexes 0..maxRequests-1 sum to exactly maxOutputTokens, and the
 * slices are also clamped by whatever reserved and actual budget remains,
 * so the reserved total can never exceed the cumulative cap.
 */
function outputAllowanceFor(ledger, limits, parsedBody) {
  const remainingReserved = limits.maxOutputTokens - ledger.reservedOutputTokens;
  const remainingActual = limits.maxOutputTokens - ledger.actualOutputTokens;
  const base = Math.floor(limits.maxOutputTokens / limits.maxRequests);
  const remainder = limits.maxOutputTokens % limits.maxRequests;
  const fairSlice = base + (ledger.count < remainder ? 1 : 0);
  // A smaller cap already present on the request is the amount that can
  // actually be emitted, so only that much needs reserving.
  let requestedCap = Infinity;
  for (const key of OUTPUT_CAP_KEYS) {
    const value = parsedBody?.[key];
    if (Number.isInteger(value) && value > 0) requestedCap = Math.min(requestedCap, value);
  }
  return Math.min(fairSlice, remainingReserved, remainingActual, requestedCap);
}

/**
 * Parse a request body as a JSON object, or return null when it cannot be
 * verified as one. Only a verifiable JSON object can carry the forced
 * outbound output cap, so anything else must be denied.
 */
function parseJsonObjectBody(body) {
  let text;
  if (typeof body === 'string') {
    text = body;
  } else if (body instanceof Uint8Array) {
    text = new TextDecoder().decode(body);
  } else if (body instanceof ArrayBuffer) {
    text = new TextDecoder().decode(new Uint8Array(body));
  } else if (body && typeof body === 'object' && !Array.isArray(body)
    && (body.constructor === Object || body.constructor === undefined)) {
    try {
      text = JSON.stringify(body) ?? '';
    } catch {
      return null;
    }
  } else {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/**
 * Force the outbound output cap: an existing max_tokens or
 * max_completion_tokens is clamped down to the allowance, a missing one is
 * injected as max_tokens, and a non-integer or non-positive existing cap
 * cannot be verified so the request is denied.
 */
function applyOutputCap(parsed, allowance) {
  const out = { ...parsed };
  // n multiplies completions, so n != 1 could emit n times the reserved slice.
  if ('n' in out && out.n !== 1) {
    throw new TrialBudgetError('invalid-n', 'trial budget guard: n must be 1 so the output cap cannot be multiplied');
  }
  let hasCap = false;
  for (const key of OUTPUT_CAP_KEYS) {
    if (!(key in out)) continue;
    hasCap = true;
    const value = out[key];
    if (!Number.isInteger(value) || value <= 0) {
      throw new TrialBudgetError('invalid-max-tokens', `trial budget guard: ${key} must be a positive integer so the output cap can be verified`);
    }
    out[key] = Math.min(value, allowance);
  }
  if (!hasCap) out.max_tokens = allowance;
  return out;
}

/** Output tokens reported by one usage object, or null when absent. */
function usageTokensFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const value = usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function usageTokensFromJsonValue(value) {
  return usageTokensFromUsage(value?.usage);
}

/** Last usage seen on one SSE `data:` payload line, or null. */
function usageTokensFromSseLine(line, current) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return current;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === '[DONE]') return current;
  try {
    const tokens = usageTokensFromJsonValue(JSON.parse(payload));
    return tokens ?? current;
  } catch {
    return current;
  }
}

/**
 * Usage from a complete response text: either a single JSON body or an SSE
 * stream of `data:` lines (the final usage chunk wins). Returns null when
 * no usage was reported, so unknown usage is never treated as zero.
 */
function usageTokensFromText(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      return usageTokensFromJsonValue(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  let tokens = null;
  for (const line of trimmed.split('\n')) {
    tokens = usageTokensFromSseLine(line, tokens);
  }
  return tokens;
}

/**
 * Incremental SSE usage tracker for a streamed body: chunks are observed
 * as they pass through, lines split across chunks are reassembled, and the
 * last reported usage wins.
 */
function createSseUsageTracker() {
  const decoder = new TextDecoder();
  let buffer = '';
  let tokens = null;
  const consume = (line) => {
    tokens = usageTokensFromSseLine(line, tokens);
  };
  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        consume(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    },
    flush() {
      buffer += decoder.decode();
      if (buffer) {
        consume(buffer);
        buffer = '';
      }
    },
    tokens: () => tokens,
  };
}

/**
 * The shared deadline for this trial: the persisted ledger deadline wins
 * over a restarted process's fresh window, and a ledger without a deadline
 * derives one from its creation time. The instance deadline only ever
 * shortens the window, never extends it.
 */
function ledgerDeadlineMs(ledger, instanceDeadlineMs, taskMs) {
  if (Number.isFinite(ledger.deadlineMs)) return Math.min(instanceDeadlineMs, ledger.deadlineMs);
  if (Number.isFinite(ledger.createdAtMs)) return Math.min(instanceDeadlineMs, ledger.createdAtMs + taskMs);
  return instanceDeadlineMs;
}

/**
 * Install the guard as globalThis.fetch. Options:
 * - ledgerPath: shared budget file (default: env or a tmp path).
 * - pricing: verified pricing object or JSON string (default: env).
 * - fetch: underlying implementation (default: the current global fetch).
 * - limits: partial overrides, offline tests only.
 * - allowedHosts: opt-in hostname allowlist replacing the loopback-only
 *   default (explicit single-upstream trials only).
 * - reserveInputTokens / minChargeMicroUsd: opt-in pre-charge floors.
 * - now: clock override, tests only.
 * Returns { fetch, ledgerPath, readLedger, restore }.
 */
export function installTrialBudgetGuard(options = {}) {
  const limits = { ...TRIAL_BUDGET_LIMITS, ...(options.limits ?? {}) };
  const pricing = options.pricing !== undefined
    ? parseTrialPricing(options.pricing)
    : parseTrialPricing(process.env.MYOS_TRIAL_PRICING_JSON);
  const ledgerPath = options.ledgerPath
    ?? process.env.MYOS_TRIAL_BUDGET_FILE
    ?? join(tmpdir(), 'myos-trial-budget.json');
  const underlying = options.fetch ?? globalThis.fetch;
  const allowedHosts = options.allowedHosts
    ? new Set([...options.allowedHosts].map((h) => String(h).toLowerCase()))
    : LOCAL_HOSTS;
  const reserveInputTokens = Number.isFinite(options.reserveInputTokens) && options.reserveInputTokens > 0
    ? Math.floor(options.reserveInputTokens)
    : 0;
  const minChargeMicroUsd = Number.isFinite(options.minChargeMicroUsd) && options.minChargeMicroUsd > 0
    ? Math.ceil(options.minChargeMicroUsd)
    : 0;
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  const instanceDeadlineMs = startedAtMs + limits.taskMs;
  try {
    ensureTrialBudgetLedger(ledgerPath, startedAtMs, instanceDeadlineMs);
  } catch { /* a missing/corrupt ledger surfaces as an error on first use */ }

  /** Record confirmed actual output, or count the response as unknown. */
  async function recordActualOutput(tokens) {
    try {
      await withLedgerLock(ledgerPath, () => {
        const ledger = readTrialBudgetLedger(ledgerPath, true);
        if (tokens == null) {
          ledger.unknownOutputResponses = (ledger.unknownOutputResponses ?? 0) + 1;
        } else {
          ledger.actualOutputTokens += tokens;
        }
        writeTrialBudgetLedger(ledgerPath, ledger);
      });
    } catch { /* best effort; the reserved cap already covers this */ }
  }

  async function guardedFetch(input, init = {}) {
    const urlText = typeof input === 'string' ? input
      : input instanceof URL ? input.href
      : input?.url;
    if (!urlText) {
      throw new TrialBudgetError('unsupported-request', 'trial budget guard only supports string/URL requests');
    }
    let url;
    try {
      url = new URL(urlText);
    } catch {
      throw new TrialBudgetError('invalid-url', `trial budget guard: invalid URL ${String(urlText).slice(0, 80)}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new TrialBudgetError('unsupported-protocol', 'trial budget guard only allows http/https');
    }
    if (!allowedHosts.has(url.hostname.toLowerCase())) {
      throw new TrialBudgetError('non-local-upstream', `trial budget guard denies upstream ${url.hostname}; only the allowed hosts may be used`);
    }
    if (!pricing) {
      throw new TrialBudgetError('unverified-pricing', 'trial budget guard: pricing is missing or unverified; request denied');
    }
    if (now() >= instanceDeadlineMs) {
      throw new TrialBudgetError('trial-deadline-exceeded', 'trial budget guard: 120s task window is over');
    }
    let body = init?.body;
    if (input instanceof Request) {
      if (input.body != null) {
        throw new TrialBudgetError('unknown-input-size', 'trial budget guard: streamed request bodies are denied');
      }
      body = undefined;
    }
    const parsedBody = parseJsonObjectBody(body);
    if (parsedBody == null) {
      throw new TrialBudgetError('output-limit-unverifiable', 'trial budget guard: request body must be a JSON object so the outbound output cap can be verified');
    }
    const inputBytes = inputBytesOf(body);
    if (inputBytes == null) {
      throw new TrialBudgetError('unknown-input-size', 'trial budget guard: request body size cannot be verified');
    }
    if (inputBytes > limits.maxInputBytesPerRequest) {
      throw new TrialBudgetError('input-over-bound', `trial budget guard: body ${inputBytes} bytes exceeds the ${limits.maxInputBytesPerRequest} bytes input bound`);
    }
    if (instanceDeadlineMs - now() <= 0) {
      throw new TrialBudgetError('trial-deadline-exceeded', 'trial budget guard: 120s task window is over');
    }

    // Atomic pre-charge under the cross-process lock. Never refunded: the
    // reservation below is kept even if the request then fails or times out.
    let outboundBody;
    let effectiveDeadlineMs = instanceDeadlineMs;
    await withLedgerLock(ledgerPath, () => {
      const ledger = readTrialBudgetLedger(ledgerPath, true);
      if (ledger.count >= limits.maxRequests) {
        throw new TrialBudgetError('request-limit', `trial budget guard: request ${ledger.count + 1} exceeds the ${limits.maxRequests} request cap`);
      }
      effectiveDeadlineMs = ledgerDeadlineMs(ledger, instanceDeadlineMs, limits.taskMs);
      if (now() >= effectiveDeadlineMs) {
        throw new TrialBudgetError('trial-deadline-exceeded', 'trial budget guard: 120s task window is over');
      }
      const outputAllowance = outputAllowanceFor(ledger, limits, parsedBody);
      if (outputAllowance <= 0) {
        throw new TrialBudgetError('output-limit', 'trial budget guard: cumulative output token cap reached');
      }
      // The outbound body actually sent carries the capped max_tokens or
      // max_completion_tokens for this request's fair slice, so the
      // upstream cannot emit more than the reserved slice.
      outboundBody = JSON.stringify(applyOutputCap(parsedBody, outputAllowance));
      const outboundBytes = Buffer.byteLength(outboundBody);
      if (outboundBytes > limits.maxInputBytesPerRequest) {
        throw new TrialBudgetError('input-over-bound', `trial budget guard: body ${outboundBytes} bytes exceeds the ${limits.maxInputBytesPerRequest} bytes input bound`);
      }
      const estimate = estimateMicroUsd(pricing, outboundBytes, outputAllowance, reserveInputTokens, minChargeMicroUsd);
      if (ledger.chargedMicroUsd + estimate > limits.maxCostMicroUsd) {
        throw new TrialBudgetError('cost-limit', 'trial budget guard: pre-charge would exceed the USD 1.00 cumulative cap');
      }
      ledger.count += 1;
      ledger.chargedMicroUsd += estimate;
      ledger.reservedOutputTokens += outputAllowance;
      ledger.deadlineMs = effectiveDeadlineMs;
      writeTrialBudgetLedger(ledgerPath, ledger);
    });

    // The ledger write above may itself have crossed the deadline (lock
    // wait / slow disk): re-check before anything is sent. The pre-charge
    // is already persisted and kept; an expired request is never sent.
    // Sample the clock once for both this check and the timeout delay: a
    // second sample could report an expired deadline (delay 0) yet the
    // request would still be sent before the zero-delay timer fires.
    const nowMs = now();
    if (nowMs >= effectiveDeadlineMs) {
      throw new TrialBudgetError('trial-deadline-exceeded', 'trial budget guard: 120s task window is over');
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new TrialBudgetError('trial-timeout', 'trial budget guard: task timeout')),
      effectiveDeadlineMs - nowMs,
    );
    const callerSignal = init?.signal;
    const onCallerAbort = () => controller.abort(callerSignal.reason);
    callerSignal?.addEventListener?.('abort', onCallerAbort, { once: true });
    const detachCaller = () => callerSignal?.removeEventListener?.('abort', onCallerAbort);
    let response;
    try {
      response = await underlying(input, { ...init, body: outboundBody, redirect: 'error', signal: controller.signal });
    } catch (e) {
      clearTimeout(timer);
      detachCaller();
      if (controller.signal.aborted && controller.signal.reason instanceof TrialBudgetError) {
        throw controller.signal.reason;
      }
      throw e; // network failure: the pre-charge above is still kept
    }
    if (response.status >= 300 && response.status < 400) {
      clearTimeout(timer);
      detachCaller();
      try { await response.body?.cancel?.(); } catch { /* nothing to cancel */ }
      throw new TrialBudgetError('redirect-rejected', 'trial budget guard: redirects are rejected');
    }
    if (!response.body || response.status === 204 || response.status === 205) {
      clearTimeout(timer);
      detachCaller();
      await recordActualOutput(null); // no body to confirm usage from
      return response;
    }
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!contentType.includes('text/event-stream') && typeof response.clone === 'function') {
      // Non-streaming body: read the clone (the caller still gets the
      // untouched original) while the timeout timer is still running, so a
      // slow body after the headers is aborted and usage is recorded
      // before the response is returned.
      let text = null;
      let bodyError = null;
      try {
        text = await response.clone().text();
      } catch (e) {
        bodyError = e;
      }
      clearTimeout(timer);
      detachCaller();
      if (bodyError) {
        await recordActualOutput(null);
        if (controller.signal.aborted && controller.signal.reason instanceof TrialBudgetError) {
          throw controller.signal.reason;
        }
        return response;
      }
      await recordActualOutput(usageTokensFromText(text));
      return response;
    }
    // Streaming (SSE) body: pass every chunk through unchanged while
    // observing usage, and keep the timeout timer running until the stream
    // ends, is cancelled, or errors.
    const reader = response.body.getReader();
    const tracker = createSseUsageTracker();
    let recorded = false;
    let streamControllerRef = null;
    let streamSettled = false;
    let pullInFlight = false;
    const onAbort = () => {
      const reason = controller.signal.reason;
      reader.cancel(reason).catch(() => { /* stream already done */ });
      // No pull in flight (body never / no longer consumed): record the
      // unknown usage now, at timeout, and error the stream so a later
      // read rejects instead of ending cleanly or never recording.
      // With a pull in flight, its catch below records and errors instead.
      if (!pullInFlight && streamControllerRef && !streamSettled) {
        streamSettled = true;
        void finishRecord();
        try { streamControllerRef.error(reason); } catch { /* stream already settled */ }
      }
    };
    controller.signal.addEventListener?.('abort', onAbort, { once: true });
    const finishRecord = async () => {
      if (recorded) return;
      recorded = true;
      clearTimeout(timer);
      detachCaller();
      controller.signal.removeEventListener?.('abort', onAbort);
      await recordActualOutput(tracker.tokens());
    };
    const streamedBody = new ReadableStream({
      start(streamController) {
        streamControllerRef = streamController;
      },
      async pull(streamController) {
        if (streamSettled) return;
        pullInFlight = true;
        try {
          const { value, done } = await reader.read();
          pullInFlight = false;
          if (streamSettled) return;
          // A timeout cancels the reader; for some stream bodies that
          // resolves a pending read as done instead of rejecting it, so
          // an aborted read must error the stream here rather than close
          // it cleanly as if the upstream had finished in time.
          if (controller.signal.aborted && controller.signal.reason instanceof TrialBudgetError) {
            streamSettled = true;
            try { tracker.flush(); } catch { /* nothing left to parse */ }
            await finishRecord();
            try { streamController.error(controller.signal.reason); } catch { /* stream already settled */ }
            return;
          }
          if (done) {
            streamSettled = true;
            tracker.flush();
            await finishRecord();
            try { streamController.close(); } catch { /* stream already settled */ }
            return;
          }
          if (value) {
            tracker.push(value);
            try { streamController.enqueue(value); } catch { /* stream already settled */ }
          }
        } catch (e) {
          pullInFlight = false;
          if (streamSettled) { await finishRecord(); return; }
          streamSettled = true;
          try { tracker.flush(); } catch { /* keep the original stream error */ }
          await finishRecord();
          const reason = controller.signal.aborted && controller.signal.reason instanceof TrialBudgetError
            ? controller.signal.reason
            : e;
          try { streamController.error(reason); } catch { /* stream already settled */ }
        }
      },
      async cancel(reason) {
        clearTimeout(timer);
        detachCaller();
        controller.signal.removeEventListener?.('abort', onAbort);
        if (!recorded) {
          try { tracker.flush(); } catch { /* nothing left to parse */ }
          await finishRecord();
        }
        try { await reader.cancel(reason); } catch { /* source already done */ }
      },
    });
    try {
      return new Response(streamedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
      });
    } catch {
      try { reader.releaseLock(); } catch { /* body stays with the caller */ }
      clearTimeout(timer);
      detachCaller();
      controller.signal.removeEventListener?.('abort', onAbort);
      return response;
    }
  }
  guardedFetch.__trialBudgetGuard = true;

  const originalFetch = globalThis.fetch;
  if (originalFetch?.__trialBudgetGuard !== true) {
    globalThis.fetch = guardedFetch;
  }
  let restored = false;
  return {
    fetch: guardedFetch,
    ledgerPath,
    readLedger: () => readTrialBudgetLedger(ledgerPath),
    restore() {
      if (restored) return;
      restored = true;
      if (globalThis.fetch === guardedFetch) globalThis.fetch = originalFetch;
    },
  };
}

// Preload entry: when started with --import and MYOS_TRIAL_GUARD=1, install
// immediately on the trial process. Plain imports (tests, tooling) install
// nothing unless they call installTrialBudgetGuard explicitly.
if (process.env.MYOS_TRIAL_GUARD === '1' && globalThis.fetch?.__trialBudgetGuard !== true) {
  installTrialBudgetGuard({});
}
