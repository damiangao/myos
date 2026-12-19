/**
 * Read-only `/routes` rendering for the Pi extension.
 *
 * Pure formatting: it never sends a request and never changes routing state.
 * Output contains candidate order, skip reasons, cooldown remaining seconds,
 * the selected thinking level and the last actual dispatch. It never shows
 * credentials, prompts, response bodies, full secret headers, or any
 * fabricated remaining quota.
 */
import type { CompiledPolicy, RouteReason } from '../route-core/types.ts';
import { CooldownStore } from './cooldown.ts';
import { isFreeOffer, routeProviderId } from './policy-adapter.ts';
import type { DecisionRecord, PiRouteState } from './router.ts';

export interface DiagnosticsInput {
  policy: CompiledPolicy;
  routeName: string;
  currentModel: string | undefined;
  currentThinking: string | undefined;
  lastDecision?: DecisionRecord;
  branchState?: PiRouteState;
  cooldown: CooldownStore;
  now: Date;
  consent: boolean;
  limitNotes: string[];
  lastDispatch?: string;
}

/**
 * A cached decision may be shown only when it provably belongs to the
 * current branch: same offer, same physical model, same thinking, same
 * policy revision, same candidate position, and same failover origin.
 * Field equality is necessary but not sufficient on its own: without
 * branch state there is no attribution evidence, so nothing is shown
 * rather than another branch's explanation.
 */
export function decisionForBranch(lastDecision: DecisionRecord | undefined, branchState: PiRouteState | undefined): DecisionRecord | undefined {
  if (!lastDecision || !branchState) return undefined;
  if (lastDecision.offer !== branchState.offer) return undefined;
  if (lastDecision.model !== `${branchState.provider}/${branchState.modelId}`) return undefined;
  if (lastDecision.thinking !== branchState.thinking) return undefined;
  if (lastDecision.policyRev !== branchState.policyRev) return undefined;
  if (lastDecision.candidateIndex !== branchState.candidateIndex) return undefined;
  if ((lastDecision.failoverFrom ?? undefined) !== (branchState.failoverFrom ?? undefined)) return undefined;
  return lastDecision;
}

export interface PinnedDiagnosticsInput {
  currentModel: string | undefined;
  currentThinking: string | undefined;
  lastDispatch?: string;
}

/**
 * Read-only rendering for a pinned physical selection (routing off).
 * It never borrows a route decision: it shows only the current pinned
 * selection, its thinking level, and the last provable physical
 * dispatch (or an explicit none-yet note).
 */
export function renderPinnedDiagnostics(input: PinnedDiagnosticsInput): string {
  const lines: string[] = [];
  lines.push(`pinned: ${input.currentModel ?? '(none)'}${input.currentThinking ? ` thinking=${input.currentThinking}` : ''}`);
  lines.push(input.lastDispatch ? `last dispatch: ${input.lastDispatch}` : 'last dispatch: none yet');
  lines.push('note: a physical model is pinned; routing is off (select route/<name> in /model to enable routing)');
  return lines.join('\n');
}

function reasonLines(reasons: readonly RouteReason[]): string[] {
  return reasons.map((r) => {
    const label = r.kind === 'selected' ? 'selected' : r.kind === 'failover' ? 'failover' : r.kind === 'warning' ? 'warn' : r.kind === 'pinned' ? 'pinned' : 'skip';
    return `  ${label}: ${r.offer ? `${r.offer} ` : ''}${r.code}: ${r.message}`;
  });
}

export function renderDiagnostics(input: DiagnosticsInput): string {
  const { policy, routeName, now } = input;
  const route = policy.routes[routeName];
  const lines: string[] = [];
  lines.push(`route/${routeName} (policy ${policy.policyRev.slice(0, 12)})`);
  lines.push(
    `selection: ${input.currentModel ?? '(none)'}${input.currentThinking ? ` thinking=${input.currentThinking}` : ''}`,
  );
  if (input.lastDispatch) lines.push(`last dispatch: ${input.lastDispatch}`);
  if (input.branchState) {
    const s = input.branchState;
    lines.push(
      `branch: offer=${s.offer} model=${s.provider}/${s.modelId} thinking=${s.thinking} retried=${s.retried}` +
      (s.failoverFrom ? ` failoverFrom=${s.failoverFrom}` : ''),
    );
  }
  if (input.lastDecision) {
    const d = input.lastDecision;
    lines.push(`decision: offer=${d.offer} model=${d.model} thinking=${d.thinking}${d.direct ? ' (direct)' : ''}`);
    if (d.failoverFrom) {
      const targetIsFree = isFreeOffer(policy, d.offer);
      lines.push(`${targetIsFree ? 'free' : 'paid'} fallback: failed over from ${d.failoverFrom} after a rate-limit retry`);
    }
    lines.push(...reasonLines(d.reasons));
    for (const w of d.warnings) lines.push(`warn: ${w}`);
  }
  if (!route) {
    lines.push('route is not in the policy');
    return lines.join('\n');
  }
  lines.push('candidates (in order):');
  route.candidates.forEach((candidate, index) => {
    const offerName = candidate.use;
    const offer = policy.offers[offerName];
    const providerId = routeProviderId(policy, offerName) ?? offer?.provider ?? '?';
    const free = offerName && isFreeOffer(policy, offerName);
    const key = offer ? CooldownStore.keyOf(providerId, offer.model) : '';
    const remaining = key ? input.cooldown.remainingMs(key, now) : 0;
    const bits = [
      `${index + 1}. ${offerName} -> ${providerId}/${offer?.model ?? '?'}`,
      free ? (input.consent ? '[free: consent on]' : '[free: consent OFF]') : '',
      remaining > 0 ? `[cooldown ${Math.ceil(remaining / 1000)}s]` : '',
    ].filter(Boolean).join(' ');
    lines.push(bits);
    if (candidate.when?.schedule) lines.push(`  when: schedule ${candidate.when.schedule} (checked at each new user turn)`);
  });
  for (const note of input.limitNotes) lines.push(`note: ${note}`);
  const cooldowns = input.cooldown.entries(now);
  if (cooldowns.length) {
    lines.push('cooling now:');
    for (const c of cooldowns) lines.push(`  ${c.key}: ${Math.ceil(c.remainingMs / 1000)}s remaining`);
  }
  return lines.join('\n');
}
