/** Scheduling and execution: dependencies follow references; nodes run in order and append-only events are written (spec/event-model.md) */
import { randomUUID } from 'node:crypto';
import type { Recipe } from '../core/schema.ts';
import { dependenciesOf, topoOrder } from '../core/parse.ts';
import { EventStore, type Event } from '../store/events.ts';
import { get } from './impls.ts';
import { evalWhen, resolveValue, type State } from './resolve.ts';

export interface RunResult {
  run_id: string;
  status: 'ok' | 'failed';
  out: Record<string, unknown>;
  events: Event[];
  cost: { calls: number };
}

export async function runRecipe(
  recipe: Recipe,
  input: State,
  store: EventStore,
  opts: { correlationId?: string; runtime?: unknown } = {},
): Promise<RunResult> {
  const run_id = `r-${randomUUID().slice(0, 8)}`;
  const correlation = opts.correlationId ?? `c-${randomUUID().slice(0, 8)}`;
  const emit = (type: Event['type'], payload: Record<string, unknown>, node_id?: string) =>
    store.append({ type, run_id, correlation_id: correlation, node_id, payload });

  emit('run.started', { recipe_id: recipe.id, recipe_version: recipe.format, out_decl: Object.keys(recipe.out) });

  const deps = dependenciesOf(recipe);
  const order = topoOrder(recipe.nodes.map((n) => n.id), deps);
  if (!order) throw new Error('存在循环依赖，无法调度');

  const state: State = { ...input };
  const events: Event[] = [];
  let calls = 0;

  for (const nodeId of order) {
    const node = recipe.nodes.find((n) => n.id === nodeId)!;
    const withResolved: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node.with)) withResolved[k] = resolveValue(v, state);

    if (!evalWhen(node.when, state)) {
      events.push(emit('node.skipped', { reason: `when=false: ${node.when}` }, node.id));
      for (const o of node.outputs) delete state[o];
      continue;
    }

    const impl = get(node.uses);
    events.push(emit('node.started', { uses: node.uses, tier: node.tier ?? recipe.harness.tier ?? null, resolved_with: withResolved }, node.id));

    if (!impl) {
      events.push(emit('node.failed', { error: { kind: 'missing_impl', message: `未注册的实现 ${node.uses}` } }, node.id));
      break;
    }

    const t0 = Date.now();
    try {
      const out = await impl.run({ state, with: withResolved, tier: node.tier ?? (recipe.harness.tier as string | undefined), tierExplicit: node.tier !== undefined, ctx: opts.runtime });
      calls += 1;
      // Contract: a single-output impl returns { out }; a multi-output impl returns keys matching `outputs`
      const mapped: Record<string, unknown> =
        node.outputs.length === 1 && 'out' in out ? { [node.outputs[0]]: out.out } : out;
      const missing = node.outputs.filter((o) => !(o in mapped));
      if (missing.length) {
        events.push(emit('node.failed', { error: { kind: 'missing_output', message: `impl 未返回 ${missing.join(',')}` } }, node.id));
        break;
      }
      for (const o of node.outputs) state[o] = mapped[o];
      events.push(emit('node.succeeded', {
        output: out, duration_ms: Date.now() - t0,
        usage: { model: null, in: 0, out: 0, cost: 0, cached: false, usage_estimated: true },
      }, node.id));
    } catch (e) {
      events.push(emit('node.failed', { error: { kind: 'impl_error', message: (e as Error).message } }, node.id));
      break;
    }
  }

  const failed = events.some((e) => e.type === 'node.failed');
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(recipe.out)) out[k] = resolveValue(v, state);
  events.push(emit('run.finished', { status: failed ? 'failed' : 'ok', out, total_cost: 0, calls, state_keys: Object.keys(state) }));

  return { run_id, status: failed ? 'failed' : 'ok', out, events, cost: { calls } };
}
