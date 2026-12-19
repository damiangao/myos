/**
 * Quota governor contract (Card 3). Account-scoped on purpose: the resource
 * key is provider + account alias (or an opaque key alias) + limit name, so
 * every participating client of the same account shares one ledger.
 * Reservations are atomic and idempotent; a snapshot is advisory only, and
 * any admission that might exceed the quota must stop.
 */
import type { QuotaSnapshot } from './types.ts';

export interface GovernorLimit {
  provider: string;
  account: string;
  scope: 'account' | 'key';
  rpm?: number;
  daily?: number;
  dailyResetTimezone?: string;
}

export type GovernorLimits = Record<string, GovernorLimit>;

export interface Reservation {
  id: string;
  requestId: string;
  resource: string;
  limit: string;
  provider: string;
  account: string;
  reservedAt: number;
  expiresAt: number;
  dispatched: boolean;
}

export interface ReserveResult {
  granted: boolean;
  reservation?: Reservation;
  reason?: string;
  idempotent?: boolean;
  snapshot: QuotaSnapshot;
}

export type SettleStatus = 'sent-ok' | 'sent-429' | 'sent-5xx' | 'unsent' | 'unknown';

export interface SettleOutcome {
  status: SettleStatus;
  retryAfterMs?: number;
  resetAt?: number;
  healthCooldownMs?: number;
}

export interface SettleResult {
  settled: boolean;
  idempotent?: boolean;
}

export interface HealthRecord {
  cooldownUntil: number;
  status: string;
  reason?: string;
}

/** Optional upstream quota observation source (injected, async, cached). */
export interface QuotaSource {
  observe?(limit: string): Promise<{ dailyUsed?: number; dailyLimit?: number; dailyRemaining?: number } | undefined>;
}

export interface Governor {
  reserve(args: { requestId: string; limit: string; dispatched?: boolean }): ReserveResult;
  settle(reservationId: string, outcome: SettleOutcome): SettleResult;
  snapshot(args?: { limit?: string }): QuotaSnapshot;
  quarantine(limit: string, until: number, reason: string): void;
  recordHealth(key: string, health: { cooldownMs: number; status: string; reason?: string }): void;
  health(key: string): HealthRecord | undefined;
  reconcileUpstream(args: { limit: string; dailyUsed?: number; dailyLimit?: number; dailyRemaining?: number }): QuotaSnapshot;
  /** Deduplicated async upstream refresh when a quota source is configured. */
  refresh?(limit: string): Promise<QuotaSnapshot>;
  close(): void;
}

/** Resource identity for a limit: provider/account (or opaque key alias) + limit. */
export function resourceKey(limit: GovernorLimit, limitName: string): string {
  const who = limit.scope === 'key' ? `key:${limit.account}` : `account:${limit.account}`;
  return `${limit.provider}/${who}/${limitName}`;
}
