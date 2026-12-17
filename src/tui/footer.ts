/**
 * Footer: built like pi's, nothing invented.
 *
 * pi's layout (`modes/interactive/components/footer.js`) is two lines:
 * 1. `~/path (branch)`
 * 2. `^12k v2k R5k W0 CH41.0% $0.0288 12%/272K (auto)` right-aligned with `(provider) model | high`
 *
 * Here the field order, abbreviations (up/down/R/W/CH), the `(auto)` marker, truncation and right alignment are all copied;
 * width uses pi-tui's `visibleWidth` / `truncateToWidth` (ANSI aware) rather than hand arithmetic.
 */
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { Component } from '@earendil-works/pi-tui';

export interface FooterUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** Null when the live context size is not known yet (pi shows `?` then). */
  contextTokens: number | null;
  contextWindow: number;
  autoCompact: boolean;
}

export interface FooterModel {
  /** `(deepseek) deepseek-flash • max` */
  right: string;
}

/** pi's `formatTokens`: 1000 -> 1.0k, 1000000 -> 1M */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

/** The usage segment (before width handling): `^12k v400 R8k CH40.0% $0.0288 12%/272K (auto)` */
export function usageParts(u: FooterUsage): string[] {
  const parts: string[] = [];
  if (u.input) parts.push(`↑${formatTokens(u.input)}`);
  if (u.output) parts.push(`↓${formatTokens(u.output)}`);
  if (u.cacheRead) parts.push(`R${formatTokens(u.cacheRead)}`);
  if (u.cacheWrite) parts.push(`W${formatTokens(u.cacheWrite)}`);
  const cacheTotal = u.cacheRead + u.cacheWrite;
  if (cacheTotal > 0) parts.push(`CH${((u.cacheRead / cacheTotal) * 100).toFixed(1)}%`);
  if (u.cost) parts.push(`$${u.cost.toFixed(4)}`);
  const auto = u.autoCompact ? ' (auto)' : '';
  // pi uses formatTokens' lowercase k here; stay consistent instead of spelling K
  const window = u.contextWindow ? formatTokens(u.contextWindow) : '?';
  // Unknown context (no response yet, or only pre-compaction usage) is `?`,
  // never 0%: 0% would claim an empty context that was never measured.
  const pct = u.contextTokens != null && u.contextWindow ? `${Math.round((u.contextTokens / u.contextWindow) * 100)}%` : '?';
  parts.push(`${pct}/${window}${auto}`);
  return parts;
}

/**
 * Two-line layout: `pwd (branch)` on top, stats left and model right below.
 * When width runs out, trim the left side first and the right side second (pi's order).
 */
export function renderFooter(opts: {
  pwd: string;
  usage: FooterUsage;
  model: string;
  width: number;
  dim: (s: string) => string;
}): string[] {
  const { width, dim } = opts;
  const pwdLine = truncateToWidth(dim(opts.pwd), width, dim('...'));
  let left = usageParts(opts.usage).join(' ');
  const right = opts.model;
  const minGap = 2;

  let line: string;
  if (visibleWidth(left) + minGap + visibleWidth(right) <= width) {
    const pad = ' '.repeat(width - visibleWidth(left) - visibleWidth(right));
    line = dim(left) + pad + dim(right);
  } else {
    // The model + thinking level on the right is what the user looks at to know
    // which model they are on: trim usage stats from the tail first, never the level.
    const parts = usageParts(opts.usage);
    while (parts.length && visibleWidth(left) + minGap + visibleWidth(right) > width) {
      parts.pop();
      left = parts.join(' ');
    }
    if (left && visibleWidth(left) + minGap + visibleWidth(right) <= width) {
      const pad = ' '.repeat(width - visibleWidth(left) - visibleWidth(right));
      line = dim(left) + pad + dim(right);
    } else if (visibleWidth(right) <= width) {
      line = dim(' '.repeat(width - visibleWidth(right)) + right);
    } else {
      // Right alone too wide: keep the "• level" suffix, truncate the model name.
      const idx = right.lastIndexOf('•');
      const suffix = idx >= 0 ? right.slice(idx) : '';
      const head = idx >= 0 ? right.slice(0, idx) : right;
      line = dim(truncateToWidth(head, Math.max(0, width - visibleWidth(suffix)), '') + suffix);
    }
  }
  return [pwdLine, line];
}

/**
 * Footer component: pi's footer is a `Component` (`render(width)`), not static text:
 * the layout supplies the width at render time, which is what makes alignment and truncation correct.
 */
export class Footer implements Component {
  private pwd = '';
  private model = '';
  private usage: FooterUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: null, contextWindow: 0, autoCompact: true };
  private readonly dim: (s: string) => string;

  constructor(dim: (s: string) => string) {
    this.dim = dim;
  }

  set(data: { pwd: string; model: string; usage: FooterUsage }): void {
    this.pwd = data.pwd;
    this.model = data.model;
    this.usage = data.usage;
  }

  /**
   * `invalidate()` is required by `Component`: whenever the terminal reports its size, TuiMainScreen calls it on every
   * root component. Missing it turns a resize into `TypeError: root.invalidate is not a function`.
   */
  invalidate(): void {
    /* no cache, nothing to invalidate */
  }

  render(width: number): string[] {
    if (!this.pwd && !this.model) return [];
    return renderFooter({ pwd: this.pwd, usage: this.usage, model: this.model, width, dim: this.dim });
  }
}
