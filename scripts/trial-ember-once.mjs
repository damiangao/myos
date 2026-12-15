/**
 * Single real-greeting entry for meta/muse-ember:floor on OpenRouter.
 *
 * Role: the shortest usable startup for one paid greeting. It reuses
 * installTrialBudgetGuard for the persistent pre-charge, the 120s window
 * and the output cap, wraps it with a strict OpenRouter / text-only
 * policy, and adds an opt-in full-context reserve. The budget guard
 * itself still defaults to loopback-only; this module is the only place
 * that allows openrouter.ai, and only when explicitly enabled.
 *
 * Explicit enable, independent ledger: nothing is installed on a plain
 * import, and installEmberOnceGuard requires both `enabled: true` and
 * an explicit `ledgerPath`. There is no default or shared ledger path:
 * a real run must name its own ledger file, e.g.
 * MYOS_EMBER_ONCE_LEDGER=/tmp/ember-once.json. Explicitly enabling
 * (MYOS_EMBER_ONCE=1 as a preload) without that ledger fails at
 * startup instead of silently installing nothing. The ledger stores
 * only minimal counts (requests, charged micro-USD, output tokens,
 * times); no prompt, response or credential is written to it.
 *
 * Allowed request, and nothing else:
 * - HTTPS https://openrouter.ai/api/v1/chat/completions only, POST.
 * - Model meta/muse-ember:floor only, pure text messages only
 *   (string content or text parts only, system/user/assistant/tool
 *   roles; any media part or media field is rejected). Assistant
 *   tool_calls and tool-result messages, which a resumed default
 *   myos session sends, are allowed as text history.
 * - Forced on every request: provider.only=['google-vertex/global',
 *   'meta'] (the price-verified endpoints; the `:floor` default
 *   routing picks the cheapest of them inside the price cap, never a
 *   single pinned vendor), provider.allow_fallbacks=false (no extra
 *   fallback retry), provider.max_price prompt '0.1',
 *   completion '0.5', request '0', output cap <= 1000. OpenRouter
 *   reads the price cap inside provider; a top-level max_price is
 *   ignored upstream, so it is removed.
 * - Plugins are removed, so no paid plugin runs. MYOS's own local
 *   function tools (tools/tool_choice) are kept, validated to
 *   type 'function' only, so the default myos payload passes
 *   unchanged; legacy functions/function_call are removed. Media
 *   is rejected instead of stripped.
 * - One request in total, retries included: the guard is installed with
 *   maxRequests=1, and a pre-charge is never refunded, so a failed or
 *   timed-out attempt still spends the single request. pi-durable may
 *   retry after a failed first attempt; that retry is denied locally
 *   as request-limit and never reaches the upstream.
 * - First HTTP status retained, desensitized: only the numeric status
 *   of the first >=400 upstream response is kept in memory, so the
 *   request-limit denial that follows names both the first status and
 *   the limit reason (e.g. "first upstream HTTP 502 ...
 *   (request-limit)"). The raw body and headers are never stored,
 *   logged or written to the ledger, and the body is never read here,
 *   so a streaming (SSE) response passes through byte-for-byte.
 * - The pre-charge reserves the full 1048576-token context (not just
 *   the body bytes) with a USD 0.14 floor that also covers prompt
 *   cache read/write, within the USD 1.00 cap.
 *
 * Credentials: this module never reads or writes a credential file and
 * never logs a credential. Under `myos` the SDK already attaches its
 * own Authorization header before fetch is called. The standalone
 * main below only passes an already-present environment value through
 * as a header in memory, for the one request, and never persists it.
 *
 * Default myos usage (preload, like trial-budget-guard):
 *   MYOS_EMBER_ONCE=1 MYOS_EMBER_ONCE_LEDGER=/tmp/ember-once.json \
 *     node --import ./scripts/trial-ember-once.mjs ./src/cli.ts
 * or, for the installed `myos` command:
 *   MYOS_EMBER_ONCE=1 MYOS_EMBER_ONCE_LEDGER=/tmp/ember-once.json \
 *     NODE_OPTIONS=--import ./scripts/trial-ember-once.mjs myos
 * The first qualifying OpenRouter request is the single greeting;
 * every later request (retry or next turn) is denied request-limit.
 * Standalone greeting (same explicit env, one request, prints text):
 *   MYOS_EMBER_ONCE=1 MYOS_EMBER_ONCE_LEDGER=/tmp/ember-once.json \
 *     node ./scripts/trial-ember-once.mjs
 *
 * Offline tests inject a fake `fetch`; no real call is made by tests.
 */
import { pathToFileURL } from 'node:url';
import { installTrialBudgetGuard } from './trial-budget-guard.mjs';

export const EMBER_ONCE_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const EMBER_MODEL = 'meta/muse-ember:floor';
export const EMBER_CONTEXT_TOKENS = 1048576;
export const EMBER_MIN_CHARGE_MICRO_USD = 140000;
export const EMBER_PROVIDER_ONLY = Object.freeze(['google-vertex/global', 'meta']);
export const EMBER_PRICING = Object.freeze({
  inputUsdPerMillionTokens: 0.1,
  outputUsdPerMillionTokens: 0.5,
});
export const EMBER_MAX_PRICE = Object.freeze({
  prompt: '0.1',
  completion: '0.5',
  request: '0',
});
export const EMBER_LIMITS = Object.freeze({
  maxRequests: 1,
  maxCostMicroUsd: 1000000,
  taskMs: 120000,
  maxOutputTokens: 1000,
  maxInputBytesPerRequest: 32768,
});

const TEXT_ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const MEDIA_KEYS = new Set([
  'image_url', 'input_audio', 'audio', 'file', 'video', 'document', 'modalities',
]);

export class EmberOnceError extends Error {
  constructor(code, message, firstHttpStatus = null) {
    super(message);
    this.name = 'EmberOnceError';
    this.code = code;
    // Desensitized first upstream HTTP status (number only), when known.
    this.firstHttpStatus = firstHttpStatus;
  }
}

/** Exact route check: https, host, path, no query, fragment or credentials. */
export function checkEmberOnceUrl(urlText) {
  let url;
  try {
    url = new URL(urlText);
  } catch {
    throw new EmberOnceError('ember-wrong-route', `ember once: invalid URL ${String(urlText).slice(0, 80)}`);
  }
  const bad = url.protocol !== 'https:'
    || url.hostname.toLowerCase() !== 'openrouter.ai'
    || url.pathname !== '/api/v1/chat/completions'
    || url.search !== ''
    || url.hash !== ''
    || url.username !== ''
    || url.password !== ''
    || (url.port !== '' && url.port !== '443');
  if (bad) {
    throw new EmberOnceError('ember-wrong-route', `ember once: only ${EMBER_ONCE_URL} is allowed`);
  }
  return url;
}

/**
 * Validate pure text, then force the paid-route policy onto a copy of
 * the body. Plugins are removed (no paid plugin); MYOS local function
 * tools and their selection are kept, validated to type 'function'
 * only; media is rejected. The caller sends the returned body, never
 * the raw one.
 */
export function forceEmberOnceBody(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EmberOnceError('ember-wrong-body', 'ember once: request body must be a JSON object');
  }
  if (parsed.model !== EMBER_MODEL) {
    throw new EmberOnceError('ember-wrong-model', `ember once: only ${EMBER_MODEL} is allowed`);
  }
  const messages = parsed.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new EmberOnceError('ember-wrong-body', 'ember once: messages must be a non-empty array');
  }
  for (const message of messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new EmberOnceError('ember-non-text', 'ember once: every message must be a text object');
    }
    const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    if ('tool_calls' in message) {
      if (!hasToolCalls || !message.tool_calls.every(
        (call) => call && typeof call === 'object' && !Array.isArray(call)
          && typeof call.id === 'string' && call.id.length > 0
          && call.type === 'function'
          && call.function && typeof call.function === 'object'
          && typeof call.function.name === 'string' && call.function.name.length > 0
          && typeof call.function.arguments === 'string',
      )) {
        throw new EmberOnceError('ember-wrong-body', 'ember once: tool_calls must be local function calls');
      }
    }
    const content = message.content;
    const isText = typeof content === 'string'
      || (Array.isArray(content) && content.length > 0 && content.every(
        (part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string',
      ))
      || (content === null && message.role === 'assistant' && hasToolCalls);
    if (!TEXT_ROLES.has(message.role) || !isText) {
      throw new EmberOnceError('ember-non-text', 'ember once: only text content is allowed');
    }
    if (message.role === 'tool'
      && (typeof message.tool_call_id !== 'string' || message.tool_call_id.length === 0)) {
      throw new EmberOnceError('ember-wrong-body', 'ember once: a tool result must name its tool_call_id');
    }
    for (const key of Object.keys(message)) {
      if (MEDIA_KEYS.has(key)) {
        throw new EmberOnceError('ember-media-forbidden', `ember once: media field ${key} is forbidden`);
      }
    }
  }
  if ('tools' in parsed) {
    if (!Array.isArray(parsed.tools) || !parsed.tools.every(
      (tool) => tool && typeof tool === 'object' && !Array.isArray(tool)
        && tool.type === 'function'
        && tool.function && typeof tool.function === 'object' && !Array.isArray(tool.function)
        && typeof tool.function.name === 'string' && tool.function.name.length > 0
        && (tool.function.description === undefined || typeof tool.function.description === 'string')
        && (tool.function.parameters === undefined
          || (tool.function.parameters && typeof tool.function.parameters === 'object'
            && !Array.isArray(tool.function.parameters)))
        && (tool.function.strict === undefined || typeof tool.function.strict === 'boolean'),
    )) {
      throw new EmberOnceError('ember-wrong-body', 'ember once: tools must be local function definitions');
    }
  }
  if ('tool_choice' in parsed) {
    const choice = parsed.tool_choice;
    const okString = ['auto', 'none', 'required'].includes(choice);
    const okObject = choice && typeof choice === 'object' && !Array.isArray(choice)
      && choice.type === 'function'
      && choice.function && typeof choice.function === 'object'
      && typeof choice.function.name === 'string' && choice.function.name.length > 0;
    if (!okString && !okObject) {
      throw new EmberOnceError('ember-wrong-body', 'ember once: tool_choice must select a local function tool');
    }
  }
  for (const key of Object.keys(parsed)) {
    if (MEDIA_KEYS.has(key) && key !== 'modalities') {
      throw new EmberOnceError('ember-media-forbidden', `ember once: media field ${key} is forbidden`);
    }
  }
  if ('modalities' in parsed) {
    const modalities = parsed.modalities;
    if (!Array.isArray(modalities) || modalities.length !== 1 || modalities[0] !== 'text') {
      throw new EmberOnceError('ember-media-forbidden', 'ember once: only text modality is allowed');
    }
  }
  const out = { ...parsed };
  delete out.functions;
  delete out.function_call;
  delete out.plugins;
  delete out.max_price;
  out.provider = { only: [...EMBER_PROVIDER_ONLY], allow_fallbacks: false, max_price: { ...EMBER_MAX_PRICE } };
  let hasCap = false;
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    if (!(key in out)) continue;
    hasCap = true;
    const value = out[key];
    if (!Number.isInteger(value) || value <= 0) {
      throw new EmberOnceError('ember-wrong-body', `ember once: ${key} must be a positive integer`);
    }
    out[key] = Math.min(value, EMBER_LIMITS.maxOutputTokens);
  }
  if (!hasCap) out.max_tokens = EMBER_LIMITS.maxOutputTokens;
  return out;
}

/** Parse a request body as a JSON object, or return null if unverifiable. */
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

/** The one greeting body; the wrapper forces provider, price and caps. */
export function buildGreetingBody(greeting = '你好') {
  return {
    model: EMBER_MODEL,
    messages: [{ role: 'user', content: String(greeting) }],
    stream: false,
  };
}

/**
 * Install the ember-once fetch. Explicit enable only: `enabled: true`
 * and an explicit independent `ledgerPath` are both required, and the
 * guard is installed for openrouter.ai only, one request, 120s, with
 * the full-context reserve. Returns { fetch, guard, ledgerPath,
 * readLedger, firstHttpStatus, restore }; the returned fetch is also
 * set as the global fetch until restore() is called. firstHttpStatus()
 * returns the desensitized numeric status of the first >=400 upstream
 * response, or null when no such response has been seen.
 */
export function installEmberOnceGuard(options = {}) {
  if (options.enabled !== true) {
    throw new EmberOnceError('ember-not-enabled', 'ember once: pass enabled: true to enable');
  }
  const ledgerPath = options.ledgerPath ?? process.env.MYOS_EMBER_ONCE_LEDGER;
  if (!ledgerPath) {
    throw new EmberOnceError('ember-ledger-required', 'ember once: an explicit independent ledger path is required');
  }
  const originalFetch = globalThis.fetch;
  const guard = installTrialBudgetGuard({
    ledgerPath,
    pricing: options.pricing ?? EMBER_PRICING,
    fetch: options.fetch ?? originalFetch,
    allowedHosts: ['openrouter.ai'],
    reserveInputTokens: EMBER_CONTEXT_TOKENS,
    minChargeMicroUsd: EMBER_MIN_CHARGE_MICRO_USD,
    limits: { ...EMBER_LIMITS, ...(options.limits ?? {}) },
    now: options.now,
  });

  // Only the first error status number is retained in memory; the raw
  // body/headers are never read or stored, so streaming is untouched.
  let firstHttpStatus = null;

  async function emberFetch(input, init = {}) {
    const urlText = typeof input === 'string' ? input
      : input instanceof URL ? input.href
      : input?.url;
    if (!urlText) {
      throw new EmberOnceError('ember-wrong-route', 'ember once: only string/URL requests are supported');
    }
    checkEmberOnceUrl(urlText);
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'POST')).toUpperCase();
    if (method !== 'POST') {
      throw new EmberOnceError('ember-wrong-method', 'ember once: only POST is allowed');
    }
    let body = init?.body;
    if (input instanceof Request) {
      if (input.body != null) {
        throw new EmberOnceError('ember-wrong-body', 'ember once: streamed request bodies are denied');
      }
      body = undefined;
    }
    const parsed = parseJsonObjectBody(body);
    if (parsed == null) {
      throw new EmberOnceError('ember-wrong-body', 'ember once: request body must be a JSON object');
    }
    const forced = forceEmberOnceBody(parsed);
    let response;
    try {
      response = await guard.fetch(urlText, { ...init, method: 'POST', body: JSON.stringify(forced) });
    } catch (e) {
      // A pi-durable retry after a failed first attempt is denied by
      // the single-request limit. Name the first HTTP status together
      // with the limit reason, so the UI does not collapse the real
      // failure into a bare "Connection error request-limit".
      if (e?.code === 'request-limit' && firstHttpStatus != null) {
        throw new EmberOnceError(
          'request-limit',
          `ember once: first upstream HTTP ${firstHttpStatus}; request 2 denied by the single-request limit (request-limit): the one charged request is already spent, no retry was sent`,
          firstHttpStatus,
        );
      }
      throw e;
    }
    if (firstHttpStatus === null && Number.isInteger(response?.status) && response.status >= 400) {
      firstHttpStatus = response.status;
    }
    return response;
  }
  emberFetch.__emberOnceGuard = true;

  if (globalThis.fetch?.__emberOnceGuard !== true) {
    globalThis.fetch = emberFetch;
  }
  let restored = false;
  return {
    fetch: emberFetch,
    guard,
    ledgerPath,
    readLedger: guard.readLedger,
    firstHttpStatus: () => firstHttpStatus,
    restore() {
      if (restored) return;
      restored = true;
      if (globalThis.fetch === emberFetch) globalThis.fetch = originalFetch;
      guard.restore();
    },
  };
}

/**
 * Send the single greeting through a freshly installed ember-once
 * guard and return the reply text. An optional in-memory apiKey is
 * only turned into an Authorization header for this one request.
 */
export async function runEmberOnceGreeting(options = {}) {
  const installed = installEmberOnceGuard({ ...options, enabled: true });
  try {
    const headers = { 'content-type': 'application/json', ...(options.headers ?? {}) };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    const res = await installed.fetch(EMBER_ONCE_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildGreetingBody(options.greeting)),
    });
    if (Number.isInteger(res.status) && res.status >= 400) {
      // Surface only the desensitized status; never return or retain
      // the raw error body or headers as if they were greeting text.
      try { await res.body?.cancel?.(); } catch { /* body already settled */ }
      throw new EmberOnceError(
        'ember-upstream-http',
        `ember once: first upstream HTTP ${res.status}; no body or headers retained`,
        res.status,
      );
    }
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      const content = parsed?.choices?.[0]?.message?.content ?? parsed?.choices?.[0]?.text;
      return typeof content === 'string' ? content : text;
    } catch {
      return text;
    }
  } finally {
    installed.restore();
  }
}

const isMain = process.argv[1] != null
  && import.meta.url === pathToFileURL(process.argv[1]).href;

// Preload entry: with --import, install only when explicitly enabled.
// Plain imports install nothing, but explicit enable without an
// independent ledger fails at startup (installEmberOnceGuard throws)
// instead of silently running unguarded.
if (!isMain
  && process.env.MYOS_EMBER_ONCE === '1'
  && globalThis.fetch?.__emberOnceGuard !== true) {
  installEmberOnceGuard({ enabled: true, ledgerPath: process.env.MYOS_EMBER_ONCE_LEDGER });
}

// Standalone entry: one greeting, printed as text. Requires the same
// explicit enable and independent ledger as the preload path.
if (isMain) {
  if (process.env.MYOS_EMBER_ONCE !== '1' || !process.env.MYOS_EMBER_ONCE_LEDGER) {
    process.stderr.write('ember once: set MYOS_EMBER_ONCE=1 and MYOS_EMBER_ONCE_LEDGER=<ledger path> to enable\n');
    process.exit(2);
  }
  try {
    const text = await runEmberOnceGreeting({
      ledgerPath: process.env.MYOS_EMBER_ONCE_LEDGER,
      greeting: process.argv[2],
      apiKey: process.env.OPENROUTER_API_KEY,
    });
    process.stdout.write(`${text}\n`);
  } catch (e) {
    process.stderr.write(`ember once: ${e?.code ?? e?.name ?? 'error'}: ${e?.message ?? String(e)}\n`);
    process.exit(1);
  }
}
