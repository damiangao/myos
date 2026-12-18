// Cross-process proof that a new `myos` process loads OTLP config from a
// private <MYOS_HOME>/otel.env: `otel status` and `otel check` in a child
// with NO OTEL_* env, a temporary MYOS_HOME, a dead HTTP_PROXY (exports
// must go direct) and a cwd decoy otel.env (never searched) must reach a
// loopback receiver with only the virtual test values. No real config,
// no real network, no real secrets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const exec = promisify(execFile);

test('myos otel status/check load otel.env from MYOS_HOME across processes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'myos-otel-file-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const myosHome = join(root, 'myos-home');
  const cwd = join(root, 'proj');
  mkdirSync(myosHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  const receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver.close());
  const port = (receiver.address() as { port: number }).port;

  const fileBody = [
    `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:${port}/v1/traces`,
    'OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-test-key=file-virtual-key"',
    'MYOS_OTEL_CONTENT=1',
    '',
  ].join('\n');
  writeFileSync(join(myosHome, 'otel.env'), fileBody, { mode: 0o600 });
  chmodSync(join(myosHome, 'otel.env'), 0o600);
  // Decoy in the project cwd: must never be searched or used.
  writeFileSync(join(cwd, 'otel.env'),
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:1/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS="x-test-key=decoy-key"\n',
    { mode: 0o600 });

  const env: NodeJS.ProcessEnv = {
    HOME: root,
    MYOS_HOME: myosHome,
    PATH: process.env.PATH,
    // Dead proxy: a proxied export would fail; a direct export succeeds.
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
  };

  const status = await exec(process.execPath, [cli, 'otel', 'status'], { cwd, env, timeout: 15000 });
  assert.ok(status.stdout.includes('已配置'), `status must see the file config, got: ${status.stdout}`);
  assert.ok(status.stdout.includes('文件'), 'status must report the file source');
  assert.ok(status.stdout.includes('发送正文: 关'), 'file must not auto-enable content');
  assert.ok(!status.stdout.includes('file-virtual-key'), 'status must never print secrets');
  assert.ok(!status.stdout.includes('decoy-key'), 'cwd decoy must not be used');

  const check = await exec(process.execPath, [cli, 'otel', 'check'], { cwd, env, timeout: 15000 });
  assert.ok(check.stdout.includes('已发送'), `check must send via the file config, got: ${check.stdout}`);
  assert.equal(received.length, 1, 'the probe trace must arrive at the loopback receiver');
  assert.equal(received[0]!.headers['x-test-key'], 'file-virtual-key');
  assert.ok(!received[0]!.body.includes('decoy-key'));
});

test('partial process env does not mix with otel.env (status reports a problem)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'myos-otel-file-partial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const myosHome = join(root, 'myos-home');
  mkdirSync(myosHome, { recursive: true });
  writeFileSync(join(myosHome, 'otel.env'),
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:9/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS="x-test-key=file-virtual-key"\n',
    { mode: 0o600 });
  chmodSync(join(myosHome, 'otel.env'), 0o600);
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    MYOS_HOME: myosHome,
    PATH: process.env.PATH,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://127.0.0.1:8/v1/traces',
  };
  await assert.rejects(
    exec(process.execPath, [cli, 'otel', 'status'], { cwd: root, env, timeout: 15000 }),
    (err: any) => {
      assert.equal(err.code, 3, 'partial env must fail self-check, not be completed from the file');
      assert.ok(!String(err.stdout ?? '').includes('file-virtual-key'));
      return true;
    },
  );
});
