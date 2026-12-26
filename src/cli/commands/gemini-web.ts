import {syncBridgeRules} from '../../shared/bridge-rules.js';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Command } from 'commander';
import { claudeRepoRunner } from '../../agent-gateway/gateway.js';
import { ReviewSessions } from '../../agent-gateway/repo-sessions.js';
import {NativeWorkflow} from '../../gemini-web/native-workflow.js';
import { GeminiWebStore } from '../../gemini-web/store.js';
import { SessionRouter, localThreads } from '../../gemini-web/session-router.js';
import { DeliveryJournal, AstraDispatcher } from '../../gemini-web/dispatcher.js';
import { ChannelTransport } from '../../client/channel-transport.js';
import { localRegistry } from '../../gemini-web/relay.js';
import { GeminiWebRelay } from '../../gemini-web/relay.js';
import { GeminiChat } from '../../gemini-web/gemini-chat.js';
import { serveGeminiChat } from '../../gemini-web/gemini-chat-service.js';
import { GeminiBrowser } from '../../gemini-web/gemini-browser.js';
import { clearPause } from '../../gemini-web/gemini-web-wake.js';
import { launchCodexSwitchPrompt } from '../../gemini-web/codex-accounts.js';
import { appDriver, IdleGate, NativeAppCoordinator, screenLocked, userAway, type GeminiDriver } from '../../gemini-web/native-app.js';
import { takeOver, giveBack, listHolds } from '../../gemini-web/takeover.js';

let rulesProblem='';
function shareBridgeRules(){
  const r=syncBridgeRules(),problem=r.state==='conflict'?r.reason??'':'';
  if(problem&&problem!==rulesProblem)console.error(`[Bridge rules] not shared: ${problem}`);
  if(r.state==='published')console.log(`[Bridge rules] shared with ${r.updated.length} files and ${r.chats} Claude chats`);
  rulesProblem=problem;
}
export function registerGeminiWebCommand(program: Command): void {
  const group = program.command('gemini-web').description('Durable relay for an existing Gemini web chat (approved browser worker required)')
    .option('--state <path>', 'SQLite state path', resolve(homedir(), '.open-agent-bridge/gemini-web.sqlite'));
  const withStore = async (action: (store: GeminiWebStore) => unknown | Promise<unknown>) => {
    const store = new GeminiWebStore(group.opts().state);
    try { const result = await action(store); if (result !== undefined) console.log(JSON.stringify(result, null, 2)); }
    finally { store.close(); }
  };
  group.command('login').description("Show a Gemini tab in the bridge's Chrome, wait until it is signed in, and let the bridge send again")
    .action(async () => {
      console.log('Đăng nhập Gemini trong tab vừa mở của Chrome bridge.');
      if (!(await new GeminiBrowser().signIn())) throw new Error('Gemini chưa đăng nhập xong');
      clearPause(dirname(resolve(group.getOptionValueSource('state') === 'cli' ? group.opts().state
        : process.env.OAB_GEMINI_STATE ?? resolve(homedir(), 'AgentBridge/runtime/gemini-web.sqlite'))));
      console.log('Đã đăng nhập; bridge gửi lại được.');
      process.exit(0);
    });
  group.command('native-config').description('Load reviewed exact project/chat bindings; never discovers or guesses chats').requiredOption('--file <path>')
    .action(o=>{const n=new NativeWorkflow(group.opts().state+'.native.sqlite');try{
      const config=JSON.parse(readFileSync(o.file,'utf8'));for(const route of config.routes)n.bind(route);n.enable();console.log(JSON.stringify({primary:'native',routes:n.routes()}));
    }finally{n.close();}});
  group.command('native-status').action(()=>{const n=new NativeWorkflow(group.opts().state+'.native.sqlite');try{console.log(JSON.stringify({enabled:n.enabled(),routes:n.routes(),pendingNotifications:n.outbox().length}));}finally{n.close();}});
  group.command('native-checkpoint').requiredOption('--id <id>').requiredOption('--token <token>').requiredOption('--phase <phase>')
    .requiredOption('--title <title>').requiredOption('--folder <path>').requiredOption('--account <account>')
    .requiredOption('--model <model>').requiredOption('--thinking <value>').requiredOption('--mode <mode>')
    .action(o=>withStore(s=>{if(!['submitting','submitted'].includes(o.phase))throw Error('Invalid phase');s.checkpointNative(o.id,o.token,o.phase,o.title,o.folder,o.mode,o.model,o.thinking,o.account);return {ok:true};}));
  group.command('bind').requiredOption('--conversation <id>').requiredOption('--chat-url <url>').requiredOption('--account <label>')
    .action(o => withStore(s => { s.bind(o.conversation, o.chatUrl, o.account); return s.bindings(); }));
  group.command('status').action(() => withStore(s => ({bindings: s.bindings(), jobs: s.list(), unsentResults: s.outbox().length})));
  group.command('claim').description('Lease one job; output contains a local worker capability, do not send it to Gemini')
    .option('--id <id>', 'Claim only this source chat job')
    .action(o => withStore(s => s.claim(600_000,o.id) ?? {idle: true}));
  group.command('hold').description('Take the pipeline back for a project (or "all"): interrupt its running Codex runs; the bridge queues instead of sending to its Codex/Gemini chats')
    .argument('[path]', 'Project folder (any worktree of it) or "all"', process.cwd())
    .option('--minutes <n>', 'Auto-release after this many minutes', '120')
    .action(async (path:string,o)=>{console.log(JSON.stringify(await takeOver(group.opts().state,path==='all'?'all':resolve(path),Number(o.minutes),'user (terminal)'),null,2));});
  group.command('release').description('Give the pipeline back: queued and interrupted work resumes')
    .argument('[path]', 'Project folder or "all"', process.cwd())
    .action((path:string)=>{console.log(JSON.stringify(giveBack(group.opts().state,path==='all'?'all':resolve(path)),null,2));});
  group.command('holds').description('List active holds').action(()=>{console.log(JSON.stringify(listHolds(group.opts().state),null,2));});
  group.command('worker-grant').description('Create a separate, job-scoped Gemini MCP handoff capability; controller lease stays private')
    .requiredOption('--id <id>').requiredOption('--token <token>')
    .action(o=>withStore(s=>s.workerGrant(o.id,o.token)));
  group.command('checkpoint').requiredOption('--id <id>').requiredOption('--token <token>')
    .requiredOption('--phase <phase>', 'submitting (before click) or submitted (visible prompt confirmed)')
    .requiredOption('--observed-url <url>').requiredOption('--observed-model <model>').requiredOption('--observed-thinking <level>', 'Must visibly be High/Cao')
    .action(o => withStore(s => {
      if (!['submitting','submitted'].includes(o.phase)) throw new Error('Invalid phase');
      s.checkpoint(o.id,o.token,o.phase,o.observedUrl,o.observedModel,o.observedThinking); return {ok:true};
    }));
  group.command('complete').requiredOption('--id <id>').requiredOption('--token <token>').requiredOption('--result-file <path>')
    .action(o => withStore(s => { s.complete(o.id,o.token,readFileSync(o.resultFile,'utf8')); return {ok:true}; }));
  group.command('block').requiredOption('--id <id>').requiredOption('--token <token>').requiredOption('--reason <reason>')
    .action(o => withStore(s => { s.block(o.id,o.token,o.reason); return {ok:true}; }));
  group.command('resolve').description('After inspecting the original chat, record a recovered answer or cancel; never resends')
    .requiredOption('--id <id>').requiredOption('--result-file <path>').option('--cancel')
    .action(o => withStore(s => { s.resolve(o.id,readFileSync(o.resultFile,'utf8'),!!o.cancel); return {ok:true}; }));
  group.command('routes').description('Inspect exact source chat to Codex mappings').action(() => {const router=new SessionRouter(group.opts().state+'.routes.sqlite');try{console.log(JSON.stringify(router.list(),null,2));}finally{router.close();}});
  group.command('send').description('Send an Astra task to the shared Argon endpoint')
    .option('--registry-url <url>', 'Loopback registry', 'http://localhost:4999')
    .requiredOption('--conversation <id>').requiredOption('--message-id <id>').requiredOption('--prompt-file <path>')
    .option('--identity <name>', 'Namespace', 'global')
    .action(async o => {
      const transport=new ChannelTransport({registryUrl:localRegistry(o.registryUrl)});
      const sent=await transport.postChannelMessage({fromAgentId:'astra-audit',toAgentId:'gemini-web-argon',conversationId:o.conversation,
        messageId:o.messageId,content:readFileSync(o.promptFile,'utf8'),kind:'task_request',identity:o.identity,
        expectsResponse:true,requiresAck:true,expiresAt:Date.now()+1_800_000});
      console.log(JSON.stringify({messageId:sent.messageId,queued:true}));
    });
  group.command('reply').description('Return an Astra response to an exact source session')
    .option('--registry-url <url>', 'Loopback registry', 'http://localhost:4999')
    .requiredOption('--to <id>').requiredOption('--conversation <id>').requiredOption('--reply-to <id>')
    .requiredOption('--message-id <id>', 'Stable ID reused on network retry').requiredOption('--result-file <path>')
    .option('--identity <name>', 'Namespace', 'global')
    .action(async o => {
      const transport=new ChannelTransport({registryUrl:localRegistry(o.registryUrl)});
      const reply=await transport.postChannelMessage({fromAgentId:'astra-audit',toAgentId:o.to,conversationId:o.conversation,
        replyTo:o.replyTo,messageId:o.messageId,content:readFileSync(o.resultFile,'utf8'),kind:'task_result',identity:o.identity,expectsResponse:false,requiresAck:false});
      await transport.postChannelAck({messageId:o.replyTo,conversationId:o.conversation,state:'answered',actorId:'astra-audit',actorType:'bridge'});
      console.log(JSON.stringify({messageId:reply.messageId,queued:true}));
    });
  group.command('run').description('Poll the local bridge; does not independently control Chrome')
    .option('--registry-url <url>', 'Loopback registry', 'http://localhost:4999')
    .option('--agent-id <id>', 'Stable Gemini endpoint', 'gemini-web-argon')
    .option('--identity <name>', 'Bridge namespace', 'global')
    .option('--allow-sender <ids>', 'Comma-separated exact sender IDs', '')
    .option('--allow-local-clients', 'Accept registered Claude/Codex sessions in this namespace across all projects')
    .option('--route-sessions', 'Reuse/import a persistent Codex partner for each source chat')
    .option('--codex-binary <path>', 'Codex executable', 'codex')
    .option('--worker-guide <path>', 'Worker guide path')
    .option('--native-driver <app>', 'ArgonGeminiDriver.app: deliver native jobs into their exact Gemini app chat')
    .option('--claude-reviewer', 'While Codex is out of quota, audit pending candidates in Codex-allowed projects with a read-only Claude session (uses Claude quota)')
    .option('--claude-binary <path>', 'Claude Code executable for --claude-reviewer', 'claude')
    .option('--once', 'One reconciliation pass')
    .action(o => withStore(async s => {
      const statePath = group.opts().state;
      // Its own per-repo session file: the gateway's AppOS repo reviews may run at the same time.
      const reviewRunner = o.claudeReviewer ? claudeRepoRunner(o.claudeBinary, new ReviewSessions(homedir(), join(dirname(statePath),'claude-reviewer-sessions.json')), 150_000, {name:'Bridge independent review'}) : undefined;
      const relay = new GeminiWebRelay(s, {registryUrl:o.registryUrl, agentId:o.agentId, identity:o.identity,
        allowLocalClients:!!o.allowLocalClients, allowedSenders:o.allowSender.split(',').map((v:string)=>v.trim()).filter(Boolean), projectPath:process.cwd(),statePath,codexBinary:o.codexBinary,onCodexOutage:()=>launchCodexSwitchPrompt(o.codexBinary),onSweep:shareBridgeRules,reviewRunner});
      if (o.routeSessions && !o.workerGuide) throw new Error('--worker-guide is required with --route-sessions');
      const journal = o.routeSessions ? new DeliveryJournal(statePath+'.dispatch.sqlite') : undefined;
      const router = journal ? new SessionRouter(statePath+'.routes.sqlite',localThreads(o.codexBinary)) : undefined;
      const dispatcher = journal ? new AstraDispatcher(journal,router!,{registryUrl:o.registryUrl,
        codexBinary:o.codexBinary,instructionsPath:o.workerGuide,identity:o.identity,statePath}) : undefined;
      const driver:GeminiDriver|undefined=o.nativeDriver?appDriver(o.nativeDriver,{mayActivate:()=>userAway(),noStealFocus:process.env.OAB_ALLOW_FOCUS_STEAL!=='1'}):undefined;
      const coordinator=new NativeAppCoordinator(s,{statePath,driver,idle:new IdleGate(),away:()=>userAway(),locked:screenLocked,wakeLegacy:job=>dispatcher?dispatcher.wakeGemini(job):Promise.resolve()});
      if(driver)s.markNativeDriver(o.nativeDriver);
      let stop = false;
      const halt = () => {stop=true;};
      process.on('SIGINT', halt); process.on('SIGTERM',halt);
      let closeGeminiChat: (() => Promise<void>) | undefined;
      try {
        if (!o.once) closeGeminiChat = await serveGeminiChat(dirname(resolve(statePath)), new GeminiChat(relay.geminiWebWake(), dirname(resolve(statePath))));
        do {
          try {
            await relay.tick();
            await coordinator.deliverReady();
            await coordinator.wakeGeminiMeetings();
            await coordinator.oversee();
            await coordinator.watchModels();
            await relay.tick();
            await dispatcher?.tick();
          }
          catch (err) { if (o.once) throw err; console.error(`[Gemini web] (${process.cwd()} / ${o.agentId}) Retry in 5s: ${String(err)}`); }
          if (!o.once && !stop) await new Promise(r=>setTimeout(r,5000));
        } while (!o.once && !stop);
      } finally {
        process.off('SIGINT',halt); process.off('SIGTERM',halt);
        try { await closeGeminiChat?.(); }
        finally { if(driver)s.markNativeDriver(null); journal?.close(); router?.close(); }
      }
    }));
}
