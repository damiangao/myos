#!/usr/bin/env node
/**
 * One-shot OTLP probe with process-level injection only.
 *
 * Why this tool exists: a fresh `myos` process only sees the OTLP
 * configuration that lives in its own process environment (or, in this
 * worktree, the private otel.env file). The user already has the
 * official Volc TLS access instructions (the same two `export` lines
 * repeated for Python and for TypeScript), but pasting them into chat,
 * typing them on a command line, exporting them in a shell, or writing
 * them to a file would put the apikey where it does not belong. So the
 * user pastes the whole official document into this tool's stdin (or
 * into its hidden terminal input) and this tool runs exactly one
 * `myos otel check` with the configuration injected into that child
 * process environment only. Nothing is persisted, nothing is printed,
 * and the secret never appears in argv, a shell string, a file, or a
 * log line written by this tool.
 *
 * Which `myos` runs: by default this worktree's own `src/cli.ts`
 * (this repo root, resolved from this script's path). The daily
 * installs entry was audited first and found unsafe for a
 * credential-bearing probe: its fetch follows redirects by default, so
 * a redirect to another origin carries the apikey/topic headers to
 * that origin (demonstrated with fake loopback servers), and it
 * routes the export through the global proxy agent. This worktree's
 * entry instead sets `redirect: 'error'` (never carry credentials onto
 * a redirect), adds the endpoint host to NO_PROXY for a direct
 * connection, and keeps TLS certificate verification on. Setting
 * MYOS_OTEL_CHECK_BIN overrides the command (for example `myos` for
 * the daily entry) as an explicit opt-in that reintroduces those old
 * risks; it is never required.
 *
 * Parsing rules (no eval, no shell, values are literal):
 * - Assignments are extracted from shell `export KEY=value`, Python
 *   `os.environ["KEY"] = value`, TypeScript `process.env.KEY = value`
 *   / `process.env["KEY"] = value`, and object-literal `KEY: value`
 *   forms. Every other line is ignored.
 * - Both keys must be present and every occurrence of a key must agree
 *   (headers are compared semantically as a header map, so spacing or
 *   order differences are fine; a real conflict is rejected).
 * - The endpoint must be exactly the official Shanghai endpoint
 *   https://tls-cn-shanghai.volces.com:4318/v1/traces.
 * - Headers must carry x-tls-otel-tracetopic, x-tls-otel-apikey and
 *   x-tls-otel-region, all non-empty and not placeholders; region
 *   must be cn-shanghai.
 * - The personal trace topic is never hardcoded here. When the
 *   caller sets MYOS_OTEL_EXPECTED_TOPIC in this tool's own process
 *   environment, the extracted topic must equal it exactly; without
 *   it, the topic is accepted only as the one designated identically
 *   by every copy in the pasted document.
 *
 * The child process is spawned with an argv of only `otel check` and
 * an environment built by buildChildEnv(): the two OTEL variables,
 * MYOS_OTEL_CONTENT=0 (never send content), MYOS_OTEL_ENABLED=1 for
 * this one probe, NODE_TLS_REJECT_UNAUTHORIZED removed (certificate
 * verification stays at the Node default, on), and the endpoint host
 * added to NO_PROXY for a direct connection. Error messages name
 * fields only and never echo an extracted value.
 *
 * Usage (stdin; the document is typed/pasted in the terminal, never
 * given to chat or placed on a command line):
 *   node scripts/otel-check-once.mjs
 * then paste the whole official document and finish with a line
 * containing only MYOS_OTEL_DOC_END (hidden input, no echo). Piped
 * stdin works the same way:
 *   node scripts/otel-check-once.mjs < doc
 * Exit codes: 0 probe sent, 2 input cancelled, 3 config rejected or
 * child could not start; otherwise the child exit code is propagated.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const OFFICIAL_ENDPOINT = 'https://tls-cn-shanghai.volces.com:4318/v1/traces';
export const OFFICIAL_HOST = 'tls-cn-shanghai.volces.com';
export const EXPECTED_REGION = 'cn-shanghai';

const ENDPOINT_KEY = 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT';
const HEADERS_KEY = 'OTEL_EXPORTER_OTLP_TRACES_HEADERS';
const TOPIC_HEADER = 'x-tls-otel-tracetopic';
const APIKEY_HEADER = 'x-tls-otel-apikey';
const REGION_HEADER = 'x-tls-otel-region';
const REQUIRED_HEADERS = [TOPIC_HEADER, APIKEY_HEADER, REGION_HEADER];
const MAX_DOC_BYTES = 64 * 1024;
const END_MARKER = 'MYOS_OTEL_DOC_END';

export class OtelDocError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OtelDocError';
  }
}

function unquoteValue(raw) {
  const value = raw.trim();
  if (!value) return undefined;
  const quote = value[0];
  if (quote === '"' || quote === "'" || quote === '`') {
    const end = value.indexOf(quote, 1);
    if (end < 0) return undefined;
    return value.slice(1, end);
  }
  const comment = value.search(/\s#/);
  return (comment >= 0 ? value.slice(0, comment) : value).trimEnd() || undefined;
}

// One line, one key: specific language forms first, shell form last.
// Quoted patterns capture group 2 (the value); the shell form captures
// group 1 and goes through unquoteValue so quotes/comments match the
// existing otel.env parser semantics. Values are data only: nothing
// here is executed, expanded, or sourced.
function matchForLine(line, key) {
  const quoted = [
    { re: new RegExp(`os\\.environ\\s*\\[\\s*(["'])${key}\\1\\s*\\]\\s*=\\s*(["'\`])(.*?)\\2`), group: 3 },
    { re: new RegExp(`process\\.env\\s*\\.\\s*${key}\\s*=\\s*(["'\`])(.*?)\\1`), group: 2 },
    { re: new RegExp(`process\\.env\\s*\\[\\s*(["'])${key}\\1\\s*\\]\\s*=\\s*(["'\`])(.*?)\\2`), group: 3 },
    { re: new RegExp(`["']${key}["']\\s*:\\s*(["'\`])(.*?)\\1`), group: 3 },
    { re: new RegExp(`\\b${key}\\s*:\\s*(["'\`])(.*?)\\1`), group: 2 },
  ];
  for (const { re, group } of quoted) {
    const m = re.exec(line);
    if (m) return m[group];
  }
  const shell = new RegExp(`^(?:export\\s+)?${key}\\s*=\\s*(.+)$`).exec(line);
  if (shell) return unquoteValue(shell[1]);
  return undefined;
}

function parseHeaders(raw) {
  const map = {};
  for (const part of raw.split(',')) {
    const pair = part.trim();
    if (!pair) throw new OtelDocError(`${HEADERS_KEY}: malformed header list`);
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new OtelDocError(`${HEADERS_KEY}: malformed header list`);
    const name = pair.slice(0, eq).trim().toLowerCase();
    const value = pair.slice(eq + 1).trim();
    if (!name) throw new OtelDocError(`${HEADERS_KEY}: malformed header list`);
    if (name in map && map[name] !== value) {
      throw new OtelDocError(`${HEADERS_KEY}: conflicting header ${name}`);
    }
    map[name] = value;
  }
  return map;
}

function sameHeaderMap(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

function isPlaceholder(value) {
  return !value || /\s/.test(value) || value.includes('...') || value.includes('<') || value.includes('>');
}

/**
 * Extract and validate the two OTLP values from a pasted official
 * document. Throws OtelDocError naming fields only; never echoes a
 * value. expectedTopic, when given, is the caller-designated topic
 * (from MYOS_OTEL_EXPECTED_TOPIC) and must match exactly.
 */
export function extractOtelConfigFromDoc(text, opts = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) {
    throw new OtelDocError('input missing or too large');
  }
  const endpointValues = [];
  const headerValues = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const endpoint = matchForLine(line, ENDPOINT_KEY);
    if (endpoint !== undefined) endpointValues.push(endpoint);
    const headers = matchForLine(line, HEADERS_KEY);
    if (headers !== undefined) headerValues.push(headers);
  }
  if (!endpointValues.length) throw new OtelDocError(`${ENDPOINT_KEY}: missing`);
  if (!headerValues.length) throw new OtelDocError(`${HEADERS_KEY}: missing`);
  if (new Set(endpointValues).size > 1) throw new OtelDocError(`${ENDPOINT_KEY}: copies conflict`);
  const maps = headerValues.map((raw) => parseHeaders(raw));
  for (const map of maps.slice(1)) {
    if (!sameHeaderMap(maps[0], map)) throw new OtelDocError(`${HEADERS_KEY}: copies conflict`);
  }
  const endpoint = endpointValues[0];
  if (endpoint !== OFFICIAL_ENDPOINT) throw new OtelDocError(`${ENDPOINT_KEY}: not the official Shanghai endpoint`);
  const headerMap = maps[0];
  for (const name of REQUIRED_HEADERS) {
    if (!(name in headerMap)) throw new OtelDocError(`${HEADERS_KEY}: missing ${name}`);
    if (isPlaceholder(headerMap[name])) throw new OtelDocError(`${HEADERS_KEY}: invalid ${name}`);
  }
  if (headerMap[REGION_HEADER] !== EXPECTED_REGION) {
    throw new OtelDocError(`${HEADERS_KEY}: ${REGION_HEADER} is not ${EXPECTED_REGION}`);
  }
  const expectedTopic = typeof opts.expectedTopic === 'string' ? opts.expectedTopic.trim() : '';
  if (expectedTopic && headerMap[TOPIC_HEADER] !== expectedTopic) {
    throw new OtelDocError(`${HEADERS_KEY}: ${TOPIC_HEADER} does not match the designated topic`);
  }
  return { endpoint, headers: headerValues[0], headerMap };
}

function addNoProxyHost(value) {
  const parts = String(value ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === OFFICIAL_HOST)) parts.push(OFFICIAL_HOST);
  return parts.join(',');
}

/**
 * Environment for the one child probe: parent environment plus the
 * validated config, with content sending forced off, certificate
 * verification forced back to the default (on), and a direct
 * connection for the endpoint host. The secret lives only here, as a
 * process environment entry for that child.
 */
export function buildChildEnv(parentEnv, cfg) {
  const env = { ...parentEnv };
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  env[ENDPOINT_KEY] = cfg.endpoint;
  env[HEADERS_KEY] = cfg.headers;
  env.MYOS_OTEL_CONTENT = '0';
  env.MYOS_OTEL_ENABLED = '1';
  env.NO_PROXY = addNoProxyHost(env.NO_PROXY);
  env.no_proxy = addNoProxyHost(env.no_proxy);
  return env;
}

/**
 * The `otel check` command to run. Default is this worktree's own
 * entry (node src/cli.ts); MYOS_OTEL_CHECK_BIN is an explicit
 * opt-in override (for example the daily `myos` entry).
 */
export function resolveCheckTarget(env, repoRoot) {
  const override = typeof env.MYOS_OTEL_CHECK_BIN === 'string' ? env.MYOS_OTEL_CHECK_BIN.trim() : '';
  if (override) return { command: override, args: ['otel', 'check'] };
  return { command: process.execPath, args: [join(repoRoot, 'src', 'cli.ts'), 'otel', 'check'] };
}

function readPipedDoc() {
  const text = readFileSync(0, 'utf8');
  if (Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) throw new OtelDocError('input too large');
  return text;
}

// Hidden terminal input: raw mode means the terminal driver does not
// echo, and this function never writes the accumulated text anywhere.
// Ends on Ctrl-D, or on a line containing only the end marker.
function readHiddenDoc() {
  if (typeof process.stdin.setRawMode !== 'function') return readPipedDoc();
  process.stderr.write(`Paste the whole official document, then a line containing only ${END_MARKER} to finish (input is hidden).\n`);
  return new Promise((resolve, reject) => {
    let buffer = '';
    let line = '';
    let escaping = false;
    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      try { process.stdin.setRawMode(false); } catch { /* already restored */ }
      process.stdin.pause();
    };
    const finish = () => { cleanup(); resolve(buffer); };
    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (escaping) {
          if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '~') escaping = false;
          continue;
        }
        if (ch === '\x1b') { escaping = true; continue; }
        if (ch === '\x03') { cleanup(); reject(new Error('cancelled')); return; }
        if (ch === '\x04') { finish(); return; }
        if (ch === '\r' || ch === '\n') {
          if (line.trim() === END_MARKER) { finish(); return; }
          if (ch === '\n' || !buffer.endsWith('\n')) buffer += '\n';
          line = '';
          continue;
        }
        if (ch === '\x7f' || ch === '\x08') {
          buffer = buffer.slice(0, -1);
          line = line.slice(0, -1);
          continue;
        }
        buffer += ch;
        line += ch;
        if (Buffer.byteLength(buffer, 'utf8') > MAX_DOC_BYTES) { cleanup(); reject(new OtelDocError('input too large')); return; }
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

async function main() {
  let text;
  try {
    text = process.stdin.isTTY ? await readHiddenDoc() : readPipedDoc();
  } catch (e) {
    process.stderr.write(`拒绝：${e instanceof OtelDocError ? e.message : 'input cancelled'}\n`);
    return 2;
  }
  let cfg;
  try {
    cfg = extractOtelConfigFromDoc(text, { expectedTopic: process.env.MYOS_OTEL_EXPECTED_TOPIC });
  } catch (e) {
    process.stderr.write(`拒绝：${e.message}\n`);
    return 3;
  }
  text = null;
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const target = resolveCheckTarget(process.env, repoRoot);
  const childEnv = buildChildEnv(process.env, cfg);
  process.stderr.write('Config validated (official Shanghai endpoint, all headers present); running myos otel check with process-level injection only.\n');
  const exitCode = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(target.command, target.args, { env: childEnv, stdio: 'inherit', shell: false });
    } catch {
      resolve(3);
      return;
    }
    cfg = null;
    child.on('error', () => resolve(3));
    child.on('close', (code) => resolve(typeof code === 'number' ? code : 1));
  });
  return exitCode;
}

const isMain = process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exit(await main());
}
