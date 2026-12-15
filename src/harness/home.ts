/**
 * Per-project home (spec/layout.md).
 *
 * Why not one shared home: a global `~/.myos` would make every project share one conversation,
 * so project A's context pollutes project B. Splitting by cwd isolates sessions and gives `myos ls` something to list.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { uuidv7 } from '@earendil-works/pi-ai';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function baseDir(): string {
  return process.env.MYOS_HOME ?? join(homedir(), '.myos');
}

/** Absolute path to a directory name; stays readable for human debugging */
export function slugOf(cwd: string): string {
  return resolve(cwd).replace(/^\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '-');
}

export function projectHome(cwd: string): string {
  const p = join(baseDir(), 'projects', slugOf(cwd));
  mkdirSync(p, { recursive: true });
  return p;
}

/**
 * Session identity is **an id string**, not an incrementing number.
 *
 * Why: `#3` is unique only within one project, so cross-directory or cross-machine references collide;
 * pi uses UUIDv7, Claude Code uses UUID. Here we take the last 8 hex chars of a uuidv7:
 * short enough to type, and roughly time-ordered.
 */
export function newSessionId(): string {
  // Take the **tail**, not the head: uuidv7's first 8 chars are the high time bits, so two ids created in the same millisecond collide (a fork once reused the parent id).
  return uuidv7().replace(/-/g, '').slice(-8);
}

/** Current session id; `--new` switches to a fresh one. A session is a row in the shared store: visible, backupable, deletable */
export function currentSession(home: string): string | undefined {
  const f = join(home, 'harness', 'current');
  if (!existsSync(f)) return undefined;
  const id = readFileSync(f, 'utf8').trim();
  return id || undefined;
}

export function setCurrentSession(home: string, id: string): void {
  mkdirSync(join(home, 'harness'), { recursive: true });
  writeFileSync(join(home, 'harness', 'current'), id);
}

/** Existing session ids (oldest first by mtime). Legacy numeric ids are still valid */
export function listSessions(home: string): string[] {
  return listSessionInfo(home).map((s) => s.id).reverse();
}

/** Per-project shared store: every new session lives here, so durable conversations can be forked **/
export function storeDbPath(home: string): string {
  return join(home, 'harness', 'store.sqlite');
}

export interface SessionRecord {
  /** Public id (last 8 chars of a uuidv7; user visible and typeable) */
  id: string;
  /** durable's internal conversation number */
  convId: number;
  createdAt: number;
  /** Parent session this was forked from (/fork, /clone) */
  parent?: string;
}

interface SessionIndex {
  version: 1;
  sessions: SessionRecord[];
}

function indexPath(home: string): string {
  return join(home, 'harness', 'sessions.json');
}

function readIndex(home: string): SessionIndex {
  const f = indexPath(home);
  if (!existsSync(f)) return { version: 1, sessions: [] };
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as SessionIndex;
    return { version: 1, sessions: Array.isArray(raw.sessions) ? raw.sessions : [] };
  } catch {
    return { version: 1, sessions: [] };
  }
}

function writeIndex(home: string, idx: SessionIndex): void {
  mkdirSync(join(home, 'harness'), { recursive: true });
  writeFileSync(indexPath(home), JSON.stringify(idx, null, 2));
}

/**
 * Verifiable parent-child attribution for a delegate child conversation.
 * Kept in its own file (delegates.json), never in sessions.json: a child is
 * not an ordinary session, so listSessions/listSessionInfo must not see it.
 * Written after the child conversation exists but before it is submitted,
 * so a crash before submit leaves no unfinished work, and a crash after
 * submit leaves a record recovery can verify against sessions.json
 * (parent session id must map to the recorded parent conversation id).
 */
export interface DelegateRecord {
  /** durable conversation number of the delegate child */
  childConvId: number;
  /** public id of the parent session */
  parentSessionId: string;
  /** durable conversation number of the parent, for verification */
  parentConvId: number;
  createdAt: number;
}

interface DelegateIndex {
  version: 1;
  delegates: DelegateRecord[];
}

function delegateIndexPath(home: string): string {
  return join(home, 'harness', 'delegates.json');
}

/** All persisted delegate attributions; a missing/corrupt index reads as empty (its children then stay unknown and block). */
export function readDelegates(home: string): DelegateRecord[] {
  const f = delegateIndexPath(home);
  if (!existsSync(f)) return [];
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as DelegateIndex;
    return Array.isArray(raw.delegates) ? raw.delegates : [];
  } catch {
    return [];
  }
}

/** Record (or replace) the attribution for one child conversation. Must run before the child is submitted. */
export function recordDelegate(home: string, rec: Omit<DelegateRecord, 'createdAt'> & { createdAt?: number }): DelegateRecord {
  const full: DelegateRecord = { createdAt: Date.now(), ...rec };
  const delegates = [...readDelegates(home).filter((d) => Number(d.childConvId) !== Number(full.childConvId)), full];
  mkdirSync(join(home, 'harness'), { recursive: true });
  writeFileSync(delegateIndexPath(home), JSON.stringify({ version: 1, delegates } satisfies DelegateIndex, null, 2));
  return full;
}

export function findDelegate(home: string, childConvId: number): DelegateRecord | undefined {
  return readDelegates(home).find((d) => Number(d.childConvId) === Number(childConvId));
}

/** Record a session (the id comes from the caller, convId from durable) */
export function recordSession(home: string, rec: Omit<SessionRecord, 'createdAt'> & { createdAt?: number }): SessionRecord {
  const idx = readIndex(home);
  const full: SessionRecord = { createdAt: Date.now(), ...rec };
  idx.sessions = [...idx.sessions.filter((s) => s.id !== full.id), full];
  writeIndex(home, idx);
  return full;
}

export function findSession(home: string, id: string): SessionRecord | undefined {
  return readIndex(home).sessions.find((s) => s.id === id);
}

/**
 * The unique public session owning a durable conversation, if exactly one does.
 * A delegate replay runs under whichever session opened the shared store (an
 * authorized cross-session recovery opens B and resumes A's tool call), so the
 * parent is resolved from the tool api's conversation id, never from the
 * session that happens to be open. Zero or several matches are unknown.
 */
export function findSessionByConvId(home: string, convId: number): SessionRecord | undefined {
  const matches = readIndex(home).sessions.filter((s) => Number(s.convId) === Number(convId));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Legacy layout: one sqlite file per session. Still readable, for sessions created before the upgrade */
export function legacyDbPath(home: string, id: string): string | undefined {
  const f = join(home, 'harness', `session-${id}.sqlite`);
  return existsSync(f) ? f : undefined;
}

/** Session list with mtimes, used by the `/resume` picker */
export function listSessionInfo(home: string): { id: string; mtimeMs: number }[] {
  const out = new Map<string, number>();
  // New layout: sessions from the index (store.sqlite's mtime as the time fallback)
  const idx = readIndex(home);
  const store = storeDbPath(home);
  const storeMtime = existsSync(store) ? statSync(store).mtimeMs : 0;
  for (const s of idx.sessions) out.set(s.id, storeMtime || s.createdAt);
  // Legacy layout: session-<id>.sqlite
  const dir = join(home, 'harness');
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      const m = /^session-(.+)\.sqlite$/.exec(f);
      if (!m) continue;
      const id = m[1]!;
      if (!out.has(id)) out.set(id, statSync(join(dir, f)).mtimeMs);
    }
  }
  return [...out.entries()].map(([id, mtimeMs]) => ({ id, mtimeMs })).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Session name (configuration, not part of the event stream) */
export function setSessionName(home: string, id: string, name: string | undefined): void {
  const f = join(home, 'harness', `session-${id}.meta.json`);
  const cur = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
  const next = { ...cur, ...(name ? { name } : {}) };
  if (!name) delete next.name;
  writeFileSync(f, JSON.stringify(next, null, 2));
}

export function getSessionName(home: string, id: string): string | undefined {
  const f = join(home, 'harness', `session-${id}.meta.json`);
  if (!existsSync(f)) return undefined;
  try { return JSON.parse(readFileSync(f, 'utf8')).name; } catch { return undefined; }
}

/**
 * Display text for a task_input preview (session list, `myos ls`).
 * `/init` hands the model a long internal prompt, but the user only ever
 * typed `/init`: previews (and any pre-fix event streams that still carry
 * the expanded prompt) must show the command, never the internal text.
 */
export function taskInputPreview(text: unknown): string {
  const s = String(text ?? '');
  return s.startsWith('请为当前仓库写一份 AGENTS.md') ? '/init' : s;
}

export interface SessionSummary {
  id: string;
  /** Parent session id, when this session was forked or cloned from another */
  parent?: string;
  /** Name given by the user (/name) */
  name?: string;
  /** The session's first prompt (a task_input in the event stream) */
  firstText?: string;
  /** Last activity time */
  lastUsedAt: number;
  runs: number;
}

/**
 * Session summaries: **computed from the event stream**, with no extra state files.
 * `run.started` carries the session id; the first task_input is what the session is about.
 * Legacy sessions without that field fall back to file mtime and simply have no preview text.
 */
export function sessionSummaries(home: string): SessionSummary[] {
  const dir = join(home, 'events');
  const byId = new Map<string, SessionSummary>();
  for (const s of listSessionInfo(home)) {
    byId.set(s.id, { id: s.id, parent: findSession(home, s.id)?.parent, name: getSessionName(home, s.id), lastUsedAt: s.mtimeMs, runs: 0 });
  }
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
      const lines = readFileSync(join(dir, f), 'utf8').split('\n');
      let sessionId: string | undefined;
      let firstText: string | undefined;
      let lastTs = 0;
      for (const line of lines) {
        if (!line.trim()) continue;
        let e: any;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'run.started') {
          sessionId = e.payload?.session;
          if (e.ts) lastTs = Math.max(lastTs, Date.parse(e.ts) || 0);
        } else if (e.type === 'judgment.recorded' && e.payload?.kind === 'task_input' && !firstText) {
          firstText = taskInputPreview(e.payload.text).slice(0, 80);
        }
      }
      if (!sessionId) continue;
      const cur = byId.get(sessionId) ?? { id: sessionId, lastUsedAt: lastTs, runs: 0 };
      cur.runs += 1;
      cur.lastUsedAt = Math.max(cur.lastUsedAt, lastTs);
      if (!cur.firstText && firstText) cur.firstText = firstText;
      byId.set(sessionId, cur);
    }
  }
  return [...byId.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

/** Create a session id and make it current */
export function bumpSession(home: string): string {
  const id = newSessionId();
  setCurrentSession(home, id);
  return id;
}

/**
 * Resolve user input to a session id: full id, unique prefix, or a `#` prefix.
 * Matching is case-insensitive; ambiguous input returns the candidates so the caller can report, not guess.
 */
export function resolveSession(home: string, query: string): { id?: string; ambiguous?: string[] } {
  const q = query.trim().replace(/^#/, '').toLowerCase();
  if (!q) return {};
  const all = listSessions(home);
  const exact = all.find((id) => id.toLowerCase() === q);
  if (exact) return { id: exact };
  const matches = all.filter((id) => id.toLowerCase().startsWith(q));
  if (matches.length === 1) return { id: matches[0] };
  if (matches.length > 1) return { ambiguous: matches };
  return {};
}

export function sessionDbPath(home: string, id: string): string {
  return join(home, 'harness', `session-${id}.sqlite`);
}

/**
 * Which home a run lives in. Every run `myos ls` lists is under a project directory,
 * so looking only in the global `~/.myos` lists runs that cannot be opened (review #9).
 */
export function locateRun(id: string, opts: { home: string; cwd: string; base?: string }): string | undefined {
  const base = opts.base ?? baseDir();
  const candidates = [opts.home, join(base), ...listProjects(base).map((p) => p.home)];
  const seen = new Set<string>();
  for (const h of candidates) {
    if (seen.has(h)) continue;
    seen.add(h);
    if (existsSync(join(h, 'events', `${id}.jsonl`))) return h;
  }
  return undefined;
}

export interface ProjectInfo {
  slug: string;
  home: string;
  runs: number;
  lastRun?: { id: string; ts: string; status: string; input: string };
}

export function listProjects(base?: string): ProjectInfo[] {
  const root = join(base ?? baseDir(), 'projects');
  if (!existsSync(root)) return [];
  const out: ProjectInfo[] = [];
  for (const slug of readdirSync(root)) {
    const home = join(root, slug);
    if (!statSync(home).isDirectory()) continue;
    const evDir = join(home, 'events');
    const files = existsSync(evDir) ? readdirSync(evDir).filter((f) => f.endsWith('.jsonl')) : [];
    let last: ProjectInfo['lastRun'];
    let latest = 0;
    for (const f of files) {
      const m = statSync(join(evDir, f)).mtimeMs;
      if (m <= latest) continue;
      latest = m;
      const lines = readFileSync(join(evDir, f), 'utf8').split('\n').filter(Boolean);
      const evs = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const started = evs.find((e) => e.type === 'run.started');
      const fin = evs.find((e) => e.type === 'run.finished');
      const task = evs.find((e) => e.type === 'judgment.recorded' && e.payload?.kind === 'task_input');
      last = {
        id: f.replace(/\.jsonl$/, ''),
        ts: String(started?.ts ?? '').slice(0, 19),
        status: String(fin?.payload?.status ?? '?'),
        input: taskInputPreview(task?.payload?.text).slice(0, 60),
      };
    }
    out.push({ slug, home, runs: files.length, lastRun: last });
  }
  return out.sort((a, b) => String(b.lastRun?.ts ?? '').localeCompare(String(a.lastRun?.ts ?? '')));
}
