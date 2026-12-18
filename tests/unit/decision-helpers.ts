// Shared fixtures for Decision L0 tests: build adapter-shaped event streams
// (the myos projection shape: seq, run_id, node_id, payload) in an isolated
// snapshot root with events/<run>.jsonl and blobs/, exactly what replay reads.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync as fsReaddir, statSync as fsStat } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DecisionRecord } from '../../src/decision/types.ts';

export const TEST_RUN = 'r-decision-test';

let seqCounter = 0;
export function ev(type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  seqCounter += 1;
  return { seq: seqCounter, ts: '2026-12-18T00:00:00.000Z', type, run_id: TEST_RUN, ...extra, payload };
}

export function resetSeq() {
  seqCounter = 0;
}

/** Write a snapshot root: events/<run>.jsonl plus optional blob files. Returns { root, out }. */
export function makeSnapshot(
  events: unknown[],
  blobs: Map<string, string> = new Map(),
  runId: string = TEST_RUN,
): { root: string; out: string; file: string } {
  const root = mkdtempSync(join(tmpdir(), 'decision-src-'));
  const out = mkdtempSync(join(tmpdir(), 'decision-out-'));
  mkdirSync(join(root, 'events'), { recursive: true });
  mkdirSync(join(root, 'blobs'), { recursive: true });
  const file = join(root, 'events', `${runId}.jsonl`);
  writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const [hash, text] of blobs) writeFileSync(join(root, 'blobs', `${hash}.txt`), text);
  return { root, out, file };
}

export function readDecisions(out: string): DecisionRecord[] {
  const f = join(out, 'decisions.jsonl');
  if (!existsSync(f)) return [];
  const text = readFileSync(f, 'utf8');
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as DecisionRecord);
}

/** Walk a directory into {relativePath: sha256hex} for byte-exact source-unchanged checks. */
export function hashTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const name of fsReaddir(dir)) {
      const p = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fsStat(p);
      if (st.isDirectory()) walk(p, rel);
      else out[rel] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(root, '');
  return out;
}

