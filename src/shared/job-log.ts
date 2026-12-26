import {mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

/** One job given to an employee, written by whatever process does the work; the office view shows it live. */
export interface EmployeeJob {
  id: string;
  who: 'chatgpt' | 'gemini-web' | 'gemini-app' | 'antigravity';
  pid: number;
  /** Session or agent id of the boss that asked. */
  boss?: string;
  project?: string;
  /** Thread name, chat link or chat id. */
  chat?: string;
  model?: string;
  prompt: string;
  /** Grows while the employee answers. */
  answer: string;
  state: 'working' | 'answered' | 'failed';
  startedAt: number;
  updatedAt: number;
}

const KEEP_MS = 7 * 24 * 60 * 60_000;
const ID = /^[\w.:-]{1,120}$/;
export const jobsDir = (runtimeDir = process.env.OAB_RUNTIME_DIR ?? join(homedir(), 'AgentBridge', 'runtime')) => join(runtimeDir, 'employee-jobs');

function save(dir: string, job: EmployeeJob): void {
  const path = join(dir, job.id + '.json'), tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(job), {mode: 0o600});
  renameSync(tmp, path);
}

/** Never throws: a full disk must not stop the job itself. */
export function startJob(job: Pick<EmployeeJob, 'id' | 'who' | 'prompt'> & Partial<EmployeeJob>, dir = jobsDir()):
  (patch: Partial<Omit<EmployeeJob, 'id' | 'who' | 'pid'>>) => void {
  let now = Date.now(), current: EmployeeJob = {pid: process.pid, answer: '', state: 'working', startedAt: now, updatedAt: now, ...job};
  if (!ID.test(current.id)) return () => undefined;
  const write = () => { try { save(dir, current); } catch { /* the job goes on without its record */ } };
  try {
    mkdirSync(dir, {recursive: true, mode: 0o700});
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      try { if (now - statSync(path).mtimeMs > KEEP_MS) rmSync(path, {force: true}); } catch { /* already gone */ }
    }
  } catch { /* same */ }
  write();
  return patch => {
    if (Object.entries(patch).every(([k, v]) => current[k as keyof EmployeeJob] === v)) return;
    now = Date.now();
    current = {...current, ...patch, updatedAt: now};
    write();
  };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Newest first. A job whose process ended without a result counts as failed. */
export function readJobs(dir = jobsDir()): EmployeeJob[] {
  let names: string[];
  try { names = readdirSync(dir).filter(n => n.endsWith('.json')); } catch { return []; }
  return names.flatMap(name => {
    try {
      const job = JSON.parse(readFileSync(join(dir, name), 'utf8')) as EmployeeJob;
      return [job.state === 'working' && !alive(job.pid) ? {...job, state: 'failed' as const} : job];
    } catch { return []; }
  }).sort((a, b) => b.startedAt - a.startedAt);
}
