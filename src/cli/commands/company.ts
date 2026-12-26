import type {Command} from 'commander';
import {BOSS_ROLE_ALIASES, BOSS_ROLES, normalizeBossRole} from '../../gemini-web/boss-roles.js';
import {companyRuntime, readCompany, resolveLegacyBossBinding, setCompanyBoss, type CompanyRoster} from '../../gemini-web/company-roster.js';
import {CompanyRouter} from '../../gemini-web/company-router.js';

function print(roster: CompanyRoster): void {
  const roles = (r: CompanyRoster['default']) => BOSS_ROLES.map(role => role + ': ' + (r[role] ?? '(unset)')).join(' | ');
  console.log('Owner: user | ' + roles(roster.default) + ' | ChatGPT: worker | tracker: Codex progress tracker');
  for (const [project, overrides] of Object.entries(roster.projects)) console.log(project + ' | ' + roles({...roster.default, ...overrides}));
}

export function registerCompanyCommand(program: Command): void {
  const company = program.command('company')
    .description('Show or configure company chat IDs (codex = Desktop; codex-cli = CLI)')
    .action(() => print(readCompany()));
  company.command('set <role> <id>')
    .description('Bind an exact chat session ID to a boss role')
    .addHelpText('after', '\nRoles: ' + BOSS_ROLE_ALIASES.join(', ') + '\nAlias: codex-desktop = codex. Codex twins are never substituted for each other.')
    .option('--project <path>', 'Override for this project')
    .action((role: string, id: string, options: {project?: string}) => {
      try {
        const canonical = normalizeBossRole(role);
        if (!canonical) throw Error('Role must be ' + BOSS_ROLE_ALIASES.join(', '));
        if (options.project !== undefined && !options.project.trim()) throw Error('Expected a non-empty project path');
        if (!id.trim()) throw Error('Expected an explicit chat session ID');
        const binding = resolveLegacyBossBinding(canonical, id);
        if (binding.status !== 'ok') throw Error(binding.reason);
        setCompanyBoss(canonical, binding.id, options.project);
        console.log('updated ' + canonical);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
  company.command('claim-chair <role> <id>')
    .description('Claim Chair authority using the owner secret code (default 0112); rest the previous role only for a company-wide claim by default')
    .requiredOption('--secret <code>', 'Owner secret code (e.g. 0112)')
    .option('--project <path>', 'Project path or "all"', 'all')
    .option('--rest-previous', 'Also rest the previous Chair role in the whole company (default only for --project all)')
    .option('--no-rest-previous', 'Keep the previous Chair role active')
    .action((role: string, id: string, options: {secret: string; project?: string; restPrevious?: boolean}) => {
      try {
        const canonical = normalizeBossRole(role);
        if (!canonical) throw Error('Role must be ' + BOSS_ROLE_ALIASES.join(', '));
        const router = new CompanyRouter(companyRuntime());
        const claimed = router.claimChair({
          secret: options.secret,
          role: canonical,
          id,
          project: options.project,
          restPrevious: options.restPrevious,
        });
        console.log(`chair claimed: ${claimed.previousChair.role} (${claimed.previousChair.id}) -> ${claimed.newChair.role} (${claimed.newChair.id})`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
}
