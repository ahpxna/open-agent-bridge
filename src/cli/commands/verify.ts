import type {Command} from 'commander';
import {companyRuntime} from '../../gemini-web/company-roster.js';
import {CompanyInstincts} from '../../gemini-web/company-instincts.js';
import {formatVerifyOneLine, runVerifyGate, type VerifyTier} from '../../gemini-web/verify-gate.js';

const TIERS = new Set<VerifyTier>(['quick', 'pre-commit', 'pre-pr', 'full']);

export function registerVerifyCommand(program: Command): void {
  program.command('verify [tier]')
    .description('Run commit-bound verification gate (quick | pre-commit | pre-pr | full) with 0 LLM calls')
    .option('--dir <path>', 'project directory to verify', process.cwd())
    .option('--learn', 'record failure patterns into SQLite company-instincts (0 LLM calls)')
    .option('--json', 'print JSON receipt')
    .action((tierArg: string | undefined, o: {dir: string; learn?: boolean; json?: boolean}) => {
      const tier = (tierArg ?? 'quick') as VerifyTier;
      if (!TIERS.has(tier)) {
        console.error(`Unknown verify tier "${tier}". Use: quick | pre-commit | pre-pr | full`);
        process.exitCode = 2;
        return;
      }
      const runtimeDir = companyRuntime();
      const receipt = runVerifyGate({dir: o.dir, tier, runtimeDir});
      if (o.learn) {
        const store = new CompanyInstincts(runtimeDir);
        try {
          store.recordOutcome({
            project: receipt.projectDir,
            task: `oab verify ${tier}`,
            outcome: receipt.ok ? 'pass' : 'fail',
            detail: receipt.summary,
          });
        } finally {
          store.close();
        }
      }
      if (o.json) console.log(JSON.stringify(receipt, null, 2));
      else console.log(formatVerifyOneLine(receipt));
      if (!receipt.ok) process.exitCode = 1;
    });
}
