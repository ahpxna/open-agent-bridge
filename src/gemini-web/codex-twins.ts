import {appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, type Stats} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {codexCliHome, codexDesktopHome} from './codex-quota.js';

/** Codex desktop (~/.codex) and Codex CLI (~/.codex-cli) are twins: two ChatGPT accounts, each
 * with its own login, quota, sessions and state, that share one set of instructions, settings,
 * hooks, skills, plugins and memories. These entries of the CLI home link to the desktop home. */
export const CODEX_TWIN_SHARED=['AGENTS.md','config.toml','hooks.json','skills','plugins','memories','memories_1.sqlite','rules','prompts'];
export type CodexTwin='desktop'|'cli';
export type CodexTwinProvider='codex'|'codex-cli';
export const isCodexTwin=(v:unknown):v is CodexTwin=>v==='desktop'||v==='cli';
export const twinProvider=(t:CodexTwin):CodexTwinProvider=>t==='cli'?'codex-cli':'codex';
export const twinHome=(t:CodexTwin,env:NodeJS.ProcessEnv=process.env)=>t==='cli'?codexCliHome(env):codexDesktopHome(env);
export const twinTitle=(t:CodexTwin)=>t==='cli'?'Codex CLI':'Codex desktop';
/** Canonicalizes a Codex home path: realpath when present on disk, resolve otherwise. */
export function canonicalCodexHome(path:string):string{
  const resolved=resolve(path);
  try{return existsSync(resolved)?realpathSync(resolved):resolved;}
  catch{return resolved;}
}
/** Canonical configured Desktop and CLI homes; fails closed if both resolve to the same directory. */
export function configuredCodexHomes(env:NodeJS.ProcessEnv=process.env):{desktop:string;cli:string}{
  const desktop=canonicalCodexHome(codexDesktopHome(env));
  const cli=canonicalCodexHome(codexCliHome(env));
  if(desktop===cli)throw Error(`Codex desktop and CLI homes resolve to the same directory: ${desktop}`);
  return {desktop,cli};
}
/** Maps a home path to its configured Codex twin, or undefined if outside the two configured homes. */
export function codexTwinForHome(home:string,env:NodeJS.ProcessEnv=process.env):CodexTwin|undefined{
  const canonical=canonicalCodexHome(home);
  const homes=configuredCodexHomes(env);
  if(canonical===homes.desktop)return 'desktop';
  if(canonical===homes.cli)return 'cli';
  return undefined;
}
export type CodexTwinHomeValidation =
  | {ok:true;twin?:CodexTwin;home?:string}
  | {ok:false;reason:'invalid_codex_twin'|'unknown_codex_home'|'twin_home_mismatch'|'codex_home_collision';detail:string};
/** Validates optional codexTwin/codexHome metadata against the two configured homes (runtime-safe, no default-to-Desktop). */
export function validateCodexTwinHome(
  twin:unknown,
  home:unknown,
  env:NodeJS.ProcessEnv=process.env,
):CodexTwinHomeValidation{
  if(twin!==undefined&&!isCodexTwin(twin)){
    return {ok:false,reason:'invalid_codex_twin',detail:`Invalid codexTwin "${String(twin)}": expected "desktop" or "cli"`};
  }
  if(home!==undefined&&(typeof home!=='string'||!home.trim())){
    return {ok:false,reason:'unknown_codex_home',detail:`Invalid codexHome: expected a non-empty configured path`};
  }
  let homes:{desktop:string;cli:string};
  try{homes=configuredCodexHomes(env);}
  catch(error){return {ok:false,reason:'codex_home_collision',detail:error instanceof Error?error.message:String(error)};}
  if(typeof home==='string'){
    const canonical=canonicalCodexHome(home);
    const matched:CodexTwin|undefined=canonical===homes.desktop?'desktop':canonical===homes.cli?'cli':undefined;
    if(!matched)return {ok:false,reason:'unknown_codex_home',detail:`Codex home "${canonical}" is not one of the configured homes`};
    if(twin!==undefined&&twin!==matched){
      return {ok:false,reason:'twin_home_mismatch',detail:`codexTwin "${twin}" conflicts with codexHome "${canonical}" (${matched})`};
    }
    return {ok:true,twin:matched,home:canonical};
  }
  if(twin!==undefined){
    return {ok:true,twin,home:twin==='cli'?homes.cli:homes.desktop};
  }
  return {ok:true};
}
/** The CLI twin exists once it has its own login. */
export const codexCliTwinReady=(env:NodeJS.ProcessEnv=process.env)=>existsSync(join(codexCliHome(env),'auth.json'));
/** Headless runs use the CLI twin, so they never spend the desktop account's quota. A CODEX_HOME
 * that names another home is respected as the desktop one. */
export function defaultCodexTwin(env:NodeJS.ProcessEnv=process.env):CodexTwin{
  const own=env.CODEX_HOME&&resolve(env.CODEX_HOME)!==resolve(codexCliHome(env));
  return !own&&codexCliTwinReady(env)?'cli':'desktop';
}

/** Which shared entries (those the desktop home has) the CLI home links to now. */
export function codexTwinLinks(o:{desktop?:string;cli?:string}={}){
  const desktop=o.desktop??codexDesktopHome(),cli=o.cli??codexCliHome();
  return CODEX_TWIN_SHARED.filter(name=>existsSync(join(desktop,name))).map(name=>{
    let linked=false;try{linked=resolve(cli,readlinkSync(join(cli,name)))===resolve(desktop,name);}catch{/* not a link */}
    return {name,linked};
  });
}
export interface CodexTwinEntry {name:string;state:'ok'|'linked'|'absent'|'held';note?:string}
/** The `[table]` blocks of `own` whose headers `shared` lacks. */
export function missingTomlTables(shared:string,own:string):string[]{
  const tables=(s:string)=>{
    const out=new Map<string,string>();let head='',body:string[]=[];
    const flush=()=>{if(head)out.set(head,[head,...body].join('\n').trimEnd());};
    for(const line of s.split('\n')){if(/^\s*\[/.test(line)){flush();head=line.trim();body=[];}else if(head)body.push(line);}
    flush();return out;
  };
  const have=tables(shared);return [...tables(own)].filter(([h])=>!have.has(h)).map(([,t])=>t);
}
/** Points each shared entry of the CLI home at the desktop home. A copy the CLI home holds itself
 * (the first setup, or a file Codex replaced with an atomic write) moves to a backup folder first;
 * tables a replaced config.toml added go into the shared one. An SQLite file the CLI home holds
 * itself stays until `moveSqlite` (only when no Codex CLI runs), since Codex may have it open. */
export function linkCodexTwin(o:{desktop?:string;cli?:string;backupRoot?:string;moveSqlite?:boolean;now?:number}={}):CodexTwinEntry[]{
  const desktop=o.desktop??codexDesktopHome(),cli=o.cli??codexCliHome();
  if(!existsSync(join(cli,'auth.json'))||resolve(cli)===resolve(desktop))return [];
  let backup:string|null=null;
  const stash=(name:string)=>{
    backup??=join(o.backupRoot??process.env.OAB_CODEX_TWIN_BACKUPS??join(homedir(),'AgentBridge/runtime/backups/codex-twin'),new Date(o.now??Date.now()).toISOString().replace(/[:.]/g,'-'));
    mkdirSync(backup,{recursive:true,mode:0o700});const to=join(backup,name);renameSync(join(cli,name),to);return to;
  };
  const out:CodexTwinEntry[]=[];
  for(const name of CODEX_TWIN_SHARED){
    const target=join(desktop,name),own=join(cli,name);
    let st:Stats|null=null;try{st=lstatSync(own);}catch{/* not there */}
    if(st?.isSymbolicLink()&&resolve(cli,readlinkSync(own))===resolve(target)){out.push({name,state:'ok'});continue;}
    if(!existsSync(target)){out.push({name,state:'absent'});continue;}
    if(st&&!st.isSymbolicLink()&&name.endsWith('.sqlite')&&!o.moveSqlite){out.push({name,state:'held',note:'the CLI home still has its own copy; run `oab codex twins --link` while no Codex CLI runs'});continue;}
    const notes:string[]=[];
    if(st){
      if(name==='config.toml'&&st.isFile()){
        const add=missingTomlTables(readFileSync(target,'utf8'),readFileSync(own,'utf8'));
        if(add.length){appendFileSync(target,`\n${add.join('\n\n')}\n`);notes.push(`${add.length} table(s) only it had were added to the shared config`);}
      }
      const to=stash(name);
      for(const ext of ['-wal','-shm'])if(name.endsWith('.sqlite')&&existsSync(own+ext))renameSync(own+ext,to+ext);
      notes.push(`its own copy moved to ${to}`);
    }
    symlinkSync(target,own);out.push({name,state:'linked',...(notes.length?{note:notes.join('; ')}:{})});
  }
  return out;
}
