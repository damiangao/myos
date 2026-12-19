// Card 5 durable dispatch tests (offline): per-provider-request quota
// enforcement through the guarded fetch, physical selection + decision
// metadata for foreground delegates and recipe nodes, replay reuse without
// duplicate claims, and unchanged unbound paths.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, createProvider, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { streamSimple as oaiStreamSimple, stream as oaiStream } from '@earendil-works/pi-ai/api/openai-completions';
import { SqliteGovernor } from '../../src/route-core/sqlite-governor.ts';
import { wrapModelsWithRouting, createRoutingModelsRegistry } from '../../src/harness/routing.ts';
import { planDelegateRequests, type DelegateRuntime } from '../../src/harness/delegate.ts';
import { openSession } from '../../src/harness/session.ts';
import type { Profile } from '../../src/harness/profile.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'routing-dispatch-'));
const decision = (over: any = {}) => ({
  route: 'worker-route', offer: 'free-offer', provider: 'test-oai', account: 'a1',
  model: 'test-model', thinking: 'off', price: { input: 0.1, output: 0.5 }, priceFactor: 1,
  policyRev: 'rev-1', limit: 'free', reasons: ['selected: ok'], ...over,
});

function httpModels(fakeFetch: any) {
  const modelDef: any = {
    id: 'test-model', name: 'Test', api: 'openai-completions', provider: 'test-oai',
    baseUrl: 'https://example.invalid/v1', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
  };
  const provider = createProvider({
    id: 'test-oai', auth: { apiKey: { name: 'Test', resolve: async () => ({ auth: { apiKey: 'test-key' } }) } },
    models: [modelDef], api: { stream: oaiStream, streamSimple: oaiStreamSimple },
  } as any);
  const models = createModels();
  models.setProvider(provider);
  return { models, model: models.getModel('test-oai', 'test-model')! };
}

const sse = (chunks: any[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
const chunk = (delta: any, finish: string | null) => ({
  id: 'c', object: 'chat.completion.chunk', created: 0, model: 'test-model',
  choices: [{ index: 0, delta, finish_reason: finish }],
});

test('guarded fetch reserves per HTTP request: a 429 send counts and its resend is denied by quarantine', async () => {
  let sends = 0;
  const fakeFetch = async () => {
    sends += 1;
    if (sends === 1) return new Response(JSON.stringify({ error: { message: 'rate limit', type: 'rate_limit_error' } }), { status: 429, headers: { 'content-type': 'application/json' } });
    return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { models, model } = httpModels(fakeFetch);
  const governor = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } },
    now: () => new Date('2026-12-21T12:00:00Z').getTime(),
  });
  const registry = createRoutingModelsRegistry();
  registry.bindings.push({ decision: decision(), governor, requestIdPrefix: 'dispatch-1', limit: 'free' });
  const wrapped = wrapModelsWithRouting(models, registry);
  const message: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { apiKey: 't', fetch: fakeFetch, maxRetries: 2 });
  assert.equal(message.stopReason, 'error', 'the resend is denied after the 429 quarantine, failing closed');
  assert.equal(sends, 1, 'the denied resend never reached the transport');
  const snap = governor.snapshot({ limit: 'free' });
  assert.equal(snap.limits.free.dailyUsed, 1, 'the 429 send was reserved and settled in the governor');
  assert.ok(snap.limits.free.quarantineUntil !== undefined, 'the 429 quarantined the limit');
  governor.close();
});

test('real foreground delegate: routed child provider request counts once, parent does not', async () => {
  // Real path through openSession + delegate tool (not two direct calls):
  // the parent runs on faux, the routed child runs on the guarded
  // openai-completions transport, and only the child's send is counted.
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'child answer' }, 'stop')]), { status: 200, headers: { 'content-type': 'text/event-stream' } }); };
  const home = tmp(); const cwd = tmp();
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const http = httpModels(fakeFetch);
  const models = http.models;
  models.setProvider(faux.provider);
  const profile: Profile = {
    profile: 1, id: 'dispatch-fg',
    tiers: { weak: { provider: 'faux', model: 'weak-model', thinking: 'low' }, strong: { provider: 'faux', model: 'strong-model', thinking: 'high' }, local: null },
    judge: { provider: 'faux', model: 'strong-model' },
    roles: { worker: { route: 'worker-route' } },
  } as Profile;
  const tasks = [{ id: 'a', task: 'routed child task', role: 'worker' }];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate', { tasks }, { id: 'd1' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('parent done')]),
  ]);
  const governor = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 100, dailyResetTimezone: 'UTC' } },
    now: () => new Date('2026-12-21T12:00:00Z').getTime(),
  });
  const { registerRoutingBinding, unregisterRoutingBinding, runWithRoutingScope } = await import('../../src/harness/routing.ts');
  const { resolveDelegateRoute: resolveRouteFn } = await import('../../src/harness/delegate.ts');
  const rt: DelegateRuntime = {
    models, cwd,
    resolveTier: (tier: any) => ({ provider: 'faux', modelId: tier === 'strong' ? 'strong-model' : 'weak-model', thinking: 'low' }),
    resolveRoute: (req: any) => resolveRouteFn(req, {
      profile,
      routingResolve: (name: string) => ({
        ok: true, diagnostics: [],
        decision: { status: 'selected', route: name, offer: 'free-offer', provider: 'test-oai', providerId: 'test-oai', account: 'a1', model: 'test-model', thinking: 'off', priceFactor: 1, policyRev: 'rev-fg', candidateIndex: 0, limit: 'free', reasons: [{ kind: 'selected', code: 'selected', message: 'ok' }], warnings: [] } as any,
      }),
    }),
    withRoutingDecision: async (d: any, fn: any, ctx?: any) => {
      const binding: any = { decision: d, governor, requestIdPrefix: ctx?.slotKey ?? 'fg', limit: 'free', scopeId: ctx?.slotKey ?? 'fg' };
      registerRoutingBinding(binding);
      try { return await runWithRoutingScope(binding.scopeId, fn); } finally { unregisterRoutingBinding(binding); }
    },
  };
  let session: any;
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = fakeFetch;
  const s = await openSession({
    home, cwd, models, model: { provider: 'faux', modelId: 'weak-model' },
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
  } as any);
  session = s;
  try {
    const asked = await s.ask('please delegate');
    assert.equal(asked.status, 'ok');
    assert.equal(sends, 1, 'exactly one routed child provider send');
    assert.equal(governor.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'only the routed child send is counted');
    assert.equal(faux.state.callCount, 2, 'parent turns only (delegate tool + follow-up)');
  } finally { (globalThis as any).fetch = realFetch; await s.close(); governor.close(); }
});

test('a denied reservation prevents the provider call entirely', async () => {
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200 }); };
  const { models, model } = httpModels(fakeFetch);
  const governor = new SqliteGovernor({
    dbPath: join(tmp(), 'q.sqlite'),
    limits: { free: { provider: 'test-oai', account: 'a1', scope: 'account', rpm: 100, daily: 1, dailyResetTimezone: 'UTC' } },
    now: () => new Date('2026-12-21T12:00:00Z').getTime(),
  });
  governor.reserve({ requestId: 'someone-else', limit: 'free' }); // exhaust the only slot
  const registry = createRoutingModelsRegistry();
  registry.bindings.push({ decision: decision(), governor, requestIdPrefix: 'dispatch-2', limit: 'free' });
  const wrapped = wrapModelsWithRouting(models, registry);
  const message: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { apiKey: 't', fetch: fakeFetch, maxRetries: 0 });
  assert.equal(sends, 0, 'denied sends never reach the transport');
  assert.equal(message.stopReason, 'error');
  assert.match(message.errorMessage, /denied/);
  governor.close();
});

test('unbound models pass through untouched (no registry, no governor)', async () => {
  let sends = 0;
  const fakeFetch = async () => { sends += 1; return new Response(sse([chunk({ content: 'hi' }, 'stop')]), { status: 200 }); };
  const { models, model } = httpModels(fakeFetch);
  const wrapped = wrapModelsWithRouting(models, createRoutingModelsRegistry());
  const message: any = await wrapped.completeSimple(model, { messages: [{ role: 'user', content: 'hi' }] } as any, { apiKey: 't', fetch: fakeFetch });
  assert.equal(message.stopReason, 'stop');
  assert.equal(sends, 1);
});

test('replay reuse: stored decision wins even when fresh resolution would fail', () => {
  const stored = {
    provider: 'faux', modelId: 'strong-model', thinking: 'high', modelName: 'worker-route',
    viaRoute: true, decision: decision({ provider: 'faux', model: 'strong-model', limit: undefined }),
  } as any;
  const rt: DelegateRuntime = {
    models: undefined as any, cwd: '/tmp',
    resolveTier: () => undefined,
    resolveRoute: () => ({ ok: false, error: 'quota exhausted now' }),
  };
  const req: any = { task: 't', id: 'a', role: 'worker', structured: true };
  const planned = planDelegateRequests([req], rt, { reuse: (_r, i) => (i === 0 ? stored : undefined) });
  assert.deepEqual(planned.errors, []);
  assert.equal(planned.plans[0]!.ref!.modelId, 'strong-model');
  assert.equal(planned.plans[0]!.decision!.offer, 'free-offer');
  // Without reuse, the same fresh resolution fails closed.
  const fresh = planDelegateRequests([req], rt);
  assert.equal(fresh.errors.length, 1);
});

test('foreground delegate dispatch selects the physical model and records decision metadata', async () => {
  const home = tmp(); const cwd = tmp();
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const profile: Profile = {
    profile: 1, id: 'dispatch-test',
    tiers: {
      weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
      strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
      local: null,
    },
    judge: { provider: 'faux', model: 'strong-model' },
    roles: { worker: { route: 'worker-route' } },
  } as Profile;
  const tasks = [{ id: 'a', task: 'routed child task', role: 'worker' }];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate', { tasks }, { id: 'd1' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('child answer')]),
    fauxAssistantMessage([fauxText('parent done')]),
  ]);
  const { resolveDelegateRoute } = await import('../../src/harness/delegate.ts');
  const rt: DelegateRuntime = {
    models, cwd,
    resolveTier: (tier) => tier === 'strong'
      ? { provider: 'faux', modelId: 'strong-model', thinking: 'high' }
      : { provider: 'faux', modelId: 'weak-model', thinking: 'low' },
    resolveRoute: (req) => resolveDelegateRoute(req, {
      profile,
      routingResolve: (name) => ({
        ok: true, diagnostics: [],
        decision: {
          status: 'selected', route: name, offer: 'strong-offer', provider: 'faux', account: 'a',
          model: 'strong-model', thinking: 'high', price: { input: 0.3, output: 1.2 }, priceFactor: 0.5,
          policyRev: 'rev-dispatch', candidateIndex: 0,
          reasons: [{ kind: 'selected', code: 'selected', message: 'selected strong-offer' }], warnings: [],
        } as any,
      }),
    }),
    withRoutingDecision: async (_d, fn) => fn(),
  };
  let session: any;
  const s = await openSession({
    home, cwd, models, model: { provider: 'faux', modelId: 'weak-model' },
    policy: { delegate: () => ({ run: (rq: any, r: any, context: any, toolApi: any) => session!.delegate(rq, r, context, toolApi), rt }) },
  } as any);
  session = s;
  try {
    const asked = await s.ask('please delegate');
    assert.equal(asked.status, 'ok');
    assert.equal(faux.state.callCount, 3, 'parent + routed child + parent follow-up');
    // Delegate events live in the event store under the delegate run id.
    const { EventStore } = await import('../../src/store/events.ts');
    const store = new EventStore(home);
    const all = store.runs().flatMap((id: string) => store.readRun(id));
    const payload = JSON.stringify(all);
    assert.match(payload, /strong-offer/, 'decision metadata is recorded on the delegate event');
    assert.match(payload, /rev-dispatch/);
    assert.match(payload, /strong-model/, 'the physical model is recorded, not the route name');
  } finally { await s.close(); }
});

test('recipe node with.route resolves the physical model and returns decision metadata', async () => {
  const home = tmp(); const cwd = tmp();
  const faux = fauxProvider({ models: [{ id: 'weak-model' }, { id: 'strong-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText('recipe answer')])]);
  const profile: Profile = {
    profile: 1, id: 'recipe-test',
    tiers: {
      weak: { provider: 'faux', model: 'weak-model', thinking: 'low' },
      strong: { provider: 'faux', model: 'strong-model', thinking: 'high' },
      local: null,
    },
    judge: { provider: 'faux', model: 'strong-model' },
  } as Profile;
  await import('../../src/runtime/agent-impl.ts');
  const { get } = await import('../../src/runtime/impls.ts');
  const impl = get('agent.session@1')!;
  const out: any = await impl.run({
    state: {}, tier: undefined,
    with: { route: 'worker-route', prompt: 'do the thing' },
    ctx: {
      models, profile, home, cwd,
      routing: {
        resolve: (name: string) => ({
          ok: true,
          decision: {
            status: 'selected', route: name, offer: 'strong-offer', provider: 'faux', account: 'a',
            model: 'strong-model', thinking: 'high', price: { input: 0.3, output: 1.2 }, priceFactor: 0.5,
            policyRev: 'rev-recipe', candidateIndex: 0, reasons: [], warnings: [],
          },
        }),
        runtimeFor: () => ({
          governor: new SqliteGovernor({ dbPath: join(home, 'q.sqlite'), limits: {}, now: () => Date.now() }),
          policy: {},
        }),
      },
    },
  } as any);
  assert.equal(out.out, 'recipe answer');
  assert.equal(out.decision.offer, 'strong-offer');
  assert.equal(out.decision.model, 'strong-model');
  assert.equal(out.policy_rev, 'rev-recipe');
  assert.equal(faux.state.callCount, 1);
});

test('recipe node with an exhausted configured route fails instead of falling back', async () => {
  const home = tmp(); const cwd = tmp();
  const faux = fauxProvider({ models: [{ id: 'weak-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const profile: Profile = {
    profile: 1, id: 'recipe-test-2',
    tiers: { weak: { provider: 'faux', model: 'weak-model' }, strong: { provider: 'faux', model: 'weak-model' }, local: null },
    judge: { provider: 'faux', model: 'weak-model' },
  } as Profile;
  await import('../../src/runtime/agent-impl.ts');
  const { get } = await import('../../src/runtime/impls.ts');
  const impl = get('agent.session@1')!;
  await assert.rejects(
    () => impl.run({
      state: {}, tier: undefined, with: { route: 'worker-route', prompt: 'x' },
      ctx: { models, profile, home, cwd, routing: { resolve: () => ({ ok: false, error: 'route worker-route 没有可用候选' }) } },
    } as any),
    /没有可用候选/,
  );
  assert.equal(faux.state.callCount, 0, 'no fallback model was called');
});
