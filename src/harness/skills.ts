/**
 * Skills (spec/skills.md): progressive disclosure — names and descriptions first, bodies on demand.
 *
 * Why: a skill body averages ~2k characters; shipping all of them in the system prompt costs tens of thousands of tokens per turn.
 * Name + description is ~60 tokens each, and the model decides whether to call `skill` for the body.
 *
 * Directory layout follows convention (not invented): project `skills/` and `.claude/skills/`, user `~/.pi/agent/skills`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';

export interface SkillMeta { name: string; description: string; dir: string; path: string }
export interface LoadedSkill extends SkillMeta { body: string }

function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string> = {};
  let key = '';
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      data[key] = kv[2].trim().replace(/^>-?\s*$/, '');
      if (data[key] === '') data[key] = '';
    } else if (key && /^\s+/.test(line)) {
      data[key] = (data[key] ? data[key] + ' ' : '') + line.trim();
    }
  }
  for (const k of Object.keys(data)) data[k] = data[k].trim();
  return { data, body: m[2] ?? '' };
}

function skillDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (const rel of ['skills', '.claude/skills', '.agents/skills']) dirs.push(resolve(cwd, rel));
  dirs.push(join(homedir(), '.pi/agent/skills'), join(homedir(), '.claude/skills'), join(homedir(), '.agents/skills'));
  return dirs;
}

export function discoverSkills(cwd: string): SkillMeta[] {
  const out: SkillMeta[] = [];
  const seen = new Set<string>();
  for (const dir of skillDirs(cwd)) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry, 'SKILL.md');
      if (!existsSync(p)) continue;
      const { data } = parseFrontmatter(readFileSync(p, 'utf8'));
      const name = data.name || entry;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, description: (data.description ?? '').slice(0, 300), dir: join(dir, entry), path: p });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function loadSkill(cwd: string, name: string): LoadedSkill | undefined {
  const meta = discoverSkills(cwd).find((s) => s.name === name);
  if (!meta) return undefined;
  const { body } = parseFrontmatter(readFileSync(meta.path, 'utf8'));
  return { ...meta, body };
}

/** Only names and descriptions go into the system prompt */
export function renderSkillList(skills: SkillMeta[]): string {
  if (!skills.length) return '';
  const lines = skills.map((s) => `- ${s.name}: ${s.description}`);
  return `可用技能（需要时用 skill 工具加载正文，不要凭空假设其内容）：\n${lines.join('\n')}`;
}

/**
 * `skill` tool: return a skill body by name.
 *
 * Only skills in `allowed` are readable: an untrusted project skill is not merely hidden from the list, it must not be loadable by name.
 * Otherwise the trust check only hides names — guessing one, or reading it from a README, would still expose the body.
 */
export function createSkillTool(cwd: string, allowed?: SkillMeta[]) {
  return defineTool({
    name: 'skill',
    description: '加载某个技能的完整说明（先看系统提示里的技能清单，需要时再调用）',
    parameters: obj({ name: str({ description: '技能名，例如 orchestration' }) }),
    execute: async (args: { name: string }, api: any) => {
      if (allowed && !allowed.some((m) => m.name === args.name)) {
        api.output(`没有这个技能：${args.name}`);
        return {};
      }
      const s = loadSkill(cwd, args.name);
      if (!s) { api.output(`没有这个技能：${args.name}`); return {}; }
      api.output(s.body);
      return {};
    },
  });
}
