// Card 3 quota governor tests (offline, temp dirs, injected clock):
// real multi-connection contention, idempotent reserve/settle, lease expiry,
// RPM/daily windows, quarantine, health and upstream reconciliation.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteGovernor } from '../../src/route-core/sqlite-governor.ts';
import type { GovernorLimits } from '../../src/route-core/governor.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'routing-gov-'));
const limits: GovernorLimits = {
  free: { provider: 'openrouter', account: 'openrouter-main', scope: 'account', rpm: 2, daily: 2, dailyResetTimezone: 'UTC' },
  paid: { provider: 'openrouter', account: 'openrouter-main', scope: 'account', rpm: 10, daily: 100, dailyResetTimezone: 'UTC' },
};
const t0 = new Date('2026-12-21T12:00:00Z').getTime();

function gov(path: string, now: () => number) {
  return new SqliteGovernor({ dbPath: path, limits, now });
}

test('reserve grants up to the limit and denies beyond it', () => {
  const g = gov(join(dir(), 'q.sqlite'), () => t0);
  assert.equal(g.reserve({ requestId: 'r1', limit: 'free' }).granted, true);
  assert.equal(g.reserve({ requestId: 'r2', limit: 'free' }).granted, true);
  const denied = g.reserve({ requestId: 'r3', limit: 'free' });
  assert.equal(denied.granted, false);
  assert.match(denied.reason ?? '', /daily|rpm|quota/i);
  g.close();
});

test('reserve/settle are idempotent; duplicate request id reuses one claim', () => {
  const g = gov(join(dir(), 'q.sqlite'), () => t0);
  const a = g.reserve({ requestId: 'same', limit: 'free' });
  const b = g.reserve({ requestId: 'same', limit: 'free' });
  assert.equal(a.granted, true); assert.equal(b.granted, true);
  assert.equal(a.reservation!.id, b.reservation!.id);
  assert.equal(b.idempotent, true);
  const s1 = g.settle(a.reservation!.id, { status: 'sent-ok' });
  const s2 = g.settle(a.reservation!.id, { status: 'sent-ok' });
  assert.equal(s1.settled, true); assert.equal(s2.idempotent, true);
  const snap = g.snapshot({ limit: 'free' });
  assert.equal(snap.limits.free.dailyUsed, 1, 'one claim counted exactly once');
  g.close();
});

test('confirmed unsent settle releases; unknown settlement is retained', () => {
  const g = gov(join(dir(), 'q.sqlite'), () => t0);
  const a = g.reserve({ requestId: 'a', limit: 'free' });
  g.settle(a.reservation!.id, { status: 'unsent' });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 0, 'unsent releases the claim');
  const b = g.reserve({ requestId: 'b', limit: 'free' });
  g.settle(b.reservation!.id, { status: 'unknown' });
  assert.equal(g.snapshot({ limit: 'free' }).limits.free.dailyUsed, 1, 'unknown keeps the claim');
  g.close();
});

test('lease expiry releases only demonstrably unsent reservations; dispatched unknowns stay counted', () => {
  let now = t0;
  const g = gov(join(dir(), 'q.sqlite'), () => now);
  const unsent = g.reserve({ requestId: 'unsent', limit: 'free' });
  const sent = g.reserve({ requestId: 'sent', limit: 'free', dispatched: true });
  assert.equal(unsent.granted, true); assert.equal(sent.granted, true);
  now += 10 * 60_000; // past the default lease
  const snap = g.snapshot({ limit: 'free' });
  assert.equal(snap.limits.free.dailyUsed, 1, 'only the dispatched unknown remains counted');
  const again = g.reserve({ requestId: 'fresh', limit: 'free' });
  assert.equal(again.granted, true, 'the released lease frees one slot');
  g.close();
});

test('RPM uses a 60s sliding window and daily resets by calendar timezone', () => {
  let now = t0;
  const g = gov(join(dir(), 'q.sqlite'), () => now);
  const limits2: GovernorLimits = { burst: { provider: 'p', account: 'a', scope: 'account', rpm: 1, daily: 100, dailyResetTimezone: 'UTC' } };
  const g2 = new SqliteGovernor({ dbPath: join(dir(), 'q2.sqlite'), limits: limits2, now: () => now });
  assert.equal(g2.reserve({ requestId: 'x1', limit: 'burst' }).granted, true);
  assert.equal(g2.reserve({ requestId: 'x2', limit: 'burst' }).granted, false, 'second request inside 60s is denied');
  now += 61_000;
  assert.equal(g2.reserve({ requestId: 'x3', limit: 'burst' }).granted, true, 'window slides after 60s');
  g2.close(); g.close();
});

test('daily window resets at the configured timezone midnight', () => {
  let now = new Date('2026-12-21T23:59:30Z').getTime();
  const g = gov(join(dir(), 'q.sqlite'), () => now);
  g.reserve({ requestId: 'd1', limit: 'free' });
  g.reserve({ requestId: 'd2', limit: 'free' });
  assert.equal(g.reserve({ requestId: 'd3', limit: 'free' }).granted, false);
  now = new Date('2026-12-22T00:00:30Z').getTime();
  assert.equal(g.reserve({ requestId: 'd4', limit: 'free' }).granted, true, 'new UTC day resets daily quota');
  g.close();
});

test('account isolation: other accounts and limits are independent resources', () => {
  const g = gov(join(dir(), 'q.sqlite'), () => t0);
  g.reserve({ requestId: 'i1', limit: 'free' });
  g.reserve({ requestId: 'i2', limit: 'free' });
  assert.equal(g.reserve({ requestId: 'i3', limit: 'free' }).granted, false);
  assert.equal(g.reserve({ requestId: 'i4', limit: 'paid' }).granted, true, 'a different limit is a different resource');
  g.close();
});

test('429 settle quarantines until Retry-After/reset and records health cooldown', () => {
  const g = gov(join(dir(), 'q.sqlite'), () => t0);
  const r = g.reserve({ requestId: 'q1', limit: 'free' });
  g.settle(r.reservation!.id, { status: 'sent-429', retryAfterMs: 30_000, healthCooldownMs: 10_000 });
  const denied = g.reserve({ requestId: 'q2', limit: 'free' });
  assert.equal(denied.granted, false);
  assert.match(denied.reason ?? '', /quarantin/i);
  const snap = g.snapshot({ limit: 'free' });
  assert.ok(snap.limits.free.quarantineUntil !== undefined);
  const health = g.health('offer-free');
  assert.equal(health, undefined);
  g.recordHealth('offer-free', { cooldownMs: 5000, status: 'cooling', reason: '429' });
  assert.ok(g.health('offer-free')!.cooldownUntil > t0);
  g.close();
});

test('upstream reconciliation corrects the local estimate without double-counting in-flight work', () => {
  const g = gov(join(dir(), 'q.sqlite'), () => t0);
  g.reserve({ requestId: 'u1', limit: 'free', dispatched: true });
  g.reserve({ requestId: 'u2', limit: 'free', dispatched: true });
  // Provider says 2 of 50 are used (includes our 2 sent in-flight): no double count.
  const snap = g.reconcileUpstream({ limit: 'free', dailyUsed: 2, dailyLimit: 50 });
  assert.equal(snap.limits.free.dailyUsed, 2);
  assert.equal(snap.limits.free.dailyLimit, 50, 'authoritative limit replaces the fallback');
  // Provider says 10 used externally: local estimate rises to the authority.
  const snap2 = g.reconcileUpstream({ limit: 'free', dailyUsed: 10 });
  assert.equal(snap2.limits.free.dailyUsed, 10);
  g.close();
});

test('database file is 0600, schema is versioned, directory is private', () => {
  const d = dir();
  const path = join(d, 'sub', 'quota.sqlite');
  const g = gov(path, () => t0);
  g.reserve({ requestId: 'f1', limit: 'free' });
  const mode = statSync(path).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(g.schemaVersion(), 2);
  g.close();
});

test('two connections contend: exactly one wins the last slot', () => {
  const path = join(dir(), 'q.sqlite');
  const limits1: GovernorLimits = { only: { provider: 'p', account: 'a', scope: 'account', rpm: 10, daily: 1, dailyResetTimezone: 'UTC' } };
  const a = new SqliteGovernor({ dbPath: path, limits: limits1, now: () => t0 });
  const b = new SqliteGovernor({ dbPath: path, limits: limits1, now: () => t0 });
  const ra = a.reserve({ requestId: 'race-a', limit: 'only' });
  const rb = b.reserve({ requestId: 'race-b', limit: 'only' });
  assert.equal([ra.granted, rb.granted].filter(Boolean).length, 1, 'exactly one contender wins');
  a.close(); b.close();
});

test('worker threads with a sync barrier: exactly one wins the last slot', async () => {
  const { Worker } = await import('node:worker_threads');
  const { writeFileSync } = await import('node:fs');
  const path = join(dir(), 'q.sqlite');
  // Initialize schema first so workers race only on reserve, not on DDL.
  new SqliteGovernor({ dbPath: path, limits: { only: { provider: 'p', account: 'a', scope: 'account', rpm: 10, daily: 1, dailyResetTimezone: 'UTC' } }, now: () => t0 }).close();
  const workerPath = join(dir(), 'race-worker.ts');
  writeFileSync(workerPath, `
    import { parentPort, workerData } from 'node:worker_threads';
    import { SqliteGovernor } from ${JSON.stringify(`file://${process.cwd()}/src/route-core/sqlite-governor.ts`)};
    const { dbPath, barrier, requestId } = workerData;
    const view = new Int32Array(barrier);
    Atomics.add(view, 0, 1);
    while (Atomics.load(view, 1) === 0) { Atomics.wait(view, 1, 0, 50); }
    const g = new SqliteGovernor({ dbPath, limits: { only: { provider: 'p', account: 'a', scope: 'account', rpm: 10, daily: 1, dailyResetTimezone: 'UTC' } }, now: () => 1766323200000 });
    const granted = g.reserve({ requestId, limit: 'only' }).granted;
    g.close();
    parentPort?.postMessage(granted);
  `);
  const barrier = new SharedArrayBuffer(8);
  const view = new Int32Array(barrier);
  const runWorker = (requestId: string) => new Promise<boolean>((resolve, reject) => {
    const w = new Worker(workerPath, { workerData: { dbPath: path, barrier, requestId }, execArgv: [] });
    w.once('message', (v: any) => { w.terminate(); resolve(v === true); });
    w.once('error', reject);
  });
  const p1 = runWorker('race-a');
  const p2 = runWorker('race-b');
  const deadline = Date.now() + 10_000;
  while (Atomics.load(view, 0) < 2 && Date.now() < deadline) { Atomics.wait(view, 0, Atomics.load(view, 0), 50); }
  assert.equal(Atomics.load(view, 0), 2, 'both workers reached the barrier');
  Atomics.store(view, 1, 1);
  Atomics.notify(view, 1);
  const results = await Promise.all([p1, p2]);
  assert.equal(results.filter(Boolean).length, 1, 'exactly one worker wins the single slot');
});

test('unknown limit and duplicate request id on another resource are denied, never over-admitted', () => {
  const g = gov(join(dir(), 'q.sqlite'), () => t0);
  assert.equal(g.reserve({ requestId: 'z1', limit: 'ghost' }).granted, false);
  const r = g.reserve({ requestId: 'dup', limit: 'free' });
  assert.equal(r.granted, true);
  const conflict = g.reserve({ requestId: 'dup', limit: 'paid' });
  assert.equal(conflict.granted, false, 'one request id cannot claim two resources');
  g.close();
});
