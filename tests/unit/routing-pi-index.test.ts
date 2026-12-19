// Pi extension handler tests (offline): dispatch-boundary observation
// handling and /routes selection categories, driven through the real
// extension factory with a fake host. The factory is loaded with an
// isolated agent directory and the fixture policy, so no real agent
// directory, credential, or network is involved.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import extension from '../../src/pi-route/index.ts';

const MAP = { off: 'off', low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function physical(id: string) {
  return { provider: 'fake', id, api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...MAP } };
}

async function createHarness(t: { after: (fn: () => void) => void }) {
  const base = mkdtempSync(join(tmpdir(), 'pi-route-index-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const agentDir = join(base, 'agent');
  const cwd = join(base, 'project');
  const policyPath = fileURLToPath(new URL('../fixtures/pi-routing/policy.yaml', import.meta.url));
  // The fixture policy must exist for the factory to load; the harness
  // only reads it as the routing policy, never as a credential source.
  assert.ok(readFileSync(policyPath, 'utf8').includes('route'));
  const saved: Record<string, string | undefined> = {};
  for (const name of ['PI_CODING_AGENT_DIR', 'PI_ROUTE_POLICY', 'PI_ROUTE_DEFAULT_COOLDOWN_MS']) {
    saved[name] = process.env[name];
  }
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_ROUTE_POLICY = policyPath;
  process.env.PI_ROUTE_DEFAULT_COOLDOWN_MS = '60000';
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const virtualModels = new Map<string, { route: (request: unknown, ctx: unknown) => unknown }>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const pi = {
    registerVirtualModel: (def: { id: string; route: (request: unknown, ctx: unknown) => unknown }) => {
      virtualModels.set(def.id, def);
    },
    registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, def);
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler);
    },
  };
  (extension as (pi: unknown) => void)(pi);

  const modelRegistry = {
    find: (provider: string, id: string) => (provider === 'fake' && ['a', 'b', 'c'].includes(id) ? physical(id) : undefined),
    hasConfiguredAuth: (_model: unknown) => true,
  };
  const routeCtx = {
    sessionManager: { getSessionId: () => 'test-session' },
    modelRegistry,
    cwd,
  };
  const callRoute = (name: string, request: unknown) => {
    const def = virtualModels.get(name);
    assert.ok(def, `virtual model route/${name} must be registered`);
    return def.route(request, routeCtx) as { model: { id: string }; state?: unknown };
  };
  const routesText = async (model: unknown, branch: unknown[] = []) => {
    const notifies: string[] = [];
    const ctx = {
      model,
      thinkingLevel: 'high',
      sessionManager: { getSessionId: () => 'test-session', getBranch: () => branch },
      ui: { notify: (message: string) => { notifies.push(message); } },
      cwd,
      hasUI: false,
    };
    const command = commands.get('routes');
    assert.ok(command, 'routes command must be registered');
    await command.handler('', ctx);
    return notifies.join('\n');
  };
  return { handlers, callRoute, routesText };
}

// R3: selecting a pinned model is not a dispatch. A duplicate finished-
// message notification for the same failure, arriving after the selection
// but before any dispatch, must stay deduplicated instead of being
// re-recorded with the default cooldown.
test('model selection without a dispatch does not reset the failure observation', async (t) => {
  const { handlers, callRoute } = await createHarness(t);
  const failedMessage = {
    role: 'assistant', provider: 'fake', model: 'a', api: 'openai-completions',
    stopReason: 'error', errorMessage: '429 rate limit exceeded', content: [],
  };
  handlers.get('after_provider_response')?.({ status: 429, headers: { 'retry-after': '1' } });
  handlers.get('message_end')?.({ message: failedMessage });
  // The user pins the failed model, but no request is sent yet.
  handlers.get('model_select')?.(
    { model: { provider: 'fake', id: 'a', api: 'openai-completions' } },
    { sessionManager: { getSessionId: () => 'test-session' } },
  );
  // The 1s header window lapses while the observation must survive.
  await sleep(1200);
  // A duplicate notification for the same failure arrives without a header.
  handlers.get('message_end')?.({ message: failedMessage });
  const out = callRoute('code', { reason: 'user', thinkingLevel: 'off', state: undefined, previous: undefined, failed: undefined });
  assert.equal(out.model.id, 'a', 'the same failure must not be re-cooled with the default after a mere selection');
});

// R5: a session-tree switch ends the attribution of the cached route
// decision, even when the new branch state matches every compared field.
test('a session-tree switch drops the cached route decision', async (t) => {
  const { handlers, callRoute, routesText } = await createHarness(t);
  const out = callRoute('code', { reason: 'user', thinkingLevel: 'off', state: undefined, previous: undefined, failed: undefined });
  const branch = [{
    type: 'custom', customType: 'pi.virtual-model-state',
    data: { provider: 'route', modelId: 'code', state: out.state },
  }];
  const routeModel = { provider: 'route', id: 'code', api: 'pi-virtual' };
  const before = await routesText(routeModel, branch);
  assert.match(before, /decision:/, 'the decision must be shown on its own branch');
  // A real host emits session_tree on a tree switch. When the handler is
  // missing the cached decision is still shown, which is the failure.
  handlers.get('session_tree')?.({ type: 'session_tree', newLeafId: 'other-branch', oldLeafId: 'first-branch' });
  const after = await routesText(routeModel, branch);
  assert.doesNotMatch(after, /decision:/, 'a tree switch must not let another branch borrow this decision');
  assert.match(after, /branch: offer=/, 'the branch state itself remains shown');
});

// R5: /routes must distinguish routed, pinned physical, other virtual,
// and unselected states instead of merging the last two.
test('/routes distinguishes routed, pinned, other-virtual, and unselected states', async (t) => {
  const { routesText } = await createHarness(t);
  const pinned = await routesText({ provider: 'fake', id: 'a', api: 'openai-completions' });
  assert.match(pinned, /pinned: fake\/a/);
  const otherVirtual = await routesText({ provider: 'fake', id: 'v', api: 'pi-virtual' });
  assert.match(otherVirtual, /different virtual model/);
  assert.match(otherVirtual, /fake\/v/);
  assert.doesNotMatch(otherVirtual, /no route selected/);
  const none = await routesText(undefined);
  assert.match(none, /no route selected/);
  const routed = await routesText({ provider: 'route', id: 'code', api: 'pi-virtual' });
  assert.match(routed, /route\/code/);
  assert.doesNotMatch(routed, /different virtual model/);
});
