/** Node implementation registry. L03 only needs fake impls: they prove scheduling, not model ability. */
export interface ImplContext {
  state: Record<string, unknown>;
  with: Record<string, unknown>;
  /** Tier declared by the node (strong|weak|local); falls back to recipe.harness.tier */
  tier?: string;
  /** True when tier came from the node itself, not the recipe harness default. */
  tierExplicit?: boolean;
  /** Runtime context: models, profile, home, cwd (needed by agent-like impls) */
  ctx?: unknown;
}
export interface Impl {
  name: string;
  version: number;
  run(ctx: ImplContext): Promise<Record<string, unknown>>;
}

const registry = new Map<string, Impl>();

export function register(impl: Impl): void {
  registry.set(`${impl.name}@${impl.version}`, impl);
}
export function get(uses: string): Impl | undefined {
  return registry.get(uses);
}

// --- L03 fake impls ---
register({ name: 'test.echo', version: 1, async run({ with: w }) { return { out: String(w.value ?? '') }; } });
register({ name: 'test.upper', version: 1, async run({ with: w }) { return { out: String(w.value ?? '').toUpperCase() }; } });
register({ name: 'test.fail', version: 1, async run() { throw new Error('故意失败'); } });
