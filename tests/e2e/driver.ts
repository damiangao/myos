/**
 * E2E terminal driver: run MYOS fullscreen in tmux and read only the
 * currently visible pane. String-stream greps of the scrollback are
 * never used to judge visibility (they match echoes and history).
 *
 * Isolation: a private tmux socket (never the user's server), a temp
 * project dir, a temp HOME, and a fake upstream profile. Nothing here
 * can touch the user's real sessions, keys, or config.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeUpstream, type FakeUpstream, type ScriptEntry } from './fake-upstream.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Empty tmux config file: the user's ~/.tmux.conf must never load for E2E. */
export const TMUX_EMPTY_CONFIG = '/dev/null';

/** Every tmux invocation goes through this: unique socket + empty config. */
export function tmuxArgs(socket: string, args: string[]): string[] {
  return ['-L', socket, '-f', TMUX_EMPTY_CONFIG, ...args];
}

/**
 * Extra child env is an allowlist, not a pass-through. Only the per-turn
 * timeout and appearance knobs are legitimate for E2E cases; anything
 * else a caller asks for (OTEL endpoints, proxy settings, credentials) is dropped.
 */
export const ALLOWED_EXTRA_ENV = ['MYOS_TURN_TIMEOUT_MS', 'MYOS_THEME'] as const;

export function filterExtraEnv(extra?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ALLOWED_EXTRA_ENV) {
    const v = extra?.[k];
    if (typeof v === 'string' && v) out[k] = v;
  }
  return out;
}

/**
 * Minimal child environment. Built from an explicit whitelist only: the
 * host's OTEL variables, proxies, and *_API_KEY secrets are never
 * copied, even when present in the host environment.
 */
export function buildChildEnv(input: {
  home: string;
  myosHome: string;
  extra?: Record<string, string>;
  hostEnv?: Record<string, string | undefined>;
}): Record<string, string> {
  const host = input.hostEnv ?? process.env;
  const env: Record<string, string> = {};
  // Only innocuous host settings survive, and only when present.
  for (const k of ['PATH', 'LANG', 'LC_ALL', 'TZ']) {
    const v = host[k];
    if (typeof v === 'string' && v) env[k] = v;
  }
  env.HOME = input.home;
  env.MYOS_HOME = input.myosHome;
  env.TERM = 'xterm-256color';
  env.TMPDIR = input.home;
  env.NO_PROXY = '127.0.0.1,localhost';
  env.no_proxy = '127.0.0.1,localhost';
  env.MYOS_E2E_FAKE_KEY = 'fake-e2e-key';
  // Kill switch: keep E2E children from exporting at all, regardless of
  // any OTEL_* vars the outer environment may carry.
  env.MYOS_OTEL_ENABLED = '0';
  Object.assign(env, filterExtraEnv(input.extra));
  return env;
}

export interface SessionOpts {
  /** checkout to run (candidate tree or 296a217 worktree) */
  target: string;
  upstream: FakeUpstream;
  cols?: number;
  rows?: number;
  /** extra env for the child (e.g. MYOS_TURN_TIMEOUT_MS); allowlisted, see filterExtraEnv */
  env?: Record<string, string>;
  /** files to create in the temp project (path -> content) */
  files?: Record<string, string>;
  /** model ids for weak/strong in the temp profile */
  weakModel?: string;
  strongModel?: string;
  longProject?: boolean;
  /** Controlled local fake `ov` recall source. When set, the child runs
   *  WITHOUT --no-memory (real recall) and PATH is prefixed with a local
   *  script printing this marker. No external service is ever contacted. */
  fakeRecall?: { marker: string };
  /** Project cwd is <proj>/<nested>; files are still written under <proj>
   *  so an ancestor AGENTS.md or protected resource can be seeded. */
  nested?: string;
  /** Offline trial budget guard: launch the child with
   *  `--import scripts/trial-budget-guard.mjs`. The ledger is the
   *  session-local `trial-budget.json` under root (see
   *  budgetLedgerPath), so the test can read it before stop(). */
  budgetGuard?: { pricing: { inputUsdPerMillionTokens: number; outputUsdPerMillionTokens: number } };
}

export class MyosSession {
  readonly home: string;
  readonly proj: string;
  readonly cwd: string;
  readonly pane = 't';
  /** Per-session tmux socket name: two sessions never share a server. */
  readonly socket: string;
  readonly root: string;
  private port: number;
  private startedAt = 0;
  private stopped = false;
  private o: SessionOpts;
  private readonly fakeBin?: string;

  constructor(o: SessionOpts) {
    this.o = o;
    this.socket = `myos-e2e-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.port = o.upstream.port;
    const root = mkdtempSync(join(tmpdir(), 'myos-e2e-'));
    this.home = join(root, 'home');
    this.proj = join(root, o.longProject ? 'long-project-'.repeat(9) : 'proj');
    this.cwd = o.nested ? join(this.proj, o.nested) : this.proj;
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.proj, { recursive: true });
    mkdirSync(this.cwd, { recursive: true });
    for (const [p, content] of Object.entries(o.files ?? {})) {
      const full = join(this.proj, p);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    }
    // Temp profile: both tiers point at the fake upstream (no real egress).
    const weakModel = o.weakModel ?? 'meta/muse-ember:floor';
    const strongModel = o.strongModel ?? 'gpt-6.3-astra';
    const url = `http://127.0.0.1:${this.port}/v1`;
    writeFileSync(join(root, 'profile.yaml'), `profile: 1
id: e2e
device: mac-m4
tiers:
  weak:
    provider: fake
    model: ${weakModel}
    protocol: openai
    baseUrl: ${url}
    apiKeyEnv: MYOS_E2E_FAKE_KEY
    contextWindow: 1048576
    thinkingLevels: [off, low, medium, high]
    thinking: low
  strong:
    provider: fake
    model: ${strongModel}
    protocol: openai
    baseUrl: ${url}
    apiKeyEnv: MYOS_E2E_FAKE_KEY
    contextWindow: 272000
    thinkingLevels: [low, medium, high, xhigh, max]
    thinking: low
  local: null
judge:
  provider: fake
  model: fake-judge
  protocol: openai
  baseUrl: ${url}
  apiKeyEnv: MYOS_E2E_FAKE_KEY
  thinking: low
`);
    if (o.fakeRecall) {
      const marker = o.fakeRecall.marker;
      // The marker is test-controlled content; keep the shell script
      // trivially safe by refusing quotes/backslashes/newlines.
      if (/['\\\n\r]/.test(marker)) throw new Error('fakeRecall marker must be shell-safe');
      const bin = join(root, 'fakebin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'ov'), [
        '#!/bin/sh',
        'echo "call $*" >> "$(dirname "$0")/calls.log"',
        `printf '1. fake record score 0.90\\nviking://fake/recall-729\\n${marker}\\n'`,
        '',
      ].join('\n'), { mode: 0o755 });
      this.fakeBin = bin;
    }
    this.root = root;
  }

  /** Session-local budget-guard ledger path (only meaningful with budgetGuard). */
  budgetLedgerPath(): string {
    return join(this.root, 'trial-budget.json');
  }

  /** Whitelisted env for the tmux server and the child process. */
  childEnv(): Record<string, string> {
    const env = buildChildEnv({
      home: this.home,
      myosHome: join(this.home, '.myos'),
      extra: this.o.env,
    });
    if (this.o.budgetGuard) {
      env.MYOS_TRIAL_GUARD = '1';
      env.MYOS_TRIAL_BUDGET_FILE = this.budgetLedgerPath();
      env.MYOS_TRIAL_PRICING_JSON = JSON.stringify(this.o.budgetGuard.pricing);
    }
    // The controlled fake Recall binary must win PATH lookup for `ov`;
    // the host PATH tail is kept only for /bin/sh and friends.
    if (this.fakeBin && env.PATH) env.PATH = `${this.fakeBin}:${env.PATH}`;
    return env;
  }

  private tmux(args: string[]): string {
    return execFileSync('tmux', tmuxArgs(this.socket, args), {
      encoding: 'utf8',
      env: this.childEnv(),
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  start(): void {
    this.launch();
  }

  /** Kill and respawn with the same dirs/profile. Plain restart is a fresh session; pass ['-c'] to continue. */
  restart(extraArgs: string[] = []): void {
    try { this.tmux(['kill-session', '-t', this.pane]); } catch {}
    this.launch(extraArgs);
  }

  private launch(extraArgs: string[] = []): void {
    const cols = this.o.cols ?? 80;
    const rows = this.o.rows ?? 24;
    const env = this.childEnv();
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    // No shell string anywhere: tmux receives an argv array, the working
    // directory is -c, and environment reaches the pane only via -e.
    // Because the socket is unique, this client starts the server, so
    // the server itself inherits only the whitelisted env above.
    try { this.tmux(['kill-session', '-t', this.pane]); } catch {}
    this.tmux([
      'new-session', '-d', '-s', this.pane,
      '-x', String(cols), '-y', String(rows),
      '-c', this.cwd,
      ...envArgs,
      process.execPath,
      // Preload the budget guard before the CLI (and its SDK) starts, so
      // every fetch in this process — main, retry and delegate alike —
      // shares the one session-local ledger. Only with budgetGuard.
      ...(this.o.budgetGuard ? ['--import', join(this.o.target, 'scripts/trial-budget-guard.mjs')] : []),
      join(this.o.target, 'src/cli.ts'),
      '--profile', join(this.root, 'profile.yaml'),
      '--dir', this.cwd,
      '--home', join(this.home, '.myos-e2e-home'),
      // Real recall only when the controlled fake `ov` is installed;
      // every other session keeps --no-memory (controlled comparisons).
      ...(this.o.fakeRecall ? [] : ['--no-memory']),
      ...extraArgs,
    ]);
    this.startedAt = Date.now();
  }

  retainPaneOnExit(): void {
    this.tmux(['set-option', '-p', '-t', this.pane, 'remain-on-exit', 'on']);
  }

  exitedCleanly(): boolean {
    return this.tmux(['display-message', '-p', '-t', this.pane, '#{pane_dead}:#{pane_dead_status}']).trim() === '1:0';
  }

  /** Exit status once the pane died; undefined while the process is alive. */
  exitStatus(): number | undefined {
    const raw = this.tmux(['display-message', '-p', '-t', this.pane, '#{pane_dead}:#{pane_dead_status}']).trim();
    const match = /^1:(\d+)$/.exec(raw);
    return match ? Number(match[1]) : undefined;
  }

  resize(cols: number, rows = 24): void {
    this.tmux(['resize-window', '-t', this.pane, '-x', String(cols), '-y', String(rows)]);
  }

  /** Type literal text (no Enter). */
  send(text: string): void {
    this.tmux(['send-keys', '-t', this.pane, '-l', '--', text]);
  }

  /** Send a key name (Enter, Escape, PageUp, ...). */
  key(k: string): void {
    this.tmux(['send-keys', '-t', this.pane, k]);
  }

  /** Type text then Enter. */
  submit(text: string): void {
    this.send(text);
    this.key('Enter');
  }

  /** Currently visible pane only (never the scrollback). */
  capture(): string {
    try {
      return this.tmux(['capture-pane', '-t', this.pane, '-p']);
    } catch {
      return '';
    }
  }

  /** Currently visible pane with SGR sequences kept (tmux -e), for display styling checks. */
  captureAnsi(): string {
    try {
      return this.tmux(['capture-pane', '-t', this.pane, '-p', '-e']);
    } catch {
      return '';
    }
  }

  /**
   * Poll the visible pane until pred() is true. `intervalMs` is recorded
   * with every sample so timing claims state their sampling honestly.
   */
  async waitFor(pred: (pane: string) => boolean, timeoutMs: number, what: string, intervalMs = 100): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      const pane = this.capture();
      if (pred(pane)) return;
      if (Date.now() - t0 > timeoutMs) {
        throw new Error(`timeout waiting for: ${what}\n--- pane (${this.o.cols ?? 80}x${this.o.rows ?? 24}) ---\n${pane}\n--- end ---`);
      }
      await sleep(intervalMs);
    }
  }

  /** Wall-clock seconds since start (mono-clock via Date.now for display only). */
  elapsed(): number {
    return (Date.now() - this.startedAt) / 1000;
  }

  /** Idempotent: safe to call before start(), twice, or after a failed start(). */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    // Ask the server for its socket file before killing it: kill-server
    // does not always unlink it, and a stale socket must not linger.
    let socketPath: string | undefined;
    try {
      socketPath = this.tmux(['display-message', '-p', '#{socket_path}']).trim() || undefined;
    } catch {}
    try {
      try { this.tmux(['kill-session', '-t', this.pane]); } catch {}
      // The socket is unique to this session, so killing its server
      // leaves no orphan tmux process behind.
      try { this.tmux(['kill-server']); } catch {}
    } finally {
      if (socketPath) { try { rmSync(socketPath, { force: true }); } catch {} }
      try {
        await this.o.upstream.close();
      } finally {
        if (existsSync(this.root)) rmSync(this.root, { recursive: true, force: true });
      }
    }
  }
}

export async function scriptedUpstream(scripts: ScriptEntry[]): Promise<FakeUpstream> {
  return startFakeUpstream(scripts);
}
