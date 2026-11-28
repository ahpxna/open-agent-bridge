import type {Command} from 'commander';
import {BOSS_ROLES, isBoss, readCompany, setCompanyBoss, type CompanyRoster} from '../../gemini-web/company-roster.js';

function print(roster: CompanyRoster): void {
  const roles = (r: CompanyRoster['default']) => BOSS_ROLES.map(role => role + ': ' + (r[role] ?? '(unset)')).join(' | ');
  console.log('Owner: user | ' + roles(roster.default) + ' | ChatGPT: worker | tracker: Codex progress tracker');
  for (const [project, overrides] of Object.entries(roster.projects)) console.log(project + ' | ' + roles({...roster.default, ...overrides}));
}
export function registerCompanyCommand(program: Command): void {
  const company = program.command('company').description('Show or configure company chat IDs').action(() => print(readCompany()));
  company.command('set <role> <id>').option('--project <path>', 'Override for this project').action((role: string, id: string, options: {project?: string}) => {
    try {
      if (!isBoss(role)) throw Error('Role must be claude, codex or gemini');
      setCompanyBoss(role, id, options.project);
      console.log('updated ' + role);
    } catch (error) {console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;}
  });
}
