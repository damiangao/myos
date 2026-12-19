/**
 * Explicit, scoped user consent for free candidates in the standalone Pi
 * extension.
 *
 * A grant is stored per working directory and route name inside the agent
 * directory ("model-routing/consent.json"). The environment variable
 * PI_ROUTE_FREE_CONSENT=1 counts as an explicit grant for every route of the
 * current directory, and /routes deny-free writes a scoped revocation that
 * wins over that environment grant until a new explicit grant clears it.
 * Absence, "0", unclear provenance, and corrupt files all fail closed.
 * Grants are user actions only: the existence of a free model, an example
 * policy, or a previously successful call never creates one.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONSENT_ENV = 'PI_ROUTE_FREE_CONSENT';
const FILE = 'consent.json';

export interface ConsentGrant {
  scope: string;
  route: string;
  grantedAt: string;
}

export interface ConsentRevocation {
  scope: string;
  route: string;
  revokedAt: string;
}

export interface ConsentFile {
  version: 1;
  grants: ConsentGrant[];
  revocations?: ConsentRevocation[];
}

function isConsentFile(value: unknown): value is ConsentFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const f = value as { version?: unknown; grants?: unknown; revocations?: unknown };
  if (f.version !== 1 || !Array.isArray(f.grants)) return false;
  const grantsOk = f.grants.every((g) => {
    if (!g || typeof g !== 'object') return false;
    const grant = g as { scope?: unknown; route?: unknown; grantedAt?: unknown };
    return typeof grant.scope === 'string' && typeof grant.route === 'string' && typeof grant.grantedAt === 'string';
  });
  if (!grantsOk) return false;
  if (f.revocations === undefined) return true;
  if (!Array.isArray(f.revocations)) return false;
  return f.revocations.every((r) => {
    if (!r || typeof r !== 'object') return false;
    const rev = r as { scope?: unknown; route?: unknown; revokedAt?: unknown };
    return typeof rev.scope === 'string' && typeof rev.route === 'string' && typeof rev.revokedAt === 'string';
  });
}

export type ConsentFileStatus = 'ok' | 'missing' | 'invalid';

export interface ConsentFileRead {
  status: ConsentFileStatus;
  file?: ConsentFile;
}

/**
 * Read the consent file distinguishing three outcomes: no file yet
 * ('missing'), a readable well-formed file ('ok'), or a file that exists
 * but is unreadable/corrupt ('invalid'). Only 'missing' may fall back to
 * an environment grant; an 'invalid' file fails closed so a revocation
 * hidden by corruption cannot be re-enabled by the environment.
 */
export function readConsentFileStatus(consentDir: string): ConsentFileRead {
  let raw: string;
  try {
    raw = readFileSync(join(consentDir, FILE), 'utf8');
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    return { status: code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isConsentFile(parsed)) return { status: 'invalid' };
    return {
      status: 'ok',
      file: {
        version: 1,
        grants: parsed.grants,
        ...(parsed.revocations !== undefined ? { revocations: parsed.revocations } : {}),
      },
    };
  } catch {
    return { status: 'invalid' };
  }
}

/** Read the consent file; undefined means missing, corrupt, or unsafe. */
export function readConsentFile(consentDir: string): ConsentFile | undefined {
  const read = readConsentFileStatus(consentDir);
  return read.status === 'ok' ? read.file : undefined;
}

function writeConsentFile(consentDir: string, file: ConsentFile): void {
  mkdirSync(consentDir, { recursive: true });
  writeFileSync(join(consentDir, FILE), `${JSON.stringify(file, null, 2)}\n`, 'utf8');
}

/**
 * Load the consent file for a write. A corrupt/unreadable file is never
 * treated as empty: overwriting it would silently drop revocations hidden
 * by the corruption (e.g. a revoke for route A lost when route B is
 * granted), so writes refuse and leave the bytes untouched for repair.
 */
function readConsentFileForWrite(consentDir: string): ConsentFile {
  const read = readConsentFileStatus(consentDir);
  if (read.status === 'invalid') {
    throw new Error(`consent file ${join(consentDir, FILE)} is corrupt or unreadable; refusing to overwrite it (repair or remove it manually, then retry)`);
  }
  return read.file ?? { version: 1 as const, grants: [] };
}

/** Whether this directory and route may use a free candidate right now. */
export function hasFreeConsent(
  consentDir: string,
  cwd: string,
  route: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const read = readConsentFileStatus(consentDir);
  if (read.status === 'invalid') return false;
  if (read.file?.revocations?.some((r) => r.scope === cwd && r.route === route)) return false;
  if (env[CONSENT_ENV] === '1') return true;
  if (!read.file) return false;
  return read.file.grants.some((g) => g.scope === cwd && g.route === route);
}

export function grantFreeConsent(consentDir: string, cwd: string, route: string, at: Date = new Date()): void {
  const file = readConsentFileForWrite(consentDir);
  const grants = file.grants.filter((g) => !(g.scope === cwd && g.route === route));
  grants.push({ scope: cwd, route, grantedAt: at.toISOString() });
  const revocations = (file.revocations ?? []).filter((r) => !(r.scope === cwd && r.route === route));
  writeConsentFile(consentDir, { version: 1, grants, revocations });
}

export function revokeFreeConsent(consentDir: string, cwd: string, route: string, at: Date = new Date()): void {
  const file = readConsentFileForWrite(consentDir);
  const revocations = (file.revocations ?? []).filter((r) => !(r.scope === cwd && r.route === route));
  revocations.push({ scope: cwd, route, revokedAt: at.toISOString() });
  writeConsentFile(consentDir, {
    version: 1,
    grants: file.grants.filter((g) => !(g.scope === cwd && g.route === route)),
    revocations,
  });
}
