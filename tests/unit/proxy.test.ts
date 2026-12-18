// Route the real CLI's model request to either of two local fake endpoints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { startFakeUpstream } from '../e2e/fake-upstream.ts';

test('local recipe validation ignores invalid proxy settings', async () => {
  const recipe = fileURLToPath(new URL('../../examples/demo.recipe.yaml', import.meta.url));
  await promisify(execFile)(process.execPath, [cli, 'check', recipe], { env: { http_proxy: 'invalid', MYOS_OTEL_ENABLED: '0' }, timeout: 10000 });
});

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
for (const mode of ['pi', 'env', 'native', 'native-legacy', 'bypass', 'disabled', 'direct', 'malformed']) {
  test(`model proxy: ${mode}`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'myos-proxy-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const target = await startFakeUpstream([{ text: 'DIRECT' }]);
    let hits = 0;
    const proxy = createServer();
    proxy.on('connect', (req, client, head) => {
      assert.equal(req.url, `127.0.0.1:${target.port}`);
      hits++;
      const upstream = connect(target.port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(async () => { proxy.close(); await target.close(); });
    const agent = join(home, '.pi', 'agent');
    mkdirSync(agent, { recursive: true });
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    if (mode !== 'direct') writeFileSync(join(agent, 'settings.json'), mode === 'malformed' ? '{' : JSON.stringify({ httpProxy: mode === 'env' ? 'http://127.0.0.1:1' : url }));
    const weak = { provider: 'lab', protocol: 'openai', baseUrl: `http://127.0.0.1:${target.port}/v1`, model: 'local-test' };
    const profile = join(home, 'profile.yaml');
    writeFileSync(profile, JSON.stringify({ profile: 1, id: 'test', tiers: { weak, strong: weak, local: null }, judge: weak }));
    const env: NodeJS.ProcessEnv = { HOME: home, MYOS_HOME: home, LAB_API_KEY: 'fake', MYOS_OTEL_ENABLED: '0' };
    if (mode === 'env') env.HTTP_PROXY = url;
    if (mode === 'bypass') env.NO_PROXY = '127.0.0.1';
    if (mode === 'disabled') env.NODE_USE_ENV_PROXY = '0';
    if (mode === 'native') Object.assign(env, { HTTP_PROXY: url, HTTPS_PROXY: url, NODE_USE_ENV_PROXY: '1' });
    if (mode === 'native-legacy') {
      // Simulate a Node build with startup proxy support but no runtime setter.
      const preload = join(home, 'legacy.cjs');
      writeFileSync(preload, `require('node:http').setGlobalProxyFromEnv = undefined; require('node:module').syncBuiltinESMExports()`);
      Object.assign(env, { HTTP_PROXY: url, NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: `--require="${preload}"` });
    }
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, 'chat', 'hello', '--new', '--no-memory', '--profile', profile], { cwd: home, env, timeout: 10000 });
    assert.equal(stderr.includes('无法读取 pi 的 settings.json'), mode === 'malformed');
    assert.ok(!stderr.includes('无法从 pi 补齐'));
    const proxied = ['pi', 'env', 'native', 'native-legacy'].includes(mode);
    assert.equal(hits, Number(proxied));
    assert.equal(target.requests.length, 1);
    assert.ok(stdout.includes('DIRECT'));
  });
}
