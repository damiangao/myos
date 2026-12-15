/**
 * STATE.md: recent working state (spec/state.md).
 *
 * Three hard rules:
 * 1. 300 lines max; exceeding it is an error, not a warning — the limit is the compaction trigger.
 * 2. Injected as the session-opening prefix, not into the system prompt (it may change every turn and would break the prompt cache).
 * 3. The machine section is fenced by markers; `myos state --write` only rewrites inside them and never touches human text.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_LINES = 300;
export const AUTO_START = '<!-- myos:auto:start -->';
export const AUTO_END = '<!-- myos:auto:end -->';

export interface StateFile { path: string; text: string; lines: number; overLimit: boolean }

export function readState(cwd: string): StateFile | undefined {
  const path = join(cwd, 'STATE.md');
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n').length;
  return { path, text, lines, overLimit: lines > MAX_LINES };
}

/** Split out the machine section and the rest */
export function splitState(text: string): { before: string; auto: string; after: string; hasBlock: boolean } {
  const i = text.indexOf(AUTO_START);
  const j = text.indexOf(AUTO_END);
  if (i < 0 || j < 0 || j < i) return { before: text, auto: '', after: '', hasBlock: false };
  return {
    before: text.slice(0, i),
    auto: text.slice(i + AUTO_START.length, j).trim(),
    after: text.slice(j + AUTO_END.length),
    hasBlock: true,
  };
}

export function writeAutoBlock(path: string, autoBody: string): void {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '# STATE\n';
  const parts = splitState(text);
  const block = `${AUTO_START}\n${autoBody.trim()}\n${AUTO_END}`;
  const next = parts.hasBlock ? parts.before + block + parts.after : `${text.trimEnd()}\n\n${block}\n`;
  writeFileSync(path, next);
}

/** For the session-opening prefix; injected even when over the limit (truncated), with doctor/state reporting the error */
export function renderState(s: StateFile | undefined): string {
  if (!s) return '';
  const body = s.text.split('\n').slice(0, MAX_LINES).join('\n').trim();
  return `当前项目状态（STATE.md，可能已过时）：\n${body}\n\n---\n\n`;
}
