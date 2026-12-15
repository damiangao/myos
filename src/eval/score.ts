/** Score computation (spec/rubrics.md §2): unknown is not zero, it is undetectable */
import type { Rubric, RubricItem, Verdict } from './rubric.ts';

export interface Verdicts { [itemId: string]: { value: Verdict; evidence_refs?: string[] } }

export interface ScoreResult {
  score: number | null;          // null = invalid (too many unknowns)
  unknownRate: number;
  byItem: { id: string; value: Verdict; weight: number }[];
  byTrait: Record<string, { passed: number; total: number }>;
  /** Zero-variance hint: every value is the same this run */
  degenerate: boolean;
}

const VALUE: Record<Exclude<Verdict, 'unknown'>, number> = { met: 1, partial: 0.5, not_met: 0 };

export function scoreRun(rubric: Rubric, verdicts: Verdicts, opts: { maxUnknownRate?: number } = {}): ScoreResult {
  const maxUnknown = opts.maxUnknownRate ?? 0.3;
  let knownWeight = 0;
  let unknownWeight = 0;
  let sum = 0;
  const byItem: ScoreResult['byItem'] = [];
  const byTrait: ScoreResult['byTrait'] = {};

  for (const item of rubric.items) {
    const v = verdicts[item.id]?.value ?? 'unknown';
    byItem.push({ id: item.id, value: v, weight: item.weight });
    const trait = item.trait ?? '_';
    byTrait[trait] ??= { passed: 0, total: 0 };
    if (v === 'unknown') { unknownWeight += item.weight; continue; }
    knownWeight += item.weight;
    sum += item.weight * VALUE[v];
    byTrait[trait].total += 1;
    if (v === 'met') byTrait[trait].passed += 1;
  }

  const totalWeight = knownWeight + unknownWeight;
  const unknownRate = totalWeight === 0 ? 1 : unknownWeight / totalWeight;
  const values = new Set(byItem.map((x) => x.value));
  return {
    score: unknownRate > maxUnknown || knownWeight === 0 ? null : sum / knownWeight,
    unknownRate,
    byItem,
    byTrait,
    degenerate: values.size <= 1,
  };
}

/** Testing the criterion itself (used by spec/rubrics.md §6.3; this only computes) */
export function recallPrecision(
  predicted: Set<string>,
  actual: Set<string>,
): { recall: number; precision: number } {
  let hit = 0;
  for (const p of predicted) if (actual.has(p)) hit += 1;
  const tp = predicted.size ? hit / predicted.size : 0;
  return {
    recall: actual.size ? hit / actual.size : 1,
    precision: predicted.size ? tp : 1,
  };
}
