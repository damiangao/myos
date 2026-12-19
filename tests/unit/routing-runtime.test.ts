// Card 0 runtime proof (offline): can a per-provider-request boundary deny,
// identify and observe every attempt? Three seams are exercised with the faux
// provider, a real Harness/SQLite store, and a real pi-ai API module behind a
// fake injected fetch - durable generation hooks, a transport wrapper around
// Models.streamSimple/completeSimple, and a guarded fetch injected through
// options.fetch that mints one identity per HTTP send. No network, no real
// model, no real auth; all stores live under temporary directories.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createModels, createProvider, createAssistantMessageEventStream, fauxProvider,
  fauxAssistantMessage, fauxText, fauxToolCall,
} from '@earendil-works/pi-ai';
import { stream as openAiCompletionsStream, streamSimple as openAiCompletionsStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { Harness, createRegistry, defineExtension, hook, GenerationTask, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openSession } from '../../src/harness/session.ts';

// Isolated HOME/MYOS_HOME for the whole file: nothing here may touch a real
// home directory, real credential store or the shared MYOS state.
const fileHome = mkdtempSync(join(tmpdir(), 'routing-rt-filehome-'));
process.env.HOME = fileHome;
process.env.MYOS_HOME = fileHome;

// Per-request outcome, recorded at the guard before the fetch returns or
// rethrows: 'denied' is a local refusal (never sent); 'http' is an observed
// upstream status; 'unexpected-redirect' is an observed 3xx treated as a
// rejection - the observed status does not prove the first endpoint did not
// bill, so the attempt occupancy must be kept for reconciliation/reset even
// though unknown is false; 'network-error' and 'unknown' mean the upstream
// outcome is uncertain (unknown:true) and the attempt occupancy must be
// kept. A status of 0 (e.g. Response.error()) carries no observable HTTP
// status and is recorded as 'unknown', never as a known 'http' outcome.
type RequestOutcome = 'denied' | 'http' | 'unexpected-redirect' | 'network-error' | 'unknown';

interface RequestRecord {
  id: string;
  attemptId: string;
  denied: boolean;
  sent: boolean;
  outcome: RequestOutcome;
  status: number | null;
  unknown: boolean;
  errorMessage: string | null;
}

interface AttemptRecord {
  id: string;
  model: string;
  denied: boolean;
  settled?: { stopReason: string; errorMessage: string | null };
  // Conservative occupancy: true while the outcome is not a clean terminal
  // response (aborted, deferred, an exception, or any per-request outcome
  // that is still uncertain or not proven unbilled - an unexpected redirect
  // counts too, see the guard below). Card 5 recovery decides release vs
  // reconcile; the boundary never auto-releases these.
  retained: boolean;
  requests: RequestRecord[];
}

interface BoundaryConfig {
  deny?: (attempt: AttemptRecord) => boolean;
  denyRequest?: (request: RequestRecord) => boolean;
}

const settleFrom = (message: any): { stopReason: string; errorMessage: string | null } => ({
  stopReason: String(message.stopReason),
  errorMessage: message.errorMessage ?? null,
});

const markRetained = (rec: AttemptRecord, message: any) => {
  // Conservative occupancy: aborted/deferred terminals, any per-request
  // outcome that is still uncertain, or an unexpected redirect (observed
  // status, but no proof the first endpoint was not billed), keep the
  // reservation occupancy. A clean terminal after an uncertain send still
  // retains - the earlier send may have been billed. Card 5 recovery
  // decides release vs reconcile.
  rec.retained = rec.retained || message.stopReason === 'aborted' || message.stopReason === 'deferred' || rec.requests.some((r) => r.unknown || r.outcome === 'unexpected-redirect');
};

/**
 * Minimal two-layer transport wrapper: the candidate send boundary.
 *
 * Outer layer: every streamSimple/completeSimple call mints one durable
 * attempt id, is checked against the deny predicate, and - when allowed -
 * delegates to the real Models object while recording the terminal message
 * for settlement. Settlement is recorded BEFORE the terminal event is
 * forwarded to the consumer. A denied attempt never reaches the inner
 * Models, so the provider cannot be called.
 *
 * Inner layer (per HTTP request): the wrapper injects a guarded fetch
 * through options.fetch. Every real HTTP send the provider API makes -
 * including internal resends from retryProviderRequest or provider-specific
 * fallback loops - mints one request id under the durable attempt, is
 * checked against the denyRequest predicate, and only then reaches the real
 * transport. A denied request is answered with a non-retryable 403 response
 * and never invokes the real transport. (A bare throw is NOT a safe denial:
 * the SDK wraps fetch throws into a retryable connection error, so
 * retryProviderRequest would resend. See notes for the prototype finding.)
 * Every send forces `redirect: 'manual'`: a same-origin 307/308 would
 * otherwise replay the POST (or follow to another host) inside one guard
 * call without minting a fresh request id and reservation, bypassing the
 * guard. An observed 3xx is therefore treated as an unexpected rejection
 * (a non-retryable error response) and never followed. The observed 3xx
 * status is kept (outcome 'unexpected-redirect', unknown:false), but it
 * does not prove the first endpoint was not billed, so the attempt
 * occupancy is retained for later reconciliation/reset. Each request records
 * its outcome/status before the fetch returns or rethrows - local denials
 * stay distinct from upstream responses, a transport throw records an
 * uncertain (unknown) outcome that keeps the attempt occupancy even when a
 * retry later succeeds, and a status of 0 (e.g. Response.error()) is
 * unobservable, so it is also 'unknown' and keeps the occupancy rather
 * than being recorded as a known 'http' status.
 */
function wrapModels(models: any, config: BoundaryConfig = {}) {
  const attempts: AttemptRecord[] = [];
  let attemptCounter = 0;
  let requestCounter = 0;
  const mint = (model: any): AttemptRecord => {
    attemptCounter += 1;
    const rec: AttemptRecord = {
      id: `attempt-${attemptCounter}`, model: `${model.provider}/${model.id}`,
      denied: false, retained: false, requests: [],
    };
    attempts.push(rec);
    return rec;
  };
  const deniedStream = (model: any) => {
    const stream = createAssistantMessageEventStream();
    const message: any = {
      role: 'assistant', content: [], api: model.api ?? 'faux',
      provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'error',
      // Deliberately outside the durable retry classifier: a quota denial
      // is a local decision, it must fail the run, not burn retries.
      errorMessage: 'routing quota denied: no reservation for this attempt (routing-runtime test)',
      timestamp: Date.now(),
    };
    stream.push({ type: 'error', reason: 'error', error: message } as any);
    stream.end(message);
    return stream;
  };
  // Inject the per-request guard as options.fetch, wrapping the caller's
  // transport (tests pass a fake fetch; production passes none and the
  // global fetch is used). Providers that ignore or reject options.fetch
  // are not guard-provable and must be rejected by limited routes instead.
  const withGuardedFetch = (rec: AttemptRecord, options: any) => {
    const realTransport: any = options?.fetch ?? globalThis.fetch;
    const guardedFetch = async (input: any, init: any) => {
      requestCounter += 1;
      // A request that has not resolved yet is conservatively unknown; every
      // return/throw below replaces this with a concrete outcome first.
      const req: RequestRecord = {
        id: `${rec.id}/request-${requestCounter}`, attemptId: rec.id, denied: false, sent: false,
        outcome: 'unknown', status: null, unknown: true, errorMessage: null,
      };
      rec.requests.push(req);
      if (config.denyRequest?.(req)) {
        req.denied = true;
        req.outcome = 'denied';
        req.unknown = false;
        // Non-retryable denial that never touches the real transport.
        return new Response(JSON.stringify({
          error: { message: 'routing quota denied: no reservation for this request (routing-runtime test)', type: 'routing_quota_denied' },
        }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      req.sent = true;
      let response: any;
      try {
        // Force manual redirection: fetch follows redirects by default, so a
        // 307/308 would otherwise replay the POST (possibly to another host)
        // inside this single guard call without a new request id/reservation.
        // Merging into init also overrides a Request input's own redirect.
        response = await realTransport(input, { ...(init ?? {}), redirect: 'manual' });
      } catch (error) {
        // The transport threw after dispatch: the request may still have
        // reached the server and been billed. Record the uncertain outcome
        // before rethrowing, and keep the attempt occupancy conservatively.
        req.outcome = 'network-error';
        req.unknown = true;
        req.errorMessage = error instanceof Error ? error.message : String(error);
        rec.retained = true;
        throw error;
      }
      if (response == null || typeof response.status !== 'number' || response.status === 0) {
        // No observable HTTP status: status 0 (e.g. Response.error()) is an
        // opaque response, not a known HTTP status. The upstream outcome is
        // uncertain, so keep the attempt occupancy for reconciliation.
        req.outcome = 'unknown';
        req.unknown = true;
        rec.retained = true;
        return response;
      }
      req.status = response.status;
      if (response.status >= 300 && response.status < 400) {
        // An observed 3xx is an unexpected response for a provider API call:
        // treat it as a rejection, never follow it, and answer with a
        // non-retryable error so no unreserved resend can follow.
        req.outcome = 'unexpected-redirect';
        req.unknown = false;
        // The redirect status was observed, but that does not prove the
        // first endpoint was not billed. Keep the occupancy for later
        // reconciliation/reset; Card 5 decides release vs reconcile.
        rec.retained = true;
        return new Response(JSON.stringify({
          error: { message: `routing guard: unexpected redirect response (status ${response.status}) treated as rejection (routing-runtime test)`, type: 'routing_unexpected_redirect' },
        }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      req.outcome = 'http';
      req.unknown = false;
      return response;
    };
    return { ...(options ?? {}), fetch: guardedFetch };
  };
  const wrapped = new Proxy(models, {
    get(target: any, prop: string) {
      if (prop === 'streamSimple') {
        return (model: any, context: any, options: any) => {
          const rec = mint(model);
          if (config.deny?.(rec)) {
            rec.denied = true;
            return deniedStream(model);
          }
          const inner = target.streamSimple(model, context, withGuardedFetch(rec, options));
          const observed = createAssistantMessageEventStream();
          void (async () => {
            try {
              for await (const event of inner) {
                if ((event as any).type === 'done' || (event as any).type === 'error') {
                  // Settlement first, then the terminal event is forwarded.
                  const terminal: any = (event as any).message ?? (event as any).error;
                  rec.settled = settleFrom(terminal);
                  markRetained(rec, terminal);
                }
                observed.push(event);
              }
              const message: any = await inner.result();
              rec.settled ??= settleFrom(message);
              markRetained(rec, message);
              observed.end(message);
            } catch (error) {
              rec.settled ??= { stopReason: 'error', errorMessage: error instanceof Error ? error.message : String(error) };
              rec.retained = true;
              observed.end(inner.result ? await inner.result().catch(() => undefined) as any : undefined as any);
            }
          })();
          return observed;
        };
      }
      if (prop === 'completeSimple') {
        return async (model: any, context: any, options: any) => {
          const rec = mint(model);
          if (config.deny?.(rec)) {
            rec.denied = true;
            const stream = deniedStream(model);
            return await stream.result();
          }
          try {
            const message: any = await target.completeSimple(model, context, withGuardedFetch(rec, options));
            rec.settled = settleFrom(message);
            markRetained(rec, message);
            return message;
          } catch (error) {
            // A rejecting inner call still settles the boundary observation;
            // the unknown outcome keeps occupancy conservatively, and the
            // rejection propagates to the caller.
            rec.settled = { stopReason: 'error', errorMessage: error instanceof Error ? error.message : String(error) };
            rec.retained = true;
            throw error;
          }
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { models: wrapped as any, attempts };
}

function fauxSetup() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

function tempDirs() {
  return {
    home: mkdtempSync(join(tmpdir(), 'routing-rt-home-')),
    cwd: mkdtempSync(join(tmpdir(), 'routing-rt-cwd-')),
  };
}

const sseChunks = (chunks: any[]) =>
  chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
const sseChunk = (delta: any, finish: string | null) => ({
  id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 0, model: 'test-model',
  choices: [{ index: 0, delta, finish_reason: finish }],
});

// The same real openai-completions provider/model shell, behind a
// caller-supplied fake fetch, for transports that are not the 429-then-200
// retry shape used below (redirect and network-error cases).
function oaiProviderSetup(fakeFetch: any) {
  const modelDef: any = {
    id: 'test-model', name: 'Test', api: 'openai-completions', provider: 'test-oai',
    baseUrl: 'https://example.invalid/v1', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000, maxTokens: 4096,
  };
  const provider = createProvider({
    id: 'test-oai',
    auth: { apiKey: { name: 'Test', resolve: async () => ({ auth: {} }) } },
    models: [modelDef],
    api: { stream: openAiCompletionsStream, streamSimple: openAiCompletionsStreamSimple },
  } as any);
  const models = createModels();
  models.setProvider(provider);
  const model = models.getModel('test-oai', 'test-model')!;
  return { models, model };
}

// A real pi-ai API module (openai-completions) behind a fake injected fetch:
// no network, the "transport" is a counting stub. The first send answers 429
// (retryable for retryProviderRequest), the second answers an SSE stream, so
// one Models call issues two HTTP sends from inside the provider API.
function httpSetup() {
  let sends = 0;
  const fakeFetch = async (_input: any, _init: any) => {
    sends += 1;
    if (sends === 1) {
      return new Response(JSON.stringify({ error: { message: 'rate limit', type: 'rate_limit_error' } }), {
        status: 429, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(sseChunks([sseChunk({ content: 'hello' }, 'stop')]), {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    });
  };
  return { ...oaiProviderSetup(fakeFetch), fakeFetch, getSends: () => sends };
}

test('boundary: initial request and tool continuation are distinct attempts', async () => {
  const { home, cwd } = tempDirs();
  writeFileSync(join(cwd, 'note.txt'), 'hello-tool-world');
  const fx = fauxSetup();
  fx.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('read', { path: join(cwd, 'note.txt') })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('read it')]),
  ]);
  const boundary = wrapModels(fx.models);
  const session = await openSession({ home, cwd, models: boundary.models, model: fx.model, id: 'rt-attempts' } as any);
  try {
    const asked = await session.ask('read the note file');
    assert.equal(asked.status, 'ok');
    assert.equal(fx.faux.state.callCount, 2, 'one provider call per attempt');
    assert.equal(boundary.attempts.length, 2, 'initial request + tool continuation cross the boundary');
    const ids = boundary.attempts.map((a) => a.id);
    assert.equal(new Set(ids).size, ids.length, 'attempt ids are unique');
    assert.deepEqual(ids, ['attempt-1', 'attempt-2'], 'attempt ids are monotonic');
    assert.ok(boundary.attempts.every((a) => !a.denied && a.settled), 'every attempt settled at the boundary');
    assert.ok(boundary.attempts.every((a) => a.retained === false), 'clean stop/toolUse attempts release occupancy');
    assert.equal(boundary.attempts[0]!.settled!.stopReason, 'toolUse');
    assert.equal(boundary.attempts[1]!.settled!.stopReason, 'stop');
  } finally {
    await session.close();
  }
});

test('boundary: a denied reservation prevents the provider request', async () => {
  const { home, cwd } = tempDirs();
  const fx = fauxSetup();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('must never arrive')])]);
  const boundary = wrapModels(fx.models, { deny: () => true });
  const session = await openSession({ home, cwd, models: boundary.models, model: fx.model, id: 'rt-denied' } as any);
  try {
    const asked = await session.ask('please answer');
    assert.equal(asked.status, 'failed', 'a denied attempt fails the run instead of sending');
    assert.equal(fx.faux.state.callCount, 0, 'denied attempts never reach the provider');
    assert.equal(boundary.attempts.length, 1, 'exactly one denied attempt was recorded at the boundary');
    assert.ok(boundary.attempts.every((a) => a.denied), 'every attempt was denied before dispatch');
    assert.equal(fx.faux.getPendingResponseCount(), 1, 'the scripted response was never consumed');
  } finally {
    await session.close();
  }
});

test('boundary: a denied tool continuation fails the run and burns no durable retry', async () => {
  const { home, cwd } = tempDirs();
  writeFileSync(join(cwd, 'note.txt'), 'hello-tool-world');
  const fx = fauxSetup();
  fx.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('read', { path: join(cwd, 'note.txt') })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('continuation must never arrive')]),
  ]);
  const boundary = wrapModels(fx.models, { deny: (attempt) => attempt.id === 'attempt-2' });
  const session = await openSession({ home, cwd, models: boundary.models, model: fx.model, id: 'rt-deny-continuation' } as any);
  try {
    const asked = await session.ask('read the note file');
    assert.equal(asked.status, 'failed', 'the denied continuation fails the run');
    assert.equal(fx.faux.state.callCount, 1, 'only the first attempt reached the provider');
    assert.equal(boundary.attempts.length, 2, 'initial attempt plus exactly one denied continuation');
    assert.equal(boundary.attempts[0]!.denied, false);
    assert.equal(boundary.attempts[1]!.denied, true);
    assert.equal(fx.faux.getPendingResponseCount(), 1, 'the continuation response was never consumed');
  } finally {
    await session.close();
  }
});

test('boundary: a denied durable retry sends nothing and spends no retry', async () => {
  const { home, cwd } = tempDirs();
  const fx = fauxSetup();
  fx.faux.setResponses([
    fauxAssistantMessage([], { stopReason: 'error', errorMessage: '429 rate limit exceeded' }),
    fauxAssistantMessage([fauxText('retry must never arrive')]),
  ]);
  const boundary = wrapModels(fx.models, { deny: (attempt) => attempt.id === 'attempt-2' });
  const session = await openSession({ home, cwd, models: boundary.models, model: fx.model, id: 'rt-deny-retry' } as any);
  try {
    const asked = await session.ask('answer after a throttled first try');
    assert.equal(asked.status, 'failed', 'the denied retry fails the run');
    assert.equal(fx.faux.state.callCount, 1, 'the retry never reached the provider');
    assert.equal(boundary.attempts.length, 2, 'the 429 attempt plus exactly one denied retry attempt');
    assert.equal(boundary.attempts[0]!.settled!.stopReason, 'error');
    assert.equal(boundary.attempts[1]!.denied, true);
  } finally {
    await session.close();
  }
});

test('boundary: direct streamSimple calls are denied before the provider too', async () => {
  const fx = fauxSetup();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('unreachable')])]);
  const boundary = wrapModels(fx.models, { deny: () => true });
  const model = fx.models.getModel(fx.model.provider, fx.model.modelId)!;
  const stream = boundary.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, {});
  const message: any = await stream.result();
  assert.equal(fx.faux.state.callCount, 0);
  assert.equal(message.stopReason, 'error');
  assert.match(message.errorMessage, /quota denied/);
  assert.equal(boundary.attempts.length, 1);
  assert.equal(boundary.attempts[0]!.denied, true);
});

test('per-request guard: a denied internal resend never reaches the transport', async () => {
  const http = httpSetup();
  // The first HTTP send (429) is allowed so the provider API retries inside
  // this single streamSimple call; the guard denies the second send.
  const boundary = wrapModels(http.models, { denyRequest: (req) => req.id.endsWith('/request-2') });
  const stream = boundary.models.streamSimple(http.model, { messages: [{ role: 'user', content: 'hi' }] } as any, {
    apiKey: 'test', fetch: http.fakeFetch, maxRetries: 2,
  });
  const message: any = await stream.result();
  assert.equal(boundary.attempts.length, 1, 'one durable attempt, two inner HTTP sends');
  assert.equal(boundary.attempts[0]!.requests.length, 2, 'the guard saw both HTTP sends of the single call');
  const [first, second] = boundary.attempts[0]!.requests;
  assert.equal(first!.id, 'attempt-1/request-1');
  assert.equal(second!.id, 'attempt-1/request-2');
  assert.equal(first!.sent, true, 'the first send was allowed to the transport');
  assert.equal(first!.outcome, 'http', 'the allowed send records an observed upstream outcome');
  assert.equal(first!.status, 429);
  assert.equal(second!.denied, true, 'the resend was denied by the guard');
  assert.equal(second!.sent, false, 'the denied resend never reached the transport');
  assert.equal(second!.outcome, 'denied', 'a local denial stays distinct from an upstream response');
  assert.equal(second!.status, null);
  assert.equal(http.getSends(), 1, 'the real transport was invoked exactly once');
  assert.equal(message.stopReason, 'error', 'the denial surfaces as a terminal error');
  assert.match(message.errorMessage, /denied/);
  assert.equal(boundary.attempts[0]!.settled!.stopReason, 'error');
});

test('per-request guard: allowed inner resends are counted per HTTP request', async () => {
  const http = httpSetup();
  const boundary = wrapModels(http.models);
  const message: any = await boundary.models.completeSimple(http.model, { messages: [{ role: 'user', content: 'hi' }] } as any, {
    apiKey: 'test', fetch: http.fakeFetch, maxRetries: 2,
  });
  assert.equal(http.getSends(), 2, 'one completeSimple call issued two HTTP sends');
  assert.equal(boundary.attempts.length, 1, 'both sends belong to one durable attempt');
  assert.equal(boundary.attempts[0]!.requests.length, 2);
  const reqIds = boundary.attempts[0]!.requests.map((r) => r.id);
  assert.equal(new Set(reqIds).size, 2, 'each HTTP send has a unique request identity');
  assert.ok(boundary.attempts[0]!.requests.every((r) => r.sent && !r.denied && !r.unknown));
  assert.deepEqual(boundary.attempts[0]!.requests.map((r) => r.outcome), ['http', 'http']);
  assert.deepEqual(boundary.attempts[0]!.requests.map((r) => r.status), [429, 200], 'first send 429, internal retry 200');
  assert.equal(message.stopReason, 'stop');
  assert.equal(boundary.attempts[0]!.settled!.stopReason, 'stop');
});

test('per-request guard: redirects are never followed and never resend unreservedly', async () => {
  // 307/308 replay the POST to the redirect target: fetch would follow by
  // default, bypassing the guard. The guard forces redirect:'manual' and
  // converts an observed 3xx into a non-retryable rejection, so the target
  // is never sent and the transport is invoked exactly once.
  for (const redirectStatus of [307, 308]) {
    let sends = 0;
    const fakeFetch = async (_input: any, init: any) => {
      sends += 1;
      assert.equal(init?.redirect, 'manual', 'guard forces redirect: manual on every send');
      return new Response(JSON.stringify({ error: { message: 'moved', type: 'redirect' } }), {
        status: redirectStatus,
        headers: { 'content-type': 'application/json', location: 'https://example.invalid/redirected' },
      });
    };
    const { models, model } = oaiProviderSetup(fakeFetch);
    const boundary = wrapModels(models);
    const message: any = await boundary.models.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, {
      apiKey: 'test', fetch: fakeFetch, maxRetries: 2,
    });
    assert.equal(sends, 1, `status ${redirectStatus}: the transport was invoked exactly once, no follow-up send`);
    const attempt = boundary.attempts[0]!;
    assert.equal(attempt.requests.length, 1, 'the redirect minted no second request identity');
    assert.equal(attempt.requests[0]!.outcome, 'unexpected-redirect');
    assert.equal(attempt.requests[0]!.status, redirectStatus);
    assert.equal(attempt.requests[0]!.unknown, false, 'the redirect status was observed, so the outcome is known');
    assert.equal(attempt.retained, true, `status ${redirectStatus}: an observed redirect does not prove the first endpoint was not billed, so occupancy is retained for reconciliation/reset`);
    assert.equal(message.stopReason, 'error', 'the redirect surfaces as a terminal error');
    assert.match(message.errorMessage ?? '', /redirect/);
    assert.equal(attempt.settled!.stopReason, 'error');
  }
});

test('per-request guard: a network error after dispatch keeps occupancy even when a retry succeeds', async () => {
  // A transport throw after dispatch is an uncertain outcome (the request may
  // have reached the server and been billed). The SDK wraps it into a
  // retryable connection error and resends; the clean retry result must not
  // release the earlier uncertain occupancy.
  let sends = 0;
  const fakeFetch = async () => {
    sends += 1;
    if (sends === 1) {
      throw new Error('connection reset before response (routing-runtime test)');
    }
    return new Response(sseChunks([sseChunk({ content: 'hello' }, 'stop')]), {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    });
  };
  const { models, model } = oaiProviderSetup(fakeFetch);
  const boundary = wrapModels(models);
  const message: any = await boundary.models.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, {
    apiKey: 'test', fetch: fakeFetch, maxRetries: 2,
  });
  assert.equal(message.stopReason, 'stop', 'the retry recovers with a clean terminal');
  assert.equal(sends, 2, 'one failed send plus one retry send');
  assert.equal(boundary.attempts.length, 1);
  const requests = boundary.attempts[0]!.requests;
  assert.equal(requests.length, 2, 'both sends were recorded, including the failed one');
  assert.equal(requests[0]!.outcome, 'network-error');
  assert.equal(requests[0]!.unknown, true, 'a throw after dispatch is an uncertain outcome');
  assert.equal(requests[1]!.outcome, 'http');
  assert.equal(requests[1]!.status, 200);
  assert.equal(requests[1]!.unknown, false);
  assert.equal(boundary.attempts[0]!.settled!.stopReason, 'stop');
  assert.equal(boundary.attempts[0]!.retained, true, 'the uncertain first send keeps occupancy despite the later success');
});

test('per-request guard: a status-0 opaque response is unknown and keeps occupancy', async () => {
  // Response.error() carries status 0: no observable HTTP status, so it
  // must not be recorded as a known 'http' outcome. The send may still have
  // reached the server and been billed, so the outcome is unknown and the
  // attempt occupancy is retained for reconciliation/reset.
  let sends = 0;
  const fakeFetch = async () => {
    sends += 1;
    return Response.error();
  };
  const { models, model } = oaiProviderSetup(fakeFetch);
  const boundary = wrapModels(models);
  try {
    // The provider may surface the opaque response as a terminal error or
    // reject on it; the guard record below is the assertion target, not the
    // exact terminal shape.
    await boundary.models.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, {
      apiKey: 'test', fetch: fakeFetch, maxRetries: 0,
    });
  } catch {
    // A rejection still settles the boundary observation (see the guard
    // records asserted below), so it is not a test failure by itself.
  }
  assert.ok(sends >= 1, 'the transport was invoked at least once');
  assert.equal(boundary.attempts.length, 1);
  const attempt = boundary.attempts[0]!;
  assert.ok(attempt.requests.length >= 1, 'the status-0 send was recorded');
  for (const req of attempt.requests) {
    assert.equal(req.sent, true, 'the status-0 send reached the transport');
    assert.equal(req.outcome, 'unknown', 'status 0 is unobservable, not a known http outcome');
    assert.equal(req.unknown, true, 'a status-0 response leaves the upstream outcome uncertain');
    assert.equal(req.status, null, 'no HTTP status is observable for a status-0 response');
  }
  assert.equal(attempt.retained, true, 'the uncertain status-0 send keeps occupancy for reconciliation/reset');
});

test('boundary: settlement is recorded before the terminal event reaches the consumer', async () => {
  const fx = fauxSetup();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('settle first')])]);
  const boundary = wrapModels(fx.models);
  const model = fx.models.getModel(fx.model.provider, fx.model.modelId)!;
  const stream = boundary.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, {});
  let sawTerminal = false;
  let settledAtTerminal: unknown;
  for await (const event of stream) {
    if ((event as any).type === 'done' || (event as any).type === 'error') {
      sawTerminal = true;
      settledAtTerminal = boundary.attempts[0]?.settled;
    }
  }
  const message: any = await stream.result();
  assert.equal(message.stopReason, 'stop');
  assert.ok(sawTerminal, 'the consumer observed the terminal event');
  assert.ok(settledAtTerminal !== undefined, 'settlement was already recorded when the terminal event arrived');
});

test('boundary: a rejecting completeSimple still records settlement, then propagates', async () => {
  const fakeModels: any = {
    completeSimple: async () => {
      throw new Error('inner boom (routing-runtime test)');
    },
    streamSimple: () => {
      throw new Error('not used');
    },
  };
  const boundary = wrapModels(fakeModels);
  const model: any = { provider: 'fake', id: 'm', api: 'faux' };
  await assert.rejects(() => boundary.models.completeSimple(model, { messages: [] }, {}), /inner boom/);
  assert.equal(boundary.attempts.length, 1);
  assert.equal(boundary.attempts[0]!.settled!.stopReason, 'error');
  assert.match(boundary.attempts[0]!.settled!.errorMessage ?? '', /inner boom/);
  assert.equal(boundary.attempts[0]!.retained, true, 'an unknown outcome keeps occupancy conservatively');
});

test('boundary: an aborted attempt settles as aborted and keeps its occupancy', async () => {
  // Slow faux stream so the abort lands mid-flight, after the request was
  // sent (callCount 1) but before the terminal message.
  const faux = fauxProvider({ tokensPerSecond: 10 } as any);
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText('a long enough answer that streams in several chunks')])]);
  const boundary = wrapModels(models);
  const model = models.getModel('faux', 'faux-1')!;
  const controller = new AbortController();
  const stream = boundary.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { signal: controller.signal });
  const result = stream.result() as Promise<any>;
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const message: any = await result;
  const fx = { faux };
  assert.equal(fx.faux.state.callCount, 1, 'the request was already sent before the abort');
  assert.equal(message.stopReason, 'aborted');
  assert.equal(boundary.attempts.length, 1);
  assert.equal(boundary.attempts[0]!.settled!.stopReason, 'aborted');
  assert.equal(boundary.attempts[0]!.retained, true, 'sent-but-aborted occupancy is kept, not auto-released');
});

test('boundary: deferred submission settles as deferred; fetchDeferred passes through with no new attempt', async () => {
  const faux = fauxProvider({ deferred: { pendingFetches: 0 } } as any);
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText('deferred answer')])]);
  const boundary = wrapModels(models);
  const model = models.getModel('faux', 'faux-1')!;
  const submitted: any = await boundary.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { deferred: true }).result();
  assert.equal(submitted.stopReason, 'deferred');
  assert.equal(boundary.attempts.length, 1);
  assert.equal(boundary.attempts[0]!.settled!.stopReason, 'deferred');
  assert.equal(boundary.attempts[0]!.retained, true, 'deferred occupancy stays until the final fetch settles');
  const finalMessage: any = await boundary.models.fetchDeferred(model, submitted.deferred);
  assert.equal(finalMessage.stopReason, 'stop');
  assert.equal(faux.state.deferredFetchCount, 1, 'fetchDeferred reached the provider');
  assert.equal(boundary.attempts.length, 1, 'fetchDeferred is outside the initial-settlement boundary');
});

test('boundary: success, error and 429-shaped responses are observable for settlement, retries are new attempts', async () => {
  const { home, cwd } = tempDirs();
  const fx = fauxSetup();
  fx.faux.setResponses([
    fauxAssistantMessage([], { stopReason: 'error', errorMessage: '429 rate limit exceeded' }),
    fauxAssistantMessage([fauxText('recovered')]),
  ]);
  const boundary = wrapModels(fx.models);
  const session = await openSession({ home, cwd, models: boundary.models, model: fx.model, id: 'rt-429' } as any);
  try {
    const asked = await session.ask('answer after a throttled first try');
    assert.equal(asked.status, 'ok', 'the durable retry recovers from a 429-shaped error');
    assert.equal(fx.faux.state.callCount, 2, 'initial attempt plus one durable retry');
    assert.equal(boundary.attempts.length, 2, 'the retry crossed the boundary as its own attempt');
    assert.notEqual(boundary.attempts[0]!.id, boundary.attempts[1]!.id, 'retry attempt has a distinct identity');
    assert.equal(boundary.attempts[0]!.settled!.stopReason, 'error');
    assert.match(boundary.attempts[0]!.settled!.errorMessage ?? '', /429/);
    assert.equal(boundary.attempts[1]!.settled!.stopReason, 'stop');
  } finally {
    await session.close();
  }
});

test('boundary: reopening a completed store re-dispatches nothing and mints fresh attempt ids', async () => {
  const { home, cwd } = tempDirs();
  const fx = fauxSetup();
  fx.faux.setResponses([
    fauxAssistantMessage([fauxText('first answer')]),
    fauxAssistantMessage([fauxText('second answer')]),
  ]);
  const boundary = wrapModels(fx.models);
  const first = await openSession({ home, cwd, models: boundary.models, model: fx.model, id: 'rt-reopen' } as any);
  const asked1 = await first.ask('first question');
  assert.equal(asked1.status, 'ok');
  assert.equal(fx.faux.state.callCount, 1);
  await first.close();

  const reopened = await openSession({ home, cwd, models: boundary.models, model: fx.model, id: 'rt-reopen' } as any);
  try {
    assert.equal(fx.faux.state.callCount, 1, 'recovery of a completed store sends no provider request');
    assert.equal(boundary.attempts.length, 1, 'no new attempt is minted by the reopen itself');
    const asked2 = await reopened.ask('second question');
    assert.equal(asked2.status, 'ok');
    assert.equal(fx.faux.state.callCount, 2);
    assert.equal(boundary.attempts.length, 2);
    assert.notEqual(boundary.attempts[0]!.id, boundary.attempts[1]!.id, 'the new turn is a new attempt, not a replay claim');
  } finally {
    await reopened.close();
  }
});

test('hooks: a throwing beforeRequest cannot deny the request (hooks are not a send boundary)', async () => {
  const { home, cwd } = tempDirs();
  const fx = fauxSetup();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('hook proof answer')])]);
  const hookCalls = { beforeRequest: 0, beforeProviderRequest: 0 };
  const observed: any[] = [];
  const ext = defineExtension({
    name: 'routing-hook-proof',
    hooks: [
      hook(GenerationTask, {
        beforeRequest: () => {
          hookCalls.beforeRequest += 1;
          throw new Error('deny: no reservation (hook proof)');
        },
        beforeProviderRequest: () => {
          hookCalls.beforeProviderRequest += 1;
          throw new Error('deny: no reservation (hook proof)');
        },
        afterResponse: (message: any) => {
          observed.push(message);
        },
      }),
    ],
  });
  const registry = createRegistry();
  registry.install(ext);
  const harness = await Harness.open(
    await openNodeSqliteStorage(join(home, 'direct.sqlite')),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? cwd }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY, enabled: false } },
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    const conv: any = await harness.createConversation(
      { ownership: 'independent', agent: { model: fx.model, extensions: [ext] } } as any,
      BACKGROUND_CONTEXT,
    );
    harness.resume();
    await conv.submit({ type: 'input', content: 'answer me' } as any, BACKGROUND_CONTEXT);
    await harness.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(hookCalls.beforeRequest >= 1, 'beforeRequest ran for the attempt');
    // Source-verified (scheduler.js hooks.each reports and continues; the
    // faux stream never calls onPayload): the count is asserted exactly so
    // a future runtime that starts triggering this hook cannot pass silently.
    assert.equal(hookCalls.beforeProviderRequest, 0, 'the faux stream never triggers beforeProviderRequest');
    assert.equal(fx.faux.state.callCount, 1, 'the request went out despite the throwing hook: hooks.each reports and continues');
    assert.equal(observed.length, 1, 'afterResponse did observe the terminal message');
    assert.equal(observed[0].stopReason, 'stop');
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});
