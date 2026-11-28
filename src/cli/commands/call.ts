import type {Command} from 'commander';
import {registerGptCommand} from './gpt.js';
import {logMeetingTask} from './meeting.js';

export function registerCallCommand(program: Command): void {
  const call = program.command('call').description('Call ChatGPT or log a task message for a meeting peer');
  registerGptCommand(call);
  for (const [peer, tag] of [['claude', '@Claude'], ['codex', '@Codex'], ['gemini', '@Gemini']]) {
    call.command(`${peer} <msg>`)
      .description(`Log a task message for ${peer}`)
      .requiredOption('--task <id>', 'Meeting TASK id')
      .option('--file <path>', 'Explicit gemini.md path')
      .action((msg: string, opts: {task: string; file?: string}) => {
        try {
          logMeetingTask(opts.task, `${tag} ${msg}`, opts);
        } catch (err) {
          console.error(`oab call ${peer}: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
        }
      });
  }
}
