/**
 * Host-neutral routing kernel types (Card 1).
 * No imports from MYOS, Pi, provider SDKs or UI modules: hosts adapt
 * credentials and model calls to these shapes.
 */

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];

/** Transports dynamically proven to honor a guarded fetch (Card 0). Limited
 * routes using any other transport must be refused by the host adapter. */
export const PROVEN_GUARDED_TRANSPORTS = ['openai-completions'] as const;
export function isProvenGuardedTransport(t: string | undefined): boolean {
  return !!t && (PROVEN_GUARDED_TRANSPORTS as readonly string[]).includes(t);
}

export interface Price {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface AccountDef {
  provider: string;
  /** Optional host-side registration id when one provider has several aliases. */
  providerId?: string;
}

export interface CalendarDef {
  timezone?: string;
  /** Inclusive last valid date (YYYY-MM-DD in the calendar timezone). */
  validUntil?: string;
  holidays: string[];
}

export interface SchedulePeak {
  weekdays: string[];
  windows: string[];
  holidaysExcluded?: string;
}

export interface ScheduleDef {
  timezone: string;
  peak: SchedulePeak;
}

export interface LimitDef {
  account: string;
  scope: 'account' | 'key';
  type: 'request-quota';
  rpm?: number;
  daily?: number;
  dailyResetTimezone?: string;
  source?: string;
  on429?: string;
}

export interface DiscountDef {
  when: { schedule: string };
  factor: number;
}

export interface OfferDef {
  provider: string;
  account: string;
  model: string;
  thinking?: string;
  /** Declared supported thinking levels for this offer, when known. */
  thinkingLevels?: string[];
  limit?: string;
  price?: Price;
  discounts?: DiscountDef[];
  /** Provider transport id, used for guarded-fetch admission checks. */
  transport?: string;
}

export interface CandidateDef {
  use: string;
  when?: { schedule?: string };
}

export interface RouteDef {
  /** Ordered candidates after extends expansion. */
  candidates: CandidateDef[];
}

export interface CompiledPolicy {
  version: 1;
  timezone?: string;
  accounts: Record<string, AccountDef>;
  calendars: Record<string, CalendarDef>;
  schedules: Record<string, ScheduleDef>;
  limits: Record<string, LimitDef>;
  offers: Record<string, OfferDef>;
  routes: Record<string, RouteDef>;
  /** Deterministic revision of the compiled policy. */
  policyRev: string;
}

export interface PolicyIssue {
  path: string;
  code: string;
  message: string;
}

export interface PolicyCapabilities {
  thinkingLevels?: string[];
}

export type QuotaLimitSnapshot = {
  rpmUsed?: number;
  rpmLimit?: number;
  rpmRemaining?: number;
  dailyUsed?: number;
  dailyLimit?: number;
  dailyRemaining?: number;
  exhausted?: boolean;
  quarantineUntil?: number | string | Date;
  resetAt?: number | string | Date;
  /** Offer/resource health cooldown from the ledger (read-only, may be expired). */
  health?: { cooldownUntil: number | string | Date; status?: string; reason?: string };
  reason?: string;
  source?: string;
};

export interface QuotaSnapshot {
  account?: string;
  provider?: string;
  /** Keyed by limit name, or by offer name, or by account alias. */
  limits: Record<string, QuotaLimitSnapshot>;
}

export type HealthEntry = {
  cooldownUntil?: number | string | Date;
  status?: string;
  reason?: string;
};
export type HealthSnapshot = Record<string, HealthEntry>;

export type AvailabilityValue =
  | boolean
  | { available: boolean; reason?: string }
  | { ok: boolean; reason?: string };
export type AvailabilitySnapshot = Record<string, AvailabilityValue>;

export interface ResolveInput {
  now: Date | number | string;
  quota?: QuotaSnapshot;
  health?: HealthSnapshot;
  availability?: AvailabilitySnapshot;
  pinned?: { offer: string; thinking?: string };
  /** Per-offer transport guard proof override: offer name -> guarded? */
  guardedTransports?: Record<string, boolean>;
}

export interface RouteReason {
  kind: 'selected' | 'skipped' | 'pinned' | 'failover' | 'warning';
  offer?: string;
  code: string;
  message: string;
}

export interface Decision {
  status: 'selected';
  route: string;
  offer: string;
  provider: string;
  /** Host physical registration id checked for this account (may differ from provider). */
  providerId?: string;
  account: string;
  /** First-request lease identity claimed before durable commit, when any. */
  firstRequestId?: string;
  model: string;
  thinking: string;
  price?: Price;
  /** Effective price factor after active discounts (1 = list price). */
  priceFactor: number;
  policyRev: string;
  candidateIndex: number;
  limit?: string;
  transport?: string;
  reasons: RouteReason[];
  warnings: string[];
}

export interface NoCandidateResult {
  status: 'no-candidate';
  code: 'no-available-candidate';
  route: string;
  policyRev: string;
  reasons: RouteReason[];
  warnings: string[];
  candidates: { offer: string; reasons: RouteReason[] }[];
}

export type ResolveResult = Decision | NoCandidateResult;
