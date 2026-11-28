import type {Command} from 'commander';

/** `oab order`: send the user's own command, in the orchestration form, to the project's chat. */
export function registerOrderCommand(program:Command):void {
  program.command('order <text...>')
    .description("Send your own command to a project's chat as a user command (you confirm it in a macOS dialog)")
    .option('-p, --project <path>','Project folder',process.cwd())
    .option('--to <agentId>','Exact chat (default: the project\'s live Claude chat, else Codex)')
    .option('--done <criteria>','Done when …')
    .option('--scope <paths>','Files or folders in scope')
    .option('--worker <name>','Who should do it: claude, codex, gemini, antigravity, chatgpt')
    .option('--registry-url <url>','Registry URL',process.env.OAB_REGISTRY_URL||'http://localhost:4999')
    .action(async(words:string[],o)=>{
      const r=await fetch(`${o.registryUrl}/user/command`,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({text:words.join(' '),project:o.project,to:o.to,done:o.done,scope:o.scope,worker:o.worker})});
      const j=await r.json().catch(()=>({})) as Record<string,unknown>;
      if(!r.ok){console.error(String(j.error??`HTTP ${r.status}`));process.exit(1);}
      console.log(`Sent to ${j.name} (${j.to})${j.deliveryState?` — ${j.deliveryState}`:''}`);
    });
}
