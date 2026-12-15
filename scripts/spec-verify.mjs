#!/usr/bin/env node
/**
 * L00 acceptance #1/#2: observe the test suite from outside.
 * An external script rather than a test avoids a suite asserting on itself (see loops/0000-scaffold/design.md).
 */
import { spawnSync } from 'node:child_process';

const BUDGET_MS = 5 * 60 * 1000;
const t0 = performance.now();
const r = spawnSync('npm', ['test'], { encoding: 'utf8' });
const ms = performance.now() - t0;
const out = (r.stdout ?? '') + (r.stderr ?? '');

// assert: npm test exits 0 and reports pass >= 1
// assert: the full suite finishes within 5 minutes
// assert: invocation through a symlink (npm link / bin) works
// Emulate npm link with a temporary symlink: argv[1] is the link, import.meta.url the real path
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

let linkOk = false;
let linkOut = '';
try {
  const dir = mkdtempSync(join(tmpdir(), 'myos-link-'));
  const link = join(dir, 'myos');
  symlinkSync(resolve('src/cli.ts'), link);
  linkOut = execFileSync(process.execPath, [link, '--version'], { encoding: 'utf8' }).trim();
  linkOk = /^\d+\.\d+\.\d+$/.test(linkOut);
} catch (e) {
  linkOut = String(e.message).slice(0, 120);
}

// assert: every code comment is English (WORKING-AGREEMENT §11.6)
const comments = spawnSync('node', ['scripts/check-comments-en.mjs'], { encoding: 'utf8' });

// assert: type errors never ship (added 2026-12-12, user-approved): `npm run typecheck` (tsc --noEmit) must exit 0.
// A red typecheck once let an undeclared variable kill the progress stream silently (loops/0243).
const typecheck = spawnSync('npm', ['run', 'typecheck'], { encoding: 'utf8' });

const checks = [
  ['#1 npm test 退出 0', r.status === 0],
  ['#1 pass ≥ 1', (out.match(/(?:^# pass |ℹ pass )(\d+)/m)?.[1] ?? '0') !== '0'],
  [`#2 全量在 5 分钟内（实际 ${(ms / 1000).toFixed(1)}s）`, ms < BUDGET_MS],
  ['#3 软链调用可执行（npm link / bin）', linkOk],
  ['#4 代码注释一律英文', comments.status === 0],
  ['#5 tsc --noEmit 退出 0（类型错误不放行）', typecheck.status === 0],
];

let ok = true;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
  if (!pass) ok = false;
}
if (!ok) console.log('\n--- npm test 输出 ---\n' + out.slice(-2000));
process.exit(ok ? 0 : 1);
