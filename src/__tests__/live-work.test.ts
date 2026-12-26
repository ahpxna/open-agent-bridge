import {mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {collectLiveOfficeState} from '../gemini-web/company-activity.js';
import {CompanyRouter} from '../gemini-web/company-router.js';
import {markWork, readLiveWork} from '../gemini-web/live-work.js';

let home: string, runtimeDir: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'live-work-'));
  runtimeDir = join(home, 'runtime');
  mkdirSync(join(home, '.claude/sessions'), {recursive: true});
  mkdirSync(runtimeDir);
});
afterEach(() => rmSync(home, {recursive: true, force: true}));

const claude = (pid: number, sessionId: string, status: string) => writeFileSync(join(home, `.claude/sessions/${pid}.json`),
  JSON.stringify({pid, sessionId, cwd: join(home, 'repo'), name: 'Fix login', status, statusUpdatedAt: 1}));

describe('live work', () => {
  it('counts only busy chats of running processes, and a job marker only while the job runs', () => {
    claude(11, 'busy-chat', 'busy');
    claude(12, 'idle-chat', 'idle');
    claude(13, 'dead-chat', 'busy');
    const read = () => readLiveWork({home, runtimeDir, alive: pid => pid !== 13});
    expect(read().map(w => w.sessionId)).toEqual(['busy-chat']);
    const done = markWork(runtimeDir, {provider: 'gemini', project: '/repo'});
    expect(read().map(w => w.provider)).toEqual(['claude', 'gemini']);
    done();
    expect(readdirSync(join(runtimeDir, 'live-work'))).toEqual([]);
  });

  it('shows each working chat as busy in the office, even when its role rests', () => {
    const state = {...new CompanyRouter(runtimeDir).readState(), resting: ['claude' as const, 'gemini' as const]};
    const project = join(home, 'repo');
    const {liveAgents} = collectLiveOfficeState({home, runtimeDir, statePath: join(runtimeDir, 'none.sqlite'), state, clients: [], debugEvents: [], identity: 'global',
      work: [
        {provider: 'claude', sessionId: '11111111-1111-4111-8111-111111111111', project, title: 'Fix login'},
        {provider: 'claude', sessionId: '22222222-2222-4222-8222-222222222222', project, title: 'Write docs'},
        {provider: 'gemini', project, title: 'Gemini app · Read files'},
      ]});
    const busy = liveAgents.filter(a => a.busy);
    expect(busy.map(a => a.currentTask).sort()).toEqual(['Fix login', 'Gemini app · Read files', 'Write docs']);
    expect(busy.every(a => a.online && !a.resting && a.projectPath === project)).toBe(true);
  });
});
