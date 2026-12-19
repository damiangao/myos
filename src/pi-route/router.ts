/**
 * Per-request routing decisions for the standalone Pi extension.
 *
 * This module is host-neutral and dependency-injected (clock, registry,
 * cooldown, consent) so the four Pi request reasons behave identically in
 * unit tests and in the live extension. Fresh selection reuses route-core
 * `resolveRoute` for candidate order, schedules, availability, health and
 * thinking support; this module adds the Pi-specific rules: sticky
 * continuation, single 429 failover on real host retries, stateless direct
 * requests, and actual thinking precedence.
 */
import { STATUS_CODES } from 'node:http';
import { resolveRoute } from '../route-core/resolve.ts';
import type { CompiledPolicy, Decision, RouteReason } from '../route-core/types.ts';
import { CooldownStore } from './cooldown.ts';
import { buildAvailability, buildHealth, findOfferModel, isFreeOffer, isVirtualModelApi, routeProviderId } from './policy-adapter.ts';

/** Structural view of a Pi model (the real Model satisfies this). */
export interface PhysicalModel {
  provider: string;
  id: string;
  /** Host API id: virtual entries carry the virtual api and must never be dispatched. */
  api?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

/** Structural view of the registry surface the router needs. */
export interface RegistryView {
  find(provider: string, modelId: string): PhysicalModel | undefined;
  hasAuth(provider: string, modelId: string): boolean;
}

/** JSON-serializable branch state stored by Pi for one virtual model. */
export interface PiRouteState {
  version: 1;
  route: string;
  offer: string;
  candidateIndex: number;
  provider: string;
  modelId: string;
  thinking: string;
  policyRev: string;
  retried: boolean;
  failoverFrom?: string;
  explicitThinking: boolean;
}

export interface FailureMessage {
  stopReason?: string;
  errorMessage?: string;
  content?: readonly { type: string; text?: string }[];
  /** Physical provider/model that produced this message, when known. */
  provider?: string;
  model?: string;
  /** Host API id of the producing model, when known. */
  api?: string;
}

export interface DecideRequest {
  reason: 'user' | 'continuation' | 'retry' | 'direct';
  thinkingLevel: string;
  state?: PiRouteState;
  previous?: { model: PhysicalModel; thinkingLevel?: string };
  failed?: { model: PhysicalModel; thinkingLevel?: string; message: FailureMessage };
}

export interface DecideInput {
  policy: CompiledPolicy;
  routeName: string;
  now: Date;
  registry: RegistryView;
  cooldown: CooldownStore;
  consent: (routeName: string) => boolean;
  explicitThinking?: boolean;
  request: DecideRequest;
}

export interface DecisionRecord {
  route: string;
  offer: string;
  model: string;
  thinking: string;
  policyRev: string;
  candidateIndex: number;
  reasons: RouteReason[];
  warnings: string[];
  failoverFrom?: string;
  direct?: boolean;
  clampedThinking?: string;
}

export interface DecideOutcome {
  model: PhysicalModel;
  thinkingLevel: string;
  state?: PiRouteState;
  decision: DecisionRecord;
}

export class NoCandidateError extends Error {
  readonly route: string;
  readonly policyRev: string;
  readonly reasons: RouteReason[];
  readonly candidates: { offer: string; reasons: RouteReason[] }[];
  constructor(route: string, policyRev: string, reasons: RouteReason[], candidates: { offer: string; reasons: RouteReason[] }[]) {
    super(`no available candidate for route ${route}: ${reasons.map((r) => r.message).join('; ')}`);
    this.name = 'NoCandidateError';
    this.route = route;
    this.policyRev = policyRev;
    this.reasons = reasons;
    this.candidates = candidates;
  }
}

/** Validate unknown branch state data; anything unexpected yields undefined. */
export function readState(value: unknown): PiRouteState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const s = value as Record<string, unknown>;
  if (s.version !== 1) return undefined;
  if (typeof s.route !== 'string' || typeof s.offer !== 'string') return undefined;
  if (typeof s.candidateIndex !== 'number' || !Number.isInteger(s.candidateIndex)) return undefined;
  if (typeof s.provider !== 'string' || typeof s.modelId !== 'string' || typeof s.thinking !== 'string') return undefined;
  if (typeof s.policyRev !== 'string' || typeof s.retried !== 'boolean' || typeof s.explicitThinking !== 'boolean') return undefined;
  if (s.failoverFrom !== undefined && typeof s.failoverFrom !== 'string') return undefined;
  return {
    version: 1, route: s.route, offer: s.offer, candidateIndex: s.candidateIndex,
    provider: s.provider, modelId: s.modelId, thinking: s.thinking,
    policyRev: s.policyRev, retried: s.retried,
    ...(typeof s.failoverFrom === 'string' ? { failoverFrom: s.failoverFrom } : {}),
    explicitThinking: s.explicitThinking,
  };
}

export type FailureClass = 'rate-limit' | 'overflow' | 'aborted' | 'partial' | 'non-retryable-limit' | 'other';

const OVERFLOW_RE = /context (window|length)|context_length|length limit|max(imum)? (context|tokens?)|prompt too long|context overflow/i;
const NON_RETRYABLE_LIMIT_RE = /insufficient_quota|quota exceeded|out of budget|billing|available balance|freeusage|go usage|monthly usage limit reached/i;
// Explicit non-limit causes (auth, validation, region, usage/billing) must
// win over any stray digits in ids: they stay on the same model even when
// the same message happens to contain a 429-looking identifier.
const EXPLICIT_NON_RATE_RE = /unauthorized|forbidden|invalid|bad request|unsupported|region is not|not allowed|authentication|api key|quota|billing|balance|permission denied|validation failed/i;
// Only unambiguous rate-limit wording may move the router. Host-retryable
// overload/capacity/unavailable text is deliberately excluded: Pi may
// retry the same model, but the extension must not switch on it. A bare
// number is never enough: only an explicit status context or limit
// wording counts, so ids such as "(request id: 429)" cannot trigger it.
const RATE_LIMIT_STATUS_RE = /(?:^|\s)(?:status(?:\s*code)?|http(?:\s*status)?|response|error(?:\s*code)?|\bcode)\s*[:=\-]?\s*429\b|\bHTTP\s*\/\s*\d+(?:\.\d+)?(?:\s+|\s*[:\-]\s*)429\b/i;
// The separator between "rate" and "limit" is required: a bare compound
// header name such as x-ratelimit-remaining is a field name, not a
// failure cause, and must not classify an ordinary error as rate-limit.
const RATE_LIMIT_WORDING_RE = /rate[\s._\-]+limit|too many requests|resourceexhausted/i;
const EXPLICIT_STATUS_RE = /(?:status(?:\s*code)?|http(?:\s*status)?|response|error(?:\s*code)?|\bcode)\s*[:=\-]?\s*(\d{3})\b/gi;
const LEADING_STATUS_RE = /^\s*(\d{3})\b/;
// A status that starts a later segment ("upstream error 429; 503 ...",
// "... , 503 ...", "... | 503 ...", a newline, or a spaced dash) has no
// status/http/error/code prefix of its own. Segment-initial codes still
// count as explicit statuses, while a bare identifier number without a
// segment separator does not: the separator is what marks a new segment.
const SEGMENT_STATUS_RE = /(?:[;|,\n\r]|\s-\s|\s\u2014\s|\.\s+)\s*(\d{3})\b/g;
// A protocol status line ("HTTP/1.1 503 Service Unavailable",
// "HTTP/2 429") is a status context of its own: the version between
// HTTP and the code anchors the code as a status, whatever segment it
// stands in and whatever order it appears in relative to other codes.
// The labelled form above cannot see it because a version, not a
// separator, follows HTTP.
const PROTOCOL_STATUS_RE = /\bHTTP\s*\/\s*\d+(?:\.\d+)?(?:\s+|\s*[:\-]\s*)(\d{3})\b/gi;
// The same digits in a quantity context ("100 requests per minute",
// "100 per minute", "100/min", "100 req/min", "100 token/s",
// "100%") describe an amount, not a status, and a decimal
// continuation ("100.5") is part of a larger number. Quantity
// evidence is explicit only: a percent sign, a decimal
// continuation, a plural counting unit, or one unified complete
// rate expression. That rate expression is an optional explicit
// counting unit (singular, plural, or a common abbreviation such
// as req, in any case) joined by "per" or "/" (spacing around
// the joiner is optional) to an explicit time unit (full word,
// common abbreviation, or plural, in any case). Both words and
// the joiner come from closed lists, so an arbitrary word is
// never a counting or time unit. A bare singular "Request" is
// never quantity evidence on its own: it also starts standard
// phrases and non-standard descriptions ("408 Request timed
// out"), and letting it exclude a status would drop an explicit
// error code. A segment-initial or leading number in such a
// context is therefore not an explicit status. An identifier
// number ("request id: 429") is already excluded by the status
// contexts above: no separated segment starts with it and no
// status label introduces it.
const QUANTITY_UNIT_RE = /^(?:requests|reqs|calls|tokens|messages|attempts|users|seconds|minutes|hours|days|milliseconds|bytes|ms)\b/i;
const RATE_SUFFIX_RE = /^(?:\s+(?:requests?|reqs?|calls?|tokens?|messages?|attempts?|users?|seconds?|minutes?|hours?|days?|milliseconds?|ms|bytes?)(?:[\s\-]+per[\s\-]+|\s*\/\s*)(?:minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|weeks?|months?|s)\b|\s*\/\s*(?:minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|weeks?|months?|s)\b|\s+per[\s\-]+(?:minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|weeks?|months?|s)\b)/i;

/** Whether the immediate local suffix after a bare number puts it in a quantity context. */
function isQuantityContext(afterCode: string): boolean {
  if (afterCode.startsWith('%') || /^\.\d/.test(afterCode)) return true;
  return QUANTITY_UNIT_RE.test(afterCode.trimStart()) || RATE_SUFFIX_RE.test(afterCode);
}

// Every standard HTTP reason phrase ("Request Timeout" for 408,
// "Service Unavailable" for 503) is an explicit status context of its
// own, matched in the original text of its own segment only. It
// must win over the quantity heuristic above: "408 Request
// Timeout" is a status even though "Request" resembles the
// counting unit "requests", while "100 requests per minute"
// stays an amount because "requests per minute" is not the
// "Continue" phrase of code 100. The full STATUS_CODES table is
// consulted so every standard code/phrase pair behaves the same
// way, not just the code that exposed the collision.
// Non-standard phrases ("503 Service temporarily unavailable")
// are still handled by the protocol, labelled, and segment
// contexts themselves, so this table only adds the
// standard-phrase priority and never replaces them.
const STANDARD_REASON_PHRASES = new Map<number, string>(
  Object.entries(STATUS_CODES).map(([code, phrase]) => [Number(code), phrase as string]),
);

/**
 * Anchored phrase pattern for one standard reason phrase. Letter
 * case and each inter-word separator may vary as horizontal
 * whitespace or a hyphen ("Request-Timeout" still matches
 * "Request Timeout"), while the phrase's own punctuation is kept
 * ("I'm a Teapot", "Non-Authoritative Information"). The match
 * is anchored at the code in the original text, and inter-word
 * separators allow only whitespace or a hyphen, so a phrase can
 * never span a percent sign, other punctuation, or a segment
 * separator: "100%; continue" must not match "Continue".
 */
const STANDARD_REASON_PATTERNS = new Map<number, RegExp>();
for (const [code, phrase] of STANDARD_REASON_PHRASES) {
  if (typeof phrase !== 'string' || !phrase) continue;
  const body = phrase
    .split(' ')
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('(?:[ \\t]+|[ \\t]*-[ \\t]*)');
  STANDARD_REASON_PATTERNS.set(code, new RegExp(`^\\s*${body}(?![A-Za-z0-9])`, 'i'));
}

// A code's phrase match is confined to its own segment: it ends
// at the same separators the segment-status scan recognises, at
// a percent sign, or at a comma, the punctuation no standard
// phrase contains. Truncating there, together with the anchored
// patterns above, keeps text after such a boundary from ever
// completing a phrase.
const SEGMENT_END_RE = /[;|,%\n\r]|\s-\s|\s\u2014\s|\.\s+/;

/** The original text of the segment a code stands in, up to its end. */
function currentSegment(afterCode: string): string {
  const end = afterCode.search(SEGMENT_END_RE);
  return end === -1 ? afterCode : afterCode.slice(0, end);
}

/** Whether the text after a code starts with that code's standard reason phrase, in code's own segment. */
function hasStandardReasonPhrase(afterCode: string, code: number): boolean {
  return STANDARD_REASON_PATTERNS.get(code)?.test(currentSegment(afterCode)) ?? false;
}

/**
 * Whether a segment-initial or leading code counts as an explicit
 * status. Both positions share this one judgement on the
 * original text: a standard reason phrase in the code's own
 * segment is a status context of its own and wins over a
 * quantity suffix; otherwise a quantity suffix (percent,
 * decimal, explicit counting unit, complete rate) means the
 * code states an amount, not a status.
 */
function segmentCountsAsStatus(afterCode: string, code: number): boolean {
  if (hasStandardReasonPhrase(afterCode, code)) return true;
  return !isQuantityContext(afterCode);
}

/** HTTP status codes stated explicitly in the error text, if any. */
function explicitStatusCodes(errorMessage: string): number[] {
  const codes: number[] = [];
  for (const match of errorMessage.matchAll(EXPLICIT_STATUS_RE)) codes.push(Number(match[1]));
  for (const match of errorMessage.matchAll(PROTOCOL_STATUS_RE)) codes.push(Number(match[1]));
  for (const match of errorMessage.matchAll(SEGMENT_STATUS_RE)) {
    const code = Number(match[1]);
    const afterCode = errorMessage.slice((match.index ?? 0) + match[0].length);
    // A segment-initial code counts only in a status context: a
    // quantity suffix means the segment states an amount, not a
    // status, while a standard reason phrase in the segment is a
    // status context of its own.
    if (segmentCountsAsStatus(afterCode, code)) codes.push(code);
  }
  const leading = LEADING_STATUS_RE.exec(errorMessage);
  if (leading) {
    const code = Number(leading[1]);
    const afterCode = errorMessage.slice(leading[0].length);
    if (segmentCountsAsStatus(afterCode, code)) codes.push(code);
  }
  return codes;
}

function hasAcceptedOutput(message: FailureMessage): boolean {
  return (message.content ?? []).some(
    (b) => (b.type === 'text' && !!b.text?.trim()) || b.type === 'thinking' || b.type === 'toolCall',
  );
}

/**
 * Classify a failed assistant message for retry routing. Only an unambiguous
 * rate-limit signal may move the router; Pi host retryability is the outer
 * gate, this classification is ours.
 */
/**
 * How long a provider `Retry-After` header may be attributed to the next
 * finished assistant message. The host emits the response hook before the
 * stream is consumed, so a fresh pending header belongs to the message
 * that follows it; older ones are dropped rather than guessed.
 */
export const PENDING_RETRY_AFTER_TTL_MS = 30_000;

export interface PendingProviderResponse {
  status: number;
  retryAfterMs?: number;
  /** Epoch milliseconds when the provider response was observed. */
  atMs: number;
}

/** Retry-After from a pending 429 response, if it is still fresh. */
export function retryAfterMsForMessage(pending: PendingProviderResponse | undefined, nowMs: number): number | undefined {
  if (!pending || pending.status !== 429) return undefined;
  if (pending.retryAfterMs === undefined) return undefined;
  const age = nowMs - pending.atMs;
  if (age < 0 || age > PENDING_RETRY_AFTER_TTL_MS) return undefined;
  return pending.retryAfterMs;
}

/**
 * Record a cooldown for one finished assistant message when it is a
 * verifiably attributed rate-limit failure. This observation is separate
 * from retry routing: it runs whether or not the host retries, so later
 * fresh turns avoid the cooled model even when this chain never retries.
 * Messages without a physical identity (or from the virtual catalog) are
 * never attributed, and non-rate-limit classes never cool anything.
 */
export function observeAssistantMessageForCooldown(
  cooldown: CooldownStore,
  message: FailureMessage,
  retryAfterMs: number | undefined,
  now: Date | number,
): string | undefined {
  if (!message.provider || !message.model || message.provider === 'route' || isVirtualModelApi(message.api)) return undefined;
  if (classifyFailure(message) !== 'rate-limit') return undefined;
  const key = CooldownStore.keyOf(message.provider, message.model);
  // Idempotent per failure: a duplicate finished-message notification for
  // the same failure must not re-record (with its possibly absent header
  // inflating to the default). The marker survives window expiry and is
  // cleared only by a real re-dispatch or a success, so a genuinely new
  // failure after re-dispatch can still be observed.
  if (cooldown.hasObserved(key)) return key;
  cooldown.record(key, now, retryAfterMs);
  // Remember this exact failure as observed, independently of whether
  // its (possibly short) window is still open when the host retry lands.
  cooldown.markObserved(key);
  return key;
}

export function classifyFailure(message: FailureMessage): FailureClass {
  const errorMessage = message.errorMessage ?? '';
  if (message.stopReason === 'aborted') return 'aborted';
  if (OVERFLOW_RE.test(errorMessage)) return 'overflow';
  if (hasAcceptedOutput(message)) return 'partial';
  if (NON_RETRYABLE_LIMIT_RE.test(errorMessage)) return 'non-retryable-limit';
  if (EXPLICIT_NON_RATE_RE.test(errorMessage)) return 'other';
  // An explicit non-429 status wins over stray limit wording, header
  // field names, or a 429-looking fragment in the same text (e.g.
  // "503 ...; x-ratelimit-remaining", "503 ...; upstream error 429",
  // a protocol line "HTTP/1.1 503 ...; upstream error 429", or a
  // standard reason phrase "408 Request Timeout; upstream error
  // 429", in either order). A quantity or identifier number is not a
  // status and never wins this way ("429 ...; 100 requests per
  // minute").
  const statuses = explicitStatusCodes(errorMessage);
  if (statuses.some((code) => code !== 429)) return 'other';
  if (RATE_LIMIT_STATUS_RE.test(errorMessage) || RATE_LIMIT_WORDING_RE.test(errorMessage)) return 'rate-limit';
  return 'other';
}

const ALL_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Levels the Pi host considers supported for this physical model. */
export function supportedThinkingLevels(model: PhysicalModel): string[] {
  if (model.reasoning === false) return ['off'];
  return ALL_THINKING.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}

/**
 * Clamp a desired thinking level the same way the Pi host does
 * (`clampThinkingLevel` in `@earendil-works/pi-ai`): keep supported levels,
 * otherwise walk up the level list and then down to the nearest supported
 * one. The state recorded here therefore matches the dispatched level.
 */
export function clampThinking(model: PhysicalModel, desired: string, _offerDefault: string): { level: string; clamped: boolean } {
  const available = supportedThinkingLevels(model);
  if (available.includes(desired)) return { level: desired, clamped: false };
  const idx = ALL_THINKING.indexOf(desired);
  if (idx === -1) return { level: available[0] ?? 'off', clamped: true };
  for (let i = idx; i < ALL_THINKING.length; i++) {
    if (available.includes(ALL_THINKING[i])) return { level: ALL_THINKING[i], clamped: true };
  }
  for (let i = idx - 1; i >= 0; i--) {
    if (available.includes(ALL_THINKING[i])) return { level: ALL_THINKING[i], clamped: true };
  }
  return { level: available[0] ?? 'off', clamped: true };
}

export function decideRoute(input: DecideInput): DecideOutcome {
  const { policy, routeName, now, registry, cooldown, consent } = input;
  const request = input.request;
  const route = policy.routes[routeName];
  if (!route) {
    const reasons: RouteReason[] = [{ kind: 'skipped', code: 'unknown-route', message: `unknown route ${routeName}` }];
    throw new NoCandidateError(routeName, policy.policyRev, reasons, []);
  }
  const availability = buildAvailability(policy, routeName, registry, consent);
  const health = buildHealth(policy, cooldown, now);
  const explicitThinking = input.explicitThinking ?? false;

  // The decision record must name the actual physical registry identity
  // (the same provider/model the branch state stores), not the logical
  // offer provider route-core reports: with a provider alias the two
  // differ, and diagnostics would otherwise drop the explanation as
  // belonging to another branch.
  const record = (
    decision: Decision,
    candidateIndex: number,
    thinking: string,
    extra: Partial<DecisionRecord> = {},
    physical?: PhysicalModel,
  ): DecisionRecord => ({
    route: routeName,
    offer: decision.offer,
    model: physical ? `${physical.provider}/${physical.id}` : `${decision.provider}/${decision.model}`,
    thinking,
    policyRev: decision.policyRev,
    candidateIndex,
    reasons: decision.reasons,
    warnings: decision.warnings,
    ...extra,
  });

  /** Fresh resolveRoute selection, optionally starting after a candidate index. */
  const resolveFresh = (fromIndex = 0): { decision: Decision; candidateIndex: number } => {
    const sliced: CompiledPolicy = fromIndex > 0
      ? { ...policy, routes: { ...policy.routes, [routeName]: { candidates: route.candidates.slice(fromIndex) } } }
      : policy;
    const result = resolveRoute(sliced, routeName, { now, availability, health });
    if (result.status === 'no-candidate') {
      throw new NoCandidateError(routeName, policy.policyRev, result.reasons, result.candidates);
    }
    return { decision: result, candidateIndex: result.candidateIndex + fromIndex };
  };

  const pickThinking = (model: PhysicalModel, offerDefault: string) => {
    const desired = explicitThinking ? request.thinkingLevel : offerDefault;
    const clamped = clampThinking(model, desired, offerDefault);
    return clamped;
  };

  const modelForDecision = (decision: Decision): PhysicalModel => {
    const found = findOfferModel(policy, decision.offer, registry);
    if (!found) {
      throw new NoCandidateError(routeName, policy.policyRev, [
        { kind: 'skipped', offer: decision.offer, code: 'unavailable', message: `physical model for offer ${decision.offer} is unavailable` },
      ], [{ offer: decision.offer, reasons: [{ kind: 'skipped', offer: decision.offer, code: 'unavailable', message: `physical model for offer ${decision.offer} is unavailable` }] }]);
    }
    return found;
  };

  const stateFor = (decision: Decision, candidateIndex: number, model: PhysicalModel, thinking: string, extra: Partial<PiRouteState> = {}): PiRouteState => ({
    version: 1,
    route: routeName,
    offer: decision.offer,
    candidateIndex,
    provider: model.provider,
    modelId: model.id,
    thinking,
    policyRev: policy.policyRev,
    retried: false,
    explicitThinking,
    ...extra,
  });

  const reject = (message: string): never => {
    throw new NoCandidateError(routeName, policy.policyRev, [{ kind: 'skipped', code: 'invalid-state', message }], []);
  };

  switch (request.reason) {
    case 'user': {
      const { decision, candidateIndex } = resolveFresh();
      const model = modelForDecision(decision);
      cooldown.clearObserved(CooldownStore.keyOf(model.provider, model.id));
      const thinking = pickThinking(model, decision.thinking);
      return {
        model,
        thinkingLevel: thinking.level,
        state: stateFor(decision, candidateIndex, model, thinking.level),
        decision: record(decision, candidateIndex, thinking.level, thinking.clamped ? { clampedThinking: thinking.level } : {}, model),
      };
    }

    case 'continuation': {
      if (request.previous && isVirtualModelApi(request.previous.model.api)) {
        reject('continuation previous model is a virtual model and cannot be dispatched');
      }
      const ref = request.state && request.state.route === routeName ? request.state : undefined;
      // Every path assigns all five or rejects; defaults keep definite-assignment happy.
      let offerName = '';
      let providerId = '';
      let modelId = '';
      let candidateIndex = -1;
      let thinkingSeed = 'off';
      let baseState: PiRouteState | undefined;
      if (ref) {
        offerName = ref.offer;
        providerId = ref.provider;
        modelId = ref.modelId;
        // The physical message already dispatched is authoritative: a stale
        // branch record must not resurrect a level the host clamped away.
        // Only trust it when it names the same physical model as the state.
        thinkingSeed = request.previous && request.previous.model.provider === ref.provider && request.previous.model.id === ref.modelId && request.previous.thinkingLevel !== undefined
          ? request.previous.thinkingLevel
          : ref.thinking;
        baseState = ref;
        candidateIndex = route.candidates.findIndex((c) => c.use === offerName);
        const offer = policy.offers[offerName];
        const expectedProvider = routeProviderId(policy, offerName);
        if (candidateIndex < 0 || !offer || expectedProvider !== providerId || offer.model !== modelId) {
          reject('continuation candidate identity is no longer a declared member of this route');
        }
      } else if (request.previous) {
        // Branch state missing but a response exists: re-derive the candidate
        // from previous and rebuild branch state instead of switching.
        candidateIndex = route.candidates.findIndex((c) => {
          const o = policy.offers[c.use];
          return o && o.model === request.previous!.model.id && routeProviderId(policy, c.use) === request.previous!.model.provider;
        });
        if (candidateIndex < 0) reject('continuation previous model is not a declared candidate of this route');
        offerName = route.candidates[candidateIndex].use;
        providerId = request.previous.model.provider;
        modelId = request.previous.model.id;
        thinkingSeed = request.previous.thinkingLevel ?? 'off';
      } else {
        reject('continuation without branch routing state or previous response; refusing to guess');
      }
      const offer = policy.offers[offerName];
      if (isFreeOffer(policy, offerName) && !consent(routeName)) {
        reject(`free-consent-required: consent for free candidate ${offerName} was revoked`);
      }
      const model = registry.find(providerId, modelId);
      if (!model) reject(`physical model ${providerId}/${modelId} left the Pi catalog`);
      if (isVirtualModelApi(model!.api)) reject(`model ${providerId}/${modelId} is a virtual model and cannot be dispatched`);
      if (!registry.hasAuth(providerId, modelId)) reject(`usable credentials not configured for ${providerId}/${modelId}`);
      cooldown.clearObserved(CooldownStore.keyOf(providerId, modelId));
      const thinking = clampThinking(model!, thinkingSeed, offer!.thinking ?? 'off');
      const state: PiRouteState = baseState
        ? { ...baseState, policyRev: policy.policyRev, thinking: thinking.level }
        : {
            version: 1 as const, route: routeName, offer: offerName, candidateIndex, provider: providerId,
            modelId, thinking: thinking.level, policyRev: policy.policyRev, retried: false, explicitThinking,
          };
      // A continuation after a failover keeps the failover explanation:
      // /routes must still be able to say why this turn is on a fallback.
      const failoverFrom = baseState?.failoverFrom;
      return {
        model: model!,
        thinkingLevel: thinking.level,
        state,
        decision: record(
          {
            status: 'selected', route: routeName, offer: offerName, provider: providerId, account: offer!.account,
            model: modelId, thinking: thinking.level, priceFactor: 1, policyRev: policy.policyRev,
            candidateIndex,
            reasons: failoverFrom
              ? [
                  { kind: 'selected' as const, offer: offerName, code: 'continuation', message: `continuation stays on ${offerName}` },
                  { kind: 'failover' as const, offer: offerName, code: 'failover-kept', message: `this turn failed over from ${failoverFrom} after a rate-limit retry` },
                ]
              : [{ kind: 'selected', offer: offerName, code: 'continuation', message: `continuation stays on ${offerName}` }],
            warnings: [],
          },
          candidateIndex,
          thinking.level,
          failoverFrom ? { failoverFrom } : {},
        ),
      };
    }

    case 'retry': {
      const failed = request.failed;
      if (!failed) {
        reject('retry without a failed request record; refusing to guess a fallback model');
      }
      const st = request.state && request.state.route === routeName ? request.state : undefined;
      if (!st) {
        reject('retry without branch routing state; refusing to guess a fallback model');
      }
      const state = st!;
      if (isVirtualModelApi(failed!.model.api)) {
        reject('retry failed model is a virtual model and cannot be dispatched or cooled');
      }
      // The failed message carries its own API identity too: a virtual
      // message must be rejected before classification, cooling, or any
      // re-dispatch, even when the failed model record is physical.
      if (isVirtualModelApi(failed!.message.api)) {
        reject('retry failed message is a virtual model and cannot be dispatched or cooled');
      }
      const failedKey = CooldownStore.keyOf(failed!.model.provider, failed!.model.id);
      const stateKey = CooldownStore.keyOf(state.provider, state.modelId);
      // Identity first, before any cooldown or switch decision: the failed
      // record must name the model the current branch dispatched, and that
      // model must still be a declared candidate at the recorded position.
      if (failedKey !== stateKey) {
        reject(`retry failed model ${failedKey} does not match branch dispatch ${stateKey}; refusing to guess a fallback model`);
      }
      const stateCandidate = route.candidates[state.candidateIndex];
      if (!stateCandidate || stateCandidate.use !== state.offer) {
        reject('retry branch candidate identity no longer matches this route');
      }
      const stateOffer = policy.offers[state.offer];
      if (!stateOffer || stateOffer.model !== state.modelId || routeProviderId(policy, state.offer) !== state.provider) {
        reject('retry branch candidate is no longer a declared member of this route');
      }
      if (state.retried) {
        reject('this request chain already fell over once; refusing a second failover or a re-dispatch of an earlier model');
      }
      const stay = (note: string): DecideOutcome => ({
        model: failed!.model,
        thinkingLevel: failed!.thinkingLevel ?? state.thinking,
        state,
        decision: {
          route: routeName,
          offer: state.offer,
          model: failedKey,
          thinking: failed!.thinkingLevel ?? state.thinking,
          policyRev: policy.policyRev,
          candidateIndex: state.candidateIndex,
          reasons: [{ kind: 'warning', offer: state.offer, code: 'retry-kept', message: note }],
          warnings: [],
        },
      });
      const cls = classifyFailure(failed!.message);
      if (cls !== 'rate-limit') {
        // Re-dispatching the failed model is a real dispatch: it needs the
        // same consent, catalog and credential checks as any other path.
        if (isFreeOffer(policy, state.offer) && !consent(routeName)) {
          reject(`free-consent-required: consent for free candidate ${state.offer} was revoked; refusing to re-dispatch it`);
        }
        const stayModel = registry.find(state.provider, state.modelId);
        if (!stayModel) {
          reject(`physical model ${state.provider}/${state.modelId} left the Pi catalog`);
        }
        if (isVirtualModelApi(stayModel!.api)) {
          reject(`model ${state.provider}/${state.modelId} is a virtual model and cannot be dispatched`);
        }
        if (!registry.hasAuth(state.provider, state.modelId)) {
          reject(`usable credentials not configured for ${state.provider}/${state.modelId}`);
        }
        // Same-model re-dispatch is a real dispatch: clear the observation
        // so a later new failure of this model can be observed again.
        cooldown.clearObserved(failedKey);
        return stay(`retry classified as ${cls}; router keeps the failed model and does not switch`);
      }
      // The finished-message observer normally already observed this
      // exact failure (with its Retry-After duration when known). Record
      // a backstop only when it did not observe it. The check is the
      // observation marker, not whether the window is still open: the
      // host may wait longer than a short Retry-After window before
      // retrying, and re-recording then would inflate it to the default.
      if (!cooldown.hasObserved(failedKey)) {
        cooldown.record(failedKey, now);
        cooldown.markObserved(failedKey);
      }
      const fromIndex = state.candidateIndex + 1;
      if (fromIndex >= route.candidates.length) {
        reject('rate-limited and no later candidate remains; refusing to call an undeclared model');
      }
      const { decision, candidateIndex } = resolveFresh(fromIndex);
      const model = modelForDecision(decision);
      cooldown.clearObserved(CooldownStore.keyOf(model.provider, model.id));
      // A failover target applies the stored explicit-thinking preference
      // from the branch, not the session-level flag alone.
      const effectiveExplicit = state.explicitThinking;
      const desired = effectiveExplicit ? request.thinkingLevel : decision.thinking;
      const preserved = clampThinking(model, desired, decision.thinking);
      return {
        model,
        thinkingLevel: preserved.level,
        state: stateFor(decision, candidateIndex, model, preserved.level, { retried: true, failoverFrom: failedKey, explicitThinking: effectiveExplicit }),
        decision: record(decision, candidateIndex, preserved.level, {
          failoverFrom: failedKey,
          ...(preserved.clamped ? { clampedThinking: preserved.level } : {}),
        }, model),
      };
    }

    case 'direct': {
      const prev = request.previous;
      if (prev) {
        const prevIndex = route.candidates.findIndex((c) => {
          const o = policy.offers[c.use];
          return o && o.model === prev.model.id && routeProviderId(policy, c.use) === prev.model.provider;
        });
        const prevOffer = prevIndex >= 0 ? policy.offers[route.candidates[prevIndex].use] : undefined;
        const found = prevOffer ? registry.find(prev.model.provider, prev.model.id) : undefined;
        const admissible =
          prevIndex >= 0 && !!found && !isVirtualModelApi(prev.model.api) && !isVirtualModelApi(found!.api) && registry.hasAuth(prev.model.provider, prev.model.id) &&
          (!isFreeOffer(policy, route.candidates[prevIndex].use) || consent(routeName)) &&
          !cooldown.isCooling(CooldownStore.keyOf(prev.model.provider, prev.model.id), now);
        if (admissible && found) {
          cooldown.clearObserved(CooldownStore.keyOf(found.provider, found.id));
          const thinking = clampThinking(found, prev.thinkingLevel ?? prevOffer!.thinking ?? 'off', prevOffer!.thinking ?? 'off');
          return {
            model: found,
            thinkingLevel: thinking.level,
            state: undefined,
            decision: {
              route: routeName, offer: route.candidates[prevIndex].use,
              model: `${found.provider}/${found.id}`, thinking: thinking.level,
              policyRev: policy.policyRev, candidateIndex: prevIndex,
              reasons: [{ kind: 'selected', offer: route.candidates[prevIndex].use, code: 'direct-previous', message: `direct reuses previous physical model ${found.provider}/${found.id}` }],
              warnings: [], direct: true, ...(thinking.clamped ? { clampedThinking: thinking.level } : {}),
            },
          };
        }
      }
      const { decision, candidateIndex } = resolveFresh();
      const model = modelForDecision(decision);
      cooldown.clearObserved(CooldownStore.keyOf(model.provider, model.id));
      const thinking = pickThinking(model, decision.thinking);
      return {
        model,
        thinkingLevel: thinking.level,
        state: undefined,
        decision: record(decision, candidateIndex, thinking.level, { direct: true, ...(thinking.clamped ? { clampedThinking: thinking.level } : {}) }, model),
      };
    }
  }
}
