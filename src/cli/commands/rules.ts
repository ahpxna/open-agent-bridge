import type {Command} from 'commander';
import {rulesPlaces, syncBridgeRules} from '../../shared/bridge-rules.js';

export function registerRulesCommand(program: Command): void {
  const print = (r: ReturnType<typeof syncBridgeRules>) => {
    if (r.state === 'conflict') { console.error(`Rules not shared: ${r.reason}`); process.exitCode = 1; return; }
    if (r.state === 'waiting') console.log('A new edit is being shared within two minutes; `oab rules sync` does it now.');
    else if (r.state === 'published') console.log(`Shared. Updated: ${r.updated.join(', ') || 'nothing else to change'}. Open Claude chats told: ${r.chats}; open Codex chats see it with their next oab command.`);
    else console.log(`Every copy is the same since ${new Date(r.at).toLocaleString()}.`);
  };
  const rules = program.command('rules')
    .description('Bridge rules shared by every agent: edit the managed block in any one file; the bridge copies it to the others and tells open chats')
    .action(() => { print(syncBridgeRules()); const p = rulesPlaces(); console.log([...p.hosts, p.workflow].join('\n')); });
  rules.command('sync').description('Share the latest edit now instead of within two minutes').action(() => print(syncBridgeRules({force: true})));
}
