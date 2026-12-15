/**
 * Extension point: let the agent add tools to MYOS itself (mirrors pi's extensions).
 *
 * The smallest implementation of "MYOS develops itself": drop a module in a directory, export tools, `/reload`.
 *
 * Directories (user-level first, project-level may override by name):
 *   ~/.myos/extensions/*.{ts,js,mjs}
 *   <project>/.myos/extensions/*.{ts,js,mjs}
 *
 * Module shape:
 *   export const extension = { name: 'my-ext', tools: [defineTool({...})] }
 *   or export default { name, tools }
 *
 * Two hard rules:
 * 1. **A failing extension affects neither other extensions nor the session** — errors are collected for the human.
 * 2. Extensions are code: they fall under project trust (untrusted project-level extensions are not loaded).
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface LoadedExtension {
  name: string;
  tools: any[];
  path: string;
}

export interface ExtensionLoadResult {
  loaded: LoadedExtension[];
  errors: { path: string; message: string }[];
}

function extDirs(cwd: string): { dir: string; scope: 'user' | 'project' }[] {
  return [
    { dir: join(homedir(), '.myos', 'extensions'), scope: 'user' },
    { dir: resolve(cwd, '.myos', 'extensions'), scope: 'project' },
  ];
}

function isModuleFile(f: string): boolean {
  return /\.(ts|js|mjs)$/.test(f) && !f.startsWith('.');
}

export async function loadExtensions(
  cwd: string,
  opts: { allowProject?: boolean } = {},
): Promise<ExtensionLoadResult> {
  const loaded: LoadedExtension[] = [];
  const errors: { path: string; message: string }[] = [];

  for (const { dir, scope } of extDirs(cwd)) {
    if (scope === 'project' && opts.allowProject === false) continue;
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const f of readdirSync(dir).filter(isModuleFile).sort()) {
      const path = join(dir, f);
      try {
        // Add mtime to bypass the ESM cache; otherwise /reload keeps the old module
        const bust = statSync(path).mtimeMs;
        const mod: any = await import(`${pathToFileURL(path).href}?v=${bust}`);
        const ext = mod.extension ?? mod.default ?? mod;
        const tools = Array.isArray(ext?.tools) ? ext.tools : [];
        if (!tools.length) throw new Error('模块没有导出 tools 数组');
        loaded.push({ name: String(ext?.name ?? f.replace(/\.\w+$/, '')), tools, path });
      } catch (e) {
        errors.push({ path, message: (e as Error).message.slice(0, 200) });
      }
    }
  }
  return { loaded, errors };
}

/** Extension directory (for the agent to write code into, and for doctor hints) */
export function extensionDir(cwd: string, scope: 'user' | 'project' = 'project'): string {
  return scope === 'user' ? join(homedir(), '.myos', 'extensions') : resolve(cwd, '.myos', 'extensions');
}
