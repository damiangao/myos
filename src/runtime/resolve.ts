/** Reference evaluation: only ${field} / ${field.path} / ${field ?? fallback} (spec/recipe-format.md §4) */
export type State = Record<string, unknown>;

export function resolveValue(v: unknown, state: State): unknown {
  if (typeof v !== 'string') return v;
  if (!v.includes('${')) return v;
  const whole = /^\$\{\s*([^}]+?)\s*\}$/.exec(v);
  if (whole) return evalExpr(whole[1], state);
  return v.replace(/\$\{\s*([^}]+?)\s*\}/g, (_, e) => String(evalExpr(e, state) ?? ''));
}

function evalExpr(expr: string, state: State): unknown {
  const alt = /^(.+?)\s*\?\?\s*(.+)$/.exec(expr);
  if (alt) {
    const got = path(alt[1].trim(), state);
    return got === undefined || got === null ? literal(alt[2].trim()) : got;
  }
  return path(expr.trim(), state);
}

function literal(s: string): unknown {
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return s.slice(1, -1);
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (s === 'true') return true;
  if (s === 'false') return false;
  const n = Number(s);
  return Number.isNaN(n) ? s : n;
}

export function path(expr: string, state: State): unknown {
  const segs = expr.replace(/\[(\d+)\]/g, '.$1').split('.');
  let cur: any = state;
  for (const s of segs) {
    if (cur === undefined || cur === null) return undefined;
    cur = cur[s];
  }
  return cur;
}

/** `when` evaluation: only `ref`, `ref == lit`, `ref != lit` (enough; no expression language) */
export function evalWhen(when: string | undefined, state: State): boolean {
  if (!when) return true;
  const m = /^(.*?)\s*(==|!=)\s*(.*)$/.exec(when);
  if (!m) {
    const v = path(when.trim(), state);
    return Boolean(v) && v !== '';
  }
  const left = path(m[1].trim(), state);
  const right = literal(m[3].trim());
  return m[2] === '==' ? left === right : left !== right;
}
