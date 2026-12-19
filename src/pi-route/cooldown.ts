/**
 * Local rate-limit cooldown for the standalone Pi extension.
 *
 * Purely in-memory and per-process: a restart (or a fresh Pi process) starts
 * with an empty store and a fresh Play session is equally unaffected. Keys
 * name one physical model resource ("provider/modelId") so that unrelated
 * candidates are never cooled together.
 */

export const DEFAULT_COOLDOWN_MS = 60_000;
export const DEFAULT_COOLDOWN_ENV = 'PI_ROUTE_DEFAULT_COOLDOWN_MS';

/** Maximum absolute time value a JavaScript Date can represent. */
export const MAX_DATE_MS = 8640000000000000;

/** A default cooldown must be a positive safe integer within Date range. */
function isValidDefaultMs(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_DATE_MS;
}

/** An explicit duration may be zero but must stay within Date range. */
function isValidDurationMs(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS;
}

/** Default cooldown when the environment overrides it with a positive integer. */
export function defaultCooldownMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[DEFAULT_COOLDOWN_ENV];
  if (raw === undefined) return DEFAULT_COOLDOWN_MS;
  const value = Number(raw);
  return isValidDefaultMs(value) ? value : DEFAULT_COOLDOWN_MS;
}

function nowMsOf(now: Date | number): number {
  return now instanceof Date ? now.getTime() : now;
}

/**
 * Parse a `Retry-After` header value into milliseconds. Accepts delay
 * seconds or an HTTP date, clamped at zero; returns undefined when the
 * value is absent or malformed.
 */
const HTTP_DATE_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export function parseRetryAfter(value: string | undefined, now: Date | number): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) return undefined;
    const ms = seconds * 1000;
    // The scaled duration itself must be representable as a Date offset:
    // checking only the raw seconds would let e.g. 9999999999999 seconds
    // produce a deadline beyond the Date range.
    if (!isValidDurationMs(ms)) return undefined;
    return ms;
  }
  // Strict IMF-fixdate only: Date.parse() happily accepts legacy shapes
  // such as "-5" or "1.5", which must not be read as a Retry-After date.
  if (!HTTP_DATE_RE.test(trimmed)) return undefined;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  const nowMs = nowMsOf(now);
  if (!Number.isFinite(nowMs)) return undefined;
  const ms = at - nowMs;
  if (!Number.isFinite(ms)) return undefined;
  // A past date clamps to zero; a duration that cannot be added to now
  // without leaving the Date range is rejected.
  if (ms < 0) return 0;
  if (at < -MAX_DATE_MS || at > MAX_DATE_MS) return undefined;
  return ms;
}

/** Retry-After duration from case-insensitive response headers, if any. */
export function retryAfterMsFromHeaders(headers: Record<string, string>, now: Date | number): number | undefined {
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after');
  return entry ? parseRetryAfter(entry[1], now) : undefined;
}

export class CooldownStore {
  #defaultMs: number;
  #until = new Map<string, number>();
  /**
   * Physical keys whose latest rate-limit failure was already observed
   * as a finished assistant message. Unlike the time window this marker
   * survives window expiry: a host retry for the same failure may arrive
   * after a short Retry-After window has already lapsed (the host's own
   * backoff can exceed it), and must not be re-cooled with the default.
   * It is cleared only when the model is dispatched again or reports a
   * successful message, so a genuinely new failure can be observed anew.
   */
  #observed = new Set<string>();

  constructor(defaultMs = DEFAULT_COOLDOWN_MS) {
    this.#defaultMs = isValidDefaultMs(defaultMs) ? defaultMs : DEFAULT_COOLDOWN_MS;
  }

  /** Physical resource key used for isolation: one model of one provider. */
  static keyOf(provider: string, modelId: string): string {
    return `${provider}/${modelId}`;
  }

  /** Mark one physical failure as observed (finished-message path). */
  markObserved(key: string): void {
    this.#observed.add(key);
  }

  /** Whether this physical model's latest failure was already observed. */
  hasObserved(key: string): boolean {
    return this.#observed.has(key);
  }

  /** Forget a prior observation (model dispatched again / succeeded). */
  clearObserved(key: string): void {
    this.#observed.delete(key);
  }

  /**
   * Record an observed rate-limit signal. A later signal only extends the
   * window: a short default never shortens a longer Retry-After already
   * recorded, and a duplicate at the same instant keeps its end.
   */
  record(key: string, now: Date | number, retryAfterMs?: number): void {
    const nowMs = nowMsOf(now);
    if (!Number.isFinite(nowMs)) return;
    // Try, in order, the explicit duration (when valid), the configured
    // default, and the built-in default. Validity is judged on the final
    // deadline against this clock, not on the duration alone: a duration
    // that is representable by itself (for example the maximum Date
    // value, reachable through a huge header, the environment, or the
    // constructor) can still overflow when added to a normal clock, and
    // the next candidate must then be used instead of dropping the
    // cooldown entirely. An invalid explicit duration falls back to the
    // configured default (an abnormal header must still cool with the
    // default, not vanish); a valid zero stays zero and does not cool.
    // Only when even the built-in default cannot be represented may the
    // record be dropped.
    const candidates = retryAfterMs !== undefined && isValidDurationMs(retryAfterMs)
      ? [retryAfterMs, this.#defaultMs, DEFAULT_COOLDOWN_MS]
      : [this.#defaultMs, DEFAULT_COOLDOWN_MS];
    for (const duration of candidates) {
      const end = nowMs + duration;
      if (!Number.isFinite(end) || end < -MAX_DATE_MS || end > MAX_DATE_MS) continue;
      const existing = this.#until.get(key);
      this.#until.set(key, existing === undefined ? end : Math.max(existing, end));
      return;
    }
  }

  isCooling(key: string, now: Date | number): boolean {
    return this.remainingMs(key, now) > 0;
  }

  remainingMs(key: string, now: Date | number): number {
    const end = this.#until.get(key);
    if (end === undefined) return 0;
    const nowMs = nowMsOf(now);
    if (!Number.isFinite(end) || !Number.isFinite(nowMs) || end < -MAX_DATE_MS || end > MAX_DATE_MS) {
      this.#until.delete(key);
      return 0;
    }
    const remaining = end - nowMs;
    if (remaining <= 0) {
      this.#until.delete(key);
      return 0;
    }
    return remaining;
  }

  /** Snapshot of currently cooling resources for diagnostics. */
  entries(now: Date | number): { key: string; remainingMs: number }[] {
    const out: { key: string; remainingMs: number }[] = [];
    for (const key of this.#until.keys()) {
      const remainingMs = this.remainingMs(key, now);
      if (remainingMs > 0) out.push({ key, remainingMs });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }
}
