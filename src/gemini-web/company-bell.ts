import {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {meetingRoom, parseMeetingFile, projectRoot} from './meeting-watch.js';
import {readRegularMeetingFile} from './meeting-file.js';
import {bossTags, companyBoss, readCompany, type BossRole} from './company-roster.js';
import type {AgentRegistration} from '../types/messages.js';

export interface BellEvent {
  event: string; role: BossRole | 'tracker'; target?: string; file?: string;
  task?: string; line: string; identity: string; since: number;
}
/** An explicit session is authoritative, including when offline. Otherwise require one chat in the room. */
export function bellTarget(event: BellEvent, clients: AgentRegistration[]): AgentRegistration | undefined {
  const pool = clients.filter(a => a.entryType === 'client' && (a.identity ?? 'global') === event.identity &&
    a.sessionContext?.provider === event.role && a.agentId !== 'codex-progress-tracker');
  if (event.target) return pool.find(a => a.sessionContext!.sessionId.toLowerCase() === event.target!.toLowerCase());
  const local = pool.filter(a => !!event.file && !!a.projectPath && meetingRoom(a.projectPath) === projectRoot(event.file));
  const sessions = new Map(local.map(a => [a.sessionContext!.sessionId, a]));
  return sessions.size === 1 ? [...sessions.values()][0] : undefined;
}
/** A separate durable outbox for explicit roster calls. A first scan is a baseline;
 * the call path establishes it before appending, including for a newly created desk. */
export class CompanyBell {
  private db: DatabaseSync;
  constructor(private runtime: string) {
    mkdirSync(runtime, {recursive: true, mode: 0o700});
    const path = join(runtime, 'company-bell.sqlite');
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS rooms(file TEXT PRIMARY KEY, snapshot TEXT NOT NULL, identity TEXT NOT NULL); CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, body TEXT NOT NULL);');
  }
  close(): void {this.db.close();}
  files(identity: string): string[] {
    return this.db.prepare('SELECT file FROM rooms WHERE identity=?').all(identity).map(row => String(row.file));
  }
  scan(file: string, identity: string, project = dirname(file)): void {
    const roster = readCompany(this.runtime);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT snapshot,identity FROM rooms WHERE file=?').get(file);
      if (row && row.identity !== identity) throw Error('Meeting room belongs to a different bridge identity');
      const read = readRegularMeetingFile(file);
      if (!read) throw Error('Meeting file unreadable: ' + file);
      const lines = read.text.split('\n'), snapshot: Record<string, number> = Object.create(null);
      const before = row ? JSON.parse(String(row.snapshot)) as Record<string, number> : undefined;
      for (const task of parseMeetingFile(read.text)) {
        if (task.log === undefined) continue;
        let fence: string | undefined;
        for (const line of lines.slice(task.log + 1, task.end)) {
          if (!fence && /^###\s/.test(line)) break;
          const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
          if (fence) {if (mark && mark[0] === fence[0] && mark.length >= fence.length && !line.trim().slice(mark.length).trim()) fence = undefined; continue;}
          if (mark) {fence = mark; continue;}
          for (const role of bossTags(line)) {
            const key = createHash('sha256').update(JSON.stringify([task.key, role, line.trim()])).digest('hex');
            const count = snapshot[key] = (snapshot[key] ?? 0) + 1;
            if (!before || count <= (before[key] ?? 0)) continue;
            const target = companyBoss(roster, project, role);
            const author = /^\s*-\s*\[[^\]]+\]\s*(Claude|Codex|Gemini)(?:\s*\([^)]*\))?:/i.exec(line)?.[1];
            if (author?.toLowerCase() === role) continue;
            // For codex/claude, still enqueue even without manual company.json setup so relay auto-discovers by project.
            if (!target && role === 'gemini') continue;
            this.enqueue({event: randomUUID(), role, target, file, task: task.id, line: line.trim(), identity, since: Date.now()});
          }
        }
      }
      this.db.prepare('INSERT OR REPLACE INTO rooms VALUES(?,?,?)').run(file, JSON.stringify(snapshot), identity);
      this.db.exec('COMMIT');
    } catch (error) {this.db.exec('ROLLBACK'); throw error;}
  }
  enqueue(event: BellEvent): void {
    this.db.prepare('INSERT INTO events VALUES(?,?)').run(event.event, JSON.stringify(event));
  }
  pending(identity: string): BellEvent[] {
    return this.db.prepare('SELECT body FROM events ORDER BY rowid').all().map(r => JSON.parse(String(r.body)) as BellEvent).filter(e => e.identity === identity);
  }
  done(event: BellEvent): void {this.db.prepare('DELETE FROM events WHERE id=?').run(event.event);}
}
