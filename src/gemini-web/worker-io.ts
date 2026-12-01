/** Gemini's app cuts every tool result at 32 KB, while one job's context (its rules, request and
 * files) can be several times that. Each page stays under PAGE_BYTES; `next.cursor` continues. */
export const PAGE_BYTES = 28_000;
const LONG_LINE = 4_000;
const HOW_TO = 'More context follows: call argon_worker_context again with cursor=next.cursor (same jobId and capability) until a page has no next. A part of one request, rule or file carries startLine/endLine/totalLines; join the parts in order.';

/** `lean`: whether this file read carries only the files (the job was already briefed); fixed on its first page. */
type Cursor = {paths: string[]; item: number; line: number; page: number; lean?: boolean};
type Part = {startLine: number; endLine: number; totalLines: number};
type Page = Record<string, unknown> & {projectRules?: unknown[]; files?: unknown[]};
type Item = {field: 'request' | 'projectRules' | 'files'; lines: string[]; put: (page: Page, text: string, part?: Part) => void; undo: (page: Page) => void};

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
/** Lines with their endings; a very long line counts as several, so a page can always hold one. */
function split(text: string): string[] {
  const out: string[] = [];
  for (const l of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) for (let i = 0; i < l.length; i += LONG_LINE) out.push(l.slice(i, i + LONG_LINE));
  return out;
}

export const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
export function decodeCursor(s: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Cursor;
    if (Array.isArray(c.paths) && c.paths.every(p => typeof p === 'string') && [c.item, c.line, c.page].every(n => Number.isInteger(n) && n >= 0) && [undefined, true, false].includes(c.lean)) return c;
  } catch { /* below */ }
  throw Error('Invalid context cursor: pass next.cursor exactly as the previous page returned it');
}

/** One page of a worker context: the job brief first, then the request, rules and files in order. */
export function pageContext(ctx: Record<string, unknown>, paths: string[], from?: Cursor, budget = PAGE_BYTES): Page {
  const {request, projectRules, files, lean, ...core} = ctx;
  const items: Item[] = [];
  if (typeof request === 'string') items.push({field: 'request', lines: split(request),
    put: (page, text, part) => { page.request = text; if (part) page.requestPart = part; },
    undo: page => { delete page.request; delete page.requestPart; }});
  for (const [field, list, key] of [['projectRules', projectRules, 'content'], ['files', files, 'content']] as const)
    if (Array.isArray(list)) for (const entry of list as Array<Record<string, unknown>>) {
      const text = entry[key];
      items.push({field, lines: typeof text === 'string' ? split(text) : [],
        put: (page, t, part) => { (page[field] ??= []).push(typeof text === 'string' ? {...entry, [key]: t, ...part} : entry); },
        undo: page => { page[field]!.pop(); }});
    }
  const number = from?.page ?? 1;
  const page: Page = from ? {jobId: core.jobId, page: number, untrusted: true}
    : {...core, ...(Array.isArray(projectRules) ? {projectRules: []} : {}), ...(Array.isArray(files) ? {files: []} : {})};
  const reserve = bytes({next: {cursor: encodeCursor({paths, item: 9999, line: 9_999_999, page: 9999, lean: true}), remaining: {request: true, projectRules: 999, files: 99}, howTo: HOW_TO}}) + 16;
  let item = from?.item ?? 0, line = from?.line ?? 0, placed = 0;
  const fits = () => bytes(page) <= budget - reserve;
  while (item < items.length) {
    const it = items[item], total = it.lines.length;
    const take = (k: number) => it.put(page, it.lines.slice(line, line + k).join(''), line === 0 && line + k === total ? undefined : {startLine: line + 1, endLine: line + k, totalLines: total});
    take(total - line);
    if (fits()) { item++; line = 0; placed++; continue; }
    it.undo(page);
    // As many lines as fit; a page always carries at least one, so reading always moves on.
    let lo = 0, hi = total - line - 1;
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); take(mid); const ok = fits(); it.undo(page); if (ok) lo = mid; else hi = mid - 1; }
    if (lo === 0 && placed) break;
    take(Math.max(lo, 1)); line += Math.max(lo, 1);
    if (line >= total) { item++; line = 0; }
    break;
  }
  if (item < items.length) {
    const left = items.slice(item);
    page.next = {cursor: encodeCursor({paths, item, line, page: number + 1, ...(typeof lean === 'boolean' ? {lean} : {})}),
      remaining: {request: left.some(i => i.field === 'request'), projectRules: left.filter(i => i.field === 'projectRules').length, files: left.filter(i => i.field === 'files').length},
      howTo: HOW_TO};
  }
  return page;
}

export type FileEdit = {path: string; oldText: string; newText: string};
/** Applies exact-text edits in order; each oldText must occur exactly once in the text as edited so far. */
export function applyEdits(path: string, text: string, edits: FileEdit[]): string {
  edits.forEach((e, k) => {
    const at = text.indexOf(e.oldText), again = at < 0 ? -1 : text.indexOf(e.oldText, at + 1);
    if (at < 0 || again >= 0) throw Error(`Edit ${k + 1} for ${path}: oldText ${at < 0 ? 'was not found' : 'occurs more than once'} in the file as edited so far. Copy it exactly from the file, with enough surrounding lines to be unique, or send the whole file in files.`);
    text = text.slice(0, at) + e.newText + text.slice(at + e.oldText.length);
  });
  return text;
}
