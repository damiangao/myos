/**
 * OpenRouter rule pack (Card 2, offline). Free-model quota is account-shared:
 * 20 RPM and a daily fallback of 50 requests (1000 only when the account has
 * >= $10 cumulative purchases, which the provider quota observation reports;
 * policy may explicitly override the fallback, and a fresh authoritative
 * observation always wins). Nothing here ever infers a higher limit from
 * credentials, model selection or missing data, and no HTTP is performed.
 */
import type { ProviderRulePack } from './types.ts';
import { mergeSection } from './types.ts';

export const OPENROUTER_FREE_LIMIT = 'openrouter-free';
export const OPENROUTER_FREE_RPM = 20;
export const OPENROUTER_FREE_DAILY_FALLBACK = 50;

export const OPENROUTER_RULE_PACK: ProviderRulePack = {
  id: 'openrouter',
  version: 1,
  validUntil: '2027-06-30',
  description: 'Free model daily quota (account-shared): 20 RPM, daily fallback 50; authoritative key observations may raise it to 1000.',
};

export interface OpenrouterFreeDefaults {
  rpm: number;
  daily: number;
}

export function openrouterFreeDefaults(): OpenrouterFreeDefaults {
  return { rpm: OPENROUTER_FREE_RPM, daily: OPENROUTER_FREE_DAILY_FALLBACK };
}

/** Daily fallback honoring an explicit policy override; absent data stays 50. */
export function openrouterDailyFallback(limit?: { daily?: number }): number {
  return limit?.daily !== undefined && Number.isFinite(limit.daily) && limit.daily > 0
    ? limit.daily
    : OPENROUTER_FREE_DAILY_FALLBACK;
}

export interface OpenrouterKeyObservation {
  dailyLimit?: number;
  dailyRemaining?: number;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * Parse a synthetic /api/v1/key-shaped observation. The provider nests the
 * free quota under `data.free_model_daily_requests` (or at top level) as
 * { limit, remaining } or a bare remaining count. Malformed or absent data
 * yields an empty observation: never unlimited, never 1000 by guesswork.
 */
export function parseOpenrouterKeyObservation(raw: unknown): OpenrouterKeyObservation {
  if (!raw || typeof raw !== 'object') return {};
  const root = raw as Record<string, any>;
  const holder = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, any>;
  const nested = holder.free_model_daily_requests ?? root.free_model_daily_requests;
  if (nested === undefined || nested === null) return {};
  if (typeof nested === 'number') {
    const remaining = num(nested);
    return remaining !== undefined ? { dailyRemaining: remaining } : {};
  }
  if (typeof nested !== 'object') return {};
  const dailyLimit = num(nested.limit ?? nested.dailyLimit ?? nested.max);
  const dailyRemaining = num(nested.remaining ?? nested.dailyRemaining ?? nested.left);
  const out: OpenrouterKeyObservation = {};
  if (dailyLimit !== undefined) out.dailyLimit = dailyLimit;
  if (dailyRemaining !== undefined) out.dailyRemaining = dailyRemaining;
  return out;
}

/** Fill openrouter-free limit defaults into a raw policy; explicit policy wins. */
export function applyOpenrouterDefaults<T extends Record<string, any>>(raw: T, account: string): T {
  const defaults = {
    [OPENROUTER_FREE_LIMIT]: {
      account, scope: 'account', type: 'request-quota',
      rpm: OPENROUTER_FREE_RPM, daily: OPENROUTER_FREE_DAILY_FALLBACK,
      dailyResetTimezone: 'UTC', source: 'openrouter-key', on429: 'quarantine-until-reset',
    },
  };
  const limits = mergeSection(defaults, (raw as any).limits);
  // mergeSection is shallow per limit: an explicit daily (e.g. 1000) must
  // survive, and an explicit limit must not inherit a fallback daily it set
  // differently. Re-assert explicit values over the merged result.
  const explicit = (raw as any).limits?.[OPENROUTER_FREE_LIMIT];
  if (explicit && typeof explicit === 'object') {
    for (const [k, v] of Object.entries(explicit)) (limits[OPENROUTER_FREE_LIMIT] as any)[k] = v;
  }
  return { ...raw, limits } as T;
}
