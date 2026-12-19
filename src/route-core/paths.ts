/**
 * Host-neutral default paths (Card 1). Only environment-shaped inputs are
 * read, so hosts and tests can pin every location explicitly.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface PathEnv {
  HOME?: string;
  XDG_CONFIG_HOME?: string;
  XDG_DATA_HOME?: string;
}

function homeOf(env: PathEnv): string {
  return env.HOME ?? homedir();
}

/** Default policy location: $XDG_CONFIG_HOME/model-router/policy.yaml. */
export function defaultPolicyPath(env: PathEnv = process.env as PathEnv): string {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'model-router', 'policy.yaml');
  return join(homeOf(env), '.config', 'model-router', 'policy.yaml');
}

/** Default quota ledger location: $XDG_DATA_HOME/model-router/quota.sqlite. */
export function defaultStatePath(env: PathEnv = process.env as PathEnv): string {
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, 'model-router', 'quota.sqlite');
  return join(homeOf(env), '.local', 'share', 'model-router', 'quota.sqlite');
}

/** Aliases kept for hosts that speak of a "ledger" or "state" path. */
export const defaultLedgerPath = defaultStatePath;
export const defaultQuotaPath = defaultStatePath;
