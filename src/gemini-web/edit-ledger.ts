import {appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {createHash, randomBytes} from 'node:crypto';
import {join} from 'node:path';

/**
 * Same store/format as scripts/edit-ledger.py (content-addressed blobs + ledger.jsonl),
 * so `edit-ledger.py list|diff|rollback` covers bridge-applied changes too.
 */
export interface LedgerFile {path: string; existed: boolean; sha256?: string; skipped?: string;}

const stamp = () => {
  const d = new Date(), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const isoLocal = () => {
  const d = new Date(), off = -d.getTimezoneOffset(), p = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return new Date(d.getTime() + off * 60000).toISOString().slice(0, 19) + (off >= 0 ? '+' : '-') + p(off / 60) + ':' + p(off % 60);
};

export function snapshotFiles(home: string, paths: string[]): LedgerFile[] {
  return paths.map(path => {
    if (!existsSync(path)) return {path, existed: false};
    if (!lstatSync(path).isFile()) return {path, existed: false, skipped: 'not a regular file'};
    const data = readFileSync(path);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const blob = join(home, 'blobs', sha256.slice(0, 2), sha256);
    if (!existsSync(blob)) {
      mkdirSync(join(home, 'blobs', sha256.slice(0, 2)), {recursive: true, mode: 0o700});
      const temp = `${blob}.${process.pid}.tmp`;
      writeFileSync(temp, data, {mode: 0o600});
      renameSync(temp, blob);
    }
    return {path, existed: true, sha256};
  });
}

export function recordEdit(home: string, entry: {agent: string; session: string; cwd: string; tool: string; paths: string[]} & Record<string, unknown>): string {
  const {paths, ...rest} = entry;
  const id = `${stamp()}-${randomBytes(3).toString('hex')}`;
  mkdirSync(home, {recursive: true, mode: 0o700});
  appendFileSync(join(home, 'ledger.jsonl'), JSON.stringify({id, time: isoLocal(), ...rest, files: snapshotFiles(home, paths)}) + '\n');
  return id;
}
