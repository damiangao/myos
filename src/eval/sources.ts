/** Collect active intervals from every source (coverage input) */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Interval } from './coverage.ts';

function tsOf(x: unknown): number | undefined {
  if (typeof x !== 'string') return undefined;
  const t = Date.parse(x);
  return Number.isNaN(t) ? undefined : t;
}

/** MYOS: run.started to run.finished across every project home */
export function myosIntervals(baseDir: string): Interval[] {
  const root = join(baseDir, 'projects');
  if (!existsSync(root)) return [];
  const out: Interval[] = [];
  for (const slug of readdirSync(root)) {
    const dir = join(root, slug, 'events');
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
      const evs = readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const s = tsOf(evs.find((e: any) => e.type === 'run.started')?.ts);
      const e2 = tsOf(evs.find((x: any) => x.type === 'run.finished')?.ts) ?? s;
      if (s && e2) out.push({ start: s, end: Math.max(s, e2) });
    }
  }
  return out;
}

/**
 * Split a session's [first, last] span at gaps: a pause longer than gapMs is not working time.
 * Without the split, a 20-hour session counts as 20 hours of work, inflating the denominator and crushing coverage.
 */
export function splitByGap(timestamps: number[], gapMs = 30 * 60_000): Interval[] {
  const ts = [...new Set(timestamps)].sort((a, b) => a - b);
  const out: Interval[] = [];
  let start = ts[0];
  let prev = ts[0];
  for (const t of ts.slice(1)) {
    if (t - prev > gapMs) { out.push({ start, end: prev }); start = t; }
    prev = t;
  }
  if (start !== undefined) out.push({ start, end: prev });
  return out;
}

/** External: active windows of each jsonl file in a session directory (all split segments) */
export function sessionDirsIntervals(dirs: string[], sinceMs: number): Interval[] {
  const out: Interval[] = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const st = statSync(p);
      if (!st.isFile() || !f.endsWith('.jsonl') || st.mtimeMs < sinceMs) continue;
      const stamps: number[] = [];
      for (const line of readFileSync(p, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const t = tsOf(JSON.parse(line)?.timestamp);
          if (t) stamps.push(t);
        } catch { /* 半行 */ }
      }
      if (stamps.length) out.push(...splitByGap(stamps));
    }
  }
  return out;
}

export function piSessionDirs(): string[] {
  const base = join(homedir(), '.pi/agent/sessions');
  if (!existsSync(base)) return [];
  return readdirSync(base).map((d) => join(base, d)).filter((p) => statSync(p).isDirectory());
}

export function claudeSessionDirs(): string[] {
  const base = join(homedir(), '.claude/projects');
  if (!existsSync(base)) return [];
  const out: string[] = [];
  for (const d of readdirSync(base)) {
    const p = join(base, d);
    if (statSync(p).isDirectory()) out.push(p, join(p, 'memory'));
  }
  return out;
}
