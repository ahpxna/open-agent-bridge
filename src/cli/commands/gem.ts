import type {Command} from 'commander';
import {probeGeminiChat} from '../../client/gemini-chat-ask.js';

export function registerGemCommand(program: Command): void {
  program.command('gem').description('Probe the relay-owned Gemini plain-chat UI without sending')
    .requiredOption('--probe', 'Save ARIA snapshots of new chat, upload dialog and model picker')
    .action(async () => {
      for (const path of await probeGeminiChat()) console.log(path);
    });
}
