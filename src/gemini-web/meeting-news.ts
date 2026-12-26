import {createHash} from 'node:crypto';
import {parseMeetingFile} from './meeting-watch.js';

export interface MeetingNews {
  task: string;
  from: string;
  /** Whom the line calls; absent when it is a plain progress line. */
  to?: string;
  text: string;
}

const LOG_LINE = /^\s*(?:-\s*)?\[[^\]]*\]\s*([^:(]{1,40}?)\s*(?:\([^)]*\))?\s*:\s*(.*)$/;
const MENTION = /(?:^|[\s([{"'`])@(claude|codex-cli|codex|gemini|chatgpt|chair)(?![a-z0-9_-])/gi;
const NAMES: Record<string, string> = {claude: 'Claude', 'codex-cli': 'Codex CLI', codex: 'Codex', gemini: 'Gemini', chatgpt: 'ChatGPT'};

/** Log lines not in `seen`, and marks for all of them. Without `seen` (first look) nothing is news. */
export function meetingNews(text: string, seen?: string[]): {lines: string[]; news: MeetingNews[]} {
  const all = text.split('\n'), known = new Set(seen), lines: string[] = [], news: MeetingNews[] = [];
  for (const task of parseMeetingFile(text)) {
    if (task.log === undefined) continue;
    const chair = task.geminiChair ? 'Gemini' : task.provider ? NAMES[task.provider] : undefined;
    for (const line of all.slice(task.log + 1, task.end)) {
      const m = LOG_LINE.exec(line);
      if (!m) continue;
      const mark = createHash('sha256').update(`${task.id}\n${line.trim()}`).digest('hex').slice(0, 12);
      lines.push(mark);
      if (!seen || known.has(mark)) continue;
      const from = m[1].trim();
      const to = [...new Set([...m[2].matchAll(MENTION)].map(x => x[1].toLowerCase() === 'chair' ? chair : NAMES[x[1].toLowerCase()]))].filter(n => n && n !== from);
      news.push({task: task.id, from, ...(to.length ? {to: to.join(', ')} : {}), text: m[2].replace(/@(?:claude|codex-cli|codex|gemini|chatgpt|chair)\b:?\s*/gi, '').trim()});
    }
  }
  return {lines, news};
}

/** Title and body of one notification: who wrote to whom, in which project, and what. */
export function newsNotice(project: string, news: MeetingNews[]): {title: string; body: string} | undefined {
  const last = news.filter(n => n.to).at(-1) ?? news.at(-1);
  if (!last) return undefined;
  const more = news.length > 1 ? ` (+${news.length - 1} dòng khác)` : '';
  return {title: `${last.from}${last.to ? ` → ${last.to}` : ''} · ${project}`, body: `${last.text.slice(0, 160)}${last.text.length > 160 ? '…' : ''}${more}`};
}
