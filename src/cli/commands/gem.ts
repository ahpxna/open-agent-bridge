import type {Command} from 'commander';
import {spawn} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {buildPrompt} from '../../client/chatgpt-ask.js';
import {askGeminiChat, probeGeminiChat, waitGeminiChat, type GeminiChatPoll} from '../../client/gemini-chat-ask.js';
import {appendLog} from '../../gemini-web/meeting-file.js';
import {resolveMeetingFile} from './meeting.js';

function extractPatch(reply: string): string | undefined {
  const blocks = [...reply.matchAll(/```(?:diff|patch)\n([\s\S]*?)```/g)].map(m => m[1]!.trim()).filter(Boolean);
  return blocks.length ? blocks.join('\n\n') + '\n' : undefined;
}

export function logGeminiChatAnswer(
  meeting: string,
  task: string,
  ids: {conversationId: string; messageId: string; model?: string},
  result: GeminiChatPoll,
): void {
  const author = `Gemini chat (${ids.conversationId.slice(0, 12)}, ${result.state === 'answered' ? result.model : ids.model ?? 'auto'})`;
  if (result.state === 'pending') {
    appendLog(meeting, task, author, `@chair still running; later: oab gem --wait-id ${ids.conversationId}:${ids.messageId} --task ${task}`);
    return;
  }
  if (result.state === 'failed') {
    appendLog(meeting, task, author, `@chair failed: ${result.error}`);
    return;
  }
  const dir = join(dirname(meeting), 'runtime', 'gemini-chat-answers');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const base = join(dir, `${task}-${ids.messageId}`);
  const answerPath = `${base}.md`;
  writeFileSync(answerPath, result.reply, {mode: 0o600});
  const patch = extractPatch(result.reply);
  let patchNote = '';
  if (patch) {
    const patchPath = `${base}.patch`;
    writeFileSync(patchPath, patch, {mode: 0o600});
    patchNote = `, patch: ${patchPath}`;
  }
  const head = result.reply.replace(/\s+/g, ' ').trim().slice(0, 260);
  appendLog(meeting, task, author, `@chair answer (${result.reply.length} chars, full: ${answerPath}${patchNote}): ${head}`);
}

export function registerGemCommand(program: Command): void {
  program.command('gem [prompt...]')
    .description('Ask Gemini on the web (Helium, else Auto): no access to local folders; for work inside a repo use gem-app. --probe saves its UI')
    .option('--probe', 'Save ARIA snapshots of new chat, upload dialog and model picker without sending')
    .option('-f, --file <path>', 'append a file text (repeatable)', (v: string, a: string[]) => [...a, v], [])
    .option('-t, --thread <name>', 'shared thread name (default: current folder name)')
    .option('--chat <url>', 'bind this thread to an existing Gemini chat URL')
    .option('--code <github-url-or-folder>', 'attach a GitHub repo URL or sanitized git-tracked folder copy')
    .option('--task <id>', 'return at once; log the answer to this gemini.md TASK and wake its chair')
    .option('--meeting <path>', 'gemini.md for --task (default: this folder meeting room)')
    .option('-o, --out <path>', 'write the answer to a file and print only its size')
    .option('--wait <minutes>', 'how long to wait', '10')
    .option('--wait-id <conversation:message>', 'keep waiting for an earlier ask')
    .action(async (words: string[], o) => {
      try {
        if (o.probe) {
          for (const path of await probeGeminiChat()) console.log(path);
          return;
        }
        const raw = words.join(' ');
        if (!o.waitId && !raw.trim()) throw new Error('Provide a prompt (or --probe)');
        const thread = o.thread || basename(process.cwd()) || 'default';
        const meeting = o.task ? resolveMeetingFile(o.meeting) : undefined;
        const ask = o.waitId
          ? {conversationId: String(o.waitId).split(':')[0]!, messageId: String(o.waitId).split(':')[1]!, model: 'auto'}
          : await askGeminiChat({
              prompt: buildPrompt(raw === '-' ? readFileSync(0, 'utf8') : raw, o.file),
              thread,
              chatUrl: o.chat,
              code: o.code,
            });
        if (meeting && !o.waitId) {
          spawn(process.execPath, [process.argv[1]!, 'gem', '--wait-id', `${ask.conversationId}:${ask.messageId}`,
            '--task', o.task, '--meeting', meeting, '--wait', String(o.wait)],
          {detached: true, stdio: 'ignore'}).unref();
          console.log(`sent (${ask.model}); answer will be logged to TASK ${o.task} and wake its chair`);
          return;
        }
        const r = await waitGeminiChat(ask, Number(o.wait) * 60_000);
        if (meeting) {
          logGeminiChatAnswer(meeting, o.task, ask, r);
          return;
        }
        if (r.state === 'pending') {
          console.error(`still running; later: oab gem --wait-id ${ask.conversationId}:${ask.messageId}`);
          process.exitCode = 3;
        } else if (r.state === 'failed') {
          console.error(`Gemini chat ${r.error}`);
          process.exitCode = 2;
        } else if (o.out) {
          writeFileSync(o.out, r.reply);
          console.log(`saved ${o.out} (${r.reply.length} chars)`);
        } else {
          console.log(r.reply);
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
}
