/**
 * SQLite quota governor (Card 3). Private directory, 0600 database, WAL,
 * busy timeout and short BEGIN IMMEDIATE transactions. node:sqlite is
 * synchronous, so each public call is one short transaction; concurrent
 * connections serialize on the busy timeout and exactly one wins a race.
 *
 * Counting rules: RPM is a 60-second sliding window, daily resets at the
 * configured timezone midnight, and both windows include active in-flight
 * reservations. Only demonstrably unsent reservations are released by lease
 * expiry or an `unsent` settlement; dispatched attempts with unknown
 * settlement stay counted through their windows (or until upstream
 * reconciliation replaces the estimate without double-counting).
 */
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  resourceKey, type Governor, type GovernorLimit, type GovernorLimits, type HealthRecord,
  type QuotaSource, type ReserveResult, type Reservation, type SettleOutcome, type SettleResult,
} from './governor.ts';
import type { QuotaSnapshot } from './types.ts';
import { zonedDateString, zonedParts } from './schedule.ts';

export const GOVERNOR_SCHEMA_VERSION = 2;
const LEASE_MS = 5 * 60_000;
const COUNTED = `('active', 'settled', 'retained')`;

export interface SqliteGovernorOptions {
  dbPath: string;
  limits: GovernorLimits;
  now?: () => number;
  leaseMs?: number;
  quotaSource?: QuotaSource;
  /** Open without creating/writing (explain path); snapshot only. */
  readOnly?: boolean;
}

interface Row { [k: string]: unknown }

export class SqliteGovernor implements Governor {
  private db: DatabaseSync;
  private limits: GovernorLimits;
  private nowFn: () => number;
  private leaseMs: number;
  private source?: QuotaSource;
  private readOnly: boolean;
  private refreshInFlight = new Map<string, Promise<unknown>>();

  constructor(opts: SqliteGovernorOptions) {
    this.limits = opts.limits;
    this.nowFn = opts.now ?? (() => Date.now());
    this.leaseMs = opts.leaseMs ?? LEASE_MS;
    this.source = opts.quotaSource;
    this.readOnly = opts.readOnly === true;
    if (!this.readOnly) {
      mkdirSync(dirname(opts.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = this.readOnly ? new DatabaseSync(opts.dbPath, { readOnly: true } as any) : new DatabaseSync(opts.dbPath);
    if (this.readOnly) {
      this.db.exec('PRAGMA busy_timeout=5000;');
      return;
    }
    try { chmodSync(opts.dbPath, 0o600); } catch { /* best effort on exotic filesystems */ }
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations (
        id TEXT PRIMARY KEY,
        request_id TEXT UNIQUE NOT NULL,
        resource TEXT NOT NULL,
        limit_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        account TEXT NOT NULL,
        reserved_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        dispatched INTEGER NOT NULL,
        settled_at INTEGER,
        outcome TEXT,
        retained INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_res_resource_time ON reservations(resource, reserved_at);
      CREATE TABLE IF NOT EXISTS quarantine (resource TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS health (key TEXT PRIMARY KEY, cooldown_until INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT);
      CREATE TABLE IF NOT EXISTS upstream (resource TEXT PRIMARY KEY, daily_used INTEGER, daily_limit INTEGER, updated_at INTEGER NOT NULL, observed_at INTEGER, day_key TEXT);
      CREATE TABLE IF NOT EXISTS limit_overrides (limit_name TEXT PRIMARY KEY, daily_limit INTEGER);
    `);
    // v1 ledgers lack observed_at/day_key: add them in place (no data loss).
    const upstreamCols = (this.db.prepare(`PRAGMA table_info(upstream)`).all() as Row[]).map((c) => String(c.name));
    if (!upstreamCols.includes('observed_at')) this.db.exec('ALTER TABLE upstream ADD COLUMN observed_at INTEGER');
    if (!upstreamCols.includes('day_key')) this.db.exec('ALTER TABLE upstream ADD COLUMN day_key TEXT');
    if (!upstreamCols.includes('observed_seq')) this.db.exec('ALTER TABLE upstream ADD COLUMN observed_seq INTEGER');
    const resCols = (this.db.prepare(`PRAGMA table_info(reservations)`).all() as Row[]).map((c) => String(c.name));
    if (!resCols.includes('seq')) this.db.exec('ALTER TABLE reservations ADD COLUMN seq INTEGER NOT NULL DEFAULT 0');
    const ver = this.db.prepare('SELECT value FROM meta WHERE key = \'schema\'').get() as Row | undefined;
    if (!ver) this.db.prepare('INSERT INTO meta (key, value) VALUES (\'schema\', ?)').run(String(GOVERNOR_SCHEMA_VERSION));
    else if (Number(ver.value) !== GOVERNOR_SCHEMA_VERSION) this.db.prepare('UPDATE meta SET value = ? WHERE key = \'schema\'').run(String(GOVERNOR_SCHEMA_VERSION));
  }

  schemaVersion(): number {
    const ver = this.db.prepare('SELECT value FROM meta WHERE key = \'schema\'').get() as Row | undefined;
    return Number(ver?.value ?? 0);
  }

  private now(): number { return this.nowFn(); }

  private dayKey(ts: number, tz: string): string {
    return zonedDateString(new Date(ts), tz);
  }

  private begin(): void { this.db.exec('BEGIN IMMEDIATE'); }
  private commit(): void { this.db.exec('COMMIT'); }
  private rollback(): void { try { this.db.exec('ROLLBACK'); } catch { /* no transaction */ } }

  /** Expire abandoned leases: unsent active reservations release; dispatched
   * ones with unknown settlement convert to retained (still counted). */
  private expireLeases(now: number): void {
    const expired = this.db.prepare(
      `SELECT id, dispatched FROM reservations WHERE status = 'active' AND expires_at <= ?`,
    ).all(now) as Row[];
    for (const row of expired) {
      if (Number(row.dispatched) === 1) {
        this.db.prepare(`UPDATE reservations SET status = 'retained', retained = 1 WHERE id = ?`).run(String(row.id));
      } else {
        this.db.prepare(`UPDATE reservations SET status = 'released' WHERE id = ?`).run(String(row.id));
      }
    }
  }

  private dayCount(resource: string, limit: GovernorLimit, now: number): number {
    const tz = limit.dailyResetTimezone ?? 'UTC';
    const today = this.dayKey(now, tz);
    const rows = this.db.prepare(
      `SELECT reserved_at FROM reservations WHERE resource = ? AND status IN ${COUNTED}`,
    ).all(resource) as Row[];
    return rows.filter((r) => this.dayKey(Number(r.reserved_at), tz) === today).length;
  }

  private rpmCount(resource: string, now: number, excludeRequestId?: string): number {
    const row = excludeRequestId === undefined
      ? this.db.prepare(
        `SELECT COUNT(*) AS c FROM reservations WHERE resource = ? AND status IN ${COUNTED} AND reserved_at > ?`,
      ).get(resource, now - 60_000) as Row
      : this.db.prepare(
        `SELECT COUNT(*) AS c FROM reservations WHERE resource = ? AND status IN ${COUNTED} AND reserved_at > ? AND request_id != ?`,
      ).get(resource, now - 60_000, excludeRequestId) as Row;
    return Number(row.c);
  }

  private quarantineUntil(resource: string): number | undefined {
    const row = this.db.prepare('SELECT until FROM quarantine WHERE resource = ?').get(resource) as Row | undefined;
    return row ? Number(row.until) : undefined;
  }

  private upstreamOf(resource: string): { dailyUsed?: number; dailyLimit?: number; observedAt?: number; observedSeq?: number; dayKey?: string } {
    const row = this.db.prepare('SELECT daily_used, daily_limit, observed_at, observed_seq, day_key FROM upstream WHERE resource = ?').get(resource) as Row | undefined;
    if (!row) return {};
    return {
      ...(row.daily_used !== null && row.daily_used !== undefined ? { dailyUsed: Number(row.daily_used) } : {}),
      ...(row.daily_limit !== null && row.daily_limit !== undefined ? { dailyLimit: Number(row.daily_limit) } : {}),
      ...(row.observed_at !== null && row.observed_at !== undefined ? { observedAt: Number(row.observed_at) } : {}),
      ...(row.observed_seq !== null && row.observed_seq !== undefined ? { observedSeq: Number(row.observed_seq) } : {}),
      ...(row.day_key ? { dayKey: String(row.day_key) } : {}),
    };
  }

  /** Next daily-reset midnight (ms) in the limit timezone, computed read-only. */
  private nextDailyResetMs(now: number, tz: string): number {
    const parts = zonedParts(new Date(now), tz);
    // Candidate: next calendar day at 00:00 in that zone. Resolve through
    // the zone offset so DST transitions keep the instant exact.
    const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1, 0, 0, 0));
    const guess = next.getTime();
    const offsetOf = (ms: number): number => {
      const p = zonedParts(new Date(ms), tz);
      const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
      return asUtc - Math.floor(ms / 1000) * 1000;
    };
    let candidate = guess - offsetOf(guess);
    candidate = guess - offsetOf(candidate);
    return candidate;
  }

  /** Effective daily usage: upstream baseline (scoped to its observation
   * day) plus local claims not yet reflected in it. A sent (dispatched)
   * claim from before the observation is assumed reflected; an unsent
   * (undispatched) claim is never reflected, so it stays counted on top
   * of the baseline until it is dispatched, released or expires. An
   * expired (different-day) baseline and limit override both fall back
   * to the configured daily limit: an observed override never outlives
   * its observation day. */
  private effectiveDaily(resource: string, limit: GovernorLimit, now: number, excludeRequestId?: string): { used: number; limit?: number } {
    const tz = limit.dailyResetTimezone ?? 'UTC';
    const today = this.dayKey(now, tz);
    const upstream = this.upstreamOf(resource);
    const dailyLimit = (upstream.dayKey === today && upstream.dailyLimit !== undefined)
      ? upstream.dailyLimit
      : limit.daily;
    const rows = this.db.prepare(
      `SELECT reserved_at, seq, dispatched, status, request_id FROM reservations WHERE resource = ? AND status IN ${COUNTED}`,
    ).all(resource) as Row[];
    const localToday = rows.filter((r) =>
      this.dayKey(Number(r.reserved_at), tz) === today
      && (excludeRequestId === undefined || String(r.request_id) !== excludeRequestId));
    const baselineLive = upstream.dailyUsed !== undefined && upstream.dayKey === today;
    if (!baselineLive) return { used: localToday.length, ...(dailyLimit !== undefined ? { limit: dailyLimit } : {}) };
    const observedSeq = upstream.observedSeq ?? -1;
    const unreflected = localToday.filter((r) =>
      Number(r.seq ?? 0) > observedSeq
      || (Number(r.dispatched) === 0 && String(r.status) === 'active')).length;
    return { used: (upstream.dailyUsed ?? 0) + unreflected, ...(dailyLimit !== undefined ? { limit: dailyLimit } : {}) };
  }

  private toReservation(row: Row): Reservation {
    return {
      id: String(row.id), requestId: String(row.request_id), resource: String(row.resource),
      limit: String(row.limit_name), provider: String(row.provider), account: String(row.account),
      reservedAt: Number(row.reserved_at), expiresAt: Number(row.expires_at),
      dispatched: Number(row.dispatched) === 1,
    };
  }

  snapshot(args?: { limit?: string }): QuotaSnapshot {
    if (this.readOnly) return this.snapshotLocked(args?.limit);
    return this.withTx(() => this.snapshotLocked(args?.limit));
  }

  private snapshotLocked(limitName?: string): QuotaSnapshot {
    const now = this.now();
    if (!this.readOnly) this.expireLeases(now);
    const names = limitName ? [limitName] : Object.keys(this.limits);
    const limits: QuotaSnapshot['limits'] = {};
    for (const name of names) {
      const limit = this.limits[name];
      if (!limit) continue;
      const resource = resourceKey(limit, name);
      const { used: dailyUsed, limit: dailyLimit } = this.effectiveDaily(resource, limit, now);
      const rpmUsed = this.rpmCount(resource, now);
      const qUntil = this.quarantineUntil(resource);
      const exhausted = qUntil !== undefined && now < qUntil
        || (dailyLimit !== undefined && dailyUsed >= dailyLimit)
        || (limit.rpm !== undefined && rpmUsed >= limit.rpm);
      const healthRow = this.db.prepare('SELECT cooldown_until, status, reason FROM health WHERE key = ?').get(resource) as Row | undefined;
      const health = healthRow ? { cooldownUntil: Number(healthRow.cooldown_until), status: String(healthRow.status), ...(healthRow.reason ? { reason: String(healthRow.reason) } : {}) } : undefined;
      limits[name] = {
        rpmUsed, ...(limit.rpm !== undefined ? { rpmLimit: limit.rpm, rpmRemaining: Math.max(0, limit.rpm - rpmUsed) } : {}),
        dailyUsed, ...(dailyLimit !== undefined ? { dailyLimit, dailyRemaining: Math.max(0, dailyLimit - dailyUsed) } : {}),
        exhausted,
        resetAt: this.nextDailyResetMs(now, limit.dailyResetTimezone ?? 'UTC'),
        ...(health ? { health } : {}),
        ...(qUntil !== undefined && now < qUntil ? { quarantineUntil: qUntil, reason: 'quarantined' } : {}),
      };
    }
    return { limits };
  }

  reserve(args: { requestId: string; limit: string; dispatched?: boolean }): ReserveResult {
    return this.withTx(() => {
      const now = this.now();
      this.expireLeases(now);
      const limit = this.limits[args.limit];
      if (!limit) return { granted: false, reason: `unknown limit ${args.limit}`, snapshot: this.snapshotLocked(args.limit) };
      const resource = resourceKey(limit, args.limit);
      const existing = this.db.prepare('SELECT * FROM reservations WHERE request_id = ?').get(args.requestId) as Row | undefined;
      if (existing) {
        if (String(existing.resource) !== resource) {
          return { granted: false, reason: `request id ${args.requestId} already claims another resource`, snapshot: this.snapshotLocked(args.limit) };
        }
        if (String(existing.status) === 'released') {
          return { granted: false, reason: `request id ${args.requestId} was released as unsent`, snapshot: this.snapshotLocked(args.limit) };
        }
        // A dispatched, settled or retained claim is not a new send
        // permission: reusing its id for another real send would undercount.
        if (String(existing.status) === 'settled' || String(existing.status) === 'retained' || Number(existing.dispatched) === 1) {
          return { granted: false, reason: `request id ${args.requestId} was already dispatched/settled and cannot be reused for a new send`, snapshot: this.snapshotLocked(args.limit) };
        }
        if (args.dispatched && Number(existing.dispatched) === 0) {
          // Promoting an existing undispatched lease is a new send: it must
          // revalidate the current window/quarantine atomically. The lease
          // is excluded from its own occupancy so it does not self-count,
          // and its timestamp is reset to dispatch time so an old lease
          // cannot slip through a later RPM/daily window.
          const promoteQ = this.quarantineUntil(resource);
          if (promoteQ !== undefined && now < promoteQ) {
            return { granted: false, reason: `quarantined until ${new Date(promoteQ).toISOString()}`, snapshot: this.snapshotLocked(args.limit) };
          }
          const rpmExcludingSelf = this.rpmCount(resource, now, args.requestId);
          if (limit.rpm !== undefined && rpmExcludingSelf >= limit.rpm) {
            return { granted: false, reason: `rpm quota exhausted (${rpmExcludingSelf}/${limit.rpm})`, snapshot: this.snapshotLocked(args.limit) };
          }
          const { used: dailyExcludingSelf, limit: dailyLimit } = this.effectiveDaily(resource, limit, now, args.requestId);
          if (dailyLimit !== undefined && dailyExcludingSelf >= dailyLimit) {
            return { granted: false, reason: `daily quota exhausted (${dailyExcludingSelf}/${dailyLimit})`, snapshot: this.snapshotLocked(args.limit) };
          }
          this.db.prepare(
            `UPDATE reservations SET dispatched = 1, reserved_at = ?, expires_at = ?, seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM reservations) WHERE id = ?`,
          ).run(now, now + this.leaseMs, String(existing.id));
          const promoted = this.db.prepare('SELECT * FROM reservations WHERE id = ?').get(String(existing.id)) as Row;
          return { granted: true, idempotent: true, reservation: this.toReservation(promoted), snapshot: this.snapshotLocked(args.limit) };
        }
        return { granted: true, idempotent: true, reservation: this.toReservation(existing), snapshot: this.snapshotLocked(args.limit) };
      }
      const qUntil = this.quarantineUntil(resource);
      if (qUntil !== undefined && now < qUntil) {
        return { granted: false, reason: `quarantined until ${new Date(qUntil).toISOString()}`, snapshot: this.snapshotLocked(args.limit) };
      }
      const rpmUsed = this.rpmCount(resource, now);
      if (limit.rpm !== undefined && rpmUsed >= limit.rpm) {
        return { granted: false, reason: `rpm quota exhausted (${rpmUsed}/${limit.rpm})`, snapshot: this.snapshotLocked(args.limit) };
      }
      const { used: dailyUsed, limit: dailyLimit } = this.effectiveDaily(resource, limit, now);
      if (dailyLimit !== undefined && dailyUsed >= dailyLimit) {
        return { granted: false, reason: `daily quota exhausted (${dailyUsed}/${dailyLimit})`, snapshot: this.snapshotLocked(args.limit) };
      }
      const id = `res-${args.requestId}`;
      const dispatched = args.dispatched === true;
      this.db.prepare(
        `INSERT INTO reservations (id, request_id, resource, limit_name, provider, account, reserved_at, expires_at, status, dispatched, seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM reservations))`,
      ).run(id, args.requestId, resource, args.limit, limit.provider, limit.account, now, now + this.leaseMs, dispatched ? 1 : 0);
      const row = this.db.prepare('SELECT * FROM reservations WHERE id = ?').get(id) as Row;
      return { granted: true, reservation: this.toReservation(row), snapshot: this.snapshotLocked(args.limit) };
    });
  }

  settle(reservationId: string, outcome: SettleOutcome): SettleResult {
    return this.withTx(() => {
      const now = this.now();
      const row = this.db.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId) as Row | undefined;
      if (!row) return { settled: false };
      if (String(row.status) !== 'active') return { settled: true, idempotent: true };
      // Only demonstrably unsent (never dispatched) claims may release.
      // An unsent settle for an already-dispatched claim is unknown: it
      // stays counted (retained) instead of freeing the send.
      if (outcome.status === 'unsent' && Number(row.dispatched) === 1) {
        this.db.prepare(
          `UPDATE reservations SET status = 'retained', settled_at = ?, outcome = 'unknown', retained = 1, dispatched = 1 WHERE id = ?`,
        ).run(now, reservationId);
        return { settled: true };
      }
      const status = outcome.status === 'unsent' ? 'released' : outcome.status === 'unknown' ? 'retained' : 'settled';
      const settledDispatched = outcome.status === 'unsent' ? Number(row.dispatched) : 1;
      this.db.prepare(
        `UPDATE reservations SET status = ?, settled_at = ?, outcome = ?, retained = ?, dispatched = ? WHERE id = ?`,
      ).run(status, now, outcome.status, status === 'retained' ? 1 : 0, settledDispatched, reservationId);
      if (outcome.status === 'sent-429') {
        const until = outcome.resetAt ?? now + (outcome.retryAfterMs ?? 60_000);
        this.db.prepare(
          `INSERT INTO quarantine (resource, until, reason) VALUES (?, ?, '429') ON CONFLICT(resource) DO UPDATE SET until = excluded.until, reason = excluded.reason`,
        ).run(String(row.resource), until);
      }
      if (outcome.healthCooldownMs) {
        this.db.prepare(
          `INSERT INTO health (key, cooldown_until, status, reason) VALUES (?, ?, 'cooling', ?) ON CONFLICT(key) DO UPDATE SET cooldown_until = excluded.cooldown_until, status = excluded.status, reason = excluded.reason`,
        ).run(String(row.resource), now + outcome.healthCooldownMs, outcome.status);
      }
      return { settled: true };
    });
  }

  quarantine(limit: string, until: number, reason: string): void {
    const lim = this.limits[limit];
    if (!lim) return;
    this.withTx(() => {
      this.db.prepare(
        `INSERT INTO quarantine (resource, until, reason) VALUES (?, ?, ?) ON CONFLICT(resource) DO UPDATE SET until = excluded.until, reason = excluded.reason`,
      ).run(resourceKey(lim, limit), until, reason);
    });
  }

  recordHealth(key: string, health: { cooldownMs: number; status: string; reason?: string }): void {
    this.withTx(() => {
      this.db.prepare(
        `INSERT INTO health (key, cooldown_until, status, reason) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET cooldown_until = excluded.cooldown_until, status = excluded.status, reason = excluded.reason`,
      ).run(key, this.now() + health.cooldownMs, health.status, health.reason ?? '');
    });
  }

  health(key: string): HealthRecord | undefined {
    const row = this.db.prepare('SELECT cooldown_until, status, reason FROM health WHERE key = ?').get(key) as Row | undefined;
    if (!row) return undefined;
    return { cooldownUntil: Number(row.cooldown_until), status: String(row.status), ...(row.reason ? { reason: String(row.reason) } : {}) };
  }

  reconcileUpstream(args: { limit: string; dailyUsed?: number; dailyLimit?: number; dailyRemaining?: number; observedSeq?: number; observedAt?: number; dayKey?: string }): QuotaSnapshot {
    return this.withTx(() => {
      const limit = this.limits[args.limit];
      if (!limit) return this.snapshotLocked(args.limit);
      const resource = resourceKey(limit, args.limit);
      const now = this.now();
      const tz = limit.dailyResetTimezone ?? 'UTC';
      const dayKey = args.dayKey ?? this.dayKey(now, tz);
      const prev = this.upstreamOf(resource);
      // Prior values are only reusable for the same observation day: a
      // previous-day limit override or usage must not be resurrected by
      // a partial observation stamped with today's date.
      const prevLive = prev.dayKey === dayKey ? prev : {};
      const dailyLimit = args.dailyLimit ?? prevLive.dailyLimit ?? limit.daily;
      // Remaining-only observations (including remaining=0, i.e. exhausted)
      // normalize against the applicable same-day/configured limit.
      const dailyUsed = args.dailyUsed
        ?? (args.dailyRemaining !== undefined && dailyLimit !== undefined
          ? Math.max(0, dailyLimit - args.dailyRemaining)
          : prevLive.dailyUsed);
      // Only an observation carrying fresh usage (a used count, or a
      // remaining count normalized above) may advance the usage boundary.
      // A limit-only observation updates the limit but retains the previous
      // usage baseline and sequence boundary, so sends already counted on
      // top of that baseline (e.g. dispatched after it) are never absorbed
      // into it. When a usage-bearing observation applies, the boundary is
      // captured before the probe (see refresh): claims dispatched while
      // the probe was in flight get a higher seq and stay unreflected.
      const hasFreshUsage = args.dailyUsed !== undefined || args.dailyRemaining !== undefined;
      const observedSeq = hasFreshUsage
        ? args.observedSeq ?? Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM reservations').get() as Row).m)
        : prevLive.observedSeq ?? -1;
      const observedAt = args.observedAt ?? now;
      this.db.prepare(
        `INSERT INTO upstream (resource, daily_used, daily_limit, updated_at, observed_at, day_key, observed_seq) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(resource) DO UPDATE SET daily_used = excluded.daily_used, daily_limit = excluded.daily_limit, updated_at = excluded.updated_at, observed_at = excluded.observed_at, day_key = excluded.day_key, observed_seq = excluded.observed_seq`,
      ).run(resource, dailyUsed ?? null, dailyLimit ?? null, now, observedAt, dayKey, Number(observedSeq));
      if (dailyLimit !== undefined) {
        this.db.prepare(
          `INSERT INTO limit_overrides (limit_name, daily_limit) VALUES (?, ?) ON CONFLICT(limit_name) DO UPDATE SET daily_limit = excluded.daily_limit`,
        ).run(resource, dailyLimit);
      }
      return this.snapshotLocked(args.limit);
    });
  }

  /** Deduplicated async upstream refresh: concurrent callers share one probe.
   * The resource identity, reset day and claim sequence boundary are
   * captured BEFORE the async probe, so claims dispatched while the probe
   * is in flight are never treated as reflected in its result. */
  refresh(limit: string): Promise<QuotaSnapshot> {
    const existing = this.refreshInFlight.get(limit);
    if (existing) return existing as Promise<QuotaSnapshot>;
    const limitDef = this.limits[limit];
    const capturedAt = this.now();
    const capturedDay = limitDef ? this.dayKey(capturedAt, limitDef.dailyResetTimezone ?? 'UTC') : undefined;
    const capturedSeq = Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM reservations').get() as Row).m);
    const capturedResource = limitDef ? resourceKey(limitDef, limit) : undefined;
    const p = (async () => {
      try {
        const obs = this.source?.observe ? await this.source.observe(limit) : undefined;
        if (obs) {
          // Re-check identity at apply time: a limit redefined during the
          // probe must not reconcile against a different resource.
          const nowDef = this.limits[limit];
          if (nowDef && capturedResource && resourceKey(nowDef, limit) !== capturedResource) return this.snapshot({ limit });
          return this.reconcileUpstream({ limit, ...obs, observedSeq: capturedSeq, observedAt: capturedAt, ...(capturedDay ? { dayKey: capturedDay } : {}) });
        }
      } finally {
        this.refreshInFlight.delete(limit);
      }
      return this.snapshot({ limit });
    })();
    this.refreshInFlight.set(limit, p);
    return p;
  }

  private withTx<T>(fn: () => T): T {
    this.begin();
    try {
      const out = fn();
      this.commit();
      return out;
    } catch (e) {
      this.rollback();
      throw e;
    }
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
