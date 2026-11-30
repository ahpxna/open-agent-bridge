import {createHash} from 'node:crypto';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {BossRole, CompanyDebugEvent} from './company-router.js';

export interface LiveOfficeEvent {
  id: string;
  ts: string;
  from: string; // 'owner' | 'claude' | 'codex' | 'gemini' | staffId
  to: string;   // 'owner' | 'claude' | 'codex' | 'gemini' | staffId
  kind: 'handoff' | 'talk';
  text: string;
  source: 'gemini.md' | 'router' | 'batch';
}

const LOG_LINE_RE = /^-\s+\[(\d{2}-\d{2}\s+\d{2}:\d{2})\]\s+([^:]+):\s*(.+)$/;

function shortText(raw: string, max = 52): string {
  const clean = raw
    .replace(/@(?:Claude|Codex|Gemini|chair|ChatGPT|GeminiChat)\b/gi, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\/Users\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || raw.trim()).slice(0, max);
}

function classifyActor(who: string): string {
  const w = who.toLowerCase();
  if (w.startsWith('gemini chat')) return 'bot-gem-001';
  if (w.startsWith('gemini')) return 'gemini';
  if (w.startsWith('codex')) return 'codex';
  if (w.startsWith('claude')) return 'claude';
  if (w.startsWith('chatgpt')) return 'bot-gpt-001';
  return 'owner';
}

function classifyRecipient(from: string, body: string, currentChair: BossRole): {to: string; kind: 'handoff' | 'talk'} {
  const b = body.toLowerCase();
  if (b.includes('@codex') && from !== 'codex') return {to: 'codex', kind: 'handoff'};
  if (b.includes('@claude') && from !== 'claude') return {to: 'claude', kind: 'handoff'};
  if (b.includes('@gemini') && from !== 'gemini') return {to: 'gemini', kind: 'handoff'};
  if (b.includes('@chair') && from !== currentChair) return {to: currentChair, kind: 'handoff'};
  if (b.includes('@chatgpt')) return {to: 'bot-gpt-001', kind: 'handoff'};
  // Direct boss status/report without tagging another boss -> reporting back to Owner (Chủ tịch)
  if (from === 'gemini' || from === 'codex' || from === 'claude') {
    const isHandoff = /\b(xong|hoàn tất|done|nộp|merge|commit|pr #|báo cáo|sửa|audit|fix)\b/i.test(body);
    return {to: 'owner', kind: isHandoff ? 'handoff' : 'talk'};
  }
  return {to: currentChair, kind: 'handoff'};
}

/**
 * Extracts real-time, verifiable bridge events (who handed off or spoke to whom)
 * from active `gemini.md` logs, `company-router` debug events, and active `bridge_batch` manifests.
 */
export function collectCompanyActivity(opts: {
  runtimeDir: string;
  meetingFiles: string[];
  currentChair: BossRole;
  debugEvents: CompanyDebugEvent[];
  limit?: number;
}): LiveOfficeEvent[] {
  const events: LiveOfficeEvent[] = [];
  const seen = new Set<string>();
  const add = (ev: Omit<LiveOfficeEvent, 'id'>) => {
    const id = createHash('sha256').update(`${ev.ts}|${ev.from}|${ev.to}|${ev.text}`).digest('hex').slice(0, 12);
    if (seen.has(id)) return;
    seen.add(id);
    events.push({id, ...ev});
  };

  // 1. Real meeting logs from gemini.md (bosses talking/handing off + staff answers)
  const files = [...new Set([join(dirname(opts.runtimeDir), 'gemini.md'), ...opts.meetingFiles])];
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const lines = readFileSync(file, 'utf8').split('\n');
      const matched: Array<{ts: string; who: string; body: string}> = [];
      for (const line of lines) {
        const m = LOG_LINE_RE.exec(line.trim());
        if (m) matched.push({ts: m[1]!, who: m[2]!.trim(), body: m[3]!.trim()});
      }
      // Take the newest lines (reverse chronological within top tasks)
      for (const item of matched.slice(-18).reverse()) {
        const from = classifyActor(item.who);
        const {to, kind} = classifyRecipient(from, item.body, opts.currentChair);
        if (from === to) continue;
        add({
          ts: item.ts,
          from,
          to,
          kind,
          text: shortText(item.body),
          source: 'gemini.md',
        });
      }
    } catch {
      // ignore unreadable meeting file
    }
  }

  // 2. Real company-router debug events (delegate / escalate / chair_set)
  for (const d of opts.debugEvents.slice(0, 12)) {
    const ts = d.ts.slice(11, 16);
    if (d.action === 'delegate') {
      const staffMatch = /\b(bot-[a-z]+-\d+)\b/i.exec(d.detail);
      add({
        ts,
        from: opts.currentChair,
        to: staffMatch?.[1] ?? 'bot-gpt-001',
        kind: 'handoff',
        text: shortText(d.detail),
        source: 'router',
      });
    } else if (d.action === 'escalate') {
      add({
        ts,
        from: 'gemini',
        to: 'codex',
        kind: 'handoff',
        text: shortText(d.detail),
        source: 'router',
      });
    } else if (d.action === 'chair_set') {
      const roleMatch = /chair\s*→\s*(claude|codex|gemini)/i.exec(d.detail);
      add({
        ts,
        from: 'owner',
        to: roleMatch?.[1]?.toLowerCase() ?? opts.currentChair,
        kind: 'talk',
        text: shortText(d.detail),
        source: 'router',
      });
    }
  }

  // 3. Real active batch manifests (e.g., 10-bot @github audit)
  const answersDir = join(opts.runtimeDir, 'chatgpt-answers');
  if (existsSync(answersDir)) {
    try {
      const manifests = readdirSync(answersDir)
        .filter(f => f.includes('-batch-') && f.endsWith('.json'))
        .map(f => ({f, mtime: statSync(join(answersDir, f)).mtimeMs}))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 3);
      for (const {f, mtime} of manifests) {
        const data = JSON.parse(readFileSync(join(answersDir, f), 'utf8')) as {task?: string; items?: Array<{thread: string}>};
        const count = data.items?.length ?? 0;
        if (count > 0) {
          const ts = new Date(mtime).toTimeString().slice(0, 5);
          add({
            ts,
            from: opts.currentChair,
            to: 'bot-gpt-001',
            kind: 'handoff',
            text: `Phát lô ${count} bot ChatGPT (${data.task ?? 'batch'})`,
            source: 'batch',
          });
        }
      }
    } catch {
      // ignore batch read errors
    }
  }

  return events.slice(0, opts.limit ?? 24);
}
