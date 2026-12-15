/**
 * Paired comparison (spec/attribution.md §2, DESIGN §2.2/§2.3).
 *
 * Three rules that cannot be bypassed:
 * 1. Pairing: compare twice on the same case to cancel case difficulty.
 * 2. Three-valued verdict: better / worse / **undetectable**. When the CI is wider than the MDE, always undetectable.
 * 3. Binary outcomes use the exact McNemar test (discordant pairs only), never an approximation.
 */

export interface CaseScore { caseId: string; score: number; passed?: boolean }

export interface CompareOptions {
  /** Minimum detectable effect (default 0.05 = 5pp) */
  mde?: number;
  /** Resampling count */
  bootstrap?: number;
  seed?: number;
  /** Below this case count no directional conclusion is drawn (paired bootstrap is meaningless at small n) */
  minN?: number;
}

export interface CompareResult {
  n: number;
  meanBase: number;
  meanHead: number;
  delta: number;
  ci: [number, number];
  ciWidth: number;
  wins: number;
  losses: number;
  ties: number;
  /** Binary case: discordant pairs and the exact McNemar p */
  mcnemar?: { b: number; c: number; p: number };
  verdict: 'better' | 'worse' | 'undetectable';
  /** Why the result is undecidable (for the report) */
  reason?: string;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exact two-sided binomial test, used by McNemar */
export function binomialTwoSided(k: number, n: number): number {
  if (n === 0) return 1;
  const logC = (n: number, k: number) => {
    let s = 0;
    for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
    return s;
  };
  let p = 0;
  for (let i = 0; i <= n; i++) {
    const lp = logC(n, i) - n * Math.log(2);
    if (lp > Math.log(0.5)) {
      // Accumulate when the probability is at least as extreme as observed (two-sided)
      const pObs = Math.exp(logC(n, k) - n * Math.log(2));
      if (Math.exp(lp) <= pObs + 1e-12) p += Math.exp(lp);
    } else {
      const pObs = Math.exp(logC(n, k) - n * Math.log(2));
      if (Math.exp(lp) <= pObs + 1e-12) p += Math.exp(lp);
    }
  }
  return Math.min(1, p);
}

export function compare(base: CaseScore[], head: CaseScore[], opts: CompareOptions = {}): CompareResult {
  const mde = opts.mde ?? 0.05;
  const B = opts.bootstrap ?? 2000;
  const rand = mulberry32(opts.seed ?? 42);

  const byId = new Map(base.map((x) => [x.caseId, x]));
  const pairs = head.filter((h) => byId.has(h.caseId)).map((h) => ({ base: byId.get(h.caseId)!, head: h }));
  const n = pairs.length;
  if (n === 0) {
    return { n: 0, meanBase: 0, meanHead: 0, delta: 0, ci: [0, 0], ciWidth: 0, wins: 0, losses: 0, ties: 0, verdict: 'undetectable', reason: '没有可配对 case' };
  }

  const deltas = pairs.map((p) => p.head.score - p.base.score);
  const meanBase = pairs.reduce((s, p) => s + p.base.score, 0) / n;
  const meanHead = pairs.reduce((s, p) => s + p.head.score, 0) / n;
  const delta = meanHead - meanBase;

  const wins = deltas.filter((d) => d > 1e-9).length;
  const losses = deltas.filter((d) => d < -1e-9).length;
  const ties = n - wins - losses;

  // Paired bootstrap: resample cases with replacement
  const means: number[] = [];
  for (let b = 0; b < B; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += deltas[Math.floor(rand() * n)];
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor(0.025 * B)];
  const hi = means[Math.floor(0.975 * B) - 1] ?? means[B - 1];
  const ci: [number, number] = [lo, hi];
  const ciWidth = hi - lo;

  let mcnemar: CompareResult['mcnemar'];
  if (pairs.every((p) => typeof p.base.passed === 'boolean' && typeof p.head.passed === 'boolean')) {
    const bCnt = pairs.filter((p) => !p.base.passed && p.head.passed).length;
    const cCnt = pairs.filter((p) => p.base.passed && !p.head.passed).length;
    mcnemar = { b: bCnt, c: cCnt, p: binomialTwoSided(Math.min(bCnt, cCnt), bCnt + cCnt) };
  }

  // Three-valued verdict: insufficient power means undetectable, with no direction
  const minN = opts.minN ?? 10;
  let verdict: CompareResult['verdict'] = 'undetectable';
  let reason: string | undefined;
  if (n < minN) {
    reason = `n=${n} < ${minN}，样本太少，方向不可信`;
  } else if (ciWidth === 0 && n < 30) {
    // Observed zero variance is not true zero variance: at small n the variation may simply be unsampled
    reason = `观测到零方差（CI 宽度 0），n=${n} 不足以区分「真无差异」与「采样巧合」`;
  } else if (ciWidth > mde) {
    reason = `CI 宽度 ${(ciWidth * 100).toFixed(1)}pp > MDE ${(mde * 100).toFixed(0)}pp，判别力不足`;
  } else if (ci[0] > 0) verdict = 'better';
  else if (ci[1] < 0) verdict = 'worse';

  return { n, meanBase, meanHead, delta, ci, ciWidth, wins, losses, ties, mcnemar, verdict, reason };
}

/** Human-readable report (one page) */
export function formatCompare(r: CompareResult, label = { base: 'base', head: 'head' }): string {
  const pp = (x: number) => `${(x * 100).toFixed(1)}pp`;
  const lines = [
    `${label.head} vs ${label.base}   n=${r.n}`,
    `Δ ${pp(r.delta)}  [95% CI ${pp(r.ci[0])}, ${pp(r.ci[1])}]  宽度 ${pp(r.ciWidth)}`,
    `win ${r.wins} · loss ${r.losses} · tie ${r.ties}`,
  ];
  if (r.mcnemar) lines.push(`McNemar b=${r.mcnemar.b} c=${r.mcnemar.c} p=${r.mcnemar.p.toFixed(3)}`);
  lines.push(`判定：${r.verdict}${r.reason ? `（${r.reason}）` : ''}`);
  return lines.join('\n');
}

/**
 * Power analysis: minimum cases needed to detect a given difference (pp), binary, alpha=0.05, power=0.8, worst case p=0.5.
 * n ≈ (z_{α/2}+z_β)² · p(1-p) / δ²
 * Use it to set the MDE before deciding whether to add cases, not after 40 runs of "why is this undetectable".
 */
export function requiredN(mdePp: number, power = 0.8): number {
  const zA = 1.959964;
  const zB = power === 0.9 ? 1.281552 : 0.841621;
  const d = mdePp / 100;
  return Math.ceil(((zA + zB) ** 2) * 0.25 / (d * d));
}
