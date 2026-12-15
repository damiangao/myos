/** Generate the STATE.md machine section from the event stream (spec/state.md §3) */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

interface Run { id: string; ts: string; status: string; input: string; events: number }

export function recentRuns(home: string, limit = 5): Run[] {
  const dir = join(home, 'events');
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .slice(0, limit);
  const out: Run[] = [];
  for (const { f } of files) {
    const evs = readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const started = evs.find((e) => e.type === 'run.started');
    const fin = evs.find((e) => e.type === 'run.finished');
    const task = evs.find((e) => e.type === 'judgment.recorded' && e.payload?.kind === 'task_input');
    out.push({
      id: f.replace(/\.jsonl$/, ''),
      ts: String(started?.ts ?? '').slice(0, 19).replace('T', ' '),
      status: String(fin?.payload?.status ?? '未结束'),
      input: String(task?.payload?.text ?? '').replace(/\s+/g, ' ').slice(0, 70),
      events: evs.length,
    });
  }
  return out;
}

export function renderAutoBlock(home: string, limit = 5): string {
  const runs = recentRuns(home, limit);
  if (!runs.length) return '（还没有运行记录）';
  const lines = runs.map((r) => `- ${r.ts}  ${r.status.padEnd(8)}  ${r.id}  ${r.input}`);
  return `最近 ${runs.length} 次运行：\n${lines.join('\n')}`;
}
