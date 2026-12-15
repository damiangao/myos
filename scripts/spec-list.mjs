#!/usr/bin/env node
// Lists one Chinese sentence plus the command, for the human to approve criteria (WORKING-AGREEMENT §3)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const files = [...walk('spec'), 'scripts/spec-verify.mjs'];
const rows = files.flatMap((f) =>
  readFileSync(f, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('// assert:'))
    .map((l) => ({ file: f, text: l.replace('// assert:', '').trim() })),
);

for (const [i, r] of rows.entries()) {
  console.log(`  #${i + 1}  ${r.text}`);
  console.log(`      ${r.file}`);
}
console.log(`\n共 ${rows.length} 条验收断言`);
