/** Rubric parsing and validation (spec/rubrics.md §1/§4/§5) */
import YAML from 'yaml';

export type Verdict = 'met' | 'partial' | 'not_met' | 'unknown';

export interface RubricItem {
  id: string;
  trait?: string;
  weight: number;
  question: string;
  anchors: { met: string; partial?: string; not_met: string };
  /** Allowed evidence sources; an empty array means unverifiable and is rejected */
  evidence: string[];
  /** True for items that depend on model behavior: mocked output is not evidence (spec/mocks.md §3.2) */
  requiresReal?: boolean;
}

export interface Rubric {
  rubric: number;
  id: string;
  version: number;
  description?: string;
  traits?: { id: string; label: string }[];
  items: RubricItem[];
}

export interface Problem { code: string; where: string; message: string }

export function parseRubric(source: string, file = '<inline>'): Rubric {
  const raw = YAML.parse(source) as any;
  const problems: Problem[] = [];
  if (raw?.rubric !== 1) problems.push({ code: 'format', where: file, message: 'rubric 必须是 1' });
  if (typeof raw?.id !== 'string' || !/^[a-z0-9-]+$/.test(raw.id)) {
    problems.push({ code: 'id', where: file, message: 'id 必填，只允许 [a-z0-9-]' });
  }
  if (!Number.isInteger(raw?.version) || raw.version < 1) {
    problems.push({ code: 'version', where: file, message: 'version 必填且为正整数（改 rubric = 改题，必须升版本）' });
  }
  const items: RubricItem[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(raw?.items) ? raw.items : [];
  if (!list.length) problems.push({ code: 'items', where: file, message: 'items 不能为空' });

  list.forEach((it: any, i: number) => {
    const where = `${file}#items[${i}]${it?.id ? `(${it.id})` : ''}`;
    if (typeof it?.id !== 'string' || !it.id) { problems.push({ code: 'item-id', where, message: 'id 必填' }); return; }
    if (seen.has(it.id)) problems.push({ code: 'item-id', where, message: `重复的条目 id "${it.id}"` });
    seen.add(it.id);
    if (typeof it.question !== 'string' || !it.question.trim()) {
      problems.push({ code: 'question', where, message: 'question 必填' });
    }
    // Decidable both ways: met and not_met anchors are required, otherwise it measures vibes
    if (!it?.anchors?.met || !it?.anchors?.not_met) {
      problems.push({ code: 'anchors', where, message: '必须同时给出 met 与 not_met 锚点（否则无法判定不满足）' });
    }
    if (!Array.isArray(it?.evidence) || !it.evidence.length) {
      problems.push({ code: 'evidence', where, message: '必须声明允许的证据来源（没有证据规则就拒不了编造）' });
    }
    items.push({
      id: it.id,
      trait: it.trait,
      weight: typeof it.weight === 'number' && it.weight > 0 ? it.weight : 1,
      question: it.question,
      anchors: { met: it?.anchors?.met ?? '', partial: it?.anchors?.partial, not_met: it?.anchors?.not_met ?? '' },
      evidence: Array.isArray(it?.evidence) ? it.evidence : [],
      requiresReal: Boolean(it.requires_real),
    });
  });

  if (raw?.traits && !Array.isArray(raw.traits)) problems.push({ code: 'traits', where: file, message: 'traits 必须是数组' });
  if (problems.length) {
    const e = new Error(problems.map((p) => `[${p.code}] ${p.where}: ${p.message}`).join('\n'));
    (e as any).problems = problems;
    throw e;
  }
  return {
    rubric: 1, id: raw.id, version: raw.version, description: raw.description,
    traits: raw.traits, items,
  };
}
