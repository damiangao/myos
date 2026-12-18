/**
 * OTLP config loading: process environment first, then a user-private file,
 * never interactive.
 *
 * Why not a secret store: a persistent store would need a system prompt
 * (an unlock dialog or helper tool) on the startup and ask() paths, which
 * must never block or pop up. So configuration comes only from:
 * - The current process environment:
 *   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / _HEADERS (both required).
 * - Otherwise, `<MYOS_HOME>/otel.env` (default `~/.myos/otel.env`): an
 *   already-existing plain KEY=VALUE file. Only the two whitelist keys
 *   above are parsed; every other line is ignored, values are taken
 *   literally (no shell, no expansion, no sourcing), and the project
 *   cwd is never searched for a config file.
 *
 * Precedence (no mixing): a complete process env wins over the file; any
 * endpoint/headers present in the process env (even only one of them)
 * means the file is not consulted at all, so a half-set env is reported
 * as a config problem instead of being completed from the file.
 * `MYOS_OTEL_ENABLED=0` in the process env is a kill switch above both
 * sources. Missing config means no export (default off).
 *
 * The file is accepted only as a regular file owned by the current user
 * with no group/other permissions (0600); symlinks are rejected. A file
 * cannot enable MYOS_OTEL_CONTENT (not on the whitelist), so loading it
 * never turns on sending prompt/output text. Config errors never echo
 * header values. No secret is ever written to disk by this module.
 * TLS certificate verification is the Node/undici default and is never
 * weakened here: no insecure agent, no NODE_TLS_REJECT_UNAUTHORIZED.
 */
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configFromEnv, type OtlpConfig } from './otlp.ts';

export type OtelConfigSource = 'env' | 'file' | 'none';

const ENDPOINT_KEY = 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT';
const HEADERS_KEY = 'OTEL_EXPORTER_OTLP_TRACES_HEADERS';
const WHITELIST = new Set([ENDPOINT_KEY, HEADERS_KEY]);
const MAX_FILE_BYTES = 64 * 1024;

const nonEmpty = (v: string | undefined): v is string => typeof v === 'string' && v.length > 0;

/**
 * Path of the private config file for this environment, or undefined when
 * the environment carries no home at all. An explicitly passed env without
 * MYOS_HOME/HOME deliberately does NOT fall back to the real home, so
 * isolated tests can never touch the user's real `~/.myos/otel.env`; the
 * no-argument (process env) call does fall back to `~/.myos`.
 */
export function otelConfigFilePath(env?: NodeJS.ProcessEnv): string | undefined {
  const fromProcess = env === undefined;
  const e = env ?? process.env;
  if (nonEmpty(e.MYOS_HOME)) return join(e.MYOS_HOME!, 'otel.env');
  if (nonEmpty(e.HOME)) return join(e.HOME!, '.myos', 'otel.env');
  if (fromProcess) return join(homedir(), '.myos', 'otel.env');
  return undefined;
}

/**
 * Pure parse of an otel.env body: KEY=VALUE lines only (an optional
 * `export ` prefix, surrounding quotes, blank lines and `#` comments are
 * accepted). Only the endpoint/headers whitelist is returned; anything
 * else — including MYOS_OTEL_CONTENT / MYOS_OTEL_ENABLED — is ignored.
 * Values are literal: `$()`, backticks and `$VAR` are never expanded or
 * executed. A later duplicate key wins.
 */
export function parseOtelEnvFile(text: string): Partial<Record<string, string>> {
  const out: Record<string, string> = {};
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  for (const rawLine of body.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/^export\s+/, '');
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    if (!WHITELIST.has(key)) continue;
    let value = m[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2) {
      const end = value.indexOf(quote, 1);
      value = end >= 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trimEnd();
    }
    out[key] = value;
  }
  return out;
}

/**
 * Read the private config file without ever following a symlink: the path
 * must lstat as a non-symlink regular file owned by this user with mode
 * 0600 (no group/other bits), and is then opened O_NOFOLLOW + re-checked
 * with fstat. Any doubt returns undefined (no config, no error text).
 */
function readOtelEnvFile(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return undefined;
    if ((st.mode & 0o077) !== 0) return undefined;
    if (st.size > MAX_FILE_BYTES) return undefined;
    const noFollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const fd = openSync(path, fsConstants.O_RDONLY | noFollow);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) return undefined;
      if ((fst.mode & 0o077) !== 0) return undefined;
      const chunks: Buffer[] = [];
      const buf = Buffer.alloc(8192);
      let total = 0;
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, total);
        if (n <= 0) break;
        total += n;
        if (total > MAX_FILE_BYTES) return undefined;
        chunks.push(buf.subarray(0, n));
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function buildConfig(endpoint: string, rawHeaders: string, env: NodeJS.ProcessEnv): OtlpConfig {
  const headers: Record<string, string> = {};
  for (const pair of rawHeaders.split(',')) {
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    headers[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return {
    endpoint,
    headers,
    serviceName: env.OTEL_SERVICE_NAME ?? 'myos',
    sendContent: env.MYOS_OTEL_CONTENT === '1',
    timeoutMs: Number(env.MYOS_OTEL_TIMEOUT_MS ?? 3000),
  };
}

/** Half-set env (endpoint XOR headers): an env config problem, not "unset". */
function partialEnvConfig(env: NodeJS.ProcessEnv): OtlpConfig | undefined {
  const endpoint = env[ENDPOINT_KEY];
  const rawHeaders = env[HEADERS_KEY];
  const hasEndpoint = nonEmpty(endpoint);
  const hasHeaders = nonEmpty(rawHeaders);
  if (hasEndpoint === hasHeaders) return undefined;
  return buildConfig(hasEndpoint ? endpoint! : '', hasHeaders ? rawHeaders! : '', env);
}

function configFromFile(env: NodeJS.ProcessEnv, filePath: string | undefined): OtlpConfig | undefined {
  if (!filePath) return undefined;
  const text = readOtelEnvFile(filePath);
  if (text === undefined) return undefined;
  const parsed = parseOtelEnvFile(text);
  const endpoint = parsed[ENDPOINT_KEY];
  const rawHeaders = parsed[HEADERS_KEY];
  if (!nonEmpty(endpoint) && !nonEmpty(rawHeaders)) return undefined;
  // Non-secret process-env settings (service name, timeout, explicit
  // content opt-in) still apply; the file itself can only supply the two
  // whitelist values, so it can never enable content on its own.
  return buildConfig(endpoint ?? '', rawHeaders ?? '', env);
}

function loadWithSource(
  env: NodeJS.ProcessEnv | undefined,
): { cfg: OtlpConfig | undefined; source: OtelConfigSource } {
  const e = env ?? process.env;
  if (e.MYOS_OTEL_ENABLED === '0') return { cfg: undefined, source: 'none' };
  if (nonEmpty(e[ENDPOINT_KEY]) || nonEmpty(e[HEADERS_KEY])) {
    const fromEnv = configFromEnv(e);
    if (fromEnv) return { cfg: fromEnv, source: 'env' };
    return { cfg: partialEnvConfig(e), source: 'env' };
  }
  const cfg = configFromFile(e, otelConfigFilePath(env));
  return cfg ? { cfg, source: 'file' } : { cfg: undefined, source: 'none' };
}

/**
 * Load the OTLP config: complete process env, else the private
 * `otel.env` file, else undefined (no export). Never spawns a subprocess,
 * never prompts, never touches a secret store — safe on every path that
 * calls it (status, check, session export and proxy bypass alike).
 */
export function loadOtelConfig(
  env?: NodeJS.ProcessEnv,
): OtlpConfig | undefined {
  return loadWithSource(env).cfg;
}

export function otelConfigSource(
  env?: NodeJS.ProcessEnv,
): OtelConfigSource {
  return loadWithSource(env).source;
}

/** Hostname of the OTLP endpoint, for proxy bypass. Undefined when unparseable. */
export function otelEndpointHost(cfg: OtlpConfig | undefined): string | undefined {
  if (!cfg) return undefined;
  try { return new URL(cfg.endpoint).hostname || undefined; } catch { return undefined; }
}

/**
 * OTLP exports default to a direct connection: the global proxy agent is
 * for model traffic, and a proxy that blocks the trace port silently eats
 * traces. Adds the endpoint host to NO_PROXY. MYOS_OTEL_USE_PROXY=1 opts
 * back into going through the proxy (reversible, in-process only).
 */
export function withOtelNoProxy(noProxy: string | undefined, cfg: OtlpConfig | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.MYOS_OTEL_USE_PROXY === '1') return noProxy;
  const host = otelEndpointHost(cfg);
  if (!host) return noProxy;
  const parts = (noProxy ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === host.toLowerCase())) parts.push(host);
  return parts.join(',');
}
