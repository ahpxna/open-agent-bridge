import {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {meetingRoom, parseMeetingFile} from './meeting-watch.js';
import {canonicalize} from './codex-policy.js';
import {classifyRegistrationBossRole} from './session-router.js';
import type {CodexTwin} from './codex-twins.js';
import {readRegularMeetingFile} from './meeting-file.js';
import {companyBoss, normalizeBossRole, readCompany, type BossRole} from './company-roster.js';
import type {AgentRegistration} from '../types/messages.js';

export interface BellDestination {
  identity: string; projectPath: string; room: string; agentId: string;
  bossRole: BossRole; provider: 'claude' | 'codex'; sessionId: string;
  codexTwin?: CodexTwin; codexHome?: string;
}
export interface BellEvent {
  event: string; role: BossRole | 'tracker'; target?: string; file?: string;
  task?: string; line: string; identity: string; since: number;
  destination?: BellDestination;
  delivery?: 'queued' | 'uncertain' | 'accepted';
  attempt?: string;
}
interface ResolvedBell {event: BellEvent; target: AgentRegistration}

/** Parse complete role tokens; the base roster parser truncates @codex-cli to @codex. */
function bellTags(line: string): BossRole[] {
  const entry = /^\s*-\s*\[[^\]]+\]\s*([^:]+):\s*(.*)$/.exec(line);
  if (!entry || /^ChatGPT(?:\s*\([^)]*\))?\s*$/i.test(entry[1])) return [];
  const roles = new Set<BossRole>();
  for (const match of entry[2].matchAll(/@([a-z][\w-]*)/gi)) {
    const role = normalizeBossRole(match[1]);
    if (role) roles.add(role);
  }
  return [...roles];
}

function destinationFor(event: BellEvent, a: AgentRegistration): BellDestination | undefined {
  if (!event.file || !a.projectPath || !a.agentId || a.entryType !== 'client' ||
      (a.identity ?? 'global') !== event.identity || a.agentId === 'codex-progress-tracker') return undefined;
  const room = meetingRoom(a.projectPath);
  if (!room || canonicalize(room) !== canonicalize(event.file)) return undefined;
  const classified = classifyRegistrationBossRole(a);
  if (!classified.ok || classified.role !== event.role) return undefined;
  const sessionId = classified.sessionId.toLowerCase();
  if (event.target !== undefined && sessionId !== event.target.toLowerCase()) return undefined;
  if (classified.provider === 'codex' && (!classified.twin || !classified.home)) return undefined;
  return {
    identity: event.identity, projectPath: canonicalize(a.projectPath), room: canonicalize(room),
    agentId: a.agentId, bossRole: classified.role, provider: classified.provider, sessionId,
    ...(classified.twin ? {codexTwin: classified.twin, codexHome: classified.home} : {}),
  };
}
function sameDestination(a: BellDestination, b: BellDestination): boolean {
  return a.identity === b.identity && a.projectPath === b.projectPath && a.room === b.room &&
    a.agentId === b.agentId && a.bossRole === b.bossRole && a.provider === b.provider &&
    a.sessionId === b.sessionId && a.codexTwin === b.codexTwin && a.codexHome === b.codexHome;
}
/** Require exactly one in-room registration, including when an explicit target is offline.
 * A pinned destination may never be replaced by another registration on retry. */
export function bellTarget(event: BellEvent, clients: AgentRegistration[]): AgentRegistration | undefined {
  if (event.delivery === 'uncertain' || event.delivery === 'accepted') return undefined;
  const candidates = clients.filter(a => {
    const dest = destinationFor(event, a);
    return dest !== undefined && (!event.destination || sameDestination(event.destination, dest));
  });
  return candidates.length === 1 ? candidates[0] : undefined;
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
          for (const role of bellTags(line)) {
            const key = createHash('sha256').update(JSON.stringify([task.key, role, line.trim()])).digest('hex');
            const count = snapshot[key] = (snapshot[key] ?? 0) + 1;
            if (!before || count <= (before[key] ?? 0)) continue;
            const target = companyBoss(roster, project, role);
            const author = /^\s*-\s*\[[^\]]+\]\s*(Claude|Codex(?:[- ](?:Desktop|CLI))?|Gemini)(?:\s*\([^)]*\))?:/i.exec(line)?.[1];
            if (author && normalizeBossRole(author.replace(/ /g, '-')) === role) continue;
            // An absent roster is not a reason to drop intent; unresolved events remain queued.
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
  private events(identity: string): BellEvent[] {
    return this.db.prepare('SELECT body FROM events ORDER BY rowid').all()
      .map(r => JSON.parse(String(r.body)) as BellEvent).filter(e => e.identity === identity);
  }
  pending(identity: string): BellEvent[] {
    return this.events(identity).filter(e => !e.delivery || e.delivery === 'queued');
  }
  /** An attempt is held even across process restart until its outcome is known. */
  held(identity: string): BellEvent[] {
    return this.events(identity).filter(e => e.delivery === 'uncertain');
  }
  private read(event: BellEvent): {body: string; event: BellEvent} | undefined {
    const row = this.db.prepare('SELECT body FROM events WHERE id=?').get(event.event);
    if (!row) return undefined;
    const body = String(row.body), current = JSON.parse(body) as BellEvent;
    return current.identity === event.identity ? {body, event: current} : undefined;
  }
  private replace(body: string, event: BellEvent): boolean {
    return Number(this.db.prepare('UPDATE events SET body=? WHERE id=? AND body=?')
      .run(JSON.stringify(event), event.event, body).changes) === 1;
  }
  private resolve(event: BellEvent, clients: AgentRegistration[], begin: boolean): ResolvedBell | undefined {
    const row = this.read(event);
    if (!row) return undefined;
    const current = row.event, target = bellTarget(current, clients);
    if (!target) return undefined;
    const destination = destinationFor(current, target);
    if (!destination) return undefined;
    const next: BellEvent = {...current, destination: current.destination ?? destination, delivery: 'queued'};
    if (begin) {
      next.delivery = 'uncertain';
      next.attempt = randomUUID();
    }
    if (!this.replace(row.body, next)) return undefined;
    return {event: next, target};
  }
  /** Persist the binding as soon as resolution succeeds, before waiting for availability. */
  pin(event: BellEvent, clients: AgentRegistration[]): ResolvedBell | undefined {
    return this.resolve(event, clients, false);
  }
  /** Claim before invoking the transport. A crash or unknown ACK cannot cause replay. */
  beginDelivery(event: BellEvent, clients: AgentRegistration[]): ResolvedBell | undefined {
    return this.resolve(event, clients, true);
  }
  /** Only a definitive transport rejection (no acceptance possible) permits retry. */
  retryRejected(event: BellEvent): boolean {
    const row = this.read(event);
    if (!row || row.event.delivery !== 'uncertain' || !event.attempt || row.event.attempt !== event.attempt) return false;
    const next: BellEvent = {...row.event, delivery: 'queued'};
    delete next.attempt;
    return this.replace(row.body, next);
  }
  /** Retain terminal tombstones so an accepted event ID cannot be queued again. */
  done(event: BellEvent): void {
    const row = this.read(event);
    if (!row || row.event.delivery === 'accepted') return;
    if (row.event.delivery === 'uncertain' && (!event.attempt || row.event.attempt !== event.attempt)) return;
    if (row.event.delivery !== 'uncertain' && event.attempt) return;
    this.replace(row.body, {...row.event, delivery: 'accepted'});
  }
}
