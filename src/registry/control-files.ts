import {existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {parsePolicy} from '../gemini-web/codex-policy.js';
import {parseProfile} from '../agent-gateway/chatgpt-runner.js';
import {recordEdit, type LedgerFile} from '../gemini-web/edit-ledger.js';
import {digest} from '../gemini-web/native-workflow.js';
import {assertNoSecrets, redactText, sensitivePath} from './control-security.js';
import {wakePolicySchema} from './chat-wake.js';

export const uploadPolicySchema = z.object({
  status: z.enum(['approved', 'pending', 'denied']), destination: z.string().min(1).refine(isAbsolute),
  scope: z.string().min(1), browserUnrestrictedFileAccess: z.boolean(), authorization: z.string().min(1),
}).strict();
interface LedgerEntry {id: string; time: string; agent: string; session?: string; tool?: string; files: LedgerFile[];}
export interface FileVersion {path: string; exists: boolean; hash: string | null; content: string; redacted: boolean;}

export function assertRegularPath(path: string, maxBytes = 2_000_000) {
  for (let part = resolve(path);; part = dirname(part)) {
    try {
      const stat = lstatSync(part);
      if (stat.isSymbolicLink()) throw Error('Không cho phép symlink');
      if (part === resolve(path) && (!stat.isFile() || stat.size > maxBytes)) throw Error('Chỉ cho phép tệp thường dưới giới hạn kích thước');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (part === dirname(part)) break;
  }
}

export class ControlFiles {
  readonly paths: Record<string, string>;
  constructor(readonly home: string, readonly runtime: string, readonly source: string, readonly ledger: string,
    readonly profilePath = join(runtime, 'chatgpt-profile.json'), private taskPaths: () => string[] = () => []) {
    this.paths = {
      'codex-policy': join(runtime, 'codex-policy.json'), 'upload-policy': join(runtime, 'upload-policy.json'),
      'wake-policy': join(runtime, 'wake-policy.json'),
      'chatgpt-profile': profilePath, workflow: join(runtime, 'WORKFLOW.md'), worker: join(runtime, 'WORKER.md'),
      'account-policy': join(source, 'packaging/account-policy.md'), 'claude-instructions': join(home, '.claude/CLAUDE.md'),
      'codex-instructions': join(home, '.codex/AGENTS.md'),
    };
    // Codex CLI's AGENTS.md links to the desktop's (codex-twins.ts): editing that one edits both.
    const cliInstructions = join(home, '.codex-cli/AGENTS.md');
    let linked = false; try { linked = lstatSync(cliInstructions).isSymbolicLink(); } catch { /* no CLI twin */ }
    if (!linked) this.paths['codex-cli-instructions'] = cliInstructions;
  }
  path(id: string) { if (!Object.hasOwn(this.paths, id)) throw Error('Tệp không nằm trong danh sách cho phép'); return this.paths[id]; }
  allowed(path: string) {
    if (!isAbsolute(path) || sensitivePath(path) || ![...Object.values(this.paths), ...this.taskPaths()].includes(path)) throw Error('Đường dẫn không nằm trong danh sách cho phép');
    assertRegularPath(path); return path;
  }
  version(path: string): FileVersion {
    this.allowed(path);
    const exists = existsSync(path), content = exists ? readFileSync(path, 'utf8') : '';
    return {path, exists, hash: exists ? digest(content) : null, content: redactText(content), redacted: redactText(content) !== content};
  }
  validate(id: string, content: string) {
    if (Buffer.byteLength(content) > 2_000_000) throw Error('Nội dung quá lớn');
    assertNoSecrets(content);
    if (!['codex-policy', 'upload-policy', 'chatgpt-profile', 'wake-policy'].includes(id)) return;
    let raw: unknown; try { raw = JSON.parse(content); } catch { throw Error('JSON không hợp lệ'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Cần một đối tượng JSON');
    assertNoSecrets(raw);
    if (id === 'codex-policy') {
      const strict = z.object({allowProjects: z.array(z.string().min(1).refine(isAbsolute)).nullable().optional(),
        trackerProject: z.string().min(1).refine(isAbsolute).nullable().optional(), trackerThread: z.string().uuid().nullable().optional(),
        effort: z.object({confirm: z.enum(['low','medium','high','xhigh','ultra']).optional(), audit: z.enum(['low','medium','high','xhigh','ultra']).optional(), default: z.enum(['low','medium','high','xhigh','ultra']).optional()}).strict().optional()}).strict();
      strict.parse(raw); if (!parsePolicy(raw)) throw Error('Codex policy không hợp lệ');
    } else if (id === 'upload-policy') uploadPolicySchema.parse(raw);
    else if (id === 'wake-policy') wakePolicySchema.parse(raw);
    else parseProfile(raw as Record<string, unknown>);
  }
  save(id: string, content: string, expectedHash: string | null) {
    const path = this.path(id); this.validate(id, content);
    const current = this.version(path);
    if (current.redacted) throw Error('Tệp có thông tin xác thực; sửa trực tiếp bên ngoài bảng điều khiển');
    if (current.hash !== expectedHash) throw Error('Tệp đã thay đổi; tải lại trước khi lưu');
    const ledgerId = this.write(path, content, 'control policy save');
    return {ledgerId, ...this.version(path)};
  }
  write(path: string, content: string | null, tool: string) {
    this.allowed(path);
    const id = recordEdit(this.ledger, {agent: 'user-ui', session: 'local-control', cwd: this.source, tool, paths: [path]});
    if (content === null) rmSync(path, {force: true});
    else {
      mkdirSync(dirname(path), {recursive: true, mode: 0o700});
      const temp = path + '.' + randomUUID() + '.tmp';
      try { writeFileSync(temp, content, {flag: 'wx', mode: existsSync(path) ? lstatSync(path).mode & 0o777 : 0o600}); renameSync(temp, path); }
      finally { rmSync(temp, {force: true}); }
    }
    return id;
  }
  entries(path?: string): LedgerEntry[] {
    if (path) this.allowed(path);
    const file = join(this.ledger, 'ledger.jsonl'); if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try {
        const e = JSON.parse(line) as LedgerEntry;
        const files = e.files.filter(f => { try { this.allowed(f.path); return !path || f.path === path; } catch { return false; } });
        return files.length ? [{id: e.id, time: e.time, agent: e.agent, tool: e.tool, files}] : [];
      } catch { return []; }
    }).reverse().slice(0, 200);
  }
  preview(id: string, path: string) {
    this.allowed(path);
    const entry = this.entries(path).find(e => e.id === id), file = entry?.files.find(f => f.path === path);
    if (!file || file.skipped) throw Error('Không có bản sao để khôi phục');
    let before: string | null = null;
    if (file.existed) {
      if (!file.sha256 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw Error('Bản sao không hợp lệ');
      const blob = join(this.ledger, 'blobs', file.sha256.slice(0, 2), file.sha256); assertRegularPath(blob);
      before = readFileSync(blob, 'utf8'); if (digest(before) !== file.sha256) throw Error('Bản sao đã thay đổi');
    }
    const current = this.version(path);
    return {id, path, current, before: before === null ? null : redactText(before), redacted: current.redacted || (before !== null && redactText(before) !== before),
      previewHash: digest(JSON.stringify([id, path, current.hash, file.sha256 ?? null]))};
  }
  rollback(id: string, path: string, previewHash: string) {
    const preview = this.preview(id, path);
    if (preview.previewHash !== previewHash) throw Error('Tệp đã đổi sau khi xem thử');
    if (preview.redacted) throw Error('Không khôi phục thông tin xác thực qua bảng điều khiển');
    const policy = Object.entries(this.paths).find(([, p]) => p === path)?.[0];
    if (policy && preview.before !== null) this.validate(policy, preview.before);
    return {ledgerId: this.write(path, preview.before, 'control rollback ' + id), ...this.version(path)};
  }
}
