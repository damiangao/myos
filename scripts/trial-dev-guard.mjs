/**
 * Development-trial budget guard (loop 0287, local/offline verification only).
 *
 * Why a separate guard: the strict trial guard (scripts/trial-budget-guard.mjs)
 * was built for one greeting / very short fixed tasks. Its 6-request cap,
 * cumulative 1000-token output slot and never-released reservation truncated a
 * normal reviewer at 6000 output tokens and blocked the parent's 7th request in
 * the 0286 review run. The greeting entry (scripts/trial-ember-once.mjs) and the
 * strict guard stay untouched so their tests and semantics remain intact.
 *
 * Development-mode differences:
 * - Explicit budget: a fresh independent ledger path, verified pricing,
 *   a positive money budget and a positive round budget must all be supplied.
 *   There is no default ledger and no old-account mutation: an existing
 *   version-1 strict ledger is rejected and never rewritten.
 * - Rounds vs HTTP attempts: `roundsBudget` is the task-level budget dimension
 *   (matching MYOS Goal's --rounds; the guard does not pretend a retry or a
 *   delegate HTTP call is a round). `httpRequestCount` counts every HTTP
 *   attempt separately, including retries and delegate requests. HTTP
 *   protection is deliberately lenient: roundsBudget x requestsPerRound plus
 *   parentTailRequests. Error messages and ledger fields name the two
 *   dimensions separately.
 * - Parent wrap-up reserve: the process that creates the ledger is the parent
 *   (owner). A child sharing the same ledger may not consume the tail request
 *   slots or the tail money reserve; only the parent may spend them, so
 *   concurrent children cannot starve the parent's final request. A PID alone
 *   cannot tell an in-process delegate child from its parent, so parent and
 *   child are distinguished by a verifiable identity instead: the guard owns
 *   a private token plus an AsyncLocalStorage store and an active-child
 *   counter, exposed to trusted product code only through a hook installed
 *   on globalThis (Symbol.for('myos.devTrialGuard.childIdentity.v1')). The
 *   delegate runtime wraps every child execution span in that hook; the
 *   guarded fetch honors only the guard's own token/counter, never a
 *   header, env var or plain string. Without a child mark, a same-process
 *   request is the parent; with one, it is a child even when the PID is the
 *   owner's. Marking a request as a child only ever restricts it. The hook
 *   is published together with the guarded fetch that becomes globally
 *   active: a repeated installation that keeps an already active guarded
 *   fetch must not replace its hook, and restore removes only what it
 *   published. A request captures its child identity at entry, and caller
 *   interruption is rechecked before and while waiting for the ledger lock
 *   and again before sending, so a background child cancelled while queued
 *   on the lock never counts, pre-charges, reaches the upstream or takes
 *   the parent tail.
 * - Per-request output cap: each request gets its own ceiling
 *   (maxOutputTokensPerRequest, default 128000 as an example runaway ceiling,
 *   not a task target). Existing smaller max_tokens / max_completion_tokens
 *   values are preserved; missing caps are injected; larger caps are clamped.
 *   There is no cumulative output-token slot and no fair slicing.
 * - Conservative settlement: before sending, the request worst-case cost is
 *   pre-charged atomically under a cross-process lock (input bytes as a
 *   verifiable token bound plus the request's output allowance). Only a
 *   complete, clean 2xx response with complete usage (prompt/input and
 *   completion/output token counts) settles: the pre-charge is replaced by
 *   the actual usage cost and the unused output reservation difference is
 *   released. Missing/incomplete usage, HTTP errors/redirects, timeouts,
 *   aborts, interrupted or prematurely closed streams and any stream error
 *   (an SSE error payload or `event: error`, even after usage and a
 *   completion signal were already seen) retain the full pre-charge and
 *   make no release. Usage whose output exceeds the forced cap is treated
 *   as untrustworthy and retained too.
 * - Concurrency: all pre-charge and settlement mutations run under the shared
 *   ledger lock, so in-process and cross-process parent/child requests cannot
 *   overspend the budget.
 * - Exact money authorization: the money budget is given by exactly one of
 *   budgetUsd / maxCostMicroUsd (both together are rejected as conflicting).
 *   USD amounts are converted to whole micro-USD exactly, never rounded up:
 *   more than 6 decimal places, a non-safe integer result or a non-safe
 *   integer micro amount is rejected instead of being silently enlarged.
 *   Per-request estimates may round up because the rounded estimate is
 *   itself checked against the authorized cap before anything is sent.
 * - Defaults remain loopback-only. This module adds no paid authorization,
 *   reads no credentials and has no default upstream allowlist; a real-trial
 *   runner must pass `allowedHosts` explicitly (as with the existing guard).
 *
 * Preload entry (explicit budget, independent ledger):
 *   MYOS_DEV_TRIAL=1 MYOS_DEV_TRIAL_LEDGER=/tmp/dev-budget.json \
 *   MYOS_DEV_TRIAL_PRICING_JSON='{"inputUsdPerMillionTokens":0.1,"outputUsdPerMillionTokens":0.5}' \
 *   MYOS_DEV_TRIAL_BUDGET_USD=1.00 MYOS_DEV_TRIAL_ROUNDS=3 \
 *   node --import ./scripts/trial-dev-guard.mjs <trial-entry>
 * Without MYOS_DEV_TRIAL=1, importing this module installs nothing. Explicit
 * enable without the required settings fails at startup instead of silently
 * running unguarded.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEV_TRIAL_DEFAULTS = Object.freeze({
  // Example runaway ceiling per request, not a budget target; override explicitly.
  maxOutputTokensPerRequest: 128_000,
  maxInputBytesPerRequest: 600_000,
  taskMs: 30 * 60_000,
  requestsPerRound: 24,
  parentTailRequests: 1,
});

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
/** globalThis key under which an installed guard publishes its child-identity hook. */
const CHILD_IDENTITY_KEY = Symbol.for('myos.devTrialGuard.childIdentity.v1');
const PRICING_KEYS = new Set(['inputUsdPerMillionTokens', 'outputUsdPerMillionTokens', 'currency']);
const OUTPUT_CAP_KEYS = ['max_tokens', 'max_completion_tokens'];
const LIMIT_KEYS = new Set([
  'maxOutputTokensPerRequest',
  'maxInputBytesPerRequest',
  'taskMs',
  'requestsPerRound',
  'parentTailRequests',
  'parentTailMicroUsd',
]);
const CONFIG_KEYS = [
  'budgetMicroUsd',
  'roundsBudget',
  'requestsPerRound',
  'parentTailRequests',
  'parentTailMicroUsd',
  'requestBaseLimit',
  'requestLimit',
  'maxOutputTokensPerRequest',
  'maxInputBytesPerRequest',
  'taskMs',
  'inputUsdPerMillionTokens',
  'outputUsdPerMillionTokens',
];

export class DevTrialBudgetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DevTrialBudgetError';
    this.code = code;
  }
}

/**
 * Parse verified pricing. Returns null when pricing is missing, malformed,
 * non-positive, or carries unknown extra cost fields.
 */
function parsePricing(value) {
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

function emptyDevLedger() {
  return {
    version: 2,
    mode: 'development',
    ownerPid: null,
    budgetMicroUsd: 0,
    roundsBudget: 0,
    requestsPerRound: 0,
    parentTailRequests: 0,
    parentTailMicroUsd: 0,
    requestBaseLimit: 0,
    requestLimit: 0,
    maxOutputTokensPerRequest: 0,
    maxInputBytesPerRequest: 0,
    taskMs: 0,
    inputUsdPerMillionTokens: 0,
    outputUsdPerMillionTokens: 0,
    httpRequestCount: 0,
    chargedMicroUsd: 0,
    spentMicroUsd: 0,
    reservedOutputTokens: 0,
    actualOutputTokens: 0,
    actualInputTokens: 0,
    releasedOutputTokens: 0,
    releasedMicroUsd: 0,
    settledResponses: 0,
    unknownOutputResponses: 0,
    errorResponses: 0,
    interruptedResponses: 0,
    usageMismatchResponses: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    deadlineMs: null,
  };
}

/**
 * Read the development ledger. A missing file returns zeros on plain reads;
 * `requireExisting` rejects a vanished initialized ledger. A version-1 strict
 * trial ledger is refused and never modified, so old accounts are not touched.
 */
export function readDevTrialLedger(ledgerPath, requireExisting = false) {
  let text;
  try {
    text = readFileSync(ledgerPath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      if (requireExisting) {
        throw new DevTrialBudgetError('budget-ledger-missing', 'development budget ledger was initialized but is now missing; refusing to recreate it');
      }
      return emptyDevLedger();
    }
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DevTrialBudgetError('budget-ledger-corrupt', 'development budget ledger is corrupt; refusing to continue');
  }
  if (parsed && typeof parsed === 'object' && parsed.version === 1) {
    throw new DevTrialBudgetError('dev-ledger-old-account', 'development budget guard refuses to read or modify an existing strict trial ledger (version 1); use a new explicit ledger path');
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 2 || parsed.mode !== 'development') {
    throw new DevTrialBudgetError('budget-ledger-corrupt', 'development budget ledger has an unknown shape; refusing to continue');
  }
  return { ...emptyDevLedger(), ...parsed };
}

function writeDevTrialLedger(ledgerPath, ledger) {
  ledger.updatedAtMs = Date.now();
  const tmpPath = `${ledgerPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(ledger));
  renameSync(tmpPath, ledgerPath);
}

function assertConfigMatches(ledger, config) {
  for (const key of CONFIG_KEYS) {
    if (ledger[key] !== config[key]) {
      throw new DevTrialBudgetError(
        'dev-budget-mismatch',
        `development budget guard: ledger ${key}=${String(ledger[key])} does not match explicit ${String(config[key])}`,
      );
    }
  }
}

function initializeDevLedger(ledgerPath, template) {
  try {
    const fd = openSync(ledgerPath, 'wx');
    try {
      writeSync(fd, JSON.stringify(template));
    } finally {
      closeSync(fd);
    }
    return template;
  } catch (e) {
    if (!e || e.code !== 'EEXIST') throw e;
  }
  const existing = readDevTrialLedger(ledgerPath, true);
  assertConfigMatches(existing, template);
  return existing;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Throw the signal's abort reason when it has already been aborted. */
function throwIfSignalAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  throw new DOMException('The operation was aborted.', 'AbortError');
}

/** Cross-process mutual exclusion around the ledger via a lock directory. */
async function withLedgerLock(ledgerPath, fn, signal) {
  const lockDir = `${ledgerPath}.lock`;
  const deadlineMs = Date.now() + 5000;
  for (;;) {
    throwIfSignalAborted(signal);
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
        throw new DevTrialBudgetError('budget-lock-timeout', 'development budget ledger lock timed out');
      }
      await sleep(10);
    }
  }
  try {
    // A cancellation that landed while queued must leave the lock without
    // entering the critical section.
    throwIfSignalAborted(signal);
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

function positiveInteger(value, code, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new DevTrialBudgetError(code, `development budget guard: ${label} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeInteger(value, code, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DevTrialBudgetError(code, `development budget guard: ${label} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * Convert a USD amount to whole micro-USD exactly. Returns null (reject)
 * for over-precision (more than 6 decimal places, exponent notation), a
 * non-positive (or, when allowZero, negative) amount, or a result that is
 * not a safe integer. The amount is never rounded up: a value that cannot
 * be represented in whole micro-USD must not silently grow past the
 * stated authorization.
 */
function parseUsdToMicroUsd(value, allowZero = false) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return null;
  }
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
  const dot = text.indexOf('.');
  const intPart = dot < 0 ? text : text.slice(0, dot);
  const fracPart = dot < 0 ? '' : text.slice(dot + 1);
  if (fracPart.length > 6) return null;
  const micro = BigInt(intPart === '' ? '0' : intPart) * 1_000_000n
    + BigInt((fracPart + '000000').slice(0, 6) || '0');
  if (micro < (allowZero ? 0n : 1n) || micro > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(micro);
}

function resolveDevConfig(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new DevTrialBudgetError('dev-config-required', 'development budget guard: an explicit options object is required');
  }
  const ledgerPath = options.ledgerPath;
  if (typeof ledgerPath !== 'string' || !ledgerPath.trim()) {
    throw new DevTrialBudgetError('dev-ledger-required', 'development budget guard: an explicit independent ledgerPath is required');
  }
  const pricing = parsePricing(options.pricing);
  if (!pricing) {
    throw new DevTrialBudgetError('unverified-pricing', 'development budget guard: pricing is missing or unverified');
  }
  let budgetMicroUsd;
  const hasMicroBudget = options.maxCostMicroUsd !== undefined;
  const hasUsdBudget = options.budgetUsd !== undefined;
  if (hasMicroBudget && hasUsdBudget) {
    throw new DevTrialBudgetError('invalid-budget', 'development budget guard: budgetUsd and maxCostMicroUsd are conflicting amount parameters; supply exactly one');
  }
  if (hasMicroBudget) {
    if (!Number.isSafeInteger(options.maxCostMicroUsd) || options.maxCostMicroUsd <= 0) {
      throw new DevTrialBudgetError('invalid-budget', 'development budget guard: maxCostMicroUsd must be a positive safe integer');
    }
    budgetMicroUsd = options.maxCostMicroUsd;
  } else if (hasUsdBudget) {
    const parsed = parseUsdToMicroUsd(options.budgetUsd);
    if (parsed === null) {
      throw new DevTrialBudgetError('invalid-budget', 'development budget guard: budgetUsd must be a positive amount in whole micro-USD (at most 6 decimal places, safe integer result); over-precision amounts are rejected, never rounded up beyond the stated authorization');
    }
    budgetMicroUsd = parsed;
  } else {
    throw new DevTrialBudgetError('dev-budget-required', 'development budget guard: an explicit budgetUsd or maxCostMicroUsd is required');
  }
  if (options.rounds === undefined || options.rounds === null) {
    throw new DevTrialBudgetError('dev-rounds-required', 'development budget guard: an explicit rounds budget is required');
  }
  const roundsBudget = positiveInteger(options.rounds, 'invalid-rounds', 'rounds');
  const rawLimits = options.limits ?? {};
  if (!rawLimits || typeof rawLimits !== 'object' || Array.isArray(rawLimits)) {
    throw new DevTrialBudgetError('invalid-limits', 'development budget guard: limits must be an object');
  }
  for (const key of Object.keys(rawLimits)) {
    if (!LIMIT_KEYS.has(key)) {
      throw new DevTrialBudgetError('invalid-limits', `development budget guard: unknown limit ${key}`);
    }
  }
  const maxOutputTokensPerRequest = positiveInteger(
    rawLimits.maxOutputTokensPerRequest ?? DEV_TRIAL_DEFAULTS.maxOutputTokensPerRequest,
    'invalid-limits',
    'maxOutputTokensPerRequest',
  );
  const maxInputBytesPerRequest = positiveInteger(
    rawLimits.maxInputBytesPerRequest ?? DEV_TRIAL_DEFAULTS.maxInputBytesPerRequest,
    'invalid-limits',
    'maxInputBytesPerRequest',
  );
  const taskMs = positiveInteger(
    rawLimits.taskMs ?? DEV_TRIAL_DEFAULTS.taskMs,
    'invalid-limits',
    'taskMs',
  );
  const requestsPerRound = positiveInteger(
    rawLimits.requestsPerRound ?? DEV_TRIAL_DEFAULTS.requestsPerRound,
    'invalid-limits',
    'requestsPerRound',
  );
  const parentTailRequests = nonNegativeInteger(
    rawLimits.parentTailRequests ?? DEV_TRIAL_DEFAULTS.parentTailRequests,
    'invalid-limits',
    'parentTailRequests',
  );
  const oneRequestWorstCaseMicroUsd = Math.ceil(
    maxInputBytesPerRequest * pricing.inputUsdPerMillionTokens
    + maxOutputTokensPerRequest * pricing.outputUsdPerMillionTokens,
  );
  const defaultTailMicroUsd = Math.min(oneRequestWorstCaseMicroUsd, Math.floor(budgetMicroUsd / 2));
  const parentTailMicroUsd = rawLimits.parentTailMicroUsd === undefined
    ? defaultTailMicroUsd
    : nonNegativeInteger(rawLimits.parentTailMicroUsd, 'invalid-limits', 'parentTailMicroUsd');
  if (parentTailMicroUsd >= budgetMicroUsd) {
    throw new DevTrialBudgetError('invalid-limits', 'development budget guard: parentTailMicroUsd must be smaller than the total budget');
  }
  const requestBaseLimit = roundsBudget * requestsPerRound;
  if (!Number.isSafeInteger(requestBaseLimit)) {
    throw new DevTrialBudgetError('invalid-limits', 'development budget guard: rounds x requestsPerRound is too large');
  }
  const requestLimit = requestBaseLimit + parentTailRequests;
  return {
    ledgerPath,
    pricing,
    config: {
      budgetMicroUsd,
      roundsBudget,
      requestsPerRound,
      parentTailRequests,
      parentTailMicroUsd,
      requestBaseLimit,
      requestLimit,
      maxOutputTokensPerRequest,
      maxInputBytesPerRequest,
      taskMs,
      inputUsdPerMillionTokens: pricing.inputUsdPerMillionTokens,
      outputUsdPerMillionTokens: pricing.outputUsdPerMillionTokens,
    },
  };
}

export function devTrialOptionsFromEnv(env = process.env) {
  const ledgerPath = env.MYOS_DEV_TRIAL_LEDGER;
  if (typeof ledgerPath !== 'string' || !ledgerPath.trim()) {
    throw new DevTrialBudgetError('dev-ledger-required', 'development budget guard: set MYOS_DEV_TRIAL_LEDGER to an explicit independent ledger path');
  }
  const pricing = env.MYOS_DEV_TRIAL_PRICING_JSON;
  if (typeof pricing !== 'string' || !pricing.trim()) {
    throw new DevTrialBudgetError('unverified-pricing', 'development budget guard: set MYOS_DEV_TRIAL_PRICING_JSON to verified pricing');
  }
  const budgetRaw = env.MYOS_DEV_TRIAL_BUDGET_USD;
  if (typeof budgetRaw !== 'string' || !budgetRaw.trim()) {
    throw new DevTrialBudgetError('dev-budget-required', 'development budget guard: set MYOS_DEV_TRIAL_BUDGET_USD to an explicit money budget');
  }
  const roundsRaw = env.MYOS_DEV_TRIAL_ROUNDS;
  if (typeof roundsRaw !== 'string' || !roundsRaw.trim()) {
    throw new DevTrialBudgetError('dev-rounds-required', 'development budget guard: set MYOS_DEV_TRIAL_ROUNDS to an explicit round budget');
  }
  const parseOptionalInt = (name) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return undefined;
    if (!/^-?\d+$/.test(raw.trim())) {
      throw new DevTrialBudgetError('invalid-limits', `development budget guard: ${name} must be an integer`);
    }
    return Number(raw.trim());
  };
  const parseOptionalUsd = (name) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return undefined;
    const microUsd = parseUsdToMicroUsd(raw, true);
    if (microUsd === null) {
      throw new DevTrialBudgetError('invalid-limits', `development budget guard: ${name} must be a non-negative amount in whole micro-USD (at most 6 decimal places, safe integer result); over-precision amounts are rejected, never rounded up`);
    }
    return microUsd;
  };
  if (parseUsdToMicroUsd(budgetRaw) === null) {
    throw new DevTrialBudgetError('invalid-budget', 'development budget guard: MYOS_DEV_TRIAL_BUDGET_USD must be a positive amount in whole micro-USD (at most 6 decimal places, safe integer result); over-precision amounts are rejected, never rounded up beyond the stated authorization');
  }
  // Keep the raw decimal text: Number() could lose precision before the
  // exact micro-USD conversion in resolveDevConfig runs.
  const budgetUsd = budgetRaw.trim();
  if (!/^-?\d+$/.test(roundsRaw.trim())) {
    throw new DevTrialBudgetError('invalid-rounds', 'development budget guard: MYOS_DEV_TRIAL_ROUNDS must be an integer');
  }
  const limits = {};
  const setLimit = (key, value) => { if (value !== undefined) limits[key] = value; };
  setLimit('maxOutputTokensPerRequest', parseOptionalInt('MYOS_DEV_TRIAL_MAX_OUTPUT_TOKENS_PER_REQUEST'));
  setLimit('maxInputBytesPerRequest', parseOptionalInt('MYOS_DEV_TRIAL_MAX_INPUT_BYTES'));
  setLimit('taskMs', parseOptionalInt('MYOS_DEV_TRIAL_TASK_MS'));
  setLimit('requestsPerRound', parseOptionalInt('MYOS_DEV_TRIAL_REQUESTS_PER_ROUND'));
  setLimit('parentTailRequests', parseOptionalInt('MYOS_DEV_TRIAL_PARENT_TAIL_REQUESTS'));
  setLimit('parentTailMicroUsd', parseOptionalUsd('MYOS_DEV_TRIAL_PARENT_TAIL_USD'));
  return {
    ledgerPath,
    pricing,
    budgetUsd,
    rounds: Number(roundsRaw.trim()),
    limits,
  };
}

/** Byte length of a request body, or null when it cannot be measured. */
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

/** Parse a request body as a JSON object, or null when unverifiable. */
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
 * Plan the outbound body and this request's independent output allowance.
 * Existing caps are validated and preserved when smaller; missing caps are
 * injected; otherwise the per-request ceiling is applied. n != 1 still
 * multiplies completions and is rejected.
 */
function planOutputCap(parsed, maxOutputTokensPerRequest) {
  const out = { ...parsed };
  if ('n' in out && out.n !== 1) {
    throw new DevTrialBudgetError('invalid-n', 'development budget guard: n must be 1 so the output cap cannot be multiplied');
  }
  let requestedCap = Infinity;
  let hasCap = false;
  for (const key of OUTPUT_CAP_KEYS) {
    if (!(key in out)) continue;
    hasCap = true;
    const value = out[key];
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new DevTrialBudgetError('invalid-max-tokens', `development budget guard: ${key} must be a positive safe integer so the output cap can be verified`);
    }
    requestedCap = Math.min(requestedCap, value);
  }
  const allowance = hasCap ? Math.min(maxOutputTokensPerRequest, requestedCap) : maxOutputTokensPerRequest;
  if (hasCap) {
    for (const key of OUTPUT_CAP_KEYS) {
      if (key in out) out[key] = Math.min(out[key], allowance);
    }
  } else {
    out.max_tokens = allowance;
  }
  return { outbound: out, allowance };
}

/** Worst-case pre-charge in micro-USD (tokens x USD/million = micro-USD). */
function estimateMicroUsd(pricing, inputBytes, outputAllowance) {
  return Math.max(0, Math.ceil(
    inputBytes * pricing.inputUsdPerMillionTokens + outputAllowance * pricing.outputUsdPerMillionTokens,
  ));
}

function actualMicroUsdFor(pricing, inputTokens, outputTokens) {
  return Math.max(0, Math.ceil(
    inputTokens * pricing.inputUsdPerMillionTokens + outputTokens * pricing.outputUsdPerMillionTokens,
  ));
}

/** Complete usage token counts, or null when any field is missing/invalid. */
function extractCompleteUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const input = usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.inputTokens;
  const output = usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.outputTokens;
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return null;
  return { inputTokens: input, outputTokens: output };
}

/** A payload carries a stream/JSON error when `error` is present and non-empty. */
function payloadHasError(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (!Object.prototype.hasOwnProperty.call(payload, 'error')) return false;
  const err = payload.error;
  return err !== null && err !== undefined && err !== '' && err !== false;
}

function usageFromJsonText(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return { seenUsage: false, value: null, hasError: false };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { seenUsage: false, value: null, hasError: false };
  }
  const hasError = payloadHasError(parsed);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    && Object.prototype.hasOwnProperty.call(parsed, 'usage') && parsed.usage != null) {
    return { seenUsage: true, value: parsed.usage, hasError };
  }
  return { seenUsage: false, value: null, hasError };
}

/**
 * Incremental SSE usage tracker: reassembles lines split across chunks,
 * remembers the last usage payload, tracks a completion signal ([DONE]
 * or a non-empty finish_reason) so a premature close is detectable, and
 * records any stream error (an `error` payload or `event: error`) so an
 * error always wins over earlier usage/completion signals at settlement.
 */
function createSseUsageTracker() {
  const decoder = new TextDecoder();
  let buffer = '';
  let seenUsage = false;
  let usageValue = null;
  let completionSignal = false;
  let seenError = false;
  const consume = (line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('event:') && trimmed.slice(6).trim() === 'error') {
      seenError = true;
      return;
    }
    if (!trimmed.startsWith('data:')) return;
    const payloadText = trimmed.slice(5).trim();
    if (!payloadText) return;
    if (payloadText === '[DONE]') {
      completionSignal = true;
      return;
    }
    let payload;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    if (payloadHasError(payload)) seenError = true;
    if (Object.prototype.hasOwnProperty.call(payload, 'usage') && payload.usage != null) {
      seenUsage = true;
      usageValue = payload.usage;
    }
    if (Array.isArray(payload.choices)
      && payload.choices.some((choice) => choice && typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0)) {
      completionSignal = true;
    }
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
    hasCompletion: () => completionSignal,
    hasError: () => seenError,
    usage: () => ({ seenUsage, value: usageValue, hasError: seenError }),
  };
}

function devLedgerDeadlineMs(ledger, instanceDeadlineMs, taskMs) {
  if (Number.isFinite(ledger.deadlineMs)) return Math.min(instanceDeadlineMs, ledger.deadlineMs);
  if (Number.isFinite(ledger.createdAtMs)) return Math.min(instanceDeadlineMs, ledger.createdAtMs + taskMs);
  return instanceDeadlineMs;
}

/**
 * Install the development-trial fetch guard. All budget settings are explicit:
 * - ledgerPath: independent ledger file (required; old strict ledgers are refused).
 * - pricing: verified pricing object or JSON string (required).
 * - maxCostMicroUsd or budgetUsd: explicit money budget (required).
 * - rounds: explicit task round budget (required).
 * - limits: optional overrides of per-request output cap, input byte bound,
 *   task wall clock, lenient requests-per-round HTTP protection and the
 *   parent tail reserve.
 * - allowedHosts: opt-in host allowlist replacing loopback-only default.
 * - fetch / now: underlying fetch and clock override (offline tests only).
 * Returns { fetch, ledgerPath, config, readLedger, restore,
 * runAsDelegateChild, enterDelegateChild, exitDelegateChild }.
 */
export function installDevTrialGuard(options = {}) {
  const { ledgerPath, pricing, config } = resolveDevConfig(options);
  const underlying = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const allowedHosts = options.allowedHosts
    ? new Set([...options.allowedHosts].map((host) => String(host).toLowerCase()))
    : LOCAL_HOSTS;
  const startedAtMs = now();
  const instanceDeadlineMs = startedAtMs + config.taskMs;
  const template = {
    ...emptyDevLedger(),
    ...config,
    ownerPid: process.pid,
    createdAtMs: startedAtMs,
    updatedAtMs: startedAtMs,
    deadlineMs: instanceDeadlineMs,
  };
  initializeDevLedger(ledgerPath, template);

  // Verifiable parent/child identity for same-process delegate children.
  // The token and the AsyncLocalStorage store are closure-private: only
  // this install's hook can mint a child mark, and only this install's
  // guarded fetch honors it. A child mark restricts; it can never grant
  // parent rights, so forging a mark cannot widen a budget. The active
  // counter covers scheduler-driven child execution whose async context
  // is not the submitter's (a durable harness runs the child turn on its
  // own loop while the delegate call is still awaiting it).
  const childIdentityStore = new AsyncLocalStorage();
  const childToken = Symbol('dev-trial-delegate-child');
  let activeDelegateChildren = 0;
  const isDelegateChild = () => {
    const store = childIdentityStore.getStore();
    if (store && store.token === childToken) return true;
    return activeDelegateChildren > 0;
  };
  const childHook = {
    runAsDelegateChild(fn) {
      activeDelegateChildren += 1;
      let result;
      try {
        result = childIdentityStore.run({ token: childToken, kind: 'delegate-child' }, fn);
      } catch (e) {
        activeDelegateChildren -= 1;
        throw e;
      }
      if (result && typeof result.then === 'function') {
        return result.finally(() => { activeDelegateChildren -= 1; });
      }
      activeDelegateChildren -= 1;
      return result;
    },
    enterDelegateChild() {
      activeDelegateChildren += 1;
      const handle = { token: childToken, released: false };
      return handle;
    },
    exitDelegateChild(handle) {
      if (!handle || handle.token !== childToken || handle.released) return;
      handle.released = true;
      activeDelegateChildren = Math.max(0, activeDelegateChildren - 1);
    },
  };
  async function applyLedgerUpdate(update) {
    try {
      await withLedgerLock(ledgerPath, () => {
        const ledger = readDevTrialLedger(ledgerPath, true);
        assertConfigMatches(ledger, config);
        update(ledger);
        writeDevTrialLedger(ledgerPath, ledger);
      });
    } catch {
      /* best effort settlement/retention; the pre-charge is already persisted */
    }
  }

  async function releaseUnsentPrecharge(plan) {
    if (!plan) return;
    await withLedgerLock(ledgerPath, () => {
      const ledger = readDevTrialLedger(ledgerPath, true);
      assertConfigMatches(ledger, config);
      ledger.httpRequestCount = Math.max(0, ledger.httpRequestCount - 1);
      ledger.chargedMicroUsd = Math.max(0, ledger.chargedMicroUsd - plan.estimateMicroUsd);
      ledger.reservedOutputTokens = Math.max(0, ledger.reservedOutputTokens - plan.outputAllowance);
      writeDevTrialLedger(ledgerPath, ledger);
    });
  }

  async function recordRetained(counter) {
    await applyLedgerUpdate((ledger) => {
      ledger[counter] = (ledger[counter] ?? 0) + 1;
      // Full pre-charge and output reservation are intentionally retained.
    });
  }

  async function settleTokens(plan, tokens) {
    await applyLedgerUpdate((ledger) => {
      const actualMicroUsd = actualMicroUsdFor(pricing, tokens.inputTokens, tokens.outputTokens);
      const releasedMicroUsd = Math.max(0, plan.estimateMicroUsd - actualMicroUsd);
      ledger.chargedMicroUsd = Math.max(0, ledger.chargedMicroUsd - plan.estimateMicroUsd + actualMicroUsd);
      ledger.spentMicroUsd += actualMicroUsd;
      ledger.releasedMicroUsd += releasedMicroUsd;
      const releasedTokens = Math.max(0, plan.outputAllowance - tokens.outputTokens);
      ledger.reservedOutputTokens = Math.max(0, ledger.reservedOutputTokens - plan.outputAllowance + tokens.outputTokens);
      ledger.releasedOutputTokens += releasedTokens;
      ledger.actualOutputTokens += tokens.outputTokens;
      ledger.actualInputTokens += tokens.inputTokens;
      ledger.settledResponses += 1;
    });
  }

  async function settleFromUsage(plan, usageState) {
    // A stream/JSON error always wins over usage and completion signals:
    // an errored response never settles, even when usage arrived first.
    if (usageState && usageState.hasError) {
      await recordRetained('errorResponses');
      return;
    }
    if (!usageState || !usageState.seenUsage) {
      await recordRetained('unknownOutputResponses');
      return;
    }
    const tokens = extractCompleteUsage(usageState.value);
    // Both bounds are verifiable upper bounds: input tokens cannot exceed
    // request body bytes, and output tokens cannot exceed the forced cap.
    if (!tokens || tokens.inputTokens > plan.inputBytes || tokens.outputTokens > plan.outputAllowance) {
      await recordRetained('usageMismatchResponses');
      return;
    }
    await settleTokens(plan, tokens);
  }

  async function guardedFetch(input, init = {}) {
    // Capture delegate-child identity at entry: a background child may be
    // cancelled and release its mark while the request waits for the ledger
    // lock, and it must still be classified as a child once the lock is held.
    const delegateChildAtEntry = isDelegateChild();
    const callerSignal = init?.signal;
    throwIfSignalAborted(callerSignal);
    const urlText = typeof input === 'string' ? input
      : input instanceof URL ? input.href
      : input?.url;
    if (!urlText) {
      throw new DevTrialBudgetError('unsupported-request', 'development budget guard only supports string/URL requests');
    }
    let url;
    try {
      url = new URL(urlText);
    } catch {
      throw new DevTrialBudgetError('invalid-url', `development budget guard: invalid URL ${String(urlText).slice(0, 80)}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new DevTrialBudgetError('unsupported-protocol', 'development budget guard only allows http/https');
    }
    if (!allowedHosts.has(url.hostname.toLowerCase())) {
      throw new DevTrialBudgetError('non-local-upstream', `development budget guard denies upstream ${url.hostname}; only the allowed hosts may be used`);
    }
    if (now() >= instanceDeadlineMs) {
      throw new DevTrialBudgetError('trial-deadline-exceeded', 'development budget guard: task window is over');
    }
    let body = init?.body;
    if (input instanceof Request) {
      if (input.body != null) {
        throw new DevTrialBudgetError('unknown-input-size', 'development budget guard: streamed request bodies are denied');
      }
      body = undefined;
    }
    const parsedBody = parseJsonObjectBody(body);
    if (parsedBody == null) {
      throw new DevTrialBudgetError('output-limit-unverifiable', 'development budget guard: request body must be a JSON object so the outbound output cap can be verified');
    }
    const inputBytes = inputBytesOf(body);
    if (inputBytes == null) {
      throw new DevTrialBudgetError('unknown-input-size', 'development budget guard: request body size cannot be verified');
    }
    if (inputBytes > config.maxInputBytesPerRequest) {
      throw new DevTrialBudgetError('input-over-bound', `development budget guard: body ${inputBytes} bytes exceeds the ${config.maxInputBytesPerRequest} bytes input bound`);
    }
    if (instanceDeadlineMs - now() <= 0) {
      throw new DevTrialBudgetError('trial-deadline-exceeded', 'development budget guard: task window is over');
    }

    let outboundBody;
    let plan;
    let effectiveDeadlineMs = instanceDeadlineMs;
    await withLedgerLock(ledgerPath, () => {
      throwIfSignalAborted(callerSignal);
      const ledger = readDevTrialLedger(ledgerPath, true);
      assertConfigMatches(ledger, config);
      // Parent = ledger owner process without an entry child mark. A verified
      // delegate-child mark (same process included) loses owner rights
      // for the tail slots and the tail money, however the PID compares.
      const isOwner = ledger.ownerPid === process.pid && !delegateChildAtEntry;
      effectiveDeadlineMs = devLedgerDeadlineMs(ledger, instanceDeadlineMs, config.taskMs);
      if (now() >= effectiveDeadlineMs) {
        throw new DevTrialBudgetError('trial-deadline-exceeded', 'development budget guard: task window is over');
      }
      if (ledger.httpRequestCount >= config.requestLimit) {
        throw new DevTrialBudgetError(
          'request-limit',
          `development budget guard: HTTP request ${ledger.httpRequestCount + 1} exceeds the lenient HTTP protection (${config.requestLimit} = ${config.roundsBudget} rounds x ${config.requestsPerRound}/round + ${config.parentTailRequests} parent-tail slots); rounds and HTTP attempts are counted separately`,
        );
      }
      if (!isOwner && ledger.httpRequestCount >= config.requestBaseLimit) {
        throw new DevTrialBudgetError(
          'parent-tail-reserved',
          `development budget guard: the last ${config.parentTailRequests} HTTP slot(s) are reserved for the parent wrap-up; a delegate child cannot use them`,
        );
      }
      const planned = planOutputCap(parsedBody, config.maxOutputTokensPerRequest);
      outboundBody = JSON.stringify(planned.outbound);
      const outboundBytes = Buffer.byteLength(outboundBody);
      if (outboundBytes > config.maxInputBytesPerRequest) {
        throw new DevTrialBudgetError('input-over-bound', `development budget guard: body ${outboundBytes} bytes exceeds the ${config.maxInputBytesPerRequest} bytes input bound`);
      }
      const estimate = estimateMicroUsd(pricing, outboundBytes, planned.allowance);
      const spendCap = isOwner ? config.budgetMicroUsd : config.budgetMicroUsd - config.parentTailMicroUsd;
      if (ledger.chargedMicroUsd + estimate > spendCap) {
        if (!isOwner && ledger.chargedMicroUsd + estimate <= config.budgetMicroUsd) {
          throw new DevTrialBudgetError(
            'parent-tail-reserved',
            `development budget guard: this request would use the parent wrap-up money reserve (${config.parentTailMicroUsd} micro-USD); a delegate child cannot spend it`,
          );
        }
        throw new DevTrialBudgetError(
          'cost-limit',
          `development budget guard: pre-charge ${estimate} micro-USD would exceed the ${isOwner ? 'parent' : 'child'} budget (${ledger.chargedMicroUsd} charged of ${spendCap} allowed)`,
        );
      }
      ledger.httpRequestCount += 1;
      ledger.chargedMicroUsd += estimate;
      ledger.reservedOutputTokens += planned.allowance;
      ledger.deadlineMs = effectiveDeadlineMs;
      writeDevTrialLedger(ledgerPath, ledger);
      plan = {
        outputAllowance: planned.allowance,
        estimateMicroUsd: estimate,
        inputBytes: outboundBytes,
      };
    }, callerSignal);

    // A cancellation observed after the lock (in the microtask gap or from a
    // clock/check hook) releases the unsent pre-charge so cancellation never
    // occupies a request slot or the parent tail.
    const abortUnsent = async () => {
      await releaseUnsentPrecharge(plan).catch(() => { /* abort still wins; nothing was sent */ });
      throwIfSignalAborted(callerSignal);
    };
    if (callerSignal?.aborted) await abortUnsent();
    const nowMs = now();
    if (callerSignal?.aborted) await abortUnsent();
    if (nowMs >= effectiveDeadlineMs) {
      await recordRetained('errorResponses');
      throw new DevTrialBudgetError('trial-deadline-exceeded', 'development budget guard: task window is over');
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DevTrialBudgetError('trial-timeout', 'development budget guard: task timeout')),
      effectiveDeadlineMs - nowMs,
    );
    const onCallerAbort = () => controller.abort(callerSignal.reason);
    callerSignal?.addEventListener?.('abort', onCallerAbort, { once: true });
    const detachCaller = () => callerSignal?.removeEventListener?.('abort', onCallerAbort);
    if (callerSignal?.aborted) {
      clearTimeout(timer);
      detachCaller();
      await abortUnsent();
    }
    let response;
    try {
      response = await underlying(input, { ...init, body: outboundBody, redirect: 'error', signal: controller.signal });
    } catch (e) {
      clearTimeout(timer);
      detachCaller();
      const abortedReason = controller.signal.aborted ? controller.signal.reason : null;
      await recordRetained(abortedReason ? 'interruptedResponses' : 'errorResponses');
      if (abortedReason instanceof DevTrialBudgetError) throw abortedReason;
      throw e;
    }
    if (response.status >= 300 && response.status < 400) {
      clearTimeout(timer);
      detachCaller();
      try { await response.body?.cancel?.(); } catch { /* nothing to cancel */ }
      await recordRetained('errorResponses');
      throw new DevTrialBudgetError('redirect-rejected', 'development budget guard: redirects are rejected');
    }
    if (response.status < 200 || response.status >= 300) {
      clearTimeout(timer);
      detachCaller();
      await recordRetained('errorResponses');
      return response;
    }
    if (!response.body || response.status === 204 || response.status === 205) {
      clearTimeout(timer);
      detachCaller();
      await recordRetained('unknownOutputResponses');
      return response;
    }
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!contentType.includes('text/event-stream') && typeof response.clone === 'function') {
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
        const abortedReason = controller.signal.aborted ? controller.signal.reason : null;
        await recordRetained('interruptedResponses');
        if (abortedReason instanceof DevTrialBudgetError) throw abortedReason;
        return response;
      }
      await settleFromUsage(plan, usageFromJsonText(text));
      return response;
    }

    const reader = response.body.getReader();
    const tracker = createSseUsageTracker();
    let recorded = false;
    let streamControllerRef = null;
    let streamSettled = false;
    let pullInFlight = false;
    const finalizeStream = async (kind) => {
      if (recorded) return;
      recorded = true;
      clearTimeout(timer);
      detachCaller();
      controller.signal.removeEventListener?.('abort', onAbort);
      try { tracker.flush(); } catch { /* nothing left to parse */ }
      // A stream error retains the pre-charge even when usage and a
      // completion signal were already seen, and even on a clean close.
      if (tracker.hasError()) {
        await recordRetained('errorResponses');
        return;
      }
      if (kind !== 'clean' || !tracker.hasCompletion()) {
        await recordRetained('interruptedResponses');
        return;
      }
      await settleFromUsage(plan, tracker.usage());
    };
    const onAbort = () => {
      const reason = controller.signal.reason;
      reader.cancel(reason).catch(() => { /* stream already done */ });
      if (!pullInFlight && streamControllerRef && !streamSettled) {
        streamSettled = true;
        void finalizeStream('interrupted');
        try { streamControllerRef.error(reason); } catch { /* stream already settled */ }
      }
    };
    controller.signal.addEventListener?.('abort', onAbort, { once: true });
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
          if (controller.signal.aborted) {
            streamSettled = true;
            await finalizeStream('interrupted');
            try { streamController.error(controller.signal.reason ?? new Error('aborted')); } catch { /* stream already settled */ }
            return;
          }
          if (done) {
            streamSettled = true;
            await finalizeStream('clean');
            try { streamController.close(); } catch { /* stream already settled */ }
            return;
          }
          if (value) {
            tracker.push(value);
            try { streamController.enqueue(value); } catch { /* stream already settled */ }
          }
        } catch (e) {
          pullInFlight = false;
          if (streamSettled) { await finalizeStream('interrupted'); return; }
          streamSettled = true;
          await finalizeStream('interrupted');
          const reason = controller.signal.aborted && controller.signal.reason
            ? controller.signal.reason
            : e;
          try { streamController.error(reason); } catch { /* stream already settled */ }
        }
      },
      async cancel(reason) {
        clearTimeout(timer);
        detachCaller();
        controller.signal.removeEventListener?.('abort', onAbort);
        // A consumer may cancel after the completion signal (finish_reason or
        // [DONE]) was delivered without waiting for the trailing EOF. That is
        // a complete response for settlement purposes if usage is complete;
        // cancelling before any completion signal remains an interruption.
        if (!recorded) await finalizeStream(tracker.hasCompletion() ? 'clean' : 'interrupted');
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
      if (!recorded) {
        recorded = true;
        await recordRetained('interruptedResponses');
      }
      return response;
    }
  }
  guardedFetch.__devTrialGuard = true;

  // Publish the guarded fetch and its child-identity hook as one pair. A
  // repeated installation must not replace the hook of the already active
  // fetch (the product runtime reads the hook from globalThis), or child
  // marks would stop restricting the fetch that is actually installed.
  const originalFetch = globalThis.fetch;
  const installsGlobally = originalFetch?.__devTrialGuard !== true;
  if (installsGlobally) {
    globalThis.fetch = guardedFetch;
    globalThis[CHILD_IDENTITY_KEY] = childHook;
  }
  let restored = false;
  return {
    fetch: guardedFetch,
    ledgerPath,
    config: { ...config },
    readLedger: () => readDevTrialLedger(ledgerPath),
    runAsDelegateChild: childHook.runAsDelegateChild,
    enterDelegateChild: childHook.enterDelegateChild,
    exitDelegateChild: childHook.exitDelegateChild,
    restore() {
      if (restored) return;
      restored = true;
      if (!installsGlobally) return;
      if (globalThis.fetch === guardedFetch) globalThis.fetch = originalFetch;
      if (globalThis[CHILD_IDENTITY_KEY] === childHook) delete globalThis[CHILD_IDENTITY_KEY];
    },
  };
}

// Preload entry: explicit enable only. Missing explicit settings throw at
// startup so a development trial never runs silently unguarded.
if (process.env.MYOS_DEV_TRIAL === '1' && globalThis.fetch?.__devTrialGuard !== true) {
  installDevTrialGuard(devTrialOptionsFromEnv(process.env));
}
