import {appendFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';

export interface ControlEntry {
  id: string; at: number; actor: 'user-ui'; action: string; target: string;
  before: unknown; after?: unknown; status: 'prepared' | 'done' | 'failed' | 'undone';
  undoable: boolean; detail?: string;
}

/** Append-only intent and completion records survive registry restarts. */
export class ControlJournal {
  constructor(private path: string) {}
  entries(): ControlEntry[] {
    if (!existsSync(this.path)) return [];
    const entries = new Map<string, ControlEntry>();
    for (const line of readFileSync(this.path, 'utf8').split('\n').filter(Boolean)) {
      try { const e = JSON.parse(line) as ControlEntry; entries.set(e.id, e); } catch { /* interrupted final append */ }
    }
    return [...entries.values()].reverse();
  }
  get(id: string) { const entry = this.entries().find(e => e.id === id); if (!entry) throw Error('Không có bản ghi'); return entry; }
  write(entry: ControlEntry) {
    mkdirSync(dirname(this.path), {recursive: true, mode: 0o700});
    appendFileSync(this.path, JSON.stringify(entry) + '\n', {mode: 0o600});
  }
  async run<T>(action: string, target: string, before: unknown, undoable: boolean, change: () => T | Promise<T>, after: () => unknown | Promise<unknown>) {
    const entry: ControlEntry = {id: randomUUID(), at: Date.now(), actor: 'user-ui', action, target, before, undoable, status: 'prepared'};
    this.write(entry);
    try {
      const result = await change(); entry.after = await after(); entry.status = 'done'; this.write(entry);
      return {result, entryId: entry.id};
    } catch (error) {
      entry.status = 'failed'; entry.detail = String(error); entry.after = await Promise.resolve().then(after).catch(() => null);
      this.write(entry); throw error;
    }
  }
}
