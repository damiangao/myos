/**
 * Project trust (mirrors pi's Project Trust; see docs/reviews/pi-parity.md §4).
 *
 * pi's split is worth copying:
 * - **Protected**: settings, MCP, extensions, skills, prompts, system files — executable/config resources that change agent behavior
 * - **Unprotected**: AGENTS.md / CLAUDE.md — plain text instructions; still loaded, treated as untrusted input
 *
 * MYOS runs no project-supplied code (no project extensions/MCP), so the protected surface is smaller:
 * mainly **project-level skills** (they steer the model and may reference local scripts). AGENTS.md matches pi: not blocked, but flagged.
 *
 * One deliberate difference from pi: **deny by default instead of asking**.
 * A TUI or pipe cannot show a reliable prompt; asking degenerates into silently allowing or silently denying, both worse.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export type TrustSource = 'flag' | 'saved' | 'default';
export interface TrustDecision {
  granted: boolean;
  source: TrustSource;
  /** Decided only when protected project resources exist */
  hasProtected: boolean;
  protectedPaths: string[];
  /** Directory whose saved decision matched */
  savedFor?: string;
  /** Directory this decision can be saved to (the nearest ancestor holding the resources) */
  saveDir?: string;
}

export function trustFile(home = join(homedir(), '.myos')): string {
  return join(home, 'trust.json');
}

function readTrust(home?: string): Record<string, { granted: boolean }> {
  const f = trustFile(home);
  if (!existsSync(f)) return {};
  try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; }
}

/**
 * Ancestor chain, deepest first, **excluding homedir and above**.
 *
 * Why stop at homedir: `~/.claude/skills` and `~/.agents/skills` are **user-level** resources,
 * not project resources. Without the cut, any directory under `~` looks like it holds protected resources,
 * so it is denied by default, project extensions never load, and `/trust` saves somewhere lookups never check (measured: saved to ~/.claude, not found).
 */
function ancestors(cwd: string): string[] {
  const home = resolve(homedir());
  const out: string[] = [];
  let dir = resolve(cwd);
  for (let i = 0; i < 12; i++) {
    if (dir === home) break;
    out.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/** Find directories holding project-level skills / extensions, walking up from cwd */
export function findProtected(cwd: string): { dirs: string[]; saveDir?: string } {
  const dirs: string[] = [];
  for (const dir of ancestors(cwd)) {
    for (const rel of ['skills', '.claude/skills', '.agents/skills', '.myos/extensions']) {
      const p = join(dir, rel);
      if (!existsSync(p) || !statSync(p).isDirectory()) continue;
      const hasThing = readdirSync(p).some((e) =>
        rel === '.myos/extensions' ? /\.(ts|js|mjs)$/.test(e) : existsSync(join(p, e, 'SKILL.md')),
      );
      if (hasThing) dirs.push(p);
    }
  }
  // Save where a lookup will find it: lookups walk up from cwd,
  // so the target must be cwd or one of its ancestors. `<proj>/.myos/extensions` saves to `<proj>`, not `<proj>/.myos`.
  const saveDir = dirs.length
    ? ancestors(cwd).find((a) => dirs.some((p) => p === a || p.startsWith(a + '/')))
    : undefined;
  return { dirs, saveDir };
}

export function resolveTrust(
  cwd: string,
  opts: { approve?: boolean; noApprove?: boolean; home?: string } = {},
): TrustDecision {
  const { dirs, saveDir } = findProtected(cwd);
  const hasProtected = dirs.length > 0;

  if (opts.approve) return { granted: true, source: 'flag', hasProtected, protectedPaths: dirs, saveDir };
  if (opts.noApprove) return { granted: false, source: 'flag', hasProtected, protectedPaths: dirs, saveDir };

  if (hasProtected) {
    const saved = readTrust(opts.home);
    // Nearest ancestor wins (homedir excluded as well: a user-level decision must not govern a project)
    for (const dir of ancestors(cwd)) {
      const hit = saved[dir];
      if (hit) return { granted: Boolean(hit.granted), source: 'saved', hasProtected, protectedPaths: dirs, savedFor: dir, saveDir };
    }
  }
  return { granted: false, source: 'default', hasProtected, protectedPaths: dirs, saveDir };
}

export function saveTrust(dir: string, granted: boolean, home?: string): void {
  const f = trustFile(home);
  mkdirSync(dirname(f), { recursive: true });
  const all = readTrust(home);
  all[resolve(dir)] = { granted };
  writeFileSync(f, JSON.stringify(all, null, 2));
}
