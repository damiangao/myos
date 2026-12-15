#!/usr/bin/env node
/**
 * End-to-end validation: run both arms on the same cases, score with the judge, compare pairwise.
 * Purpose: prove the chain works and measure real tokens, not reach statistical conclusions (n=10 << 785).
 *
 * Two performance rules learned on 2026-12-08:
 * 1. Always run concurrently. A judge call takes 28s; 20 in series is 9 minutes.
 * 2. Score one round for validation. Three rounds only measure alpha (done in H07); otherwise calls triple for nothing.
 */
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { loadProfile } from '../src/harness/profile.ts';
import { buildModels } from '../src/harness/models.ts';
import { runInHarness } from '../src/harness/run.ts';
import { parseRubric } from '../src/eval/rubric.ts';
import { judge } from '../src/eval/judge.ts';
import { scoreRun } from '../src/eval/score.ts';
import { compare, formatCompare, requiredN } from '../src/eval/compare.ts';
import { mapLimit } from '../src/util/pool.ts';
import type { CaseScore } from '../src/eval/compare.ts';

const evalset = YAML.parse(readFileSync('evalsets/req-design@1.yaml', 'utf8'));
const rubric = parseRubric(readFileSync('evalsets/rubrics/delivery-check.rubric.yaml', 'utf8'));
const profile = loadProfile('profiles/default.yaml');
const models = buildModels(profile);
const HOME = process.env.MYOS_HOME ?? '/tmp/myos-validate';
const AGENT_CONC = Number(process.env.AGENT_CONC ?? 4);
const JUDGE_CONC = Number(process.env.JUDGE_CONC ?? 6);
const instruction = '你是交付工程师。针对需求输出可直接执行的设计说明，条目式，含：分页/筛选、空态、命名、旧版兼容、部署顺序与回退、验证步骤。简短。';

const t0 = performance.now();
let agentTok = 0;
const LIMIT = Number(process.env.LIMIT ?? 0);
const cases = (evalset.cases as { id: string; input: string }[]).slice(0, LIMIT || undefined);

const jobs = cases.flatMap((c) => (['weak', 'strong'] as const).map((arm) => ({ c, arm })));
const results = await mapLimit(jobs, AGENT_CONC, async ({ c, arm }) => {
  const ref = profile.tiers[arm]!;
  const r = await runInHarness({
    // Each run gets its own home: concurrent Harnesses cannot share one sqlite (lock contention fails silently)
    home: `${HOME}/${arm}/${c.id}`, cwd: process.cwd(), input: String(c.input),
    model: { provider: ref.provider, modelId: ref.model }, models, instructions: instruction,
  });
  const u: any = (r.usage as any)?.models ?? {};
  const tok = Object.values(u).reduce((s: number, x: any) => s + (x?.totalTokens ?? 0), 0);
  return { ...c, arm, text: r.answer, tok, status: r.status };
});
for (const x of results) agentTok += x.tok;
const tAgent = (performance.now() - t0) / 1000;

const t1 = performance.now();
let judgeTok = 0;
const scored = await mapLimit(results, JUDGE_CONC, async (x) => {
  const j = await judge(models, profile.judge, rubric, [{ id: 'artifact.design', kind: 'design', content: x.text }]);
  judgeTok += j.tokens ?? 0;
  const s = scoreRun(rubric, j.verdicts);
  return { ...x, score: s.score, unknownRate: s.unknownRate, dropped: j.dropped, ok: j.ok, verdictCount: Object.keys(j.verdicts).length };
});
const tJudge = (performance.now() - t1) / 1000;

const base: CaseScore[] = [];
const head: CaseScore[] = [];
let dropped = 0;
for (const c of cases) {
  const w = scored.find((x) => x.id === c.id && x.arm === 'weak')!;
  const s = scored.find((x) => x.id === c.id && x.arm === 'strong')!;
  const fmt = (x: any) => x.status !== 'ok' ? `运行失败(${x.status})` : x.score === null
    ? `无效(u${(x.unknownRate * 100).toFixed(0)}%,v${x.verdictCount},d${x.dropped})`
    : `${x.score.toFixed(2)}(u${(x.unknownRate * 100).toFixed(0)}%)`;
  // Invalid samples are excluded: treating null as 0 turns "undetectable" into "bad"
  if (w.status !== 'ok' || s.status !== 'ok' || w.score === null || s.score === null) { dropped += 1; console.log(`${c.id}  跳过  flash=${fmt(w)}  sol=${fmt(s)}`); continue; }
  base.push({ caseId: c.id, score: w.score!, passed: w.score! >= 0.8 });
  head.push({ caseId: c.id, score: s.score!, passed: s.score! >= 0.8 });
  console.log(`${c.id}  flash=${fmt(w)}  sol=${fmt(s)}`);
}
console.log(`\n有效配对 ${base.length}/${cases.length}，因样本无效跳过 ${dropped}`);
const r = compare(base, head);
console.log('\n' + formatCompare(r, { base: 'flash(weak)', head: 'sol(strong)' }));
console.log(`\n耗时 agent ${tAgent.toFixed(0)}s / judge ${tJudge.toFixed(0)}s   并发 ${AGENT_CONC}/${JUDGE_CONC}`);
console.log(`tokens agent=${agentTok.toLocaleString()} judge=${judgeTok.toLocaleString()}`);
console.log(`达 5pp 需 n=${requiredN(5)}，本次 n=${r.n}`);
