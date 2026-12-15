// mocks: model (faux) - the verdict logic is testable without a real model
// proves: evidence checking, illegal values dropped, fabricated sources rejected; not judge reliability on real tasks
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { parseRubric } from '../../src/eval/rubric.ts';
import { judge, parseJudgeOutput } from '../../src/eval/judge.ts';
import { scoreRun } from '../../src/eval/score.ts';

const rubric = parseRubric(readFileSync(new URL('../../evalsets/rubrics/delivery-check.rubric.yaml', import.meta.url), 'utf8'));
const allowed = new Set(['artifact.design', 'artifact.diff']);

test('合法判定全部收下', () => {
  const raw = JSON.stringify({ verdicts: [
    { item_id: 'pagination', value: 'met', evidence_refs: ['artifact.design'] },
    { item_id: 'empty_state', value: 'not_met', evidence_refs: ['artifact.diff'] },
  ]});
  const r = parseJudgeOutput(raw, rubric, allowed);
  assert.equal(r.ok, true);
  assert.equal(r.dropped, 0);
  assert.equal(Object.keys(r.verdicts).length, 2);
});

test('无证据的判定被丢弃（不许空口下结论）', () => {
  const raw = JSON.stringify({ verdicts: [{ item_id: 'pagination', value: 'met', evidence_refs: [] }] });
  const r = parseJudgeOutput(raw, rubric, allowed);
  assert.equal(r.dropped, 1);
  assert.equal(r.verdicts.pagination, undefined);
});

test('引用不存在的证据被丢弃（编造来源）', () => {
  const raw = JSON.stringify({ verdicts: [{ item_id: 'pagination', value: 'met', evidence_refs: ['artifact.ghost'] }] });
  const r = parseJudgeOutput(raw, rubric, allowed);
  assert.equal(r.dropped, 1);
});

test('未知条目与非法值被丢弃', () => {
  const raw = JSON.stringify({ verdicts: [
    { item_id: 'nope', value: 'met', evidence_refs: ['artifact.diff'] },
    { item_id: 'pagination', value: 'great', evidence_refs: ['artifact.diff'] },
  ]});
  const r = parseJudgeOutput(raw, rubric, allowed);
  assert.equal(r.dropped, 2);
});

test('非 JSON 输出直接失败，不猜测', () => {
  const r = parseJudgeOutput('我觉得都挺好', rubric, allowed);
  assert.equal(r.ok, false);
  assert.equal(r.error, '输出不是 JSON');
});

test('configured judge thinking is forwarded as reasoning effort', async () => {
  let seen: any;
  const models = {
    getModel: () => ({ provider: 'nexus-codex', model: 'gpt-6.3-astra' }),
    complete: async (_model: any, _context: any, options: any) => {
      seen = options;
      return {
        content: [{ type: 'text', text: JSON.stringify({ v: [{ i: 'pagination', v: 'met', e: ['artifact.diff'] }] }) }],
        usage: { totalTokens: 1 },
      };
    },
  } as any;
  const result = await judge(models, { provider: 'nexus-codex', model: 'gpt-6.3-astra', thinking: 'low' }, rubric, [
    { id: 'artifact.design', kind: 'design', content: 'met' },
    { id: 'artifact.diff', kind: 'diff', content: 'diff' },
  ]);
  assert.equal(seen.reasoningEffort, 'low');
  assert.equal(result.ok, true);
  assert.equal(result.verdicts.pagination?.value, 'met');
});

test('丢弃后的 verdicts 仍能算出分数', () => {
  const raw = JSON.stringify({ verdicts: [
    { item_id: 'pagination', value: 'met', evidence_refs: ['artifact.diff'] },
    { item_id: 'empty_state', value: 'met', evidence_refs: ['artifact.ghost'] },
  ]});
  const r = parseJudgeOutput(raw, rubric, allowed);
  const s = scoreRun(rubric, r.verdicts);
  const total = rubric.items.reduce((a, i) => a + i.weight, 0);
  const w = rubric.items.find((i) => i.id === 'pagination')!.weight;
  assert.equal(s.unknownRate, (total - w) / total);
  assert.equal(s.score, null);
});
