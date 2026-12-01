import {mkdirSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';

export interface InstinctRecord {
  id: string;
  project: string;
  trigger: string;
  action: string;
  tags: string[];
  confidence: number;
  confirmations: number;
  contradictions: number;
  source: 'rule' | 'manual';
  updatedAt: number;
}

export interface InstinctHint {
  id: string;
  action: string;
  confidence: number;
}

const MIN_CONF = 0.1;
const MAX_CONF = 0.95;
const DEFAULT_CONF = 0.4;
const CONFIRM_DELTA = 0.05;
const CONTRADICT_DELTA = 0.1;
const WEEKLY_DECAY = 0.02;
const WEEK_MS = 7 * 24 * 3600_000;

function clamp(v: number): number {
  return Math.round(Math.max(MIN_CONF, Math.min(MAX_CONF, v)) * 1000) / 1000;
}

function tokenize(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{2,}/g) ?? []))].slice(0, 20);
}

/**
 * Pure SQLite self-learning habit store (ECC-2 + Research-05, zero LLM calls):
 * - Persists atomic trigger -> action instincts in `node:sqlite`
 * - Mirrors a clean snapshot to `runtime/company-instincts.json`
 * - Applies lazy weekly confidence decay (-0.02/week) and scores matches for <=20-token injection
 */
export class CompanyInstincts {
  private readonly db: DatabaseSync;
  private readonly snapshotPath: string;

  constructor(private readonly runtimeDir: string, private readonly now: () => number = Date.now) {
    mkdirSync(runtimeDir, {recursive: true, mode: 0o700});
    this.snapshotPath = join(runtimeDir, 'company-instincts.json');
    this.db = new DatabaseSync(join(runtimeDir, 'company-instincts.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS instincts (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        trigger_text TEXT NOT NULL,
        action_text TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        confidence REAL NOT NULL,
        confirmations INTEGER NOT NULL DEFAULT 0,
        contradictions INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'rule',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_instincts_project ON instincts(project);
    `);
  }

  close(): void {
    this.db.close();
  }

  effectiveConfidence(rec: Pick<InstinctRecord, 'confidence' | 'updatedAt'>): number {
    const weeks = Math.max(0, (this.now() - rec.updatedAt) / WEEK_MS);
    return clamp(rec.confidence - weeks * WEEKLY_DECAY);
  }

  private rowToRecord(row: Record<string, unknown>): InstinctRecord {
    return {
      id: String(row.id),
      project: String(row.project),
      trigger: String(row.trigger_text),
      action: String(row.action_text),
      tags: JSON.parse(String(row.tags_json || '[]')) as string[],
      confidence: Number(row.confidence),
      confirmations: Number(row.confirmations),
      contradictions: Number(row.contradictions),
      source: row.source === 'manual' ? 'manual' : 'rule',
      updatedAt: Number(row.updated_at),
    };
  }

  private writeSnapshot(): void {
    const all = this.list();
    mkdirSync(dirname(this.snapshotPath), {recursive: true, mode: 0o700});
    const tmp = `${this.snapshotPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({version: 1, updatedAt: new Date(this.now()).toISOString(), instincts: all}, null, 2), {mode: 0o600});
    renameSync(tmp, this.snapshotPath);
  }

  upsert(input: {
    project: string;
    trigger: string;
    action: string;
    tags?: string[];
    confidence?: number;
    source?: 'rule' | 'manual';
  }): InstinctRecord {
    const project = input.project.trim() || '*';
    const trigger = input.trigger.trim().slice(0, 120);
    const action = input.action.trim().slice(0, 96);
    if (!trigger || !action) throw new Error('Instinct trigger and action are required');
    const id = createHash('sha256').update(`${project}|${trigger.toLowerCase()}|${action.toLowerCase()}`).digest('hex').slice(0, 12);
    const existing = this.get(id);
    const tags = [...new Set([...(input.tags ?? []), ...tokenize(`${trigger} ${action}`)])].slice(0, 12);
    const ts = this.now();
    if (existing) {
      const nextConf = clamp(this.effectiveConfidence(existing) + CONFIRM_DELTA);
      this.db.prepare('UPDATE instincts SET confidence=?, confirmations=confirmations+1, tags_json=?, updated_at=? WHERE id=?')
        .run(nextConf, JSON.stringify(tags), ts, id);
    } else {
      this.db.prepare(`
        INSERT INTO instincts (id, project, trigger_text, action_text, tags_json, confidence, confirmations, contradictions, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
      `).run(id, project, trigger, action, JSON.stringify(tags), clamp(input.confidence ?? DEFAULT_CONF), input.source ?? 'rule', ts);
    }
    this.writeSnapshot();
    return this.get(id)!;
  }

  get(id: string): InstinctRecord | undefined {
    const row = this.db.prepare('SELECT * FROM instincts WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : undefined;
  }

  list(project?: string): InstinctRecord[] {
    const rows = (project
      ? this.db.prepare("SELECT * FROM instincts WHERE project=? OR project='*' ORDER BY confidence DESC, updated_at DESC").all(project)
      : this.db.prepare('SELECT * FROM instincts ORDER BY confidence DESC, updated_at DESC').all()) as Array<Record<string, unknown>>;
    return rows.map(r => this.rowToRecord(r));
  }

  feedback(id: string, kind: 'confirm' | 'contradict'): InstinctRecord {
    const rec = this.get(id);
    if (!rec) throw new Error(`Instinct not found: ${id}`);
    const base = this.effectiveConfidence(rec);
    const nextConf = clamp(kind === 'confirm' ? base + CONFIRM_DELTA : base - CONTRADICT_DELTA);
    const col = kind === 'confirm' ? 'confirmations' : 'contradictions';
    this.db.prepare(`UPDATE instincts SET confidence=?, ${col}=${col}+1, updated_at=? WHERE id=?`)
      .run(nextConf, this.now(), id);
    this.writeSnapshot();
    return this.get(id)!;
  }

  recordOutcome(input: {project: string; task: string; outcome: 'pass' | 'fail'; detail: string}): InstinctRecord | undefined {
    if (input.outcome !== 'fail' || !input.detail.trim()) return undefined;
    const sig = input.detail.replace(/\s+/g, ' ').trim().slice(0, 72);
    return this.upsert({
      project: input.project,
      trigger: `avoid ${tokenize(input.task).slice(0, 3).join(' ') || 'verify'} failure`,
      action: `check ${sig.slice(0, 56)}`,
      confidence: 0.4,
      source: 'rule',
    });
  }

  selectHints(project: string, task: string, maxHints = 2, minConfidence = 0.35): InstinctHint[] {
    const qTokens = new Set(tokenize(task));
    const candidates = this.list(project)
      .map(rec => {
        const eff = this.effectiveConfidence(rec);
        const overlap = rec.tags.filter(t => qTokens.has(t)).length;
        const projBoost = rec.project === project ? 1.5 : 0.5;
        return {rec, eff, score: eff * (overlap * 2 + projBoost)};
      })
      .filter(c => c.eff >= minConfidence && (c.rec.project === project || c.score >= 1.0))
      .sort((a, b) => b.score - a.score);

    const picked: InstinctHint[] = [];
    let chars = 0;
    for (const c of candidates) {
      if (picked.length >= maxHints) break;
      const action = c.rec.action.slice(0, 64);
      if (chars + action.length > 110 && picked.length > 0) break;
      picked.push({id: c.rec.id, action, confidence: c.eff});
      chars += action.length;
    }
    return picked;
  }
}
