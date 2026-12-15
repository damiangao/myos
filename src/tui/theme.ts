/** Minimal theme: no third-party color library, ANSI only */
const c = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
export const cyan = c('36');
export const dim = c('2');
export const bold = c('1');
export const yellow = c('33');
export const red = c('31');

/** Terminal appearance: light and dark share readable contrast, never bare ANSI yellow. */
export type Appearance = 'light' | 'dark';

/**
 * Detect light/dark the same way pi does: explicit override first, then the
 * background index of COLORFGBG (7 or 9-15 is light, 0-6 and 8 is dark),
 * then dark. Terminals without COLORFGBG (most) keep the dark default.
 */
export function detectAppearance(env: NodeJS.ProcessEnv = process.env): Appearance {
  const override = env.MYOS_THEME?.trim().toLowerCase();
  if (override === 'light' || override === 'dark') return override;
  const bg = env.COLORFGBG?.split(';').at(-1)?.trim();
  if (bg && /^\d{1,2}$/.test(bg)) {
    const index = Number(bg);
    if (index <= 15) return index <= 6 || index === 8 ? 'dark' : 'light';
  }
  return 'dark';
}

const fg256 = (n: number) => (s: string) => `\x1b[38;5;${n}m${s}\x1b[39m`;
const fgRgb = (r: number, g: number, b: number) => (s: string) => `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
const italic = c('3');

/** Background RGB paint: resets with SGR 49 (background only) so foreground styling survives. */
const bgRgb = (r: number, g: number, b: number) => (s: string) => `\x1b[48;2;${r};${g};${b}m${s}\x1b[49m`;

/** Observable stage status that picks a tool-block background (kept in sync with interaction stageStatus). */
export type ToolBlockStatus = 'running' | 'done' | 'failed' | 'awaiting' | 'interrupted';

/**
 * Background paint for one tool stage block. Success carries a green tint,
 * failure a red tint, in-flight and undecided stages a neutral tint, so
 * each stage reads as its own block without touching foreground contrast
 * (muted pi foregrounds already clear both light and dark tints). Cached
 * per appearance and status so re-renders do not re-wrap every line.
 */
const toolBlockCache = new Map<string, (s: string) => string>();
export function toolBlockBackground(appearance: Appearance, status: ToolBlockStatus): (s: string) => string {
  const key = `${appearance}:${status}`;
  const hit = toolBlockCache.get(key);
  if (hit) return hit;
  const paint = appearance === 'dark'
    ? status === 'done' ? bgRgb(45, 68, 55)
      : status === 'failed' ? bgRgb(68, 44, 44)
        : bgRgb(44, 48, 54)
    : status === 'done' ? bgRgb(230, 243, 233)
      : status === 'failed' ? bgRgb(253, 237, 237)
        : bgRgb(238, 238, 236);
  toolBlockCache.set(key, paint);
  return paint;
}

/**
 * Fallback markdown theme when pi theming is unavailable. Light headings use
 * readable amber with soft purple code (never bright yellow or magenta); dark
 * keeps the same hues so both stay legible. Muted text replaces dim so hints
 * and borders keep contrast on light backgrounds.
 */
export function fallbackMarkdown(appearance: Appearance): any {
  const muted = appearance === 'light' ? fg256(243) : fg256(250);
  const accent = appearance === 'light' ? fg256(98) : fg256(146);
  const heading = appearance === 'light' ? fgRgb(143, 104, 2) : fgRgb(205, 154, 34);
  const code = appearance === 'light' ? fg256(98) : fg256(146);
  void accent;
  return {
    heading, link: accent, linkUrl: muted, code, codeBlock: appearance === 'light' ? fg256(34) : fg256(78),
    codeBlockBorder: muted, quote: muted, quoteBorder: muted, hr: muted, listBullet: accent,
    bold, italic, strikethrough: muted, underline: muted,
    highlightCode: undefined,
  };
}

export function fallbackSelectList(appearance: Appearance): any {
  const muted = appearance === 'light' ? fg256(243) : fg256(250);
  const accent = appearance === 'light' ? fg256(98) : fg256(146);
  return {
    selectedPrefix: accent, selectedText: bold, description: muted, scrollInfo: muted, noMatch: muted,
  };
}

export function editorThemeFor(border: (s: string) => string): any {
  return {
    borderColor: border,
    selectList: fallbackSelectList(detectAppearance()),
  };
}

export const editorTheme = {
  borderColor: dim,
  selectList: {
    selectedPrefix: cyan,
    selectedText: bold,
    description: dim,
    scrollInfo: dim,
    noMatch: dim,
  },
};

/**
 * Default (dark) fallback; light callers prefer fallbackMarkdown('light') or
 * piThemes() which resolve from the terminal appearance.
 */
export const markdownTheme = fallbackMarkdown('dark');

/**
 * Theme: use pi's implementation rather than hand-picked colors.
 *
 * pi exports `getMarkdownTheme()` / `getSelectListTheme()` with colors, code blocks and inline styles
 * already tuned; a home-made minimal theme only looks like a different product.
 * The appearance is resolved from the terminal (MYOS_THEME override, then COLORFGBG,
 * then dark) so light terminals get the light theme: readable amber headings and
 * soft purple code instead of bright yellow and magenta. Titles, hints and
 * borders all derive from these themes, never from fixed ANSI colors.
 */
/** Code highlighter and language lookup reusing pi's own implementation (read output shares it). */
export interface CodeHighlight {
  highlightCode?: (code: string, lang?: string) => string[];
  languageFromPath?: (path: string) => string | undefined;
}

export async function piThemes(env: NodeJS.ProcessEnv = process.env): Promise<{ markdown: any; selectList: any; appearance: Appearance } & CodeHighlight | undefined> {
  try {
    const appearance = detectAppearance(env);
    const pi = await import('@earendil-works/pi-coding-agent');
    pi.initTheme?.(appearance);
    const markdown = pi.getMarkdownTheme?.();
    const selectList = pi.getSelectListTheme?.();
    if (!markdown || !selectList) return undefined;
    return { markdown, selectList, appearance, highlightCode: pi.highlightCode, languageFromPath: pi.getLanguageFromPath };
  } catch {
    return undefined; // Fall back to the minimal theme when unavailable; the main flow is unaffected
  }
}

/** Terminal themes: pi themes when available, readable fallbacks otherwise. */
export async function terminalThemes(env: NodeJS.ProcessEnv = process.env): Promise<{ markdown: any; selectList: any; appearance: Appearance } & CodeHighlight> {
  const appearance = detectAppearance(env);
  const pi = await piThemes(env);
  if (pi) return pi;
  return { markdown: fallbackMarkdown(appearance), selectList: fallbackSelectList(appearance), appearance };
}
