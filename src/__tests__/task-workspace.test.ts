import {mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {digest} from '../gemini-web/native-workflow.js';
import {findWorkspaceChanges} from '../gemini-web/task-workspace.js';

const clean: Array<() => void> = [];
afterEach(() => { while (clean.length) clean.pop()!(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'task-ws-')), tasks = join(root, 'tasks'), folder = join(root, 'Project');
  clean.push(() => rmSync(root, {recursive: true, force: true}));
  const put = (path: string, content: string | Buffer, mtime?: number) => { mkdirSync(join(path, '..'), {recursive: true}); writeFileSync(path, content); if (mtime) utimesSync(path, mtime, mtime); };
  const task = (id: string, connected = folder) => { mkdirSync(join(tasks, id, 'backup', connected), {recursive: true}); return join(tasks, id, 'workspace'); };
  const plan = {paths: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'logo.png'], base: {'src/a.ts': digest('a base\n'), 'src/b.ts': digest('b base\n'), 'src/c.ts': digest('c base\n'), 'logo.png': null}, route: {project: folder, title: 'Project', folder, account: 'user', status: 'active' as const, evidence: '', revision: 1}};
  return {tasks, folder, put, task, plan};
}

describe('Gemini Task working copy pickup', () => {
  it('finds the connected chat\'s working copy and returns only scope files that differ from the base', () => {
    const f = fixture(), ws = f.task('c_1111');
    f.put(join(ws, 'source', 'src/a.ts'), 'a edited by Gemini\n');
    f.put(join(ws, 'source', 'src/b.ts'), 'b base\n');
    f.put(join(ws, 'source', 'logo.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    f.put(join(ws, 'source', 'src/outside.ts'), 'not in scope\n');
    // Another chat on another folder is ignored, even with matching file names.
    f.put(join(f.task('c_2222', join(f.tasks, '..', 'Other')), 'src/a.ts'), 'wrong project\n');
    const w = findWorkspaceChanges(f.plan, f.tasks)!;
    expect(w).toMatchObject({task: 'c_1111', dir: join(ws, 'source'), unchanged: ['src/b.ts'], missing: ['src/c.ts'], skipped: ['logo.png']});
    expect(w.files).toEqual([{path: 'src/a.ts', content: 'a edited by Gemini\n'}]);
  });

  it('prefers the working copy with the most scope files, then the newest edit, and returns null without one', () => {
    const f = fixture();
    expect(findWorkspaceChanges(f.plan, f.tasks)).toBeNull();
    const old = f.task('c_old'), fresh = f.task('c_new');
    f.put(join(old, 'wt', 'src/a.ts'), 'old attempt\n', 1_000);
    f.put(join(fresh, 'wt', 'src/a.ts'), 'new attempt\n', 2_000);
    expect(findWorkspaceChanges(f.plan, f.tasks)!.files[0].content).toBe('new attempt\n');
    f.put(join(old, 'wt', 'src/b.ts'), 'b edited\n', 1_000);
    expect(findWorkspaceChanges(f.plan, f.tasks)).toMatchObject({task: 'c_old', files: [{path: 'src/a.ts'}, {path: 'src/b.ts'}]});
  });
});
