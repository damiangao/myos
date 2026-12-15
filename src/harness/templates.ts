/**
 * Prompt templates (pi convention: a Markdown file is a command).
 *
 * Directories: `~/.myos/prompts/*.md` (user) and `<project>/.myos/prompts/*.md` (project, needs project trust).
 * The file name is the command name; frontmatter supports `description` and `argument-hint`.
 *
 * Substitution syntax matches pi; nothing invented:
 *   $1 $2 ...     positional arguments
 *   $@ $ARGUMENTS all arguments
 *   ${1:-default} with a default value
 *   ${@:N} ${@:N:L} L arguments starting at N
 *
 * No index, no database: the files are the truth. `/reload` or a new session rereads them.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface PromptTemplate {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  path: string;
}

function frontmatter(text: string): { data: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    data[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return { data, body: m[2] ?? '' };
}

export function loadTemplates(cwd: string, opts: { home?: string; allowProject?: boolean } = {}): PromptTemplate[] {
  const dirs = [join(opts.home ?? join(homedir(), '.myos'), 'prompts')];
  if (opts.allowProject !== false) dirs.push(join(cwd, '.myos', 'prompts'));
  const out: PromptTemplate[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md')).sort()) {
      const name = f.replace(/\.md$/, '');
      if (seen.has(name)) continue;   // User level wins; project level never overrides
      seen.add(name);
      const path = join(dir, f);
      const { data, body } = frontmatter(readFileSync(path, 'utf8'));
      const firstLine = body.split('\n').find((l) => l.trim())?.trim() ?? '';
      out.push({
        name,
        description: data.description ?? firstLine.slice(0, 80),
        argumentHint: data['argument-hint'],
        body,
        path,
      });
    }
  }
  return out;
}

/** Argument parsing: shell-style quoting, matching pi's description */
export function parseArgs(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | undefined;
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\' && input[i + 1] === quote) { cur += quote; i += 1; continue; }
      if (ch === quote) { quote = undefined; continue; }
      cur += ch;
      continue;
    }
    if ((ch === '"' || ch === "'") && !started) { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started || cur) { out.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started || cur) out.push(cur);
  return out;
}

/**
 * Replace the template body's placeholders. Supports:
 * $1 $2 ... | $@ | $ARGUMENTS | ${1} | ${1:-default} | ${@:N} | ${@:N:L} | ${@:-default}
 */
export function expandTemplate(body: string, args: string[]): string {
  const all = args.join(' ');
  const decide = (inner: string): string | undefined => {
    // Inside ${...}: position | position:-default | @:N | @:N:L | @:-default
    const [head = '', ...rest] = inner.split(':');
    // In `${1:-default}` the default is everything after `-` (which may contain colons); do not swallow the first element
    const withDefault = rest.length && rest[0]!.startsWith('-')
      ? [rest[0]!.slice(1), ...rest.slice(1)].join(':')
      : undefined;
    const nums = rest.filter((x) => /^-?\d+$/.test(x)).map(Number);
    if (head === '@') {
      if (rest[0] && rest[0].startsWith('-')) return all || rest[0].slice(1);
      const start = Math.max(0, (nums[0] ?? 1) - 1);
      const take = nums.length > 1 ? nums[1]! : undefined;
      const picked = take === undefined ? args.slice(start) : args.slice(start, start + take);
      return picked.join(' ') || (withDefault ?? '');
    }
    if (/^\d+$/.test(head)) {
      return args[Number(head) - 1] ?? (withDefault ?? '');
    }
    return undefined;
  };

  return body
    .replace(/\$\{([^}]*)\}/g, (match, inner: string) => decide(inner) ?? match)
    .replace(/\$(ARGUMENTS|@|\d+)/g, (match, key: string) => {
      if (key === '@' || key === 'ARGUMENTS') return all;
      if (/^\d+$/.test(key)) return args[Number(key) - 1] ?? '';
      return match;
    });
}
