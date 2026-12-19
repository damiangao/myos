/**
 * MYOS routing adapter (Cards 4-6): turns profile bindings into kernel
 * decisions, owns the lazy policy/governor runtime, and wraps Models with
 * the per-request guarded fetch proven in Card 0. The kernel stays
 * host-neutral; this module is the only MYOS-specific routing layer.
 * An unconfigured profile never loads a policy or opens a ledger.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createAssistantMessageEventStream, getSupportedThinkingLevels, type Models } from '@earendil-works/pi-ai';
import {
  loadPolicy, resolveRoute, isProvenGuardedTransport, defaultPolicyPath, defaultStatePath,
  SqliteGovernor, openrouterDailyFallback, resourceKey,
  type CompiledPolicy, type Decision, type Governor, type GovernorLimits, type QuotaSnapshot,
} from '../route-core/index.ts';
import { familyOf, isPhysicalModelName, resolveConfiguredModel, type Profile, type Tier } from './profile.ts';

export { defaultPolicyPath, defaultStatePath };

export interface RoutingDecisionMeta {
  route: string;
  offer: string;
  provider: string;
  /** Host physical registration id checked for this account. */
  providerId?: string;
  account: string;
  model: string;
  thinking: string;
  price?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  priceFactor: number;
  policyRev: string;
  limit?: string;
  /** First-request lease identity claimed before durable commit, when any. */
  firstRequestId?: string;
  reasons: string[];
}

export function decisionMeta(d: Decision): RoutingDecisionMeta {
  return {
    route: d.route, offer: d.offer, provider: d.provider,
    ...(d.providerId ? { providerId: d.providerId } : {}),
    account: d.account,
    model: d.model, thinking: d.thinking,
    ...(d.price ? { price: { ...d.price } } : {}),
    priceFactor: d.priceFactor, policyRev: d.policyRev,
    ...(d.limit ? { limit: d.limit } : {}),
    ...(d.firstRequestId ? { firstRequestId: d.firstRequestId } : {}),
    reasons: d.reasons.map((r) => `${r.code}: ${r.message}`),
  };
}

export interface RoutingRuntime {
  policy: CompiledPolicy;
  governor: Governor;
  policyPath: string;
  statePath: string;
  diagnostics: string[];
}

export interface RoutingOptions {
  models?: Models;
  now?: () => number;
  /** Injected credential availability per account alias; never reads real auth. */
  credentialAvailable?: (account: string, provider: string) => boolean;
  /** Profile routing paths override; defaults come from the profile or XDG. */
  policyPath?: string;
  statePath?: string;
}

const runtimeCache = new WeakMap<object, RoutingRuntime>();

function isOpenrouterFreeLimit(policy: CompiledPolicy, name: string, def: CompiledPolicy['limits'][string]): boolean {
  const provider = policy.accounts[def.account]?.provider ?? '';
  if (provider !== 'openrouter') return false;
  // Provider-rule semantics, never the limit name: an openrouter-key quota
  // source, or an offer on this limit whose model id is a :free model.
  if (def.source === 'openrouter-key') return true;
  return Object.values(policy.offers).some((o) => o.limit === name && /:free$/i.test(o.model));
}

function governorLimits(policy: CompiledPolicy): GovernorLimits {
  const limits: GovernorLimits = {};
  for (const [name, def] of Object.entries(policy.limits)) {
    const account = policy.accounts[def.account];
    const provider = account?.provider ?? '';
    const free = isOpenrouterFreeLimit(policy, name, def);
    limits[name] = {
      provider, account: def.account, scope: def.scope,
      ...(def.rpm !== undefined ? { rpm: def.rpm } : free ? { rpm: 20 } : {}),
      ...(def.daily !== undefined ? { daily: def.daily } : free ? { daily: openrouterDailyFallback({}) } : {}),
      ...(def.dailyResetTimezone ? { dailyResetTimezone: def.dailyResetTimezone } : {}),
    };
  }
  return limits;
}

/** Lazily load the policy and open the governor for a routed profile. */
export function getRoutingRuntime(profile: Profile, opts: RoutingOptions = {}): RoutingRuntime {
  const cached = runtimeCache.get(profile);
  if (cached) return cached;
  const policyPath = opts.policyPath ?? profile.routing?.policyPath ?? defaultPolicyPath();
  const statePath = opts.statePath ?? profile.routing?.statePath ?? defaultStatePath();
  const policy = loadPolicy(policyPath);
  const governor = new SqliteGovernor({ dbPath: statePath, limits: governorLimits(policy), now: opts.now });
  const rt: RoutingRuntime = { policy, governor, policyPath, statePath, diagnostics: [] };
  runtimeCache.set(profile, rt);
  return rt;
}

/** Test hook: forget cached runtimes (temp-home tests build fresh profiles). */
export function clearRoutingRuntimeCache(): void {
  // WeakMap has no clear; callers use fresh profile objects per test instead.
}

export function accountProviderId(profile: Profile, policy: CompiledPolicy, alias: string): string {
  const mapped = profile.routing?.accounts?.[alias];
  if (typeof mapped === 'string') return mapped;
  if (mapped && typeof mapped === 'object') return mapped.provider;
  return policy.accounts[alias]?.providerId ?? policy.accounts[alias]?.provider ?? alias;
}

/**
 * Same-provider aliases whose host registrations cannot be told apart are
 * ambiguous: the registry keys credentials by provider id, so collapsing
 * them could silently share one account's key. Returns ambiguous aliases.
 */
export function ambiguousAccounts(profile: Profile, policy: CompiledPolicy): Set<string> {
  const byProvider = new Map<string, string[]>();
  for (const alias of Object.keys(policy.accounts)) {
    const provider = policy.accounts[alias]!.provider;
    byProvider.set(provider, [...(byProvider.get(provider) ?? []), alias]);
  }
  const ambiguous = new Set<string>();
  for (const [provider, aliases] of byProvider) {
    if (aliases.length < 2) continue;
    const ids = aliases.map((a) => accountProviderId(profile, policy, a));
    if (new Set(ids).size !== ids.length) for (const a of aliases) ambiguous.add(a);
  }
  return ambiguous;
}

/** Judge family safety: every expanded candidate must differ from judge families. */
export function judgeFamilyViolations(profile: Profile, policy: CompiledPolicy, routeName: string): string[] {
  const route = policy.routes[routeName];
  if (!route) return [];
  const judges = [profile.judge, profile.judge_calibrate].filter(Boolean) as Profile['judge'][];
  const judgeFamilies = new Set(judges.map((j) => familyOf(j)));
  const out: string[] = [];
  for (const c of route.candidates) {
    const offer = policy.offers[c.use];
    if (!offer) continue;
    const fam = familyOf({ provider: offer.provider, model: offer.model });
    if (judgeFamilies.has(fam)) out.push(`candidate ${c.use} (${offer.provider}/${offer.model}) shares family ${fam} with judge`);
  }
  return out;
}

export interface RoutingResolveResult {
  ok: boolean;
  decision?: Decision;
  error?: string;
  diagnostics: string[];
  quota?: QuotaSnapshot;
}

/** Release a first-request lease claimed before durable commit (unsent). */
export function releaseFirstLease(governor: Governor, firstRequestId: string | undefined): void {
  if (!firstRequestId) return;
  try { governor.settle(`res-${firstRequestId}`, { status: 'unsent' }); } catch { /* lease expiry is the backstop */ }
}

export function releaseFirstLeaseForDecision(profile: Profile, decision: RoutingDecisionMeta | undefined, opts: RoutingOptions = {}): void {
  if (!decision?.firstRequestId) return;
  try { releaseFirstLease(getRoutingRuntime(profile, opts).governor, decision.firstRequestId); } catch { /* backstop: lease expiry */ }
}

/** Resolve one route against current governor/health/availability snapshots.
 * With claimFirstLease, a limited winner first claims its first-request
 * lease; losing the race excludes that offer and tries the next declared
 * candidate instead of committing a physical model that will 403. */
export function resolveRoutingRoute(
  profile: Profile,
  routeName: string,
  opts: RoutingOptions & { thinking?: string; pinnedOffer?: string; claimFirstLease?: boolean } = {},
): RoutingResolveResult {
  const diagnostics: string[] = [];
  let rt: RoutingRuntime;
  try {
    rt = getRoutingRuntime(profile, opts);
  } catch (e) {
    return { ok: false, error: `路由策略加载失败（${routeName}）: ${e instanceof Error ? e.message : String(e)}`, diagnostics };
  }
  const { policy, governor } = rt;
  if (!policy.routes[routeName]) {
    return { ok: false, error: `未知 route：${routeName}`, diagnostics };
  }
  const violations = judgeFamilyViolations(profile, policy, routeName);
  if (violations.length) {
    return { ok: false, error: `route ${routeName} 与 judge 族别冲突：${violations.join('；')}`, diagnostics };
  }
  const ambiguous = ambiguousAccounts(profile, policy);
  const now = opts.now ? new Date(opts.now()) : new Date();
  const availability: Record<string, any> = {};
  for (const [offerName, offer] of Object.entries(policy.offers)) {
    if (ambiguous.has(offer.account)) {
      availability[offerName] = { available: false, reason: `same-provider credential mapping is ambiguous for account ${offer.account}` };
      continue;
    }
    if (opts.credentialAvailable) {
      const providerId = accountProviderId(profile, policy, offer.account);
      if (!opts.credentialAvailable(offer.account, providerId)) {
        availability[offerName] = { available: false, reason: `no credential for account ${offer.account}` };
      }
      continue;
    }
    if (opts.models) {
      const providerId = accountProviderId(profile, policy, offer.account);
      if (!opts.models.getModel(providerId, offer.model)) {
        availability[offerName] = { available: false, reason: `model not registered: ${providerId}/${offer.model}` };
      }
    }
  }
  const quota = governor.snapshot();
  // Merge governor health for offers that share a limit resource.
  const health: Record<string, any> = {};
  for (const [offerName, offer] of Object.entries(policy.offers)) {
    if (!offer.limit) continue;
    // Health is keyed by the shared resource identity (account: vs key:),
    // exactly as the governor writes it and explain reads it back.
    const key = resourceKey({ provider: offer.provider, account: offer.account, scope: policy.limits[offer.limit]?.scope ?? 'account' }, offer.limit);
    const h = governor.health(key);
    if (h && now.getTime() < h.cooldownUntil) health[offerName] = { cooldownUntil: h.cooldownUntil, status: h.status, reason: h.reason };
  }
  // Admission uses the actual registered model's transport, not just the
  // policy-declared string: a limited offer is only admissible when the
  // real model object is on a proven guarded transport.
  const guardedTransports: Record<string, boolean> = {};
  for (const [offerName, offer] of Object.entries(policy.offers)) {
    if (!offer.limit) continue;
    if (opts.models) {
      const providerId = accountProviderId(profile, policy, offer.account);
      const active: any = opts.models.getModel(providerId, offer.model);
      if (active) guardedTransports[offerName] = isProvenGuardedTransport(active.api);
    } else if (offer.transport) {
      guardedTransports[offerName] = isProvenGuardedTransport(offer.transport);
    }
  }
  const excluded = new Set<string>();
  const leaseNotes: string[] = [];
  const candidates = policy.routes[routeName]!.candidates;
  for (let attempt = 0; attempt <= candidates.length; attempt++) {
    const attemptAvailability = { ...availability };
    for (const offerName of excluded) attemptAvailability[offerName] = { available: false, reason: 'first-request lease denied (another dispatch won the last slot)' };
    const result = resolveRoute(policy, routeName, {
      now,
      quota,
      health,
      availability: attemptAvailability,
      guardedTransports,
      ...(opts.pinnedOffer ? { pinned: { offer: opts.pinnedOffer, thinking: opts.thinking } } : {}),
    });
    if (result.status === 'no-candidate') {
      const detail = result.candidates.map((c) => `${c.offer} [${c.reasons.map((r) => r.message).join('; ')}]`).join('；');
      const leaseDetail = leaseNotes.length ? `；first-lease: ${leaseNotes.join('；')}` : '';
      return { ok: false, error: `route ${routeName} 没有可用候选：${detail || 'unknown route'}${leaseDetail}`, diagnostics, quota };
    }
    // Carry the checked physical registration into dispatch/replay/guard:
    // decision.provider stays the policy provider, providerId is what the
    // host registry actually resolved and checked.
    result.providerId = accountProviderId(profile, policy, result.account);
    if (opts.claimFirstLease && result.limit && !opts.pinnedOffer) {
      const firstRequestId = `first:${randomUUID()}`;
      const reserved = governor.reserve({ requestId: firstRequestId, limit: result.limit });
      if (!reserved.granted || !reserved.reservation) {
        excluded.add(result.offer);
        leaseNotes.push(`${result.offer} [first-lease denied: ${reserved.reason ?? 'no reservation'}]`);
        continue;
      }
      result.firstRequestId = firstRequestId;
    }
    // Explicit thinking must be supported by the selected model.
    if (opts.thinking && opts.models) {
      const providerId = accountProviderId(profile, policy, result.account);
      const active = opts.models.getModel(providerId, result.model);
      if (active) {
        const levels = getSupportedThinkingLevels(active);
        if (levels.length && !levels.includes(opts.thinking as any)) {
          releaseFirstLease(governor, result.firstRequestId);
          return { ok: false, error: `思考档位 ${opts.thinking} 不受模型 ${result.provider}/${result.model} 支持（可用：${levels.join(' / ')}）`, diagnostics, quota };
        }
      }
    }
    if (opts.thinking) result.thinking = opts.thinking;
    return { ok: true, decision: result, diagnostics, quota };
  }
  return { ok: false, error: `route ${routeName} 没有可用候选：all candidates lost their first-request lease`, diagnostics, quota };
}

export interface ExplainCandidate {
  offer: string;
  status: 'selected' | 'skipped' | 'remaining';
  reasons: string[];
}

/** Read-only quota snapshot when a ledger file already exists; never
 * creates or writes the ledger (explain must not change state). */
export function readOnlyQuotaSnapshot(profile: Profile, policy: CompiledPolicy, opts: { statePath?: string; at?: Date } = {}): QuotaSnapshot | undefined {
  const statePath = opts.statePath ?? profile.routing?.statePath ?? defaultStatePath();
  if (!existsSync(statePath)) return undefined;
  let governor: Governor | undefined;
  try {
    governor = new SqliteGovernor({ dbPath: statePath, limits: governorLimits(policy), readOnly: true, now: opts.at ? () => opts.at!.getTime() : undefined });
    return governor.snapshot();
  } catch {
    return undefined;
  } finally {
    try { governor?.close(); } catch { /* read-only close is best effort */ }
  }
}

/** Read-only explanation: loads the policy, never reserves, never reads
 * credentials (availability stays unchecked). Quota/cooldown/reset/health
 * come from a read-only ledger snapshot when the file already exists. */
export function explainRoutingRoute(
  profile: Profile,
  routeName: string,
  opts: { at?: Date; policyPath?: string; statePath?: string } = {},
): { result: RoutingResolveResult; policy?: CompiledPolicy; candidates?: ExplainCandidate[]; health?: Record<string, { cooldownUntil: number; status?: string; reason?: string }> } {
  const policyPath = opts.policyPath ?? profile.routing?.policyPath ?? defaultPolicyPath();
  let policy: CompiledPolicy;
  try {
    policy = loadPolicy(policyPath);
  } catch (e) {
    return { result: { ok: false, error: `路由策略加载失败（${routeName}）: ${e instanceof Error ? e.message : String(e)}`, diagnostics: [] } };
  }
  if (!policy.routes[routeName]) {
    return { result: { ok: false, error: `未知 route：${routeName}`, diagnostics: [] }, policy };
  }
  const violations = judgeFamilyViolations(profile, policy, routeName);
  const now = opts.at ?? new Date();
  const quota = readOnlyQuotaSnapshot(profile, policy, { ...opts, at: now });
  // Offer health is read from the same read-only snapshot (health rows
  // keyed by the limit resource); expired cooldowns are passed through
  // and the resolver treats them as clear, never as a mutation.
  const health: Record<string, { cooldownUntil: number; status?: string; reason?: string }> = {};
  if (quota) {
    for (const [offerName, offer] of Object.entries(policy.offers)) {
      if (!offer.limit) continue;
      const snap = quota.limits[offer.limit];
      const h = snap?.health;
      if (h) health[offerName] = { cooldownUntil: typeof h.cooldownUntil === 'number' ? h.cooldownUntil : new Date(h.cooldownUntil as any).getTime(), ...(h.status ? { status: h.status } : {}), ...(h.reason ? { reason: h.reason } : {}) };
    }
  }
  const result = resolveRoute(policy, routeName, { now, ...(quota ? { quota } : {}), ...(Object.keys(health).length ? { health } : {}) });
  const buildCandidates = (selectedOffer: string | undefined, skipped: Map<string, string[]>): ExplainCandidate[] =>
    policy.routes[routeName]!.candidates.map((c, i) => {
      if (c.use === selectedOffer) return { offer: c.use, status: 'selected', reasons: ['selected'] };
      const reasons = skipped.get(c.use);
      if (reasons) return { offer: c.use, status: 'skipped', reasons };
      return { offer: c.use, status: 'remaining', reasons: [`remaining fallback after ${selectedOffer ?? 'no selection'} (candidate #${i + 1})`] };
    });
  if (result.status === 'no-candidate') {
    const detail = result.candidates.map((c) => `${c.offer} [${c.reasons.map((r) => r.message).join('; ')}]`).join('；');
    const skipped = new Map(result.candidates.map((c) => [c.offer, c.reasons.map((r) => r.message)]));
    return { result: { ok: false, error: `route ${routeName} 没有可用候选：${detail || 'unknown route'}${violations.length ? `；judge 族别冲突：${violations.join('；')}` : ''}`, diagnostics: [], ...(quota ? { quota } : {}) }, policy, candidates: buildCandidates(undefined, skipped), ...(Object.keys(health).length ? { health } : {}) };
  }
  if (violations.length) {
    return { result: { ok: false, error: `route ${routeName} 与 judge 族别冲突：${violations.join('；')}`, diagnostics: [] }, policy };
  }
  const skipped = new Map<string, string[]>();
  for (const r of result.reasons) if (r.offer && r.kind === 'skipped') skipped.set(r.offer, [...(skipped.get(r.offer) ?? []), r.message]);
  return { result: { ok: true, decision: result, diagnostics: [], ...(quota ? { quota } : {}) }, policy, candidates: buildCandidates(result.offer, skipped), ...(Object.keys(health).length ? { health } : {}) };
}

/** Binding lookup order: role route, then tier route. */
export function routeBindingFor(profile: Profile, args: { role?: string; tier?: Tier | string }): string | undefined {
  const roleRoute = args.role ? profile.roles?.[args.role]?.route : undefined;
  if (roleRoute) return roleRoute;
  const tier = args.tier as Tier | undefined;
  return tier ? profile.routing?.tierRoutes?.[tier] : undefined;
}

export interface FixedRoleBinding {
  role: string;
  provider: string;
  modelId: string;
  thinking: string;
  modelName: string;
}

/** Roles whose default is an explicit physical `provider/model` binding. */
export function fixedRoleBindings(profile: Profile): FixedRoleBinding[] {
  const out: FixedRoleBinding[] = [];
  for (const [role, def] of Object.entries(profile.roles ?? {})) {
    const modelName = def?.model?.trim();
    if (!modelName || !isPhysicalModelName(profile, modelName)) continue;
    const configured = resolveConfiguredModel(profile, modelName);
    if (!configured) continue;
    out.push({
      role, provider: configured.ref.provider, modelId: configured.ref.model,
      thinking: def.thinking?.trim() || configured.ref.thinking || 'off', modelName,
    });
  }
  return out;
}

/** Shared explain target: a bare name or an explicit policy-route query. */
export interface ExplainTarget {
  kind: 'fixed-role' | 'policy-route';
  name: string;
}

/** Parse an explain query: `policy:<name>` forces the policy route. */
export function parseExplainQuery(query: string): ExplainTarget {
  const q = query?.trim() ?? '';
  if (q.startsWith('policy:')) {
    return { kind: 'policy-route', name: q.slice('policy:'.length).trim() };
  }
  return { kind: 'fixed-role', name: q };
}

/** Resolve an explain query: a bare name prefers a fixed role binding. */
export function resolveExplainQuery(profile: Profile, query: string): ExplainTarget {
  const parsed = parseExplainQuery(query);
  if (parsed.kind === 'policy-route') return parsed;
  return formatFixedRoleExplain(profile, parsed.name) ? parsed : { kind: 'policy-route', name: parsed.name };
}

/** Read-only explanation of one fixed role binding; credentials stay unchecked. */
export function formatFixedRoleExplain(profile: Profile, role: string): string | undefined {
  const fixed = fixedRoleBindings(profile).find((f) => f.role === role?.trim());
  if (!fixed) return undefined;
  return [
    `role ${fixed.role}: 固定物理模型 ${fixed.provider}/${fixed.modelId} thinking=${fixed.thinking}`,
    '说明：该角色配置明确选择物理 provider/model，不被隐式执行档峰谷路由（tierRoutes）覆盖；用户显式指定的 model、thinking、tier、route 仍按既有优先级胜出。',
    '查询优先级：裸名优先固定角色（bare name prefers this fixed role）；policy:<name> 限定查询同名策略 route（policy:<name> targets the policy route, not this role）。',
    '不可用时：简写与结构化均明确报错（模型不可用），不静默改派弱档。',
    '凭据：未检查（explain 不读取真实凭据）',
  ].join('\n');
}

/** Whether a named policy query has an explicit profile binding to reach.
 * This only checks profile fields; it never loads the policy file, so a
 * missing file still reports as a load failure and an absent route as an
 * unknown route from the explain path, not as unconfigured here. */
export function hasNamedPolicyBinding(profile: Profile): boolean {
  return Boolean(
    Object.values(profile.roles ?? {}).some((r) => r.route)
    || Object.values(profile.routing?.tierRoutes ?? {}).some(Boolean)
    || profile.routing?.policyPath,
  );
}

/** Shared named explain decision for CLI `route explain` and TUI `/routes`. */
export interface NamedExplainTarget {
  kind: 'fixed-role' | 'policy-route' | 'unconfigured';
  name: string;
}

/**
 * Resolve a named explain query without loading any policy file: this only
 * decides whether the query may reach the read-only policy explain.
 * An explicit `policy:<name>` query always targets the policy route and a
 * bare name prefers a fixed role first. Otherwise a named policy query
 * needs an explicit binding (policy path, role route, or tier route).
 * The binding list (`routeBindingLabels`) only gates the no-argument
 * listing and never blocks a named query.
 * The legacy entry difference is explicit: the CLI reports `unconfigured`
 * for an ordinary bare name with no explicit binding, while the TUI also
 * reaches the default policy when its binding list is non-empty (fixed
 * roles included), so neither entry's previously reachable query narrows.
 */
export function resolveNamedExplain(
  profile: Profile,
  query: string,
  opts: { entry?: 'cli' | 'tui' } = {},
): NamedExplainTarget {
  const target = resolveExplainQuery(profile, query);
  if (target.kind === 'fixed-role') return target;
  if (parseExplainQuery(query).kind === 'policy-route') return target;
  if (hasNamedPolicyBinding(profile)) return target;
  if (opts.entry === 'tui' && routeBindingLabels(profile).length > 0) return target;
  return { kind: 'unconfigured', name: target.name };
}

/** Human-readable route bindings for CLI/TUI listing. A role route shadowed
 * by its own concrete model is labelled shadowed instead of being listed
 * as an equally effective binding, using the same priority as dispatch. */
export function routeBindingLabels(profile: Profile): string[] {
  const labels: string[] = [];
  const fixed = fixedRoleBindings(profile);
  for (const f of fixed) labels.push(`role ${f.role} -> 固定物理模型 ${f.provider}/${f.modelId}@${f.thinking}`);
  for (const [role, def] of Object.entries(profile.roles ?? {})) {
    if (!def.route) continue;
    const roleModel = def.model?.trim() || undefined;
    const physical = Boolean(roleModel && isPhysicalModelName(profile, roleModel));
    const priority = selectRoutePriority({ roleModel, roleRoute: def.route, roleModelPhysical: physical });
    const shadowed = priority.kind === 'role-model-static';
    labels.push(shadowed
      ? physical
        ? `role ${role} -> route ${def.route} (shadowed by fixed physical model)`
        : `role ${role} -> route ${def.route} (shadowed by concrete model)`
      : `role ${role} -> route ${def.route}`);
  }
  for (const [tierName, route] of Object.entries(profile.routing?.tierRoutes ?? {})) {
    if (route) labels.push(`tier ${tierName} -> route ${route}`);
  }
  return labels;
}

export type RoutePriorityKind =
  | 'explicit-model'
  | 'explicit-tier-route'
  | 'explicit-tier-static'
  | 'per-task-route'
  | 'role-route'
  | 'tier-route'
  | 'role-model-static'
  | 'static';

export interface RoutePriorityInput {
  /** Explicit per-task concrete model name, when the caller chose one. */
  explicitModel?: string;
  /** Tier name (weak/strong/local), when present. */
  tier?: string;
  /** True when the tier was explicitly chosen (not a default). */
  tierExplicit?: boolean;
  /** Explicit per-task route (delegate req.route / recipe with.route). */
  perTaskRoute?: string;
  /** Role route (delegate role default / recipe route alias). */
  roleRoute?: string;
  /** Tier route configured for the tier in use, when any. */
  tierRoute?: string;
  /** Role concrete model that shadows its own role route, when any. */
  roleModel?: string;
  /** True when roleModel is an explicit physical `provider/model` binding. */
  roleModelPhysical?: boolean;
}

export interface RoutePriority {
  kind: RoutePriorityKind;
  /** Configured route to resolve when kind is a *-route kind; otherwise undefined. */
  routeName?: string;
  /** Routes that were shadowed by a higher-priority choice (diagnostics). */
  shadowedRoutes: string[];
}

/**
 * Single spending-boundary precedence, shared by delegate and recipe hosts:
 * explicit per-task concrete model
 * > explicit tier (its tierRoute or static tier, never role/recipe route)
 * > per-task route > physical role model > role route > tierRoute > static;
 * a non-physical role model stays below tierRoute, preserving ordinary
 * tier peak/valley routing. A role route shadowed by its own concrete
 * model is never resolved.
 * Callers must fail closed when the selected routeName is configured but
 * exhausted; the shadowed routes above are never fallbacks.
 */
export function selectRoutePriority(input: RoutePriorityInput): RoutePriority {
  const clean = (v: string | undefined): string | undefined => (v?.trim() ? v.trim() : undefined);
  const explicitModel = clean(input.explicitModel);
  const perTaskRoute = clean(input.perTaskRoute);
  const roleRoute = clean(input.roleRoute);
  const tierRoute = clean(input.tierRoute);
  const roleModel = clean(input.roleModel);
  const tierExplicit = Boolean(input.tier && input.tierExplicit);
  const allRoutes = [perTaskRoute, roleRoute, tierRoute].filter((r): r is string => Boolean(r));
  if (explicitModel) {
    return { kind: 'explicit-model', shadowedRoutes: allRoutes };
  }
  if (tierExplicit) {
    if (tierRoute) {
      return { kind: 'explicit-tier-route', routeName: tierRoute, shadowedRoutes: [perTaskRoute, roleRoute].filter((r): r is string => Boolean(r)) };
    }
    return { kind: 'explicit-tier-static', shadowedRoutes: [perTaskRoute, roleRoute].filter((r): r is string => Boolean(r)) };
  }
  if (perTaskRoute) return { kind: 'per-task-route', routeName: perTaskRoute, shadowedRoutes: [roleRoute, tierRoute].filter((r): r is string => Boolean(r)) };
  // A role that configures both a concrete model and a route always
  // selects its concrete model; the role route stays shadowed and is
  // never resolved or reserved. An explicit tier above already won.
  // An explicit physical role model additionally shields the tier route:
  // only the implicit tier peak/valley route loses, never an explicit
  // model/tier/per-task route above.
  if (roleModel && roleRoute) return { kind: 'role-model-static', shadowedRoutes: [roleRoute, tierRoute].filter((r): r is string => Boolean(r)) };
  if (roleModel && input.roleModelPhysical) return { kind: 'role-model-static', shadowedRoutes: [tierRoute].filter((r): r is string => Boolean(r)) };
  if (roleRoute) return { kind: 'role-route', routeName: roleRoute, shadowedRoutes: [tierRoute].filter((r): r is string => Boolean(r)) };
  if (tierRoute) return { kind: 'tier-route', routeName: tierRoute, shadowedRoutes: [] };
  return { kind: 'static', shadowedRoutes: [] };
}

/** Provider-reported cost only with explicit evidence; a numeric total
 * without `totalFromProvider === true` is catalog/aggregate, not provider. */
export function providerReportedCost(usage: any): number | undefined {
  const cost = usage?.cost;
  if (!cost || cost.totalFromProvider !== true || typeof cost.total !== 'number' || !Number.isFinite(cost.total)) return undefined;
  return cost.total;
}

/** Estimated cost from decision pricing (per-million-token prices x factor, once).
 * Missing price for used tokens is unknown (undefined), never zero. */
export function estimateCostFromDecision(usage: any, meta: RoutingDecisionMeta | undefined): number | undefined {
  if (!usage || !meta?.price) return undefined;
  const p = meta.price;
  const input = Number(usage.input ?? 0);
  const output = Number(usage.output ?? 0);
  const cacheRead = Number(usage.cacheRead ?? 0);
  const cacheWrite = Number(usage.cacheWrite ?? 0);
  if (p.input === undefined && p.output === undefined) return undefined;
  if (input > 0 && p.input === undefined) return undefined;
  if (output > 0 && p.output === undefined) return undefined;
  if (cacheRead > 0 && p.cacheRead === undefined && p.input === undefined) return undefined;
  if (cacheWrite > 0 && p.cacheWrite === undefined && p.input === undefined) return undefined;
  const total = (
    input * (p.input ?? 0) + output * (p.output ?? 0)
    + cacheRead * (p.cacheRead ?? p.input ?? 0) + cacheWrite * (p.cacheWrite ?? p.input ?? 0)
  ) / 1_000_000;
  return total * (meta.priceFactor ?? 1);
}

/* ------------------------------------------------------------------ */
/* Per-request guarded fetch (Card 0 proof, production wiring)         */
/* ------------------------------------------------------------------ */

export interface RoutingBinding {
  decision: RoutingDecisionMeta;
  governor: Governor;
  /** Per-dispatch prefix; every real send also carries a per-binding
   * unique dispatch id, so rebuilt bindings never reuse request ids. */
  requestIdPrefix: string;
  limit?: string;
  /** Durable child/session scope this guard applies to (slot/job/run id). */
  scopeId?: string;
  /** First-request lease to consume on the first guarded send, when any. */
  firstRequestId?: string;
}

export interface RoutingModelsRegistry {
  bindings: RoutingBinding[];
}

export function createRoutingModelsRegistry(): RoutingModelsRegistry {
  return { bindings: [] };
}

/** Process-wide registry shared by session, delegate and background dispatch. */
export const sharedRoutingRegistry: RoutingModelsRegistry = createRoutingModelsRegistry();

/** Scope marker for the main (unbound) session: never guarded. */
export const MAIN_ROUTING_SCOPE = 'main';
const routingScopeStore = new AsyncLocalStorage<string>();

/** Run `fn` inside one durable child/session routing scope. */
export function runWithRoutingScope<T>(scopeId: string, fn: () => T): T {
  return routingScopeStore.run(scopeId, fn);
}

export function getRoutingScope(): string | undefined {
  return routingScopeStore.getStore();
}

/** Explicitly mark a main-session span so scoped child guards never
 * count or reject main-session calls sharing provider/model. */
export function runAsMainRoutingScope<T>(fn: () => T): T {
  return routingScopeStore.run(MAIN_ROUTING_SCOPE, fn);
}

export function enterMainRoutingScope(): void {
  routingScopeStore.enterWith(MAIN_ROUTING_SCOPE);
}

/** Register a binding. Scoped bindings only ever match inside their ALS
 * scope (see wrapModelsWithRouting); a process-global fallback scope was
 * removed because it let one job's sends count against another job. */
export function registerRoutingBinding(binding: RoutingBinding): void {
  if (!sharedRoutingRegistry.bindings.includes(binding)) sharedRoutingRegistry.bindings.push(binding);
}

export function unregisterRoutingBinding(binding: RoutingBinding): void {
  const i = sharedRoutingRegistry.bindings.indexOf(binding);
  if (i >= 0) sharedRoutingRegistry.bindings.splice(i, 1);
}

/** Per-binding dispatch identity: minted once per binding object, so a
 * rebuilt binding (replay, new recipe run, new process) never reuses
 * request ids that a previous dispatch already settled/retained. */
const dispatchStates = new WeakMap<object, { dispatchId: string; counter: number; usedFirst: boolean }>();
function dispatchState(binding: RoutingBinding): { dispatchId: string; counter: number; usedFirst: boolean } {
  let state = dispatchStates.get(binding as object);
  if (!state) {
    state = { dispatchId: randomUUID(), counter: 0, usedFirst: false };
    dispatchStates.set(binding as object, state);
  }
  return state;
}

/** Parse Retry-After as delta-seconds or an HTTP date. */
export function parseRetryAfterMs(value: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return undefined;
}

export function createRoutingBinding(args: { decision: RoutingDecisionMeta; governor: Governor; scopeId?: string; firstRequestId?: string }): RoutingBinding {
  return {
    decision: args.decision, governor: args.governor,
    requestIdPrefix: args.scopeId ?? `${args.decision.route}:${args.decision.offer}`,
    ...(args.decision.limit ? { limit: args.decision.limit } : {}),
    ...(args.scopeId ? { scopeId: args.scopeId } : {}),
    ...(args.firstRequestId ?? args.decision.firstRequestId ? { firstRequestId: args.firstRequestId ?? args.decision.firstRequestId } : {}),
  };
}

export function governorLimitsForPolicy(policy: CompiledPolicy): GovernorLimits {
  return governorLimits(policy);
}

export function createGovernorForPolicy(policy: CompiledPolicy, statePath: string, now?: () => number): Governor {
  return new SqliteGovernor({ dbPath: statePath, limits: governorLimits(policy), now });
}

function deniedResponse(message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: 'routing_quota_denied' } }), {
    status: 403, headers: { 'content-type': 'application/json' },
  });
}

/**
 * Wrap Models so limited routed requests reserve quota per HTTP send.
 * The guarded fetch is injected through options.fetch (the only per-request
 * seam every internal provider resend must cross), forces
 * redirect:'manual', turns 3xx into a non-retryable rejection, and settles
 * each reservation before the response returns. Denied sends never reach
 * the real transport. Unbound models pass through untouched.
 */
export function wrapModelsWithRouting(models: Models, registry: RoutingModelsRegistry = sharedRoutingRegistry): Models {
  const bindingFor = (model: any): RoutingBinding | undefined => {
    const modelId = model?.id ?? model?.modelId;

    // Match the checked physical registration, not just the policy
    // provider: two accounts on one provider stay distinct.
    const candidates = registry.bindings.filter(
      (b) => (b.decision.providerId ?? b.decision.provider) === model?.provider && b.decision.model === modelId,
    );
    if (!candidates.length) return undefined;
    const scope = routingScopeStore.getStore();
    if (scope === MAIN_ROUTING_SCOPE) return undefined;
    if (scope) return candidates.find((b) => b.scopeId === scope);
    // No ALS scope: only unscoped bindings match. A scoped binding belongs
    // to one durable child span and never matches an unscoped call, so
    // two background jobs can never count against each other through a
    // process-global scope. (Limited background routes are refused at
    // submit; this passthrough is main/unbound traffic only.)
    return candidates.find((b) => !b.scopeId);
  };
  // Inside a routed child span, a send on a model guarded for a *different*
  // scope must fail closed instead of counting to that other job or
  // passing through uncounted.
  const scopeDeniedReason = (model: any): string | undefined => {
    const scope = routingScopeStore.getStore();
    if (!scope || scope === MAIN_ROUTING_SCOPE) return undefined;
    if (bindingFor(model)) return undefined;
    const modelId = model?.id ?? model?.modelId;
    const guardedElsewhere = registry.bindings.some(
      (b) => b.scopeId && b.scopeId !== scope
        && (b.decision.providerId ?? b.decision.provider) === model?.provider && b.decision.model === modelId,
    );
    return guardedElsewhere
      ? `routing guard: no binding for scope ${scope} on ${model?.provider}/${modelId}; refusing instead of counting to another job`
      : undefined;
  };
  const withGuardedFetch = (binding: RoutingBinding, options: any) => {
    const realTransport: any = options?.fetch ?? globalThis.fetch;
    const state = dispatchState(binding);
    const guardedFetch = async (input: any, init: any) => {
      let requestId: string;
      let reserved;
      if (!state.usedFirst && binding.firstRequestId) {
        // Consume the pre-commit first-request lease on the first real
        // send. If it was already dispatched/settled (replay resend), the
        // governor denies it and this send mints a fresh identity below.
        state.usedFirst = true;
        reserved = binding.governor.reserve({ requestId: binding.firstRequestId, limit: binding.limit!, dispatched: true });
        requestId = binding.firstRequestId;
        if (!reserved.granted || !reserved.reservation) {
          state.counter += 1;
          requestId = `${binding.requestIdPrefix}-${state.dispatchId}/req-${state.counter}`;
          reserved = binding.governor.reserve({ requestId, limit: binding.limit!, dispatched: true });
        }
      } else {
        state.counter += 1;
        requestId = `${binding.requestIdPrefix}-${state.dispatchId}/req-${state.counter}`;
        reserved = binding.governor.reserve({ requestId, limit: binding.limit!, dispatched: true });
      }
      if (!reserved.granted || !reserved.reservation) {
        return deniedResponse(`routing quota denied for ${binding.decision.route}/${binding.decision.offer}: ${reserved.reason ?? 'no reservation'}`);
      }
      const reservationId = reserved.reservation.id;
      let response: any;
      try {
        response = await realTransport(input, { ...(init ?? {}), redirect: 'manual' });
      } catch (error) {
        binding.governor.settle(reservationId, { status: 'unknown' });
        throw error;
      }
      if (response == null || typeof response.status !== 'number' || response.status === 0) {
        binding.governor.settle(reservationId, { status: 'unknown' });
        return response;
      }
      if (response.status >= 300 && response.status < 400) {
        binding.governor.settle(reservationId, { status: 'unknown' });
        return deniedResponse(`routing guard: unexpected redirect response (status ${response.status}) treated as rejection`);
      }
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
        binding.governor.settle(reservationId, {
          status: 'sent-429',
          ...(retryAfterMs !== undefined ? { retryAfterMs, resetAt: Date.now() + retryAfterMs } : {}),
          healthCooldownMs: 10_000,
        });
        // Schedule (deduplicated) upstream refresh after a 429.
        try { (binding.governor as any).refresh?.(binding.limit!)?.catch?.(() => {}); } catch { /* refresh is best effort */ }
      } else if (response.status >= 500) {
        binding.governor.settle(reservationId, { status: 'sent-5xx', healthCooldownMs: 5_000 });
      } else {
        binding.governor.settle(reservationId, { status: 'sent-ok' });
      }
      return response;
    };
    return { ...(options ?? {}), fetch: guardedFetch };
  };
  const wrapped = new Proxy(models as any, {
    get(target: any, prop: string) {
      if (prop === 'streamSimple' || prop === 'completeSimple') {
        return (model: any, context: any, options: any) => {
          const binding = bindingFor(model);
          if (!binding?.limit) {
            const denied = scopeDeniedReason(model);
            if (denied) {
              if (prop === 'streamSimple') {
                const stream = createAssistantMessageEventStream();
                const message: any = {
                  role: 'assistant', content: [], api: model.api ?? 'unknown', provider: model.provider, model: model.id,
                  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: 'error', errorMessage: denied, timestamp: Date.now(),
                };
                stream.push({ type: 'error', reason: 'error', error: message } as any);
                stream.end(message);
                return stream;
              }
              return Promise.reject(new Error(denied));
            }
            return target[prop](model, context, options);
          }
          if (binding.decision.limit && !isProvenGuardedTransport((model as any)?.api)) {
            // Limited routes may only use proven guarded transports; refuse
            // before dispatch instead of claiming unproven enforcement.
            if (prop === 'streamSimple') {
              const stream = createAssistantMessageEventStream();
              const message: any = {
                role: 'assistant', content: [], api: model.api ?? 'unknown', provider: model.provider, model: model.id,
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: 'error',
                errorMessage: `routing: limited offer ${binding.decision.offer} uses unproven transport ${model.api ?? 'unknown'}; guarded-fetch enforcement is not proven for it`,
                timestamp: Date.now(),
              };
              stream.push({ type: 'error', reason: 'error', error: message } as any);
              stream.end(message);
              return stream;
            }
            return Promise.reject(new Error(`routing: limited offer ${binding.decision.offer} uses unproven transport ${model.api ?? 'unknown'}; guarded-fetch enforcement is not proven for it`));
          }
          return target[prop](model, context, withGuardedFetch(binding, options));
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return wrapped as Models;
}

/** Format a route explanation for CLI and TUI (read-only, no side effects). */
export function formatRouteExplain(args: {
  route: string;
  result?: RoutingResolveResult;
  policy?: CompiledPolicy;
  at?: Date;
  quota?: QuotaSnapshot;
  candidates?: ExplainCandidate[];
  health?: Record<string, { cooldownUntil: number | string | Date; status?: string; reason?: string }>;
  credentialsChecked?: boolean;
}): string {
  const lines: string[] = [`route ${args.route}${args.at ? ` @ ${args.at.toISOString()}` : ''}`];
  if (args.policy) lines.push(`policyRev ${args.policy.policyRev}`);
  else if (args.result?.decision) lines.push(`policyRev ${args.result.decision.policyRev}`);
  if (!args.result) {
    lines.push('凭据：未检查（explain 不读取真实凭据）');
    return lines.join('\n');
  }
  const r = args.result;
  if (r.decision) {
    const d = r.decision;
    lines.push(`选中 ${d.offer} (${d.provider}/${d.model}) thinking=${d.thinking} priceFactor=${d.priceFactor}`);
    lines.push(`原因：${d.reasons.map((x) => x.message).join('；')}`);
    // Price here is always an estimate; provider-reported cost is only
    // known after a real response and is never shown as an estimate.
    if (d.price) lines.push(`报价（估算） input=${d.price.input ?? '未知'} output=${d.price.output ?? '未知'} priceFactor=${d.priceFactor}（估算，provider 实际扣费为准；缺失价格为未知，不按 0 计）`);
    else lines.push('报价：未知（无价格配置，不按 0 计；provider 实际扣费为准）');
  } else {
    lines.push(`无可用候选：${r.error ?? ''}`);
  }
  if (args.candidates?.length) {
    lines.push('候选（按序）:');
    for (const c of args.candidates) lines.push(`  ${c.status} ${c.offer}: ${c.reasons.join('；')}`);
  } else if (args.policy?.routes[args.route]) {
    lines.push('候选（按序）:');
    for (const c of args.policy.routes[args.route]!.candidates) lines.push(`  candidate ${c.use}`);
  }
  const quota = args.quota ?? r.quota;
  if (quota) {
    for (const [name, snap] of Object.entries(quota.limits)) {
      const cooldown = snap.quarantineUntil !== undefined ? ` cooldown/quarantine until ${String(snap.quarantineUntil)}` : '';
      const reset = snap.resetAt !== undefined ? ` reset ${String(snap.resetAt)}` : '';
      const health = snap.health ? ` health cooldown until ${String(new Date(snap.health.cooldownUntil as any).toISOString())}${snap.health.status ? ` (${snap.health.status})` : ''}${snap.health.reason ? ` (${snap.health.reason})` : ''}` : '';
      lines.push(`本地配额（估算） ${name}: daily ${snap.dailyUsed ?? '?'}/${snap.dailyLimit ?? '?'} rpm ${snap.rpmUsed ?? '?'}/${snap.rpmLimit ?? '?'}${cooldown}${reset}${health}`);
    }
    if (args.health) {
      for (const [offer, h] of Object.entries(args.health)) {
        lines.push(`健康 ${offer}: cooldown until ${String(new Date(h.cooldownUntil as any).toISOString())}${h.status ? ` (${h.status})` : ''}${h.reason ? ` (${h.reason})` : ''}`);
      }
    }
  } else {
    lines.push('本地配额：未检查（explain 不打开账本）');
  }
  lines.push(`凭据：${args.credentialsChecked ? '已用注入的可用性检查' : '未检查（explain 不读取真实凭据）'}`);
  return lines.join('\n');
}
