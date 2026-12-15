/**
 * Judge reliability (spec/rubrics.md §6):
 * - flipRate: share of items whose verdict changes across repeat runs of the same input
 * - krippendorffAlpha (nominal): agreement across raters, tolerating different rater counts per unit
 *
 * Why it is required: published measurements show 11-14% flip rates on identical reruns.
 * Without it, one unknown cannot be told apart from noise.
 */
import type { Verdict } from './rubric.ts';
import type { Verdicts } from './score.ts';

export interface FlipReport {
  perItem: { id: string; values: Verdict[]; flipped: boolean }[];
  flippedItems: number;
  totalItems: number;
  flipRate: number;
}

type TrialLike = Verdicts | Record<string, string | undefined> | Record<string, Verdict>;

const valueOf = (t: TrialLike, id: string): Verdict => {
  const v = (t as any)[id];
  if (v === undefined) return 'unknown';
  return typeof v === 'string' ? (v as Verdict) : (v.value ?? 'unknown');
};

export function flipRate(trials: TrialLike[], itemIds: string[]): FlipReport {
  const perItem = itemIds.map((id) => {
    const values = trials.map((t) => valueOf(t, id));
    return { id, values, flipped: new Set(values).size > 1 };
  });
  const flippedItems = perItem.filter((x) => x.flipped).length;
  return { perItem, flippedItems, totalItems: itemIds.length, flipRate: itemIds.length ? flippedItems / itemIds.length : 0 };
}

/**
 * Krippendorff's α (nominal)。
 * Input: trials[i][unitId] = the value rater i assigned to unitId.
 * Returns alpha; 1 when every value is identical, NaN when it cannot be computed.
 */
export function krippendorffAlpha(trials: Record<string, string>[]): number {
  const units = [...new Set(trials.flatMap((t) => Object.keys(t)))];
  if (units.length === 0 || trials.length < 2) return Number.NaN;

  const values = [...new Set(trials.flatMap((t) => Object.values(t)))];
  const coincidences = new Map<string, number>(); // "c|k" -> observed
  let n = 0;

  for (const u of units) {
    const counts = new Map<string, number>();
    for (const t of trials) {
      const v = t[u];
      if (v === undefined) continue;
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    const m = [...counts.values()].reduce((a, b) => a + b, 0);
    if (m < 2) continue;
    for (const [c, nc] of counts) {
      for (const [k, nk] of counts) {
        const pair = c === k ? nc * (nc - 1) : nc * nk;
        if (!pair) continue;
        const key = `${c}|${k}`;
        coincidences.set(key, (coincidences.get(key) ?? 0) + pair / (m - 1));
        n += pair / (m - 1);
      }
    }
  }
  if (n === 0) return Number.NaN;

  const totals = new Map<string, number>();
  for (const v of values) totals.set(v, 0);
  for (const [key, o] of coincidences) {
    const [c] = key.split('|');
    totals.set(c, (totals.get(c) ?? 0) + o);
  }

  let observed = 0;
  for (const [key, o] of coincidences) {
    const [c, k] = key.split('|');
    if (c !== k) observed += o;
  }
  const Do = observed / n;

  let expected = 0;
  for (const a of values) {
    for (const b of values) {
      if (a === b) continue;
      expected += (totals.get(a) ?? 0) * (totals.get(b) ?? 0);
    }
  }
  const De = n > 1 ? expected / (n * (n - 1)) : 0;
  if (De === 0) return Do === 0 ? 1 : Number.NaN;
  return 1 - Do / De;
}

export function alphaVerdict(alpha: number, flip: number): 'good' | 'weak' | 'unusable' {
  if (Number.isNaN(alpha)) return 'unusable';
  if (alpha >= 0.667 && flip <= 0.2) return 'good';   // Krippendorff's common floor is 0.667
  if (alpha >= 0.5) return 'weak';
  return 'unusable';
}
