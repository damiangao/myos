#!/usr/bin/env node
/**
 * Every code comment must be in English.
 *
 * User-facing strings (UI text, error messages, prompts) stay Chinese; this check looks at comments only:
 * lines that start with `//`, `*` or `/**`, and the trailing `// ...` part of a code line.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const CJK = /[\u4e00-\u9fff]/;
const ROOTS = ['src', 'bin', 'scripts', 'tests', 'spec'];
const SKIP = new Set(['node_modules', '.git', 'dist']);

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (/\.(ts|mjs|js)$/.test(entry) && !p.endsWith('check-comments-en.mjs')) yield p;
  }
}

const problems = [];
for (const root of ROOTS) {
  let files;
  try { files = [...walk(root)]; } catch { continue; }
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const t = line.trim();
      const isComment = t.startsWith('//') || t.startsWith('*') || t.startsWith('/**');
      const trailing = !isComment && line.includes('//') ? line.slice(line.indexOf('//')) : '';
      const text = isComment ? t : trailing;
      if (text && CJK.test(text)) problems.push(`${file}:${i + 1}  ${t.slice(0, 80)}`);
    });
  }
}

if (problems.length) {
  console.log(`FAIL  ${problems.length} comment(s) still contain Chinese:`);
  for (const p of problems.slice(0, 40)) console.log('  ' + p);
  if (problems.length > 40) console.log(`  ... and ${problems.length - 40} more`);
  process.exit(1);
}
console.log('PASS  every code comment is English');
