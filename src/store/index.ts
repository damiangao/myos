/** SQLite index: **an index only**, rebuildable from jsonl (spec/event-model.md §5). */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import type { Event } from './events.ts';
import { EventStore } from './events.ts';

export class Index {
  db: DatabaseSync;
  constructor(home: string) {
    this.db = new DatabaseSync(join(home, 'index.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS events(
      seq INTEGER PRIMARY KEY, run_id TEXT, type TEXT, node_id TEXT, ts TEXT, payload TEXT)`);
  }
  put(e: Event): void {
    this.db.prepare('INSERT OR REPLACE INTO events(seq,run_id,type,node_id,ts,payload) VALUES(?,?,?,?,?,?)')
      .run(e.seq, e.run_id, e.type, e.node_id ?? null, e.ts, JSON.stringify(e.payload));
  }
  byRun(runId: string): Event[] {
    return this.db.prepare('SELECT * FROM events WHERE run_id=? ORDER BY seq').all(runId)
      .map((r: any) => ({ seq: r.seq, run_id: r.run_id, type: r.type, node_id: r.node_id ?? undefined, ts: r.ts, payload: JSON.parse(r.payload) }));
  }
  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) c FROM events').get() as any).c);
  }
  close(): void { this.db.close(); }
}

export function rebuildIndex(home: string): Index {
  const idx = new Index(home);
  idx.db.exec('DELETE FROM events');
  const store = new EventStore(home);
  for (const run of store.runs()) for (const e of store.readRun(run)) idx.put(e);
  return idx;
}

export function indexExists(home: string): boolean {
  return existsSync(join(home, 'index.sqlite'));
}
