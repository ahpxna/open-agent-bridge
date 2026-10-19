import {mkdtempSync,writeFileSync,chmodSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {afterEach,expect,it} from 'vitest';
import {claudeRunner,codexRunner,createGateway,flatten,pickAgent,type AgentRunner} from '../agent-gateway/gateway.js';

const clean:Array<()=>void|Promise<void>>=[];afterEach(async()=>{while(clean.length)await clean.pop()!();});
async function serve(runners:Record<'claude'|'codex',AgentRunner>,token?:string){
  const logs:string[]=[];const s=createGateway({runners,token,log:l=>logs.push(l)});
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
  expect(args).toContain('-p --setting-sources project --tools  --strict-mcp-config --no-session-persistence --output-format json --system-prompt S');
  expect(readFileSync(join(d,'claude-in'),'utf8')).toBe('P');
  expect(await codexRunner(codex)({prompt:'P',timeoutMs:5000})).toMatchObject({text:'CODEX_OK',inputTokens:9});
  expect(readFileSync(join(d,'codex-args'),'utf8')).toContain('exec --json --ephemeral --skip-git-repo-check -s read-only --ignore-rules -');
  await expect(codexRunner(quota)({prompt:'P',timeoutMs:5000})).rejects.toMatchObject({status:429,code:'rate_limit'});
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
