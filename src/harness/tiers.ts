/**
 * User-level tier defaults (~/.myos/tiers.yaml): weak/strong model +
 * thinking overrides. The package profile stays the baseline; an
 * explicit --profile run ignores this file (isolation for tests).
 * Only registered model names are allowed (no URLs, no secrets).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { getSupportedThinkingLevels, type Models } from '@earendil-works/pi-ai';
import { resolveModelName, type Profile } from './profile.ts';

export interface TierDefault {
  model: string;
  thinking?: string;
}
export type TierDefaults = Record<'weak' | 'strong', TierDefault>;

/** Resolve user defaults against the unchanged registry, without alias chaining. */
export function effectiveTiers(home: string, profile: Profile, models: Models) {
  const tiers = { weak: profile.tiers.weak!, strong: profile.tiers.strong!, local: profile.tiers.local };
  const overrides = readTierDefaults(home);
  for (const name of ['weak', 'strong'] as const) {
    const ov = overrides[name];
    if (!ov) continue;
    const hit = resolveModelName(profile, ov.model);
    if (!hit || hit.kind === 'direct') {
      process.stderr.write('[tiers] 忽略未登记的 ' + name + ' 档配置\n');
      continue;
    }
    const active = models.getModel(hit.ref.provider, hit.ref.model);
    const level = active && getSupportedThinkingLevels(active).find(l => l === ov.thinking);
    tiers[name] = { ...hit.ref, thinking: level ?? hit.ref.thinking };
  }
  return tiers;
}

export function tiersPath(home: string): string {
  return join(home, 'tiers.yaml');
}

export function readTierDefaults(home: string): Partial<TierDefaults> {
  const path = tiersPath(home);
  if (!existsSync(path)) return {};
  try {
    const p = YAML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (!p || typeof p !== 'object') return {};
    const out: Partial<TierDefaults> = {};
    for (const t of ['weak', 'strong'] as const) {
      const v = p[t] as Record<string, unknown> | undefined;
      if (v && typeof v.model === 'string' && v.model.trim()) {
        out[t] = { model: v.model.trim(), thinking: typeof v.thinking === 'string' ? v.thinking : undefined };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Atomic write (temp file + rename, private permissions). */
export function writeTierDefaults(home: string, merged: Partial<TierDefaults>): void {
  mkdirSync(home, { recursive: true });
  const path = tiersPath(home);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, YAML.stringify({ version: 1, ...merged }), { mode: 0o600 });
  renameSync(tmp, path);
}
