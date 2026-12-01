import type {Command} from 'commander';
import {companyRuntime} from '../../gemini-web/company-roster.js';
import {compileProjectContext} from '../../gemini-web/project-context.js';

export function registerContextCommand(program: Command): void {
  program.command('context [dir]')
    .description('Compile a <480-token onboarding context packet for a project (cached by Git HEAD SHA)')
    .option('--refresh', 'bypass SQLite cache and recompile')
    .option('--json', 'print JSON metadata + packet')
    .action((dirArg: string | undefined, o: {refresh?: boolean; json?: boolean}) => {
      const res = compileProjectContext({
        dir: dirArg ?? process.cwd(),
        runtimeDir: companyRuntime(),
        refresh: o.refresh,
      });
      if (o.json) console.log(JSON.stringify(res, null, 2));
      else console.log(res.packet);
    });
}
