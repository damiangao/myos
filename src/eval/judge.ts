/**
 * judge: score with a model against a rubric (spec/rubrics.md §5).
 * Hard rule: every verdict carries evidence_refs, and only given evidence ids; anything else is dropped and counted.
 */
import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '../harness/profile.ts';
import type { Rubric, Verdict } from './rubric.ts';
import type { Verdicts } from './score.ts';

export interface Artifact { id: string; kind: string; content: string }

export interface JudgeResult {
  verdicts: Verdicts;
  dropped: number;              // Invalid verdicts (no evidence / unknown item / illegal value)
  raw: string;
  ok: boolean;
  error?: string;
  /** Tokens used by this scoring run, for budget bookkeeping (money from the profile price list) */
  tokens?: number;
}

const VALUES: Verdict[] = ['met', 'partial', 'not_met', 'unknown'];

export function buildJudgePrompt(rubric: Rubric, artifacts: Artifact[]): { system: string; user: string } {
  const items = rubric.items.map((it) => ({
    i: it.id,
    q: it.question,
    met: it.anchors.met,
    partial: it.anchors.partial ?? '',
    not_met: it.anchors.not_met,
  }));
  return {
    system: [
      '你是评审员，只输出 JSON，不写任何解释、理由、思考。',
      '输出格式严格为：{"v":[{"i":"条目id","v":"met|partial|not_met|unknown","e":["证据id"]}]}',
      '规则：e 必须来自给出的证据 id；证据里完全没有相关信息才用 unknown；提到了但达不到 met 用 partial。',
      '每个条目的输出不得超过一行、不得附加字段。',
    ].join('\n'),
    user: JSON.stringify({ items, evidence: artifacts.map((a) => ({ id: a.id, text: a.content })) }),
  };
}

export function parseJudgeOutput(raw: string, rubric: Rubric, allowedEvidence: Set<string>): JudgeResult {
  const verdicts: Verdicts = {};
  let dropped = 0;
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { verdicts: {}, dropped, raw, ok: false, error: '输出不是 JSON' };
  }
  const list = Array.isArray(parsed?.v) ? parsed.v
    : Array.isArray(parsed?.verdicts) ? parsed.verdicts : [];
  const ids = new Set(rubric.items.map((i) => i.id));

  for (const v of list) {
    const itemId = v?.i ?? v?.item_id;
    const value = (v?.v ?? v?.value) as Verdict;
    const refs: string[] = Array.isArray(v?.e) ? v.e : Array.isArray(v?.evidence_refs) ? v.evidence_refs : [];
    if (!ids.has(itemId) || !VALUES.includes(value)) { dropped += 1; continue; }
    if (value !== 'unknown' && refs.length === 0) { dropped += 1; continue; }        // no evidence
    if (refs.some((r) => !allowedEvidence.has(r))) { dropped += 1; continue; }        // fabricated source
    verdicts[itemId] = { value, evidence_refs: refs };
  }
  return { verdicts, dropped, raw, ok: true };
}

export async function judge(
  models: Models,
  ref: ModelRef,
  rubric: Rubric,
  artifacts: Artifact[],
): Promise<JudgeResult> {
  const model = models.getModel(ref.provider, ref.model);
  if (!model) return { verdicts: {}, dropped: 0, raw: '', ok: false, error: `judge 模型不存在：${ref.provider}/${ref.model}` };
  const { system, user } = buildJudgePrompt(rubric, artifacts);
  const allowed = new Set(artifacts.map((a) => a.id));
  // Honor the configured judge thinking level; `complete` uses the API-specific reasoning option.
  const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const reasoningEffort = ref.thinking && levels.includes(ref.thinking) ? ref.thinking : undefined;
  const options = reasoningEffort ? { reasoningEffort } : {};
  try {
    const r: any = await models.complete(model, {
      systemPrompt: system,
      messages: [{ role: 'user', content: user, timestamp: Date.now() }],
    } as any, options as any);
    const raw = Array.isArray(r.content)
      ? r.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('')
      : String(r.content ?? '');
    if ((r as any).stopReason === 'error' || (r as any).errorMessage) {
      return {
        verdicts: {}, dropped: 0, raw, ok: false,
        error: String((r as any).errorMessage ?? 'judge 模型调用失败'),
        tokens: r?.usage?.totalTokens ?? 0,
      };
    }
    const out = parseJudgeOutput(raw, rubric, allowed);
    return { ...out, raw, tokens: r?.usage?.totalTokens ?? 0 };
  } catch (e) {
    return { verdicts: {}, dropped: 0, raw: '', ok: false, error: (e as Error).message };
  }
}
