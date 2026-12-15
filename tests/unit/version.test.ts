// Unit assertion (agent-owned): one source of truth for the version; the CLI must not diverge from package.json
// proves: CLI --version and package.json share one source; proves no user-facing capability
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../../src/cli.ts';

test('version 与 package.json 一致', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((c: string) => (chunks.push(String(c)), true)) as any;
  let code: number;
  try {
    code = await main(['node', 'myos', '--version']);
  } finally {
    process.stdout.write = orig;
  }
  assert.equal(code, 0);
  assert.equal(chunks.join('').trim(), pkg.version);
});

for (const flag of ['--help', '-h']) {
  test('CLI ' + flag + ' prints usage without opening a session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'myos-help-'));
    try {
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/cli.ts', import.meta.url)), flag], {
        cwd: dir, env: { HOME: dir, MYOS_HOME: join(dir, 'state'), PATH: process.env.PATH },
        encoding: 'utf8', timeout: 3000,
      });
      assert.equal(r.status, 0, r.error?.message ?? r.stderr);
      assert.match(r.stdout, /myos --version/);
      assert.doesNotMatch(r.stdout, /\x1b\[|会话已就绪/);
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
