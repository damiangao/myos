/** profile: tier to concrete model mapping (spec/recipe-format.md §4, spec/harness.md §3) */
import { readFileSync } from 'node:fs';
import YAML from 'yaml';

export type Tier = 'strong' | 'weak' | 'local';
export interface ModelRef {
  provider: string;
  model: string;
  /** Used for direct relays; absent means the built-in pi-ai provider's default base URL */
  baseUrl?: string;
  /** 'anthropic' uses /v1/messages; absent or 'openai' uses /v1/chat/completions */
  protocol?: 'openai' | 'anthropic';
  /** Environment variable holding the key. The key itself never enters the repo */
  apiKeyEnv?: string;
  /** Context ceiling (above it pi-ai's tiered pricing doubles); defaults to relayModel's value */
  contextWindow?: number;
  /** Extra body fields merged into every request (e.g. OpenRouter `provider` routing); OpenAI-compatible only */
  samplingParams?: Record<string, unknown>;
  /** Allowed request levels for a relay model absent from the SDK catalog. */
  thinkingLevels?: NonNullable<ModelRef['thinking']>[];
  /** Default thinking level for new sessions; defaults to off. Existing sessions keep their own */
  thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

/** Thinking levels pi-ai understands for request routing. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevelName = typeof THINKING_LEVELS[number];

/** Profile default for one structured delegate role: configured model name plus thinking level. */
export interface RoleDefault {
  /** A configured model name: weak / strong / local or a key in profile.models */
  model?: string;
  /** Optional route binding (policy route name); a concrete model wins over it with a shadowed-route diagnostic. */
  route?: string;
  thinking?: ThinkingLevelName;
  /** Optional extra role instruction appended to the built-in role prompt */
  prompt?: string;
}

/** Optional profile routing settings: where the policy and ledger live, and how account aliases map to host registrations. */
export interface ProfileRouting {
  policyPath?: string;
  statePath?: string;
  /** Account alias -> host provider registration id (or { provider }). Same-provider aliases must map to distinct registrations. */
  accounts?: Record<string, string | { provider: string }>;
  /** Tier -> route name, used when no role/recipe route binds. */
  tierRoutes?: Partial<Record<Tier, string>>;
}

export interface Profile {
  profile: number;
  id: string;
  device?: string;
  tiers: Record<Tier, ModelRef | null>;
  judge: ModelRef;
  /** Extra named models: outside the tiers but selectable via /model (e.g. opus) */
  models?: Record<string, ModelRef>;
  /** Optional: a costlier, more reliable judge for calibration only; never used for daily scoring */
  judge_calibrate?: ModelRef;
  /** Optional role defaults for structured delegate items: role -> configured model + thinking level */
  roles?: Record<string, RoleDefault>;
  /** Optional model routing bindings (opt-in; absent means no routing behavior at all) */
  routing?: ProfileRouting;
}

/** Model family: used only by the "judge must differ from the agent" check; heuristic, not authoritative */
export function familyOf(m: ModelRef): string {
  const n = m.model.toLowerCase();
  if (n.startsWith('claude')) return 'anthropic';
  if (n.startsWith('glm')) return 'zhipu';
  if (n.startsWith('minimax')) return 'minimax';
  if (n.startsWith('deepseek')) return 'deepseek';
  if (n.startsWith('gpt') || n.startsWith('o1') || n.startsWith('o3')) return 'openai';
  if (n.includes('qwen')) return 'qwen';
  return `${m.provider}:${n}`;
}

export interface ProfileProblem { code: string; message: string; /** `warn` keeps the profile loadable: it flags a weak signal, not an unsafe config */ severity?: 'warn' }

export function validateProfile(p: Profile): ProfileProblem[] {
  const out: ProfileProblem[] = [];
  if (p.profile !== 1) out.push({ code: 'format', message: 'profile 必须是 1' });
  if (!p.tiers?.weak) out.push({ code: 'tier', message: 'weak 档必须配置' });
  if (!p.tiers?.strong) out.push({ code: 'tier', message: 'strong 档必须配置' });
  if (!p.judge) out.push({ code: 'judge', message: 'judge 必须配置' });

  const judgeFamily = p.judge ? familyOf(p.judge) : null;
  for (const tier of ['weak', 'strong'] as const) {
    const m = p.tiers?.[tier];
    if (!m || !judgeFamily) continue;
    if (familyOf(m) === judgeFamily) {
      out.push({
        code: 'judge-family',
        message: `${tier} 与 judge 同族（${judgeFamily}）：judge 会偏爱自己的输出，比较结果不可信`,
        severity: 'warn', // Explicit profile choice; warn instead of blocking startup
      });
    }
  }
  if (p.tiers?.weak && p.tiers?.strong && familyOf(p.tiers.weak) === familyOf(p.tiers.strong)) {
    out.push({ code: 'tier-gap', message: 'weak 与 strong 同族，档位差可能不足以测出信号', severity: 'warn' });
  }
  if (p.roles !== undefined) {
    if (!p.roles || typeof p.roles !== 'object' || Array.isArray(p.roles)) {
      out.push({ code: 'role', message: 'roles 必须是角色到默认模型的映射' });
    } else {
      for (const [role, def] of Object.entries(p.roles)) {
        if (!role.trim() || !def || typeof def !== 'object' || Array.isArray(def)) {
          out.push({ code: 'role', message: `角色 ${role} 的配置无效` });
          continue;
        }
        if (def.route !== undefined && (typeof def.route !== 'string' || !def.route.trim())) {
          out.push({ code: 'role', message: `角色 ${role} 的 route 无效` });
        }
        if (typeof def.model !== 'string' || !def.model.trim()) {
          if (!def.route?.trim()) out.push({ code: 'role', message: `角色 ${role} 缺少 model` });
        } else if (!resolveConfiguredModel(p, def.model)) {
          out.push({ code: 'role', message: `角色 ${role} 使用了未配置的模型：${def.model}` });
        }
        if (def.model?.trim() && def.route?.trim()) {
          out.push({ code: 'shadowed-route', message: `角色 ${role} 同时配置了 model 与 route：具体模型胜出，route ${def.route} 被遮蔽（shadowed-route）`, severity: 'warn' });
        }
        if (def.thinking !== undefined && !THINKING_LEVELS.includes(def.thinking)) {
          out.push({ code: 'role', message: `角色 ${role} 的 thinking 无效：${String(def.thinking)}` });
        }
        if (def.prompt !== undefined && typeof def.prompt !== 'string') {
          out.push({ code: 'role', message: `角色 ${role} 的 prompt 必须是字符串` });
        }
      }
    }
  }
  if (p.routing !== undefined) {
    const r: any = p.routing;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      out.push({ code: 'routing', message: 'routing 必须是映射' });
    } else {
      if (r.policyPath !== undefined && typeof r.policyPath !== 'string') out.push({ code: 'routing', message: 'routing.policyPath 必须是字符串' });
      if (r.statePath !== undefined && typeof r.statePath !== 'string') out.push({ code: 'routing', message: 'routing.statePath 必须是字符串' });
      if (r.accounts !== undefined) {
        if (!r.accounts || typeof r.accounts !== 'object' || Array.isArray(r.accounts)) out.push({ code: 'routing', message: 'routing.accounts 必须是映射' });
        else for (const [alias, v] of Object.entries(r.accounts)) {
          const ok = typeof v === 'string' && (v as string).trim() || (v && typeof v === 'object' && typeof (v as any).provider === 'string');
          if (!ok) out.push({ code: 'routing', message: `routing.accounts.${alias} 无效` });
        }
      }
      if (r.tierRoutes !== undefined) {
        if (!r.tierRoutes || typeof r.tierRoutes !== 'object' || Array.isArray(r.tierRoutes)) out.push({ code: 'routing', message: 'routing.tierRoutes 必须是映射' });
        else for (const [tier, v] of Object.entries(r.tierRoutes)) {
          if (!['weak', 'strong', 'local'].includes(tier) || typeof v !== 'string' || !(v as string).trim()) out.push({ code: 'routing', message: `routing.tierRoutes.${tier} 无效` });
        }
      }
    }
  }
  return out;
}

export function loadProfile(path: string): Profile {
  const p = YAML.parse(readFileSync(path, 'utf8')) as Profile;
  const problems = validateProfile(p);
  const errors = problems.filter((x) => x.severity !== 'warn');
  if (errors.length) throw new Error(errors.map((x) => `[${x.code}] ${x.message}`).join('\n'));
  // Warnings go to stderr so they are visible without blocking startup
  for (const w of problems) process.stderr.write(`[${w.code}] ${w.message}\n`);
  return p;
}

/**
 * Resolve a name to a concrete model. Three forms, matching pi's /model:
 *   weak / strong            -> a tier
 *   opus / claude             -> a named model in profile.models
 *   provider/modelId          -> explicit, must be registered
 */
export function resolveModelName(p: Profile, name: string): { ref: ModelRef; kind: 'tier' | 'named' | 'direct' } | undefined {
  const n = name?.trim();
  if (!n) return undefined;
  if (n in p.tiers) {
    const ref = p.tiers[n as Tier];
    return ref ? { ref, kind: 'tier' } : undefined;
  }
  if (p.models && p.models[n]) return { ref: p.models[n], kind: 'named' };
  const i = n.indexOf('/');
  if (i > 0) {
    return { ref: { provider: n.slice(0, i), model: n.slice(i + 1) }, kind: 'direct' };
  }
  return undefined;
}

/**
 * Resolve a model name strictly to a model configured by this profile.
 * Tiers and named models keep their endpoint metadata; a direct provider/model
 * name is accepted only when it exactly matches an already configured ref.
 */
export function resolveConfiguredModel(p: Profile, name: string): { ref: ModelRef; kind: 'tier' | 'named' | 'direct'; name: string } | undefined {
  const n = name?.trim();
  if (!n) return undefined;
  const hit = resolveModelName(p, n);
  if (!hit) return undefined;
  if (hit.kind !== 'direct') return { ref: hit.ref, kind: hit.kind, name: n };
  const refs = [
    ...Object.values(p.tiers ?? {}),
    p.judge,
    p.judge_calibrate,
    ...Object.values(p.models ?? {}),
  ].filter(Boolean) as ModelRef[];
  const match = refs.find((ref) => ref.provider === hit.ref.provider && ref.model === hit.ref.model);
  return match ? { ref: match, kind: 'direct', name: n } : undefined;
}

export function listModelNames(p: Profile): { name: string; ref: ModelRef; kind: string }[] {
  const out: { name: string; ref: ModelRef; kind: string }[] = [];
  for (const t of ['strong', 'weak', 'local'] as const) {
    const r = p.tiers[t];
    if (r) out.push({ name: t, ref: r, kind: 'tier' });
  }
  for (const [name, r] of Object.entries(p.models ?? {})) out.push({ name, ref: r, kind: 'named' });
  if (p.judge) out.push({ name: 'judge', ref: p.judge, kind: 'role' });
  if (p.judge_calibrate) out.push({ name: 'judge_calibrate', ref: p.judge_calibrate, kind: 'role' });
  return out;
}

/** True when a configured model name is an explicit physical `provider/model`
 * binding (direct form) rather than a tier alias or named-model alias. The
 * kind comes from resolveModelName, so a named alias whose key contains a
 * slash (profile.models['team/worker']) is not physical. Only such direct
 * bindings are shielded from the implicit tier peak/valley route; an
 * unconfigured direct name is still physical and must fail closed via
 * resolveConfiguredModel. */
export function isPhysicalModelName(p: Profile, name: string | undefined): boolean {
  return resolveModelName(p, name ?? '')?.kind === 'direct';
}

export function resolveTier(p: Profile, tier: Tier): ModelRef {
  const m = p.tiers[tier];
  if (!m) throw new Error(`tier "${tier}" 未配置模型（profile ${p.id}）`);
  return m;
}
