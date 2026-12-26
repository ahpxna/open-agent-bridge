import {existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {addHookNote} from './quiet-notes.js';

/** The bridge rules every agent follows live in one managed block, copied in each host's own
 * instruction file. An edit of any copy is spread to the others and told to the open chats. */
const START='<!-- argon-team:managed:start -->',END='<!-- argon-team:managed:end -->';
/** An edit is spread once the file has been still this long, so a run of edits is one change. */
const SETTLE_MS=60_000;
interface RulesState {at:number;block:string;note:string}
export interface RulesPlaces {hosts:string[];workflow:string;runtime:string}
export interface RulesSync {state:'unchanged'|'waiting'|'published'|'conflict';reason?:string;updated:string[];chats:number;at:number;note:string}

export function rulesPlaces():RulesPlaces{
  const runtime=process.env.OAB_RUNTIME_DIR||join(homedir(),'AgentBridge/runtime');
  return {hosts:[join(homedir(),'.claude/CLAUDE.md'),join(homedir(),'.codex/AGENTS.md')],workflow:join(runtime,'WORKFLOW.md'),runtime};
}
const statePath=(p:RulesPlaces)=>join(p.runtime,'bridge-rules.json');
const readState=(p:RulesPlaces):RulesState|null=>{try{return JSON.parse(readFileSync(statePath(p),'utf8')) as RulesState;}catch{return null;}};
function write(path:string,text:string){
  const real=existsSync(path)?realpathSync(path):path,tmp=`${real}.${process.pid}.tmp`;
  writeFileSync(tmp,text,{mode:existsSync(real)?statSync(real).mode&0o777:0o600});renameSync(tmp,real);
}
function blockOf(text:string):string|null{
  const i=text.indexOf(START),j=text.indexOf(END);
  return i<0||j<i||text.indexOf(START,i+1)>=0||text.indexOf(END,j+1)>=0?null:text.slice(i+START.length,j).trim();
}
const sentences=(block:string)=>block.split('\n').flatMap(line=>line.split(/(?<=[.;:]) (?=\S)/)).map(s=>s.trim()).filter(Boolean);
/** Only what changed, so an open chat spends as little context as possible on it. */
export function rulesNote(before:string,after:string,workflow:string):string{
  const old=new Set(sentences(before)),now=new Set(sentences(after));
  const added=[...now].filter(s=>!old.has(s)).join(' '),gone=[...old].filter(s=>!now.has(s)).map(s=>s.slice(0,120)).join(' / ');
  const cut=(s:string,n:number)=>s.length>n?`${s.slice(0,n)}… (full text: ${workflow})`:s;
  return ['Bridge rules changed; this replaces what this chat read at its start.',added&&`Now: ${cut(added,1400)}`,gone&&`No longer: ${cut(gone,600)}`].filter(Boolean).join(' ');
}

export function syncBridgeRules(options:{force?:boolean;now?:number;places?:RulesPlaces}={}):RulesSync{
  const places=options.places??rulesPlaces(),now=options.now??Date.now(),state=readState(places);
  const result=(state_:RulesSync['state'],extra:Partial<RulesSync>={}):RulesSync=>({state:state_,updated:[],chats:0,at:state?.at??now,note:state?.note??'',...extra});
  const hosts=places.hosts.filter(existsSync).map(path=>{const text=readFileSync(path,'utf8');return {path,text,block:blockOf(text)};});
  const broken=hosts.find(h=>!h.block);
  if(!hosts.length||broken)return result('conflict',{reason:broken?`${broken.path} has no readable managed block`:'no instruction file'});
  const edited=hosts.filter(h=>h.block!==state?.block),blocks=new Set(edited.map(h=>h.block!));
  if(!edited.length)return result('unchanged');
  if(blocks.size>1)return result('conflict',{reason:`${edited.map(h=>h.path).join(' and ')} were edited differently; make the managed blocks equal`});
  if(!options.force&&edited.some(h=>now-statSync(h.path).mtimeMs<SETTLE_MS))return result('waiting');
  const block=edited[0].block!;
  if(state&&!options.force&&block.length<state.block.length/2)return result('conflict',{reason:`${edited[0].path} lost more than half of the rules; run \`oab rules sync\` if that is intended`});
  const note=state?rulesNote(state.block,block,places.workflow):'';
  if(state){
    const history=join(places.runtime,'bridge-rules-history');mkdirSync(history,{recursive:true,mode:0o700});
    writeFileSync(join(history,`${new Date(state.at).toISOString().replace(/[:.]/g,'-')}.md`),state.block+'\n',{mode:0o600});
  }
  const updated:string[]=[];
  for(const h of hosts)if(h.block!==block){write(h.path,h.text.slice(0,h.text.indexOf(START)+START.length)+`\n${block}\n`+h.text.slice(h.text.indexOf(END)));updated.push(h.path);}
  if(state&&existsSync(places.workflow)){
    const text=readFileSync(places.workflow,'utf8'),i=text.indexOf(state.block);
    if(i>=0){write(places.workflow,text.slice(0,i)+block+text.slice(i+state.block.length));updated.push(places.workflow);}
  }
  write(statePath(places),JSON.stringify({at:now,block,note} satisfies RulesState,null,1)+'\n');
  // Every Claude chat the prompt hook has seen lately gets it with its next prompt, at no turn of its own.
  let chats=0;
  if(note)try{for(const session of readdirSync(join(places.runtime,'hook-status')))if(addHookNote(session,{at:now,id:`bridge-rules-${now}`,text:note},places.runtime))chats++;}catch{/* no chat yet */}
  return {state:'published',updated,chats,at:now,note};
}

/** Codex shows no prompt-hook text in an open chat, so its next `oab` command carries the change
 * once. A thread id is a UUIDv7: its first 48 bits are the time the chat began. */
export function rulesNoteForCodex(thread:string|undefined,places=rulesPlaces()):string|null{
  if(!thread||!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/.test(thread))return null;
  const state=readState(places);
  if(!state?.note||parseInt(thread.slice(0,8)+thread.slice(9,13),16)>=state.at)return null;
  const seen=join(places.runtime,'bridge-rules-seen'),mark=join(seen,thread);
  try{if(Number(readFileSync(mark,'utf8'))>=state.at)return null;}catch{/* first time */}
  try{mkdirSync(seen,{recursive:true,mode:0o700});writeFileSync(mark,String(state.at),{mode:0o600});}catch{return null;}
  return state.note;
}
