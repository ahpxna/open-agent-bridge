import type {Command} from 'commander';
import {projectChats} from '../../gemini-web/top-chats.js';

export function registerTopChatsCommand(program:Command):void {
  program.command('top-chats')
    .description('Top three writing chats from the incremental edit-ledger index (recorded file edits)')
    .option('--project <path>','Project folder',process.cwd())
    .option('--area <path>','File or directory inside the project')
    .option('--json','Return the stored project snapshot as JSON')
    .action(o=>{
      const result=projectChats(o.project,undefined,o.area);
      if(o.json){console.log(JSON.stringify(result,null,2));return;}
      console.log(`${result.projectFolder}${result.area?' / '+result.area:''} — recorded file edits`);
      if(!result.topChats.length)console.log('No attributed edits recorded.');
      result.topChats.forEach((c,i)=>console.log(`${i+1}. ${c.provider} ${c.sessionId}${c.identityKind?' [binding]':''} | ${c.edits} edits | ${c.lastActivity}${c.title?' | '+c.title:''}`));
    });
}
