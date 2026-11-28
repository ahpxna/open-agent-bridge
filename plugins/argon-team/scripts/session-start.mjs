#!/usr/bin/env node
// Inject the live worker status only. No model calls, stored prompts, subprocesses or Stop loop.
// The policy itself is the argon-team block already in CLAUDE.md / AGENTS.md, so it is not
// repeated here: every injected line stays in the chat's context and is read again on every call.
import {mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
const runtime=process.env.OAB_RUNTIME_DIR||join(homedir(),'AgentBridge/runtime');
// The bridge relay rewrites this file whenever a provider runs out or recovers; fail open when it is missing.
let status='';try{const s=JSON.parse(readFileSync(process.env.OAB_WORKER_STATUS||join(runtime,'worker-status.json'),'utf8'));
  if(typeof s.summaryLine==='string')status=s.summaryLine.slice(0,600)+(Date.now()-Number(s.updatedAt)>600_000?` (written ${s.updatedAtIso}; the relay has not refreshed it since, so it may be stale).`:'');}catch{}
let input='';for await (const chunk of process.stdin){input+=chunk;if(input.length>1048576){input='';break;}}
let event='SessionStart',session='';try{const h=JSON.parse(input);if(['SessionStart','UserPromptSubmit'].includes(h.hook_event_name))event=h.hook_event_name;
  if(typeof h.session_id==='string'&&/^[\w.-]{1,128}$/.test(h.session_id))session=h.session_id;}catch{}
// A prompt gets the status line only when it changed since this session last saw it.
const seen=join(runtime,'hook-status');let last=null;
if(session){try{last=readFileSync(join(seen,session),'utf8');}catch{}
  try{mkdirSync(seen,{recursive:true,mode:0o700});writeFileSync(join(seen,session),status,{mode:0o600});
    if(event==='SessionStart')for(const f of readdirSync(seen))if(Date.now()-statSync(join(seen,f)).mtimeMs>7*86_400_000)rmSync(join(seen,f),{force:true});}catch{}}
// Bridge notices that need no action never wake this chat; the bridge leaves them here and the
// next prompt shows them once (newest last, bounded), then they are cleared.
let notes='';
if(session){const file=join(runtime,'hook-notes',session);
  try{const lines=readFileSync(file,'utf8').split('\n').filter(Boolean);rmSync(file,{force:true});
    const seenText=new Set(),items=[];
    for(const l of lines){try{const n=JSON.parse(l);if(typeof n.text==='string'&&!seenText.has(n.text)){seenText.add(n.text);items.push(`[${new Date(n.at).toISOString().slice(5,16).replace('T',' ')}] ${n.text}`);}}catch{}}
    const kept=items.slice(-8);
    if(kept.length)notes=`Bridge notes since your last prompt (no reply needed${items.length>kept.length?`; ${items.length-kept.length} older omitted, see channel_inbox`:''}): ${kept.join(' | ')}`.slice(0,3000);
  }catch{}}
// Workers' progress notes the registry batched for this chat (it leaves a marker when any wait) are
// collected here, inside this prompt, so they cost no turn of their own.
let batch='';
if(session){const mark=join(runtime,'hook-batch',session);
  try{statSync(mark);
    const r=await fetch(`${process.env.OAB_REGISTRY_URL||'http://localhost:4999'}/hooks/session`,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({provider:'claude',sessionId:session,hookEventName:event,inline:true}),signal:AbortSignal.timeout(2000)});
    if(r.ok){rmSync(mark,{force:true});const d=(await r.json()).delivered?.[0];if(typeof d?.content==='string')batch=d.content.slice(0,9000);}
  }catch{}}
const base=event==='SessionStart'
  ?`${status?status+' ':''}Bridge: load argon-workflow for project work; policy in CLAUDE.md / AGENTS.md or ~/AgentBridge/runtime/WORKFLOW.md.`
  :status&&status!==last?`Worker status changed: ${status}`:'';
const text=[base,notes,batch].filter(Boolean).join('\n');
if(text)console.log(JSON.stringify({hookSpecificOutput:{hookEventName:event,additionalContext:text}}));
