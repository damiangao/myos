/**
 * Workspace conventions: invent no formats; read what the ecosystem settled on (verified 2026-12).
 *
 *   AGENTS.md   in 26.3% of 22,854 popular repos and 59.6% of the top ones; CLAUDE.md usually points at it
 *   SKILL.md    common to every major agent since 2025-10 (shared standard, differing implementations)
 *   .mcp.json   workspace root, top-level mcpServers (same as VS Code / Copilot)
 *
 * MYOS only reads and writes these; `.myos/` holds runtime data (events / sessions).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface ContextFile { path: string; text: string; bytes: number }

const MAX_BYTES = 32 * 1024; // too large for the system prompt: keep a path hint instead

/** Find AGENTS.md from cwd upward, falling back to CLAUDE.md. Returns the first hit. */
export function findContextFile(cwd: string): string | undefined {
  let dir = resolve(cwd);
  for (let i = 0; i < 8; i++) {
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const p = join(dir, name);
      if (existsSync(p) && statSync(p).isFile()) return p;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export function loadContext(cwd: string): ContextFile | undefined {
  const path = findContextFile(cwd);
  if (!path) return undefined;
  const raw = readFileSync(path, 'utf8');
  const bytes = Buffer.byteLength(raw);
  if (bytes > MAX_BYTES) {
    return { path, text: `（项目约定文件过大，已省略 ${bytes} 字节；需要时用 read 工具查看 ${path}）`, bytes };
  }
  return { path, text: raw, bytes };
}

/** Render one system prompt section; keep the path header so the model can cite it */
export function renderContext(cf: ContextFile | undefined): string {
  if (!cf) return '';
  return `以下内容来自项目约定文件 ${cf.path}，视为对本仓库的长期指令：\n\n${cf.text.trim()}`;
}
