import {spawn} from 'node:child_process';
import {readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {companyRuntime} from '../gemini-web/company-roster.js';
import {resolveTaskFolder, runAppTask} from '../gemini-web/gemini-app-task.js';
import {appDriver, screenLocked, userInGemini} from '../gemini-web/native-app.js';
import {tryUiLock} from '../gemini-web/ui-lock.js';
import {jobsDir, startJob} from '../shared/job-log.js';
import {asker} from './chats.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export interface AppTaskAsk {folder: string; prompt: string; boss?: string; edit?: boolean; model?: string; timeoutMs?: number;
  /** Gemini opened the chat: it has the task and is working on it. */
  onStarted?: (chat: string) => void}

export function appTaskFolder(o: {folder?: string; meeting?: string; cwd: string; prompt: string}): string {
  const home = homedir();
  return resolveTaskFolder({...o, home, isDir, repos: () => readdirSync(home).filter(n => !n.startsWith('.')).map(n => join(home, n)).filter(isDir)});
}

/** The app shows one chat at a time, so a second task waits until the first has its answer. */
function tryTaskLock(path: string): (() => void) | undefined {
  try {
    writeFileSync(path, String(process.pid), {flag: 'wx', mode: 0o600});
    return () => rmSync(path, {force: true});
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    try { process.kill(Number(readFileSync(path, 'utf8')), 0); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EPERM') rmSync(path, {force: true}); }
    return undefined;
  }
}
async function until<T>(get: () => T | undefined | Promise<T | undefined>, deadline: number, why: string): Promise<T> {
  for (;;) {
    const got = await get();
    if (got) return got;
    if (Date.now() > deadline) throw Error(why);
    await sleep(3000);
  }
}

/** Runs one Task in the Gemini app, in the background: it never brings the app to the front. */
export async function askGeminiApp(o: AppTaskAsk): Promise<{title: string; model: string; reply: string}> {
  const runtime = companyRuntime(), timeoutMs = o.timeoutMs ?? 20 * 60_000, deadline = Date.now() + timeoutMs;
  const driver = appDriver(process.env.OAB_GEMINI_APP_DRIVER ?? join(homedir(), 'AgentBridge/bin/GeminiAppDriver.app'), {noStealFocus: true});
  const releaseTask = await until(() => tryTaskLock(join(runtime, 'gemini-app-task.lock')), deadline, 'Another Gemini app task is still running');
  let releaseUi: (() => void) | undefined, log: ReturnType<typeof startJob> | undefined;
  try {
    if (await screenLocked()) throw Error('The Mac is locked; the Gemini app cannot be used until it is unlocked');
    await until(async () => !(await userInGemini(() => driver.frontApp())), deadline, 'The user is working in the Gemini app');
    releaseUi = await until(() => tryUiLock(runtime, 'gemini-app-task') ?? undefined, deadline, 'Another bridge automation is using the screen');
    log = startJob({id: `gemini-app-${process.pid}-${Date.now()}`, who: 'gemini-app', prompt: o.prompt, ...asker(o.folder)}, jobsDir(runtime));
    const rule = o.edit ? 'You may change files in the connected folder only; do not commit or push.' : 'Read only: do not create, change or delete any file.';
    const done = await runAppTask(driver, {
      folder: o.folder, home: homedir(), prompt: `${o.prompt.trim()}\n\n${rule}`, model: o.model, timeoutMs,
      onSent: chat => {
        releaseUi?.(); releaseUi = undefined;
        log?.({chat});
        o.onStarted?.(chat);
      },
      onText: answer => log?.({answer}),
    });
    log({state: 'answered', answer: done.reply, model: done.model, chat: done.title});
    return done;
  } catch (e) {
    log?.({state: 'failed', answer: e instanceof Error ? e.message : String(e)});
    throw e;
  } finally { releaseUi?.(); releaseTask(); }
}

/** Runs the ask in its own process, so the caller returns at once and the answer lands in the TASK. */
export function startAppTask(o: AppTaskAsk & {task: string; meeting: string}): void {
  const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'gem-app', '--foreground', '--folder', o.folder, '--task', o.task, '--meeting', o.meeting,
    ...(o.edit ? ['--edit'] : []), ...(o.model ? ['--model', o.model] : []), ...(o.timeoutMs ? ['--wait', String(o.timeoutMs / 60_000)] : []), '-'],
  {detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {...process.env, ...(o.boss ? {OAB_CALLER: o.boss} : {})}});
  child.stdin!.end(o.prompt);
  child.unref();
}
