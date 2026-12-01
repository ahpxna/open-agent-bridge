import {execFile, spawn} from 'node:child_process';
import {closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import {digest} from '../gemini-web/native-workflow.js';
import {recordEdit} from '../gemini-web/edit-ledger.js';
import {assertRegularPath} from './control-files.js';
import {assertNoSecrets, redactText} from './control-security.js';

const exec = promisify(execFile);
export type ControlExec = (binary: string, args: string[]) => Promise<string>;
export const controlExec: ControlExec = async (binary, args) => (await exec(binary, args, {timeout: 15_000, maxBuffer: 2_000_000, encoding: 'utf8'})).stdout;
export const SERVICE_NAMES = ['registry', 'relay', 'gateway', 'browser', 'antigravity'] as const;
const labelFor = (name: string) => {
  if (!(SERVICE_NAMES as readonly string[]).includes(name)) throw Error('Dịch vụ không được phép');
  return 'io.ahpxna.agent-bridge.' + name;
};
export type ServiceSchedule = (operation: {domain: string; label: string; plist: string; backup?: string; receipt: string}) => void;
export const scheduleService: ServiceSchedule = operation => {
  // The detached helper survives bootout of its own registry parent. No shell is used.
  const code = `const {execFileSync}=require('node:child_process'),fs=require('node:fs');const o=JSON.parse(process.argv[1]);
    setTimeout(()=>{try{if(o.backup){try{execFileSync('/bin/launchctl',['bootout',o.domain+'/'+o.label]);}catch{}execFileSync('/bin/launchctl',['bootstrap',o.domain,o.plist]);}
    else execFileSync('/bin/launchctl',['kickstart','-k',o.domain+'/'+o.label]);fs.writeFileSync(o.receipt,JSON.stringify({state:'done',at:Date.now()}),{mode:384});}
    catch(e){if(o.backup){fs.copyFileSync(o.backup,o.plist);try{execFileSync('/bin/launchctl',['bootstrap',o.domain,o.plist]);}catch{}}
    fs.writeFileSync(o.receipt,JSON.stringify({state:'failed',at:Date.now(),detail:'launchctl failed; previous plist restored when available'}),{mode:384});}},750);`;
  const child = spawn(process.execPath, ['-e', code, JSON.stringify(operation)], {detached: true, stdio: 'ignore'});
  child.on('error', () => {
    if (operation.backup) writeFileSync(operation.plist, readFileSync(operation.backup), {mode: 0o600});
    writeFileSync(operation.receipt, JSON.stringify({state: 'failed', at: Date.now(), detail: 'Không khởi chạy được helper; đã giữ bản plist cũ'}), {mode: 0o600});
  });
  child.unref();
};

export class ControlServices {
  constructor(private home: string, private runtime: string, private ledger: string, private exec: ControlExec = controlExec,
    private schedule: ServiceSchedule = scheduleService, private uid = process.getuid?.() ?? 0) {}
  path(name: string) { return join(this.home, 'Library/LaunchAgents', labelFor(name) + '.plist'); }
  async plist(name: string) {
    const path = this.path(name); assertRegularPath(path);
    return JSON.parse(await this.exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path])) as Record<string, unknown>;
  }
  async status(name: string) {
    const label = labelFor(name); let state = 'không chạy', pid: string | null = null;
    try {
      const result = await this.exec('/bin/launchctl', ['print', `gui/${this.uid}/${label}`]);
      state = /^\s*state = ([\w -]+)$/m.exec(result)?.[1] ?? 'đã nạp';
      pid = /^\s*pid = (\d+)$/m.exec(result)?.[1] ?? null;
    } catch { /* not loaded */ }
    const path = this.path(name);
    if (!existsSync(path)) return {name, label, state, pid, exists: false, arguments: [], hash: null};
    const plist = await this.plist(name), args = plist.ProgramArguments;
    if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) throw Error('ProgramArguments không hợp lệ');
    const safe = args.map(String).map(redactText);
    // A secret flag's following argument also stays private.
    for (let i = 1; i < safe.length; i++) if (/^--.*(?:token|secret|password|passwd|cookies?|api-key|access-key|auth|authorization|credential)(?:$|=)/i.test(String(args[i - 1]))) safe[i] = '[đã ẩn]';
    return {name, label, state, pid, exists: true, arguments: safe, hash: digest(readFileSync(path)), redacted: JSON.stringify(args) !== JSON.stringify(safe)};
  }
  logs(name: string) {
    const label = labelFor(name);
    return ['out', 'err'].map(stream => {
      const path = join(this.runtime, `${label}.${stream}.log`); assertRegularPath(path, Infinity);
      if (!existsSync(path)) return {stream, text: ''};
      const fd = openSync(path, 'r');
      try {
        const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, 32_768));
        readSync(fd, buffer, 0, buffer.length, size - buffer.length);
        let tail = buffer.toString('utf8');
        if (size > buffer.length) tail = tail.includes('\n') ? tail.slice(tail.indexOf('\n') + 1) : '';
        tail = redactText(tail).replace(/^[A-Za-z0-9+/=]{40,}\r?$/gm, '[đã ẩn dữ liệu mã hóa]');
        return {stream, text: tail.split('\n').slice(-120).join('\n')};
      }
      finally { closeSync(fd); }
    });
  }
  private receipt(name: string) { const dir = join(this.runtime, 'control-service-results'); mkdirSync(dir, {recursive: true, mode: 0o700}); return join(dir, labelFor(name) + '.json'); }
  result(name: string) { const path = join(this.runtime, 'control-service-results', labelFor(name) + '.json'); return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; }
  private idle(name: string) { if (this.result(name)?.state === 'scheduled') throw Error('Dịch vụ đang có thao tác chờ; đợi kết quả trước'); }
  restart(name: string) {
    this.idle(name);
    const label = labelFor(name), receipt = this.receipt(name);
    writeFileSync(receipt, JSON.stringify({state: 'scheduled', at: Date.now()}), {mode: 0o600});
    this.schedule({label, domain: `gui/${this.uid}`, plist: this.path(name), receipt});
    return {state: 'scheduled', reconnect: name === 'registry'};
  }
  async save(name: string, args: string[], expectedHash: string) {
    this.idle(name);
    if (!args.length || args.length > 100 || args.some(a => typeof a !== 'string' || a.length > 8192 || /[\0\r\n]/.test(a))) throw Error('Danh sách đối số không hợp lệ');
    assertNoSecrets(args);
    if (args.some(a => /^--.*(?:token|secret|password|passwd|cookies?|api-key|access-key|auth|authorization|credential)(?:$|=)/i.test(a))) throw Error('Không nhập thông tin xác thực vào đối số');
    const current = await this.status(name);
    if (current.hash !== expectedHash || current.redacted) throw Error('Plist đã đổi hoặc chứa thông tin xác thực');
    if (args[0] !== current.arguments[0]) throw Error('Giữ nguyên chương trình của dịch vụ');
    const plist = await this.plist(name), path = this.path(name), temp = mkdtempSync(join(tmpdir(), 'oab-control-plist-'));
    try {
      const candidate = join(temp, 'candidate.plist'); writeFileSync(candidate, JSON.stringify({...plist, ProgramArguments: args}), {mode: 0o600});
      await this.exec('/usr/bin/plutil', ['-convert', 'xml1', candidate]);
      await this.exec('/usr/bin/plutil', ['-lint', candidate]);
      assertRegularPath(path); if (digest(readFileSync(path)) !== expectedHash) throw Error('Plist đã đổi trong lúc kiểm tra');
      const ledgerId = recordEdit(this.ledger, {agent: 'user-ui', session: 'local-control', cwd: this.runtime, tool: 'control ProgramArguments', paths: [path]});
      const backupDir = join(this.runtime, 'control-service-backups'); mkdirSync(backupDir, {recursive: true, mode: 0o700});
      const backup = join(backupDir, ledgerId + '.plist'); writeFileSync(backup, readFileSync(path), {mode: 0o600});
      const stage = path + '.control.tmp'; writeFileSync(stage, readFileSync(candidate), {mode: 0o600, flag: 'wx'}); renameSync(stage, path);
      const receipt = this.receipt(name); writeFileSync(receipt, JSON.stringify({state: 'scheduled', ledgerId, at: Date.now()}), {mode: 0o600});
      this.schedule({label: labelFor(name), domain: `gui/${this.uid}`, plist: path, backup, receipt});
      return {ledgerId, state: 'scheduled', reconnect: name === 'registry'};
    } finally { rmSync(temp, {recursive: true, force: true}); }
  }
}
