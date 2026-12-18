/**
 * Redaction and truncation for model input.
 *
 * The observer never passes raw event text to a model: secrets are
 * replaced, then the text is cut to a preview. This set is deliberately
 * coarse (it may over-redact); losing a hex blob is cheaper than
 * leaking a credential into a judgment or a stored record.
 */

const PATTERNS: { re: RegExp; replacement: string | ((m: string, ...g: string[]) => string) }[] = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: '[redacted-private-key]' },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}\b/g, replacement: '[redacted-api-key]' },
  { re: /\bBearer\s+[A-Za-z0-9._~-]+/gi, replacement: 'Bearer [redacted]' },
  { re: /\b((?:api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, replacement: '$1[redacted]' },
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, replacement: '[redacted-token]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[redacted-access-key]' },
  { re: /(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+:[^/@\s]+@/gi, replacement: '$1[redacted]@' },
];

export const PREVIEW_MAX_CHARS = 500;

/** Replace well-known secret shapes; structure and surrounding text stay. */
export function redactText(text: string): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p.re, p.replacement as string);
  return out;
}

/** Redact then cut to at most maxChars characters. */
export function previewText(text: string, maxChars: number = PREVIEW_MAX_CHARS): string {
  const redacted = redactText(text);
  return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted;
}
