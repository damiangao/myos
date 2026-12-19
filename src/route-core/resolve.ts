/**
 * Pure route resolution (Card 1). Deterministic in its inputs: hosts inject
 * the clock, quota, health and availability snapshots, so two hosts with the
 * same inputs produce the same decision.
 */
import {
  THINKING_LEVELS, isProvenGuardedTransport,
  type AvailabilityValue, type CompiledPolicy, type Decision, type NoCandidateResult,
  type ResolveInput, type ResolveResult, type RouteReason,
} from './types.ts';
import { evaluateSchedule } from './schedule.ts';
import { DEEPSEEK_RULE_PACK } from './providers/deepseek.ts';

function toDate(v: Date | number | string): Date {
  return v instanceof Date ? v : new Date(v);
}

function toMs(v: number | string | Date | undefined): number | undefined {
  if (v === undefined) return undefined;
  return v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v);
}

function availabilityOf(value: AvailabilityValue | undefined): { available: boolean; reason?: string } {
  if (value === undefined) return { available: true };
  if (typeof value === 'boolean') return { available: value };
  if ('available' in value) return { available: !!value.available, reason: value.reason };
  return { available: !!(value as any).ok, reason: (value as any).reason };
}

/** Find a quota snapshot for an offer by limit name, offer name or account. */
export function quotaForOffer(policy: CompiledPolicy, offerName: string, input: ResolveInput) {
  const offer = policy.offers[offerName];
  const limits = input.quota?.limits;
  if (!limits || !offer) return undefined;
  const keys = [offer.limit, offerName, offer.account].filter(Boolean) as string[];
  for (const k of keys) if (limits[k]) return limits[k];
  return undefined;
}

function quotaExhaustedReason(policy: CompiledPolicy, offerName: string, input: ResolveInput, now: Date): string | undefined {
  const offer = policy.offers[offerName];
  if (!offer?.limit) return undefined;
  const snap = quotaForOffer(policy, offerName, input);
  if (!snap) return undefined;
  const quarantineUntil = toMs(snap.quarantineUntil);
  if (quarantineUntil !== undefined && now.getTime() < quarantineUntil) {
    return `quarantined until ${new Date(quarantineUntil).toISOString()}${snap.reason ? ` (${snap.reason})` : ''}`;
  }
  if (snap.exhausted) return snap.reason ?? 'quota exhausted';
  const limit = policy.limits[offer.limit];
  if (snap.rpmRemaining !== undefined && snap.rpmRemaining <= 0) return `rpm quota exhausted (${snap.rpmUsed ?? '?'}/${snap.rpmLimit ?? limit?.rpm ?? '?'})`;
  if (snap.dailyRemaining !== undefined && snap.dailyRemaining <= 0) return `daily quota exhausted (${snap.dailyUsed ?? '?'}/${snap.dailyLimit ?? limit?.daily ?? '?'})`;
  if (snap.rpmUsed !== undefined && snap.rpmLimit !== undefined && snap.rpmUsed >= snap.rpmLimit) return `rpm quota exhausted (${snap.rpmUsed}/${snap.rpmLimit})`;
  if (snap.dailyUsed !== undefined && snap.dailyLimit !== undefined && snap.dailyUsed >= snap.dailyLimit) return `daily quota exhausted (${snap.dailyUsed}/${snap.dailyLimit})`;
  return undefined;
}

function healthReason(offerName: string, input: ResolveInput, now: Date): string | undefined {
  const entry = input.health?.[offerName];
  if (!entry) return undefined;
  const until = toMs(entry.cooldownUntil);
  if (until !== undefined && now.getTime() < until) {
    return `health cooldown until ${new Date(until).toISOString()}${entry.reason ? ` (${entry.reason})` : ''}`;
  }
  if (entry.status === 'down' || entry.status === 'unavailable') return `health status ${entry.status}${entry.reason ? ` (${entry.reason})` : ''}`;
  return undefined;
}

function effectivePriceFactor(policy: CompiledPolicy, offerName: string, now: Date, warnings: string[]): number {
  const offer = policy.offers[offerName];
  if (!offer?.discounts?.length) return 1;
  // DeepSeek pack data is only trustworthy through its validUntil date:
  // past it, discounts are not assumed (full price + warning).
  if (offer.provider === 'deepseek' && DEEPSEEK_RULE_PACK.validUntil) {
    const todayUtc = now.toISOString().slice(0, 10);
    if (todayUtc > DEEPSEEK_RULE_PACK.validUntil) {
      warnings.push(`deepseek rule pack expired after ${DEEPSEEK_RULE_PACK.validUntil}; discount not assumed (full price)`);
      return 1;
    }
  }
  for (const d of offer.discounts) {
    const schedule = policy.schedules[d.when.schedule];
    if (!schedule) continue;
    const ev = evaluateSchedule(schedule, policy, now);
    warnings.push(...ev.warnings.map((w) => `${d.when.schedule}: ${w}`));
    if (ev.active) return d.factor;
  }
  return 1;
}

export function resolveRoute(policy: CompiledPolicy, routeName: string, input: ResolveInput): ResolveResult {
  const now = toDate(input.now);
  const warnings: string[] = [];
  const route = policy.routes[routeName];
  if (!route) {
    const reasons: RouteReason[] = [{ kind: 'skipped', code: 'unknown-route', message: `unknown route ${routeName}` }];
    return { status: 'no-candidate', code: 'no-available-candidate', route: routeName, policyRev: policy.policyRev, reasons, warnings, candidates: [] };
  }
  const reasons: RouteReason[] = [];
  const perCandidate: NoCandidateResult['candidates'] = [];

  const baseDecision = (offerName: string, candidateIndex: number, extraReasons: RouteReason[]): Decision => {
    const offer = policy.offers[offerName]!;
    const factor = effectivePriceFactor(policy, offerName, now, warnings);
    return {
      status: 'selected', route: routeName, offer: offerName,
      provider: offer.provider, account: offer.account, model: offer.model,
      thinking: input.pinned?.thinking ?? offer.thinking ?? 'off',
      ...(offer.price ? { price: { ...offer.price } } : {}),
      priceFactor: factor, policyRev: policy.policyRev, candidateIndex,
      ...(offer.limit ? { limit: offer.limit } : {}),
      ...(offer.transport ? { transport: offer.transport } : {}),
      reasons: [...reasons, ...extraReasons], warnings: [...warnings],
    };
  };

  // Pinned: an explicit host pin wins over schedule/quota/health, but the
  // offer must exist and the thinking level must be supported.
  if (input.pinned) {
    const offerName = input.pinned.offer;
    const offer = policy.offers[offerName];
    if (!offer) {
      reasons.push({ kind: 'skipped', offer: offerName, code: 'pinned-unknown-offer', message: `pinned offer ${offerName} is not in the policy` });
      return { status: 'no-candidate', code: 'no-available-candidate', route: routeName, policyRev: policy.policyRev, reasons, warnings, candidates: [{ offer: offerName, reasons: [...reasons] }] };
    }
    const thinking = input.pinned.thinking ?? offer.thinking ?? 'off';
    if (!THINKING_LEVELS.includes(thinking as any)) {
      reasons.push({ kind: 'skipped', offer: offerName, code: 'thinking', message: `pinned thinking ${thinking} is not supported` });
      return { status: 'no-candidate', code: 'no-available-candidate', route: routeName, policyRev: policy.policyRev, reasons, warnings, candidates: [{ offer: offerName, reasons: [...reasons] }] };
    }
    // A pin must name a member of this route: pinning outside the declared
    // candidate list would silently widen the spending boundary.
    const memberIndex = route.candidates.findIndex((c) => c.use === offerName);
    if (memberIndex < 0) {
      reasons.push({ kind: 'skipped', offer: offerName, code: 'pinned-not-in-route', message: `pinned offer ${offerName} is not a candidate of route ${routeName}` });
      return { status: 'no-candidate', code: 'no-available-candidate', route: routeName, policyRev: policy.policyRev, reasons, warnings, candidates: [{ offer: offerName, reasons: [...reasons] }] };
    }
    const avail = availabilityOf(input.availability?.[offerName] ?? input.availability?.[offer.account]);
    if (!avail.available) {
      reasons.push({ kind: 'skipped', offer: offerName, code: 'unavailable', message: avail.reason ?? 'pinned offer is unavailable' });
      return { status: 'no-candidate', code: 'no-available-candidate', route: routeName, policyRev: policy.policyRev, reasons, warnings, candidates: [{ offer: offerName, reasons: [...reasons] }] };
    }
    // Limited pins still need a proven guarded transport: a pin is not a
    // way to bypass per-request quota enforcement.
    if (offer.limit) {
      const guarded = input.guardedTransports?.[offerName];
      const transport = offer.transport;
      if (guarded === false || (transport !== undefined && !isProvenGuardedTransport(transport))) {
        reasons.push({ kind: 'skipped', offer: offerName, code: 'unproven-transport', message: `limited pinned offer ${offerName} uses unproven transport ${transport ?? 'unknown'}; guarded-fetch enforcement is not proven for it` });
        return { status: 'no-candidate', code: 'no-available-candidate', route: routeName, policyRev: policy.policyRev, reasons, warnings, candidates: [{ offer: offerName, reasons: [...reasons] }] };
      }
    }
    return baseDecision(offerName, memberIndex, [{ kind: 'pinned', offer: offerName, code: 'pinned', message: `pinned to ${offerName}` }]);
  }

  for (const [index, candidate] of route.candidates.entries()) {
    const offerName = candidate.use;
    const offer = policy.offers[offerName];
    const skip = (code: string, message: string): undefined => {
      const r: RouteReason = { kind: 'skipped', offer: offerName, code, message };
      reasons.push(r);
      perCandidate.push({ offer: offerName, reasons: [r] });
      return undefined;
    };
    if (!offer) { skip('unknown-offer', `unknown offer ${offerName}`); continue; }

    if (candidate.when?.schedule) {
      const schedule = policy.schedules[candidate.when.schedule];
      if (!schedule) { skip('unknown-schedule', `unknown schedule ${candidate.when.schedule}`); continue; }
      const ev = evaluateSchedule(schedule, policy, now);
      warnings.push(...ev.warnings.map((w) => `${candidate.when!.schedule}: ${w}`));
      if (!ev.active) { skip('schedule-inactive', `schedule ${candidate.when.schedule} is not active (peak period)`); continue; }
    }

    const avail = availabilityOf(input.availability?.[offerName] ?? input.availability?.[offer.account] ?? input.availability?.[`${offer.provider}/${offer.model}`]);
    if (!avail.available) { skip('unavailable', avail.reason ?? 'offer unavailable'); continue; }

    // Limited offers need a proven guarded transport when the host declares one.
    if (offer.limit) {
      const guarded = input.guardedTransports?.[offerName];
      const transport = offer.transport;
      if (guarded === false || (transport !== undefined && !isProvenGuardedTransport(transport))) {
        skip('unproven-transport', `limited offer ${offerName} uses unproven transport ${transport ?? 'unknown'}; guarded-fetch enforcement is not proven for it`);
        continue;
      }
    }

    const quotaReason = quotaExhaustedReason(policy, offerName, input, now);
    if (quotaReason) { skip('quota-exhausted', quotaReason); continue; }

    const health = healthReason(offerName, input, now);
    if (health) { skip('health-cooldown', health); continue; }

    // Thinking support: declared levels win, otherwise the global list.
    const thinking = offer.thinking ?? 'off';
    if (!THINKING_LEVELS.includes(thinking as any)) { skip('thinking', `thinking ${thinking} is not supported`); continue; }
    if (offer.thinkingLevels && !offer.thinkingLevels.includes(thinking)) { skip('thinking', `thinking ${thinking} is not in ${offerName} thinkingLevels`); continue; }

    reasons.push({ kind: 'selected', offer: offerName, code: 'selected', message: `selected ${offerName} (${offer.provider}/${offer.model})` });
    return baseDecision(offerName, index, []);
  }

  return { status: 'no-candidate', code: 'no-available-candidate', route: routeName, policyRev: policy.policyRev, reasons, warnings, candidates: perCandidate };
}
