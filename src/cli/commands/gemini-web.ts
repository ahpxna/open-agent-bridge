import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import {NativeWorkflow} from '../../gemini-web/native-workflow.js';
import { GeminiWebStore } from '../../gemini-web/store.js';
import { SessionRouter, localThreads } from '../../gemini-web/session-router.js';
import { DeliveryJournal, AstraDispatcher } from '../../gemini-web/dispatcher.js';
import { ChannelTransport } from '../../client/channel-transport.js';
import { localRegistry } from '../../gemini-web/relay.js';
import { GeminiWebRelay } from '../../gemini-web/relay.js';
import { appDriver, deliverNative, readJobLog, sendClarification, IdleGate, userAway, ScreenInUse, type GeminiDriver } from '../../gemini-web/native-app.js';
import { takeOver, giveBack, listHolds } from '../../gemini-web/takeover.js';

export function registerGeminiWebCommand(program: Command): void {
  const group = program.command('gemini-web').description('Durable relay for an existing Gemini web chat (approved browser worker required)')
    .option('--state <path>', 'SQLite state path', resolve(homedir(), '.open-agent-bridge/gemini-web.sqlite'));
  const withStore = async (action: (store: GeminiWebStore) => unknown | Promise<unknown>) => {
    const store = new GeminiWebStore(group.opts().state);
    try { const result = await action(store); if (result !== undefined) console.log(JSON.stringify(result, null, 2)); }
    finally { store.close(); }
  };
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
    .option('--once', 'One reconciliation pass')
    .action(o => withStore(async s => {
      const relay = new GeminiWebRelay(s, {registryUrl:o.registryUrl, agentId:o.agentId, identity:o.identity,
        allowLocalClients:!!o.allowLocalClients, allowedSenders:o.allowSender.split(',').map((v:string)=>v.trim()).filter(Boolean), projectPath:process.cwd(),statePath:group.opts().state});
      if (o.routeSessions && !o.workerGuide) throw new Error('--worker-guide is required with --route-sessions');
      const journal = o.routeSessions ? new DeliveryJournal(group.opts().state+'.dispatch.sqlite') : undefined;
      const router = journal ? new SessionRouter(group.opts().state+'.routes.sqlite',localThreads(o.codexBinary)) : undefined;
      const dispatcher = journal ? new AstraDispatcher(journal,router!,{registryUrl:o.registryUrl,
        codexBinary:o.codexBinary,instructionsPath:o.workerGuide,identity:o.identity,statePath:group.opts().state}) : undefined;
      // Native jobs: the relay itself types the job-scoped handoff into the exact existing
      // Gemini app chat. Transient failures retry once a minute (max 5); then the job is
      // blocked with the reason so the owning Claude chat falls back, labelled. A busy chat
      // is waited for instead (up to 3 hours). A job that cannot be routed is blocked the same way.
      // Gemini hides its window unless frontmost. An operation that would bring it forward over
      // the user's screen waits until the user is away (userAway), however many jobs are queued.
      const driver:GeminiDriver|undefined=o.nativeDriver?appDriver(o.nativeDriver,{mayActivate:()=>userAway()}):undefined;
      const attempts=new Map<string,{n:number;next:number;busySince?:number}>();
      // When Gemini is already visible, steps still wait for a short pause in typing/clicking
      // (deliveries ≤3 min, clarifications ≤1 min) so they never collide with the user's input.
      const idle=new IdleGate();
      const nativeDeliver=async(job:NonNullable<ReturnType<GeminiWebStore['get']>>)=>{
        const a=attempts.get(job.id)??{n:0,next:0};if(Date.now()<a.next)return;
        if(!await idle.ready('deliver:'+job.id,15,180_000))return;
        let target:{title:string;folder:string};
        const n=new NativeWorkflow(group.opts().state+'.native.sqlite');
        try{const r=n.jobRoute(job.message);target={title:r.title,folder:r.folder};}
        catch(error){
          if(job.message.meta?.workflow==='gateway-answer'){s.endAnswer(job.id,'Gemini native binding is unavailable');console.error(`[Gemini native] ${job.id}: binding unavailable`);}
          else{
            // A job that cannot be routed (plan not ready, source changed, identity mismatch) must
            // not spin every tick and hold the queue: retry once a minute, then block it.
            a.n++;a.next=Date.now()+60_000;attempts.set(job.id,a);
            console.error(`[Gemini native] ${job.id}: ${String(error)}${a.n>=5?' — blocking after 5 tries':''}`);
            if(a.n>=5){const c=s.claim(900_000,job.id);if(c?.token)s.block(job.id,c.token,`Not deliverable: ${error instanceof Error?error.message:String(error)}`);attempts.delete(job.id);}
          }
          return;
        }finally{n.close();}
        if(s.heldFor(target.folder))return;   // user takeover: the job stays queued
        const r=await deliverNative(s,job,target,driver!);
        // Waiting for the user to step away is neither a failure nor a busy chat.
        if(r.state==='waiting'){a.next=Date.now()+30_000;attempts.set(job.id,a);return;}
        console.error(`[Gemini native] ${job.id} → "${target.title}": ${r.state}${r.detail&&job.message.meta?.workflow!=='gateway-answer'?' — '+r.detail:''}`);
        // A busy chat (Gemini still working, or the user's draft) is not a failure: look again
        // every 3 minutes for up to 3 hours, then block with the reason.
        if(r.state==='busy'){
          a.busySince??=Date.now();a.next=Date.now()+180_000;attempts.set(job.id,a);
          if(Date.now()-a.busySince>3*3600_000){const c=s.claim(900_000,job.id);if(c?.token)s.block(job.id,c.token,`Gemini chat stayed busy for 3 hours: ${r.detail}`);attempts.delete(job.id);}
          return;
        }
        if(r.state!=='retry'){attempts.delete(job.id);return;}
        a.n++;a.next=Date.now()+60_000;attempts.set(job.id,a);
        if(a.n>=5){const c=s.claim(900_000,job.id);if(c?.token)s.block(job.id,c.token,`Native Gemini delivery failed 5 times: ${r.detail}`);attempts.delete(job.id);}
      };
      // Live oversight: Claude/Codex see what Gemini is visibly thinking and can correct it
      // mid-task. Clarifications go first; then one 5-minute check-in per tick at most.
      const planOf=(job:NonNullable<ReturnType<GeminiWebStore['get']>>)=>{
        const n=new NativeWorkflow(group.opts().state+'.native.sqlite');try{return n.jobPlan(job.message);}finally{n.close();}
      };
      const clarifyNext=new Map<string,number>();
      // A clarification that never reached Gemini is reported to both chats at once.
      const clarifyFailed=(job:NonNullable<ReturnType<GeminiWebStore['get']>>,c:{id:string;author:string;text:string},detail:string)=>{
        const n=new NativeWorkflow(group.opts().state+'.native.sqlite');
        try{n.notify(job.message,['claude','codex'],'clarify-failed:'+c.id,`Agent Bridge: the clarification from ${c.author} for job ${job.id} was NOT delivered to Gemini: ${detail}. Text: ${c.text.slice(0,500)}. Check argon_job(action="log", id="${job.id}") and resend or block the job; informational, no reply needed.`);}
        catch(error){console.error(`[Gemini clarify] notify: ${String(error)}`);}finally{n.close();}
      };
      const jobOver=(id:string)=>['blocked','completed','cancelled'].includes(s.get(id)?.state??'');
      const oversee=async()=>{
        for(const c of s.pendingClarifications()){
          if((clarifyNext.get(c.id)??0)>Date.now())continue;
          if(!await idle.ready('clarify:'+c.id,8,60_000))return;
          const job=s.get(c.jobId);
          if(!job||!['submitted','submitting'].includes(job.state)){
            s.markClarification(c.id,'failed','Job is no longer running in Gemini');if(job)clarifyFailed(job,c,'the job is no longer running in Gemini');continue;}
          const p=planOf(job);if(s.heldFor(p.route.folder))continue;
          const r=await sendClarification(driver!,{title:p.route.title,folder:p.route.folder},job.id,c.author,c.text,{jobOver});
          if(r.state==='waiting'){clarifyNext.set(c.id,Date.now()+30_000);return;}
          const final=r.state==='retry'&&c.attempts>=4?'failed':r.state==='retry'?'pending':r.state;
          s.markClarification(c.id,final,r.detail);clarifyNext.set(c.id,Date.now()+20_000);
          if(final==='failed')clarifyFailed(job,c,r.detail??'unknown');
          console.error(`[Gemini clarify] ${job.id} → "${p.route.title}": ${final}${r.detail?' — '+r.detail:''}`);
          return;
        }
        // Check-ins only read the screen, so they run only while the user is away.
        const job=s.oversightDue(300_000)[0];if(!job)return;
        if(!await userAway())return;
        if(job.message.meta?.workflow==='gateway-answer'){
          const n=new NativeWorkflow(group.opts().state+'.native.sqlite');
          try{
            const route=n.jobRoute(job.message);if(s.heldFor(route.folder))return;
            const log=await readJobLog(driver!,route,job.id);
            // Answer text/thinking never enters oversight logs or coordinator notifications.
            s.recordOversight(job.id,{lines:[],running:log?.running??false,writesFolder:log?.writesFolder??false});
            const quota=(log?.lines??[]).some(l=>/(usage|rate) limit|quota|limit reached|available again|try again (later|at|in)/i.test(l));
            if(log&&!log.running&&quota){n.reportAccountQuota(route.account,job.message.identity);s.endAnswer(job.id,'Gemini quota exhausted');}
            else if(log?.writesFolder)s.endAnswer(job.id,'Gemini attempted folder writes during an answer-only request');
            else if(!log?.running&&Date.now()-(s.idleSince(job.id)??Date.now())>=600_000)s.endAnswer(job.id,'Gemini stopped without submitting an answer');
          }finally{n.close();}
          return;
        }
        const p=planOf(job);if(s.heldFor(p.route.folder))return;
        const log=await readJobLog(driver!,{title:p.route.title,folder:p.route.folder},job.id);
        const wasIdle=s.idleSince(job.id)!==null;
        const fresh=s.recordOversight(job.id,log??{lines:[],running:false,writesFolder:false});
        console.error(`[Gemini check-in] ${job.id} → "${p.route.title}": ${log?`${fresh.length} new line(s), ${log.running?'running':'not running'}${log.writesFolder?', writes connected folder':''}`:'handoff message not visible'}`);
        const last=(log?.lines??[]).slice(-6).map(l=>'- '+l);
        // Gemini stopped without a result: never treat that as done.
        const quota=(log?.lines??[]).slice(-8).find(l=>/(usage|rate) limit|quota|limit reached|available again|try again (later|at|in)/i.test(l));
        if(log&&!log.running&&quota){
          const n=new NativeWorkflow(group.opts().state+'.native.sqlite');
          try{n.reportUnavailable(p.claude,'gemini','quota',`Gemini app showed: ${quota}`.slice(0,2000));}catch(error){console.error(`[Gemini check-in] availability: ${String(error)}`);}finally{n.close();}
          s.blockStopped(job.id,`Gemini ran out of quota mid-task ("${quota.slice(0,200)}"). No result was submitted.`);return;
        }
        if(!log||!log.running){
          const since=s.idleSince(job.id)??Date.now();
          if(Date.now()-since>=600_000){s.blockStopped(job.id,`Gemini stopped without submitting a result (stopped by the user, an error, or an unanswered question) and stayed idle 10 minutes. Last visible lines: ${(log?.lines??[]).slice(-4).join(' / ').slice(0,800)}`);return;}
          if(!wasIdle){
            const n=new NativeWorkflow(group.opts().state+'.native.sqlite');
            try{n.notify(job.message,['codex','claude'],`idle:${job.id}:${since}`,[`Agent Bridge: Gemini is no longer generating on job ${job.id} ("${p.route.title}") and has NOT submitted a result, so the job is not done.`,
              `Last visible lines:`,...last,`If it stopped to ask something or went off track, answer with argon_job(action="clarify", id="${job.id}", text="...") within 10 minutes and it continues; otherwise the job is blocked and Claude uses the labelled fallback.`].join('\n'));}
            finally{n.close();}
          }
          return;
        }
        if(!fresh.length&&!(log.writesFolder&&s.oversight(job.id).checkins===0))return;
        const text=[`Agent Bridge 5-minute check-in: Gemini is ${log.running?'still working':'no longer generating'} on job ${job.id} in its "${p.route.title}" app chat (plan ${p.id}).`,
          `Agreed objective: ${String(p.objective).slice(0,700)}`,`Allowed paths: ${p.paths.join(', ')}`,
          `New visible Gemini thinking/steps since the last check-in:`,...fresh.slice(-40).map(l=>'- '+l),
          ...(log.writesFolder?[`WARNING: the Gemini app says it is backing up the connected folder for this task, so it may be writing directly to ${p.route.folder} outside the review queue. Check git status there; if so, clarify: do not modify files, return a proposal via argon_worker_complete.`]:[]),
          `Compare this with the objective, acceptance criteria (argon_plan get ${p.id}) and the real project code/context you know. If Gemini is hallucinating, using wrong context, or drifting out of scope, call argon_job(action="clarify", id="${job.id}", text="<short, specific correction>") right away; the relay types it into Gemini's chat. If it is on track, do nothing: no reply, no file changes. Full log: argon_job(action="log", id="${job.id}").`].join('\n');
        const n=new NativeWorkflow(group.opts().state+'.native.sqlite');
        try{n.notify(job.message,['codex','claude'],`checkin:${job.id}:${Date.now()}`,text);}finally{n.close();}
        s.markOversightNotified(job.id);
      };
      if(driver)s.markNativeDriver(o.nativeDriver);
      let stop = false;
      const halt = () => {stop=true;};
      process.on('SIGINT', halt); process.on('SIGTERM',halt);
      try {
        do {
          try {
            await relay.tick();
            // One wake per job, persisted before queuing; reconnects never flood the chat.
            // Browser jobs go first so unavailable Codex routing cannot block Claude's worker.
            for(const queued of s.ready()){
              const job=s.get(queued.id)!;
              if(driver&&job.chatUrl.startsWith('native-task:')){await nativeDeliver(job);continue;}
              if(job.message.meta?.workflow==='gateway-answer')continue; // never wake a CLI/controller fallback
              try{await dispatcher?.wakeGemini(job);}catch(error){console.error(`[Gemini route] ${queued.id}: ${String(error)}`);}
            }
            if(driver){try{await oversee();}catch(error){if(!(error instanceof ScreenInUse))console.error(`[Gemini check-in] ${String(error)}`);}}
            await dispatcher?.tick();
          }
          catch (err) { if (o.once) throw err; console.error(`[Gemini web] Retry in 5s: ${String(err)}`); }
          if (!o.once && !stop) await new Promise(r=>setTimeout(r,5000));
        } while (!o.once && !stop);
      } finally { process.off('SIGINT',halt); process.off('SIGTERM',halt); if(driver)s.markNativeDriver(null); journal?.close(); router?.close(); }
    }));
}
