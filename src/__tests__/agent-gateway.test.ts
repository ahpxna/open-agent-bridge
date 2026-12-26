import {mkdtempSync,writeFileSync,chmodSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {afterEach,expect,it,vi} from 'vitest';
import {antigravityRunner,claudeRunner,codexRunner,createGateway,flatten,pickAgent,type AgentRunner,type GatewayOptions} from '../agent-gateway/gateway.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';

const clean:Array<()=>void|Promise<void>>=[];afterEach(async()=>{vi.unstubAllEnvs();while(clean.length)await clean.pop()!();});
async function serve(runners:GatewayOptions['runners'],token?:string,options:Partial<GatewayOptions>={}){
  const logs:string[]=[];const s=createGateway({runners,token,log:l=>logs.push(l),...options});
  await new Promise<void>(r=>s.listen(0,'127.0.0.1',()=>r()));clean.push(()=>new Promise<void>(r=>s.close(()=>r())));
  const url=`http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  const post=(body:unknown,headers:Record<string,string>={})=>fetch(url+'/chat/completions',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  return {url,post,logs};
}
const echo:AgentRunner=async({system,prompt,model})=>({text:`sys=${system??''}|prompt=${prompt}|model=${model??''}`,model:model??'x',inputTokens:3,outputTokens:4});

it('maps models to agents and flattens OpenAI messages',()=>{
  expect(pickAgent('claude')).toEqual({agent:'claude',model:undefined});
  expect(pickAgent('codex:gpt-6-astra')).toEqual({agent:'codex',model:'gpt-6-astra'});
  expect(pickAgent('claude-opus-5-5')).toEqual({agent:'claude',model:'claude-opus-5-5'});
  expect(()=>pickAgent('gpt-4o')).toThrow('Unknown model');
  expect(flatten([{role:'system',content:'Be brief.'},{role:'user',content:'Hi'}])).toEqual({system:'Be brief.',prompt:'Hi'});
  expect(flatten([{role:'user',content:'Q1'},{role:'assistant',content:'A1'},{role:'user',content:[{type:'text',text:'Q2'}]}]).prompt)
    .toBe('User:\nQ1\n\nAssistant:\nA1\n\nUser:\nQ2\n\nAssistant:');
});
it('answers like an OpenAI chat completion, never logging prompts',async()=>{
  const g=await serve({claude:echo,codex:echo});
  const r=await g.post({model:'claude:claude-opus-5-5',messages:[{role:'system',content:'S'},{role:'user',content:'secret resume text'}]});
  const j=await r.json() as any;
  expect(r.status).toBe(200);expect(j.object).toBe('chat.completion');
  expect(j.choices[0].message).toEqual({role:'assistant',content:'sys=S|prompt=secret resume text|model=claude-opus-5-5'});
  expect(j.usage).toEqual({prompt_tokens:3,completion_tokens:4,total_tokens:7});
  expect(g.logs.join('\n')).not.toContain('secret resume text');
  const m=await (await fetch(g.url+'/models')).json() as any;expect(m.data.map((d:any)=>d.id)).toEqual(['claude','claude:research','codex']);
  const bad=await g.post({model:'gpt-4o',messages:[{role:'user',content:'x'}]});expect(bad.status).toBe(400);
  const stream=await (await g.post({model:'codex',stream:true,messages:[{role:'user',content:'x'}]})).text();
  expect(stream).toContain('chat.completion.chunk');expect(stream.trim().endsWith('data: [DONE]')).toBe(true);
});
it('requires the bearer token when one is configured',async()=>{
  const g=await serve({claude:echo,codex:echo},'t0ken');
  expect((await g.post({model:'claude',messages:[{role:'user',content:'x'}]})).status).toBe(401);
  expect((await g.post({model:'claude',messages:[{role:'user',content:'x'}]},{authorization:'Bearer t0ken'})).status).toBe(200);
});
it('guards Codex provider usage and durable Claude/Codex rolling calls with one JobOS call per account',async()=>{
  const d=mkdtempSync(join(tmpdir(),'gw-quota-'));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  let now=Date.now(),primary=51,resetAt=now+5*3600_000,release!:()=>void,started!:()=>void,first=true;
  const entered=new Promise<void>(r=>{started=r;}),hold=new Promise<void>(r=>{release=r;});
  const runner:AgentRunner=async()=>{if(first){first=false;started();await hold;}return {text:'complete',model:'x',inputTokens:10,outputTokens:30};};
  let claudeStarted!:()=>void,claudeRelease!:()=>void;
  const claudeEntered=new Promise<void>(r=>{claudeStarted=r;}),claudeHold=new Promise<void>(r=>{claudeRelease=r;});
  const claude:AgentRunner=async()=>{claudeStarted();await claudeHold;return {text:'complete',model:'x',inputTokens:10,outputTokens:30};};
  const options:Partial<GatewayOptions>={callerQuota:{path:join(d,'usage.sqlite'),codexMaxCalls:2,codexWindowMs:600_000,claudeMaxCalls:2,claudeWindowMs:300_000,now:()=>now,live:async account=>account==='claude'?null:{usedPercent:primary,resetAt}}};
  const g=await serve({claude,codex:runner,'codex-cli':runner,repo:claude},'jobos-key',options);
  const body={model:'codex',messages:[{role:'user',content:'x'}]},jobos={authorization:'Bearer jobos-key'};
  const pending=g.post(body,jobos);await entered;
  const pendingClaude=g.post({...body,model:'claude:research'},jobos);await claudeEntered;
  try {
    const denied=await g.post({...body,model:'codex:gpt-6-astra'},jobos);
    expect(denied.status).toBe(429);expect(denied.headers.get('retry-after')).toBe('60');
    expect((await denied.json()).error).toMatchObject({code:'jobos_quota_reserved',account:'codex',retry_after:60});
    expect((await g.post(body,{...jobos,'x-agent-caller':'worker'})).status).toBe(429);
    for(const model of ['claude','claude:repo']){
      const limited=await g.post({...body,model},{...jobos,'x-agent-caller':'worker'});
      expect(limited.status).toBe(429);expect(limited.headers.get('retry-after')).toBe('60');
      expect((await limited.json()).error).toMatchObject({code:'jobos_rate_limit',account:'claude',retry_after:60});
    }
  } finally {release();claudeRelease();}
  expect((await pending).status).toBe(200);
  expect((await pendingClaude).status).toBe(200);
  expect((await g.post(body,jobos)).status).toBe(200);
  const restarted=await serve({claude:runner,codex:runner,'codex-cli':runner},'jobos-key',options);
  const denied=await restarted.post(body,jobos);expect(denied.status).toBe(429);
  expect(Number(denied.headers.get('retry-after'))).toBe(600);
  expect((await denied.json()).error.code).toBe('jobos_rate_limit');
  expect((await restarted.post({...body,model:'claude'},jobos)).status).toBe(200);
  const claudeDenied=await g.post({...body,model:'claude:research'},jobos);
  expect(claudeDenied.status).toBe(429);expect(claudeDenied.headers.get('retry-after')).toBe('300');
  expect((await claudeDenied.json()).error).toMatchObject({code:'jobos_rate_limit',account:'claude',retry_after:300});
  const usage=await (await fetch(restarted.url+'/usage',{headers:jobos})).json();
  expect(usage).toMatchObject({jobos_max_share:0.6,claude_max_calls:2,claude_window_seconds:300,unit:'tokens',usage:expect.arrayContaining([
    expect.objectContaining({account:'claude',caller:'jobos',calls:2,input_tokens:20,output_tokens:60}),
    expect.objectContaining({account:'codex',caller:'jobos',calls:2,input_tokens:20,output_tokens:60})])});
  now+=600_001;primary=60;
  expect((await restarted.post({...body,model:'claude'},jobos)).status).toBe(200);
  const capped=await restarted.post(body,jobos);expect(capped.status).toBe(429);
  expect((await capped.json()).error.code).toBe('jobos_quota_exceeded');
  expect(Number(capped.headers.get('retry-after'))).toBe(Math.ceil((resetAt-now)/1000));
  primary=59;expect((await restarted.post(body,jobos)).status).toBe(200);
  expect((await restarted.post({...body,model:'codex-cli'},jobos)).status).toBe(200);
  now+=5*3600_000+1;primary=0;resetAt=now+5*3600_000;
  expect((await restarted.post(body,jobos)).status).toBe(200);
});
it('runs the real CLI shapes: tool-less Claude JSON, Codex JSONL, quota as 429',async()=>{
  const d=mkdtempSync(join(tmpdir(),'gw-'));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  const claude=join(d,'claude'),codex=join(d,'codex'),quota=join(d,'codex-quota');
  writeFileSync(claude,`#!/bin/sh\necho "$@" > "${d}/claude-args"\ncat > "${d}/claude-in"\necho '{"is_error":false,"result":"CLAUDE_OK","usage":{"input_tokens":5,"output_tokens":2},"modelUsage":{"claude-opus-5-5":{}}}'\n`);
  writeFileSync(codex,`#!/bin/sh\necho "$@" > "${d}/codex-args"\ncat >/dev/null\necho '{"type":"item.completed","item":{"type":"agent_message","text":"CODEX_OK"}}'\necho '{"type":"turn.completed","usage":{"input_tokens":9,"output_tokens":1}}'\n`);
  writeFileSync(quota,`#!/bin/sh\ncat >/dev/null\necho '{"type":"turn.failed","error":{"message":"You have hit your usage limit. Try again at 12:27 AM."}}'\nexit 1\n`);
  for(const f of [claude,codex,quota])chmodSync(f,0o755);
  const c=await claudeRunner(claude)({system:'S',prompt:'P',timeoutMs:5000});
  expect(c).toMatchObject({text:'CLAUDE_OK',model:'claude-opus-5-5',outputTokens:2});
  const args=readFileSync(join(d,'claude-args'),'utf8');
  expect(args).toContain('-p --setting-sources project --tools  --strict-mcp-config --no-session-persistence --output-format stream-json --verbose --include-partial-messages --system-prompt S');
  expect(readFileSync(join(d,'claude-in'),'utf8')).toBe('P');
  expect(await codexRunner(codex)({prompt:'P',timeoutMs:5000})).toMatchObject({text:'CODEX_OK',inputTokens:9});
  expect(readFileSync(join(d,'codex-args'),'utf8')).toContain('exec --json --ephemeral --skip-git-repo-check -s read-only --ignore-rules -');
  await expect(codexRunner(quota)({prompt:'P',timeoutMs:5000})).rejects.toMatchObject({status:429,code:'rate_limit'});
});
it('codex-cli runs on the twin login, names the account, and records a usage-limit stop for that account only',async()=>{
  const d=mkdtempSync(join(tmpdir(),'gw-'));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  vi.stubEnv('CODEX_HOME',join(d,'codex'));vi.stubEnv('OAB_CODEX_CLI_HOME',join(d,'cli-home'));
  const codex=join(d,'codex-bin'),quota=join(d,'codex-quota'),statePath=join(d,'queue');
  writeFileSync(codex,`#!/bin/sh\necho "$CODEX_HOME" > "${d}/codex-home"\ncat >/dev/null\necho '{"type":"item.completed","item":{"type":"agent_message","text":"CLI_OK"}}'\n`);
  writeFileSync(quota,`#!/bin/sh\ncat >/dev/null\necho '{"type":"turn.failed","error":{"message":"You have hit your usage limit. Try again at 12:27 AM."}}'\nexit 1\n`);
  for(const f of [codex,quota])chmodSync(f,0o755);
  expect(pickAgent('codex-cli')).toEqual({agent:'codex-cli',model:undefined});
  expect(pickAgent('codex-cli:gpt-6-astra')).toEqual({agent:'codex-cli',model:'gpt-6-astra'});
  expect(await codexRunner(codex,{twin:'cli'})({prompt:'P',timeoutMs:5000})).toMatchObject({text:'CLI_OK',account:'codex-cli'});
  expect(readFileSync(join(d,'codex-home'),'utf8').trim()).toBe(join(d,'cli-home'));
  expect(await codexRunner(codex)({prompt:'P',timeoutMs:5000})).toMatchObject({account:'codex'});
  expect(readFileSync(join(d,'codex-home'),'utf8').trim()).toBe(join(d,'codex'));
  await expect(codexRunner(quota,{twin:'cli',statePath})({prompt:'P',timeoutMs:5000})).rejects.toMatchObject({status:429,account:'codex-cli',message:expect.stringMatching(/^Codex CLI: /)});
  const n=new NativeWorkflow(statePath+'.native.sqlite',Date.now,join(d,'policy.json'),join(d,'codex'));
  try{const s=n.availabilityStatus();expect(s['codex-cli']).toMatchObject({reason:'quota',evidence:expect.stringContaining('Agent gateway (codex-cli) stopped')});expect(s.codex).toBeUndefined();}finally{n.close();}
  // Over HTTP the answer and the error name the account too.
  const {post,url}=await serve({claude:echo,codex:codexRunner(codex),'codex-cli':codexRunner(codex,{twin:'cli'})});
  expect((await (await fetch(url+'/models')).json()).data.map((m:{id:string})=>m.id)).toContain('codex-cli');
  expect(await (await post({model:'codex-cli',messages:[{role:'user',content:'hi'}]})).json()).toMatchObject({model:'codex-cli',agent_account:'codex-cli'});
  const limited=await serve({claude:echo,codex:codexRunner(quota)});
  const r=await limited.post({model:'codex',messages:[{role:'user',content:'hi'}]});
  expect(r.status).toBe(429);expect((await r.json()).error).toMatchObject({code:'rate_limit',account:'codex'});
});
it('echoes the requested model alias and returns bare JSON in JSON mode',async()=>{
  let seenSystem='';
  const fenced:AgentRunner=async({system})=>{seenSystem=system??'';return {text:'```json\n{"ok":true}\n```',model:'claude-opus-5-5',inputTokens:1,outputTokens:1};};
  const g=await serve({claude:fenced,codex:fenced});
  const j=await (await g.post({model:'claude',response_format:{type:'json_object'},messages:[{role:'user',content:'give json'}]})).json() as any;
  expect(j.model).toBe('claude');                         // alias, not the concrete model
  expect(j.choices[0].message.content).toBe('{"ok":true}');
  expect(seenSystem).toMatch(/valid JSON value only/);
  const plain=await (await g.post({model:'codex',messages:[{role:'user',content:'x'}]})).json() as any;
  expect(plain.choices[0].message.content).toBe('```json\n{"ok":true}\n```');   // untouched outside JSON mode
});
it('research mode: Claude may only search and fetch the web, and cites sources',async()=>{
  expect(pickAgent('claude:research')).toEqual({agent:'claude',model:undefined,research:true});
  expect(pickAgent('claude-research:claude-opus-5-5')).toEqual({agent:'claude',model:'claude-opus-5-5',research:true});
  const d=mkdtempSync(join(tmpdir(),'gwr-'));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  const bin=join(d,'claude');writeFileSync(bin,`#!/bin/sh\necho "$@" > "${d}/args"\ncat >/dev/null\necho '{"is_error":false,"result":"R","usage":{"input_tokens":1,"output_tokens":1}}'\n`);chmodSync(bin,0o755);
  await claudeRunner(bin)({prompt:'p',timeoutMs:5000,research:true});
  const args=readFileSync(join(d,'args'),'utf8');
  expect(args).toContain('--tools WebSearch,WebFetch --allowedTools WebSearch WebFetch --strict-mcp-config');
  expect(args).toMatch(/Sources:/);
});
it('antigravity: a plan-mode agy turn, its quota group checked first, a quota stop as 429',async()=>{
  expect(pickAgent('antigravity')).toEqual({agent:'antigravity',model:undefined});
  expect(pickAgent('antigravity:sonnet')).toEqual({agent:'antigravity',model:'sonnet'});
  expect(pickAgent('antigravity:research:flash-low')).toEqual({agent:'antigravity',model:'flash-low',research:true});
  const d=mkdtempSync(join(tmpdir(),'gwa-'));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  const ok=join(d,'agy'),stopped=join(d,'agy-quota');
  writeFileSync(ok,`#!/bin/sh\nprintf '%s\\0' "$@" > "${d}/args"\necho "$OAB_AGY_RUN" > "${d}/env"\necho '{"event":"init","conversation_id":"c1"}'\necho '{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"AGY_OK","usage":{"input_tokens":8524,"output_tokens":317,"total_tokens":8841}}}'\n`);
  writeFileSync(stopped,`#!/bin/sh\necho 'RESOURCE_EXHAUSTED: quota for Gemini models' >&2\nexit 1\n`);
  for(const f of [ok,stopped])chmodSync(f,0o755);
  const fine={at:0,groups:[{group:'gemini' as const,name:'Gemini',buckets:[{window:'5h' as const,remaining:0.6,resetAt:Date.now()+3_600_000}]}]};
  const r=await antigravityRunner(ok,{statePath:join(d,'s.sqlite'),usage:async()=>fine})({system:'S',prompt:'P',timeoutMs:60_000,research:true});
  expect(r).toMatchObject({text:'AGY_OK',model:'gemini-4-hydrogen-high',inputTokens:8524,outputTokens:317});
  const args=readFileSync(join(d,'args'),'utf8').split('\0');
  expect(args.slice(2)).toEqual(['--model','gemini-4-hydrogen-high','--output-format','stream-json','--mode','plan','--sandbox','']);
  expect(args[1]).toMatch(/^S\n\nUse only web search[\s\S]*Sources:[\s\S]*\n\nP$/);
  expect(readFileSync(join(d,'env'),'utf8').trim()).toBe('1');   // the bridge hook must not ask agy to attach
  const low={...fine,groups:[{...fine.groups[0],buckets:[{window:'5h' as const,remaining:0.05,resetAt:Date.now()+3_600_000}]}]};
  await expect(antigravityRunner(ok,{statePath:join(d,'s.sqlite'),usage:async()=>low})({prompt:'P',timeoutMs:60_000})).rejects.toMatchObject({status:429,code:'rate_limit'});
  await expect(antigravityRunner(stopped,{statePath:join(d,'s.sqlite'),usage:async()=>null})({prompt:'P',timeoutMs:60_000})).rejects.toMatchObject({status:429,code:'rate_limit'});
  const g=createGateway({runners:{claude:echo,codex:echo,antigravity:echo},log:()=>undefined});
  await new Promise<void>(res=>g.listen(0,'127.0.0.1',()=>res()));clean.push(()=>new Promise<void>(res=>g.close(()=>res())));
  const m=await (await fetch(`http://127.0.0.1:${(g.address() as AddressInfo).port}/v1/models`)).json() as any;
  expect(m.data.map((x:any)=>x.id)).toEqual(['claude','claude:research','codex','antigravity','antigravity:research']);
});
