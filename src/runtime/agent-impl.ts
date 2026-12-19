/**
 * `agent.session@1`: one recipe node is one harness session.
 * This is the seam between recipe and the L2 harness: nodes declare a tier, the profile picks the model.
 * A node may instead bind `with.route`: the routing adapter resolves the
 * physical model and thinking, the run is guarded per provider request, and
 * the decision metadata travels back with the node output.
 */
import { register } from './impls.ts';
import { runInHarness } from '../harness/run.ts';
import { resolveTier, type Profile, type Tier } from '../harness/profile.ts';
import { resolveRoutingRoute, getRoutingRuntime, decisionMeta, createRoutingBinding, releaseFirstLease, selectRoutePriority, type RoutingBinding } from '../harness/routing.ts';
import type { Models } from '@earendil-works/pi-ai';

export interface AgentRuntime {
  models: Models;
  profile: Profile;
  home: string;
  cwd: string;
  /** Injected routing hooks for tests (credential availability, clock, explicit runtime). */
  routing?: {
    credentialAvailable?: (account: string, provider: string) => boolean;
    now?: () => number;
    resolve?: (routeName: string, thinking?: string) => { ok: boolean; decision?: any; error?: string };
    runtimeFor?: (profile: Profile) => { governor: any; policy: any };
  };
}

function isRuntime(x: unknown): x is AgentRuntime {
  return !!x && typeof x === 'object' && 'models' in x && 'profile' in x;
}

register({
  name: 'agent.session',
  version: 1,
  async run({ with: w, tier, tierExplicit, ctx }) {
    if (!isRuntime(ctx)) throw new Error('agent.session 需要运行时上下文（models/profile/home/cwd）');
    const prompt = String(w.prompt ?? w.input ?? '');
    const thinkingOverride = typeof w.thinking === 'string' && w.thinking.trim() ? w.thinking.trim() : undefined;
    const wTier = typeof w.tier === 'string' && w.tier.trim() ? w.tier.trim() : undefined;
    const tierNameForRoute = (wTier as Tier | undefined) ?? (tier as Tier | undefined) ?? 'weak';
    // Shared precedence (routing.selectRoutePriority): an explicit node
    // tier beats recipe with.route (tierRoute or static tier); otherwise
    // with.route beats the tier route. The recipe harness default tier
    // is not explicit and never suppresses with.route.
    const explicitTier = typeof wTier === 'string' || tierExplicit === true;
    const priority = selectRoutePriority({
      tier: tierNameForRoute,
      tierExplicit: explicitTier,
      perTaskRoute: typeof w.route === 'string' && w.route.trim() ? w.route.trim() : undefined,
      tierRoute: ctx.profile.routing?.tierRoutes?.[tierNameForRoute] || undefined,
    });
    const routeName = priority.routeName;
    if (routeName) {
      const resolved = ctx.routing?.resolve
        ? ctx.routing.resolve(routeName, thinkingOverride)
        : resolveRoutingRoute(ctx.profile, routeName, {
            models: ctx.models,
            credentialAvailable: ctx.routing?.credentialAvailable,
            now: ctx.routing?.now,
            thinking: thinkingOverride,
            claimFirstLease: !ctx.routing?.resolve,
          });
      if (!resolved.ok || !resolved.decision) {
        throw new Error(resolved.error ?? `route ${routeName} 无法解析`);
      }
      const decision = decisionMeta(resolved.decision);
      const rt = ctx.routing?.runtimeFor?.(ctx.profile) ?? getRoutingRuntime(ctx.profile, {
        credentialAvailable: ctx.routing?.credentialAvailable, now: ctx.routing?.now,
      });
      const scopeId = `recipe:${decision.route}:${decision.offer}:${Date.now()}`;
      const binding: RoutingBinding = createRoutingBinding({ decision, governor: rt.governor, scopeId });
      let r;
      try {
        r = await runInHarness({
        home: ctx.home,
        cwd: (w.cwd as string) ?? ctx.cwd,
        input: prompt,
        model: { provider: decision.providerId ?? decision.provider, modelId: decision.model },
        thinkingLevel: decision.thinking as never,
        models: ctx.models,
        instructions: typeof w.instructions === 'string' ? w.instructions : undefined,
        policy: { rules: typeof w.rules === 'string' ? w.rules : undefined },
        routing: binding,
        });
      } catch (e) {
        // The pre-claimed lease is released only when still undispatched:
        // the governor refuses to free a sent claim, so this cannot erase
        // a dispatched send, but it frees a lease that never left.
        releaseFirstLease(rt.governor, decision.firstRequestId);
        throw e;
      }
      // A non-throwing failed run (e.g. guarded-fetch denial before the
      // first send) also leaves an undispatched lease behind: release it;
      // a dispatched lease is a no-op for the same reason.
      releaseFirstLease(rt.governor, decision.firstRequestId);
      return {
        out: r.answer, usage: r.usage, harness_run: r.run_id,
        decision, policy_rev: decision.policyRev,
        ...(r.cost_estimated !== undefined ? { cost_estimated: r.cost_estimated } : {}),
        ...(r.cost_source ? { cost_source: r.cost_source } : {}),
      };
    }
    const tierName = (wTier as Tier | undefined) ?? (tier as Tier | undefined) ?? 'weak';
    const ref = resolveTier(ctx.profile, tierName);
    const r = await runInHarness({
      home: ctx.home,
      cwd: (w.cwd as string) ?? ctx.cwd,
      input: prompt,
      model: { provider: ref.provider, modelId: ref.model },
      models: ctx.models,
      instructions: typeof w.instructions === 'string' ? w.instructions : undefined,
      policy: { rules: typeof w.rules === 'string' ? w.rules : undefined },
    });
    return { out: r.answer, usage: r.usage, harness_run: r.run_id };
  },
});
