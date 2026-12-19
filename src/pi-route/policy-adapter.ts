/**
 * Pi-side policy adapter: loads the shared route-core policy and maps it to
 * Pi-facing availability/health snapshots.
 *
 * Imports come from individual route-core modules on purpose: the aggregate
 * `route-core/index.ts` also re-exports the SQLite governor, and the Pi
 * extension must not pull that (or any account-quota machinery) into a
 * standalone Pi process.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePolicy } from '../route-core/policy.ts';
import type { AvailabilitySnapshot, CompiledPolicy, HealthSnapshot } from '../route-core/types.ts';
import { CooldownStore } from './cooldown.ts';
import type { PhysicalModel, RegistryView } from './router.ts';

export const POLICY_ENV = 'PI_ROUTE_POLICY';

/** Host API id for virtual catalog entries (pi-coding-agent@1.9.0 virtual-models). */
export const VIRTUAL_MODEL_API = 'pi-virtual';

/**
 * Whether an API id names a virtual model. The host helper is not part of
 * the public entry exports, so this is the single local equivalent;
 * it matches the host check calibrated against the installed 1.9.0 host
 * (virtual models may share a provider with physical models).
 */
export function isVirtualModelApi(api: string | undefined): boolean {
  return api === VIRTUAL_MODEL_API;
}

/** Policy path: explicit environment override, else `<agentDir>/model-routing/policy.yaml`. */
export function policyPathFor(agentDir: string, env: Record<string, string | undefined> = process.env): string {
  return env[POLICY_ENV] ?? join(agentDir, 'model-routing', 'policy.yaml');
}

export function loadPolicy(path: string): CompiledPolicy {
  return parsePolicy(readFileSync(path, 'utf8'));
}

/** Pi provider registration id for an offer (account alias wins over provider). */
export function routeProviderId(policy: CompiledPolicy, offerName: string): string | undefined {
  const offer = policy.offers[offerName];
  if (!offer) return undefined;
  const account = policy.accounts[offer.account];
  return account?.providerId ?? account?.provider ?? offer.account;
}

/**
 * Whether an offer is a free-tier candidate: model id ends with `:free` or
 * both price legs are 0. Free candidates require explicit user consent.
 */
export function isFreeOffer(policy: CompiledPolicy, offerName: string): boolean {
  const offer = policy.offers[offerName];
  if (!offer) return false;
  if (offer.model.endsWith(':free')) return true;
  return offer.price !== undefined && (offer.price.input ?? 0) === 0 && (offer.price.output ?? 0) === 0;
}

/**
 * Per-offer availability for resolveRoute: catalog presence, usable
 * credentials, and the consent gate for free candidates. Missing offers are
 * left undefined so resolveRoute reports them verbatim.
 */
export function buildAvailability(
  policy: CompiledPolicy,
  routeName: string,
  registry: RegistryView,
  consent: (routeName: string) => boolean,
): AvailabilitySnapshot {
  const availability: AvailabilitySnapshot = {};
  const route = policy.routes[routeName];
  if (!route) return availability;
  for (const candidate of route.candidates) {
    const offerName = candidate.use;
    const offer = policy.offers[offerName];
    if (!offer) continue;
    const providerId = routeProviderId(policy, offerName) ?? offer.provider;
    // A virtual route/* target is never a physical dispatch: recursion
    // through another virtual model is reported instead of dispatched.
    if (providerId === 'route') {
      availability[offerName] = { available: false, reason: `candidate ${offerName} targets the virtual route catalog and is not a physical model` };
      continue;
    }
    if (isFreeOffer(policy, offerName) && !consent(routeName)) {
      availability[offerName] = {
        available: false,
        reason: `free-consent-required: no explicit user consent for free candidate ${offerName} in route ${routeName}`,
      };
      continue;
    }
    const model = registry.find(providerId, offer.model);
    if (!model) {
      availability[offerName] = { available: false, reason: `physical model ${providerId}/${offer.model} is not in the Pi catalog` };
      continue;
    }
    // Any virtual model (not just the route catalog) is never a dispatch
    // target: the host rejects virtual dispatch, so skip it by API id.
    if (isVirtualModelApi(model.api)) {
      availability[offerName] = { available: false, reason: `candidate ${offerName} is a virtual model (api ${VIRTUAL_MODEL_API}) and is not a physical model` };
      continue;
    }
    if (!registry.hasAuth(providerId, offer.model)) {
      availability[offerName] = { available: false, reason: `usable credentials not configured for ${providerId}/${offer.model}` };
      continue;
    }
    availability[offerName] = true;
  }
  return availability;
}

/** Local rate-limit cooldowns seen as per-offer health for resolveRoute. */
export function buildHealth(policy: CompiledPolicy, cooldown: CooldownStore, now: Date): HealthSnapshot {
  const health: HealthSnapshot = {};
  const nowMs = now.getTime();
  for (const route of Object.values(policy.routes)) {
    for (const candidate of route.candidates) {
      const offerName = candidate.use;
      const providerId = routeProviderId(policy, offerName);
      if (!providerId) continue;
      const offer = policy.offers[offerName];
      if (!offer) continue;
      const key = CooldownStore.keyOf(providerId, offer.model);
      const remainingMs = cooldown.remainingMs(key, nowMs);
      if (remainingMs > 0) {
        // One abnormal deadline must never break health for other routes:
        // skip entries whose deadline Date cannot represent.
        const deadline = new Date(nowMs + remainingMs);
        if (Number.isNaN(deadline.getTime())) continue;
        health[offerName] = {
          cooldownUntil: deadline.toISOString(),
          status: 'cooldown',
          reason: 'rate-limit cooldown',
        };
      }
    }
  }
  return health;
}

/**
 * Diagnostics for legacy quota semantics the Pi extension does not enforce:
 * offers carrying a `limit` name get one line each. Nothing here creates a
 * guarded transport or a fake remaining quota anywhere.
 */
export function limitDiagnostics(policy: CompiledPolicy, routeName: string): string[] {
  const route = policy.routes[routeName];
  if (!route) return [];
  const out: string[] = [];
  for (const candidate of route.candidates) {
    const offer = policy.offers[candidate.use];
    if (offer?.limit) {
      out.push(
        `offer ${candidate.use} declares limit ${offer.limit}; the Pi extension has no quota ledger, ` +
        'so rpm/daily accounting is not enforced in Pi (remove limits from the Pi policy)',
      );
    }
  }
  return out;
}

/** Physical model for an offer through the registry, when admissible. */
export function findOfferModel(policy: CompiledPolicy, offerName: string, registry: RegistryView): PhysicalModel | undefined {
  const offer = policy.offers[offerName];
  if (!offer) return undefined;
  const providerId = routeProviderId(policy, offerName) ?? offer.provider;
  if (providerId === 'route') return undefined;
  const found = registry.find(providerId, offer.model);
  if (found && (found.provider === 'route' || isVirtualModelApi(found.api))) return undefined;
  return found;
}
