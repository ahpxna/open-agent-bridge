import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {afterEach, expect, it, vi} from 'vitest';
import {CODEX_MAX_OUTAGE_MS, codexHome, codexLiveRateLimits, codexLoginStamp, codexReadingReset, codexRecovery, latestCodexRateReading, loginChanged, parseCodexRateLimits} from '../gemini-web/codex-quota.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {codexPolicyLoader} from '../gemini-web/codex-policy.js';
import {availabilityNoticeTargets, GeminiWebRelay} from '../gemini-web/relay.js';
import {buildWorkerStatus, readWorkerStatusLine, workerStatusPath} from '../gemini-web/worker-status.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {AstraDispatcher, CodexBusy, DeliveryJournal} from '../gemini-web/dispatcher.js';
import {SessionRouter} from '../gemini-web/session-router.js';
import type {RegistryClient} from '../client/registry-client.js';
import type {ChannelTransport} from '../client/channel-transport.js';
import type {AgentRegistration, ChannelAck, ChannelMessage} from '../types/messages.js';

const clean:Array<()=>void>=[];afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();while(clean.length)clean.pop()!();});
function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'codex-quota-'))),home=join(root,'codex'),path=join(root,'state'),base=Date.now();let now=base;
  mkdirSync(home);const auth=join(home,'auth.json');writeFileSync(auth,'test login metadata');utimesSync(auth,new Date(base-60_000),new Date(base-60_000));
  vi.stubEnv('CODEX_HOME',home);
  const n=new NativeWorkflow(path+'.native.sqlite',()=>now,join(root,'codex-policy.json'),home);
  const claude={agentId:'claude-a',identity:'global',entryType:'client',projectPath:root,clientInfo:{clientName:'claude-code',clientVersion:'test'},sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  n.bind({project:root,folder:root,title:'Test',account:'test',status:'active',evidence:'Fixture binding'});
  clean.push(()=>{n.close();chmodSync(auth,0o600);rmSync(root,{recursive:true,force:true});});
  return {root,home,path,auth,base,n,claude,time:(t:number)=>{now=t;}};
}
function rollout(home:string,at:number,primary=53,secondary=8,reached:string|null=null,info=false,name='reading',limit_id='codex'){
  const day=new Date(at).toISOString().slice(0,10).split('-'),dir=join(home,'sessions',...day);mkdirSync(dir,{recursive:true});
  const rate_limits={limit_id,primary:{used_percent:primary,resets_at:Math.trunc((at+3600_000)/1000)},secondary:{used_percent:secondary,resets_at:Math.trunc((at+7*86_400_000)/1000)},rate_limit_reached_type:reached};
  const line=JSON.stringify({timestamp:new Date(at).toISOString(),type:'event_msg',payload:{type:'token_count',...(info?{info:{rate_limits}}:{rate_limits}),private_text:'must never leave the reader'}}),path=join(dir,name+'.jsonl');
  writeFileSync(path,line+'\n');utimesSync(path,new Date(at+10),new Date(at+10));return {path,line};
}
it('uses CODEX_HOME and stat-only login stamps, including unreadable auth files and legacy outages',()=>{
  const f=fixture(),stamp=codexLoginStamp(f.home)!;
  expect(codexHome({CODEX_HOME:f.home})).toBe(f.home);expect(stamp).toEqual({mtimeMs:Math.trunc(statSync(f.auth).mtimeMs),size:statSync(f.auth).size,ino:statSync(f.auth).ino});
  chmodSync(f.auth,0o000);expect(codexLoginStamp(f.home)).toEqual(stamp);
  expect(loginChanged(stamp,f.base,stamp)).toBe(false);expect(loginChanged(undefined,stamp.mtimeMs-1,stamp)).toBe(true);expect(loginChanged(undefined,stamp.mtimeMs,stamp)).toBe(false);
  expect(loginChanged(stamp,f.base,null)).toBe(false);expect(codexLoginStamp(join(f.root,'missing'))).toBeNull();
  for(const field of ['mtimeMs','size','ino'] as const)expect(loginChanged(stamp,f.base,{...stamp,[field]:stamp[field]+1})).toBe(true);
});
it('clears a quota outage on a rewritten login, queues a stable recovery notice, and leaves unchanged stamps alone',()=>{
  const f=fixture();f.n.reportUnavailable(f.claude,'codex','quota','observed quota');
  expect(f.n.unavailable(f.claude,'codex')).toBeTruthy();expect(f.n.availabilityNotices().map(n=>n.kind)).toEqual(['outage']);
  writeFileSync(f.auth,'different test login metadata');utimesSync(f.auth,new Date(f.base+1000),new Date(f.base+1000));
  expect(f.n.unavailable(f.claude,'codex')).toBeNull();expect(f.n.availabilitySweep()).toEqual([]);
  const notices=f.n.availabilityNotices();expect(notices.map(n=>n.kind)).toEqual(['outage','recovered']);expect(notices[1].evidence).toContain('Codex login changed at');
  f.n.availabilityNoticeSent(notices[1].id);expect(f.n.availabilityNotices()).toEqual([notices[0]]);
});
it.each([
  [53,8,null,1000,false,true], [53,8,null,1000,true,true], [100,8,null,1000,false,false], [53,100,null,1000,false,false], [53,8,'primary',1000,false,false], [53,8,null,-1000,false,false],
] as const)('quota reading primary=%s secondary=%s reached=%s offset=%s info=%s recovers=%s',(primary,secondary,reached,offset,info,recovers)=>{
  const f=fixture();f.n.reportUnavailable(f.claude,'codex','quota','observed quota');
  const file=rollout(f.home,f.base+offset,primary,secondary,reached,info);utimesSync(file.path,new Date(f.base+2000),new Date(f.base+2000));
  expect(f.n.unavailable(f.claude,'codex')===null).toBe(recovers);
  const recovered=f.n.availabilityNotices().find(n=>n.kind==='recovered');expect(!!recovered).toBe(recovers);
  if(recovered){expect(recovered.evidence).toContain('primary 53%, secondary 8%');expect(recovered.evidence).toContain(new Date(f.base+offset).toISOString());}
});
it('allows seven-day Codex quota records, preserves the 24-hour cap for other providers/reasons, and dedupes outage notices',()=>{
  const f=fixture();f.n.reportUnavailable(f.claude,'codex','quota','weekly quota',f.base+7*86_400_000);
  f.time(f.base+1);f.n.reportUnavailable(f.claude,'codex','quota','extended weekly quota',f.base+CODEX_MAX_OUTAGE_MS);
  expect(f.n.availabilityNotices().filter(n=>n.kind==='outage')).toHaveLength(1);expect(f.n.unavailable(f.claude,'codex')?.expiresAt).toBe(f.base+CODEX_MAX_OUTAGE_MS);
  expect(()=>f.n.reportUnavailable(f.claude,'codex','quota','too long',f.base+CODEX_MAX_OUTAGE_MS+2)).toThrow('8 days');
  expect(()=>f.n.reportUnavailable(f.claude,'gemini','quota','too long',f.base+7*86_400_000)).toThrow('24 hours');
  expect(()=>f.n.reportUnavailable(f.claude,'codex','tools','too long',f.base+7*86_400_000)).toThrow('24 hours');
});
it('sweeps expired quota with a notice, but never auto-clears tools or permission records',()=>{
  const f=fixture();f.n.reportUnavailable(f.claude,'codex','quota','quota',f.base+1000);
  const other={...f.claude,sessionContext:{provider:'claude' as const,sessionId:'other'}};
  f.n.reportUnavailable(f.claude,'codex','tools','missing tools',f.base+1000);f.n.reportUnavailable(other,'codex','permission','permission denied',f.base+1000);
  f.time(f.base+2000);utimesSync(f.auth,new Date(f.base+1000),new Date(f.base+1000));
  const cleared=f.n.availabilitySweep();expect(cleared).toHaveLength(1);expect(cleared[0].state.reason).toBe('quota');
  expect(f.n.availabilityNotices().find(n=>n.kind==='recovered')?.evidence).toContain('login changed');
  const db=new DatabaseSync(f.path+'.native.sqlite');try{expect(db.prepare('SELECT body FROM native_availability').all().map(r=>JSON.parse(String(r.body)).reason).sort()).toEqual(['permission','tools']);}finally{db.close();}
  const g=fixture();g.n.reportUnavailable(g.claude,'codex','quota','quota',g.base+1000);g.time(g.base+2000);
  expect(g.n.availabilitySweep()[0].kind).toBe('expired');expect(g.n.availabilityNotices().find(n=>n.kind==='recovered')?.evidence).toBe('the recorded reset time passed');
});
it('keeps login failures until a successful call and clears safely inside an existing transaction',()=>{
  const f=fixture();f.n.reportUnavailable(f.claude,'codex','login','login required');utimesSync(f.auth,new Date(f.base+1000),new Date(f.base+1000));
  const db=(f.n as unknown as {db:DatabaseSync}).db;db.exec('BEGIN IMMEDIATE');
  try{expect(f.n.unavailable(f.claude,'codex')?.reason).toBe('login');f.n.clearWorkerFaults(f.claude,'codex','Observed successful call');expect(f.n.unavailable(f.claude,'codex')).toBeNull();db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
  expect(f.n.availabilityNotices()).toEqual([]);
});
it('reads only sanitized quota fields, skips other limits/null/malformed lines, drops partial tails, and caches for 30 seconds',()=>{
  const f=fixture(),r=rollout(f.home,f.base+1000,53,8,null,true);
  writeFileSync(r.path,'x'.repeat(270_000)+'\n'+r.line+'\n{bad "rate_limits"\n'+JSON.stringify({timestamp:new Date(f.base+2000).toISOString(),payload:{rate_limits:null}})+'\n');
  const other=rollout(f.home,f.base+3000,100,100,null,false,'other','other-provider');utimesSync(other.path,new Date(f.base+4000),new Date(f.base+4000));
  const reading=latestCodexRateReading(f.base,f.home)!;
  expect(reading).toEqual({at:f.base+1000,primary:53,secondary:8,primaryResetsAt:Math.trunc((f.base+1000+3600_000)/1000)*1000,secondaryResetsAt:Math.trunc((f.base+1000+7*86_400_000)/1000)*1000,reached:false});
  rollout(f.home,f.base+5000,100,8,null,false,'new');expect(latestCodexRateReading(f.base,f.home)).toEqual(reading);
  vi.spyOn(Date,'now').mockReturnValue(f.base+31_000);expect(latestCodexRateReading(f.base,f.home)?.primary).toBe(100);
  expect(codexReadingReset(null)).toBeNull();expect(codexReadingReset(reading)).toBeNull();
  expect(codexReadingReset({...reading,primary:100,secondary:100})).toBe(reading.secondaryResetsAt);
  expect(codexReadingReset({...reading,primary:100})).toBe(reading.primaryResetsAt);
});
it('keeps bounded recent tails while finding long-lived rollouts in old date dirs and ignoring invalid future dirs',()=>{
  const f=fixture();rollout(f.home,f.base-3*86_400_000,1,1,null,false,'old-day');
  const old=rollout(f.home,f.base+100,2,2,null,false,'old-mtime');utimesSync(old.path,new Date(f.base-1),new Date(f.base-1));
  rollout(f.home,f.base+1000,3,3,null,false,'thirteenth');
  for(let i=0;i<12;i++)rollout(f.home,f.base+2000+i,100,100,null,false,'exhausted-'+i);
  const writeFolderReading=(parts:string[],name:string,at:number,primary:number)=>{
    const dir=join(f.home,'sessions',...parts);mkdirSync(dir,{recursive:true});
    const rate_limits={limit_id:'codex',primary:{used_percent:primary,resets_at:Math.trunc((at+3600_000)/1000)},secondary:{used_percent:8,resets_at:Math.trunc((at+7*86_400_000)/1000)}};
    const path=join(dir,name+'.jsonl');
    writeFileSync(path,JSON.stringify({timestamp:new Date(at).toISOString(),payload:{rate_limits}})+'\\n');
    utimesSync(path,new Date(at+10),new Date(at+10));
  };
  // This active rollout was created six days ago, but its event and mtime are recent.
  const oldDay=new Date(f.base-6*86_400_000).toISOString().slice(0,10).split('-');
  writeFolderReading(oldDay,'long-lived',f.base+10_000,77);
  // Even a newer mtime must not make future or malformed date folders eligible.
  const futureDay=new Date(f.base+2*86_400_000).toISOString().slice(0,10).split('-');
  writeFolderReading(futureDay,'future',f.base+40_000,5);
  const oldYear=String(Number(new Date(f.base).toISOString().slice(0,4))-1).padStart(4,'0');
  writeFolderReading([oldYear,'13','01'],'bad-month',f.base+50_000,6);
  writeFolderReading([oldYear,'02','30'],'bad-day',f.base+60_000,7);
  writeFolderReading([new Date(f.base).toISOString().slice(0,4),'11','not-a-day'],'bad-name',f.base+70_000,8);
  expect(latestCodexRateReading(f.base,f.home)?.primary).toBe(77);
  const empty=fixture(),stale=rollout(empty.home,empty.base+1000);utimesSync(stale.path,new Date(empty.base-1),new Date(empty.base-1));
  expect(latestCodexRateReading(empty.base,empty.home)).toBeNull();
});
it('keeps tools/permission failures even when a healthy reading and new login exist',()=>{
  const f=fixture();rollout(f.home,f.base+1000);
  for(const reason of ['tools','permission'])expect(codexRecovery({reason,reportedAt:f.base,expiresAt:f.base-1},f.home,f.base)).toBeNull();
});
it('tells one Codex tracker client per session and only the Claude chats of the project that hit the outage',()=>{
  const f=fixture(),tracker=join(f.root,'tracker'),policyFile=join(f.root,'codex-policy.json');
  writeFileSync(policyFile,JSON.stringify({allowProjects:[f.root],trackerProject:join(tracker,'..','tracker')}));
  const policy=codexPolicyLoader(policyFile)();expect(policy.trackerProject).toBe(tracker);
  const codex={...f.claude,agentId:'codex',sessionContext:{provider:'codex' as const,sessionId:'codex-session'}},track={...codex,agentId:'tracker',projectPath:tracker};
  const legacy={...f.claude,agentId:'legacy',sessionContext:undefined,clientInfo:{clientName:'claude-code',clientVersion:'test'}};
  const outside={...f.claude,agentId:'outside',projectPath:'/disallowed',sessionContext:{provider:'claude' as const,sessionId:'outside-session'}};
  const worktree={...f.claude,agentId:'claude-wt',projectPath:join(f.root,'.claude','worktrees','wt-1'),sessionContext:{provider:'claude' as const,sessionId:'wt-session'}};
  const clients:Array<AgentRegistration&{healthy?:boolean}>=[f.claude,legacy,codex,track,{...track,agentId:'tracker-duplicate'},{...track,agentId:'dead-tracker',healthy:false},{...f.claude,agentId:'dead',healthy:false},{...f.claude,agentId:'other',identity:'other'},outside,worktree,{...f.claude,agentId:'claude-a-again'},{...f.claude,agentId:'agent',entryType:'agent'}];
  const selected=availabilityNoticeTargets(clients,'global',policy,{provider:'antigravity',project:f.root});
  expect(selected.claude.map(a=>a.agentId)).toEqual(['claude-a','legacy','claude-wt']);expect(selected.tracker.map(a=>a.agentId)).toEqual(['tracker']);
  expect(availabilityNoticeTargets(clients,'global',policy,{provider:'codex',project:'/disallowed/sub'}).claude.map(a=>a.agentId)).toEqual(['outside']);
  // A Codex desktop outage read from its own usage has no reporting project: the Codex-allowed projects hear it.
  expect(availabilityNoticeTargets(clients,'global',policy,{provider:'codex'}).claude.map(a=>a.agentId)).toEqual(['claude-a','legacy','claude-wt']);
  expect(availabilityNoticeTargets(clients,'global',policy,{provider:'codex-cli'})).toMatchObject({claude:[],tracker:[{agentId:'tracker'}]});
});
it('delivers durable relay notices once with stable message ids and appends tracker reports when no tracker is live',async()=>{
  const f=fixture(),store=new GeminiWebStore(f.path);clean.push(()=>store.close());
  const codex={...f.claude,agentId:'codex',sessionContext:{provider:'codex' as const,sessionId:'codex-session'}};
  f.n.reportUnavailable(f.claude,'codex','quota','observed quota');
  const relay=new GeminiWebRelay(store,{registryUrl:'http://127.0.0.1:1',agentId:'relay',identity:'global',allowedSenders:['claude-a'],projectPath:f.root,statePath:f.path});
  const transport=(relay as unknown as {transport:{registerClient:()=>Promise<void>;postChannelMessage:(m:ChannelMessage)=>Promise<ChannelMessage>}}).transport;
  const registry=(relay as unknown as {registry:{listAgents:()=>Promise<AgentRegistration[]>;listChannelConversations:()=>Promise<[]>}}).registry;
  vi.spyOn(transport,'registerClient').mockResolvedValue();vi.spyOn(registry,'listAgents').mockResolvedValue([f.claude,codex]);vi.spyOn(registry,'listChannelConversations').mockResolvedValue([]);
  const posted:ChannelMessage[]=[];let fail=true;
  vi.spyOn(transport,'postChannelMessage').mockImplementation(async m=>{posted.push(m);if(fail){fail=false;throw Error('temporary post failure');}return m;});
  await expect(relay.tick()).rejects.toThrow('temporary post failure');expect(f.n.availabilityNotices()).toHaveLength(1);
  await relay.tick();expect(posted).toHaveLength(2);expect(posted[0].messageId).toBe(posted[1].messageId);
  expect(posted[1]).toMatchObject({toAgentId:'claude-a',conversationId:'codex-availability',fromAgentId:'relay',fromAgentName:'Agent Bridge (quota notice)',kind:'chat',requiresAck:false,expectsResponse:false,meta:{codexAvailability:true}});
  expect(readFileSync(join(f.root,'progress-inbox.md'),'utf8')).toContain('Codex out of quota until');expect(f.n.availabilityNotices()).toEqual([]);
  await relay.tick();expect(posted).toHaveLength(2);
});
it('sweeps once a minute and delivers recovery notices to Claude and the live tracker without an inbox fallback',async()=>{
  const f=fixture(),store=new GeminiWebStore(f.path);clean.push(()=>store.close());
  writeFileSync(join(f.root,'codex-policy.json'),JSON.stringify({allowProjects:[f.root],trackerProject:f.root}));
  const tracker={...f.claude,agentId:'tracker',sessionContext:{provider:'codex' as const,sessionId:'tracker-session'}};
  const relay=new GeminiWebRelay(store,{registryUrl:'http://127.0.0.1:1',agentId:'relay',identity:'global',allowedSenders:['claude-a'],projectPath:f.root,statePath:f.path});
  const {registry,transport}=relay as unknown as {registry:RegistryClient;transport:ChannelTransport};
  vi.spyOn(transport,'registerClient').mockResolvedValue();vi.spyOn(registry,'listAgents').mockResolvedValue([f.claude,tracker,{...tracker,agentId:'duplicate'}].map(a=>({...a,lastHeartbeat:f.base,healthy:true})));
  vi.spyOn(registry,'listChannelConversations').mockResolvedValue([]);
  const posted:ChannelMessage[]=[];vi.spyOn(transport,'postChannelMessage').mockImplementation(async m=>{const p={...m,messageId:m.messageId??'mock',conversationId:m.conversationId??'mock',createdAt:m.createdAt??Date.now()};posted.push(p);return p;});
  let now=f.base;vi.spyOn(Date,'now').mockImplementation(()=>now);const sweep=vi.spyOn(NativeWorkflow.prototype,'availabilitySweep');
  f.n.reportUnavailable(f.claude,'codex','quota','weekly limit');await relay.tick();expect(posted).toHaveLength(2);
  expect(readWorkerStatusLine(workerStatusPath(f.path))).toContain('Codex OUT (quota) until');
  utimesSync(f.auth,new Date(f.base+1000),new Date(f.base+1000));now=f.base+59_999;await relay.tick();expect(sweep).toHaveBeenCalledTimes(1);expect(posted).toHaveLength(2);
  now=f.base+60_000;await relay.tick();expect(sweep).toHaveBeenCalledTimes(2);expect(posted).toHaveLength(4);
  expect(posted[2].content).toContain('Codex is available again');expect(posted[2].toAgentId).toBe('claude-a');
  expect(posted[3].toAgentId).toBe('tracker');expect(posted[3].content).toContain('Codex available again; outage cleared automatically');expect(posted[3].content).not.toContain('\n');
  expect(existsSync(join(f.root,'progress-inbox.md'))).toBe(false);expect(f.n.availabilityNotices()).toEqual([]);
  expect(readWorkerStatusLine(workerStatusPath(f.path))).toBe('Live worker status: Gemini OK: tasks only via gemini.md in your project folder (never commit it). Codex OK. Claude OK.');
});
it('announces Gemini and Claude quota outages and their recoveries on expiry or clear',()=>{
  const f=fixture();f.n.reportUnavailable(f.claude,'gemini','quota','Gemini app said quota reached',f.base+1000);
  f.n.reportUnavailable(f.claude,'claude','quota','Claude usage limit reached',f.base+3_600_000);f.n.reportUnavailable(f.claude,'gemini','tools','tool missing',f.base+1000);
  expect(f.n.availabilityNotices().map(n=>[n.provider,n.kind])).toEqual([['gemini','outage'],['claude','outage']]);
  expect(Object.keys(f.n.availabilityStatus('global')).sort()).toEqual(['claude','gemini']);
  f.time(f.base+2000);expect(f.n.availabilitySweep().map(c=>c.state.reason)).toEqual(['quota']);
  expect(f.n.availabilityStatus('global').gemini?.reason).toBe('tools');expect(f.n.unavailable(f.claude,'gemini')?.reason).toBe('tools');
  f.n.clearWorkerFaults(f.claude,'gemini','Successful worker context call');
  f.n.clearUnavailable(f.claude,'claude','Claude chat answered again');f.n.clearUnavailable(f.claude,'claude','nothing left to clear');
  expect(f.n.availabilityNotices().slice(2).map(n=>[n.provider,n.kind,n.evidence])).toEqual([['gemini','recovered','the recorded reset time passed'],['claude','recovered','Claude chat answered again']]);
  expect(f.n.availabilityStatus('global')).toEqual({});
});
it('records a Codex outage from its own exhausted reading once, ignoring readings before a new login or a manual clear',()=>{
  const f=fixture();rollout(f.home,f.base+1000,100,40);f.time(f.base+2000);
  const state=f.n.codexReadingOutage('global')!;expect(state.expiresAt).toBe(Math.trunc((f.base+1000+3600_000)/1000)*1000);expect(state.evidence).toContain('primary 100%');
  expect(f.n.codexReadingOutage('global')).toBeNull();expect(f.n.unavailable(f.claude,'codex')?.reason).toBe('quota');
  expect(f.n.availabilityNotices().map(n=>[n.provider,n.kind])).toEqual([['codex','outage']]);
  f.n.clearUnavailable(f.claude,'codex','user checked Codex');expect(f.n.codexReadingOutage('global')).toBeNull();
  expect(f.n.availabilityNotices().map(n=>[n.kind,n.evidence])[1]).toEqual(['recovered','user checked Codex']);
  const g=fixture();rollout(g.home,g.base+1000,100,40);utimesSync(g.auth,new Date(g.base+5000),new Date(g.base+5000));g.time(g.base+6000);
  expect(g.n.codexReadingOutage('global')).toBeNull();
  const h=fixture();rollout(h.home,h.base+1000,90,40);h.time(h.base+2000);expect(h.n.codexReadingOutage('global')).toBeNull();
});
it('recovers a held Codex outage once the last exhausted reading\'s reset time passes, with no newer reading',()=>{
  const f=fixture();rollout(f.home,f.base-1000,100,40);f.n.reportUnavailable(f.claude,'codex','quota','usage limit',f.base+86_400_000);
  f.time(f.base+3_600_000);expect(f.n.unavailable(f.claude,'codex')).toBeNull();
  expect(f.n.availabilityNotices().find(n=>n.kind==='recovered')?.evidence).toContain('Codex usage window reset at');
});
it('builds the status line with outages first and redacts secrets from evidence',()=>{
  const now=new Date(2026,9,20,9,0).getTime();
  const s=buildWorkerStatus({codex:{state:'out',reason:'quota',expiresAt:now+3*3_600_000,evidence:'limit Bearer abc.def token=abcdefgh1234',updatedAt:now},gemini:{state:'out',reason:'quota',expiresAt:now-1,evidence:'old',updatedAt:now-10}},now);
  expect(s.summaryLine).toBe('Live worker status: Codex OUT (quota) until 12:00 PM: do not give Codex work; use Gemini/Claude. Gemini OK: tasks only via gemini.md in your project folder (never commit it). Claude OK.');
  expect(s.providers.gemini).toEqual({state:'ok'});expect(JSON.stringify(s)).not.toContain('abcdefgh1234');expect(JSON.stringify(s)).not.toContain('abc.def');
  expect(buildWorkerStatus({gemini:{state:'out',reason:'quota',expiresAt:now+86_400_000,evidence:'x',updatedAt:now}},now).summaryLine).toContain('Gemini OUT (quota) until Oct 21 9:00 AM');
  const faults=buildWorkerStatus({gemini:{state:'out',reason:'tools',expiresAt:Number.MAX_SAFE_INTEGER,evidence:'x',updatedAt:now},claude:{state:'out',reason:'login',expiresAt:now-1,evidence:'x',updatedAt:now}},now);
  expect(faults.summaryLine).toContain('Gemini OK: tasks only via gemini.md');expect(faults.summaryLine).not.toContain('Gemini OUT');expect(faults.summaryLine).toContain('Claude OK');
});
function dispatcherFixture(delivery:(thread:string)=>Promise<void>){
  const f=fixture(),thread='22222222-2222-4222-8222-222222222222',journal=new DeliveryJournal(join(f.root,'dispatch.sqlite'));
  const router=new SessionRouter(join(f.root,'routes.sqlite'),{read:async id=>({id,cwd:f.root}),create:async()=>thread,name:async()=>{}},()=>[]);
  clean.push(()=>{journal.close();router.close();});
  const d=new AstraDispatcher(journal,router,{registryUrl:'http://127.0.0.1:1',codexBinary:'unused',instructionsPath:join(f.root,'guide'),statePath:f.path,bridgeHolds:()=>false},delivery);
  const {registry,transport}=d as unknown as {registry:RegistryClient;transport:ChannelTransport},messages:ChannelMessage[]=[],notices:ChannelMessage[]=[],acks:ChannelAck[]=[];
  vi.spyOn(registry,'listAgents').mockResolvedValue([{...f.claude,lastHeartbeat:f.base,healthy:true}]);
  vi.spyOn(registry,'listChannelConversations').mockResolvedValue([{conversationId:'test-conv'}] as Awaited<ReturnType<RegistryClient['listChannelConversations']>>);
  vi.spyOn(registry,'getChannelConversation').mockImplementation(async()=>({conversationId:'test-conv',messages,acknowledgements:acks}));
  vi.spyOn(transport,'registerClient').mockResolvedValue();
  vi.spyOn(transport,'postChannelMessage').mockImplementation(async m=>{const posted={...m,messageId:m.messageId??'mock',conversationId:m.conversationId??'test-conv',createdAt:m.createdAt??Date.now()};notices.push(posted);return posted;});
  vi.spyOn(transport,'postChannelAck').mockImplementation(async a=>{acks.push({...a,timestamp:a.timestamp??Date.now()});});
  const add=(id:string)=>messages.push({messageId:id,conversationId:'test-conv',fromAgentId:f.claude.agentId,toAgentId:'astra-audit',kind:'task_request',content:'Test task',createdAt:f.base});
  let now=f.base;vi.spyOn(Date,'now').mockImplementation(()=>now);
  return {...f,d,thread,journal,notices,acks,add,advance:(ms:number)=>{now+=ms;f.time(now);}};
}
it('refreshes the dispatcher DB gate and queued-message delay within 60 seconds after a login recovery',async()=>{
  let deliveries=0;const f=dispatcherFixture(async()=>{deliveries++;});
  f.n.reportUnavailable(f.claude,'codex','quota','weekly limit',f.base+7*86_400_000);f.add('held');
  await f.d.tick();expect(deliveries).toBe(0);
  utimesSync(f.auth,new Date(f.base+1000),new Date(f.base+1000));expect(f.n.availabilitySweep()).toHaveLength(1);
  f.advance(59_999);await f.d.tick();expect(deliveries).toBe(0);
  f.advance(1);await f.d.tick();expect(deliveries).toBe(1);expect(f.journal.has('astra:held')).toBe(true);
});
it('does not hold Codex for a chat-local permission record',async()=>{
  let deliveries=0;const f=dispatcherFixture(async()=>{deliveries++;});
  f.n.reportUnavailable(f.claude,'codex','permission','policy keeps Codex out of this project',f.base+3_600_000);f.add('local');
  await f.d.tick();expect(deliveries).toBe(1);
});
it('never routes its own hold notices back through itself, so a Codex outage cannot start a notice loop',async()=>{
  const f=dispatcherFixture(async()=>{});
  const {registry,transport}=f.d as unknown as {registry:RegistryClient;transport:ChannelTransport};
  // The router registers as clientName codex-relay, which /codex/i matches.
  const self:AgentRegistration={...f.claude,agentId:'astra-audit',sessionContext:undefined,clientInfo:{clientName:'codex-relay',clientVersion:'app-server-bridge'}};
  vi.spyOn(registry,'listAgents').mockResolvedValue([f.claude,self].map(a=>({...a,lastHeartbeat:f.base,healthy:true})));
  const msgs:ChannelMessage[]=[{messageId:'held',conversationId:'test-conv',fromAgentId:f.claude.agentId,toAgentId:'astra-audit',kind:'task_request',content:'Test task',createdAt:f.base},
    {messageId:'astra-hold-old',conversationId:'test-conv',fromAgentId:'astra-audit',toAgentId:'astra-audit',kind:'chat',content:'An old hold notice',createdAt:f.base}];
  vi.spyOn(registry,'getChannelConversation').mockImplementation(async()=>({conversationId:'test-conv',messages:[...msgs],acknowledgements:[]}));
  // Like the live registry, every notice the router posts becomes a stored message.
  vi.spyOn(transport,'postChannelMessage').mockImplementation(async m=>{const p={...m,messageId:m.messageId??'mock',conversationId:m.conversationId??'test-conv',createdAt:m.createdAt??Date.now()};msgs.push(p);return p;});
  f.n.reportUnavailable(f.claude,'codex','quota','weekly limit',f.base+7*86_400_000);
  await f.d.tick();f.advance(61_000);await f.d.tick();const settled=msgs.length;
  for(let i=0;i<4;i++){f.advance(61_000);await f.d.tick();}
  expect(msgs.length).toBe(settled);
  expect(msgs.filter(m=>m.fromAgentId==='astra-audit'&&m.toAgentId==='astra-audit').map(m=>m.messageId)).toEqual(['astra-hold-old']);
  expect(msgs.filter(m=>m.toAgentId===f.claude.agentId)).toHaveLength(1);
});
it('uses exhausted rollout reset times for failure reports and caps long resets at eight days',async()=>{
  const f=dispatcherFixture(async()=>{});
  const r=rollout(f.home,f.base-1000,53,100),message={messageId:'failed',conversationId:'test-conv',fromAgentId:f.claude.agentId} as ChannelMessage;
  const internal=f.d as unknown as {reportCodexFailure:(m:ChannelMessage,e:string,q:boolean)=>Promise<void>};
  await internal.reportCodexFailure(message,'usage limit reached',true);
  expect(f.n.unavailable(f.claude,'codex')?.expiresAt).toBe(Math.trunc((f.base-1000+7*86_400_000)/1000)*1000);
  f.n.clearUnavailable(f.claude,'codex');
  const far=JSON.parse(r.line);far.payload.rate_limits.secondary.resets_at=(f.base+20*86_400_000)/1000;writeFileSync(r.path,JSON.stringify(far)+'\n');
  f.advance(31_000);await internal.reportCodexFailure(message,'usage limit reached',true);
  expect(f.n.unavailable(f.claude,'codex')?.expiresAt).toBe(f.base+31_000+CODEX_MAX_OUTAGE_MS-120_000);
});
it('sends one busy notice per route window, retries beyond two hours, and delivers after success',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(Date.UTC(2026,10,30,13,47));
  let busy=true,attempts=0;const f=dispatcherFixture(async thread=>{attempts++;if(busy)throw new CodexBusy(thread);});f.add('busy-1');
  await f.d.tick();expect(f.notices).toHaveLength(1);f.advance(9*60_000);await f.d.tick();expect(f.notices).toHaveLength(1);
  f.advance(60_000);await f.d.tick();expect(f.notices).toHaveLength(1);expect(f.notices[0].content).toContain('active writer');expect(f.notices[0].toAgentId).toBe(f.claude.agentId);
  f.add('busy-2');f.advance(3*3600_000);await f.d.tick();expect(f.notices).toHaveLength(2);expect(f.acks.some(a=>a.state==='failed')).toBe(false);
  // Four refusals so far: the chat is next tried 4 minutes after the last one (the wait doubles, up to 10 minutes).
  const before=attempts;busy=false;f.advance(30_000);await f.d.tick();expect(attempts).toBe(before);
  f.advance(210_000);await f.d.tick();expect(attempts).toBe(before+2);expect(f.journal.has('astra:busy-1')).toBe(true);expect(f.journal.has('astra:busy-2')).toBe(true);
  busy=true;f.add('busy-3');await f.d.tick();expect(f.notices).toHaveLength(2);f.advance(10*60_000);await f.d.tick();expect(f.notices).toHaveLength(2);
});
it('hands Claude a takeover note when Codex hits its limit mid-run, once per message, next to the outage notice',async()=>{
  const f=dispatcherFixture(async()=>{}),since=f.base-30_000;
  const day=new Date(f.base),dir=join(f.home,'sessions',String(day.getFullYear()),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0'));mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,`rollout-test-${f.thread}.jsonl`),[
    {timestamp:new Date(since-60_000).toISOString(),type:'session_meta',payload:{id:f.thread,cwd:f.root}},
    {timestamp:new Date(since+1000).toISOString(),type:'event_msg',payload:{type:'user_message',message:'Open Agent Bridge delivery for THIS existing chat.'}},
    {timestamp:new Date(since+2000).toISOString(),type:'event_msg',payload:{type:'item_completed',item:{type:'FileChange',changes:{[join(f.root,'src/app.ts')]:{type:'update'}}}}},
  ].map(r=>JSON.stringify(r)).join('\n')+'\n');
  const message={messageId:'mid-run',conversationId:'test-conv',fromAgentId:f.claude.agentId} as ChannelMessage;
  const internal=f.d as unknown as {reportCodexFailure:(m:ChannelMessage,e:string,q:boolean,run?:{thread:string;since:number})=>Promise<void>};
  await internal.reportCodexFailure(message,'usage limit reached',true,{thread:f.thread,since});
  await internal.reportCodexFailure(message,'usage limit reached',true,{thread:f.thread,since});
  const stopped=f.notices.filter(n=>n.content.includes('held (codex stopped)'));
  expect(stopped).toHaveLength(1);expect(stopped[0].toAgentId).toBe(f.claude.agentId);
  expect(stopped[0].content).toContain('CLAUDE TAKEOVER HANDOFF: Codex stopped (usage limit reached)');
  expect(stopped[0].content).toContain('Files Codex changed (kept on disk, not reverted): src/app.ts');
  expect(stopped[0].content).toMatch(/Continue the task yourself from this note; no reply needed\.$/);
  expect(f.notices.filter(n=>n.content.includes('held (outage)'))).toHaveLength(1);
});
// Shaped like Codex app-server's account/rateLimits/read result (codex-cli 0.163).
const liveResult=(allowed:boolean|null,primary:number,resetsAt:number)=>{
  const codex={limitId:'codex',primary:{usedPercent:primary,windowDurationMins:300,resetsAt:Math.trunc(resetsAt/1000)},secondary:{usedPercent:40,windowDurationMins:10080,resetsAt:Math.trunc(resetsAt/1000)+86_400},credits:{hasCredits:false,balance:'0'},planType:'plus',rateLimitReachedType:primary>=100?'rateLimitReached':null};
  return {ordinaryUsageAllowed:allowed,rateLimits:codex,rateLimitsByLimitId:{codex,premium:{limitId:'premium',primary:null,secondary:null}},accountId:'acct-must-not-leak'};
};
function fakeAppServer(root:string,result:unknown,name='codex'){
  const bin=join(root,name);
  writeFileSync(bin,`#!${process.execPath}
if(process.argv[2]!=='app-server')process.exit(2);
let buf='';const out=m=>process.stdout.write(JSON.stringify(m)+'\\n');
process.stdin.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\\n'))>=0){const m=JSON.parse(buf.slice(0,i));buf=buf.slice(i+1);
  if(m.id===1)out({id:1,result:{userAgent:'fake'}});if(m.id===2)out(${result===undefined?'{id:2,error:{code:-1,message:"no"}}':`{id:2,result:${JSON.stringify(result)}}`});}});
`);chmodSync(bin,0o755);return bin;
}
it('reads only the codex limit and the backend allow flag from an app-server rate-limit result',()=>{
  const reset=Date.UTC(2026,9,21,4,43,27);
  expect(parseCodexRateLimits(liveResult(false,100,reset),5)).toEqual({at:5,primary:100,secondary:40,primaryResetsAt:reset,secondaryResetsAt:reset+86_400_000,reached:true,allowed:false});
  expect(parseCodexRateLimits(liveResult(true,0,reset),5)).toMatchObject({primary:0,reached:false,allowed:true});
  expect(parseCodexRateLimits({...liveResult(true,0,reset),ordinaryUsageAllowed:undefined},5)?.allowed).toBeNull();
  expect(parseCodexRateLimits({rateLimits:{limitId:'premium',primary:{usedPercent:1}}},5)).toBeNull();
  expect(parseCodexRateLimits(null,5)).toBeNull();
});
it('asks a Codex app-server for its limits, and gives null when Codex is missing, refuses or never answers',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'codex-live-')));clean.push(()=>rmSync(root,{recursive:true,force:true}));
  const r=await codexLiveRateLimits(fakeAppServer(root,liveResult(true,0,Date.now()+3_600_000)));
  expect(r).toMatchObject({allowed:true,primary:0,secondary:40,reached:false});expect(JSON.stringify(r)).not.toContain('acct-must-not-leak');
  expect(await codexLiveRateLimits(join(root,'missing'))).toBeNull();
  expect(await codexLiveRateLimits(fakeAppServer(root,undefined,'refusing'))).toBeNull();
  const silent=join(root,'silent');writeFileSync(silent,`#!${process.execPath}\nsetInterval(()=>{},1000);\n`);chmodSync(silent,0o755);
  expect(await codexLiveRateLimits(silent,300)).toBeNull();
});
it('pins a Codex quota record to the exact reset Codex names, then clears it with a recovery notice when Codex allows usage',()=>{
  const f=fixture(),reset=Math.trunc((f.base+3_627_000)/1000)*1000;
  f.n.reportUnavailable(f.claude,'codex','quota','try again at a rounded minute',f.base+3_600_000);f.n.reportUnavailable(f.claude,'codex','tools','codex missing',f.base+7_200_000);
  expect(f.n.codexQuotaRecorded()).toBe(true);
  expect(f.n.codexLiveCheck(null)).toBe(f.base+300_000);
  expect(f.n.codexLiveCheck({...parseCodexRateLimits(liveResult(null,100,reset),f.base)!})).toBe(f.base+300_000);
  expect(f.n.availabilityStatus().codex?.expiresAt).toBe(f.base+3_600_000);
  // Refused: the record ends at Codex's own reset second; ask again two seconds after it.
  expect(f.n.codexLiveCheck(parseCodexRateLimits(liveResult(false,100,reset),f.base))).toBe(f.base+300_000);
  expect(f.n.availabilityStatus().codex?.expiresAt).toBe(reset+30_000);
  f.time(reset-60_000);expect(f.n.codexLiveCheck(parseCodexRateLimits(liveResult(false,100,reset),reset-60_000))).toBe(reset+2_000);
  f.time(reset-1000);expect(f.n.codexLiveCheck(parseCodexRateLimits(liveResult(false,100,reset),reset-1000))).toBe(reset+14_000);
  expect(f.n.unavailable(f.claude,'codex')?.reason).toBe('quota');
  f.time(reset+2_000);expect(f.n.codexLiveCheck(parseCodexRateLimits(liveResult(true,0,reset+18_000_000),reset+2_000))).toBe(reset+302_000);
  expect(f.n.codexQuotaRecorded()).toBe(false);expect(f.n.unavailable(f.claude,'codex')?.reason).toBe('tools');
  const bell=f.n.availabilityNotices().filter(n=>n.kind==='recovered');
  expect(bell).toHaveLength(1);expect(bell[0].evidence).toMatch(/^Codex itself reports usage allowed at .*: 5-hour window 0% \(resets .*\), weekly 40%/);
});
it('rings the recovery to Claude chats on the first relay tick after Codex itself allows usage again, prompting the switch once per Codex outage',async()=>{
  const f=fixture(),store=new GeminiWebStore(f.path);clean.push(()=>store.close());
  const onCodexOutage=vi.fn();
  const relay=new GeminiWebRelay(store,{registryUrl:'http://127.0.0.1:1',agentId:'relay',identity:'global',allowedSenders:['claude-a'],projectPath:f.root,statePath:f.path,codexBinary:fakeAppServer(f.root,liveResult(true,0,f.base+3_600_000),'fake-codex'),onCodexOutage});
  const {registry,transport}=relay as unknown as {registry:RegistryClient;transport:ChannelTransport};
  vi.spyOn(transport,'registerClient').mockResolvedValue();vi.spyOn(registry,'listAgents').mockResolvedValue([{...f.claude,lastHeartbeat:f.base,healthy:true}]);
  vi.spyOn(registry,'listChannelConversations').mockResolvedValue([]);
  const posted:ChannelMessage[]=[];vi.spyOn(transport,'postChannelMessage').mockImplementation(async m=>{const p={...m,messageId:m.messageId??'mock',conversationId:m.conversationId??'mock',createdAt:m.createdAt??Date.now()};posted.push(p);return p;});
  f.n.reportUnavailable(f.claude,'codex','quota','usage limit',f.base+3_600_000);
  await relay.tick();
  expect(posted.map(p=>p.content)).toEqual([expect.stringContaining('Codex is out of quota'),expect.stringContaining('Codex is available again (Codex itself reports usage allowed')]);
  expect(readWorkerStatusLine(workerStatusPath(f.path))).toBe('Live worker status: Gemini OK: tasks only via gemini.md in your project folder (never commit it). Codex OK. Claude OK.');
  expect(onCodexOutage).toHaveBeenCalledTimes(1);expect(onCodexOutage.mock.calls[0][0]).toMatchObject({kind:'outage'});
  f.n.reportUnavailable(f.claude,'gemini','quota','daily limit',f.base+3_600_000);await relay.tick();await relay.tick();
  expect(posted).toHaveLength(3);expect(onCodexOutage).toHaveBeenCalledTimes(1);
});
