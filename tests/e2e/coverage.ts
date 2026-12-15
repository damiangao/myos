/**
 * Coverage check (V0): the must-run list and the actually-executed list
 * must match exactly for one version. A green exit code with zero
 * executed cases, a missing id, a duplicate standing in for a missing
 * one, or a mixed-version batch are all failures — never passes.
 *
 * This module is also the E2E gate entry (`npm run test:e2e`): it runs
 * the real T01-T09 cases in tests/e2e/cases.test.ts against a target
 * checkout, parses each case's result, and exits non-zero on any
 * missing, skipped, failed, version-mismatched, or tool-blocked case.
 * Importing this module (as coverage.test.ts does) never runs the gate.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type CoverStatus = 'pass' | 'fail' | 'blocked' | 'not-run';

export interface ExecutedRecord {
  id: string;
  version: string;
  status: CoverStatus;
}

export interface CoverReport {
  ok: boolean;
  failures: { id: string; reason: string }[];
}

/** The must-run T01-T09 list for the E2E gate (frozen acceptance topics). */
export const E2E_PLAN_IDS = ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'T09'] as const;

export function e2ePlan(version: string): { id: string; version: string }[] {
  return E2E_PLAN_IDS.map((id) => ({ id, version }));
}

export function checkCoverage(plan: { id: string; version: string }[], executed: ExecutedRecord[]): CoverReport {
  const failures: { id: string; reason: string }[] = [];
  const planIds = plan.map((p) => p.id);
  const byId = new Map<string, ExecutedRecord[]>();
  for (const e of executed) byId.set(e.id, [...(byId.get(e.id) ?? []), e]);

  for (const p of plan) {
    const rows = byId.get(p.id) ?? [];
    if (rows.length === 0) {
      failures.push({ id: p.id, reason: 'missing: no executed record' });
      continue;
    }
    if (rows.length > 1) {
      failures.push({ id: p.id, reason: `duplicate: ${rows.length} records (a repeat cannot cover a missing case)` });
    }
    for (const r of rows) {
      if (r.version !== p.version) {
        failures.push({ id: p.id, reason: `version mismatch: plan ${p.version} vs executed ${r.version}` });
      }
      if (r.status !== 'pass') {
        failures.push({ id: p.id, reason: `status ${r.status}` });
      }
    }
  }
  for (const e of executed) {
    if (!planIds.includes(e.id)) failures.push({ id: e.id, reason: 'extra: not in must-run list' });
  }
  if (executed.length === 0) {
    failures.push({ id: '*', reason: 'zero executed cases (all skipped): never a pass' });
  }
  return { ok: failures.length === 0, failures };
}

/** Fingerprint the actual checkout inputs, including untracked source files. */
export function targetVersion(target: string): string {
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: target, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
  const files = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'src', 'bin', 'profiles', 'tests/e2e', 'package.json', 'package-lock.json', 'tsconfig.json']);
  const hash = createHash('sha256');
  for (const name of [...new Set(files.split('\0').filter(Boolean))].sort()) {
    const digest = createHash('sha256').update(readFileSync(join(target, name))).digest('hex');
    hash.update(JSON.stringify([name, digest]));
  }
  return String(pkg.version) + '@sha256:' + hash.digest('hex');
}

/**
 * Parse `node --test --test-reporter=tap` output into one record per
 * Txx case. Skipped tests are 'not-run', never 'pass'; a case that
 * never appears in the output produces no record (checkCoverage then
 * reports it missing).
 */
export function parseTapResults(tap: string, version: string): ExecutedRecord[] {
  const records: ExecutedRecord[] = [];
  for (const line of tap.split('\n')) {
    const m = /^(not ok|ok)\s+\d+\s+-\s+(T\d{2})\b(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, verdict, id, rest] = m as unknown as [string, string, string, string];
    const skipped = /#\s*(SKIP|TODO)\b/.test(rest);
    const status: CoverStatus = skipped ? 'not-run' : verdict === 'ok' ? 'pass' : 'fail';
    records.push({ id, version, status });
  }
  return records;
}

/** Tools the real E2E needs; returns the ones that are unavailable. */
export function missingTools(): string[] {
  const missing: string[] = [];
  for (const [name, args] of [['tmux', ['-V']], ['node', ['--version']]] as const) {
    try {
      const r = spawnSync(name, args, { encoding: 'utf8', timeout: 5_000 });
      if (r.error || r.status !== 0) missing.push(name);
    } catch {
      missing.push(name);
    }
  }
  return missing;
}

export interface E2eGateReport {
  ok: boolean;
  version: string;
  target: string;
  generatedAt: string;
  executed: ExecutedRecord[];
  failures: { id: string; reason: string }[];
  toolMissing?: string[];
  childExitCode?: number | null;
  tapTail: string;
}

/** Run the real T01-T09 cases and judge them with checkCoverage. */
export function runE2eGate(opts: { target?: string; cwd?: string } = {}): E2eGateReport {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..', '..');
  const target = resolve(opts.target ?? process.env.MYOS_E2E_TARGET ?? repoRoot);
  const version = targetVersion(target);
  const generatedAt = new Date().toISOString();
  const base = { target, version, generatedAt };

  const missing = missingTools();
  if (missing.length) {
    return {
      ...base,
      ok: false,
      executed: [],
      toolMissing: missing,
      failures: [
        { id: '*', reason: `tool unavailable: ${missing.join(', ')} (E2E blocked, never a pass)` },
        ...checkCoverage(e2ePlan(version), []).failures,
      ],
      tapTail: '',
    };
  }

  const casesPath = join(here, 'cases.test.ts');
  const child = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', casesPath],
    {
      cwd: opts.cwd ?? repoRoot,
      env: { ...process.env, MYOS_E2E_TARGET: target },
      encoding: 'utf8',
      timeout: 10 * 60 * 1000,
    },
  );
  const tap = (child.stdout ?? '') + (child.stderr ?? '');
  const executed = parseTapResults(tap, version);
  const report = checkCoverage(e2ePlan(version), executed);
  const failures = [...report.failures];
  if (targetVersion(target) !== version) failures.push({ id: '*', reason: 'candidate changed during run' });
  if (child.error) failures.push({ id: '*', reason: `child error: ${String(child.error.message).slice(0, 300)}` });
  if (child.status !== 0 && report.ok) {
    failures.push({ id: '*', reason: `child exit ${child.status} despite all-parsed-pass` });
  }
  return {
    ...base,
    ok: failures.length === 0,
    executed,
    failures,
    childExitCode: child.status ?? null,
    tapTail: tap.slice(-20000),
  };
}

function main(): number {
  const report = runE2eGate();
  // Evidence: the full report (version, per-case records, failures and
  // the raw TAP tail) is printed, and written to a file when the caller
  // asks for one via MYOS_E2E_EVIDENCE. Either way it is preserved
  // verbatim; nothing is summarized away on failure.
  const evidencePath = process.env.MYOS_E2E_EVIDENCE;
  if (evidencePath) {
    const abs = resolve(evidencePath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, JSON.stringify(report, null, 2) + '\n');
  }
  console.log(report.tapTail);
  console.log(`E2E-COVERAGE ${report.ok ? 'PASS' : 'FAIL'} version=${report.version} target=${report.target}`);
  for (const e of report.executed) console.log(`  ${e.id} ${e.status} ${e.version}`);
  for (const f of report.failures) console.log(`  FAILURE ${f.id}: ${f.reason}`);
  if (evidencePath) console.log(`evidence: ${resolve(evidencePath)}`);
  return report.ok ? 0 : 1;
}

const invokedAsScript = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (invokedAsScript) {
  process.exit(main());
}
