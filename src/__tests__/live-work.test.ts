import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {collectLiveOfficeState} from '../gemini-web/company-activity.js';
import {CompanyRouter} from '../gemini-web/company-router.js';
import {readLiveWork} from '../gemini-web/live-work.js';
import {jobsDir, readJobs, startJob} from '../shared/job-log.js';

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
  it('counts only busy chats of running processes, and an employee job only while it runs', () => {
    claude(11, 'busy-chat', 'busy');
    claude(12, 'idle-chat', 'idle');
    claude(13, 'dead-chat', 'busy');
    const read = () => readLiveWork({home, runtimeDir, alive: pid => pid !== 13});
    expect(read().map(w => w.sessionId)).toEqual(['busy-chat']);
    const log = startJob({id: 'j1', who: 'gemini-web', boss: 'busy-chat', project: '/repo', prompt: '@web\nFind it'}, jobsDir(runtimeDir));
    expect(read()[1]).toMatchObject({provider: 'gemini-chat', jobId: 'j1', boss: 'busy-chat', title: 'Find it'});
    log({state: 'answered', answer: 'Here'});
    expect(read()).toHaveLength(1);
    expect(readJobs(jobsDir(runtimeDir))[0]).toMatchObject({state: 'answered', answer: 'Here'});
  });

  it('shows each working chat as busy in the office, even when its role rests', () => {
    const state = {...new CompanyRouter(runtimeDir).readState(), resting: ['claude' as const, 'gemini' as const]};
    const project = join(home, 'repo');
    const {liveAgents} = collectLiveOfficeState({home, runtimeDir, statePath: join(runtimeDir, 'none.sqlite'), state, clients: [], debugEvents: [], identity: 'global',
      work: [
        {provider: 'claude', sessionId: '11111111-1111-4111-8111-111111111111', project, title: 'Fix login'},
        {provider: 'claude', sessionId: '22222222-2222-4222-8222-222222222222', project, title: 'Write docs'},
        {provider: 'chatgpt', jobId: 'a', boss: '11111111-1111-4111-8111-111111111111', title: 'Read files'},
        {provider: 'chatgpt', jobId: 'b', boss: '22222222-2222-4222-8222-222222222222', project, title: 'Read more'},
      ]});
    const busy = liveAgents.filter(a => a.busy);
    expect(busy.map(a => a.currentTask).sort()).toEqual(['Fix login', 'Read files', 'Read more', 'Write docs']);
    expect(busy.filter(a => a.kind === 'staff').map(a => [a.jobId, a.boss?.[0]])).toEqual([['a', '1'], ['b', '2']]);
    expect(busy.every(a => a.online && !a.resting && a.projectPath === project)).toBe(true);
  });
});
