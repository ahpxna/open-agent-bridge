import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {registerCompanyTools} from './company-tools.js';
import {localRegistry} from '../gemini-web/relay.js';
import type {RegistryEntry} from '../types/messages.js';
import {appendFileSync, mkdirSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {addMeetingWaiter, readMeetingSnapshot, waitForMeetingChange} from '../gemini-web/gemini-file-watch.js';
import {appendLog, readRegularMeetingFile, showTask} from '../gemini-web/meeting-file.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';

export function createGeminiWorkerServer(statePath:string,opts:{registryUrl?:string;listAgents?:()=>Promise<RegistryEntry[]>;now?:()=>number}={}){
  const server=new McpServer({name:'argon-worker',version:'0.2.3'},{instructions:
    'GLOBAL BOSS RULE (Fire & Move On): Default to delegating even the smallest steps (reading code, diagnosing, proposing fixes, drafting patches/tests) to ChatGPT staff via `chatgpt`, `bridge_call`, or `bridge_batch` in parallel, then immediately move on to the next independent step — use ChatGPT instead of solo-grinding. ' +
    'Black-box AgentBridge MCP (no ~/AgentBridge folder access needed). ' +
    'Delegate work to employees via `chatgpt` or `staff` (`prompt` for 1 task, `prompts` for 1..50 parallel tasks). ' +
    'The bridge auto-attaches @github/@browser/@websearch from task intent (or prefix `@github\\n` explicitly). ' +
    'Every batch runs in background, saves 1 consolidated summary in `<project>/runtime/chatgpt-answers/`, and wakes the TASK chair when done — never ask the user to manually poll or collect results. ' +
    'Use `wake_gemini` for an explicitly registered project Gemini chat. Never send secrets.'});
  // Allow any gemini.md inside the user's home directory (or any active bound route)
  // so ANY Gemini chat on ANY project folder can use meeting_* and bridge_batch via MCP
  // without needing /Users/phanan/AgentBridge in its Connected Folders.
  const meetingFile=(file:string)=>{
    let real:string;try{real=realpathSync(file);}catch{throw new Error('No such meeting file');}
    if(basename(real)!=='gemini.md')throw new Error('Meeting file must be named gemini.md');
    const homeReal=realpathSync(homedir());
    if(real.startsWith(homeReal+'/'))return real;
    const n=new NativeWorkflow(statePath+'.native.sqlite',opts.now);
    try{
      const ok=n.routes().some(r=>r.status==='active'&&(()=>{try{return realpathSync(join(r.folder,'gemini.md'))===real;}catch{return false;}})());
      if(!ok)throw new Error('Not a valid project gemini.md');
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
  server.registerTool('meeting_check',{description:'Check meeting; optionally wait for non-Gemini changes.',inputSchema:{file:z.string().min(1).max(1024),afterSha:z.string().regex(/^[0-9a-f]{64}$/).optional(),timeoutMs:z.number().int().optional()},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},
    async({file,afterSha,timeoutMs})=>meetingRun('check_meeting',async()=>{
      const f=meetingFile(file);
      if(afterSha===undefined){const snap=readMeetingSnapshot(f);if(!snap)throw new Error('Meeting file unreadable');return {file:f,...snap};}
      const wait=Math.min(20_000,Math.max(5_000,timeoutMs??18_000)),now=opts.now??Date.now;
      const done=addMeetingWaiter(dirname(statePath),f,now()+wait+5_000);
      try{return {file:f,...await waitForMeetingChange(f,afterSha,wait,{now})};}
      finally{done();}
    }));
  server.registerTool('meeting_read',{description:'Read TASK header and last log lines.',inputSchema:{file:z.string().min(1).max(1024),id:z.string().min(1).max(200),tail:z.number().int().min(0).max(200).optional()},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},
    async({file,id,tail})=>meetingRun('read_task',()=>{const f=meetingFile(file),read=readRegularMeetingFile(f);if(!read)throw new Error('Meeting file unreadable');const text=showTask(read.text,id,tail??8);if(text===undefined)throw new Error(`No such TASK "${id}"`);return {file:f,id,text};}));
  server.registerTool('meeting_log',{description:'Log TASK progress; wake for questions or review.',inputSchema:{file:z.string().min(1).max(1024),id:z.string().min(1).max(200),text:z.string().min(1).max(4000),status:z.string().min(1).max(200).optional(),chat:z.string().max(64).optional(),wake:z.boolean().optional()},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},
    async({file,id,text,status,chat,wake})=>meetingRun('append_log',()=>{const f=meetingFile(file),who=chat&&/^c_[0-9a-f]{16}$/.test(chat)?`Gemini (${chat})`:'Gemini';const shouldWake=wake===true||(status!==undefined&&/^(done|blocked)\b/i.test(status.trim()));const body=shouldWake&&!/@chair\b/i.test(text)?`${text.trimEnd()} @chair`:text;return {file:f,id,sha256:appendLog(f,id,who,body,status,{now:opts.now})};}));
  registerCompanyTools(server, (file, chat) => {
    const n = new NativeWorkflow(statePath + '.native.sqlite', opts.now);
    let folders: string[];
    try {folders = [...new Set(n.routes().filter(r => r.status === 'active').map(r => r.folder))];}
    finally {n.close();}
    const project = file ? dirname(meetingFile(file)) : folders.length === 1 ? folders[0] : process.cwd();
    const caller = chat && /^c_[0-9a-f]{16}$/.test(chat) ? chat : 'gemini';
    return {author: caller === 'gemini' ? 'Gemini' : 'Gemini (' + caller + ')', caller, project,
      identity: process.env.AGENT_BRIDGE_IDENTITY ?? 'global', runtime: dirname(statePath),
      registryUrl: localRegistry(opts.registryUrl ?? 'http://localhost:4999'),
      meeting: explicit => {
        if (explicit) return meetingFile(explicit);
        if (folders.length !== 1) throw Error('Specify file for the active bound project');
        return meetingFile(join(folders[0], 'gemini.md'));
      }};
  }, localRegistry(opts.registryUrl ?? 'http://localhost:4999'));
  return server;
}
export async function startGeminiWorker(statePath:string){
  const server=createGeminiWorkerServer(statePath);
  await server.connect(new StdioServerTransport());
}
