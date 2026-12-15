/**
 * Explicit regional-rejection signals for provider failures.
 *
 * One spelling for the pattern so the failure sanitizer and the
 * generation hook agree: only these wordings count as a region
 * rejection. A plain 403 (e.g. permission denied) never matches.
 * Detection may read a provider's metadata text, but the text
 * itself is never copied into user-facing output.
 */
export const REGION_SIGNAL = /region[_ -](unavailable|restricted|unsupported|blocked)|out of region|not (available|supported) in (your|this) region|unsupported[_ -](country|region)|地区(受限|不可用|限制)/i;

export function hasExplicitRegionSignal(text: unknown): boolean {
  return typeof text === 'string' && REGION_SIGNAL.test(text);
}

/**
 * The provider's human-readable reason when it arrives only as
 * `metadata.raw` (e.g. an OpenRouter wrapper whose own message is a
 * generic "Provider returned error"). Only `raw` is a signal;
 * other metadata fields are never read here and never echoed.
 */
function metadataRawSignals(detail: unknown): string[] {
  if (!detail || typeof detail !== 'object') return [];
  const o = detail as Record<string, unknown>;
  const out: string[] = [];
  const rawOf = (src: Record<string, unknown> | undefined): unknown => {
    const meta = src?.metadata;
    return meta && typeof meta === 'object' ? (meta as Record<string, unknown>).raw : undefined;
  };
  const err = o.error && typeof o.error === 'object' ? o.error as Record<string, unknown> : undefined;
  for (const raw of [rawOf(o), rawOf(err)]) {
    if (typeof raw === 'string' && raw) out.push(raw);
  }
  return out;
}

export function providerCauses(body: Record<string, unknown>): string[] {
  const texts = metadataRawSignals(body);
  for (const source of [body, body.error]) {
    if (!source || typeof source !== 'object') continue;
    const { message, error } = source as Record<string, unknown>;
    if (typeof message === 'string') texts.push(message);
    if (typeof error === 'string') texts.push(error);
  }
  return texts;
}

/**
 * The explicit cause texts of a failure string. When the SDK stringifies
 * a provider body into the string, only its cause fields count: `message`
 * and `metadata.raw` at either level, plus the text outside the body (the
 * SDK-appended reason). Region wording in any other field (e.g.
 * provider_name, metadata notes) is not a cause. A malformed body has no
 * trustworthy field, so nothing is a cause; plain text with no body is
 * the reason itself.
 */
function failureCauseTexts(errorMessage: string): string[] {
  const start = errorMessage.indexOf('{');
  const end = errorMessage.lastIndexOf('}');
  if (start < 0) return [errorMessage];
  if (end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorMessage.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const body = parsed as Record<string, unknown>;
  return [errorMessage.slice(0, start), errorMessage.slice(end + 1), ...providerCauses(body)];
}

/**
 * Rewrite an explicit region rejection into a generic, metadata-free
 * failure message before pi-durable classifies it. The SDK phrases
 * the wrapper as "Provider returned error", which its retry
 * classifier treats as transient, so the region rejection would be
 * retried (and its final error would no longer be the region one).
 * "region unavailable" matches no retryable pattern and carries no
 * provider metadata, so the turn fails fast with the region cause.
 * Only the explicit cause fields count, so region wording confined to
 * a non-cause field never rewrites a plain 403. Returns undefined when
 * the message is not an explicit region rejection, leaving every other
 * failure untouched.
 */
export function normalizeRegionFailureMessage(errorMessage: unknown): string | undefined {
  if (typeof errorMessage !== 'string') return undefined;
  if (!failureCauseTexts(errorMessage).some(hasExplicitRegionSignal)) return undefined;
  const status = /^\s*(\d{3})\b/.exec(errorMessage)?.[1] ?? '403';
  return `${status} region unavailable`;
}
