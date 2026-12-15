/**
 * Judge reliability measurement (spec/rubrics.md §6).
 * Grouping must be right: units are case-by-rubric-item; raters are repeat runs.
 * Flattening cases into one layer counts legitimate case differences as flips —
 * that error skews both alpha and the flip rate while still looking plausible.
 */
import { judge, type Artifact } from './judge.ts';
import { flipRate, krippendorffAlpha, alphaVerdict, type FlipReport } from './reliability.ts';
import type { Rubric } from './rubric.ts';
import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '../harness/profile.ts';

export interface AlphaCase { id: string; artifacts: Artifact[] }

export interface AlphaReport {
  alpha: number;
  flip: FlipReport;
  verdict: 'good' | 'weak' | 'unusable';
  trials: number;
  cases: number;
  droppedTotal: number;
  tokensTotal: number;
  failed: number;
}

export async function measureAlpha(
  models: Models,
  judgeRef: ModelRef,
  rubric: Rubric,
  cases: AlphaCase[],
  trials = 3,
): Promise<AlphaReport> {
  // raters[r] = the verdicts of run r over all units (case.item)
  const raters: Record<string, string>[] = Array.from({ length: trials }, () => ({}));
  let droppedTotal = 0;
  let tokensTotal = 0;
  let failed = 0;
  let missingVerdicts = 0;

  for (const c of cases) {
    for (let r = 0; r < trials; r++) {
      const out = await judge(models, judgeRef, rubric, c.artifacts);
      droppedTotal += out.dropped;
      tokensTotal += out.tokens ?? 0;
      if (!out.ok) { failed += 1; continue; }
      for (const item of rubric.items) {
        const verdict = out.verdicts[item.id];
        // A failed or missing verdict is not an `unknown` rating.
        if (!verdict) { missingVerdicts += 1; continue; }
        raters[r][`${c.id}.${item.id}`] = verdict.value;
      }
    }
  }

  const unitIds = rubric.items.flatMap((it) => cases.map((c) => `${c.id}.${it.id}`));
  const alpha = krippendorffAlpha(raters);
  const flip = flipRate(raters, unitIds);
  const verdict = failed > 0 || missingVerdicts > 0
    ? 'unusable'
    : alphaVerdict(alpha, flip.flipRate);
  return { alpha, flip, verdict, trials, cases: cases.length, droppedTotal, tokensTotal, failed };
}
