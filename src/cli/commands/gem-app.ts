import type {Command} from 'commander';
import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {appTaskFolder, askGeminiApp, startAppTask} from '../../client/gemini-app-ask.js';
import {appendLog} from '../../gemini-web/meeting-file.js';
import {resolveMeetingFile} from './meeting.js';

function logAnswer(meeting: string, task: string, folder: string, r: {title: string; model: string; reply: string}): void {
  const dir = join(dirname(meeting), 'runtime', 'gemini-app-answers');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const path = join(dir, `${task}-${randomUUID()}.md`);
  writeFileSync(path, r.reply, {mode: 0o600});
  appendLog(meeting, task, `Gemini (app chat "${r.title.replace(/[()]/g, '')}", ${r.model})`,
    `@chair answer (folder ${folder}, ${r.reply.length} chars, full: ${path}): ${r.reply.replace(/\s+/g, ' ').trim().slice(0, 260)}`);
}

export function registerGemAppCommand(program: Command): void {
  program.command('gem-app [prompt...]')
    .description('Run one task in the Gemini app inside a local folder, in the background (for questions without files use gem)')
    .option('--folder <path>', 'repo to connect: a path, or a name under home (default: the TASK\'s project, this folder\'s repo, or the one repo the prompt names)')
    .option('--edit', 'let it change files in that folder (default: read only)')
    .option('--model <name>', 'model as the app names it', 'Helium')
    .option('--task <id>', 'return at once; log the answer to this gemini.md TASK and wake its chair')
    .option('--meeting <path>', 'gemini.md for --task (default: this folder meeting room)')
    .option('-o, --out <path>', 'write the answer to a file and print only its size')
    .option('--wait <minutes>', 'how long to wait', '20')
    .option('--foreground', 'with --task: stay until the answer is logged')
    .action(async (words: string[], o) => {
      const raw = words.join(' '), meeting = o.task ? resolveMeetingFile(o.meeting) : undefined;
      try {
        const prompt = raw === '-' ? readFileSync(0, 'utf8') : raw;
        if (!prompt.trim()) throw new Error('Provide a prompt');
        const folder = appTaskFolder({folder: o.folder, meeting, cwd: process.cwd(), prompt});
        const ask = {folder, prompt, edit: !!o.edit, model: o.model as string, timeoutMs: Number(o.wait) * 60_000,
          onStarted: (chat: string) => console.error(`Gemini app is working on it (chat "${chat}", folder ${folder})`)};
        if (meeting && !o.foreground) {
          startAppTask({...ask, task: o.task, meeting});
          console.log(`started on ${folder}; answer will be logged to TASK ${o.task} and wake its chair`);
          return;
        }
        const r = await askGeminiApp(ask);
        if (meeting) logAnswer(meeting, o.task, folder, r);
        else if (o.out) { writeFileSync(o.out, r.reply); console.log(`saved ${o.out} (${r.reply.length} chars)`); }
        else console.log(r.reply);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (meeting && o.foreground) appendLog(meeting, o.task, 'Gemini (app)', `@chair failed: ${message}`);
        console.error(message);
        process.exitCode = 1;
      }
    });
}
