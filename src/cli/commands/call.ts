import type {Command} from 'commander';
import {registerGptCommand} from './gpt.js';
import {CALL_TARGETS, cliCaller, dispatchCall} from '../../gemini-web/company-call.js';

export function registerCallCommand(program: Command): void {
  const call = program.command('call').description('Call a company chat');
  registerGptCommand(call, true);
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
