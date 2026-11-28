import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {digest, type FileChange, type Plan} from './native-workflow.js';

/** Scope files found in a Gemini Task chat's working copy, compared with the plan base. */
export interface WorkspacePickup {task:string; dir:string; files:FileChange[]; unchanged:string[]; missing:string[]; skipped:string[];}
const SKIP=new Set(['node_modules','.git','artifacts','dist','backup']);
const list=(d:string)=>{try{return readdirSync(d);}catch{return [];}};
const isDir=(p:string)=>{try{return statSync(p).isDirectory();}catch{return false;}};
const isFile=(p:string)=>{try{return statSync(p).isFile();}catch{return false;}};

/** The Gemini app runs each Task chat in ~/.gemini/tasks/c_<id>/: backup/<connected folder>
 * names the folder the chat works on, and workspace/ holds its working copy, where it edits
 * and runs tests. When a job's edits are done there but the result was not submitted (for
 * example Gemini's per-turn output limit), Claude can queue them from disk. The content is
 * Gemini's untrusted output and goes through the usual audit. Picks the working copy holding
 * the most scope files, then the most recently edited. */
export function findWorkspaceChanges(p:Pick<Plan,'paths'|'base'|'route'>,tasksDir=process.env.OAB_GEMINI_TASKS??join(homedir(),'.gemini/tasks')):WorkspacePickup|null{
  let best:{task:string;dir:string;found:string[];newest:number}|null=null;
  for(const task of list(tasksDir).filter(t=>t.startsWith('c_'))){
    if(!existsSync(join(tasksDir,task,'backup',p.route.folder)))continue;
    const ws=join(tasksDir,task,'workspace'),dirs=[ws];
    for(const a of list(ws).filter(n=>!SKIP.has(n)&&isDir(join(ws,n)))){dirs.push(join(ws,a));for(const b of list(join(ws,a)).filter(n=>!SKIP.has(n)&&isDir(join(ws,a,n))))dirs.push(join(ws,a,b));}
    for(const dir of dirs){
      const found=p.paths.filter(rel=>isFile(join(dir,rel)));if(!found.length)continue;
      const newest=Math.max(...found.map(rel=>statSync(join(dir,rel)).mtimeMs));
      if(!best||found.length>best.found.length||(found.length===best.found.length&&newest>best.newest))best={task,dir,found,newest};
    }
  }
  if(!best)return null;
  const files:FileChange[]=[],unchanged:string[]=[],skipped:string[]=[];
  for(const rel of best.found){
    const b=readFileSync(join(best.dir,rel));
    if(digest(b)===p.base[rel])unchanged.push(rel);else if(b.includes(0))skipped.push(rel);else files.push({path:rel,content:b.toString('utf8')});
  }
  return {task:best.task,dir:best.dir,files,unchanged,missing:p.paths.filter(rel=>!best.found.includes(rel)),skipped};
}
