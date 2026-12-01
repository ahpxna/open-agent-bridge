import {resolve} from 'node:path';
import type {Command} from 'commander';
import {appendLog, readRegularMeetingFile, showTask} from '../../gemini-web/meeting-file.js';
import {meetingRoom} from '../../gemini-web/meeting-watch.js';

export function resolveMeetingFile(explicit?: string): string {
  const file = explicit ? resolve(explicit) : meetingRoom(process.cwd());
  if (!file) throw new Error('No gemini.md meeting room found for this directory (pass --file <path>)');
  return file;
}

function resolveAuthor(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_CODE_SESSION_ID?.trim()) return `Claude (${env.CLAUDE_CODE_SESSION_ID.trim()})`;
  if (env.CODEX_THREAD_ID?.trim()) return `Codex (${env.CODEX_THREAD_ID.trim()})`;
  throw new Error('Refusing to log without CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID');
}

export function logMeetingTask(id: string, text: string, opts: {status?: string; file?: string}, author = resolveAuthor()): void {
  appendLog(resolveMeetingFile(opts.file), id, author, text, opts.status);
  process.stdout.write('logged\n');
}

export function registerMeetingCommand(program: Command): void {
  const meeting = program.command('meeting').description('Read or update one TASK in gemini.md without loading the whole file');

  meeting
    .command('show <id>')
    .description('Show one TASK block header plus its last N Log lines')
    .option('--tail <n>', 'Number of trailing Log lines', '8')
    .option('--file <path>', 'Explicit gemini.md path (default: meetingRoom(cwd))')
    .action((id: string, opts: {tail: string; file?: string}) => {
      try {
        const file = resolveMeetingFile(opts.file);
        const read = readRegularMeetingFile(file);
        if (!read) throw new Error(`Meeting file unreadable: ${file}`);
        const tail = Number(opts.tail);
        const out = showTask(read.text, id, Number.isFinite(tail) ? tail : 8);
        if (out === undefined) throw new Error(`No such TASK "${id}" in ${file}`);
        process.stdout.write(`${out}\n`);
      } catch (err) {
        console.error(`oab meeting show: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    });

  meeting
    .command('log <id> <text>')
    .description('Append a timestamped Log line to one TASK and optionally update its status')
    .option('--status <status>', 'New status (open|doing|done|blocked[: reason])')
    .option('--file <path>', 'Explicit gemini.md path (default: meetingRoom(cwd))')
    .action((id: string, text: string, opts: {status?: string; file?: string}) => {
      try {
        logMeetingTask(id, text, opts);
      } catch (err) {
        console.error(`oab meeting log: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    });
}
