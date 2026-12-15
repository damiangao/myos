/**
 * Build pi-ai's Models collection from the profile (spec/harness.md §3).
 * Three sources: built-in providers (deepseek/minimax), direct relays (baseUrl + protocol), and faux (tests).
 * Credential order: profile.apiKeyEnv > <PROVIDER>_API_KEY > ~/.pi/agent/auth.json. Keys never enter the repo or logs.
 */
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createModels, createProvider, envApiKeyAuth, type Models } from '@earendil-works/pi-ai';
import { builtinProviders, getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import * as anthropicApi from '@earendil-works/pi-ai/api/anthropic-messages';
import * as openaiApi from '@earendil-works/pi-ai/api/openai-completions';
import type { ModelRef, Profile } from './profile.ts';

export function readKey(ref: ModelRef): string | undefined {
  if (ref.apiKeyEnv && process.env[ref.apiKeyEnv]) return process.env[ref.apiKeyEnv];
  const envName = `${ref.provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
  if (process.env[envName]) return process.env[envName];
  const authFile = join(homedir(), '.pi', 'agent', 'auth.json');
  if (existsSync(authFile)) {
    try {
      const auth = JSON.parse(readFileSync(authFile, 'utf8')) as Record<string, { key?: string }>;
      if (auth[ref.provider]?.key) return auth[ref.provider].key;
    } catch { /* 忽略损坏的 auth.json */ }
  }
  return undefined;
}

function allRefs(p: Profile): ModelRef[] {
  const out: ModelRef[] = [];
  for (const t of ['weak', 'strong', 'local'] as const) {
    const m = p.tiers[t];
    if (m) out.push(m);
  }
  out.push(p.judge);
  if (p.judge_calibrate) out.push(p.judge_calibrate);
  for (const r of Object.values(p.models ?? {})) out.push(r);
  return out;
}

/**
 * Relay model entry: **metadata comes from the pi-ai catalog first**, overriding only provider / baseUrl / protocol.
 *
 * Why: the catalog carries the same model id's price, context window, output cap, and level map.
 * Hand-writing those fields produced cost 0, a 200K window, and missing max levels for Sol/Opus.
 * Only models absent from the catalog (self-hosted) fall back to conservative defaults.
 */
function relayModel(ref: ModelRef) {
  // Order matters: the same id exists under several providers (azure mirrors openai's models),
  // and picking azure's entry brings azure-only compat that changes behavior.
  const order = ['openai', 'anthropic', 'google', 'deepseek', 'xai', 'mistral'];
  const ids = [...order, ...builtinProviders().map((p) => p.id).filter((id) => !order.includes(id))];
  const fromCatalog = ids
    .map((id) => { try { return getBuiltinModel(id as any, ref.model as any); } catch { return undefined; } })
    .find(Boolean) as any;

  const anthropic = ref.protocol === 'anthropic' || fromCatalog?.api === 'anthropic-messages';
  // Unknown relay IDs must not inherit the SDK's generic effort list.
  const allowed = new Set(ref.thinkingLevels ?? []);
  allowed.add(ref.thinking ?? 'off');
  const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  const base = fromCatalog ?? {
    reasoning: levels.some(l => l !== 'off' && allowed.has(l)),
    thinkingLevelMap: Object.fromEntries(levels.map(l => [l, allowed.has(l) ? (l === 'off' ? undefined : l) : null])),
    input: ['text'],
    output: ['text'],
    contextWindow: 200_000,
    maxTokens: 16_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  return {
    ...base,
    type: 'chat',
    id: ref.model,
    name: fromCatalog?.name ?? ref.model,
    provider: ref.provider,
    // Only the two protocols we implement; catalog api ids such as openai-responses do not apply to relays
    api: anthropic ? 'anthropic-messages' : 'openai-completions',
    baseUrl: ref.baseUrl,
    // A context window declared in the profile wins (e.g. narrowed to a pricing boundary)
    ...(ref.contextWindow ? { contextWindow: ref.contextWindow } : {}),
    // Passed to pi-ai, which merges these into the request body (OpenRouter provider routing)
    ...(ref.samplingParams ? { samplingParams: ref.samplingParams } : {}),
  } as any;
}

/**
 * In-memory credential store: hand the provider keys declared by the profile to pi-ai.
 * Nothing is written to disk or logged; the source stays the environment or ~/.pi/agent/auth.json.
 */
function makeCredentialStore(keys: Map<string, string>) {
  return {
    async read(id: string) {
      const key = keys.get(id);
      return key ? { type: 'api_key' as const, key } : undefined;
    },
    async list() {
      return [...keys.keys()].map((providerId) => ({ providerId, type: 'api_key' as const }));
    },
    async modify(id: string, fn: (v: any) => any) {
      const next = await fn(keys.has(id) ? { type: 'api_key', key: keys.get(id) } : undefined);
      if (next?.key) keys.set(id, next.key);
      return next;
    },
    async delete(id: string) { keys.delete(id); },
  } as any;
}

/** Unregistered providers with the reason (missing key / unsupported protocol), for actionable errors instead of "model not found" */
const unavailable = new WeakMap<object, Map<string, string>>();

export function explainUnavailable(models: Models, provider: string): string | undefined {
  return unavailable.get(models)?.get(provider);
}

export function buildModels(profile: Profile): Models {
  // buildModels is a library function: it must never touch the global fetch
  // dispatcher. Env-proxy setup is owned by the standalone CLI entry
  // (configureCliProxy in src/cli.ts), so embedders keep their own dispatcher.
  const missing = new Map<string, string>();
  const refs0 = allRefs(profile);
  const keys = new Map<string, string>();
  for (const r of refs0) {
    // Relays too: their auth resolves a stored credential before env vars, so a key in auth.json works without exporting it
    const k = readKey(r);
    if (k) keys.set(r.provider, k);
  }
  const models = createModels({ credentials: makeCredentialStore(keys) });
  unavailable.set(models, missing);
  const refs = allRefs(profile);

  // 1) Built-in providers: registered on demand
  const builtinIds = new Set(builtinProviders().map((p) => p.id));
  const needBuiltin = new Set(refs.filter((r) => !r.baseUrl && builtinIds.has(r.provider)).map((r) => r.provider));
  for (const p of builtinProviders()) {
    if (needBuiltin.has(p.id)) models.setProvider(p);
  }

  // 2) Direct relays: one provider per id, with every model the profile maps onto it
  //    (weak and strong may share nexus-codex; registering twice would drop the first model list)
  const relays = new Map<string, ModelRef[]>();
  for (const ref of refs.filter((r) => r.baseUrl)) {
    const group = relays.get(ref.provider) ?? [];
    group.push(ref);
    relays.set(ref.provider, group);
  }
  for (const [id, group] of relays) {
    const ref = group[0]!;
    const key = readKey(ref);
    if (!key) {
      // Do not fail globally: using only the weak tier should not be blocked by the strong tier's key
      missing.set(ref.provider, `缺密钥：请设置 ${ref.apiKeyEnv ?? ref.provider.toUpperCase() + '_API_KEY'}`);
      continue;
    }
    const anthropic = ref.protocol === 'anthropic';
    const byModel = new Map<string, ModelRef>();
    for (const entry of group) {
      const prior = byModel.get(entry.model);
      if (prior?.thinkingLevels && entry.thinkingLevels) {
        const canonical = (levels: string[]) => [...new Set(levels)].sort().join(',');
        if (canonical(prior.thinkingLevels) !== canonical(entry.thinkingLevels)) {
          throw new Error('同一模型的 thinkingLevels 配置冲突：' + id + '/' + entry.model);
        }
      }
      if (!prior || (!prior.thinkingLevels && entry.thinkingLevels)) byModel.set(entry.model, entry);
    }
    const uniqueModels = [...byModel.values()].map(entry => {
      const aliases = group.filter(r => r.model === entry.model);
      const defaults = aliases.map(r => r.thinking ?? 'off');
      // An omitted thinking is implicit off, not "no requirement": a [high]-only model would clamp off up to high.
      if (entry.thinkingLevels && aliases.some(r => !entry.thinkingLevels!.includes(r.thinking ?? 'off'))) {
        throw new Error('同一模型的 thinkingLevels 配置冲突：' + id + '/' + entry.model);
      }
      return relayModel({ ...entry, thinkingLevels: entry.thinkingLevels ?? defaults });
    });
    const provider = createProvider({
      id,
      name: id,
      auth: { apiKey: envApiKeyAuth(`${id} key`, [ref.apiKeyEnv ?? `${id.toUpperCase()}_API_KEY`]) },
      models: uniqueModels,
      api: (anthropic
        ? { 'anthropic-messages': anthropicApi }
        : { 'openai-completions': openaiApi }) as any,
    } as any);
    models.setProvider(provider);
  }
  return models;
}

export function modelRefToModel(models: Models, ref: ModelRef): any {
  const m = models.getModel(ref.provider, ref.model);
  if (!m) throw new Error(`profile 里的模型不存在：${ref.provider}/${ref.model}`);
  return JSON.parse(JSON.stringify(m));
}
