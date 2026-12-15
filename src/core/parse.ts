/** Recipe parsing and validation. Pure functions, no IO (spec/layout.md §4). */
import YAML from 'yaml';
import {
  TOP_LEVEL, NODE_FIELDS, ValidationError,
  type Recipe, type Node, type Problem, type StateField, type Tier,
} from './schema.ts';

const REF = /\$\{\s*([A-Za-z_][\w]*)/g;

export function refsIn(value: unknown, acc = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    for (const m of value.matchAll(REF)) acc.add(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) refsIn(v, acc);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) refsIn(v, acc);
  }
  return acc;
}

export function parseRecipe(source: string, filename = '<inline>'): Recipe {
  const problems: Problem[] = [];
  let raw: unknown;
  try {
    raw = YAML.parse(source);
  } catch (e) {
    throw new ValidationError([{ code: 'yaml', where: filename, message: (e as Error).message }]);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError([{ code: 'shape', where: filename, message: '顶层必须是对象' }]);
  }
  const doc = raw as Record<string, any>;

  for (const k of Object.keys(doc)) {
    if (!TOP_LEVEL.has(k)) problems.push({ code: 'unknown-field', where: filename, message: `未知顶层字段 "${k}"` });
  }
  if (doc.recipe !== 1) problems.push({ code: 'format', where: filename, message: `recipe 必须是 1，实际 ${JSON.stringify(doc.recipe)}` });
  if (typeof doc.id !== 'string' || !/^[a-z0-9-]+$/.test(doc.id)) problems.push({ code: 'id', where: filename, message: 'id 必填，且只允许 [a-z0-9-]' });
  if (!doc.asserts || typeof doc.asserts !== 'object') problems.push({ code: 'asserts', where: filename, message: '缺少 asserts（无断言的 recipe 不可演进）' });
  else if (typeof doc.asserts.rubric !== 'string') problems.push({ code: 'asserts', where: filename, message: 'asserts.rubric 必须是字符串引用' });

  const state: StateField[] = [];
  const stateMap = new Map<string, StateField>();
  if (!doc.state || typeof doc.state !== 'object') problems.push({ code: 'state', where: filename, message: 'state 必填' });
  else for (const [name, v] of Object.entries(doc.state as Record<string, any>)) {
    const f: StateField = { name, type: String(v?.type ?? 'text'), optional: Boolean(v?.optional), values: v?.values };
    state.push(f); stateMap.set(name, f);
  }

  const nodes: Node[] = [];
  const seen = new Set<string>();
  const writers = new Map<string, string>();
  const rawNodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  if (!rawNodes.length) problems.push({ code: 'nodes', where: filename, message: 'nodes 必填且不能为空' });

  rawNodes.forEach((n: any, i: number) => {
    const where = `${filename}#node[${i}]${n?.id ? `(${n.id})` : ''}`;
    for (const k of Object.keys(n ?? {})) {
      if (!NODE_FIELDS.has(k)) problems.push({ code: 'unknown-field', where, message: `未知节点字段 "${k}"` });
    }
    if (typeof n?.id !== 'string' || !n.id) { problems.push({ code: 'node-id', where, message: 'id 必填' }); return; }
    if (seen.has(n.id)) problems.push({ code: 'node-id', where, message: `节点 id 重复 "${n.id}"` });
    seen.add(n.id);
    if (typeof n.uses !== 'string' || !/^[\w.]+@\d+$/.test(n.uses)) problems.push({ code: 'uses', where, message: `uses 必须形如 <impl>@<ver>，实际 ${JSON.stringify(n.uses)}` });
    if (n.tier !== undefined && !['strong', 'weak', 'local'].includes(n.tier)) problems.push({ code: 'tier', where, message: 'tier 只能是 strong|weak|local' });
    const outputs: string[] = Array.isArray(n.outputs) ? n.outputs : [];
    if (!outputs.length) problems.push({ code: 'outputs', where, message: 'outputs 必填' });
    for (const o of outputs) {
      if (!stateMap.has(o)) problems.push({ code: 'outputs', where, message: `outputs 引用了未声明的 state 字段 "${o}"` });
      const prev = writers.get(o);
      if (prev) problems.push({ code: 'multi-writer', where, message: `state 字段 "${o}" 有两个写入者（${prev}, ${n.id}）` });
      writers.set(o, n.id);
    }
    nodes.push({ id: n.id, uses: n.uses, tier: n.tier as Tier | undefined, when: n.when, after: Array.isArray(n.after) ? n.after : [], with: n.with ?? {}, outputs });
  });

  const deps = new Map<string, Set<string>>();
  for (const n of nodes) {
    const reads = new Set<string>([...refsIn(n.with), ...refsIn([n.when ?? '']), ...n.after]);
    const d = new Set<string>();
    for (const r of reads) {
      if (!stateMap.has(r)) { problems.push({ code: 'ref', where: `${filename}(${n.id})`, message: `引用了未声明的 state 字段 "${r}"` }); continue; }
      const w = writers.get(r);
      if (!w) continue;
      if (w === n.id) problems.push({ code: 'self-ref', where: `${filename}(${n.id})`, message: `节点读取自己写的字段 "${r}"` });
      d.add(w);
    }
    for (const a of n.after) if (!seen.has(a)) problems.push({ code: 'after', where: `${filename}(${n.id})`, message: `after 引用了不存在的节点 "${a}"` });
    deps.set(n.id, d);
  }
  const order = topoOrder(nodes.map((n) => n.id), deps);
  if (!order) problems.push({ code: 'cycle', where: filename, message: `存在循环依赖：${(findCycle(nodes.map((n) => n.id), deps) ?? []).join(' -> ')}` });

  for (const [k, v] of Object.entries((doc.out ?? {}) as Record<string, unknown>)) {
    if (typeof v !== 'string') { problems.push({ code: 'out', where: filename, message: `out.${k} 必须是引用字符串` }); continue; }
    for (const r of refsIn(v)) if (!stateMap.has(r)) problems.push({ code: 'out', where: filename, message: `out.${k} 引用了未声明的字段 "${r}"` });
  }

  if (problems.length) throw new ValidationError(problems);

  return {
    format: 1, id: doc.id as string, rev: doc.rev, description: doc.description,
    harness: (doc.harness ?? {}) as Record<string, unknown>,
    state, nodes, asserts: doc.asserts as { rubric: string },
    out: (doc.out ?? {}) as Record<string, string>,
  };
}

export function topoOrder(ids: string[], deps: Map<string, Set<string>>): string[] | null {
  const indeg = new Map<string, number>();
  const rev = new Map<string, string[]>();
  for (const id of ids) { indeg.set(id, 0); rev.set(id, []); }
  for (const [id, d] of deps) for (const pre of d) {
    if (!indeg.has(pre)) continue;
    indeg.set(id, (indeg.get(id) ?? 0) + 1);
    rev.get(pre)!.push(id);
  }
  const q = ids.filter((i) => (indeg.get(i) ?? 0) === 0);
  const out: string[] = [];
  while (q.length) {
    const n = q.shift()!; out.push(n);
    for (const nx of rev.get(n) ?? []) {
      indeg.set(nx, indeg.get(nx)! - 1);
      if (indeg.get(nx) === 0) q.push(nx);
    }
  }
  return out.length === ids.length ? out : null;
}

function findCycle(ids: string[], deps: Map<string, Set<string>>): string[] | null {
  const st = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const walk = (n: string): string[] | null => {
    if (st.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    if (st.get(n) === 2) return null;
    st.set(n, 1); stack.push(n);
    for (const d of deps.get(n) ?? []) { const c = walk(d); if (c) return c; }
    st.set(n, 2); stack.pop();
    return null;
  };
  for (const id of ids) { const c = walk(id); if (c) return c; }
  return null;
}

/** Derive node dependencies from the recipe (data flow follows references, spec/recipe-format.md §4) */
export function dependenciesOf(r: Recipe): Map<string, Set<string>> {
  const writers = new Map<string, string>();
  for (const n of r.nodes) for (const o of n.outputs) writers.set(o, n.id);
  const deps = new Map<string, Set<string>>();
  for (const n of r.nodes) {
    const reads = new Set<string>([...refsIn(n.with), ...refsIn([n.when ?? ''])]);
    const d = new Set<string>();
    for (const x of reads) { const w = writers.get(x); if (w && w !== n.id) d.add(w); }
    for (const a of n.after) d.add(a);
    deps.set(n.id, d);
  }
  return deps;
}
