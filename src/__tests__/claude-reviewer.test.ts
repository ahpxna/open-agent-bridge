import {chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {claudeRepoRunner, type AgentRunner} from '../agent-gateway/gateway.js';
import {ReviewSessions} from '../agent-gateway/repo-sessions.js';
import {candidateDiff, ClaudeReviewer, MAX_REVIEW_DIFF_CHARS, parseReview, REVIEWER_MODEL} from '../gemini-web/claude-reviewer.js';
import {NativeWorkflow, type CodexRequest} from '../gemini-web/native-workflow.js';
import {GeminiWebRelay} from '../gemini-web/relay.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import type {RegistryClient} from '../client/registry-client.js';
import type {ChannelTransport} from '../client/channel-transport.js';
import type {AgentRegistration, ChannelAck, ChannelMessage} from '../types/messages.js';

const clean:Array<()=>void>=[];afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();while(clean.length)clean.pop()!();});
const verdict=(v:string,evidence=['code.txt:1 now reads "after", as the acceptance criterion asks'])=>JSON.stringify({verdict:v,evidence});
function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'claude-reviewer-'))),project=join(root,'project'),codex=join(root,'codex'),path=join(root,'queue');
  mkdirSync(project);mkdirSync(codex);writeFileSync(join(project,'code.txt'),'before\n');
  // Codex's login stamp predates the outage, so only a new login (below) ends it.
  const auth=join(codex,'auth.json');writeFileSync(auth,'test login metadata');utimesSync(auth,new Date(Date.now()-60_000),new Date(Date.now()-60_000));
  vi.stubEnv('CODEX_HOME',codex);
  const n=new NativeWorkflow(path+'.native.sqlite');
  const claude={agentId:'claude-a',projectPath:project,identity:'global',sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  n.bind({project,folder:project,title:'Existing project',account:'user',status:'active',evidence:'Exact title and selected folder observed in native Task UI'});n.enable();
  clean.push(()=>{n.close();rmSync(root,{recursive:true,force:true});});
  const candidate=(content='after\n')=>{
    const p=n.create(claude,'22222222-2222-4222-8222-222222222222','task',{objective:'Improve code',acceptance:['code.txt reads after'],constraints:['No direct writes'],paths:['code.txt']});
    n.confirm(p.id,claude,p.hash);n.attachJob(p.id,claude,'job');return n.record(p.id,'Proposed replacement',[{path:'code.txt',content}]);
  };
  const outage=()=>n.reportUnavailable(claude,'codex','quota','observed usage limit');
  const login=()=>{writeFileSync(auth,'a different login');utimesSync(auth,new Date(Date.now()+5000),new Date(Date.now()+5000));};
  const messages=()=>n.outbox().map(e=>e.payload);
  return {root,project,path,n,claude,candidate,outage,login,messages};
}

it('audits a pending candidate once while Codex is out, labelled claude-reviewer, closes the held Codex request and leaves approval to Claude',async()=>{
  const f=fixture(),c=f.candidate();f.outage();
  const calls:Parameters<AgentRunner>[0][]=[],closed:CodexRequest[][]=[];
  const r=new ClaudeReviewer(f.path,async a=>{calls.push(a);return {text:'```json\n'+verdict('accepted')+'\n```',model:'claude-sonnet-5-5',session:'s-1',inputTokens:40_000,outputTokens:900};},async q=>{closed.push(q);});
  await r.tick('global');
  expect(calls).toHaveLength(1);expect(calls[0]).toMatchObject({model:REVIEWER_MODEL,folder:f.project});
  for(const part of ['-before','+after','Improve code','code.txt reads after',c.id,c.hash])expect(calls[0].prompt).toContain(part);
  const audited=f.n.change(c.id,f.claude);
  expect(audited).toMatchObject({state:'audited',auditBy:'claude-reviewer',reviewer:{model:'claude-sonnet-5-5',session:'s-1',inputTokens:40_000,outputTokens:900}});
  expect(audited.evidence[0]).toContain('Not a Codex audit');expect(audited.evidence[1]).toContain('code.txt:1');expect(audited.fallbackEvidence).toContain('observed usage limit');
  const messages=f.messages();
  expect(messages.some(m=>m.toAgentId===f.claude.agentId&&m.content.includes('"type":"claude_review"')&&m.content.includes('"auditBy":"claude-reviewer"'))).toBe(true);
  expect(messages.some(m=>m.content.includes('codex_audit'))).toBe(false);
  const request=messages.find(m=>m.toAgentId==='astra-audit'&&m.content.includes('"type":"change_queued"'))!;
  expect(closed).toEqual([[{messageId:request.messageId,conversationId:request.conversationId}]]);
  expect(r.tick('global')).toBeNull();expect(calls).toHaveLength(1);
  f.n.approve(c.id,f.claude,c.hash);expect(f.n.apply(c.id,f.claude,c.hash).state).toBe('applied');
  expect(readFileSync(join(f.project,'code.txt'),'utf8')).toBe('after\n');
});

it('reviews nothing while Codex is available, outside Codex-allowed projects, for another identity, or after Claude reviewed it',async()=>{
  const f=fixture(),c=f.candidate(),runner=vi.fn<AgentRunner>(),r=new ClaudeReviewer(f.path,runner,async()=>{});
  expect(r.tick('global')).toBeNull();
  f.outage();
  writeFileSync(join(f.root,'codex-policy.json'),JSON.stringify({allowProjects:[join(f.root,'elsewhere')]}));
  expect(r.tick('global')).toBeNull();
  rmSync(join(f.root,'codex-policy.json'));
  expect(r.tick('other')).toBeNull();
  f.n.audit(c.id,f.claude,c.hash,'accepted',['Claude self-review: compared code.txt with the objective']);
  expect(r.tick('global')).toBeNull();expect(runner).not.toHaveBeenCalled();
});

it('tells the owning Claude chat once when a review fails, never retries it, and keeps the labelled self-review open',async()=>{
  const f=fixture(),c=f.candidate();f.outage();
  const runner=vi.fn<AgentRunner>().mockResolvedValue({text:'Looks good to me!',model:'m',inputTokens:1,outputTokens:1}),closed=vi.fn(async()=>{});
  const r=new ClaudeReviewer(f.path,runner,closed);
  await r.tick('global');
  expect(f.n.change(c.id,f.claude).state).toBe('pending');expect(f.n.change(c.id,f.claude).auditBy).toBeUndefined();
  const notices=f.messages().filter(m=>m.content.includes('independent Claude reviewer did not review'));
  expect(notices).toHaveLength(1);expect(notices[0].toAgentId).toBe(f.claude.agentId);expect(notices[0].content).toContain('required JSON verdict');
  expect(r.tick('global')).toBeNull();expect(runner).toHaveBeenCalledTimes(1);expect(closed).not.toHaveBeenCalled();
  expect(f.n.audit(c.id,f.claude,c.hash,'accepted',['Claude self-review']).auditBy).toBe('claude-fallback');
});

it('drops a verdict that arrives after Codex is back, so Codex audits the candidate itself',async()=>{
  const f=fixture(),c=f.candidate();f.outage();const closed=vi.fn(async()=>{});
  const r=new ClaudeReviewer(f.path,async()=>{f.login();return {text:verdict('accepted'),model:'m',inputTokens:1,outputTokens:1};},closed);
  await r.tick('global');
  expect(f.n.change(c.id,f.claude).state).toBe('pending');expect(closed).not.toHaveBeenCalled();
  expect(f.messages().some(m=>m.content.includes('did not review'))).toBe(false);
});

it('does not send a diff over the limit, and reports an interrupted claim once',async()=>{
  const f=fixture();f.outage();f.candidate('x'.repeat(MAX_REVIEW_DIFF_CHARS));
  const runner=vi.fn<AgentRunner>();await new ClaudeReviewer(f.path,runner,async()=>{}).tick('global');
  expect(runner).not.toHaveBeenCalled();expect(f.messages().filter(m=>m.content.includes('over the reviewer'))).toHaveLength(1);

  const g=fixture();g.outage();g.candidate();
  expect(g.n.reviewerClaim('global')).toBeTruthy();expect(g.n.reviewerClaim('global')).toBeNull();
  expect(g.n.reviewerClaim('global',-1)).toBeNull();expect(g.n.reviewerClaim('global',-1)).toBeNull();
  expect(g.messages().filter(m=>m.content.includes('interrupted'))).toHaveLength(1);
});

it('parses only a JSON verdict with evidence, and diffs new files against nothing',()=>{
  expect(parseReview(verdict('needs_changes',['a.ts:3 misses the null case','  ']))).toEqual({verdict:'needs_changes',evidence:['a.ts:3 misses the null case']});
  expect(()=>parseReview('{"verdict":"approved","evidence":["x"]}')).toThrow('no valid verdict');
  expect(()=>parseReview('{"verdict":"accepted","evidence":[]}')).toThrow('no evidence');
  expect(()=>parseReview('Accepted. {"verdict":"accepted"}')).toThrow('JSON verdict');
  const d=realpathSync(mkdtempSync(join(tmpdir(),'claude-reviewer-diff-')));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  expect(candidateDiff(d,[{path:'new/file.ts',content:'export {};\n'}])).toContain('--- a/new/file.ts\n+++ b/new/file.ts\n@@ -0,0 +1 @@\n+export {};');
});

it('runs through the relay with a fake claude: read-only repo session on the filtered copy, Sonnet, and the Codex request acked closed',async()=>{
  const f=fixture(),c=f.candidate();f.outage();
  // Fake claude: records its arguments and answers with a verdict, like `claude -p --output-format json`.
  const bin=join(f.root,'claude'),answer=join(f.root,'answer.json');
  writeFileSync(answer,JSON.stringify({is_error:false,result:verdict('accepted'),usage:{input_tokens:30_000,output_tokens:800},modelUsage:{'claude-sonnet-5-5':{}}}));
  writeFileSync(bin,`#!/bin/sh\necho "$@" >> "${f.root}/args"\ncat > /dev/null\ncat "${answer}"\n`);chmodSync(bin,0o755);
  const guard={mirrors:join(f.root,'mirrors'),hook:join(f.root,'guard-hook.js'),name:'Bridge independent review'};writeFileSync(guard.hook,'');
  const reviewRunner=claudeRepoRunner(bin,new ReviewSessions(join(f.root,'home'),join(f.root,'reviews.json')),150_000,guard);
  const store=new GeminiWebStore(f.path);clean.push(()=>store.close());
  const relay=new GeminiWebRelay(store,{registryUrl:'http://127.0.0.1:1',agentId:'relay',identity:'global',allowedSenders:['claude-a'],projectPath:f.root,statePath:f.path,reviewRunner});
  const {registry,transport}=relay as unknown as {registry:RegistryClient;transport:ChannelTransport};
  vi.spyOn(transport,'registerClient').mockResolvedValue();vi.spyOn(registry,'listAgents').mockResolvedValue([{...f.claude,lastHeartbeat:Date.now(),healthy:true}]);
  vi.spyOn(registry,'listChannelConversations').mockResolvedValue([]);
  const posted:ChannelMessage[]=[],acks:ChannelAck[]=[];
  vi.spyOn(transport,'postChannelMessage').mockImplementation(async m=>{posted.push(m as ChannelMessage);return m as ChannelMessage;});
  vi.spyOn(transport,'postChannelAck').mockImplementation(async a=>{acks.push(a as ChannelAck);});
  await relay.tick();await relay.reviewInFlight;
  const args=readFileSync(join(f.root,'args'),'utf8');
  for(const part of ['--name Bridge independent review','--tools Read,Grep,Glob','--strict-mcp-config','--model claude-sonnet-5-5'])expect(args).toContain(part);
  expect(args.split('\n')[0]).not.toMatch(/Bash|Edit|Write|--fork-session/);
  expect(f.n.change(c.id,f.claude)).toMatchObject({state:'audited',auditBy:'claude-reviewer',reviewer:{model:'claude-sonnet-5-5',inputTokens:30_000,outputTokens:800}});
  const request=posted.find(m=>m.toAgentId==='astra-audit'&&m.content.includes('"type":"change_queued"'))!;
  expect(acks).toEqual([expect.objectContaining({messageId:request.messageId,conversationId:request.conversationId,state:'failed',actorType:'bridge',detail:expect.stringContaining('This was not a Codex audit')})]);
  await relay.tick();expect(posted.some(m=>m.toAgentId===f.claude.agentId&&m.content.includes('"type":"claude_review"'))).toBe(true);
  expect(readFileSync(join(f.project,'code.txt'),'utf8')).toBe('before\n');
});
