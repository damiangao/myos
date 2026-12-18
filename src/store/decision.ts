/**
 * Decision output store: append-only decisions.jsonl under an explicit
 * output directory.
 *
 * The only writer in the Decision L0 feature (spec/layout.md §4.1 keeps
 * writes to src/store). The dedupe index is rebuilt from the file on
 * open (the same rebuild-from-raw principle as the event index): a
 * re-replay of unchanged evidence appends nothing.
 *
 * Safety: the output must be a real directory and a real, singly-linked
 * regular file (no symlinks or hard links). The file is opened once with
 * O_NOFOLLOW and every append goes through the bound descriptor, so a
 * path or directory swap during async model calls cannot redirect a
 * write into the source snapshot.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DecisionRecord } from '../decision/types.ts';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export class DecisionStore {
  readonly file: string;
  private keys = new Set<string>();
  private records = new Map<string, DecisionRecord>();
  private fd: number;
  private closed = false;

  constructor(outDir: string) {
    const resolved = resolve(outDir);
    try {
      const st = lstatSync(resolved);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('output path must be a real directory');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
    }
    mkdirSync(resolved, { recursive: true });
    if (realpathSync(resolved) !== resolved) throw new Error('output directory is aliased or changed during open');
    this.file = join(resolved, 'decisions.jsonl');
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | NOFOLLOW;
    let fd: number;
    try {
      fd = openSync(this.file, flags, 0o600);
    } catch (e) {
      throw new Error(`cannot open decisions.jsonl safely: ${(e as Error)?.message ?? e}`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error('decisions.jsonl must be a regular file');
      // A hard link shares this inode with another path (possibly a source
      // file); refuse it instead of appending through the alias.
      if (st.nlink > 1) throw new Error('decisions.jsonl must not be hard-linked');
      if (st.size > 0) {
        const buf = Buffer.alloc(st.size);
        let off = 0;
        while (off < st.size) {
          const n = readSync(fd, buf, off, st.size - off, off);
          if (n <= 0) break;
          off += n;
        }
        for (const line of buf.subarray(0, off).toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const rec = JSON.parse(line) as DecisionRecord;
            if (rec && typeof rec.key === 'string') {
              this.keys.add(rec.key);
              this.records.set(rec.key, rec);
            }
          } catch { /* torn tail line: skip, never rewrite our own history */ }
        }
      }
    } catch (e) {
      closeSync(fd);
      throw e;
    }
    this.fd = fd;
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  get(key: string): DecisionRecord | undefined {
    return this.records.get(key);
  }

  /** Append one record through the bound descriptor; false when the key already exists. */
  append(record: DecisionRecord): boolean {
    if (this.keys.has(record.key)) return false;
    if (this.closed) throw new Error('decision store is closed');
    const data = Buffer.from(JSON.stringify(record) + '\n', 'utf8');
    let off = 0;
    while (off < data.length) {
      const n = writeSync(this.fd, data, off, data.length - off);
      if (n <= 0) throw new Error('short write to decisions.jsonl');
      off += n;
    }
    this.keys.add(record.key);
    this.records.set(record.key, record);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }

  all(): DecisionRecord[] {
    return [...this.records.values()];
  }
}
