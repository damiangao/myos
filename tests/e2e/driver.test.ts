/**
 * Isolation regression tests for the E2E driver. These never start
 * tmux: they prove the isolation properties (unique socket, empty
 * config, whitelisted env) that keep E2E off the host, before any
 * real tmux run is allowed to happen.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MyosSession, buildChildEnv, filterExtraEnv, tmuxArgs } from './driver.ts';
import type { FakeUpstream } from './fake-upstream.ts';

function dummyUpstream(): FakeUpstream {
  return {
    port: 59999,
    requests: [],
    sentAt: [],
    close: async () => {},
  };
}

test('two sessions never share a tmux socket', async () => {
  const a = new MyosSession({ target: process.cwd(), upstream: dummyUpstream() });
  const b = new MyosSession({ target: process.cwd(), upstream: dummyUpstream() });
  try {
    assert.notEqual(a.socket, b.socket);
    assert.match(a.socket, /^myos-e2e-\d+-[0-9a-f]{8}$/);
    assert.match(b.socket, /^myos-e2e-\d+-[0-9a-f]{8}$/);
  } finally {
    await a.stop();
    await b.stop();
  }
  assert.equal(existsSync(a.root), false, 'stop() removes the temp root');
  assert.equal(existsSync(b.root), false, 'stop() removes the temp root');
});

test('every tmux command uses the session socket and an empty config', () => {
  const args = tmuxArgs('myos-e2e-test', ['capture-pane', '-t', 't', '-p']);
  assert.deepEqual(args.slice(0, 4), ['-L', 'myos-e2e-test', '-f', '/dev/null']);
  assert.ok(!args.includes('~/.tmux.conf'));
});

test('child env is a whitelist: isolated HOME/MYOS_HOME, no host OTEL or secrets', () => {
  const hostEnv = {
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://host-telemetry.example/v1/traces',
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-secret: host-secret',
    MYOS_OTEL_CONTENT: '1',
    OPENROUTER_API_KEY: 'host-real-key',
    MYOS_NEXUS_KEY: 'host-real-key',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    MYOS_E2E_FAKE_KEY: 'host-real-key-must-not-win',
  };
  const env = buildChildEnv({ home: '/tmp/e2e-home', myosHome: '/tmp/e2e-home/.myos', hostEnv });
  assert.equal(env.HOME, '/tmp/e2e-home');
  assert.equal(env.MYOS_HOME, '/tmp/e2e-home/.myos');
  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.equal(env.MYOS_E2E_FAKE_KEY, 'fake-e2e-key');
  assert.equal(env.MYOS_OTEL_ENABLED, '0', 'E2E must never export traces');
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost');
  for (const k of Object.keys(env)) {
    assert.ok(!k.startsWith('OTEL_'), `host OTEL var leaked: ${k}`);
    assert.ok(!/_API_KEY$/.test(k) || k === 'MYOS_E2E_FAKE_KEY', `host secret leaked: ${k}`);
    assert.ok(!/PROXY$/i.test(k) || k === 'NO_PROXY' || k === 'no_proxy', `host proxy leaked: ${k}`);
  }
  assert.ok(!Object.values(env).includes('host-real-key'));
  assert.ok(!Object.values(env).some((v) => v.includes('host-telemetry.example')));
});

test('extra env is allowlisted: only MYOS_TURN_TIMEOUT_MS survives', () => {
  const extra = filterExtraEnv({
    MYOS_TURN_TIMEOUT_MS: '8000',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://host.example',
    OPENROUTER_API_KEY: 'host-real-key',
    HTTP_PROXY: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(extra, { MYOS_TURN_TIMEOUT_MS: '8000' });
});

test('session child env carries no host secrets even with a polluted host env', async () => {
  const prev = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'host-real-key';
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'https://host-telemetry.example/v1/traces';
  const s = new MyosSession({ target: process.cwd(), upstream: dummyUpstream() });
  try {
    const env = s.childEnv();
    assert.equal(env.HOME, s.home);
    assert.equal(env.MYOS_HOME, `${s.home}/.myos`);
    assert.ok(!('OPENROUTER_API_KEY' in env));
    assert.ok(!('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT' in env));
  } finally {
    if (prev === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prev;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    await s.stop();
  }
});

test('budgetGuard session installs the preload guard with a session-local ledger', async () => {
  const s = new MyosSession({
    target: process.cwd(), upstream: dummyUpstream(),
    budgetGuard: { pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 } },
  });
  try {
    const env = s.childEnv();
    assert.equal(env.MYOS_TRIAL_GUARD, '1');
    assert.equal(env.MYOS_TRIAL_BUDGET_FILE, s.budgetLedgerPath());
    assert.ok(env.MYOS_TRIAL_BUDGET_FILE!.startsWith(s.root), 'ledger must be session-local');
    assert.equal(env.MYOS_TRIAL_PRICING_JSON, '{"inputUsdPerMillionTokens":1,"outputUsdPerMillionTokens":2}');
    assert.ok(!Object.values(env).some((v) => v.includes('host-real-key')));
  } finally {
    await s.stop();
  }
});

test('fakeRecall session prefixes PATH with a local ov script printing the marker', async () => {
  const s = new MyosSession({ target: process.cwd(), upstream: dummyUpstream(), fakeRecall: { marker: 'FAKE-RECALL-TEST' } });
  try {
    const env = s.childEnv();
    const bin = env.PATH!.split(':')[0]!;
    assert.ok(bin.endsWith('fakebin'), `fakebin must lead PATH, got: ${env.PATH}`);
    assert.equal(bin, join(s.root, 'fakebin'));
    const script = readFileSync(join(bin, 'ov'), 'utf8');
    assert.ok(script.includes('FAKE-RECALL-TEST'), 'script must print the recall marker');
    assert.ok(script.includes('calls.log'), 'script must record its own invocation');
  } finally {
    await s.stop();
  }
  assert.equal(existsSync(s.root), false, 'stop() removes the temp root including fakebin');
});

test('stop() before start() is a no-op that still cleans up', async () => {
  const s = new MyosSession({ target: process.cwd(), upstream: dummyUpstream() });
  await s.stop();
  await s.stop();
  assert.equal(existsSync(s.root), false);
});
