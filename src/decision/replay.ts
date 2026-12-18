/**
 * Read-only replay orchestration.
 *
 * Reads one run's projection events from an explicit snapshot root,
 * builds redacted summaries, calls the injected DecisionModel under a
 * uniform version/cancel/timeout/validation envelope, and stores records
 * in an explicit independent output directory. The source is only ever
 * read (never EventStore/Index): no file is created or modified there.
 */
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { resolve, join, relative, isAbsolute, sep, dirname, basename } from 'node:path';
import { DecisionStore } from '../store/decision.ts';
import { parseEventsText, groupTurns, buildTurnSummary, buildWindowSummary } from './summarize.ts';
import { validateDecisionOutput, fingerprint, dedupeKey, MAX_REASON_CHARS } from './model.ts';
import type { DecideInput, DecisionModel } from './model.ts';
import { createFakeDecisionModel } from './fake-model.ts';
import { previewText, redactText } from './redact.ts';
import type { DecisionRecord, JudgmentName, ReplaySummary, TurnSummary, WindowSummary, WindowRef } from './types.ts';

export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

export interface ReplayOptions {
  snapshotRoot: string;
  runId: string;
  outDir: string;
  model?: DecisionModel;
  windowSize?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const RUN_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DEFAULT_WINDOW_SIZE = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
const MODEL_VERSION_MAX = 64;
const MODEL_VERSION_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Real path of p, resolving the nearest existing ancestor and re-attaching the rest. */
function nearestReal(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) throw new ReplayError(`cannot resolve path: ${p}`);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

export function validateReplayPaths(snapshotRoot: string, runId: string, outDir: string): { root: string; out: string; eventsFile: string; blobsDir: string; blobsDirReal: string } {
  if (!RUN_ID_SAFE.test(runId)) throw new ReplayError(`invalid run id: ${JSON.stringify(runId)}`);
  let root: string;
  try {
    if (!statSync(snapshotRoot).isDirectory()) throw new ReplayError(`snapshot root is not a directory: ${snapshotRoot}`);
    root = realpathSync(snapshotRoot);
  } catch (e) {
    if (e instanceof ReplayError) throw e;
    throw new ReplayError(`snapshot root does not exist: ${snapshotRoot}`);
  }
  // Resolve links before any read or mkdir: a lexical check alone is
  // bypassed by a symlinked output directory pointing back at the source.
  const out = nearestReal(outDir);
  if (inside(root, out) || inside(out, root)) throw new ReplayError('output directory must not overlap the snapshot root');
  const eventsDir = join(root, 'events');
  const eventsDirReal = nearestReal(eventsDir);
  if (!inside(root, eventsDirReal)) throw new ReplayError('events directory escapes the snapshot root');
  const blobsDir = join(root, 'blobs');
  const blobsDirReal = nearestReal(blobsDir);
  if (!inside(root, blobsDirReal)) throw new ReplayError('blobs directory escapes the snapshot root');
  // Read the resolved events path (never re-follow the original name).
  const eventsFile = nearestReal(join(root, 'events', `${runId}.jsonl`));
  if (!inside(eventsDirReal, eventsFile)) throw new ReplayError(`run events path escapes the snapshot root: ${runId}`);
  return { root, out, eventsFile, blobsDir, blobsDirReal };
}

const now = () => new Date().toISOString();
/** Persisted reasons are always redacted and bounded, whatever their source. */
const safeReason = (s: string) => redactText(s).slice(0, MAX_REASON_CHARS);

/** Persisted model versions are redacted, format-constrained and bounded. */
function normalizeModelVersion(raw: string): string {
  const text = redactText(raw).replace(/[^A-Za-z0-9._-]+/g, '-');
  const trimmed = text.replace(/^[^A-Za-z0-9]+/, '').replace(/[._-]+$/, '');
  const clipped = trimmed.slice(0, MODEL_VERSION_MAX).replace(/[._-]+$/, '');
  return clipped && MODEL_VERSION_SAFE.test(clipped) ? clipped : 'unknown';
}

function readFdText(fd: number): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Open with O_NOFOLLOW and read through the verified descriptor. */
function readRegularText(path: string, label: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ReplayError(`${label} is not a regular file`);
    return readFdText(fd);
  } catch (e) {
    if (e instanceof ReplayError) throw e;
    throw new ReplayError(`cannot read ${label}: ${(e as Error)?.message ?? e}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type CallOutcome =
  | { kind: 'judged'; value: string; reason: string; refs: string[] }
  | { kind: 'error'; errorKind: string; reason: string }
  | { kind: 'cancelled' };

export async function runReplay(opts: ReplayOptions): Promise<ReplaySummary> {
  if (opts.signal?.aborted) throw new ReplayError('replay cancelled before start');
  const windowSize = opts.windowSize ?? DEFAULT_WINDOW_SIZE;
  if (!Number.isInteger(windowSize) || windowSize < 1) throw new ReplayError(`invalid window size: ${windowSize}`);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ReplayError(`invalid timeout: ${timeoutMs}`);

  const v = validateReplayPaths(opts.snapshotRoot, opts.runId, opts.outDir);
  if (!existsSync(v.eventsFile)) throw new ReplayError(`run events not found: ${opts.runId}`);

  const model = opts.model ?? createFakeDecisionModel();
  const rawVersion = typeof model.version === 'string' ? model.version : String(model.version ?? '');
  const modelVersion = normalizeModelVersion(rawVersion);
  const { events, bad } = parseEventsText(readRegularText(v.eventsFile, 'run events'), opts.runId);

  const readBlob = (hash: string): string | undefined => {
    const f = join(v.blobsDirReal, `${hash}.txt`);
    let fd: number | undefined;
    try {
      const real = realpathSync(f);
      if (!inside(v.blobsDirReal, real)) throw new ReplayError(`blob escapes snapshot root: ${hash}`);
      fd = openSync(real, constants.O_RDONLY | NOFOLLOW);
      const st = fstatSync(fd);
      if (!st.isFile()) return undefined;
      return readFdText(fd);
    } catch (e) {
      if (e instanceof ReplayError) throw e;
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };

  // Build all summaries before opening the store, so a source path
  // violation rejects the replay without touching the output directory.
  const turns = groupTurns(events);
  const summaries: TurnSummary[] = turns.map((t) => buildTurnSummary(t, readBlob, previewText));

  let store: DecisionStore;
  try {
    store = new DecisionStore(v.out);
  } catch (e) {
    throw new ReplayError(`cannot open output store: ${(e as Error)?.message ?? e}`);
  }
  const summary: ReplaySummary = { runId: opts.runId, turns: summaries.length, written: 0, duplicates: 0, errors: 0, records: [] };
  const append = (rec: DecisionRecord) => {
    if (store.append(rec)) summary.written += 1;
    else summary.duplicates += 1;
    if (rec.value === 'error') summary.errors += 1;
    summary.records.push(rec);
  };
  // Identity is (run, turn/window, judgment, fingerprint, version) for
  // success and model failures alike; reason text never enters the key,
  // and a stored record is never retried without a fingerprint/version
  // change. Cancellation is control flow, not a model failure: it is not
  // persisted, so the next replay retries the cancelled judgment.
  const errorRec = (kind: string, reason: string, identity: Record<string, unknown>, record: Partial<DecisionRecord>, fp: string): DecisionRecord => ({
    key: dedupeKey({ run_id: opts.runId, ...identity, input_fingerprint: fp, version: rawVersion }),
    run_id: opts.runId,
    ts: now(),
    reason: safeReason(reason),
    refs: [],
    model_version: modelVersion,
    input_fingerprint: fp,
    value: 'error',
    error_kind: kind,
    ...record,
  });

  const callModel = async (input: DecideInput): Promise<CallOutcome> => {
    if (opts.signal?.aborted) return { kind: 'cancelled' };
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    // Model and validator each get independent refs/summary copies: a
    // model mutating its input cannot widen the allowed ref set or change
    // later judgments.
    const allowedRefs = Object.freeze([...input.allowedRefs]);
    const modelInput: DecideInput = {
      judgment: input.judgment,
      ...(input.turn ? { turn: JSON.parse(JSON.stringify(input.turn)) as TurnSummary } : {}),
      ...(input.window ? { window: JSON.parse(JSON.stringify(input.window)) as WindowSummary } : {}),
      allowedRefs: [...allowedRefs],
      signal: controller.signal,
    };
    try {
      const abortPromise = new Promise<never>((_, reject) => {
        const fail = () => reject(new Error(timedOut ? 'decision-timeout' : 'decision-cancelled'));
        if (controller.signal.aborted) fail();
        else controller.signal.addEventListener('abort', fail, { once: true });
      });
      const decided = await Promise.race([model.decide(modelInput), abortPromise]);
      const checked = validateDecisionOutput(input.judgment, decided, allowedRefs);
      if (!checked.ok) return { kind: 'error', errorKind: 'invalid-output', reason: checked.error };
      return { kind: 'judged', value: checked.value, reason: checked.reason, refs: checked.refs };
    } catch (e) {
      if (timedOut) return { kind: 'error', errorKind: 'timeout', reason: `model exceeded ${timeoutMs}ms` };
      if (opts.signal?.aborted) return { kind: 'cancelled' };
      return { kind: 'error', errorKind: 'exception', reason: safeReason(String((e as Error)?.message ?? e)) };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  };

  try {
    // Quarantined source lines become isolated error records; judging continues.
    for (const b of bad) {
      const fp = fingerprint({ line: b.line, seq: b.seq, error: b.error });
      append(errorRec('bad-line', `${b.error} at line ${b.line}`, { scope: 'source-line', line: b.line, seq: b.seq }, { seq: b.seq ?? undefined }, fp));
    }

    outer:
    for (let i = 0; i < summaries.length; i++) {
      const s = summaries[i]!;
      const judgments: JudgmentName[] = ['turn-outcome', 'completion-evidence'];
      for (const judgment of judgments) {
        const fp = fingerprint(s);
        const base = { run_id: opts.runId, turnRef: { index: s.turnIndex, nodeId: s.nodeId }, judgment };
        const key = dedupeKey({ ...base, input_fingerprint: fp, version: rawVersion });
        const turnLabel = s.nodeId ?? `turn-${s.turnIndex + 1}`;
        const existing = store.get(key);
        if (existing) {
          summary.duplicates += 1;
          summary.records.push(existing);
          continue;
        }
        if (!s.readable) {
          const kind = s.unreadableReason ?? 'missing-blob';
          append(errorRec(kind, `turn ${turnLabel} (${judgment}) unreadable: ${kind}`, base, { judgment, turn: turnLabel }, fp));
          continue;
        }
        const out = await callModel({ judgment, turn: s, allowedRefs: s.refs, signal: new AbortController().signal });
        if (out.kind === 'cancelled') break outer;
        if (out.kind === 'error') {
          append(errorRec(out.errorKind, out.reason, base, { judgment, turn: turnLabel }, fp));
          continue;
        }
        append({
          key,
          run_id: opts.runId,
          ts: now(),
          judgment,
          turn: turnLabel,
          value: out.value,
          reason: out.reason,
          refs: out.refs,
          model_version: modelVersion,
          input_fingerprint: fp,
        });
      }
      const w: WindowSummary = buildWindowSummary(summaries, i, windowSize);
      const fp = fingerprint(w);
      const win: WindowRef = { start: w.startTurnIndex, end: w.endTurnIndex, size: w.windowSize };
      const wKey = dedupeKey({ run_id: opts.runId, window: win, judgment: 'progress-stagnation', input_fingerprint: fp, version: rawVersion });
      const wExisting = store.get(wKey);
      if (wExisting) {
        summary.duplicates += 1;
        summary.records.push(wExisting);
        continue;
      }
      const wout = await callModel({ judgment: 'progress-stagnation', window: w, allowedRefs: w.refs, signal: new AbortController().signal });
      if (wout.kind === 'cancelled') break outer;
      if (wout.kind === 'error') {
        append(errorRec(wout.errorKind, wout.reason, { window: win, judgment: 'progress-stagnation' }, { judgment: 'progress-stagnation', window: win }, fp));
        continue;
      }
      append({
        key: wKey,
        run_id: opts.runId,
        ts: now(),
        judgment: 'progress-stagnation',
        window: win,
        value: wout.value,
        reason: wout.reason,
        refs: wout.refs,
        model_version: modelVersion,
        input_fingerprint: fp,
      });
    }
    return summary;
  } finally {
    store.close();
  }
}
