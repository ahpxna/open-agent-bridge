import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {askChatGPT, CHATGPT_MAX_PROMPT, type ChatGPTPoll, waitChatGPT} from '../client/chatgpt-ask.js';
import {localRegistry} from '../gemini-web/relay.js';
import type {RegistryEntry} from '../types/messages.js';
import {appendFileSync, mkdirSync, realpathSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {addMeetingWaiter, readMeetingSnapshot, waitForMeetingChange} from '../gemini-web/gemini-file-watch.js';
import {appendLog, readRegularMeetingFile, showTask} from '../gemini-web/meeting-file.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';

export function createGeminiWorkerServer(statePath:string,opts:{registryUrl?:string;listAgents?:()=>Promise<RegistryEntry[]>;now?:()=>number}={}){
  const server=new McpServer({name:'argon-worker',version:'0.2.2'},{instructions:
    'ChatGPT first. Send self-contained prompts; request terse answers; never send secrets. Reach meeting peers via meeting_log.'});
  // gemini.md meetings without the UI: Gemini pulls new work itself instead of the bridge typing into its window.
  const meetingFile=(file:string)=>{
    let real:string;try{real=realpathSync(file);}catch{throw new Error('No such meeting file');}
    const n=new NativeWorkflow(statePath+'.native.sqlite',opts.now);
    try{
      const ok=n.routes().some(r=>r.status==='active'&&(()=>{try{return realpathSync(join(r.folder,'gemini.md'))===real;}catch{return false;}})());
      if(!ok)throw new Error('Not the gemini.md of an active bound project');
    }finally{n.close();}
    return real;
  };
  // One line per meeting tool call (no file text), so a scheduled Gemini run leaves checkable evidence.
  const callLog=join(dirname(statePath),'logs','gemini-worker-calls.jsonl');
  const logCall=(tool:string,ok:boolean,started:number,detail?:string)=>{
    try{mkdirSync(dirname(callLog),{recursive:true});appendFileSync(callLog,JSON.stringify({ts:new Date().toISOString(),pid:process.pid,tool,ok,ms:Date.now()-started,...(detail?{detail:detail.slice(0,200)}:{})})+'\n',{mode:0o600});}catch{/* evidence only */}
  };
  const meetingRun=async(tool:string,fn:()=>Promise<unknown>|unknown)=>{
    const started=Date.now();
    try{const out=await fn();logCall(tool,true,started);return {content:[{type:'text' as const,text:JSON.stringify(out)}]};}
    catch(error){const msg=String(error instanceof Error?error.message:error);logCall(tool,false,started,msg);return {isError:true,content:[{type:'text' as const,text:msg}]};}
  };
  server.registerTool('meeting_check',{description:'Check meeting; optionally wait for non-Gemini changes.',inputSchema:{file:z.string().min(1).max(1024),afterSha:z.string().regex(/^[0-9a-f]{64}$/).optional(),timeoutMs:z.number().int().optional()},annotations:{readOnlyHint:true,openWorldHint:false}},
    async({file,afterSha,timeoutMs})=>meetingRun('check_meeting',async()=>{
      const f=meetingFile(file);
      if(afterSha===undefined){const snap=readMeetingSnapshot(f);if(!snap)throw new Error('Meeting file unreadable');return {file:f,...snap};}
      const wait=Math.min(20_000,Math.max(5_000,timeoutMs??18_000)),now=opts.now??Date.now;
      const done=addMeetingWaiter(dirname(statePath),f,now()+wait+5_000);
      try{return {file:f,...await waitForMeetingChange(f,afterSha,wait,{now})};}
      finally{done();}
    }));
  server.registerTool('meeting_read',{description:'Read TASK header and last log lines.',inputSchema:{file:z.string().min(1).max(1024),id:z.string().min(1).max(200),tail:z.number().int().min(0).max(200).optional()},annotations:{readOnlyHint:true,openWorldHint:false}},
    async({file,id,tail})=>meetingRun('read_task',()=>{const f=meetingFile(file),read=readRegularMeetingFile(f);if(!read)throw new Error('Meeting file unreadable');const text=showTask(read.text,id,tail??8);if(text===undefined)throw new Error(`No such TASK "${id}"`);return {file:f,id,text};}));
  server.registerTool('meeting_log',{description:'Log TASK progress; wake for questions or review.',inputSchema:{file:z.string().min(1).max(1024),id:z.string().min(1).max(200),text:z.string().min(1).max(4000),status:z.string().min(1).max(200).optional(),chat:z.string().max(64).optional(),wake:z.boolean().optional()},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},
    async({file,id,text,status,chat,wake})=>meetingRun('append_log',()=>{const f=meetingFile(file),who=chat&&/^c_[0-9a-f]{16}$/.test(chat)?`Gemini (${chat})`:'Gemini';const shouldWake=wake===true||(status!==undefined&&/^(done|blocked)\b/i.test(status.trim()));const body=shouldWake&&!/@chair\b/i.test(text)?`${text.trimEnd()} @chair`:text;return {file:f,id,sha256:appendLog(f,id,who,body,status,{now:opts.now})};}));
  const gptUrl=()=>localRegistry(opts.registryUrl??'http://localhost:4999');
  const gptOut=(r:ChatGPTPoll,ids:{conversationId:string;messageId:string})=>({content:[{type:'text' as const,text:r.state==='answered'?r.reply:r.state==='failed'?`ChatGPT failed: ${r.error}`:`pending; call bridge_wait with conversationId=${ids.conversationId} messageId=${ids.messageId}`}]});
  server.registerTool('bridge_call',{description:'Ask GPT on a stable project thread; returns quickly with conversationId & messageId.',inputSchema:{to:z.literal('gpt'),prompt:z.string().min(1).max(CHATGPT_MAX_PROMPT),thread:z.string().min(1).max(80),chatUrl:z.string().max(256).optional(),waitSec:z.number().min(0).max(15).optional()},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true}},
    async({prompt,thread,chatUrl,waitSec})=>{const ids=await askChatGPT(gptUrl(),'gemini',prompt,thread,chatUrl);const ms=Math.round((waitSec??2)*1000);return gptOut(ms>0?await waitChatGPT(gptUrl(),ids,ms):{state:'pending'},ids);});
  server.registerTool('bridge_wait',{description:'Wait up to timeoutSec (default 15, max 20) for GPT.',inputSchema:{conversationId:z.string().min(1).max(200),messageId:z.string().min(1).max(100),timeoutSec:z.number().min(1).max(20).optional()},annotations:{readOnlyHint:true,openWorldHint:false}},
    async({conversationId,messageId,timeoutSec})=>{const ids={conversationId,messageId};return gptOut(await waitChatGPT(gptUrl(),ids,Math.round((timeoutSec??15)*1000)),ids);});
  return server;
}
export async function startGeminiWorker(statePath:string){
  const server=createGeminiWorkerServer(statePath);
  await server.connect(new StdioServerTransport());
}
