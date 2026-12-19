/**
 * Offline smoke for the standalone Pi model-routing extension.
 *
 * Drives the installed pi-coding-agent CLI in RPC mode (real host, real
 * request loop) against a scripted fake provider. No network, no real
 * credentials, no MYOS processes. Every run uses a fresh temporary agent
 * directory, session directory, work directory, and whitelisted environment.
 *
 * Node strips TypeScript types for the fixture/extension files, so the Pi
 * subprocess loads .ts extensions through its own jiti loader.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const piCli = join(repo, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js');
const fakeProvider = join(repo, 'tests', 'fixtures', 'pi-routing', 'fake-provider.ts');
const routeExtension = join(repo, 'src', 'pi-route', 'index.ts');
const basePolicy = readFileSync(join(repo, 'tests', 'fixtures', 'pi-routing', 'policy.yaml'), 'utf8');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` -- ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dispatchLog = (logFile) => {
  try {
    return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};
const assistants = (messages) => (messages ?? []).filter((m) => m.role === 'assistant');
const lastAssistant = (messages) => {
  const list = assistants(messages);
  return list[list.length - 1];
};

class RpcClient {
  constructor(child) {
    this.child = child;
    this.buffer = '';
    this.pending = new Map();
    this.notify = [];
    this.uiWaiters = [];
    this.settledWaiters = [];
    this.stderr = '';
    this.seq = 0;
    this.autoConfirm = true;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#pump(chunk));
    child.stderr.on('data', (chunk) => { this.stderr += chunk; });
  }
  #pump(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === 'response' && rec.id && this.pending.has(rec.id)) {
        const done = this.pending.get(rec.id);
        this.pending.delete(rec.id);
        done(rec);
      } else if (rec.type === 'extension_ui_request' && rec.method === 'notify') {
        this.notify.push(rec);
        this.uiWaiters.splice(0).forEach((w) => w(rec));
      } else if (rec.type === 'extension_ui_request' && rec.method === 'confirm') {
        // The smoke script plays the user; autoConfirm=false simulates Cancel.
        this.child.stdin.write(`${JSON.stringify({ type: 'extension_ui_response', id: rec.id, confirmed: this.autoConfirm })}\n`);
      } else if (rec.type === 'agent_settled') {
        this.settledWaiters.splice(0).forEach((w) => w(rec));
      }
    }
  }
  async command(type, extra = {}) {
    const id = `req-${++this.seq}`;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 30_000);
      this.pending.set(id, (r) => { clearTimeout(timer); resolvePromise(r); });
      this.child.stdin.write(`${JSON.stringify({ id, type, ...extra })}\n`);
    });
  }
  async prompt(message) {
    return this.command('prompt', { message });
  }
  waitSettled(timeoutMs = 30_000) {
    return Promise.race([
      new Promise((r) => this.settledWaiters.push(r)),
      sleep(timeoutMs).then(() => { throw new Error('timeout waiting for agent_settled'); }),
    ]);
  }
  async waitNotifyContains(text, timeoutMs = 15_000) {
    const pred = (rec) => typeof rec.message === 'string' && rec.message.includes(text);
    const hit = this.notify.find(pred);
    if (hit) return hit;
    return Promise.race([
      new Promise((r) => this.uiWaiters.push(r)),
      sleep(timeoutMs).then(() => { throw new Error(`timeout waiting for notify containing ${text}`); }),
    ]);
  }
  async close() {
    try { this.child.stdin.end(); } catch { /* already closed */ }
    return new Promise((r) => {
      const t = setTimeout(() => { try { this.child.kill('SIGKILL'); } catch { /* gone */ } r(); }, 5000);
      this.child.once('exit', () => { clearTimeout(t); r(); });
    });
  }
  async messages() {
    const res = await this.command('get_messages');
    return res.data?.messages ?? [];
  }
}

async function startRun({ title, scenario, policy = basePolicy, loadRoute = true, retryEnabled = true, retryBaseDelayMs = 10, retryMaxDelayMs = 50, envExtras = {} }) {
  const base = mkdtempSync(join(tmpdir(), 'pi-route-smoke-'));
  const agentDir = join(base, 'agent');
  const sessionDir = join(base, 'sessions');
  const cwd = join(base, 'project');
  const logFile = join(base, 'dispatches.jsonl');
  const policyFile = join(base, 'policy.yaml');
  const settingsFile = join(agentDir, 'settings.json');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(policyFile, policy, 'utf8');
  writeFileSync(settingsFile, `${JSON.stringify({
    retry: { enabled: retryEnabled, maxRetries: 2, baseDelayMs: retryBaseDelayMs, maxAgentDelayMs: retryMaxDelayMs, provider: { maxRetries: 0 } },
    compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 200 },
  }, null, 2)}\n`, 'utf8');
  writeFileSync(logFile, '', 'utf8');
  const env = {
    PATH: process.env.PATH,
    HOME: base,
    XDG_CONFIG_HOME: join(base, 'config'),
    XDG_DATA_HOME: join(base, 'data'),
    XDG_CACHE_HOME: join(base, 'cache'),
    XDG_STATE_HOME: join(base, 'state'),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: '1',
    PI_ROUTE_POLICY: policyFile,
    PI_ROUTE_DEFAULT_COOLDOWN_MS: '3000',
    FAKE_PROVIDER_SCENARIO: JSON.stringify(scenario),
    FAKE_PROVIDER_LOG: logFile,
    MYOS_HOME: join(base, 'myos'),
    MYOS_OTEL_ENABLED: '0',
    NPM_CONFIG_OFFLINE: 'true',
    npm_config_offline: 'true',
    ...envExtras,
  };
  const args = [piCli, '--mode', 'rpc', '--session-dir', sessionDir, '-e', fakeProvider];
  if (loadRoute) args.push('-e', routeExtension);
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let client = new RpcClient(child);
  child.once('error', (err) => { throw err; });
  const waitStarted = async () => {
    // Give the host a moment to finish extension load, then prove liveness.
    await sleep(500);
    const res = await client.command('get_available_models');
    return res;
  };
  return { base, cwd, logFile, sessionDir, agentDir, client, waitStarted, title };
}

const walkJsonl = (dir) => {
  const out = [];
  const visit = (d) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  visit(dir);
  return out;
};

const virtualStatesInFile = (file) => {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return []; }
  const states = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === 'custom' && entry.customType === 'pi.virtual-model-state') {
      const state = entry.data?.state;
      if (state && typeof state.offer === 'string') states.push(state);
    }
  }
  return states;
};

const latestVirtualState = (sessionDir) => {
  const all = walkJsonl(sessionDir).flatMap((f) => virtualStatesInFile(f));
  return all.length ? all[all.length - 1] : undefined;
};

const virtualStateCount = (sessionDir) => walkJsonl(sessionDir).reduce((n, f) => n + virtualStatesInFile(f).length, 0);

// ---------------------------------------------------------------------------
// A1 import chain, run 1: 429 failover, cooling, recovery, thinking, pin,
// consent, /routes; run 2: tool continuation and a 500 that must not switch;
// run 3: a route whose candidates are all unusable must fail loudly.
// ---------------------------------------------------------------------------

check('A1 extension import chain has no SQLite/governor or aggregate route-core imports', (() => {
  const files = readdirSync(join(repo, 'src', 'pi-route')).filter((f) => f.endsWith('.ts'));
  return files.every((f) => {
    const src = readFileSync(join(repo, 'src', 'pi-route', f), 'utf8');
    const imports = src.split('\n').filter((l) => l.trim().startsWith('import') || l.trim().startsWith('export *'));
    return imports.every((l) => !l.includes('sqlite-governor') && !l.includes('pi-durable') && !l.includes('route-core/index'));
  });
})(), 'src/pi-route/*.ts imports scanned');

let run;
try {
  run = await startRun({ title: 'main', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 3 } } });
  const models = await run.waitStarted();
  const modelIds = (models.data?.models ?? []).map((m) => `${m.provider}/${m.id}`);
  check('A1 route/code is listed by the real host', modelIds.includes('route/code'), modelIds.filter((id) => id.startsWith('route/')).join(','));
  check('A1 physical models are listed too', modelIds.includes('fake/a') && modelIds.includes('fake/b'));

  const sel = await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  check('A1 route/code can be selected', sel.success === true);
  const state = await run.client.command('get_state');
  check('A1 selection is route/code', state.data?.model?.provider === 'route' && state.data?.model?.id === 'code', `${state.data?.model?.provider}/${state.data?.model?.id}`);

  // 429 failover through the real host retry loop (A3).
  await run.client.prompt('first message');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('A3 429 on the preferred model failed over to the next candidate',
    dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b',
    JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('A3 the assistant message names the physical fallback b',
    lastAssistant(messages)?.model === 'b', `last model=${lastAssistant(messages)?.model}`);

  // /routes explains the failover and sends no further requests (A6).
  const beforeRoutes = dispatchLog(run.logFile).length;
  await run.client.prompt('/routes');
  const routesNotify = await run.client.waitNotifyContains('paid fallback');
  check('A6 /routes explains the paid failover', routesNotify.message.includes('fake/a') && routesNotify.message.includes('failoverFrom=fake/a'), JSON.stringify(routesNotify.message).slice(0, 500));
  check('A6 /routes renders selected reasons as selected, not skipped', routesNotify.message.includes('selected: fake-b') && !routesNotify.message.includes('skip: fake-b selected'), JSON.stringify(routesNotify.message).slice(0, 500));
  check('A6 /routes mentions cooling for the limited model', routesNotify.message.includes('cooldown') || routesNotify.message.includes('cooling'));
  check('A6 /routes sent no provider request', dispatchLog(run.logFile).length === beforeRoutes, '');

  // Cooling: a fresh user turn inside the window must skip a (A3).
  await run.client.prompt('second message');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('A3 cooling window skips the limited model on a new turn',
    dispatches.length === 3 && dispatches[2].model === 'b',
    JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));

  // Recovery: after the cooldown expires a new turn re-selects a (A3).
  await sleep(3600);
  await run.client.prompt('third message');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('A3 after cooldown expiry a new turn re-selects the preferred model',
    dispatches.length === 4 && dispatches[3].model === 'a',
    JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));

  // Thinking precedence: default off is not an explicit override (A4).
  messages = await run.client.messages();
  const offerThinking = lastAssistant(messages)?.thinkingLevel;
  check('A4 offer default thinking applies without explicit user setting', offerThinking === 'high', `thinking=${offerThinking}`);
  await run.client.command('set_thinking_level', { level: 'low' });
  await run.client.prompt('fourth message');
  await run.client.waitSettled();
  messages = await run.client.messages();
  check('A4 explicit user thinking overrides the offer default', lastAssistant(messages)?.thinkingLevel === 'low', `thinking=${lastAssistant(messages)?.thinkingLevel}`);
  await run.client.command('set_thinking_level', { level: 'xhigh' });
  await run.client.prompt('fifth message');
  await run.client.waitSettled();
  messages = await run.client.messages();
  check('A4 unsupported user thinking clamps to the offer default', lastAssistant(messages)?.thinkingLevel === 'high', `thinking=${lastAssistant(messages)?.thinkingLevel}`);

  // Manual pin: a direct physical selection bypasses routing (A2).
  const beforePin = dispatchLog(run.logFile).length;
  await run.client.command('set_model', { provider: 'fake', modelId: 'c' });
  await run.client.prompt('pinned message');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  messages = await run.client.messages();
  check('A2 manual pin sends to the pinned physical model only',
    dispatches.length === beforePin + 1 && dispatches[beforePin].model === 'c' && lastAssistant(messages)?.model === 'c',
    JSON.stringify(dispatches.slice(beforePin).map((d) => d.model)));
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  // A model switch clears the explicit-thinking flag: the next fresh turn
  // uses the offer default again instead of the pre-switch explicit level.
  await run.client.prompt('after reselect');
  await run.client.waitSettled();
  messages = await run.client.messages();
  check('A4 model switch does not leak the old explicit thinking level', lastAssistant(messages)?.thinkingLevel === 'high', `thinking=${lastAssistant(messages)?.thinkingLevel}`);

  // Non-reasoning target: host-consistent clamp to off (A4).
  await run.client.command('set_model', { provider: 'route', modelId: 'nonreasoning' });
  await run.client.prompt('plain target');
  await run.client.waitSettled();
  messages = await run.client.messages();
  check('A4 non-reasoning target dispatches with thinking off', lastAssistant(messages)?.model === 'd' && lastAssistant(messages)?.thinkingLevel === 'off', `model=${lastAssistant(messages)?.model} thinking=${lastAssistant(messages)?.thinkingLevel}`);
  check('A4 non-reasoning dispatch was logged on d', dispatchLog(run.logFile).some((d) => d.model === 'd'));

  // Consent: free candidate blocked until an explicit grant, then usable,
  // then blocked again after revoke (A6). Dispatch log proves zero calls
  // while unconsented, not just the final assistant model.
  await run.client.command('set_model', { provider: 'route', modelId: 'narrate' });
  const beforeConsent = dispatchLog(run.logFile).length;
  await run.client.prompt('narrated without consent');
  await run.client.waitSettled();
  messages = await run.client.messages();
  const consentBlocked = dispatchLog(run.logFile).slice(beforeConsent);
  check('A6 free candidate is not called without consent', lastAssistant(messages)?.model === 'b' && !consentBlocked.some((d) => d.model === 'c:free'), `model=${lastAssistant(messages)?.model} dispatches=${JSON.stringify(consentBlocked.map((d) => d.model))}`);
  await run.client.prompt('/routes allow-free');
  await sleep(500);
  const beforeGrant = dispatchLog(run.logFile).length;
  await run.client.prompt('narrated with consent');
  await run.client.waitSettled();
  messages = await run.client.messages();
  const consented = dispatchLog(run.logFile).slice(beforeGrant);
  check('A6 free candidate is used after explicit grant', lastAssistant(messages)?.model === 'c:free' && consented.some((d) => d.model === 'c:free'), `model=${lastAssistant(messages)?.model}`);
  await run.client.prompt('/routes deny-free');
  await sleep(500);
  const beforeRevoke = dispatchLog(run.logFile).length;
  await run.client.prompt('narrated after revoke');
  await run.client.waitSettled();
  messages = await run.client.messages();
  const revoked = dispatchLog(run.logFile).slice(beforeRevoke);
  check('A6 free candidate is blocked again after revoke', lastAssistant(messages)?.model === 'b' && !revoked.some((d) => d.model === 'c:free'), `model=${lastAssistant(messages)?.model}`);
  await run.client.close();
} catch (error) {
  check('run 1 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  run = await startRun({ title: 'continuation', scenario: { a: { mode: 'toolFirst' } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('please use the bash tool');
  await run.client.waitSettled();
  const dispatches = dispatchLog(run.logFile);
  check('A4 tool continuation stays on the same physical model',
    dispatches.length === 2 && dispatches.every((d) => d.model === 'a'),
    JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  await run.client.close();
} catch (error) {
  check('run 2 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

// Settling helper for prompts that end in a routing error: the host may
// finish with an error message without a normal settle in big turns.
const settleLenient = async (client) => {
  try { await client.waitSettled(20_000); } catch { /* read messages anyway */ }
};

try {
  // A3/A4: 429 failover followed by a tool call stays on the fallback.
  run = await startRun({ title: 'failover-sticky', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 3 }, b: { mode: 'toolFirst' } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('please use the bash tool after failover');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('A3/A4 failover then tool continuation stays on the fallback b',
    dispatches.length === 3 && dispatches[0].model === 'a' && dispatches[1].model === 'b' && dispatches[2].model === 'b',
    JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('A3/A4 assistant message after failover names b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  // P1-3: the tool continuation must not erase the failover explanation.
  await run.client.prompt('/routes');
  const stickyRoutes = await run.client.waitNotifyContains('paid fallback');
  check('P1-3 /routes still explains the failover after continuation', stickyRoutes.message.includes('fake/a') && stickyRoutes.message.includes('failoverFrom=fake/a'), JSON.stringify(stickyRoutes.message).slice(0, 500));
  await run.client.close();
} catch (error) {
  check('run failover-sticky completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A3: the fallback itself rate-limits: exactly one failover, never a
  // second hop to c, and the error names the second-failover refusal.
  run = await startRun({ title: 'second-failover', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 3 }, b: { mode: '429', times: 1, retryAfterSeconds: 3 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('both limited');
  await settleLenient(run.client);
  let dispatches = dispatchLog(run.logFile);
  check('A3 second rate-limit never hops to a further candidate',
    dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b',
    JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  // Host surfaces the router rejection as a failed routing turn: it must be
  // an error mentioning the second-failover refusal, not a silent success.
  const errText = assistants(messages).map((m) => m.errorMessage ?? '').join(' ');
  check('A3 second failure ends loudly with the single-failover refusal', /second failover|already fell over/i.test(errText) && lastAssistant(messages)?.stopReason === 'error', (lastAssistant(messages)?.errorMessage ?? '').slice(0, 200));
  // P0-1: both observed 429s cooled their models, so the next fresh turn
  // must skip a and b entirely and answer on c.
  await run.client.prompt('third after double limit');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('A3 both rate-limited models stay cooled for the next fresh turn', dispatches.length === 3 && dispatches[2].model === 'c', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run second-failover completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // P0-1: Retry-After 1s must win over the 10s default. If the header were
  // ignored, the third turn below would still skip a.
  run = await startRun({ title: 'retry-after-header', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 1 } }, envExtras: { PI_ROUTE_DEFAULT_COOLDOWN_MS: '10000' } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('header limited');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('P0-1 header-driven failover still routes to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.prompt('inside header window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('P0-1 inside the 1s header window still skips a', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await sleep(1600);
  await run.client.prompt('after header window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('P0-1 after the 1s header window reselects a instead of waiting 10s', dispatches.length === 4 && dispatches[3].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run retry-after-header completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A3: host retry disabled: the extension must not privately re-send.
  run = await startRun({ title: 'retry-disabled', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 3 } }, retryEnabled: false });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('first with retry off');
  await settleLenient(run.client);
  let dispatches = dispatchLog(run.logFile);
  check('A3 retry disabled dispatches only the preferred model once', dispatches.length === 1 && dispatches[0].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  let messages = await run.client.messages();
  check('A3 retry disabled first turn fails on the rate-limited model', lastAssistant(messages)?.stopReason === 'error' && /429/.test(lastAssistant(messages)?.errorMessage ?? ''), (lastAssistant(messages)?.errorMessage ?? '').slice(0, 160));
  // P0-1: even with the host retry off, the observed 429 cooled the
  // candidate, so the next fresh user turn must avoid it.
  await run.client.prompt('second with retry off');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('A3/A5 observed 429 cools the candidate for the next fresh turn', dispatches.length === 2 && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run retry-disabled completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A5: an ordinary 503 service error is host-retryable but must not switch.
  run = await startRun({ title: 'service-503', scenario: { a: { mode: '503', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('service hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('A5 503 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('A5 503 final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.close();
} catch (error) {
  check('run service-503 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A5: accepted partial output plus 429 must not switch either.
  run = await startRun({ title: 'partial-429', scenario: { a: { mode: '429partial', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('half done');
  await settleLenient(run.client);
  let dispatches = dispatchLog(run.logFile);
  check('A5 partial output plus 429 never switches candidates', dispatches.every((d) => d.model === 'a') && dispatches.length <= 2, JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('A5 partial final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.close();
} catch (error) {
  check('run partial-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A1: without the extension the native Pi behavior is unchanged.
  run = await startRun({ title: 'native', scenario: {}, loadRoute: false });
  const models = await run.waitStarted();
  const modelIds = (models.data?.models ?? []).map((m) => `${m.provider}/${m.id}`);
  check('A1 no route models are listed without the extension', !modelIds.some((id) => id.startsWith('route/')), modelIds.filter((id) => id.startsWith('fake/')).join(','));
  await run.client.command('set_model', { provider: 'fake', modelId: 'a' });
  await run.client.prompt('native hello');
  await run.client.waitSettled();
  const dispatches = dispatchLog(run.logFile);
  const messages = await run.client.messages();
  check('A1 native physical prompt succeeds without routing', dispatches.length === 1 && dispatches[0].model === 'a' && lastAssistant(messages)?.model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run native completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A6: cancelling the confirm dialog writes no grant.
  run = await startRun({ title: 'consent-cancel', scenario: {} });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'narrate' });
  run.client.autoConfirm = false;
  await run.client.prompt('/routes allow-free');
  await sleep(700);
  run.client.autoConfirm = true;
  const beforeCancel = dispatchLog(run.logFile).length;
  await run.client.prompt('after cancel');
  await run.client.waitSettled();
  let messages = await run.client.messages();
  const afterCancel = dispatchLog(run.logFile).slice(beforeCancel);
  check('A6 cancelling consent keeps free blocked with zero calls', lastAssistant(messages)?.model === 'b' && !afterCancel.some((d) => d.model === 'c:free'), `model=${lastAssistant(messages)?.model}`);
  await run.client.prompt('/routes allow-free');
  await sleep(700);
  await run.client.prompt('after grant');
  await run.client.waitSettled();
  messages = await run.client.messages();
  check('A6 explicit grant after cancel enables free', lastAssistant(messages)?.model === 'c:free', `model=${lastAssistant(messages)?.model}`);
  await run.client.close();
} catch (error) {
  check('run consent-cancel completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A6/P0-1: deny-free revocation wins even with env consent present.
  run = await startRun({ title: 'env-revoke', scenario: {}, envExtras: { PI_ROUTE_FREE_CONSENT: '1' } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'narrate' });
  await run.client.prompt('env consented');
  await run.client.waitSettled();
  let messages = await run.client.messages();
  check('A6 env consent enables free', lastAssistant(messages)?.model === 'c:free', `model=${lastAssistant(messages)?.model}`);
  await run.client.prompt('/routes deny-free');
  await sleep(700);
  const beforeDeny = dispatchLog(run.logFile).length;
  await run.client.prompt('after deny with env still set');
  await run.client.waitSettled();
  messages = await run.client.messages();
  const afterDeny = dispatchLog(run.logFile).slice(beforeDeny);
  check('A6 deny-free wins over env consent with zero free calls', lastAssistant(messages)?.model === 'b' && !afterDeny.some((d) => d.model === 'c:free'), `model=${lastAssistant(messages)?.model}`);
  // P0-2: corrupting the consent file after deny-free must not re-enable
  // free calls through the still-present env grant.
  const consentFile = join(run.agentDir, 'model-routing', 'consent.json');
  mkdirSync(join(run.agentDir, 'model-routing'), { recursive: true });
  writeFileSync(consentFile, '{corrupt after revoke', 'utf8');
  const beforeCorrupt = dispatchLog(run.logFile).length;
  await run.client.prompt('after consent file corruption');
  await run.client.waitSettled();
  let corruptMessages = await run.client.messages();
  const afterCorrupt = dispatchLog(run.logFile).slice(beforeCorrupt);
  check('P0-2 corrupt consent file after revoke keeps free blocked under env', lastAssistant(corruptMessages)?.model === 'b' && !afterCorrupt.some((d) => d.model === 'c:free'), `model=${lastAssistant(corruptMessages)?.model}`);
  // P0-1: writes must refuse a corrupt file instead of rebuilding it and
  // dropping the revocation hidden by the corruption (cross-route too).
  const corruptBytes = readFileSync(consentFile, 'utf8');
  run.client.autoConfirm = true;
  let mark = run.client.notify.length;
  await run.client.prompt('/routes allow-free');
  await sleep(700);
  const allowErr = run.client.notify.slice(mark).find((n) => typeof n.message === 'string' && n.message.includes('corrupt'));
  check('P0-1 grant on a corrupt consent file is refused with a repair notice', !!allowErr, JSON.stringify(run.client.notify.slice(mark).map((n) => n.message ?? '')).slice(0, 300));
  mark = run.client.notify.length;
  await run.client.prompt('/routes deny-free');
  await sleep(700);
  const denyErr = run.client.notify.slice(mark).find((n) => typeof n.message === 'string' && n.message.includes('corrupt'));
  check('P0-1 revoke on a corrupt consent file is refused with a repair notice', !!denyErr, JSON.stringify(run.client.notify.slice(mark).map((n) => n.message ?? '')).slice(0, 300));
  check('P0-1 corrupt consent bytes are left untouched by refused writes', readFileSync(consentFile, 'utf8') === corruptBytes, '');
  const beforeRefused = dispatchLog(run.logFile).length;
  await run.client.prompt('after refused writes');
  await run.client.waitSettled();
  corruptMessages = await run.client.messages();
  const afterRefused = dispatchLog(run.logFile).slice(beforeRefused);
  check('P0-1 refused writes keep free blocked with zero free calls', lastAssistant(corruptMessages)?.model === 'b' && !afterRefused.some((d) => d.model === 'c:free'), `model=${lastAssistant(corruptMessages)?.model}`);
  await run.client.close();
} catch (error) {
  check('run env-revoke completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A4: direct (compaction) requests route to a legal candidate without
  // polluting the main branch decision.
  run = await startRun({ title: 'direct-compact', scenario: {} });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  // P1-2: explicit thinking low marks the main branch record, so a direct
  // overwrite would be visible as a changed count or content.
  await run.client.command('set_thinking_level', { level: 'low' });
  // Compaction needs earlier turns beyond the kept window: seed long turns.
  for (const label of ['turn one', 'turn two', 'turn three']) {
    await run.client.prompt(`${label} ${'context '.repeat(800)}`);
    await run.client.waitSettled();
  }
  const branchBefore = latestVirtualState(run.sessionDir);
  const countBefore = virtualStateCount(run.sessionDir);
  check('P1-2 pre-compact branch record carries explicit low thinking', !!branchBefore && branchBefore.offer === 'fake-a' && branchBefore.modelId === 'a' && branchBefore.thinking === 'low', JSON.stringify(branchBefore));
  const beforeCompact = dispatchLog(run.logFile).length;
  const compactRes = await run.client.command('compact');
  check('A4 compaction (direct) completes through the router', compactRes.success === true, `success=${compactRes.success} ${compactRes.error ?? ''}`);
  const compactDispatches = dispatchLog(run.logFile).slice(beforeCompact);
  check('A4 direct dispatch uses a legal candidate', compactDispatches.length >= 1 && compactDispatches.every((d) => ['a', 'b', 'c'].includes(d.model)), JSON.stringify(compactDispatches.map((d) => d.model)));
  const branchAfter = latestVirtualState(run.sessionDir);
  const countAfter = virtualStateCount(run.sessionDir);
  check('P1-2 direct wrote no new branch state and left the main record intact', countAfter === countBefore && !!branchAfter && branchAfter.offer === branchBefore?.offer && branchAfter.modelId === branchBefore?.modelId && branchAfter.thinking === branchBefore?.thinking, `count ${countBefore}->${countAfter} after=${JSON.stringify(branchAfter)}`);
  await run.client.prompt('after compact');
  await run.client.waitSettled();
  const messages = await run.client.messages();
  check('A4 direct did not pollute the main branch decision', lastAssistant(messages)?.model === 'a' && lastAssistant(messages)?.thinkingLevel === 'low', `last=${lastAssistant(messages)?.model}/${lastAssistant(messages)?.thinkingLevel}`);
  await run.client.close();
} catch (error) {
  check('run direct-compact completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A4/P1-2: branch recovery proven by the cloned branch record itself.
  // The main turn fails over (branch = fake-b, thinking=low,
  // failoverFrom=fake/a); a fresh user turn would pick fake-a, so equality
  // of the cloned record cannot be confused with a re-decision.
  run = await startRun({ title: 'branch-clone', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 3 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('first on branch');
  await run.client.waitSettled();
  const beforeClone = latestVirtualState(run.sessionDir);
  check('P1-2 pre-clone branch state is the failover record (b/low/failover)', !!beforeClone && beforeClone.offer === 'fake-b' && beforeClone.modelId === 'b' && beforeClone.thinking === 'low' && beforeClone.failoverFrom === 'fake/a', JSON.stringify(beforeClone));
  const filesBefore = new Set(walkJsonl(run.sessionDir));
  const stateBefore = await run.client.command('get_state');
  const cloneRes = await run.client.command('clone');
  check('P1-2 clone succeeded and was not cancelled', cloneRes.success === true && cloneRes.data?.cancelled !== true, `success=${cloneRes.success} ${JSON.stringify(cloneRes.data ?? '')}`);
  const stateAfter = await run.client.command('get_state');
  check('P1-2 clone changed the session identity', !!stateBefore.data?.sessionId && !!stateAfter.data?.sessionId && stateBefore.data.sessionId !== stateAfter.data.sessionId, `${stateBefore.data?.sessionId} -> ${stateAfter.data?.sessionId}`);
  const newFiles = walkJsonl(run.sessionDir).filter((f) => !filesBefore.has(f));
  const clonedStates = newFiles.flatMap((f) => virtualStatesInFile(f));
  const cloned = clonedStates[clonedStates.length - 1];
  check('P1-2 cloned session file preserves the branch record verbatim', !!cloned && cloned.offer === beforeClone?.offer && cloned.modelId === beforeClone?.modelId && cloned.thinking === beforeClone?.thinking && cloned.failoverFrom === beforeClone?.failoverFrom && cloned.retried === beforeClone?.retried, `newFiles=${newFiles.length} cloned=${JSON.stringify(cloned)}`);
  await run.client.prompt('second after clone');
  await run.client.waitSettled();
  const dispatches = dispatchLog(run.logFile);
  const messages = await run.client.messages();
  // Session replacement recreates the extension instance (and the fake
  // provider's attempt counters) in this host, so in-memory cooldown does
  // not carry over: the new session re-derives a fresh failover pair.
  // That re-derivation is itself host-proven here (cooling within one
  // session is proven in the main run).
  check('A4 cloned branch prompt re-derives its own failover in the new session', dispatches.length === 4 && dispatches[2].model === 'a' && dispatches[3].model === 'b' && lastAssistant(messages)?.model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  // P1-3: a fresh session with no branch record must not show the old
  // session's failover decision from the in-process cache.
  const freshRes = await run.client.command('new_session');
  check('P1-3 new_session succeeded', freshRes.success === true, `success=${freshRes.success} ${freshRes.error ?? ''}`);
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  const mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  const freshNotifies = run.client.notify.slice(mark);
  const freshRoutes = freshNotifies.map((n) => n.message ?? '').join('\n');
  check('P1-3 a history-less branch shows no stale failover decision', freshNotifies.length > 0 && !freshRoutes.includes('paid fallback') && !freshRoutes.includes('failoverFrom') && !freshRoutes.includes('decision:'), JSON.stringify(freshRoutes).slice(0, 500));
  await run.client.close();
} catch (error) {
  check('run branch-clone completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A2: a candidate that points at the virtual catalog is skipped with a
  // reason instead of recursing into another virtual model.
  const virtualPolicy = basePolicy
    .replace('accounts:\n  fake-main: { provider: fake }', 'accounts:\n  fake-main: { provider: fake }\n  route-main: { provider: route }')
    .replace('  fake-d:\n    provider: fake\n    account: fake-main\n    model: d\n    thinking: high', '  fake-d:\n    provider: fake\n    account: fake-main\n    model: d\n    thinking: high\n  fake-virtual:\n    provider: route\n    account: route-main\n    model: code\n    thinking: high')
    .replace('  nonreasoning:\n    candidates:\n      - use: fake-d\n      - use: fake-b', '  recursive:\n    candidates:\n      - use: fake-virtual\n      - use: fake-b\n  nonreasoning:\n    candidates:\n      - use: fake-d\n      - use: fake-b');
  run = await startRun({ title: 'recursive', scenario: {}, policy: virtualPolicy });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'recursive' });
  await run.client.prompt('recursive guard');
  await run.client.waitSettled();
  const dispatches = dispatchLog(run.logFile);
  const messages = await run.client.messages();
  check('A2 virtual candidate is skipped and the physical fallback answers', lastAssistant(messages)?.model === 'b' && dispatches.every((d) => d.model === 'b'), JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.prompt('/routes');
  const routesNotify = await run.client.waitNotifyContains('virtual route catalog');
  check('A2 /routes explains the virtual skip reason', routesNotify.message.includes('virtual route catalog'), JSON.stringify(routesNotify.message).slice(0, 400));
  await run.client.close();
} catch (error) {
  check('run recursive completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A3: a single-candidate route that rate-limits fails loudly with no
  // later candidate instead of calling an undeclared model.
  const singlePolicy = basePolicy.replace('  nonreasoning:\n    candidates:\n      - use: fake-d\n      - use: fake-b', '  solo:\n    candidates:\n      - use: fake-a\n  nonreasoning:\n    candidates:\n      - use: fake-d\n      - use: fake-b');
  run = await startRun({ title: 'solo-429', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 3 } }, policy: singlePolicy });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'solo' });
  await run.client.prompt('solo limited');
  await settleLenient(run.client);
  const dispatches = dispatchLog(run.logFile);
  const messages = await run.client.messages();
  const errText = assistants(messages).map((m) => m.errorMessage ?? '').join(' ');
  check('A3 single-candidate 429 fails loudly with no undeclared call', dispatches.length === 1 && dispatches[0].model === 'a' && /no later candidate|no available candidate/i.test(errText), `${JSON.stringify(dispatches.map((d) => d.model))} err=${errText.slice(0, 180)}`);
  await run.client.close();
} catch (error) {
  check('run solo-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // Same policy, but every offer points at a model nobody registered.
  const ghostPolicy = basePolicy
    .replace('model: a', 'model: ghost-a')
    .replace('model: b', 'model: ghost-b')
    .replace('model: c', 'model: ghost-c');
  run = await startRun({ title: 'no-candidate', scenario: {}, policy: ghostPolicy });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('nowhere to go');
  try {
    await run.client.waitSettled(15_000);
  } catch { /* a routing failure may end without a settle; read messages anyway */ }
  const messages = await run.client.messages();
  const last = lastAssistant(messages);
  check('A2 no candidate fails loudly without invented fallback',
    last?.stopReason === 'error' && /no available candidate/i.test(last?.errorMessage ?? ''),
    `stopReason=${last?.stopReason} error=${(last?.errorMessage ?? '').slice(0, 120)}`);
  await run.client.close();
} catch (error) {
  check('run 3 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // P0-2 (real host): the host backoff (2.5s) exceeds the 1s Retry-After
  // window. The retry for the same 429 must not re-cool a with the 10s
  // default: the next fresh turn re-selects a (its 2nd attempt succeeds).
  run = await startRun({ title: 'long-host-wait', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 1 } }, retryBaseDelayMs: 2500, retryMaxDelayMs: 10000, envExtras: { PI_ROUTE_DEFAULT_COOLDOWN_MS: '10000' } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('limited with long host backoff');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('P0-2 long host wait still fails over once to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.prompt('fresh turn after header window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('P0-2 same 429 is not re-cooled with the default after the header window lapsed', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run long-host-wait completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A4 (real host): an explicit off set via set_thinking_level after the
  // model selection wins over the offer default (high). The remaining
  // host boundary is only the never-set default off, which the host
  // cannot distinguish from an explicit choice (see docs).
  run = await startRun({ title: 'explicit-off', scenario: {} });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.command('set_thinking_level', { level: 'off' });
  await run.client.prompt('explicitly off');
  await run.client.waitSettled();
  const messages = await run.client.messages();
  check('A4 explicit off overrides the offer default on the real host', lastAssistant(messages)?.model === 'a' && lastAssistant(messages)?.thinkingLevel === 'off', `model=${lastAssistant(messages)?.model} thinking=${lastAssistant(messages)?.thinkingLevel}`);
  const branch = latestVirtualState(run.sessionDir);
  check('A4 explicit off is recorded in branch state', !!branch && branch.thinking === 'off' && branch.explicitThinking === true, JSON.stringify(branch));
  await run.client.close();
} catch (error) {
  check('run explicit-off completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // A4 (real host): a tool continuation that lands after a schedule
  // boundary (peak starts) must stay on the already-dispatched model a,
  // while the next fresh user turn re-decides and skips a (proving the
  // boundary really was crossed). The fake provider delays the tool-call
  // response until after the boundary; the policy is generated from the
  // current UTC minute so the wait is at most ~2 minutes.
  const genAt = Date.now();
  const floorMin = Math.floor(genAt / 60000) * 60000;
  const seconds = Math.floor((genAt % 60000) / 1000);
  const boundaryMs = floorMin + (seconds > 40 ? 120000 : 60000);
  const fmt = (ms) => { const d = new Date(ms); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
  const endMs = boundaryMs + 600000;
  const endStr = new Date(endMs).getUTCDate() === new Date(boundaryMs).getUTCDate() ? fmt(endMs) : '23:59';
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const crossPolicy = basePolicy
    .replace('  offpeak:\n    timezone: UTC\n    peak:\n      weekdays: [Mon, Tue, Wed, Thu, Fri]\n      windows: ["01:00-04:00", "06:00-10:00"]',
      `  offpeak:\n    timezone: UTC\n    peak:\n      weekdays: [Mon, Tue, Wed, Thu, Fri]\n      windows: ["01:00-04:00", "06:00-10:00"]\n  soonpeak:\n    timezone: UTC\n    peak:\n      weekdays: [${weekdays.map((w) => `"${w}"`).join(', ')}]\n      windows: ["${fmt(boundaryMs)}-${endStr}"]`)
    .replace('  schedule-gated:\n    candidates:\n      - use: fake-a\n        when: { schedule: offpeak }\n      - use: fake-b',
      '  schedule-gated:\n    candidates:\n      - use: fake-a\n        when: { schedule: offpeak }\n      - use: fake-b\n  cross-schedule:\n    candidates:\n      - use: fake-a\n        when: { schedule: soonpeak }\n      - use: fake-b');
  check('A4 cross-schedule policy generated with a future peak window', crossPolicy.includes('soonpeak') && crossPolicy.includes('cross-schedule'), `boundary=${fmt(boundaryMs)}`);
  run = await startRun({ title: 'cross-schedule', scenario: { a: { mode: 'toolFirst', delayMs: Math.max(0, boundaryMs - genAt + 2500) } }, policy: crossPolicy });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'cross-schedule' });
  await run.client.prompt('please use the bash tool across the boundary');
  // The turn spans a schedule boundary (delay up to ~80s) plus tool
  // execution; a missed settle event must not mask a completed turn, so
  // fall through to the dispatch/message assertions on timeout.
  try { await run.client.waitSettled(180_000); } catch { /* assertions below judge completion */ }
  let dispatches = dispatchLog(run.logFile);
  check('A4 continuation after the schedule boundary stays on a', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => d.model)));
  let messages = await run.client.messages();
  check('A4 cross-boundary assistant message names a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh turn after the boundary');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('A4 fresh turn after the boundary re-decides and skips a', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run cross-schedule completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 (real host): a mixed 503/429 failure must keep the same model.
  run = await startRun({ title: 'mixed-503-429', scenario: { a: { mode: 'mixed503429', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('mixed service hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 mixed 503/429 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 mixed 503/429 final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  // No cooling was recorded: a fresh turn still prefers a.
  await run.client.prompt('fresh after mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 mixed 503/429 does not cool the failed model', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run mixed-503-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 reverse order (real host, semicolon separator): the 429 segment
  // comes first and the explicit 503 segment follows it. The host still
  // retries (both codes are host-retryable), but the router must keep a.
  run = await startRun({ title: 'mixed-429-503', scenario: { a: { mode: 'mixed429503', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('reverse mixed service hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 reverse mixed 429;503 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 reverse mixed 429;503 final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after reverse mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reverse mixed 429;503 does not cool the failed model', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run mixed-429-503 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 reverse order (real host, comma separator): same mixed failure in
  // another separator form, so segment parsing is not semicolon-only.
  run = await startRun({ title: 'mixed-429-503-comma', scenario: { a: { mode: 'mixed429503comma', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('reverse mixed comma hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 reverse mixed 429,503 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 reverse mixed 429,503 final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after reverse mixed comma');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reverse mixed 429,503 does not cool the failed model', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run mixed-429-503-comma completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R5 (real host, tree switch): two leaves select the same physical
  // model b with identical branch-state fields, but for different
  // reasons (free-consent skip, then free-model cooldown). Switching
  // back to the first leaf must not show the second leaf's decision.
  run = await startRun({ title: 'branch-tree-cache', scenario: { 'c:free': { mode: '429', times: 1, retryAfterSeconds: 10 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'narrate' });
  await run.client.prompt('first without consent');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R5 tree-switch first turn skips the free candidate without consent', dispatches.length === 1 && dispatches[0].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  let mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  let routesText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R5 tree-switch first decision names the free-consent skip', routesText.includes('free-consent-required') && routesText.includes('decision:'), routesText.slice(0, 600));
  const entriesRes = await run.client.command('get_entries');
  const firstLeaf = entriesRes.data?.leafId;
  check('R5 tree-switch first leaf id is available for navigation', typeof firstLeaf === 'string' && firstLeaf.length > 0, `leafId=${String(firstLeaf)}`);
  await run.client.prompt('/routes allow-free');
  await sleep(700);
  const beforeLimited = dispatchLog(run.logFile).length;
  await run.client.prompt('limited free candidate');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R5 tree-switch consented free candidate fails over to b', dispatches.length === beforeLimited + 2 && dispatches[beforeLimited].model === 'c:free' && dispatches[beforeLimited + 1].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.prompt('fresh after free cooling');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R5 tree-switch fresh turn skips the cooled free candidate', dispatches.length === beforeLimited + 3 && dispatches[beforeLimited + 2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  routesText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R5 tree-switch second decision is shown on its own leaf', routesText.includes('decision:') && routesText.includes('cooldown'), routesText.slice(0, 600));
  await run.client.prompt(`/__navigate-tree ${firstLeaf}`);
  await sleep(1000);
  const beforeSwitchRoutes = dispatchLog(run.logFile).length;
  mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  routesText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R5 tree-switch restored leaf shows its branch state', routesText.includes('branch: offer=fake-b'), routesText.slice(0, 600));
  check('R5 tree-switch restored leaf shows no borrowed decision', !routesText.includes('decision:') && !routesText.includes('failoverFrom='), routesText.slice(0, 600));
  check('R5 tree-switch /routes sent no provider request', dispatchLog(run.logFile).length === beforeSwitchRoutes, '');
  await run.client.close();
} catch (error) {
  check('run branch-tree-cache completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R2 (real host): an abnormal Retry-After header falls back to the
  // configured default (3s in the smoke env) without breaking later turns.
  run = await startRun({ title: 'huge-retry-after', scenario: { a: { mode: '429', times: 1, retryAfterSeconds: 9999999999999 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('huge header limited');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R2 huge Retry-After header still fails over once to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.prompt('inside default window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R2 huge header cools with the default and still skips a', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await sleep(3600);
  await run.client.prompt('after default window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R2 after the default window a new turn re-selects a', dispatches.length === 4 && dispatches[3].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run huge-retry-after completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R4 (real host): a virtual model sharing the physical provider must
  // be skipped by api identity, with zero virtual dispatches.
  run = await startRun({ title: 'virtual-shared', scenario: {} });
  const models = await run.waitStarted();
  const vModel = (models.data?.models ?? []).find((m) => m.provider === 'fake' && m.id === 'v');
  check('R4 virtual v sharing the provider is listed with pi-virtual api', !!vModel && vModel.api === 'pi-virtual', JSON.stringify(vModel ?? null));
  await run.client.command('set_model', { provider: 'route', modelId: 'virtual-shared' });
  await run.client.prompt('virtual guard');
  await run.client.waitSettled();
  const dispatches = dispatchLog(run.logFile);
  const messages = await run.client.messages();
  check('R4 virtual candidate is skipped and the physical fallback answers', lastAssistant(messages)?.model === 'b' && dispatches.length === 1 && dispatches.every((d) => d.model === 'b'), JSON.stringify(dispatches.map((d) => d.model)));
  const mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  const routesText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R4 /routes explains the virtual skip reason', routesText.includes('skip:') && routesText.includes('virtual') && routesText.includes('fake-virtual-v'), routesText.slice(0, 600));
  await run.client.close();
} catch (error) {
  check('run virtual-shared completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R5 (real host): a fresh pinned physical model renders its own state
  // before and after the first dispatch, without any route decision.
  run = await startRun({ title: 'pinned-routes', scenario: {} });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'fake', modelId: 'a' });
  let beforeRoutes = dispatchLog(run.logFile).length;
  let mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  let pinnedText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R5 pinned /routes shows the pinned model and thinking before any dispatch', pinnedText.includes('pinned') && pinnedText.includes('fake/a') && pinnedText.includes('thinking='), pinnedText.slice(0, 500));
  check('R5 pinned /routes shows no dispatch yet before the first dispatch', pinnedText.includes('none yet'), pinnedText.slice(0, 500));
  check('R5 pinned /routes shows no stale route decision', !pinnedText.includes('decision:') && !pinnedText.includes('paid fallback') && !pinnedText.includes('failoverFrom'), pinnedText.slice(0, 500));
  check('R5 pinned /routes sent no provider request', dispatchLog(run.logFile).length === beforeRoutes, '');
  await run.client.prompt('pinned hello');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  let messages = await run.client.messages();
  check('R5 pinned prompt dispatches the pinned model', dispatches.length === 1 && dispatches[0].model === 'a' && lastAssistant(messages)?.model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  beforeRoutes = dispatchLog(run.logFile).length;
  mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  pinnedText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R5 pinned /routes shows the actual dispatch after the prompt', pinnedText.includes('pinned') && pinnedText.includes('fake/a') && pinnedText.includes('last dispatch: fake/a'), pinnedText.slice(0, 500));
  check('R5 pinned /routes after dispatch still shows no route decision', !pinnedText.includes('decision:') && !pinnedText.includes('paid fallback'), pinnedText.slice(0, 500));
  check('R5 pinned /routes after dispatch sent no provider request', dispatchLog(run.logFile).length === beforeRoutes, '');
  // Route first, then pin: the old route decision must not explain the pin.
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('routed hello');
  await run.client.waitSettled();
  await run.client.command('set_model', { provider: 'fake', modelId: 'c' });
  beforeRoutes = dispatchLog(run.logFile).length;
  mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  pinnedText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R5 route-then-pin /routes shows the new pin, not the old route decision', pinnedText.includes('pinned') && pinnedText.includes('fake/c') && !pinnedText.includes('decision:') && !pinnedText.includes('failoverFrom'), pinnedText.slice(0, 500));
  check('R5 route-then-pin /routes sent no provider request', dispatchLog(run.logFile).length === beforeRoutes, '');
  // A different virtual model is its own category, not "no route selected".
  await run.client.command('set_model', { provider: 'fake', modelId: 'v' });
  beforeRoutes = dispatchLog(run.logFile).length;
  mark = run.client.notify.length;
  await run.client.prompt('/routes');
  await sleep(900);
  pinnedText = run.client.notify.slice(mark).map((n) => n.message ?? '').join('\n');
  check('R5 other-virtual /routes names the virtual selection distinctly', pinnedText.includes('different virtual model') && pinnedText.includes('fake/v') && !pinnedText.includes('no route selected'), pinnedText.slice(0, 500));
  check('R5 other-virtual /routes sent no provider request', dispatchLog(run.logFile).length === beforeRoutes, '');
  await run.client.close();
} catch (error) {
  check('run pinned-routes completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 protocol status lines (real host): HTTP/1.1 503 before a 429
  // segment on a, and the reversed HTTP/2 503 after a 429 segment on b
  // (via narrate without consent, where b is the first admissible
  // candidate). Both are mixed statuses: host retries the same model,
  // the router never switches and never cools.
  run = await startRun({ title: 'protocol-mixed', scenario: { a: { mode: 'httpMixed503429', times: 1 }, b: { mode: 'httpMixed429503', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('protocol mixed service hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 protocol HTTP/1.1 503;429 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 protocol mixed final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after protocol mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 protocol mixed does not cool the failed model', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.command('set_model', { provider: 'route', modelId: 'narrate' });
  const beforeReverse = dispatchLog(run.logFile).length;
  await run.client.prompt('reverse protocol mixed hiccup');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  const reverse = dispatches.slice(beforeReverse);
  check('R1 reverse HTTP/2 429;503 retries the same model and never switches', reverse.length === 2 && reverse.every((d) => d.model === 'b'), JSON.stringify(reverse.map((d) => `${d.model}#${d.attempt}`)));
  messages = await run.client.messages();
  check('R1 reverse protocol final assistant model stays b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after reverse protocol mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reverse protocol mixed does not cool the failed model', dispatches.length === beforeReverse + 3 && dispatches[beforeReverse + 2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run protocol-mixed completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 quantity description (real host): a genuine 429 whose text also
  // carries "100 requests per minute" must still fail over once and
  // cool the failed model; the quantity is an amount, not a status.
  run = await startRun({ title: 'quantity-429', scenario: { a: { mode: 'quantity429', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('limited with a quantity description');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 429 with a quantity description fails over to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 quantity 429 final assistant model is the fallback b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh inside quantity cooling window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 quantity 429 cools the failed model for the next fresh turn', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run quantity-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 standard reason phrase (real host): 408 Request Timeout before
  // a 429 segment on a, and the reversed 429 then 408 on b (via
  // narrate without consent, where b is the first admissible
  // candidate). "Request" collides with the counting unit, so the
  // phrase must win: host retries the same model, the router never
  // switches and never cools in either order.
  run = await startRun({ title: 'reason-408-429', scenario: { a: { mode: 'mixed408429', times: 1 }, b: { mode: 'mixed429408', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('reason phrase mixed timeout hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 reason 408;429 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 reason mixed final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after reason mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reason mixed does not cool the failed model', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.command('set_model', { provider: 'route', modelId: 'narrate' });
  const beforeReverse = dispatchLog(run.logFile).length;
  await run.client.prompt('reverse reason phrase mixed hiccup');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  const reverse = dispatches.slice(beforeReverse);
  check('R1 reverse 429;408 retries the same model and never switches', reverse.length === 2 && reverse.every((d) => d.model === 'b'), JSON.stringify(reverse.map((d) => `${d.model}#${d.attempt}`)));
  messages = await run.client.messages();
  check('R1 reverse reason final assistant model stays b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after reverse reason mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reverse reason mixed does not cool the failed model', dispatches.length === beforeReverse + 3 && dispatches[beforeReverse + 2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run reason-408-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 percent quantity plus a Continue segment (real host): a
  // genuine 429 whose text also carries "100%; continue" must
  // still fail over once and cool the failed model. The phrase
  // match is segment-local, so the percent quantity never becomes
  // HTTP 100. The reversed order runs in its own process with
  // its own fixture counts and cooldown.
  run = await startRun({ title: 'quantity-pct-429', scenario: { a: { mode: 'quantityPct429', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('limited with a percent quantity and a continue segment');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 percent 429 with a continue segment fails over to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 percent 429 final assistant model is the fallback b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh inside percent cooling window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 percent 429 cools the failed model for the next fresh turn', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run quantity-pct-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 reversed percent quantity (real host): the whole
  // "100%; continue" description precedes the 429 segment.
  run = await startRun({ title: 'quantity-pct-429-reverse', scenario: { a: { mode: 'quantityPct429Reverse', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('limited with a leading percent quantity');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 reversed percent 429 fails over to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 reversed percent 429 final assistant model is the fallback b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh inside reversed percent cooling window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reversed percent 429 cools the failed model for the next fresh turn', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run quantity-pct-429-reverse completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 non-standard Request description (real host): "408 Request
  // timed out" is not a counting unit or rate, so the explicit
  // 408 stands and the host retry stays on the same model with no
  // cooling, in either order. Each order runs in its own process
  // with its own fixture counts and cooldown.
  run = await startRun({ title: 'timed-out-408-429', scenario: { a: { mode: 'timedOut408429', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('non-standard request timeout hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 timed-out 408;429 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 timed-out final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after timed-out mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 timed-out mixed does not cool the failed model', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run timed-out-408-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  run = await startRun({ title: 'timed-out-429-408', scenario: { a: { mode: 'timedOut429408', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('reversed non-standard request timeout hiccup');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 reversed timed-out 429;408 retries the same model and never switches', dispatches.length === 2 && dispatches.every((d) => d.model === 'a'), JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 reversed timed-out final assistant model stays a', lastAssistant(messages)?.model === 'a', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh after reversed timed-out mixed');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reversed timed-out mixed does not cool the failed model', dispatches.length === 3 && dispatches[2].model === 'a', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run timed-out-429-408 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  // R1 slash-rate quantity (real host): a genuine 429 whose text
  // also carries "100 req/min" must still fail over once and cool
  // the failed model. The reversed order uses the singular
  // "100 token/s" rate and runs in its own process.
  run = await startRun({ title: 'slash-rate-429', scenario: { a: { mode: 'slashRate429', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('limited with a slash rate quantity');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 slash-rate 429 with 100 req/min fails over to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 slash-rate 429 final assistant model is the fallback b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh inside slash-rate cooling window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 slash-rate 429 cools the failed model for the next fresh turn', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run slash-rate-429 completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

try {
  run = await startRun({ title: 'slash-rate-429-reverse', scenario: { a: { mode: 'slashRate429Reverse', times: 1 } } });
  await run.waitStarted();
  await run.client.command('set_model', { provider: 'route', modelId: 'code' });
  await run.client.prompt('limited with a leading token slash rate');
  await run.client.waitSettled();
  let dispatches = dispatchLog(run.logFile);
  check('R1 reversed slash-rate 429 with 100 token/s fails over to b', dispatches.length === 2 && dispatches[0].model === 'a' && dispatches[1].model === 'b', JSON.stringify(dispatches.map((d) => `${d.model}#${d.attempt}`)));
  let messages = await run.client.messages();
  check('R1 reversed slash-rate 429 final assistant model is the fallback b', lastAssistant(messages)?.model === 'b', `last=${lastAssistant(messages)?.model}`);
  await run.client.prompt('fresh inside reversed slash-rate cooling window');
  await run.client.waitSettled();
  dispatches = dispatchLog(run.logFile);
  check('R1 reversed slash-rate 429 cools the failed model for the next fresh turn', dispatches.length === 3 && dispatches[2].model === 'b', JSON.stringify(dispatches.map((d) => d.model)));
  await run.client.close();
} catch (error) {
  check('run slash-rate-429-reverse completed without harness errors', false, `${error instanceof Error ? error.message : error} ${run?.client?.stderr?.slice(0, 400) ?? ''}`);
  try { await run?.client?.close(); } catch { /* closed */ }
}

console.log(failures === 0 ? 'SMOKE PASS' : `SMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
