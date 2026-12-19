/**
 * Provider rule pack contract (Card 2). A pack is versioned, dated data plus
 * pure adapters; it never performs network I/O. Policy values always win
 * over pack defaults.
 */

export interface ProviderRulePack {
  id: string;
  version: number;
  /** Rule data is trustworthy through this date (YYYY-MM-DD); past it, hosts warn. */
  validUntil?: string;
  description: string;
}

/** Shallow-merge pack defaults under a raw policy: explicit policy wins. */
export function mergeDefaults<T extends Record<string, any>>(defaults: T, raw: T): T {
  const out: Record<string, any> = { ...defaults };
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export function mergeSection(defaults: Record<string, any>, raw: Record<string, any> | undefined): Record<string, any> {
  const out = { ...defaults };
  for (const [k, v] of Object.entries(raw ?? {})) {
    out[k] = isPlainObject(out[k]) && isPlainObject(v) ? { ...out[k], ...v } : v;
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
