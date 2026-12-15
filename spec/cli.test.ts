// assert: myos --version prints a 0.1.0-style version within 200ms
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';

test('cli 打印版本号且快速返回', () => {
  const t0 = performance.now();
  const out = execFileSync(process.execPath, ['--experimental-strip-types', 'src/cli.ts', '--version'], {
    encoding: 'utf8',
    cwd: new URL('..', import.meta.url).pathname,
  }).trim();
  const ms = performance.now() - t0;
  assert.match(out, /^\d+\.\d+\.\d+$/, `版本号格式不对：${JSON.stringify(out)}`);
  assert.ok(ms < 200, `启动耗时 ${ms.toFixed(0)}ms，超过 200ms`);
});
