/**
 * `@path` mention expansion (pi semantics: pick a file with @ in the editor, its content rides along with the prompt).
 *
 * Three constraints:
 * 1. Bounded: file count, total bytes and per-file bytes are capped; overflow is marked `truncated` (never silent).
 * 2. Binary files are skipped (by extension and by NUL bytes).
 * 3. Recorded in events: `task_input.files` must show which files were read, or the trajectory does not add up.
 */
import { existsSync, statSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export const MENTION_LIMITS = {
  maxFiles: 8,
  maxTotalChars: 64_000,
  maxFileChars: 24_000,
};

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const BINARY = /\.(ico|pdf|zip|gz|tar|mp4|mov|mp3|woff2?|ttf|so|dylib|node|sqlite|db)$/i;

export interface MentionResult {
  /** Expanded text (original prompt plus one content block per file) */
  text: string;
  /** Files actually included (relative paths, deduped, order kept) */
  files: string[];
  /** Skipped entries (too large / binary / missing), for events and UI hints */
  skipped: { path: string; reason: string }[];
  /** Images are sent as image content, never as text */
  images: { path: string; mimeType: string; data: string }[];
  truncated: boolean;
}

/** Tokens like `@src/cli.ts` or `@"path with spaces"` */
const TOKEN = /@(?:"([^"\n]+)"|([^\s@]+))/g;

export async function expandMentions(
  text: string,
  cwd: string,
  limits = MENTION_LIMITS,
  prepare?: (bytes: Uint8Array, mimeType: string) => Promise<{ data: string; mimeType: string } | undefined>,
): Promise<MentionResult> {
  const matches = [...text.matchAll(TOKEN)];
  if (!matches.length) return { text, files: [], images: [], skipped: [], truncated: false };

  const files: string[] = [];
  const images: { path: string; mimeType: string; data: string }[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const blocks: string[] = [];
  let total = 0;
  let truncated = false;

  for (const m of matches) {
    if (files.length >= limits.maxFiles) { truncated = true; skipped.push({ path: m[1] ?? m[2] ?? '', reason: `超过 ${limits.maxFiles} 个文件` }); continue; }
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (!raw) continue;
    const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
    if (!existsSync(abs) || !statSync(abs).isFile()) { skipped.push({ path: raw, reason: '不存在或不是文件' }); continue; }
    if (IMAGE.test(abs)) {
      const size = statSync(abs).size;
      if (size > 8 * 1024 * 1024) { skipped.push({ path: raw, reason: `图片太大（${size} 字节）` }); continue; }
      const mime = abs.toLowerCase().endsWith('.png') ? 'image/png'
        : abs.toLowerCase().endsWith('.gif') ? 'image/gif'
        : abs.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg';
      const bytes = readFileSync(abs);
      // With a processor, scale to the model's limits; without one, send as-is (durable's behavior)
      const prepared = prepare ? await prepare(bytes, mime) : undefined;
      if (prepare && !prepared) { skipped.push({ path: raw, reason: '图片无法解码或超出限制' }); continue; }
      images.push({ path: raw, mimeType: prepared?.mimeType ?? mime, data: prepared?.data ?? bytes.toString('base64') });
      continue;   // continue;   // images never go into text blocks
    }
    if (BINARY.test(abs)) { skipped.push({ path: raw, reason: '二进制' }); continue; }
    const size = statSync(abs).size;
    if (size > limits.maxFileChars * 4) { skipped.push({ path: raw, reason: `太大（${size} 字节）` }); continue; }
    const body = readFileSync(abs, 'utf8');
    if (body.includes('\u0000')) { skipped.push({ path: raw, reason: '二进制' }); continue; }
    const clipped = body.length > limits.maxFileChars ? `${body.slice(0, limits.maxFileChars)}\n…（截断）` : body;
    if (body.length > limits.maxFileChars) truncated = true;
    if (total + clipped.length > limits.maxTotalChars) { truncated = true; skipped.push({ path: raw, reason: '超出总字节上限' }); continue; }
    total += clipped.length;
    files.push(raw);
    blocks.push(`<file path="${raw}">\n${clipped}\n</file>`);
  }

  if (!blocks.length) return { text, files: [], images, skipped, truncated };
  return { text: `${blocks.join('\n\n')}\n\n${text}`, files, images, skipped, truncated };
}
