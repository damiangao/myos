// CLI-level proof that OTLP exports go direct while a proxy is configured.
// `myos otel check` in a child with HTTP_PROXY set must reach the trace
// receiver without ever hitting the proxy. Env-only config, no interactive
// prompt, no secret store, no real network: the child gets a clean env
// (no MYOS_OTEL_ENABLED=0 — the probe must run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

test('otel check bypasses the proxy (direct, not via HTTP_PROXY)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'myos-otel-proxy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  let received = 0;
  const receiver = createServer((_req, res) => {
    received++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const receiverPort = (receiver.address() as { port: number }).port;
  t.after(() => receiver.close());

  let proxyHits = 0;
  const proxy = createServer();
  proxy.on('connect', (req, client, head) => {
    assert.equal(req.url, `127.0.0.1:${receiverPort}`);
    proxyHits++;
    const upstream = connect(receiverPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const proxyPort = (proxy.address() as { port: number }).port;

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    MYOS_HOME: home,
    PATH: process.env.PATH,
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${receiverPort}/v1/traces`,
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-test-key=test',
  };
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'otel', 'check'], { cwd: home, env, timeout: 15000 });
  assert.ok(stdout.includes('已发送'), `probe must succeed directly, got: ${stdout}`);
  assert.equal(received, 1, 'the probe trace must arrive at the receiver');
  assert.equal(proxyHits, 0, 'the OTLP export must never go through the proxy');
});
