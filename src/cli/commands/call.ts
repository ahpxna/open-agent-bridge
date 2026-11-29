import {readFileSync} from 'node:fs';
import type {Command} from 'commander';
import {registerGptCommand} from './gpt.js';
import {CALL_TARGETS, cliCaller, dispatchBatchCall, dispatchCall, type BatchCallItem} from '../../gemini-web/company-call.js';

export function registerCallCommand(program: Command): void {
  const call = program.command('call').description('Call a company chat');
  registerGptCommand(call, true);
  call.command('batch <jsonFile>')
    .description('Fan out a JSON array of {thread, prompt, to?, chatUrl?} tasks in one black-box call (worker paces sends 1-by-1)')
    .option('--task <id>', 'Meeting TASK id to log all answers')
    .option('--file <path>', 'Explicit gemini.md path')
    .option('--registry-url <url>', 'Registry URL', 'http://localhost:4999')
    .action(async (jsonFile: string, opts: {task?: string; file?: string; registryUrl: string}) => {
      try {
        const items = JSON.parse(readFileSync(jsonFile, 'utf8')) as BatchCallItem[];
        const caller = (() => { try { return cliCaller(); } catch { return {author: 'Gemini', caller: 'cli-batch'}; } })();
        const result = await dispatchBatchCall(items, {task: opts.task, file: opts.file}, {
          ...caller, project: process.cwd(), identity: process.env.AGENT_BRIDGE_IDENTITY ?? 'global', registryUrl: opts.registryUrl,
        });
        console.log(JSON.stringify(result.dispatched, null, 2));
        if (result.dispatched.some(d => d.isError)) process.exitCode = 1;
      } catch (err) {console.error('oab call batch: ' + (err instanceof Error ? err.message : String(err))); process.exitCode = 1;}
    });
  for (const target of Object.keys(CALL_TARGETS).filter(target => target !== 'chatgpt')) {
    call.command(target + ' <msg>')
      .description('Call ' + target)
      .option('--task <id>', 'Meeting TASK id (default: company-desk)')
      .option('--file <path>', 'Explicit gemini.md path')
      .option('--registry-url <url>', 'Registry URL', 'http://localhost:4999')
      .action(async (msg: string, opts: {task?: string; file?: string; registryUrl: string}) => {
        try {
          const result = await dispatchCall(target, {prompt: msg, task: opts.task, file: opts.file}, {
            ...cliCaller(), project: process.cwd(), identity: process.env.AGENT_BRIDGE_IDENTITY ?? 'global', registryUrl: opts.registryUrl,
          });
          console.log(result.text);
        } catch (err) {console.error('oab call ' + target + ': ' + (err instanceof Error ? err.message : String(err))); process.exitCode = 1;}
      });
  }
}
